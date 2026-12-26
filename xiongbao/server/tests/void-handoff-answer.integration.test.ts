/**
 * 转交出去的一跳，被转交的员工在停用以前就把答案说完了，或者把成果交了。答案不在哪一段本人看得到的对话里，要靠紧接着排进队列
 * 的那一行带回问的那段对话：活已经做了，恢复以后照样带到，不再做一遍。问的是有同事在的群就不带了：和在那里说的别的话一样作废。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { RunAgentInput } from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import { of } from "rxjs";
import { concatMap, delay } from "rxjs/operators";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import { startHandoffDelivery } from "../src/agents/handoff-wiring";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import type { AuditEventInput } from "../src/audit";
import { createThreadIdentity } from "../src/channels/thread-identity";
import {
  configureTurnArtifacts,
  withSideEventsThenArtifacts,
} from "../src/computer/turn-artifacts";
import {
  groupBotThreads,
  groupMessages,
  threadRunEvents,
  workItems,
} from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { testDatabaseUrl } from "./support/database";
import { groupWorld } from "./support/group-world";
import { HandsIn } from "./support/hands-in";
import {
  board,
  database,
  listingFiles,
  SaysAll,
  setUp,
  tearDown,
  runner as threadRunner,
  until,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);
const queue = createWorkQueue(database);
const ANSWER = "订单都提交了";

/** 说完了，收尾还压着：有电脑，在列这一轮留下的文件。 */
class Closing extends SaysAll {
  override run(input: RunAgentInput) {
    // 一句一句地来，和真的模型一样。
    const said = super
      .run(input)
      .pipe(concatMap((event) => of(event).pipe(delay(1))));
    return withSideEventsThenArtifacts(said, {
      runId: input.runId,
      botId: this.agentId as string,
      personId: "p",
      threadId: input.threadId,
      continues: false,
    });
  }
}

/** 甲问这位员工的一件活。 */
const asks = (w: World, threadId: string, fromBotId = `${w.id}-asker`) =>
  runAsTenant(w.id, () =>
    queue.offer({
      kind: HANDOFF_KIND,
      key: `asked-${w.id}:${w.bot}`,
      payload: {
        fromBotId,
        toBotId: w.bot,
        actorId: w.id,
        threadId,
        runId: `asked-${w.id}`,
        depth: 1,
        task: "把订单提交了",
      },
    }),
  );
/** 队列里这个人的那几行：转交的一跳，和带答案回去的（`home`）。 */
const rowsOf = async (w: World) =>
  (
    await runAsTenant(w.id, () =>
      database
        .select({
          key: workItems.key,
          due: workItems.runAt,
          finished: workItems.finishedAt,
          why: workItems.lastError,
        })
        .from(workItems)
        .where(
          and(eq(workItems.tenantId, w.id), eq(workItems.kind, HANDOFF_KIND)),
        ),
    )
  ).map(({ key, ...row }) => ({ ...row, home: key.startsWith("relay:") }));
const homeOf = async (w: World) => (await rowsOf(w)).find(({ home }) => home);

/**
 * 甲把一件活转给这位员工。`asking.busy` 时本人正在问的那段对话里说话，答案写不进去；`asking.closed`：员工那一轮的流关了，
 * 领来的那一行还没收掉。
 */
async function hop(w: World, agent = new SaysAll({ agentId: w.bot })) {
  const threadId = `asking-${w.id}`;
  const asking: { busy: boolean; closed?: () => Promise<unknown> } = {
    busy: false,
  };
  const runner = createHandoffRunner({
    queue,
    owner: `hop-${w.id}`,
    busyRetryFirstMs: 10,
    sign: () => "signed",
    auditStore: { insert: async () => {} } as never,
    delivery: createHandoffDelivery({
      admission: serverTurnAdmission,
      agentFor: async () => agent,
      history: async () => [],
      newRunId: () => randomUUID(),
      mintThreadId: () => `answering-${w.id}`,
      lock: {
        acquire: async (on: { runId: string; threadId: string }) =>
          asking.busy && on.threadId === threadId ? null : { runId: on.runId },
        renew: async () => {},
        release: async (on: { threadId: string }) => {
          if (on.threadId !== threadId) await asking.closed?.();
        },
      },
      runner: threadRunner as never,
      board,
      busyWaitMs: 100,
    } as never),
  });
  await asks(w, threadId);
  const sweep = () => asPlatform(() => runner.sweep());
  const turning = async (met: () => boolean | Promise<boolean>) => {
    for (let n = 0; n < 40 && !(await met()); n += 1) {
      await sweep();
      await Bun.sleep(25);
    }
  };
  const answers = async () => {
    const events = await runAsTenant(w.id, () =>
      database
        .select({ event: threadRunEvents.event })
        .from(threadRunEvents)
        .where(eq(threadRunEvents.threadId, threadId)),
    );
    return events.filter(({ event }) => JSON.stringify(event).includes(ANSWER))
      .length;
  };
  return { agent, asking, sweep, turning, answers };
}

