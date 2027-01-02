import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, like, sql } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createWakeUpRunner, createWakeUpStore } from "../src/agents/wake-up";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import {
  channelAgents,
  channels,
  groupMessages,
  responsibilityRuns,
  tasks,
  workItems,
} from "../src/db/schema";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import {
  createGroupTurnRunner,
  createTurnRunner,
} from "../src/routines/run-turn";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { createTaskTurn } from "../src/tasks/turn";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { reasonOfRun } from "../src/tenant/void-actions";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  COMPUTER,
  database,
  listingFiles,
  SaysAll,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

/**
 * 从队列里领来的活，一轮已经说完、正在列文件，这时停用：做完的照实记做完，领来的那一行也不当成没做成收掉，不然
 * 恢复以后请他「再试一次」，又做一遍。
 */
beforeAll(setUp);
afterAll(tearDown);

const queue = createWorkQueue(database);
const DONE = "订单都提交了";
const MOMENTS = [
  "没有停用（对照）",
  "停用又恢复",
  "停用，收尾以后才恢复",
] as const;
/** 列完了文件，领活的那一处正在记结果（{@link recording}），这时恢复。 */
const WRITING = ["停用，正在记结果时恢复", "正在记结果时停用又恢复"] as const;
type Moment = (typeof MOMENTS)[number] | (typeof WRITING)[number];

/** 记结果的那一下停在这里，等放开。 */
let hold: { reached: () => void; go: Promise<void> } | undefined;
const recording = async () => {
  hold?.reached();
  await hold?.go;
};

/** 有电脑的员工说完了、正在列文件，`when` 时停用和恢复，然后收尾。 */
async function whileListing(
  w: World,
  when: Moment,
  work: () => Promise<unknown>,
) {
  const files = listingFiles();
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const late = when === WRITING[0] || when === WRITING[1];
  if (late) hold = { reached: reached.resolve, go: go.promise };
  try {
    const done = work();
    await files.listing;
    if (when !== MOMENTS[0] && when !== WRITING[1]) await w.ban();
    if (when === MOMENTS[1]) await w.back();
    files.release();
    if (late) {
      await reached.promise;
      if (when === WRITING[1]) await w.ban();
      await w.back();
      go.resolve();
    }
    await done;
    await Bun.sleep(300);
    if (when === MOMENTS[2]) await w.back();
  } finally {
    files.release();
    go.resolve();
    hold = undefined;
    configureTurnArtifacts(undefined);
  }
}
const withComputer = (w: World, agent: SaysAll) => ({
  ...w.ports,
  buildAgentFor: async () => agent,
  toolsForTurn: async () => [COMPUTER],
});
const conversation = (w: World) =>
  runAsTenant(w.id, async () => {
    const channelId = `c-${w.id}`;
    await database
      .insert(channels)
      .values({ id: channelId, name: "对话", description: "" });
    await database.insert(channelAgents).values({ channelId, agentId: w.bot });
    return channelId;
  });

for (const when of [...MOMENTS, ...WRITING])
  test(`到点的跟进说完了、正在列文件，${when}：记做完，话带到`, async () => {
    const w = await world("mail");
    const agent = new SaysAll({ agentId: w.bot });
    const store = createWakeUpStore(database);
    await runAsTenant(w.id, () =>
      store.schedule({
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: null,
        reason: "看看订单",
        dueAt: new Date(Date.now() + 3_600_000),
      } as never),
    );
    await asPlatform(() =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(
          and(eq(workItems.kind, "bot.wakeup"), eq(workItems.tenantId, w.id)),
        ),
    );
    const said: string[] = [];
    const runner = createWakeUpRunner({
      queue,
      store,
      owner: `said-${w.id}`,
      actorFor: async (id) => ({ id, role: "user" }) as never,
      channels: {
        get: async () => null,
        direct: async () =>
          ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }) as never,
        recordActivity: async (_a, _c, { text }) => {
          await recording();
          said.push(text);
        },
      },
      runTurn: createTurnRunner(withComputer(w, agent)),
    });
    await whileListing(w, when, () =>
      asPlatform(async () => {
        for (let n = 0; n < 10 && !agent.ran; n += 1) await runner.sweep();
      }),
    );
    const [row] = await runAsTenant(w.id, () => store.list(w.id, w.bot));
    expect(row?.outcome?.status).toBe("succeeded");
    expect(said).toEqual([DONE]);
    expect(await w.cards()).toEqual([{ status: "awaiting_review", why: null }]);
  }, 30_000);

