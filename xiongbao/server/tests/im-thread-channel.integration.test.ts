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
  channels,
  intelligenceChannelMappings,
  users,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A chat app group thread's own conversation (飞书群聊准入, 借鉴 DeepSeek super-agent).
 *
 * What a person asks XiongBao in a Feishu group thread is answered back to that group, so it runs in
 * a conversation of that thread's own: one per person, Bot and thread, never the person's direct
 * conversation, and never picked as it, so nothing said privately is in its history.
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

const testPrefix = `im-thread-channel-${randomUUID()}`;
const createdUserIds: string[] = [];
const createdAgentIds: string[] = [];

afterEach(async () => {
  await runAsTenant("platform", async () => {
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
      name: "IM Thread Channel Test User",
    }),
  );
  createdUserIds.push(id);
  return { id, role: "user" };
}

async function createAgent(owner: AgentActor, name = "代码熊") {
  const profile = await profileStore.create(owner, {
    name,
    title: "Operations",
    roleDescription: "Fixes bugs.",
    visibility: "private",
  });
  createdAgentIds.push(profile.id);
  return profile.id;
}

/** What the roster calls it, and the thread it marks. */
async function rowOf(channelId: string) {
  const [row] = await database
    .select({ title: channels.title, imThread: channels.imThread })
    .from(channels)
    .where(eq(channels.id, channelId));
  return row ?? null;
}

const THREAD = {
  key: "feishu:chatconn_1:oc_team:om_root",
  title: "飞书群聊：查一下线上报错",
};

describe("a chat app group thread's own conversation", () => {
  test("is made once per thread, named and marked, and listed as one", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);

      const first = await store.forImThread(owner, THREAD, agentId);
      const second = await store.forImThread(owner, THREAD, agentId);
      const other = await store.forImThread(
        owner,
        { key: "feishu:chatconn_1:oc_team:om_other", title: "飞书群聊：别的" },
        agentId,
      );

      expect(second.id).toBe(first.id);
      expect(first.agentIds).toEqual([agentId]);
      expect(other.id).not.toBe(first.id);
      expect(await rowOf(first.id)).toEqual({
        title: THREAD.title,
        imThread: THREAD.key,
      });
      const listed = (await store.list(owner)).channels.find(
        (channel) => channel.id === first.id,
      );
      expect(listed?.imThread).toBe(true);
      expect(listed?.automation).toBe(false);
    });
  });

  test("is never the person's direct conversation, even when it is the only one", async () => {
    const owner = await createUser();
    await as(owner, async () => {
      const agentId = await createAgent(owner);
      const own = await store.forImThread(owner, THREAD, agentId);

      const direct = await store.direct(owner, agentId);

      expect(direct.id).not.toBe(own.id);
      expect(direct.threadId).not.toBe(own.threadId);
      expect((await rowOf(direct.id))?.imThread).toBeNull();
      // And the thread's own is still the thread's, after the direct one exists.
      expect((await store.forImThread(owner, THREAD, agentId)).id).toBe(own.id);
    });
  });

  test("names the Bot the person last worked with in that thread, and only theirs", async () => {
    const owner = await createUser();
    const other = await createUser();
    await as(owner, async () => {
      const coder = await createAgent(owner, "代码熊");
      const writer = await createAgent(owner, "文档熊");
      expect(await store.imThreadAgent(owner, THREAD.key)).toBeNull();

      const first = await store.forImThread(owner, THREAD, coder);
      await store.recordActivity(owner, first.id, {
        text: "查一下报错",
        agentId: null,
        at: new Date("2026-12-18T01:00:00Z"),
      });
      expect(await store.imThreadAgent(owner, THREAD.key)).toBe(coder);

      const second = await store.forImThread(owner, THREAD, writer);
      await store.recordActivity(owner, second.id, {
        text: "写周报",
        agentId: null,
        at: new Date("2026-12-18T02:00:00Z"),
      });
      expect(await store.imThreadAgent(owner, THREAD.key)).toBe(writer);
    });
    expect(
      await as(other, () => store.imThreadAgent(other, THREAD.key)),
    ).toBeNull();
  });

  test("two people in the same thread each get their own", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceAgent = await as(alice, () => createAgent(alice));
    const bobAgent = await as(bob, () => createAgent(bob));

    const aliceOwn = await as(alice, () =>
      store.forImThread(alice, THREAD, aliceAgent),
    );
    const bobOwn = await as(bob, () =>
      store.forImThread(bob, THREAD, bobAgent),
    );

    expect(bobOwn.id).not.toBe(aliceOwn.id);
    expect(await as(bob, () => store.get(bob, aliceOwn.id))).toBeNull();
  });
});