/** 又转了几圈以后：答案带到了几次，活做过几遍，哪些行没收掉、哪些说作废，卡怎么说。 */
async function outcome(w: World, h: Awaited<ReturnType<typeof hop>>) {
  await h.turning(async () => (await h.answers()) > 0);
  await h.sweep();
  const rows = await rowsOf(w);
  return {
    answers: await h.answers(),
    ran: h.agent.ran,
    left: rows.filter(({ finished }) => !finished).length,
    voided: rows.filter(({ why }) => why === VOIDED_REASON).length,
    cards: await w.cards(),
  };
}
const DONE = {
  ran: 1,
  left: 0,
  voided: 0,
  cards: [{ status: "awaiting_review" as const, why: null }],
};
const ARRIVED = { ...DONE, answers: 1 };

for (const out of ["没有停用（对照）", "停用又恢复", "停用时轮到过，再恢复"])
  test(`答完、还没带回去，${out}`, async () => {
    const w = await world("mail");
    const h = await hop(w);
    await h.turning(async () => Boolean(await homeOf(w)));
    if (!out.startsWith("没有")) {
      await w.ban();
      if (out.startsWith("停用时")) {
        await h.sweep();
        expect(await h.answers()).toBe(0);
      }
      await w.back();
    }
    expect(await outcome(w, h)).toEqual(ARRIVED);
  }, 30_000);

test("答案要带回的那段对话正忙，等着的时候停用又恢复", async () => {
  const w = await world("mail");
  const h = await hop(w);
  h.asking.busy = true;
  await h.turning(async () => Boolean(await homeOf(w)));
  await h.sweep();
  await h.sweep();
  // 放回去再等，不算试过。
  expect((await homeOf(w))?.finished).toBeNull();
  await w.ban();
  await w.back();
  h.asking.busy = false;
  expect(await outcome(w, h)).toEqual(ARRIVED);
}, 30_000);

for (const back of [
  "马上恢复",
  "流关了、那一行还没收掉时恢复",
  "收完尾才恢复",
] as const)
  for (const checked of [false, true])
    test(`已经说完、正在收尾时停用，${back}${checked ? "，巡查轮到过它" : ""}`, async () => {
      const w = await world("mail");
      const files = listingFiles();
      try {
        const h = await hop(w, new Closing({ agentId: w.bot }));
        if (back.startsWith("流关了")) h.asking.closed = w.back;
        const swept = h.sweep();
        await files.listing;
        await w.ban();
        if (back === "马上恢复") await w.back();
        if (checked) await checkRunningTurnsForTests();
        files.release();
        await swept;
        if (back === "收完尾才恢复") {
          await h.sweep();
          await w.back();
        }
        expect(await outcome(w, h)).toEqual(ARRIVED);
      } finally {
        files.release();
        configureTurnArtifacts(undefined);
      }
    }, 30_000);

for (const stopped of [true, false])
  test(`已经交了成果、正说客套话时停用，${stopped ? "被停下，后来才恢复" : "马上恢复，照常说完"}`, async () => {
    const w = await world("mail");
    const agent = new HandsIn(w);
    const h = await hop(w, agent);
    const swept = h.sweep();
    await agent.handedIn.promise;
    await w.ban();
    if (stopped) await checkRunningTurnsForTests();
    else {
      await w.back();
      agent.finish();
    }
    await swept;
    if (stopped) await w.back();
    // 被停下的，那句客套话没说完：成果在卡上。
    expect(await outcome(w, h)).toMatchObject(stopped ? DONE : ARRIVED);
  }, 30_000);

/**
 * 在群里问的一跳，照线上那样接好：答案往哪里带、该不该带，问的是真的群。`queued`：答完了，带答案的那一行刚排上；`hopOver`：
 * 被问的员工那一跳收掉了，答案要带的也排上了。
 */