for (const when of [...MOMENTS, ...WRITING])
  test(`从巡检结果开的任务说完了、正在列文件，${when}：不写成没做成，点「再试一次」也不再做一遍`, async () => {
    const w = await world("mail");
    const store = createTaskStore(database);
    const channelId = await conversation(w);
    const taskId = await runAsTenant(w.id, async () => {
      const task = await database.transaction((tx) =>
        store.create(
          {
            ownerUserId: w.id,
            agentId: w.bot,
            channelId,
            title: "提交订单",
            why: null,
            origin: "check_in",
            suggestionId: null,
            sourceApp: null,
            sourceLink: null,
          },
          tx,
        ),
      );
      await queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: `task:${task?.id}`,
        payload: {
          ownerUserId: w.id,
          taskId: task?.id,
          text: "把订单提交了",
          runs: 2,
        },
      });
      return task?.id as string;
    });
    const agent = new SaysAll({ agentId: w.bot });
    const runner = createTaskRunner({
      database,
      store,
      channels: { create: () => Promise.reject(new Error("用不着")) },
      actorFor: async (id) => ({ id, role: "user" }),
      queue,
      owner: `said-${w.id}`,
      scopeFor: async (ownerUserId, channel, agentId) => ({
        ownerUserId,
        channelId: channel,
        agentId,
        threadId: `thread-${w.id}`,
      }),
      runTask: createTaskTurn({
        channels: {
          recordActivity: async () => {
            if (agent.ran) await recording();
          },
          signalBusy: async () => {},
        } as never,
        actorFor: async (id: string) => ({ id, role: "user" }) as never,
        runTurn: createTurnRunner(withComputer(w, agent)),
      } as never),
      retryMs: 0,
    });
    await whileListing(w, when, async () => {
      await asPlatform(async () => {
        for (let n = 0; n < 10 && !agent.ran; n += 1)
          await runner.sweep().catch(() => undefined);
      });
      await runner.idle();
    });
    const task = await runAsTenant(w.id, () => store.get(w.id, taskId));
    expect(task?.failure).toBeNull();
    expect(task?.status).not.toBe("failed");
    await runAsTenant(w.id, () => runner.again(w.id, taskId)).catch(
      () => undefined,
    );
    await runner.idle();
    expect(agent.ran).toBe(1);
    expect(await w.cards()).toEqual([{ status: "awaiting_review", why: null }]);
  }, 30_000);

