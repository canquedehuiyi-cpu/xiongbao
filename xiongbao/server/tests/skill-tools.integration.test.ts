import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import type { ActionPolicy } from "../src/computer/policy";
import { createDatabase } from "../src/db/client";
import {
  agents,
  mcpServers,
  mcpTools,
  skills,
  skillTools,
  users,
} from "../src/db/schema";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { credentialDouble } from "./support/credential-double";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A skill saying which tools it needs, and that saying so grants nothing.
 *
 * The declaration is the unit retrieval will select over: a model picks a skill from its summary, and
 * the skill says which tools to load. The property that has to hold for that to be safe is the one
 * asserted hardest here — anybody signed in may write a skill, so if naming a tool could make it
 * callable, writing a skill would be a way to grant yourself one.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);

const policy: ActionPolicy = { mode: "enforce", deny: [], allow: ["true"] };

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: credentialDouble(),
  encryptionKey: "x".repeat(44),
  policy: () => policy,
});

const suite = randomUUID().slice(0, 8);
const author = `user_author_${suite}`;
const bot = `agent_${suite}`;
const server = `server_${suite}`;
const skill = `skill-${suite}`;
const otherSkill = `other-skill-${suite}`;

/** Two tools on one server. The Bot below is granted the first and not the second. */
const heldRef = `${server}/search`;
const withheldRef = `${server}/delete_everything`;

const actor = { id: author, isAdmin: true };

/**
 * The author's own tenant, which holds the Bot and every skill here: each save, grant and read is a
 * request they make, so it runs in their frame. Their account row, the server (the team's, as an
 * administrator's add writes it, G01-E P10) and the sweep after the file are the deployment's, and run
 * as `platform`.
 */
const asAuthor = <T>(fn: () => Promise<T>) => runAsTenant(author, fn);

beforeAll(async () => {
  await runAsTenant("platform", () =>
    database
      .insert(users)
      .values({ id: author, email: `${author}@example.test`, name: author })
      .onConflictDoNothing(),
  );
  // The server as an administrator's add leaves it: the team's, with its two tools (G01-E P10; a
  // person's frame can no longer write either, 0127).
  await runAsTenant("platform", async () => {
    await database
      .insert(mcpServers)
      .values({
        tenantId: "team",
        id: server,
        title: "A test server",
        vendor: "Test",
        url: "https://mcp.example.invalid/v1",
      })
      .onConflictDoNothing();
    await database
      .insert(mcpTools)
      .values([
        {
          tenantId: "team",
          serverId: server,
          name: "search",
          description: "Find things.",
        },
        {
          tenantId: "team",
          serverId: server,
          name: "delete_everything",
          description: "Do not.",
        },
      ])
      .onConflictDoNothing();
  });
  await asAuthor(async () => {
    await database
      .insert(agents)
      .values({ id: bot, name: bot, type: "remote_ag_ui", configuration: {} })
      .onConflictDoNothing();

    // The Bot holds exactly one of the two.
    await store.grant("mcp", heldRef, bot, "admin@xiongbao.local");
  });
});

afterAll(() =>
  runAsTenant("platform", async () => {
    await database
      .delete(skills)
      .where(inArray(skills.slug, [skill, otherSkill]));
    await database.delete(mcpServers).where(eq(mcpServers.id, server));
    await database.delete(agents).where(eq(agents.id, bot));
    await database.delete(users).where(eq(users.id, author));
  }),
);

async function saveSkill(tools: string[] | undefined, slug = skill) {
  await store.installSkill({
    slug,
    title: "A test skill",
    summary: "For a test.",
    instructions: "Do the thing.",
    ownerUserId: null,
    ...(tools === undefined ? {} : { tools }),
    by: "admin@xiongbao.local",
  });
}

const declaredBy = async (slug: string) =>
  (await store.listSkills(actor)).find((row) => row.slug === slug)?.tools ?? [];

