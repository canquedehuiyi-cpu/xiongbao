import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, sql } from "drizzle-orm";
import { MCPMock } from "@copilotkit/aimock/mcp";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createHandoffDesk, HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import { createAuditStore } from "../src/audit";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents as agentTable,
  credentials,
  mcpServers,
  mcpTools,
  pluginGrants,
  skills as skillTable,
  skillTools,
  users,
  workItems,
} from "../src/db/schema";
import { createPluginStore } from "../src/plugins/store";
import { grantedSkills } from "../src/plugins/tools";
import { pickedSkillGuidance } from "../src/plugins/picked-skill";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import {
  type LoadedTenantPackage,
  loadTenantPackage,
  synchronizeTenantPackage,
} from "../src/tenant-package";
import {
  type PackageTeam,
  teamChannels,
  teamLeadPrompts,
} from "../src/tenant-package-capabilities";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * L0, from the package files to a tool call, in one piece (移植方案 §8 L3).
 *
 * Every stage here has its own suite: the sync is unit-tested with synthetic packages, the skill
 * pick with private skills, the desk with synthetic Bots, the connectors with catalogue apps. A
 * chain of green units is not a green chain — the seams between them are exactly where a real
 * package stops matching what the fixtures assumed, and one did: the assembler writes a skill's
 * `runnable` grade under `_porting`, the loader read only a top-level `runnable`, and every
 * audited-blocked skill of the ported package loaded as `full` until this file walked the whole
 * path and found it.
 *
 * The real package under test is `examples/xiongbao`, by a path resolved from THIS FILE, not from
 * the working directory: a test's truth must not depend on where bun happened to be started.
 *
 * 交付前审计 T-17 took the WorkBuddy marketplace snapshots (`redistributable: false`) out of that
 * package, and with them its only team and its connectors. The team hop and the connector call still
 * have to be walked against the real sync, so this file adds a team of two and one connector of its
 * own to the loaded package before syncing it -- folded the way the loader folds a `teams.yaml`
 * (`teamChannels`, `teamLeadPrompts`), so the sync sees exactly what it would see from files.
 * Only the model is played. Everything else — the files, the sync, row security, the queue, the
 * MCP wire — is the deployment's own code against PostgreSQL.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const OWNER = `port-l0-owner-${suite}`;
/** The vault and the store must seal and read with the same key. */
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const auditRows: { eventType: string; payload: Record<string, unknown> }[] = [];
const persisting = createAuditStore(database);
const auditStore = {
  insert: async (event: Parameters<typeof persisting.insert>[0]) => {
    auditRows.push({
      eventType: event.eventType,
      payload: (event.payload ?? {}) as Record<string, unknown>,
    });
    await persisting.insert(event);
  },
};

const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const queue = createWorkQueue(database);

const pluginStore = createPluginStore({
  database,
  auditStore,
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  // The connector's name is looked up before every request (net/outbound-guard.ts). Not by the machine's
  // resolver: one that did not answer kept this file's connector test until its time limit.
  outboundLookup: async () => [{ address: "93.184.216.34", family: 4 }],
});

/** The deployment's own grant check, read per hop: `index.ts` builds exactly this. */
const desk = createHandoffDesk({
  queue,
  profiles,
  actorFor: async (id) => ({ id, role: "user" as const }),
  mayAddress: async (fromBotId, toBotId) =>
    (
      await pluginStore.botsReachableFrom(fromBotId).catch(() => [] as string[])
    ).includes(toBotId),
  auditStore,
  caps: { maxDepth: 2, maxPerRun: 3 },
});

/*
 * The package, by a path anchored to this file. `../examples/xiongbao` would be read against the
 * working directory, which is whoever started bun's choice, not the test's.
 */
const shipped = await loadTenantPackage(
  fileURLToPath(new URL("../../examples/xiongbao", import.meta.url)),
);

