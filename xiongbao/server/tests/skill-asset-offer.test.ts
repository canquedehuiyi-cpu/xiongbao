import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  type ApprovalCandidate,
  type ApprovalGate,
  ApprovalRefusedError,
} from "../src/approvals/types";
import { createDatabase } from "../src/db/client";
import {
  agents as agentTable,
  pluginGrants,
  skills as skillTable,
} from "../src/db/schema";
import { SYSTEM_TENANT } from "../src/db/schema/tenant";
import { skillAssetToolsFor } from "../src/skills/asset-offer";
import { useSkillAssetTools } from "../src/skills/read-tool";
import { runAsTenant } from "../src/tenant/context";
import {
  type SkillAssetFile,
  writeSkillAssets,
} from "../src/tenant-package-capabilities";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * v0.2.21 验收第 07 条（用例 32）：员工持有一条带附件的技能，正文末尾的附件清单叫它用 `skills/list_skill_assets` 与
 * `skills/read_skill_asset` 读，可这两个工具要管理员在「连接」里单独授予，没授予的员工手上根本没有。
 *
 * 现在持有至少一条带附件的技能，就自动给这两个工具（不写进 `plugin_grants`）；每次调用照旧复查「这位员工持有它点名的
 * 那条技能」（`skills/read-tool.ts` 的闸门），所以自动给的工具读不到别的技能的附件。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
useSkillAssetTools({ database });

const suite = randomUUID().slice(0, 8);
const withAssets = `offer-assets-${suite}`;
const otherWithAssets = `offer-other-assets-${suite}`;
const plain = `offer-plain-${suite}`;
const holder = `offer-holder-${suite}`;
const plainHolder = `offer-plain-holder-${suite}`;
const bots = [holder, plainHolder];

const TEMPLATE: SkillAssetFile = {
  path: "assets/template.html",
  mediaType: "text/html",
  content: "<html><body>TEMPLATE-7731</body></html>",
  bytes: Buffer.byteLength("<html><body>TEMPLATE-7731</body></html>", "utf8"),
  checksum: "checksum-template",
};
const SECRET: SkillAssetFile = {
  path: "assets/other.md",
  mediaType: "text/markdown",
  content: "OTHER-SKILL-FILE-5520",
  bytes: Buffer.byteLength("OTHER-SKILL-FILE-5520", "utf8"),
  checksum: "checksum-other",
};

const inCatalogue = <T>(work: () => Promise<T>) =>
  runAsTenant(SYSTEM_TENANT, work);

const catalogueSkill = (slug: string) => ({
  id: slug,
  tenantId: SYSTEM_TENANT,
  ownerUserId: null,
  slug,
  title: slug,
  summary: "只用于自动给附件工具的测试。",
  instructions: "按步执行。",
  origin: "catalogue" as const,
});

await inCatalogue(async () => {
  await database
    .insert(skillTable)
    .values([
      catalogueSkill(withAssets),
      catalogueSkill(otherWithAssets),
      catalogueSkill(plain),
    ]);
  await writeSkillAssets(database, withAssets, [TEMPLATE]);
  await writeSkillAssets(database, otherWithAssets, [SECRET]);
  for (const id of bots)
    await database.insert(agentTable).values({
      id,
      name: id,
      type: "built_in",
      configuration: {},
    });
});

const holdSkill = (agentId: string, ref: string) =>
  inCatalogue(() =>
    database.insert(pluginGrants).values({ kind: "skill", ref, agentId }),
  );

/** What a run of this employee is given on top of the tools it was granted (`already`). */
const offered = (
  botId: string,
  already: readonly { ref: string }[] = [],
  approvalGate?: ApprovalGate,
) =>
  inCatalogue(() =>
    skillAssetToolsFor({
      database,
      botId,
      actorId: "someone",
      already,
      ...(approvalGate ? { approvalGate } : {}),
    }),
  );

afterEach(async () => {
  await runAsTenant("platform", () =>
    database.delete(pluginGrants).where(inArray(pluginGrants.agentId, bots)),
  );
});

afterAll(async () => {
  await runAsTenant("platform", async () => {
    await database
      .delete(skillTable)
      .where(inArray(skillTable.id, [withAssets, otherWithAssets, plain]));
    await database.delete(agentTable).where(inArray(agentTable.id, bots));
  });
  await database.$client.close();
});