describe("a skill declaring the tools it needs", () => {
  test("keeps what it was given, and reads it back", () =>
    asAuthor(async () => {
      await saveSkill([heldRef]);
      expect(await declaredBy(skill)).toEqual([heldRef]);
    }));

  test("a second save says what the skill needs now, rather than adding to it", () =>
    asAuthor(async () => {
      // A set the author is editing. Merging would leave removing one with no gesture for it.
      await saveSkill([withheldRef]);
      expect(await declaredBy(skill)).toEqual([withheldRef]);
    }));

  test("saving without the field leaves the declarations alone", () =>
    asAuthor(async () => {
      // So a caller written before this field existed does not silently clear one.
      await saveSkill(undefined);
      expect(await declaredBy(skill)).toEqual([withheldRef]);
    }));

  test("an empty list is how a skill stops asking for anything", () =>
    asAuthor(async () => {
      await saveSkill([]);
      expect(await declaredBy(skill)).toEqual([]);
    }));

  test("refuses a ref naming no tool this deployment has seen", () =>
    asAuthor(async () => {
      // A typo is an error where it was written, rather than a skill that quietly selects nothing.
      await expect(
        saveSkill([`${server}/no_such_tool`]),
      ).rejects.toBeInstanceOf(PluginRefusedError);
    }));

  test("refuses the whole save rather than keeping the refs that were fine", () =>
    asAuthor(async () => {
      await saveSkill([heldRef]);
      await expect(
        saveSkill([heldRef, `${server}/no_such_tool`]),
      ).rejects.toBeInstanceOf(PluginRefusedError);
      // Unchanged, not half-written.
      expect(await declaredBy(skill)).toEqual([heldRef]);
    }));

  // M3: "accepts the web research roles" case is not adopted: This product has no @research
  // role (no researchRoleFor in plugins/catalogue; plugins session), so every @research ref is refused.

  test("still refuses a research role that does not exist", () =>
    asAuthor(async () => {
      await expect(saveSkill(["@research/browse"])).rejects.toBeInstanceOf(
        PluginRefusedError,
      );
    }));

  test("duplicates in one save are stored once", () =>
    asAuthor(async () => {
      await saveSkill([heldRef, heldRef]);
      expect(await declaredBy(skill)).toEqual([heldRef]);
    }));
});

describe("declaring a tool is not granting it", () => {
  test("a declared tool the Bot does not hold is still not callable", () =>
    asAuthor(async () => {
      /*
       * THE property. Any signed-in person may write a skill, which is only safe while writing one
       * adds no capability. If this ever fails, the one surface deliberately not an administrator's has
       * become the way around every surface that is.
       */
      await saveSkill([heldRef, withheldRef]);
      await store.grant("skill", skill, bot, "admin@xiongbao.local");

      const held = await store.listForAgent(bot);
      const callable = held.tools.map((tool) => tool.ref);

      expect(callable).toContain(heldRef);
      expect(callable).not.toContain(withheldRef);
    }));

  test("the declaration still travels, so selection can intersect it", () =>
    asAuthor(async () => {
      // Carried alongside what may be called rather than folded into it: the runtime needs to know what
      // the skill asked for in order to narrow, and narrowing is the opposite of widening.
      const held = await store.listForAgent(bot);
      const mine = held.skills.find((row) => row.slug === skill);
      expect(mine?.tools).toEqual([withheldRef, heldRef].sort());
    }));

  test("granting a skill does not grant the tools it names", () =>
    asAuthor(async () => {
      // Same property from the grant surface's side: the skill grant above added a skill and nothing
      // else, so the tool the Bot was never granted is still absent.
      const [row] = await database
        .select()
        .from(skillTools)
        .where(eq(skillTools.ref, withheldRef));
      expect(row).toBeDefined();

      const held = await store.listForAgent(bot);
      expect(held.tools.map((tool) => tool.ref)).not.toContain(withheldRef);
    }));
});

describe("a skill going away", () => {
  test("takes its declarations with it", () =>
    asAuthor(async () => {
      await saveSkill([heldRef], otherSkill);
      expect(await declaredBy(otherSkill)).toEqual([heldRef]);

      await store.uninstallSkill(otherSkill, "admin@xiongbao.local");

      const left = await database
        .select()
        .from(skillTools)
        .where(eq(skillTools.skillId, otherSkill));
      expect(left).toHaveLength(0);
    }));
});

afterAll(async () => {
  await database.$client.close();
});