/** 一件长期目标，从它的队列里领。`asksFirst`：第一轮要本人批准一个动作，批准了也做了，正要接着往下做。 */
async function goalOf(w: World, asksFirst = false) {
  const { id, bot } = w;
  const channelId = await conversation(w);
  const store = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: `thread-${id}` }),
  });
  const agent = new SaysAll({ agentId: bot });
  const turn = createTurnRunner(withComputer(w, agent));
  const approvals = createApprovalStore(database, board);
  const action = {
    actorId: id,
    botId: bot,
    toolRef: "mcp/mail/send",
    effect: "write" as const,
    scope: "project" as const,
    args: {},
    target: {},
  };
  const said: string[] = [];
  let asked = "";
  let sent = 0;
  const engine = createResponsibilityEngine({
    store: {
      ...store,
      settleRun: async (...result) => {
        await recording();
        return store.settleRun(...result);
      },
    },
    queue,
    board,
    voidedReasonOf: ({ ownerUserId, runId, continuation }) =>
      runAsTenant(ownerUserId, () =>
        reasonOfRun(
          database,
          ownerUserId,
          runId,
          continuation?.waiting.approvalId,
        ),
      ),
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    onReply: async (_c, text) => void said.push(text),
    runTurn: async (input) => {
      if (asksFirst && !asked) {
        const { id: approvalId } = await approvals.open(
          approvalAction({
            ...action,
            continuation: {
              runId: randomUUID(),
              threadId: `thread-${id}`,
              toolCallId: randomUUID(),
              toolName: action.toolRef,
              args: {},
              messages: [],
              state: {},
              context: [],
              forwardedProps: {},
            },
          }),
        );
        asked = approvalId;
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId,
        });
      }
      return turn({
        ownerUserId: input.ownerUserId,
        routineId: input.runId,
        agentId: input.agentId,
        threadId: input.threadId,
        instruction: "接着做",
        cardOwnedByCaller: input.cardOwnedByCaller,
        runRef: input.runId,
      } as never);
    },
  });
  const due = () =>
    runAsTenant(id, () =>
      database
        .update(workItems)
        .set({ runAt: sql`now() - interval '1 year'` })
        .where(eq(workItems.tenantId, id)),
    );
  const runId = await runAsTenant(id, async () => {
    const goal = await store.create(id, {
      agentId: bot,
      channelId,
      title: "报价",
      instruction: "给客户发报价，再记到表里",
      successCriteria: "发了",
      trial: false,
    });
    const { runIds } = await engine.ingest({
      ownerUserId: id,
      responsibilityId: goal.id,
      source: "manual",
      externalId: randomUUID(),
      type: "requested",
      payload: {},
    });
    return runIds[0] as string;
  });
  await due();
  if (asksFirst) {
    await asPlatform(() => engine.dispatch({ owner: `ask-${id}`, limit: 1 }));
    await runAsTenant(id, () =>
      approvals.decide(id, asked, "allow_once", "web"),
    );
    const service = createApprovalService(approvals, undefined, undefined, {
      settlement: "database",
    });
    const tick = createApprovalResumeTick({
      approvalQueue: queue,
      approvalOwner: `ask-${id}`,
      approvalService: service,
      executeApprovedAction: async () => {
        await service.gate({
          ...action,
          continuation: currentApprovalContext(),
        });
        sent += 1;
        return "发出去了";
      },
      database,
      responsibilityStore: store,
      groupConversations: { continueWaiting: (_id, run) => run() },
      approvalContinuationRunner: async () => ({ replyText: "" }),
      channelStore: {} as never,
      actorFor: async () => ({ id }) as never,
      notify: async () => undefined,
    });
    for (let round = 0; round < 3; round += 1) {
      await due();
      await asPlatform(tick);
    }
    await due();
    expect(sent).toBe(1);
  }
  const left = () =>
    runAsTenant(id, async () => {
      const [run] = await database
        .select({
          status: responsibilityRuns.status,
          why: responsibilityRuns.error,
        })
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId));
      const [card] = await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.runRef, runId));
      return { run, card };
    });
  return { engine, said, left };
}

for (const asksFirst of [false, true])
  for (const when of asksFirst ? MOMENTS : [...MOMENTS, ...WRITING])
    test(`长期目标${asksFirst ? "批准的动作做了以后接着做" : ""}的一轮说完了、正在列文件，${when}：记做完`, async () => {
      const w = await world("mail");
      const { engine, said, left } = await goalOf(w, asksFirst);
      await whileListing(w, when, () =>
        asPlatform(() => engine.dispatch({ owner: `said-${w.id}`, limit: 1 })),
      );
      expect(await left()).toEqual({
        run: { status: "succeeded", why: null },
        card: { status: "awaiting_review", why: null },
      });
      expect(said).toEqual([DONE]);
    }, 30_000);