/** The team this file brings: a lead who may hand work to one member. */
const LEAD = "port-l0-team-lead";
const MEMBER = "port-l0-product-manager";
const teamMember = (id: string, name: string, title: string) => ({
  id,
  name,
  title,
  roleDescription: `端到端测试里的${title}。`,
  avatarSeed: id,
  portrait: "programmer" as const,
  department: "研发部",
  type: "built_in" as const,
  configuration: { systemPrompt: `你是${title}。` },
  skills: [] as string[],
});
const teams: PackageTeam[] = [
  {
    id: "port-l0-team",
    name: "端到端测试组",
    description: "一个组长带一个产品经理。",
    lead: LEAD,
    members: [{ id: MEMBER, role: "产品经理" }],
    address: [{ from: LEAD, to: [MEMBER] }],
  },
];
const loaded: LoadedTenantPackage = {
  ...shipped,
  agents: teamLeadPrompts(
    [
      ...shipped.agents,
      teamMember(LEAD, "测试组长", "测试组组长"),
      teamMember(MEMBER, "测试产品经理", "测试组产品经理"),
    ],
    teams,
  ),
  channels: [...shipped.channels, ...teamChannels(teams)],
  teams,
  connectors: [
    {
      id: "tapd",
      title: "TAPD",
      vendor: "腾讯",
      url: "https://websocket.tapd.cn/mcp/mcp",
      host: "websocket.tapd.cn",
      auth: "deployment-bearer",
      credentialEnv: "TAPD_MCP_CREDENTIAL_ID",
      docsUrl: null,
    },
  ],
};

/*
 * The tapd connector above declares `credential_env: TAPD_MCP_CREDENTIAL_ID`, and the value being set is
 * what turns 「待绑定」into a bound server: the sync stores it through the vault and stamps the
 * server row. Set before the sync, unset after the file, as a deployment's environment is.
 */
const TAPD_TOKEN = `port-l0-tapd-token-${suite}`;
process.env.TAPD_MCP_CREDENTIAL_ID = TAPD_TOKEN;

await runAsTenant("platform", () =>
  synchronizeTenantPackage(database, loaded, [], {
    encryptionKey: ENCRYPTION_KEY,
    credentials: createCredentialStore(database),
  }),
);

await runAsTenant("platform", () =>
  database
    .insert(users)
    .values({ id: OWNER, email: `${OWNER}@example.test`, name: OWNER })
    .onConflictDoNothing(),
);

const packageAgentIds = loaded.agents.map((agent) => agent.id);
const packageSkillSlugs = loaded.skills.map((skill) => skill.slug);

const agentRows = () =>
  runAsTenant("platform", () =>
    database
      .select({ id: agentTable.id })
      .from(agentTable)
      .where(inArray(agentTable.id, packageAgentIds)),
  );

const skillRow = async (slug: string) =>
  (
    await runAsTenant("platform", () =>
      database
        .select({ id: skillTable.id, runnable: skillTable.runnable })
        .from(skillTable)
        .where(eq(skillTable.id, slug))
        .limit(1),
    )
  )[0];

const botGrant = async () =>
  (
    await runAsTenant("platform", () =>
      database
        .select()
        .from(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, "bot"),
            eq(pluginGrants.agentId, LEAD),
            eq(pluginGrants.ref, MEMBER),
          ),
        )
        .limit(1),
    )
  )[0];

const refusals = (reason: string) =>
  auditRows.filter(
    (row) =>
      row.eventType === "agent.handoff_refused" &&
      row.payload.reason === reason,
  );

/** A hop from the lead, as the run the lead is in would send it. */
const leadSends = (depth: number) =>
  runAsTenant(OWNER, () =>
    desk.send({
      from: {
        botId: LEAD,
        actorId: OWNER,
        runId: `run-${suite}`,
        threadId: `thread-${suite}`,
        depth,
      },
      target: MEMBER,
      envelope: {
        task: "把登录页的验收标准整理成一份可勾选的清单",
        expecting: "一份验收清单",
      },
    }),
  );

