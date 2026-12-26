import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { CHANNEL_DISPATCH_KIND } from "../src/channels/dispatch";
import { type AgentChannel, createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { workIn } from "../src/channels/working";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channels,
  intelligenceChannelMappings,
  routineRuns,
  routines,
  tasks,
  threadRunEvents,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { CONSENT_DUE_MESSAGE, configureConsentGate } from "../src/legal/gate";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import {
  interruptStaleRuns,
  RUN_STALE_MS,
} from "../src/recovery/interrupted-runs";
import {
  ROUTINE_PAUSED_REASON,
  STILL_WAITING_REASON,
} from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { ROUTINE_TURN_KIND } from "../src/routines/waiting";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import {
  NEVER_FREE_REASON,
  WAIT_AT_MOST_MS,
} from "../src/threads/one-at-a-time";
import { WORK_CUT_REASON } from "../src/xiongbao-account/sign-in";
import {
  conversationServer,
  type Told,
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
/** 这一次到点是很久以前的事，任务那时已经开着。 */
const longAgo = (due: { routineId: string; runId: string }, ago: string) =>
  asAlice(async () => {
    await database
      .update(routines)
      .set({ enabledAt: sql`now() - ${ago}::interval - interval '1 day'` })
      .where(eq(routines.id, due.routineId));
    await database
      .update(routineRuns)
      .set({ startedAt: sql`now() - ${ago}::interval` })
      .where(eq(routineRuns.id, due.runId));
  });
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
const transcriptOf = async (channel: AgentChannel) => {
  const [row] = await asAlice(() =>
    database.select().from(threads).where(eq(threads.id, channel.threadId)),
  );
  return JSON.stringify(row?.messagesSnapshot ?? []);
};
const runningRowsOf = (channel: AgentChannel) =>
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

beforeEach(async () => {
  place = { told: [], said: [], doneAfterMs: 10, deaf: false };
  revoked = false;
  // 一个人同时开着的例行任务有上限，前面几条测试的不留着占数。
  await asAlice(() =>
    database.delete(routines).where(eq(routines.ownerUserId, alice.id)),
  );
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

test("派的活正在做，例行任务到点：等它做完再做，两件都做成，等的时候不开卡", async () => {
  place.doneAfterMs = null;
  const here = server("a");
  const channel = await newConversation();
  const { runId: handed } = await handOver(here, channel, "整理周报");
  const swept = asLoop(() => here.dispatch.sweep());
  await started("整理周报");

  const { runId } = await dueRoutine(channel, "核对账单");
  await fire(here, runId);
  await goRoundWhileBusy(here);
  expect(story()).toEqual([["整理周报", "running", 0]]);
  expect(await cardsOf(runId)).toEqual([]);
  expect((await runRowOf(runId))?.status).toBeNull();

  place.doneAfterMs = 10;
  toldOf("整理周报")[0]?.finish();
  await swept;
  await settle(here, [runId]);
  expect(story()).toEqual([
    ["整理周报", "done", 0],
    ["核对账单", "done", 0],
  ]);
  expect(await cardOf(handed)).toBe("awaiting_review");
  expect(await cardOf(runId)).toBe("awaiting_review");
  expect((await runRowOf(runId))?.status).toBe("succeeded");
  // 后做的看得到先做的说了什么。
  expect(toldOf("核对账单")[0]?.read.join()).toContain("整理周报做完了");
  expect(await runningRowsOf(channel)).toEqual([]);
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

test("例行任务正在做，派来几件活：按派的先后一件接一件", async () => {
  place.doneAfterMs = null;
  const here = server("b");
  const channel = await newConversation();
  const { runId } = await dueRoutine(channel, "查库存");
  const fired = fire(here, runId);
  await started("查库存");
  const handed: string[] = [];
  for (const text of ["第一件", "第二件", "第三件"])
    handed.push((await handOver(here, channel, text)).runId);
  await goRoundOfDispatch(here);
  expect(story()).toEqual([["查库存", "running", 0]]);
  expect(await cardOf(handed[0] ?? "")).toBe("running");
  // 等着的活没有算用掉那唯一一次。
  expect((await itemsOf(handed[0] ?? ""))[0]?.attempts).toBe(0);
  expect(place.said).toEqual([]);

  place.doneAfterMs = 10;
  toldOf("查库存")[0]?.finish();
  await fired;
  await settle(here, handed);
  expect(story()).toEqual([
    ["查库存", "done", 0],
    ["第一件", "done", 0],
    ["第二件", "done", 0],
    ["第三件", "done", 0],
  ]);
  for (const runRef of [runId, ...handed])
    expect(await cardOf(runRef)).toBe("awaiting_review");
});
async function goRoundOfDispatch(here: Server) {
  for (let round = 0; round < 3; round += 1) {
    await hurry();
    await asLoop(async () => {
      while (await here.dispatch.sweep()) {}
    });
  }
}

test("六件活同时在一段对话里开工：每件做一次、开一张卡，谁也不和谁重叠", async () => {
  const here = server("c");
  const there = server("d");
  const channel = await newConversation();
  const texts = ["甲", "乙", "丙"];
  const handed = await Promise.all(
    texts.map((text) => handOver(here, channel, text)),
  );
  const due = await Promise.all(
    ["丁", "戊", "己"].map((text) => dueRoutine(channel, text)),
  );
  await Promise.all([
    asLoop(() => here.dispatch.sweep()),
    asLoop(() => there.dispatch.sweep()),
    ...due.map(({ runId }) => fire(here, runId)),
  ]);
  const all = [...handed, ...due].map(({ runId }) => runId);
  await settle(here, all);
  expect(story().toSorted()).toEqual(
    [...texts, "丁", "戊", "己"].map((text) => [text, "done", 0]).toSorted(),
  );
  for (const runId of all) expect(await cardOf(runId)).toBe("awaiting_review");
  const transcript = await transcriptOf(channel);
  for (const text of [...texts, "丁", "戊", "己"])
    expect(transcript).toContain(`${text}做完了`);
});

test("一段对话忙着，别的对话照样开工", async () => {
  place.doneAfterMs = null;
  const here = server("e");
  const busy = await newConversation();
  const other = await newConversation();
  const { runId: long } = await dueRoutine(busy, "很久的活");
  const fired = fire(here, long);
  await started("很久的活");
  const waits = await handOver(here, busy, "排在后面");
  const waitsToo = await dueRoutine(busy, "也排在后面");
  await fire(here, waitsToo.runId);

  place.doneAfterMs = 10;
  const free = await handOver(here, other, "别处的活");
  const freeToo = await dueRoutine(other, "别处的例行任务");
  await goRoundOfDispatch(here);
  await fire(here, freeToo.runId);
  expect(await cardOf(free.runId)).toBe("awaiting_review");
  expect((await runRowOf(freeToo.runId))?.status).toBe("succeeded");
  expect(toldOf("排在后面")).toEqual([]);

  toldOf("很久的活")[0]?.finish();
  await fired;
  await settle(here, [waits.runId, waitsToo.runId]);
  expect(await cardOf(waits.runId)).toBe("awaiting_review");
  expect(await cardOf(waitsToo.runId)).toBe("awaiting_review");
});

test("等着的时候停用、删除、取消或收回权限：都不再做，也不扣次数", async () => {
  place.doneAfterMs = null;
  const here = server("f");
  const channel = await newConversation();
  const { runId: long } = await dueRoutine(channel, "占着的活");
  const fired = fire(here, long);
  await started("占着的活");

  const paused = await dueRoutine(channel, "被停用的");
  const removed = await dueRoutine(channel, "被删掉的");
  const kept = await dueRoutine(channel, "留着的");
  const cancelled = await handOver(here, channel, "被取消的");
  for (const { runId } of [paused, removed, kept]) await fire(here, runId);
  await goRoundOfDispatch(here);

  await asAlice(async () => {
    await routineStore.setEnabled(alice.id, paused.routineId, false);
    await database.delete(routines).where(eq(routines.id, removed.routineId));
    await database
      .update(tasks)
      .set({ status: "cancelled" })
      .where(eq(tasks.runRef, cancelled.runId));
  });
  // 前一件还没做完，停用的就已经有结果了，不用等到轮到它。
  await goRoundWhileBusy(here);
  expect((await runRowOf(paused.runId))?.status).toBe("skipped");

  place.doneAfterMs = 10;
  toldOf("占着的活")[0]?.finish();
  await fired;
  await settle(here, [
    paused.runId,
    removed.runId,
    kept.runId,
    cancelled.runId,
  ]);
  expect(place.told.map((turn) => turn.text)).toEqual(["占着的活", "留着的"]);
  expect(await cardsOf(paused.runId)).toEqual([]);
  expect(await cardOf(cancelled.runId)).toBe("cancelled");
  expect(place.said).toEqual([]);

  // 权限收回之后再恢复：收回时就结束了，恢复后不补做。
  place.doneAfterMs = null;
  const { runId: longAgain } = await dueRoutine(channel, "又占着");
  const firedAgain = fire(here, longAgain);
  await started("又占着");
  const barred = await dueRoutine(channel, "收回时在等");
  const barredHand = await handOver(here, channel, "收回时也在等");
  await fire(here, barred.runId);
  await goRoundOfDispatch(here);
  revoked = true;
  await goRoundWhileBusy(here);
  await goRoundOfDispatch(here);
  revoked = false;
  place.doneAfterMs = 10;
  toldOf("又占着")[0]?.finish();
  await firedAgain;
  await settle(here, [barred.runId, barredHand.runId]);
  expect((await runRowOf(barred.runId))?.status).toBe("skipped");
  expect(await cardOf(barredHand.runId)).toBe("failed");
  expect(place.told.map((turn) => turn.text)).toEqual([
    "占着的活",
    "留着的",
    "又占着",
  ]);
});

/** 换了新版协议，本人还没同意：新开的几台服务器都按它来。 */
async function withNewTerms(
  body: (agree: () => Promise<unknown>) => Promise<void>,
) {
  const consent = createLegalConsent(database, {
    version: `turns-${randomUUID()}`,
    contentDigest: "test",
  });
  configureBotLifecycle({ database });
  configureConsentGate(consent);
  try {
    await body(() => consent.accept(alice.id));
  } finally {
    configureConsentGate(undefined);
    resetBotLifecycleForTests();
  }
}

test("等着的时候换了新版协议：到点的、事件触发的、本人点的和派的都留着，几天以后同意了各做一次；没同意时才到点的跳过", async () => {
  place.doneAfterMs = null;
  const before = server("terms");
  const channel = await newConversation();
  const { runId: long } = await dueRoutine(channel, "换版本时在做的");
  const fired = fire(before, long);
  await started("换版本时在做的");
  const due = await dueRoutine(channel, "到点的");
  const event = await dueRoutine(channel, "事件触发的");
  const asked = await dueRoutine(channel, "本人点的");
  await asAlice(async () => {
    for (const [{ runId }, source] of [
      [event, "trigger"],
      [asked, "run_now"],
    ] as const)
      await database
        .update(routineRuns)
        .set({ source })
        .where(eq(routineRuns.id, runId));
  });
  const queued = [due, event, asked];
  for (const { runId } of queued) await fire(before, runId);
  const handed = await handOver(before, channel, "派着的");
  await goRoundOfDispatch(before);
  const held = [...queued, handed].map(({ runId }) => runId);

  // 重启换上新版：两台新的一起转。
  const servers = [server("terms-1"), server("terms-2")];
  await withNewTerms(async (agree) => {
    place.doneAfterMs = 10;
    toldOf("换版本时在做的")[0]?.finish();
    await fired;
    for (let round = 0; round < 3; round += 1)
      await Promise.all(servers.map(goRound));
    for (const each of queued) await longAgo(each, "3 days");
    await routineStore.reapAbandonedRuns(50 * 60_000, "收走");
    for (const runId of held)
      expect((await itemsOf(runId))[0]).toMatchObject({
        attempts: 0,
        finishedAt: null,
      });
    for (const { runId } of queued) {
      expect((await runRowOf(runId))?.status).toBeNull();
      expect(await cardsOf(runId)).toEqual([]);
    }
    const late = await dueRoutine(channel, "没同意时才到点的");
    await fire(servers[0] as Server, late.runId);
    expect(await runRowOf(late.runId)).toMatchObject({
      status: "skipped",
      error: CONSENT_DUE_MESSAGE,
    });
    expect(story()).toHaveLength(1);

    await agree();
    await until("都做完", async () => {
      await Promise.all(servers.map(goRound));
      return (
        place.told.length > held.length && place.told.every((t) => t.endedAt)
      );
    });
    for (const here of servers) await settle(here, held);
    expect(story().toSorted()).toEqual(
      ["换版本时在做的", "到点的", "事件触发的", "本人点的", "派着的"]
        .map((text) => [text, "done", 0])
        .toSorted(),
    );
    for (const runId of held)
      expect(await cardOf(runId)).toBe("awaiting_review");
    expect(await cardsOf(late.runId)).toEqual([]);
  });
});

test("开了卡又退回去等的，换了新版协议：卡不算失败，同意以后接着做一次", async () => {
  place.doneAfterMs = null;
  const before = server("carded");
  const channel = await newConversation();
  const { runId } = await dueRoutine(channel, "开了卡又在等的");
  // 本人正好在它占到对话、开了卡、要开工的那一刻说话。
  const hold = before.runner.hold.bind(before.runner);
  let said: Promise<unknown> | undefined;
  before.runner.hold = (async (turn: Parameters<typeof hold>[0]) => {
    const got = await hold(turn);
    said ??= asAlice(() =>
      before.runTurn({
        ownerUserId: alice.id,
        routineId: "chat",
        agentId: botId,
        threadId: channel.threadId,
        instruction: work("本人说的话"),
      } as never),
    );
    await started("本人说的话");
    return got;
  }) as typeof before.runner.hold;
  await fire(before, runId);
  expect((await itemsOf(runId))[0]?.payload).toMatchObject({ carded: true });
  const waiting = await cardOf(runId);

  await withNewTerms(async (agree) => {
    place.doneAfterMs = 10;
    toldOf("本人说的话")[0]?.finish();
    await said;
    const after = server("carded-after");
    await goRound(after);
    await goRound(after);
    expect(await cardOf(runId)).toBe(waiting);
    expect((await runRowOf(runId))?.status).toBeNull();

    await agree();
    await settle(after, [runId]);
    expect(toldOf("开了卡又在等的")).toHaveLength(1);
    expect(await cardOf(runId)).toBe("awaiting_review");
    expect((await runRowOf(runId))?.status).toBe("succeeded");
  });
});

test("前一件一直不结束：等够两个小时就不等了，说清楚没开始，也不拖住再后面的", async () => {
  place.doneAfterMs = null;
  const here = server("g");
  const channel = await newConversation();
  const { runId: endless } = await dueRoutine(channel, "没完没了");
  const fired = fire(here, endless);
  await started("没完没了");
  const handed = await handOver(here, channel, "等太久的");
  const next = await handOver(here, channel, "再后面的");
  const due = await dueRoutine(channel, "也等太久的");
  await fire(here, due.runId);
  await goRoundOfDispatch(here);
  await goRoundWhileBusy(here);

  // 这么久还排在等着，不会被当成没人管的一次收走。
  await longAgo(due, "3 hours");
  await routineStore.reapAbandonedRuns(50 * 60_000, "收走");
  expect((await runRowOf(due.runId))?.status).toBeNull();

  await asAlice(() =>
    database
      .update(workItems)
      .set({
        payload: sql`${workItems.payload} || jsonb_build_object('waitingSince', ${Date.now() - WAIT_AT_MOST_MS - 1_000}::bigint)`,
      })
      .where(inArray(workItems.key, [handed.runId, due.runId])),
  );
  await goRoundOfDispatch(here);
  await goRoundWhileBusy(here);
  expect(await cardOf(handed.runId)).toBe("failed");
  expect(place.said).toEqual([`小熊 没有开始这次任务：${NEVER_FREE_REASON}`]);
  expect(await runRowOf(due.runId)).toMatchObject({
    status: "skipped",
    error: NEVER_FREE_REASON,
  });
  expect(await cardsOf(due.runId)).toEqual([]);
  // 后面那件从轮到它的时候才开始算。
  expect((await itemsOf(next.runId))[0]?.finishedAt).toBeNull();
  expect(story()).toEqual([["没完没了", "running", 0]]);

  place.doneAfterMs = 10;
  toldOf("没完没了")[0]?.finish();
  await fired;
  await settle(here, [next.runId]);
  expect(await cardOf(next.runId)).toBe("awaiting_review");
});

test("等着的时候停用、又启用：停用以前到点的不补做，启用以后点的照做", async () => {
  place.doneAfterMs = null;
  const here = server("l");
  const channel = await newConversation();
  const { runId: long } = await handOver(here, channel, "占着");
  const swept = asLoop(() => here.dispatch.sweep());
  await started("占着");
  const before = await dueRoutine(channel, "停用以前到点的");
  await fire(here, before.runId);
  await asAlice(async () => {
    await routineStore.setEnabled(alice.id, before.routineId, false);
    await routineStore.setEnabled(alice.id, before.routineId, true);
  });
  await goRoundWhileBusy(here);
  expect(await runRowOf(before.runId)).toMatchObject({
    status: "skipped",
    error: ROUTINE_PAUSED_REASON,
  });
  const { runId: after } = await asAlice(() =>
    routineStore.startManualRun(alice.id, before.routineId),
  );
  await fire(here, after);

  place.doneAfterMs = 10;
  toldOf("占着")[0]?.finish();
  await swept;
  await settle(here, [long, after]);
  expect(toldOf("停用以前到点的")).toHaveLength(1);
  expect((await runRowOf(after))?.status).toBe("succeeded");
  expect(await cardsOf(before.runId)).toEqual([]);
});

test("只是在等的例行任务：不显示成正在做，等再久也不能再点一次立即运行", async () => {
  place.doneAfterMs = null;
  const here = server("m");
  const channel = await newConversation();
  const { runId: long } = await handOver(here, channel, "占着");
  const swept = asLoop(() => here.dispatch.sweep());
  await started("占着");
  const { routineId, runId } = await dueRoutine(channel, "在等的");
  const routinesShown = async () =>
    [
      ...(
        await asAlice(() =>
          workIn(
            database,
            [
              {
                id: channel.id,
                threadId: channel.threadId,
                userId: alice.id,
              },
            ],
            { turns: true },
          ),
        )
      ).values(),
    ]
      .flat()
      .filter((shown) => shown.kind === "routine");
  expect(await routinesShown()).toHaveLength(1);
  await fire(here, runId);
  expect(await routinesShown()).toEqual([]);

  await longAgo({ routineId, runId }, "40 minutes");
  await expect(
    asAlice(() => routineStore.startManualRun(alice.id, routineId)),
  ).rejects.toThrow("already running");

  place.doneAfterMs = 10;
  toldOf("占着")[0]?.finish();
  await swept;
  await settle(here, [long, runId]);
  expect((await runRowOf(runId))?.status).toBe("succeeded");
  await asAlice(() => routineStore.startManualRun(alice.id, routineId));
});

test("例行任务等着的时候停用：本人停的写停用了，断开熊宝停的写断开了，很快又恢复、还没复核的也一样", async () => {
  place.doneAfterMs = null;
  const here = server("why");
  const channel = await newConversation();
  const { runId: long } = await dueRoutine(channel, "占着的活");
  const fired = fire(here, long);
  await started("占着的活");
  const paused = await dueRoutine(channel, "本人停的");
  const cut = await dueRoutine(channel, "断开停的");
  for (const { runId } of [paused, cut]) await fire(here, runId);
  await asAlice(async () => {
    await routineStore.setEnabled(alice.id, paused.routineId, false);
    await database
      .update(routines)
      .set({ enabled: false, accountPausedAt: new Date() })
      .where(eq(routines.id, cut.routineId));
  });
  await goRoundWhileBusy(here);
  expect(await runRowOf(paused.runId)).toMatchObject({
    status: "skipped",
    error: ROUTINE_PAUSED_REASON,
  });
  expect(await runRowOf(cut.runId)).toMatchObject({
    status: "skipped",
    error: WORK_CUT_REASON,
  });
  toldOf("占着的活")[0]?.finish();
  await fired;
});

test("叫停了还不停的一轮：再等它一阵，之后不再等，它的记录收得完整，后面的接着做", async () => {
  place.doneAfterMs = null;
  place.deaf = true;
  const here = server("n", {
    turnTimeoutMs: 200,
    windDownMs: 1_000,
  });
  const channel = await newConversation();
  const { runId: endless } = await dueRoutine(channel, "停不下来的");
  await fire(here, endless);
  expect((await runRowOf(endless))?.status).toBe("failed");
  const { runId: next } = await handOver(here, channel, "后面的");
  // 它的结果已经有了，活还没停：后面的不和它同时做。
  await goRoundOfDispatch(here);
  expect(toldOf("后面的")).toEqual([]);
  expect((await itemsOf(next))[0]?.finishedAt).toBeNull();

  place.doneAfterMs = 10;
  await settle(here, [next]);
  expect(await cardOf(next)).toBe("awaiting_review");
  const [stuck] = toldOf("停不下来的");
  expect(stuck?.state).toBe("running");

  const stored = await asAlice(() =>
    database
      .select({
        runId: threadRunEvents.runId,
        event: threadRunEvents.event,
      })
      .from(threadRunEvents)
      .where(eq(threadRunEvents.threadId, channel.threadId))
      .orderBy(threadRunEvents.seq),
  );
  const last = stored.filter((row) => row.runId === stuck?.runId).at(-1);
  expect(JSON.stringify(last?.event)).toMatch(/"RUN_(FINISHED|ERROR)"/);
  // 它后来说的话，不会混进对话。
  const before = await transcriptOf(channel);
  stuck?.finish();
  await Bun.sleep(50);
  expect(await transcriptOf(channel)).toBe(before);
  expect(before).not.toContain("停不下来的做完了");
  expect(await runningRowsOf(channel)).toEqual([]);
});

test("占了对话还没开始，进程就没了：什么也没发生过，不在对话里说「中断了」", async () => {
  const here = server("o");
  const channel = await newConversation();
  const runId = randomUUID();
  const { release } = await asAlice(() =>
    here.runner.hold({ threadId: channel.threadId, runId, agentId: botId }),
  );
  await asAlice(() =>
    database
      .update(threadRunLiveness)
      .set({ heartbeatAt: new Date(Date.now() - RUN_STALE_MS - 5_000) })
      .where(eq(threadRunLiveness.runId, runId)),
  );
  const closed: string[] = [];
  await asLoop(() =>
    interruptStaleRuns({
      database,
      closed: (run) => {
        closed.push(run.runId);
      },
    }),
  );
  expect(closed).not.toContain(runId);
  expect(
    await asAlice(() =>
      database.select().from(threadRuns).where(eq(threadRuns.id, runId)),
    ),
  ).toEqual([]);
  expect(await transcriptOf(channel)).toBe("[]");
  await release();
});

test("同一个例行任务上一次还没开始，这一次又到点：只排一次；人点的立即运行照排", async () => {
  place.doneAfterMs = null;
  const here = server("h");
  const channel = await newConversation();
  const { runId: long } = await handOver(here, channel, "先占着");
  const swept = asLoop(() => here.dispatch.sweep());
  await started("先占着");
  const first = await dueRoutine(channel, "每十分钟一次");
  const second = await dueRoutine(channel, "每十分钟一次", first.routineId);
  const byHand = await dueRoutine(channel, "每十分钟一次", first.routineId);
  await asAlice(() =>
    database
      .update(routineRuns)
      .set({ source: "run_now" })
      .where(eq(routineRuns.id, byHand.runId)),
  );
  for (const { runId } of [first, second, byHand]) await fire(here, runId);
  expect(await runRowOf(second.runId)).toMatchObject({
    status: "skipped",
    error: STILL_WAITING_REASON,
  });

  place.doneAfterMs = 10;
  toldOf("先占着")[0]?.finish();
  await swept;
  await settle(here, [long, first.runId, byHand.runId]);
  expect(toldOf("每十分钟一次")).toHaveLength(2);
  expect((await runRowOf(first.runId))?.status).toBe("succeeded");
  expect((await runRowOf(byHand.runId))?.status).toBe("succeeded");
});

test("人自己说的话不排队：抢在快要开始的活前面，那件活等它说完再做", async () => {
  const here = server("i");
  const channel = await newConversation();
  const turn = (text: string, runId?: string) => ({
    ownerUserId: alice.id,
    routineId: "test",
    agentId: botId,
    threadId: channel.threadId,
    instruction: work(text),
    ...(runId ? { runId } : {}),
  });
  await asAlice(async () => {
    const runId = randomUUID();
    const held = await here.runner.hold({
      threadId: channel.threadId,
      runId,
      agentId: botId,
    });
    // 占着的时候，别的活都占不到。
    await expect(
      here.runner.hold({
        threadId: channel.threadId,
        runId: randomUUID(),
        agentId: botId,
      }),
    ).rejects.toMatchObject({ name: "ThreadBusyError" });

    place.doneAfterMs = null;
    const said = here.runTurn(turn("人说的话"));
    await started("人说的话");
    await expect(
      here.runTurn(turn("快要开始的活", runId)),
    ).rejects.toMatchObject({ name: "ThreadBusyError" });
    await held.release();
    expect(toldOf("人说的话")[0]?.state).toBe("running");
    // 没开始的一轮什么也不留下。
    expect(
      await database.select().from(threadRuns).where(eq(threadRuns.id, runId)),
    ).toEqual([]);
    toldOf("人说的话")[0]?.finish();
    await said;
    const again = await here.runner.hold({
      threadId: channel.threadId,
      runId,
      agentId: botId,
    });
    place.doneAfterMs = 10;
    await here.runTurn(turn("快要开始的活", runId));
    await again.release();
  });
  expect(story()).toEqual([
    ["人说的话", "done", 0],
    ["快要开始的活", "done", 0],
  ]);
  expect(await runningRowsOf(channel)).toEqual([]);
});

test("占着对话的进程没了：心跳过期以后，等着的活接着做", async () => {
  const here = server("j");
  const channel = await newConversation();
  const gone = `ct-gone-${randomUUID()}`;
  await asAlice(async () => {
    await database
      .insert(threads)
      .values({ id: channel.threadId, agentId: botId })
      .onConflictDoNothing();
    await database
      .insert(threadRuns)
      .values({ id: gone, threadId: channel.threadId, agentId: botId });
    await database
      .insert(threadRunLiveness)
      .values({ runId: gone, status: "running" });
  });
  const { runId } = await handOver(here, channel, "接着做的");
  await goRoundOfDispatch(here);
  expect(place.told).toEqual([]);
  expect(await cardOf(runId)).toBe("running");
  await asAlice(() =>
    database
      .update(threadRunLiveness)
      .set({ heartbeatAt: new Date(Date.now() - RUN_STALE_MS - 5_000) })
      .where(eq(threadRunLiveness.runId, gone)),
  );
  await settle(here, [runId]);
  expect(await cardOf(runId)).toBe("awaiting_review");
});

test("三台服务器抢同一段对话里的八件活：每件只做一次，前后不重叠，谁说过的话都没丢", async () => {
  const channel = await newConversation();
  const other = await newConversation();
  const here = server("k");
  const handed: string[] = [];
  for (const text of ["一", "二", "三", "四"])
    handed.push((await handOver(here, channel, text)).runId);
  const elsewhere = (await handOver(here, other, "别处")).runId;
  const due = await Promise.all(
    ["五", "六", "七", "八"].map((text) => dueRoutine(channel, text)),
  );
  const turns: Omit<Told, "finish">[] = [];
  const crew = await Promise.all(
    ["x", "y", "z"].map(async (name) => {
      const child = Bun.spawn(
        [
          process.execPath,
          `${import.meta.dir}/support/conversation-server.ts`,
          `ct-${suite}-${name}`,
          "150",
        ],
        {
          env: { ...process.env, TEST_DATABASE_URL: testDatabaseUrl() },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      let ready = () => {};
      const isReady = new Promise<void>((resolve) => {
        ready = resolve;
      });
      void (async () => {
        let rest = "";
        for await (const chunk of child.stdout.pipeThrough(
          new TextDecoderStream(),
        )) {
          const lines = (rest + chunk).split("\n");
          rest = lines.pop() ?? "";
          for (const line of lines) {
            const news = JSON.parse(line);
            if (news.ready) ready();
            else turns.push(news);
          }
        }
      })();
      await isReady;
      return child;
    }),
  );
  try {
    due.forEach(({ runId }, index) => {
      const child = crew[index % crew.length];
      child?.stdin.write(`${runId}\n`);
      child?.stdin.flush();
    });
    await until(
      "三台服务器都做完",
      async () => {
        for (const runId of [...handed, elsewhere])
          if ((await itemsOf(runId)).some((item) => !item.finishedAt))
            return false;
        // 运行结果先记、卡后收：等到卡也收好，再关掉这几台服务器。
        for (const { runId } of due)
          if (
            (await runRowOf(runId))?.status == null ||
            (await cardsOf(runId))[0]?.status === "running"
          )
            return false;
        return true;
      },
      90_000,
    );
  } finally {
    for (const child of crew) child.kill();
    await Promise.all(crew.map((child) => child.exited));
  }
  const inOrder = turns
    .filter((turn) => turn.threadId === channel.threadId)
    .toSorted((a, b) => a.startedAt - b.startedAt);
  expect(inOrder.map((turn) => turn.text).toSorted()).toEqual(
    ["一", "二", "三", "四", "五", "六", "七", "八"].toSorted(),
  );
  expect(inOrder.every((turn) => turn.state === "done")).toBe(true);
  inOrder.slice(1).forEach((turn, index) => {
    expect(turn.startedAt).toBeGreaterThanOrEqual(
      inOrder[index]?.endedAt ?? Number.POSITIVE_INFINITY,
    );
    // 每一轮都读得到前面每一轮说过的话，不管是哪台服务器做的。
    for (const earlier of inOrder.slice(0, index + 1))
      expect(turn.read.join()).toContain(`${earlier.text}做完了`);
  });
  // 派的活按派的先后做。
  expect(
    inOrder
      .map((turn) => turn.text)
      .filter((text) => ["一", "二", "三", "四"].includes(text)),
  ).toEqual(["一", "二", "三", "四"]);
  for (const runId of [...handed, elsewhere, ...due.map((one) => one.runId)])
    expect(await cardOf(runId)).toBe("awaiting_review");
  const transcript = await transcriptOf(channel);
  for (const { text } of inOrder) expect(transcript).toContain(`${text}做完了`);
}, 120_000);

// 放在最后：停用过一次，这以前到点的都算停用以前的，把时间往回拨的测试就做不成了。
test("等着的时候整个账号停用又马上恢复：两件都作废、写明原因，也不扣次数；恢复以后新派的照做", async () => {
  place.doneAfterMs = null;
  const here = server("void");
  const channel = await newConversation();
  const { runId: long } = await dueRoutine(channel, "占着的活");
  const fired = fire(here, long);
  await started("占着的活");
  const due = await dueRoutine(channel, "停用以前到点的");
  const handed = await handOver(here, channel, "停用以前派的");
  await fire(here, due.runId);
  await goRoundWhileBusy(here);
  await goRoundOfDispatch(here);

  await suspendTenant(database, alice.id, { id: "operator" });
  await restoreTenant(database, alice.id);
  place.doneAfterMs = 10;
  toldOf("占着的活")[0]?.finish();
  await fired;
  const fresh = await handOver(here, channel, "恢复以后派的");
  await settle(here, [due.runId, handed.runId, fresh.runId]);

  expect(place.told.map(({ text }) => text)).toEqual([
    "占着的活",
    "恢复以后派的",
  ]);
  expect(await runRowOf(due.runId)).toMatchObject({
    status: "skipped",
    error: VOIDED_REASON,
  });
  expect(await cardsOf(due.runId)).toEqual([]);
  expect(await cardsOf(handed.runId)).toMatchObject([
    { status: "failed", lastError: VOIDED_REASON, quotaUnits: 0 },
  ]);
  expect(await cardOf(fresh.runId)).toBe("awaiting_review");
});