test("长期目标的一轮说完了、正在列文件，停用又恢复，服务器随即没了：队列再轮到时收掉，不会一直写着正在做", async () => {
  const w = await world("mail");
  const { engine, left } = await goalOf(w);
  const files = listingFiles();
  try {
    const going = asPlatform(() =>
      engine.dispatch({ owner: `said-${w.id}`, limit: 1 }),
    ).catch(() => undefined);
    await files.listing;
    await w.ban();
    await w.back();
    // 从这里起，领了活的那个进程不再写任何东西。
    const longAgo = new Date(Date.now() - 2 * 24 * 3_600_000);
    await runAsTenant(w.id, async () => {
      await database
        .update(workItems)
        .set({ leaseUntil: longAgo })
        .where(eq(workItems.tenantId, w.id));
      await database
        .update(tasks)
        .set({ updatedAt: longAgo })
        .where(eq(tasks.tenantId, w.id));
    });
    for (let round = 0; round < 2; round += 1) {
      await asPlatform(() =>
        engine.dispatch({ owner: `after-${w.id}`, limit: 50 }),
      ).catch(() => undefined);
      await asPlatform(() => board.reclaimAbandoned({ olderThanMs: 600_000 }));
    }
    const { run, card } = await left();
    expect(run?.status).not.toBe("running");
    expect(card?.status).not.toBe("running");
    files.release();
    await going;
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 30_000);

/**
 * 别人也在的群里，回答要先问过本人才给大家看；他停用着，没有人能答应。所以那里的一轮说完了也作废，话不能露给同事。
 */
for (const when of [MOMENTS[1], MOMENTS[2]])
  test(`有同事的群里，一轮说完了、正在列文件，${when}：同事看不到这个回答`, async () => {
    const w = await world("mail");
    const colleague = await world("mail");
    const { id } = w;
    const profiles = createAgentProfileStore(
      database,
      new URL("https://managed.example.test/ag-ui"),
    );
    const identity = createThreadIdentity("test-deployment");
    const channelStore = createChannelStore(database, profiles, identity);
    const actor = { id, role: "user" as const };
    const both = await runAsTenant(id, async () => {
      const ids: string[] = [];
      for (const name of ["Ada", "Grace"])
        ids.push(
          (
            await profiles.create(actor, {
              name,
              title: "员工",
              roleDescription: "回答简短。",
              visibility: "private",
            })
          ).id,
        );
      return ids;
    });
    const agent = new SaysAll({ agentId: both[0] });
    const groups = createGroupConversations({
      store: createGroupStore(database, () => identity.mint()),
      queue,
      owner: `said-${id}`,
      roster: async () => both.map((bot) => ({ id: bot, name: bot })),
      runTurn: createGroupTurnRunner(withComputer(w, agent)),
      caps: { maxDepth: 1, maxPerRun: 1 },
      mayAddress: async () => true,
      auditStore: { insert: async () => {} },
      createChannel: (
        _ownerUserId: string,
        agentIds: string[],
        options: never,
      ) => channelStore.create(actor, agentIds, options),
      progressEveryMs: 0,
      board,
      announce: async () => {},
      // 停用着的时候名单读出来是空的，这一问就答「可以给大家看」。
      privateShare: async () => ({ status: "allowed" }),
    } as never);
    const channel = await runAsTenant(id, () =>
      groups.create(id, { agentIds: both }),
    );
    await runAsTenant(id, () =>
      groups.addMember(id, channel.id, {
        email: `${colleague.id}@example.test`,
      }),
    );
    const key = `m-${randomUUID()}`;
    await runAsTenant(id, () =>
      groups.send(id, channel.id, {
        id: key,
        text: `@${both[0]} 把订单提交了`,
      }),
    );
    await whileListing(w, when, () =>
      asPlatform(async () => {
        for (let n = 0; n < 30 && !agent.ran; n += 1) await groups.sweep();
      }),
    );
    const lines = await runAsTenant(colleague.id, () =>
      database
        .select({ text: groupMessages.text })
        .from(groupMessages)
        .where(like(groupMessages.id, `${key}:%`)),
    );
    expect(agent.ran).toBe(1);
    expect(lines).toEqual([{ text: VOIDED_IN_GROUP }]);
    expect(await w.cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  }, 30_000);