describe("an employee holding a skill with attachments is given the two read tools", () => {
  test("both tools, under the names and refs an explicit grant would have, without a grant", async () => {
    await holdSkill(holder, withAssets);
    const tools = await offered(holder);
    expect(tools.map((tool) => tool.ref).sort()).toEqual([
      "skills/list_skill_assets",
      "skills/read_skill_asset",
    ]);
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "mcp__skills__list_skill_assets",
      "mcp__skills__read_skill_asset",
    ]);
    // 没有写进任何持久的授予：这位员工在 plugin_grants 里只有那条技能。
    const rows = await runAsTenant("platform", () =>
      database
        .select({ kind: pluginGrants.kind, ref: pluginGrants.ref })
        .from(pluginGrants)
        .where(eq(pluginGrants.agentId, holder)),
    );
    expect(rows).toEqual([{ kind: "skill", ref: withAssets }]);
  });

  test("the given tools read the held skill's attachment", async () => {
    await holdSkill(holder, withAssets);
    const tools = await offered(holder);
    const list = tools.find((tool) => tool.ref === "skills/list_skill_assets");
    const read = tools.find((tool) => tool.ref === "skills/read_skill_asset");
    const listed = await inCatalogue(async () =>
      String(await list?.execute({ skillId: withAssets })),
    );
    expect(listed).toContain("assets/template.html");
    const file = await inCatalogue(async () =>
      String(
        await read?.execute({
          skillId: withAssets,
          path: "assets/template.html",
        }),
      ),
    );
    expect(file).toContain("TEMPLATE-7731");
  });

  test("the per-call gate still refuses another skill's attachments", async () => {
    await holdSkill(holder, withAssets);
    const tools = await offered(holder);
    const read = tools.find((tool) => tool.ref === "skills/read_skill_asset");
    const answer = await inCatalogue(async () =>
      String(
        await read?.execute({
          skillId: otherWithAssets,
          path: "assets/other.md",
        }),
      ),
    );
    expect(answer).not.toContain("OTHER-SKILL-FILE-5520");
    expect(answer).toContain(otherWithAssets);
    const list = tools.find((tool) => tool.ref === "skills/list_skill_assets");
    const listed = await inCatalogue(async () =>
      String(await list?.execute({ skillId: otherWithAssets })),
    );
    expect(listed).not.toContain("assets/other.md");
  });

  test("a tool already granted explicitly is not given twice", async () => {
    await holdSkill(holder, withAssets);
    const tools = await offered(holder, [{ ref: "skills/list_skill_assets" }]);
    expect(tools.map((tool) => tool.ref)).toEqual(["skills/read_skill_asset"]);
    const none = await offered(holder, [
      { ref: "skills/list_skill_assets" },
      { ref: "skills/read_skill_asset" },
    ]);
    expect(none).toHaveLength(0);
  });
});

describe("an employee holding no skill with attachments is given neither", () => {
  test("holding only a skill without attachments", async () => {
    await holdSkill(plainHolder, plain);
    expect(await offered(plainHolder)).toHaveLength(0);
  });

  test("holding no skill at all", async () => {
    expect(await offered(plainHolder)).toHaveLength(0);
  });
});

/**
 * Codex 审 #53：明确授予的这两个工具走插件商店的 `callTool`，那里先过审批闸门，本人或团队给 `skills/read_skill_asset`
 * 设的「先问」规则会生效；自动给的那份原来直接调用，绕过了它。现在同一道闸门，同样的 toolRef、effect 与 scope。
 */
describe("the given tools ask the approval gate first, as an explicit grant does", () => {
  const readTemplate = async (gate: ApprovalGate) => {
    await holdSkill(holder, withAssets);
    const tools = await offered(holder, [], gate);
    const read = tools.find((tool) => tool.ref === "skills/read_skill_asset");
    return inCatalogue(async () =>
      String(
        await read?.execute({
          skillId: withAssets,
          path: "assets/template.html",
        }),
      ),
    );
  };

  test("the gate is asked with the ref, effect and scope an explicit grant is asked with", async () => {
    const asked: ApprovalCandidate[] = [];
    const completed: unknown[] = [];
    const answer = await readTemplate(async (candidate) => {
      asked.push(candidate);
      return { complete: async (result) => void completed.push(result) };
    });
    expect(answer).toContain("TEMPLATE-7731");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      actorId: "someone",
      botId: holder,
      toolRef: "skills/read_skill_asset",
      effect: "read",
      scope: "skills",
      args: { skillId: withAssets, path: "assets/template.html" },
    });
    expect(completed).toHaveLength(1);
    expect(String(JSON.stringify(completed[0]))).toContain("TEMPLATE-7731");
  });

  test("a refusal at the gate reads nothing and says why", async () => {
    const answer = await readTemplate(async () => {
      throw new ApprovalRefusedError("本人设了先问，这次没有批准。");
    });
    expect(answer).not.toContain("TEMPLATE-7731");
    expect(answer).toContain("本人设了先问，这次没有批准。");
  });

  test("an answer already decided is replayed without reading again", async () => {
    const answer = await readTemplate(async () => ({
      replay: { text: "REPLAYED-4410", isError: false },
      complete: async () => {},
    }));
    expect(answer).toContain("REPLAYED-4410");
    expect(answer).not.toContain("TEMPLATE-7731");
  });
});
