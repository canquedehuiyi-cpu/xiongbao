import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { CHANNEL_DISPATCH_KIND } from "../src/channels/dispatch";
import { type AgentChannel, createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channels,
  intelligenceChannelMappings,
  routineRuns,
  routines,
  tasks,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createRoutineStore } from "../src/routines/store";
import { ROUTINE_TURN_KIND } from "../src/routines/waiting";
import { runAsTenant } from "../src/tenant/context";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 同一段对话里，服务器自己开的活一件接一件做：后来的不顶掉前面的，前面的不记成失败，等着的不丢、不重复做、
 * 不重复扣次数，也不耽误别的对话。
 *
 * 真的库、真的队列、真的看板和真的运行器，只有模型是假的（`support/conversation-server.ts`）。
 *
 * 文件名须排在 `local-threads.test.ts` 之前：那个文件把 `@copilotkit/runtime/v2` 换成不跑轮次的替身，在同一个
 * 分片进程里一直有效（`ha-turn-snapshot-order.integration.test.ts` 说过同一件事）。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice: AgentActor = { id: `ct-alice-${suite}`, role: "user" };
const profileStore = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const channelStore = createChannelStore(
  database,
  profileStore,
  createThreadIdentity("test-deployment"),
);
const routineStore = createRoutineStore(database);

let place: Workplace;
let revoked = false;
let botId = "";
const channelIds: string[] = [];

type Server = ReturnType<typeof conversationServer>;
const server = (name: string): Server =>
  conversationServer({
    database,
    name: `ct-${suite}-${name}`,
    place,
    revoked: () => revoked,
  });
const asAlice = <T>(body: () => Promise<T>) => runAsTenant(alice.id, body);
const asLoop = <T>(body: () => Promise<T>) => runAsTenant("platform", body);
const work = (text: string) => `请做这件事：〔${text}〕`;
const toldOf = (text: string) =>
  place.told.filter((turn) => turn.text === text);
const story = () =>
  place.told.map(({ text, state, beside }) => [text, state, beside]);

const until = async (
  what: string,
  ready: () => boolean | Promise<boolean>,
  withinMs = 15_000,
) => {
  const deadline = Date.now() + withinMs;
  while (!(await ready())) {
    if (Date.now() > deadline)
      throw new Error(`没等到：${what}；做过的：${JSON.stringify(story())}`);
    await Bun.sleep(20);
  }
};
const started = (text: string) =>
  until(`〔${text}〕开始`, () =>
    toldOf(text).some((turn) => turn.state === "running"),
  );

/** 等着的活不用真等上几秒：到点时间拨到现在，照循环的样子转一圈。 */
async function hurry() {
  await asAlice(() =>
    database
      .update(workItems)
      .set({ runAt: sql`now()` })
      .where(
        and(
          eq(workItems.tenantId, alice.id),
          isNull(workItems.finishedAt),
          inArray(workItems.kind, [CHANNEL_DISPATCH_KIND, ROUTINE_TURN_KIND]),
        ),
      ),
  );
}
async function goRound(here: Server) {
  await hurry();
  await asLoop(async () => {
    await Promise.all([
      (async () => {
        while (await here.dispatch.sweep()) {}
      })(),
      here.firings.tick().then((turns) => Promise.all(turns)),
    ]);
  });
}
const itemsOf = (key: string) =>
  asAlice(() =>
    database.select().from(workItems).where(eq(workItems.key, key)),
  );
/** 转到这些活都有了结果为止。 */
async function settle(here: Server, runIds: string[]) {
  await until("都有结果", async () => {
    await goRound(here);
    for (const runId of runIds)
      if ((await itemsOf(runId)).some((item) => !item.finishedAt)) return false;
    return true;
  });
}

async function newConversation(): Promise<AgentChannel> {
  const channel = await asAlice(() => channelStore.create(alice, [botId]));
  channelIds.push(channel.id);
  return channel;
}

/** 例行任务和它到点的一次触发。 */
async function dueRoutine(channel: AgentChannel, text: string, again?: string) {
  const routineId = again ?? `routine_${randomUUID()}`;
  return asAlice(async () => {
    if (!again)
      await database.insert(routines).values({
        id: routineId,
        ownerUserId: alice.id,
        agentId: botId,
        channelId: channel.id,
        title: text,
        instruction: work(text),
        cron: "0 9 * * *",
        timezone: "UTC",
        nextRunAt: new Date(Date.now() + 24 * 60 * 60_000),
      } as typeof routines.$inferInsert);
    const { runId } = await routineStore.insertRun(routineId);
    return { routineId, runId };
  });
}
const fire = (here: Server, runId: string) =>
  asLoop(() => here.routines.run(runId));

const handOver = async (here: Server, channel: AgentChannel, text: string) =>
  asAlice(() =>
    here.dispatch.submit(alice, channel.id, {
      id: `m-${randomUUID()}`,
      agentId: botId,
      text: work(text),
    }),
  );

