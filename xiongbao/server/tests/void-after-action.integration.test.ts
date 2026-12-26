import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  channels,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  tasks,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 本人批准的动作已经做了、员工还没接着说，这时整个账号停用又恢复：活作废，但卡片、运行和对话都要说清动作做没做。
 * 只说「没做完，请重新交代」，本人照做就会做两遍。
 * 真的：数据库、审批、队列、看板、停用和恢复。假的：动作本身、员工接着说的一轮，和往对话里写一句。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const store = createApprovalStore(database, board);
const queue = createWorkQueue(database);
const suite = randomUUID().slice(0, 8);
const people: string[] = [];
const stop = (id: string) => suspendTenant(database, id, { id: "boss" });
const back = (id: string) => restoreTenant(database, id);

afterAll(async () => {
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database
      .delete(approvalRequests)
      .where(inArray(approvalRequests.ownerUserId, people));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

/** 停在一个要本人批准的动作上的一件活。`from`：从对话里派的，还是例行任务、长期目标的一次。 */
async function stopped(from: "chat" | "routine" | "goal" | "by hand" = "chat") {
  const id = `after-${suite}-${people.length}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  const turnId = randomUUID();
  const inChat = from === "chat" || from === "by hand";
  const runRef = inChat ? turnId : randomUUID();
  await board.opened({
    tenantId: id,
    title: "给客户发报价，再把结果记到表里",
    source: "chat",
    runRef,
  });
  const request = await runAsTenant(id, () =>
    store.open(
      approvalAction({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: { x: 1 },
        target: {},
        ...(from === "by hand"
          ? { policy: { behaviour: "hand_off", reason: "这一步由你来做。" } }
          : {}),
        continuation: {
          runId: turnId,
          threadId: `${id}-thread`,
          toolCallId: randomUUID(),
          toolName: "mcp/mail/send",
          args: { x: 1 },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      }),
    ),
  );
  const waiting = { kind: "approval" as const, approvalId: request.id };
  await runAsTenant(id, async () => {
    if (inChat) return;
    await database.insert(agents).values({
      id: `${id}-bot`,
      name: "小赵",
      type: "built_in",
      configuration: {},
    });
    if (from === "routine") {
      await database.insert(routines).values({
        id: runRef,
        ownerUserId: id,
        agentId: `${id}-bot`,
        channelId: id,
        instruction: "发报价",
        cron: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 86_400_000),
      });
      await database
        .insert(routineRuns)
        .values({ id: runRef, routineId: runRef, status: "waiting", waiting });
      return;
    }
    await database.insert(responsibilities).values({
      id: runRef,
      ownerUserId: id,
      agentId: `${id}-bot`,
      channelId: id,
      threadId: id,
      title: "报价",
      instruction: "发报价",
      successCriteria: "发了",
    });
    await database.insert(responsibilityEvents).values({
      id: runRef,
      ownerUserId: id,
      source: "manual",
      externalId: runRef,
      type: "manual",
      payload: {},
    });
    await database.insert(responsibilityRuns).values({
      id: runRef,
      responsibilityId: runRef,
      eventId: runRef,
      status: "waiting",
      waiting,
    });
  });

  const told: string[] = [];
  const state = { sent: 0, spoke: 0, busy: true };
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `after-${id}`,
    approvalService: service,
    executeApprovedAction: async () => {
      await service.gate({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: { x: 1 },
        target: {},
        continuation: currentApprovalContext(),
      });
      state.sent += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: {
      resumeWaiting: async () => {
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      },
    } as unknown as ResponsibilityStore,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async (turn) => {
      if (state.busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      turn.onStarted?.();
      state.spoke += 1;
      return { replyText: "" };
    },
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    // 和 `localThreadRunner` 一样：停着的人的对话不让写，停用前就在等的活也不让写。
    say: async ({ text, tenantId }) => {
      if (await accessLost(database, tenantId)) throw new Error("写不进去");
      if (state.busy) return false;
      told.push(text);
      return true;
    },
  });
  /** 轮到这个人排着的几次。等得最久的先领，库里别处留下的排在后面。 */
  const go = async () => {
    for (let round = 0; round < 3; round += 1) {
      await runAsTenant(id, () =>
        database
          .update(workItems)
          .set({ runAt: sql`now() - interval '1 year'` })
          .where(eq(workItems.tenantId, id)),
      );
      await asPlatform(tick);
    }
  };
  const decide = (word: "allow_once" | "handled" | "deny") =>
    runAsTenant(id, () => store.decide(id, request.id, word, "web"));
  const left = () =>
    runAsTenant(id, async () => ({
      approval: await store
        .get(id, request.id)
        .then(({ status, result }) => [status, result?.content]),
      card: await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.runRef, runRef)),
      runs: [
        ...(await database
          .select({ status: routineRuns.status, why: routineRuns.error })
          .from(routineRuns)
          .where(eq(routineRuns.id, runRef))),
        ...(await database
          .select({
            status: responsibilityRuns.status,
            why: responsibilityRuns.error,
          })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runRef))),
      ],
      queue: await database
        .select({
          over: sql<boolean>`${workItems.finishedAt} is not null`,
          due: sql<boolean>`${workItems.runAt} <= now()`,
        })
        .from(workItems)
        .where(eq(workItems.tenantId, id)),
    }));
  return { id, request, told, state, go, decide, left };
}

for (const from of ["chat", "routine", "goal"] as const)
  for (const meets of [false, true])
    test(`动作做了（${from}），停用又恢复，停用期间${meets ? "轮到过" : "没轮到"}：都说动作做了，不再做，也不接着做`, async () => {
      const work = await stopped(from);
      await work.decide("allow_once");
      await work.go();
      expect(work.state).toMatchObject({ sent: 1, spoke: 0 });
      await stop(work.id);
      if (meets) {
        await work.go();
        // 人停着，对话写不进去：留到恢复以后再说，中间不丢。
        expect(work.told).toEqual([]);
        expect((await work.left()).queue).toEqual([
          { over: false, due: false },
        ]);
      }
      await back(work.id);
      const done = VOIDED_ACTION_REASONS.done;
      const says = {
        card: [{ status: "failed" as const, why: done }],
        runs:
          from === "chat" ? [] : [{ status: "skipped" as const, why: done }],
      };
      expect(await work.left()).toMatchObject({
        ...says,
        queue: [{ over: false, due: true }],
      });
      // 对话正忙：过一会儿再说，不算丢了。
      await work.go();
      expect(work.told).toEqual([]);
      work.state.busy = false;
      await work.go();
      expect(work.told).toEqual([done]);
      expect(work.state).toMatchObject({ sent: 1, spoke: 0 });
      expect(await work.left()).toEqual({
        ...says,
        approval: ["completed", "发出去了"],
        queue: [{ over: true, due: true }],
      });
    }, 30_000);

for (const word of ["allow_once", "deny"] as const)
  for (const meets of [false, true])
    test(`派给员工的活停在批准上，他${word === "deny" ? "没批准" : "批准了、动作还没做"}，停用又恢复，停用期间${meets ? "轮到过" : "没轮到"}：对话列表不再说在等他`, async () => {
      const work = await stopped();
      const mine = () =>
        runAsTenant(work.id, () =>
          database
            .select({ text: channels.lastMessage })
            .from(channels)
            .where(eq(channels.id, `${work.id}-channel`)),
        );
      const { runId } = work.request.action.continuation as { runId: string };
      await runAsTenant(work.id, () =>
        database.insert(channels).values({
          id: `${work.id}-channel`,
          name: "对话",
          description: "",
          lastMessage: "等你批准发报价",
          lastMessageSourceId: `dispatch:${runId}`,
        }),
      );
      await work.decide(word);
      await stop(work.id);
      if (meets) await work.go();
      await back(work.id);
      await work.go();
      expect(work.state).toMatchObject({ sent: 0, spoke: 0 });
      expect(await mine()).toEqual([{ text: VOIDED_REASON }]);
    }, 30_000);

test("动作开始做了、不知道做成没有：让本人先看看", async () => {
  const work = await stopped();
  await work.decide("allow_once");
  await runAsTenant(work.id, () =>
    database
      .update(approvalRequests)
      .set({ status: "consumed", consumedAt: new Date() })
      .where(eq(approvalRequests.id, work.request.id)),
  );
  await stop(work.id);
  await back(work.id);
  work.state.busy = false;
  await work.go();
  const { unsure } = VOIDED_ACTION_REASONS;
  expect(work.told).toEqual([unsure]);
  expect(work.state).toMatchObject({ sent: 0, spoke: 0 });
  const left = await work.left();
  expect(left.card).toEqual([{ status: "failed", why: unsure }]);
  expect(left.approval[0]).toBe("completed");
}, 30_000);

test("本人自己做了的一步：审批结掉，卡片不叫他重做；还没做的照旧请他重新交代", async () => {
  for (const meets of [false, true]) {
    const work = await stopped("by hand");
    await work.decide("handled");
    await work.go();
    await stop(work.id);
    if (meets) await work.go();
    await back(work.id);
    const left = await work.left();
    expect(left.approval[0]).toBe("completed");
    expect(left.card).toEqual([
      { status: "failed", why: VOIDED_ACTION_REASONS.done },
    ]);
    expect(left.queue).toMatchObject([{ over: true }]);
  }
  const unread = await stopped();
  await unread.decide("allow_once");
  await stop(unread.id);
  await back(unread.id);
  const left = await unread.left();
  expect(left.card[0]?.why).toContain("请重新交代");
  expect(left.card[0]?.why).not.toContain("已经做了");
}, 30_000);

test("同时有别人：他的动作做了，员工照常接着说", async () => {
  const [work, other] = [await stopped(), await stopped()];
  for (const one of [work, other]) await one.decide("allow_once");
  await other.go();
  await stop(work.id);
  await back(work.id);
  other.state.busy = false;
  await other.go();
  expect(other.state).toMatchObject({ sent: 1, spoke: 1 });
  expect(other.told).toEqual([]);
}, 30_000);