async function askedInGroup(
  w: World,
  {
    shared,
    queued,
    agent = new SaysAll({ agentId: w.bot }),
  }: { shared: boolean; queued?: () => Promise<unknown>; agent?: SaysAll },
) {
  const group = await groupWorld(w, { shared });
  const reader = shared ? await world("mail") : w;
  if (shared)
    await runAsTenant(w.id, () =>
      group.groups.addMember(w.id, group.channel.id, {
        email: `${reader.id}@example.test`,
      }),
    );
  await group.say("@Ada 去问问财务");
  await group.drain();
  const [ada] = await runAsTenant(w.id, () =>
    database
      .select()
      .from(groupBotThreads)
      .where(eq(groupBotThreads.channelId, group.channel.id)),
  );
  if (!ada) throw new Error("群里的员工还没有自己的对话");
  const hopOver = Promise.withResolvers<void>();
  const stops: (() => unknown)[] = [];
  let told = false;
  await startHandoffDelivery({
    config: {
      databaseUrl: testDatabaseUrl(),
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as never,
    database,
    bootAuditStore: {
      insert: async ({ eventType, targetId }: AuditEventInput) => {
        if (eventType === "agent.handoff_delivered" && targetId === w.bot)
          hopOver.resolve();
      },
    } as never,
    actorFor: async (id) => ({ id, role: "user" }),
    copilotRuntime: {
      agentFor: async ({ botId }: { botId: string }) =>
        botId === w.bot ? agent : new SaysAll({ agentId: botId }),
      history: async () => [],
      threadLock: {
        acquire: async ({ runId }: { runId: string }) => ({ runId }),
        renew: async () => {},
        release: async () => {},
      },
      threadRunner: () => threadRunner,
    } as never,
    threadIdentity: createThreadIdentity("test-deployment"),
    groupConversations: group.groups,
    channelStore: {
      signalWork: async () => {
        if (told || !(await homeOf(w))) return;
        told = true;
        await queued?.();
      },
      signalBusy: async () => {},
    } as never,
    board,
    startup: {
      acquire: async (open, close) => {
        const opened = await open();
        stops.push(() => close(opened));
        return opened;
      },
      acquireSync: (open, close) => {
        const opened = open();
        stops.push(() => close(opened));
        return opened;
      },
    },
  });
  return {
    agent,
    ask: () => asks(w, ada.threadId, ada.agentId),
    hopOver: hopOver.promise,
    /** 从别的员工那里带回来的话，看群的人看得到的：有同事的，是同事看到的。 */
    seen: async () =>
      (
        await runAsTenant(reader.id, () =>
          database
            .select({ id: groupMessages.id, text: groupMessages.text })
            .from(groupMessages)
            .where(eq(groupMessages.channelId, group.channel.id)),
        )
      ).flatMap(({ id, text }) => (id.startsWith("handoff:") ? text : [])),
    stop: () => Promise.all(stops.map((stop) => stop())),
  };
}

for (const shared of [true, false])
  for (const out of ["又马上恢复", "停着的时候轮到过它，再恢复"] as const)
    test(`答案要带回${shared ? "有同事的群" : "自己的多员工对话"}，还没带到就停用，${out}：${shared ? "作废，同事看不到" : "带到一次"}`, async () => {
      // 只留熊宝账号登录：熊宝账号停用就是整个人停用，人还在群里。
      configureSignIn({ database, accountOnly: true });
      const w = await world("bound");
      const asked = await askedInGroup(w, {
        shared,
        queued: async () => {
          await w.bear(true);
          if (out === "又马上恢复") await w.bear(false);
        },
      });
      try {
        await asked.ask();
        // 带答案的那一行怎么说：停着的时候，和最后。
        const whys: (string | null | undefined)[] = [];
        if (out !== "又马上恢复") {
          // 作废的当场收掉；要带到的等他回来，往后推。
          const row = await until(
            () => homeOf(w),
            (row) =>
              Boolean(row?.finished) ||
              (row?.due.getTime() ?? 0) > Date.now() + 60_000,
          );
          whys.push(row?.why);
          await w.bear(false);
        }
        const row = await until(
          () => homeOf(w),
          (row) => Boolean(row?.finished),
          10_000,
        );
        whys.push(row?.why);
        expect({
          whys,
          seen: await asked.seen(),
          ran: asked.agent.ran,
        }).toEqual({
          whys: whys.map(() => (shared ? VOIDED_REASON : null)),
          seen: shared ? [] : [ANSWER],
          ran: 1,
        });
      } finally {
        await asked.stop();
        configureSignIn({ database });
      }
    }, 30_000);

/** 答案说完了、还在列文件：带答案的那一行要到恢复以后才排，停用的那一刻没有它可作废。 */
for (const shared of [true, false])
  test(`答案要带回${shared ? "有同事的群" : "自己的多员工对话"}，正在收尾时停用又马上恢复：${shared ? "不带了，同事看不到" : "带到一次（对照）"}`, async () => {
    configureSignIn({ database, accountOnly: true });
    const w = await world("bound");
    const agent = new Closing({ agentId: w.bot });
    const asked = await askedInGroup(w, { shared, agent });
    const files = listingFiles();
    try {
      await asked.ask();
      await files.listing;
      await w.bear(true);
      await w.bear(false);
      files.release();
      await asked.hopOver;
      const queued = Boolean(await homeOf(w));
      // 排上了的，看它带到没有。
      if (queued)
        await until(
          () => homeOf(w),
          (row) => Boolean(row?.finished),
          10_000,
        );
      expect({ queued, seen: await asked.seen(), ran: agent.ran }).toEqual({
        queued: !shared,
        seen: shared ? [] : [ANSWER],
        ran: 1,
      });
    } finally {
      files.release();
      await asked.stop();
      configureTurnArtifacts(undefined);
      configureSignIn({ database });
    }
  }, 30_000);
