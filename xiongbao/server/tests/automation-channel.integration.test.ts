import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  automations,
  channels,
  intelligenceChannelMappings,
  users,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * An automation's own conversation (docs/specs/2026-12-11-automation-own-conversation-design.md).
 *
 * Every firing of a Waker automation used to land in the person's direct conversation with that
 * Waker, the one they hand work to by hand: a scheduled result arrived in the middle of a manual
 * research turn, and that turn never delivered. Each automation now keeps one conversation of its
 * own, and the direct conversation never picks it.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profileStore = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const store = createChannelStore(
  database,
  profileStore,
  createThreadIdentity("test-deployment"),
);

const testPrefix = `automation-channel-${randomUUID()}`;
const createdUserIds: string[] = [];
const createdAgentIds: string[] = [];
const createdAutomationIds: string[] = [];

afterEach(async () => {
  await runAsTenant("platform", async () => {
    for (const automationId of createdAutomationIds.splice(0)) {
      const [row] = await database
        .select({ channelId: automations.channelId })
        .from(automations)
        .where(eq(automations.id, automationId));
      await database
        .delete(automations)
        .where(eq(automations.id, automationId));
      if (row?.channelId) await dropChannel(row.channelId);
    }
    for (const userId of createdUserIds) {
      const owned = await database
        .select({ id: channels.id })
        .from(intelligenceChannelMappings)
        .innerJoin(
          channels,
          eq(channels.id, intelligenceChannelMappings.channelId),
        )
        .where(eq(intelligenceChannelMappings.userId, userId));
      for (const { id } of owned) await dropChannel(id);
    }
    for (const agentId of createdAgentIds.splice(0)) {
      await database
        .delete(agentProfiles)
        .where(eq(agentProfiles.agentId, agentId));
      await database.delete(agents).where(eq(agents.id, agentId));
    }
    for (const userId of createdUserIds.splice(0)) {
      await database.delete(users).where(eq(users.id, userId));
    }
  });
});

afterAll(async () => {
  await database.$client.close();
});

async function dropChannel(channelId: string) {
  await database
    .delete(intelligenceChannelMappings)
    .where(eq(intelligenceChannelMappings.channelId, channelId));
  await database.delete(channels).where(eq(channels.id, channelId));
}

function as<T>(actor: AgentActor, work: () => T): T {
  return runAsTenant(actor.id, work);
}

async function createUser(): Promise<AgentActor> {
  const id = `${testPrefix}-user-${randomUUID()}`;
  await runAsTenant(id, () =>
    database.insert(users).values({
      id,
      email: `${id}@example.test`,
      name: "Automation Channel Test User",
    }),
  );
  createdUserIds.push(id);
  return { id, role: "user" };
}

async function createAgent(owner: AgentActor, name = "巡检熊宝") {
  const profile = await profileStore.create(owner, {
    name,
    title: "Operations",
    roleDescription: "Runs the daily check.",
    visibility: "private",
  });
  createdAgentIds.push(profile.id);
  return profile.id;
}

async function createAutomation(
  owner: AgentActor,
  agentId: string,
  name = "每日巡检",
) {
  const [row] = await database
    .insert(automations)
    .values({
      tenantId: owner.id,
      name,
      target: { kind: "waker", agentId, instruction: "巡检一遍" },
    })
    .returning({ id: automations.id, name: automations.name });
  if (!row) throw new Error("automation not inserted");
  createdAutomationIds.push(row.id);
  return row;
}

/** What the roster calls it: the title, which the roster shows before any summary. */
async function titleOf(channelId: string) {
  const [row] = await database
    .select({ title: channels.title })
    .from(channels)
    .where(eq(channels.id, channelId));
  return row?.title ?? null;
}

async function storedChannelOf(automationId: string) {
  const [row] = await database
    .select({ channelId: automations.channelId })
    .from(automations)
    .where(eq(automations.id, automationId));
  return row?.channelId ?? null;
}

describe("an automation's own conversation", () => {
  test("is made once, named after the automation, and remembered on the automation", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const automation = await createAutomation(owner, agentId);

      const first = await store.forAutomation(owner, automation, agentId);
      const second = await store.forAutomation(owner, automation, agentId);

      expect(second.id).toBe(first.id);
      expect(second.threadId).toBe(first.threadId);
      expect(first.agentIds).toEqual([agentId]);
      expect(await titleOf(first.id)).toBe("自动任务：每日巡检");
      expect(await storedChannelOf(automation.id)).toBe(first.id);
    });
  });

  test("is never the person's direct conversation with that Waker", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const direct = await store.direct(owner, agentId);
      const automation = await createAutomation(owner, agentId);

      const own = await store.forAutomation(owner, automation, agentId);

      expect(own.id).not.toBe(direct.id);
      expect(own.threadId).not.toBe(direct.threadId);
    });
  });

  test("is not what the direct conversation finds, even when it is the only one", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const automation = await createAutomation(owner, agentId);
      const own = await store.forAutomation(owner, automation, agentId);

      const direct = await store.direct(owner, agentId);

      expect(direct.id).not.toBe(own.id);
      expect(direct.agentIds).toEqual([agentId]);
    });
  });

  test("two automations of the same Waker get one conversation each", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const daily = await createAutomation(owner, agentId, "每日巡检");
      const weekly = await createAutomation(owner, agentId, "每周汇总");

      const a = await store.forAutomation(owner, daily, agentId);
      const b = await store.forAutomation(owner, weekly, agentId);

      expect(a.id).not.toBe(b.id);
      expect(await titleOf(b.id)).toBe("自动任务：每周汇总");
    });
  });

  test("a deleted one is replaced by a new one on the next firing", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const automation = await createAutomation(owner, agentId);
      const first = await store.forAutomation(owner, automation, agentId);
      await store.softDelete(owner, first.id);

      const next = await store.forAutomation(owner, automation, agentId);

      expect(next.id).not.toBe(first.id);
      expect(await storedChannelOf(automation.id)).toBe(next.id);
      await runAsTenant("platform", () => dropChannel(first.id));
    });
  });

  test("stays out of the direct conversation after the automation moves to another Waker", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const first = await createAgent(owner, "巡检熊宝");
      const second = await createAgent(owner, "汇总熊宝");
      const automation = await createAutomation(owner, first);
      const before = await store.forAutomation(owner, automation, first);

      // The automation now targets another Waker: its next firing gets a conversation with that one.
      const after = await store.forAutomation(owner, automation, second);
      expect(after.id).not.toBe(before.id);
      expect(await storedChannelOf(automation.id)).toBe(after.id);

      // The first Waker's direct conversation is still not the old automation transcript.
      const direct = await store.direct(owner, first);
      expect(direct.id).not.toBe(before.id);
    });
  });

  test("the conversation list says which conversations are an automation's own", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const direct = await store.direct(owner, agentId);
      const automation = await createAutomation(owner, agentId);
      const own = await store.forAutomation(owner, automation, agentId);

      const page = await store.list(owner);
      const byId = new Map(
        page.channels.map((channel) => [channel.id, channel]),
      );
      expect(byId.get(own.id)?.automation).toBe(true);
      expect(byId.get(direct.id)?.automation).toBe(false);
    });
  });

  test("two firings asking at the same moment get the same conversation", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const automation = await createAutomation(owner, agentId);

      const [first, second] = await Promise.all([
        store.forAutomation(owner, automation, agentId),
        store.forAutomation(owner, automation, agentId),
      ]);

      expect(second.id).toBe(first.id);
      expect(await storedChannelOf(automation.id)).toBe(first.id);
    });
  });
});