afterAll(async () => {
  await runAsTenant("platform", async () => {
    // The hop rows this file queued, by the actor their payload carries (a hop's key is a hash
    // pair, so a prefix matches nothing — the same sweep agent-handoff-endtoend uses).
    await database
      .delete(workItems)
      .where(sql`${workItems.payload}->>'actorId' = ${OWNER}`);
    // What the tool listing of the mock left behind: a redeploy refreshes it from the real URL,
    // so a stale row is a dead name, and a dead name in a picker is worse than none.
    await database.delete(mcpTools).where(eq(mcpTools.serverId, "tapd"));
    // The credential this file's environment bound, and the pointer to it: the row is this
    // suite's plaintext, nobody else's.
    await database
      .update(mcpServers)
      .set({ credentialId: null })
      .where(eq(mcpServers.id, "tapd"));
    await database.delete(credentials).where(eq(credentials.keyId, "mcp-tapd"));
    // The tool grant the lead held, in the owner's frame where it was written.
    await database
      .delete(pluginGrants)
      .where(
        and(
          eq(pluginGrants.kind, "mcp"),
          eq(pluginGrants.agentId, LEAD),
          eq(pluginGrants.ref, "tapd/list_issues"),
        ),
      );
  });
  await runAsTenant(OWNER, async () => {
    await database
      .delete(pluginGrants)
      .where(and(eq(pluginGrants.kind, "mcp"), eq(pluginGrants.agentId, LEAD)));
  });
  await runAsTenant("platform", () =>
    database.delete(users).where(eq(users.id, OWNER)),
  );
  delete process.env.TAPD_MCP_CREDENTIAL_ID;
  await database.$client.close();
});

