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
  sessions,
  tasks,
  threads,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createRoutineStore } from "../src/routines/store";
import { ROUTINE_TURN_KIND } from "../src/routines/waiting";
import { runAsTenant } from "../src/tenant/context";
import {
  configureSignIn,
  pauseAccountWork,
  withRequestSignIn,
} from "../src/xiongbao-account/sign-in";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * #177 和 #163 合在一起才有的一处：例行任务到点时对话正忙，它换了一种活排着队等（`routine.turn`）；#163 断开时作废的
 * 是还没领走的 `routine.fire`，不认得这一种。只断开熊宝、本人又马上复核打开，断开以前到点的那一次也不能补做。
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
const server = (
  name: string,
  clock?: Parameters<typeof conversationServer>[0]["clock"],
): Server =>
  conversationServer({
    ...(clock ? { clock } : {}),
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
const runRowOf = async (runId: string) =>
  (
    await asAlice(() =>
      database.select().from(routineRuns).where(eq(routineRuns.id, runId)),
    )
  )[0];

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
  place = { told: [], said: [], doneAfterMs: 10, deaf: false };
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

async function bound(signedInWith: "own" | null) {
  await asAlice(() =>
    database
      .insert(xiongbaoAccountLinks)
      .values({
        userId: alice.id,
        accountId: randomUUID(),
        userName: "熊宝用户",
      })
      .onConflictDoNothing(),
  );
  const here = server(`cut-${signedInWith ?? "unknown"}`);
  const channel = await newConversation();
  const { runId: long } = await handOver(here, channel, "占着");
  const swept = asLoop(() => here.dispatch.sweep());
  await started("占着");
  const due = await dueRoutine(channel, "断开以前到点的");
  await asAlice(() =>
    database
      .update(routines)
      .set({ signedInWith })
      .where(eq(routines.id, due.routineId)),
  );
  await fire(here, due.runId);
  expect(await itemsOf(due.runId)).toHaveLength(1);
  const cut = (disabled: boolean) =>
    asAlice(() =>
      database
        .update(xiongbaoAccountLinks)
        .set({ disabled })
        .where(eq(xiongbaoAccountLinks.userId, alice.id)),
    );
  await cut(true);
  await pauseAccountWork(
    { database, abortRun: async () => undefined },
    alice.id,
  );
  return { here, channel, long, swept, due, cut };
}

test("说不清是谁安排的例行任务正等着对话，只断开熊宝又马上恢复、本人复核打开：断开以前到点的那次不补做", async () => {
  place.doneAfterMs = null;
  const { here, long, swept, due, cut } = await bound(null);
  // 还没轮到它再问一次，就已经恢复、复核好了。
  await cut(false);
  const session = `session-${suite}`;
  await asAlice(() =>
    database.insert(sessions).values({
      id: session,
      userId: alice.id,
      token: session,
      signedInWith: "own",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      updatedAt: new Date(),
    }),
  );
  configureSignIn({
    database,
    signedIn: async () => ({
      user: { id: alice.id },
      session: { id: session },
    }),
  });
  await asAlice(async () =>
    withRequestSignIn(new Headers(), () =>
      routineStore.setEnabled(alice.id, due.routineId, true),
    ),
  );
  configureSignIn({});
  await goRoundWhileBusy(here);
  expect((await runRowOf(due.runId))?.status).toBe("skipped");

  // 复核以后点的照做一次。
  const { runId: after } = await asAlice(() =>
    routineStore.startManualRun(alice.id, due.routineId),
  );
  await fire(here, after);
  place.doneAfterMs = 10;
  toldOf("占着")[0]?.finish();
  await swept;
  await settle(here, [long, after]);
  expect(toldOf("断开以前到点的")).toHaveLength(1);
  expect((await runRowOf(after))?.status).toBe("succeeded");
  expect(await cardsOf(due.runId)).toEqual([]);
});

test("断开以后一直没复核：等到对话空了也不做，记录里有原因", async () => {
  place.doneAfterMs = null;
  const { here, long, swept, due } = await bound(null);
  place.doneAfterMs = 10;
  toldOf("占着")[0]?.finish();
  await swept;
  await settle(here, [long, due.runId]);
  expect(toldOf("断开以前到点的")).toEqual([]);
  const row = await runRowOf(due.runId);
  expect(row).toMatchObject({ status: "skipped", error: expect.any(String) });
  expect(await cardsOf(due.runId)).toEqual([]);
});

test("用原来的邮箱安排的例行任务正等着对话：断开不碍它，轮到了照做一次", async () => {
  place.doneAfterMs = null;
  const { here, long, swept, due } = await bound("own");
  place.doneAfterMs = 10;
  toldOf("占着")[0]?.finish();
  await swept;
  await settle(here, [long, due.runId]);
  expect(toldOf("断开以前到点的")).toHaveLength(1);
  expect((await runRowOf(due.runId))?.status).toBe("succeeded");
});