/** 这件活在看板上的卡：每件活只有一张，也只扣一次。 */
const cardsOf = (runRef: string) =>
  asAlice(() => database.select().from(tasks).where(eq(tasks.runRef, runRef)));
const cardOf = async (runRef: string) => {
  const rows = await cardsOf(runRef);
  expect(rows).toHaveLength(1);
  return rows[0]?.status;
};
const runRowOf = async (runId: string) =>
  (
    await asAlice(() =>
      database.select().from(routineRuns).where(eq(routineRuns.id, runId)),
    )
  )[0];
/** 库里存着的这段对话。 */
const _transcriptOf = async (channel: AgentChannel) => {
  const [row] = await asAlice(() =>
    database.select().from(threads).where(eq(threads.id, channel.threadId)),
  );
  return JSON.stringify(row?.messagesSnapshot ?? []);
};
const _runningRowsOf = (channel: AgentChannel) =>
  asAlice(() =>
    database
      .select({ id: threadRuns.id })
      .from(threadRuns)
      .innerJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
      .where(
        and(
          eq(threadRuns.threadId, channel.threadId),
          eq(threadRunLiveness.status, "running"),
        ),
      ),
  );

beforeAll(async () => {
  await asAlice(() =>
    database.insert(users).values({
      id: alice.id,
      email: `${alice.id}@example.test`,
      name: "测试的人",
    }),
  );
  botId = (
    await asAlice(() =>
      profileStore.create(alice, {
        name: "小熊",
        title: "测试员工",
        roleDescription: "Mock only, zero provider calls.",
        visibility: "private",
      }),
    )
  ).id;
});

beforeEach(() => {
  place = { told: [], said: [], doneAfterMs: 10 };
  revoked = false;
});

afterAll(async () => {
  try {
    await asAlice(async () => {
      await database.delete(tasks).where(eq(tasks.tenantId, alice.id));
      await database.delete(routines).where(eq(routines.ownerUserId, alice.id));
      await database.delete(workItems).where(eq(workItems.tenantId, alice.id));
      await database.delete(threads).where(eq(threads.tenantId, alice.id));
      for (const id of channelIds) {
        await database
          .delete(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.channelId, id));
        await database.delete(channels).where(eq(channels.id, id));
      }
      await database
        .delete(agentProfiles)
        .where(eq(agentProfiles.agentId, botId));
      await database.delete(agents).where(eq(agents.id, botId));
      await database.delete(users).where(eq(users.id, alice.id));
    });
  } catch {
    // 尽力清理，不盖住真正的失败。
  }
  await database.$client.close();
});

/** 前一件还没做完时转几圈：等着的每次都问，每次都还等着。 */
async function goRoundWhileBusy(here: Server) {
  for (let round = 0; round < 3; round += 1) {
    await hurry();
    await asLoop(async () => {
      await Promise.all(await here.firings.tick());
    });
  }
}

async function goRoundOfDispatch(here: Server) {
  for (let round = 0; round < 3; round += 1) {
    await hurry();
    await asLoop(async () => {
      while (await here.dispatch.sweep()) {}
    });
  }
}

import { restoreTenant, suspendTenant } from "../src/platform/store";

test("等着的时候账号停用又马上恢复：两件都不补做，之后新派的照做", async () => {
  place.doneAfterMs = null;
  const here = server("void");
  const channel = await newConversation();
  const other = await dueRoutine(channel, "占着的活");
  const fired = fire(here, other.runId);
  await started("占着的活");
  const waits = await dueRoutine(channel, "停用前到点的");
  const handed = await handOver(here, channel, "停用前派的");
  await fire(here, waits.runId);
  await goRoundWhileBusy(here);
  await goRoundOfDispatch(here);
  await Bun.sleep(5);
  await suspendTenant(database, alice.id, { id: "operator" });
  await restoreTenant(database, alice.id);
  await Bun.sleep(5);
  place.doneAfterMs = 10;
  toldOf("占着的活")[0]?.finish();
  await fired;
  await goRoundWhileBusy(here);
  await goRoundOfDispatch(here);
  const fresh = await handOver(here, channel, "恢复后派的");
  await settle(here, [waits.runId, handed.runId, fresh.runId]);
  console.log(
    JSON.stringify({
      story: story(),
      run: (await runRowOf(waits.runId))?.status,
      error: (await runRowOf(waits.runId))?.error,
      card: await cardOf(handed.runId),
      said: place.said,
    }),
  );
  expect(place.told.map((t) => t.text)).toEqual(["占着的活", "恢复后派的"]);
  expect((await runRowOf(waits.runId))?.status).toBe("skipped");
  expect(await cardsOf(waits.runId)).toEqual([]);
  expect(await cardOf(fresh.runId)).toBe("awaiting_review");
});