describe("the shipped package, end to end", () => {
  test("every one of the package's 员工 is on the roster, with a unique avatar seed", async () => {
    // The shipped six (five seeds and the coach) and this file's team of two.
    expect(shipped.agents).toHaveLength(6);
    expect(loaded.agents).toHaveLength(8);
    expect(await agentRows()).toHaveLength(8);

    const seeded = await runAsTenant("platform", () =>
      database
        .select({
          agentId: agentProfiles.agentId,
          seed: agentProfiles.avatarSeed,
        })
        .from(agentProfiles)
        .where(inArray(agentProfiles.agentId, packageAgentIds)),
    );
    expect(seeded).toHaveLength(8);
    expect(new Set(seeded.map((row) => row.seed)).size).toBe(8);
  });

  test("the audit's grades reach the database: blocked skills are blocked, not silently full", async () => {
    /*
     * The gap this chain exists to catch: the assembler writes the grade under `_porting`, the
     * loader used to read only a top-level `runnable`, and the whole package loaded as `full` —
     * 「暂不可用」skills advertised as 完整可用. Six of the skills still shipped are graded blocked
     * (交付前审计 T-17 took the rest out with the marketplace snapshots).
     */
    const blocked = loaded.skills.filter(
      (skill) => skill.runnable === "blocked",
    );
    expect(blocked).toHaveLength(6);
    expect(blocked.map((skill) => skill.slug)).toContain("bot-creator");

    // Every slug the package declares landed, with the grade the audit gave it.
    const rows = await runAsTenant("platform", () =>
      database
        .select({ id: skillTable.id, runnable: skillTable.runnable })
        .from(skillTable)
        .where(inArray(skillTable.id, packageSkillSlugs)),
    );
    expect(rows).toHaveLength(loaded.skills.length);
    const gradeOf = new Map(rows.map((row) => [row.id, row.runnable]));
    for (const skill of loaded.skills) {
      expect(gradeOf.get(skill.slug)).toBe(skill.runnable);
    }
    expect((await skillRow("bot-creator"))?.runnable).toBe("blocked");

    /*
     * R18's other half: a badge without a reason under it is the "badged but unexplained" state
     * R18 forbids. Every blocked row must carry the audit rule id and the citation; every full row
     * must carry neither — null is "not graded" or "nothing missing", never "unexplained".
     */
    const grades = await runAsTenant("platform", () =>
      database
        .select({
          id: skillTable.id,
          runnable: skillTable.runnable,
          blockedReason: skillTable.blockedReason,
          blockedReasonRef: skillTable.blockedReasonRef,
        })
        .from(skillTable)
        .where(inArray(skillTable.id, packageSkillSlugs)),
    );
    const reasonRows = grades.filter((row) => row.runnable === "blocked");
    expect(reasonRows).toHaveLength(6);
    for (const row of reasonRows) {
      expect(row.blockedReason, row.id).toBeTruthy();
      expect(row.blockedReasonRef, row.id).toBeTruthy();
    }
    expect(reasonRows.map((row) => row.id)).toContain("bot-creator");

    /*
     * `degraded` 同理：部分可用必须说清缺什么（还在包里的是 `engineering-workflow` 一条）。
     * 一条没有理由的 degraded 和被静默升成 full 一样，都只是换了颜色的谎。
     */
    const degradedRows = grades.filter((row) => row.runnable === "degraded");
    expect(degradedRows).toHaveLength(1);
    // 两类降级：附件按文件级账本判缺（`missing-asset-references`），以及规则表的
    // `references-without-assets`（正文引用了 references/，包内连目录都没有）。
    const DEGRADE_RULES = new Set([
      "missing-asset-references",
      "references-without-assets",
    ]);
    for (const row of degradedRows) {
      expect(DEGRADE_RULES.has(String(row.blockedReason)), row.id).toBe(true);
      expect(row.blockedReasonRef, row.id).toBeTruthy();
    }
    const fullWithReason = grades.filter(
      (row) =>
        row.runnable === "full" && (row.blockedReason || row.blockedReasonRef),
    );
    expect(fullWithReason).toHaveLength(0);
    const botCreator = grades.find((row) => row.id === "bot-creator");
    expect(botCreator?.blockedReason).toBe("unknown-mcp-server");
    expect(botCreator?.blockedReasonRef).toContain("mcp__staffing__list_staff");
  });

  test("a picked skill's instructions reach the run, and declaring tools grants none", async () => {
    // The run's own frame: a person types `/bot-creator …` to a Bot that holds the skill.
    const held = await runAsTenant(OWNER, () =>
      grantedSkills({ store: pluginStore, botId: "general-assistant" }),
    );
    expect(held.map((skill) => skill.slug)).toContain("bot-creator");

    const guidance = pickedSkillGuidance(
      {
        messages: [
          {
            id: "q",
            role: "user" as const,
            content: "/bot-creator 帮我造一个员工",
          },
        ],
      },
      held,
    );
    expect(guidance).toContain("bot-creator");
    // The instructions are the package's own stored text, not a guess from the name: a sentence
    // that exists only inside the skill body.
    expect(guidance).toContain("mcp__staffing__list_staff");

    /*
     * 档位从存储一路到 prompt 不许掉：`bot-creator` 是 blocked（缺 `mcp__staffing__*`），徽章只挂在
     * 卡片上，模型看不见。若 `grantedSkills` 漏搬这三个字段，这里拿到的是「照做」而不是「跑不了」。
     */
    expect(guidance).toContain(
      "This deployment cannot run this skill as written",
    );
    expect(held.find((skill) => skill.slug === "bot-creator")?.runnable).toBe(
      "blocked",
    );

    // A declaration is a selector, not a grant (§4): no package skill declares a tool into
    // existence, so nothing is offered because a skill named it.
    const declared = await runAsTenant("platform", () =>
      database
        .select({ ref: skillTools.ref })
        .from(skillTools)
        .where(inArray(skillTools.skillId, packageSkillSlugs)),
    );
    expect(declared).toEqual([]);

    const offered = await runAsTenant(OWNER, () =>
      pluginStore.listForAgent("general-assistant"),
    );
    const granted = new Set(
      (
        await runAsTenant(OWNER, () =>
          database
            .select({ ref: pluginGrants.ref })
            .from(pluginGrants)
            .where(
              and(
                eq(pluginGrants.kind, "mcp"),
                eq(pluginGrants.agentId, "general-assistant"),
              ),
            ),
        )
      ).map((row) => row.ref),
    );
    for (const tool of offered.tools) {
      expect(granted.has(tool.ref)).toBe(true);
    }
  });

  test("a team lead hands work to a member, and what allows it is the grant the package wrote", async () => {
    const outcome = await leadSends(0);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.to).toBe(MEMBER);

    // The hop is a row, and only a row: the asking run and the delivery never speak directly.
    const queued = await runAsTenant("platform", () =>
      database
        .select({ payload: workItems.payload })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, HANDOFF_KIND),
            sql`${workItems.payload}->>'actorId' = ${OWNER}`,
          ),
        ),
    );
    expect(
      queued.some((row) => JSON.stringify(row.payload).includes(MEMBER)),
    ).toBe(true);

    // Another replica, sharing nothing but the row: the delivery reads what the ask wrote.
    const delivered: { work: { toBotId: string; threadId: string } }[] = [];
    const runner = createHandoffRunner({
      queue: createWorkQueue(database),
      owner: `replica-${suite}`,
      sign: () => "signed",
      auditStore,
      delivery: {
        deliver: async ({ work }) => {
          delivered.push({ work });
          return { answer: null };
        },
      },
    });
    await runner.sweep();
    expect(
      delivered.some(
        ({ work }) =>
          work.toBotId === MEMBER && work.threadId === `thread-${suite}`,
      ),
    ).toBe(true);

    // The grant is the whole contract. Take it away, the same ask is refused — and the refusal is
    // an answer, not an error, with its reason on the trail.
    const grant = await botGrant();
    expect(grant).toBeDefined();
    await runAsTenant("platform", () =>
      database
        .delete(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, "bot"),
            eq(pluginGrants.agentId, LEAD),
            eq(pluginGrants.ref, MEMBER),
          ),
        ),
    );
    const refused = await leadSends(0);
    expect(refused.ok).toBe(false);
    expect(refusals("not_granted").length).toBeGreaterThan(0);

    // Leave the deployment as it was found: the package's own grant, restored verbatim.
    await runAsTenant("platform", () =>
      database.insert(pluginGrants).values(grant!),
    );
    const restored = await botGrant();
    expect(restored).toBeDefined();
  });

  test("a chain stops at the depth cap, however politely it asks", async () => {
    // depth 2 with maxDepth 2: A asked B, B asked C, and C reaching for D is where it stops.
    const outcome = await leadSends(2);
    expect(outcome.ok).toBe(false);
    const hits = refusals("depth_cap");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.payload.bot).toBe(LEAD);
  });

  test("a declared connector binds a credential, lists, grants a tool, and calls it", async () => {
    // Bound, not 「待绑定」: the sync read credential_env through the vault this file handed it.
    const [server] = await runAsTenant("platform", () =>
      database
        .select({ id: mcpServers.id, credentialId: mcpServers.credentialId })
        .from(mcpServers)
        .where(eq(mcpServers.id, "tapd"))
        .limit(1),
    );
    expect(server).toBeDefined();
    expect(server?.credentialId).not.toBeNull();

    // The real MCP wire, against a mock that speaks the protocol: the package's URL is where the
    // deployment would go, and this file answers there.
    const mock = new MCPMock();
    mock.addTool({
      name: "list_issues",
      description: "List the issues a project holds.",
      inputSchema: { type: "object", properties: {} },
    });
    mock.onToolCall("list_issues", () => "3 open issues on the board");
    const mockUrl = await mock.start();
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("https://websocket.tapd.cn")) {
        return realFetch(mockUrl, init);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      // The administrator's refresh, as the Plugins page runs it.
      await runAsTenant("platform", () =>
        pluginStore.refreshTools("tapd", OWNER),
      );
      const listed = await runAsTenant("platform", () =>
        database
          .select({ name: mcpTools.name })
          .from(mcpTools)
          .where(eq(mcpTools.serverId, "tapd")),
      );
      expect(listed.map((row) => row.name)).toContain("list_issues");

      // Granting is still an administrator's decision; the package never granted a tool.
      await runAsTenant(OWNER, () =>
        pluginStore.grant("mcp", "tapd/list_issues", LEAD, OWNER),
      );

      // The employee calls it, and the answer crosses the wire both ways.
      const result = await runAsTenant(OWNER, () =>
        pluginStore.callTool({
          ref: "tapd/list_issues",
          args: {},
          botId: LEAD,
          actorId: OWNER,
        }),
      );
      expect(result.isError).toBe(false);
      expect(result.text).toBe("3 open issues on the board");
    } finally {
      globalThis.fetch = realFetch;
      await mock.stop?.();
    }
  });
});
