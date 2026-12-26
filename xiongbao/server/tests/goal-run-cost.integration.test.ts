import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  responsibilityRuns,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import {
  type BusyRetry,
  createResponsibilityEngine,
} from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTaskProjector } from "../src/tasks/projector";
import { isAccessRevoked } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { NEVER_FREE_REASON } from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 长期目标的一次运行在等对话时什么都没做，所以也不算当月次数：等的时候被停用、一直没等到，都是 0；本人再点
 * 一次「立即运行」、真的做了，才算 1。真的 PostgreSQL、队列、看板、额度和运行器，只有模型是假的。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice: AgentActor = { id: `goal-cost-${suite}`, role: "user" };
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const channelStore = createChannelStore(
  database,
  profiles,
  createThreadIdentity("test-deployment"),
);
const quota = createQuotaService(database);
const board = createTaskProjector(database, undefined, quota);
const asAlice = <T>(body: () => Promise<T>) => runAsTenant(alice.id, body);
const asLoop = <T>(body: () => Promise<T>) => runAsTenant("platform", body);
let botId = "";

beforeAll(async () => {
  await asAlice(() =>
    database
      .insert(users)
      .values({ id: alice.id, email: `${alice.id}@example.test` }),
  );
  botId = (
    await asAlice(() =>
      profiles.create(alice, {
        name: "小熊",
        title: "测试员工",
        roleDescription: "Mock only.",
        visibility: "private",
      }),
    )
  ).id;
});

afterAll(async () => {
  await asAlice(async () => {
    await database.delete(tasks).where(eq(tasks.tenantId, alice.id));
    await database.delete(workItems).where(eq(workItems.tenantId, alice.id));
    await database.delete(users).where(eq(users.id, alice.id));
  }).catch(() => undefined);
  await database.$client.close();
});

/** 一段对话，里面有别的活在做，和一个等着它的长期目标。 */
async function goalInABusyConversation(busyRetry?: BusyRetry) {
  const place: Workplace = { told: [], said: [], doneAfterMs: 10 };
  const here = conversationServer({
    database,
    name: `goal-cost-${randomUUID().slice(0, 8)}`,
    place,
  });
  const channel = await asAlice(() => channelStore.create(alice, [botId]));
  const other = {
    threadId: channel.threadId,
    runId: randomUUID(),
    agentId: botId,
  };
  const occupied = await asAlice(() => here.runner.hold(other));
  const store = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: channel.threadId }),
  });
  const said: string[] = [];
  const engine = createResponsibilityEngine({
    store,
    queue: createWorkQueue(database),
    board,
    quota,
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
    hold: (turn) => here.runner.hold(turn),
    onReply: async (_context, text) => {
      said.push(text);
    },
    ...(busyRetry ? { busyRetry } : {}),
    runTurn: async (context) => {
      const { replyText } = await here.runTurn({
        ownerUserId: context.ownerUserId,
        routineId: context.responsibilityId,
        agentId: context.agentId,
        threadId: context.threadId,
        runId: context.turnRunId,
        signal: context.signal,
        turnMessageId: `responsibility-turn:${context.runId}:1`,
        instruction: "请做这件事：〔目标〕",
        initiator: { kind: "responsibility", id: context.responsibilityId },
      });
      return { replyText };
    },
  });
  const goal = await asAlice(() =>
    store.create(alice.id, {
      agentId: botId,
      channelId: channel.id,
      title: "盯着仓库",
      instruction: "看一眼",
      successCriteria: "看过",
      trial: false,
    }),
  );
  const before = await counted();
  return {
    place,
    said,
    free: () => occupied.release(),
    charged: async () => (await counted()) - before,
    async runNow() {
      const { runIds } = await asAlice(() =>
        engine.ingest({
          ownerUserId: alice.id,
          responsibilityId: goal.id,
          source: "manual",
          externalId: randomUUID(),
          type: "requested",
          payload: {},
        }),
      );
      return runIds[0] as string;
    },
    /** 引擎的一次巡查，等着的都到点了。 */
    async sweep() {
      await asAlice(() =>
        database
          .update(workItems)
          .set({ runAt: sql`now()` })
          .where(
            and(
              eq(workItems.kind, "responsibility.run"),
              isNull(workItems.finishedAt),
            ),
          ),
      );
      return asLoop(() => engine.dispatch({ owner: `goal-cost-${suite}` }));
    },
  };
}

const counted = async () =>
  (
    await asAlice(() =>
      database
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, alice.id),
            eq(usageCounters.metric, "tasks"),
          ),
        ),
    )
  )[0]?.value ?? 0;

const cardOf = (runId: string) =>
  asAlice(() => database.select().from(tasks).where(eq(tasks.runRef, runId)));

const runOf = async (runId: string) =>
  (
    await asAlice(() =>
      database
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId)),
    )
  )[0];

test("等对话时停用又恢复：没做的那次不算次数，重新运行只算一次", async () => {
  const goal = await goalInABusyConversation();
  const first = await goal.runNow();
  expect((await goal.sweep()).busy).toContain(first);
  expect((await goal.sweep()).busy).toContain(first);
  expect(await goal.charged()).toBe(0);
  expect(await cardOf(first)).toEqual([]);

  await suspendTenant(database, alice.id, { id: "operator" });
  // 停用期间引擎照样来问，把它收掉。
  expect((await goal.sweep()).skipped).toContain(first);
  await restoreTenant(database, alice.id);
  await goal.free();
  await goal.sweep();
  expect((await runOf(first))?.status).toBe("skipped");
  expect(await goal.charged()).toBe(0);
  expect(goal.place.told).toEqual([]);

  const again = await goal.runNow();
  expect((await goal.sweep()).succeeded).toContain(again);
  expect(goal.place.told.map(({ state }) => state)).toEqual(["done"]);
  expect(await goal.charged()).toBe(1);
});

test("一直没等到：在对话里说清楚，不算次数，再点一次只算一次", async () => {
  // 生产是 123 次、约两小时；这里两次，每次一毫秒。
  const goal = await goalInABusyConversation({
    firstMs: 1,
    maxMs: 1,
    tries: 2,
  });
  const first = await goal.runNow();
  expect((await goal.sweep()).busy).toContain(first);
  expect((await goal.sweep()).busy).toContain(first);
  expect((await goal.sweep()).failed.map(({ runId }) => runId)).toContain(
    first,
  );
  expect(goal.said).toEqual([NEVER_FREE_REASON]);
  expect(await cardOf(first)).toEqual([]);
  expect(await goal.charged()).toBe(0);

  await goal.free();
  const again = await goal.runNow();
  expect((await goal.sweep()).succeeded).toContain(again);
  expect(await cardOf(again)).toHaveLength(1);
  expect(await goal.charged()).toBe(1);
});
