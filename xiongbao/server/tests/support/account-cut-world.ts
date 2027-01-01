/**
 * 绑着熊宝账号的老用户、只有熊宝账号的人：真的审批、问题、看板、长期目标、队列和断开，模型和 AIGC 是假的。
 * `xiongbao-account-cut-afterwards.integration.test.ts` 里的用例都从这里起头。
 */
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../../src/agents/lifecycle";
import {
  createApprovalQuestions,
  withQuestionParking,
} from "../../src/approvals/questions";
import {
  reopenStoppedApproval,
  takeBackUndone,
} from "../../src/approvals/reopen";
import { createApprovalResumeTick } from "../../src/approvals/resume-sweep";
import { createApprovalService } from "../../src/approvals/service";
import { createApprovalStore } from "../../src/approvals/store";
import {
  approvalAction,
  currentApprovalContext,
} from "../../src/approvals/types";
import { createDatabase } from "../../src/db/client";
import {
  agents,
  boardCards,
  channelAgents,
  channels,
  intelligenceChannelMappings,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../../src/db/schema";
import { createResponsibilityStore } from "../../src/responsibilities/store";
import { createTaskProjector } from "../../src/tasks/projector";
import { isAccessRevoked } from "../../src/tenant/access";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { withSignInFrame } from "../../src/tenant/sign-in-frame";
import { createWorkQueue } from "../../src/work/queue";
import type { AccountClient } from "../../src/xiongbao-account/client";
import { accountEmail } from "../../src/xiongbao-account/identity";
import { createAccountService } from "../../src/xiongbao-account/service";
import {
  configureSignIn,
  pauseAccountWork,
} from "../../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./database";

export const database = createDatabase(testDatabaseUrl(), TEST_POOL);
export const queue = createWorkQueue(database);
const projector = createTaskProjector(database);
export const questions = createApprovalQuestions(
  database,
  async () => {},
  projector,
);
export const board = withQuestionParking(projector, questions);
const threadOf = (channelId: string) => `${channelId}-thread`;
export const goals = createResponsibilityStore(database, {
  resolveTarget: async (_owner, _agent, channelId) => ({
    threadId: threadOf(channelId),
  }),
});
const approvals = createApprovalStore(database, board);
const disabled = new Map<string, boolean>();
const account = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: disabled.get(id) ?? false,
});
/** 断开当场说给本人的话。 */
const told = new Map<string, string[]>();
const tellingOf = (id: string) => {
  const lines = told.get(id) ?? [];
  told.set(id, lines);
  return lines;
};
const service = createAccountService({
  database,
  client: {
    exchange: account,
    user: account,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: async () => {
    throw new Error("都是先建好的");
  },
  pauseWork: (userId) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
  takeBackUndone: (transaction, userId) =>
    takeBackUndone(transaction, userId, board, async (_wait, reason) => {
      tellingOf(userId).push(reason);
    }),
});
const made: string[] = [];

/** `accountOnly`：只留熊宝账号登录，这时绑着的老用户也是整个人停下。 */
export function setUp(accountOnly = false) {
  const accessRevokedOf = (userId: string) => isAccessRevoked(database, userId);
  configureSignIn({ database, accountOnly, accessRevokedOf });
  configureBotLifecycle({ database, accessRevokedOf });
}

export async function tearDown() {
  resetBotLifecycleForTests();
  configureSignIn({});
  await asPlatform(async () => {
    await database
      .delete(boardCards)
      .where(inArray(boardCards.ownerUserId, made));
    await database.delete(tasks).where(inArray(tasks.tenantId, made));
    await database.delete(workItems).where(inArray(workItems.tenantId, made));
    await database.delete(users).where(inArray(users.id, made));
  });
  // Left open, as in `parked-world.ts`: files that use this world may share one process on a CI shard.
}

export type Person = Awaited<ReturnType<typeof person>>;

/** `bound`：有自己邮箱、又绑了熊宝账号的老用户；不是的话，只有熊宝账号。 */
export async function person({ bound }: { bound: boolean }) {
  const id = `cut-${randomUUID()}`;
  const accountId = randomUUID();
  const [bot, channel] = [`${id}-bot`, `${id}-channel`];
  const thread = threadOf(channel);
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email: bound ? `${id}@example.test` : accountEmail(accountId),
    }),
  );
  await runAsTenant(id, async () => {
    await database
      .insert(xiongbaoAccountLinks)
      .values({ tenantId: id, userId: id, accountId, userName: "熊宝用户" });
    await database
      .insert(agents)
      .values({ id: bot, name: "小赵", type: "built_in", configuration: {} });
    await database
      .insert(channels)
      .values({ id: channel, name: "对话", description: "" });
    await database
      .insert(channelAgents)
      .values({ channelId: channel, agentId: bot });
    await database
      .insert(intelligenceChannelMappings)
      .values({ channelId: channel, userId: id, threadId: thread });
  });
  const bear = async (stop: boolean) => {
    disabled.set(accountId, stop);
    await service.check(accountId);
  };
  /** 本人用原来的登录在网页上做的事。 */
  const own = <T>(work: () => Promise<T>) =>
    withSignInFrame(
      async () => ({ userId: id, via: "own" as const }),
      () => runAsTenant(id, work),
    );

  let sent = 0;
  /** 有的话，动作做到这里先停住。 */
  const sending: { began?: () => void; held?: Promise<void> } = {};
  const gate = createApprovalService(approvals, undefined, undefined, {
    settlement: "database",
  });
  const mail = (args: unknown, more: { continuation?: unknown } = {}) => ({
    actorId: id,
    botId: bot,
    toolRef: "mcp/mail/send",
    effect: "write" as const,
    scope: "project" as const,
    args: args as never,
    target: {},
    ...(more as object),
  });
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `cut-${id}`,
    approvalService: gate,
    executeApprovedAction: async (action) => {
      await gate.gate({
        ...mail((action as { args: unknown }).args),
        continuation: currentApprovalContext(),
      });
      sent += 1;
      sending.began?.();
      await sending.held;
      return "发出去了";
    },
    database,
    responsibilityStore: goals,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async () => {
      throw new Error("长期目标由它自己的循环接着做");
    },
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    reopen: (request) => reopenStoppedApproval(database, request, board),
    say: async () => true,
  });

  return {
    id,
    bot,
    channel,
    thread,
    own,
    told: tellingOf(id),
    sent: () => sent,
    sending,
    cut: () => bear(true),
    uncut: () => bear(false),
    card: async (runRef: string) => {
      await board.opened({
        tenantId: id,
        title: "发报价",
        source: "chat",
        runRef,
        executorAgentId: bot,
        channelRef: channel,
      });
      return runRef;
    },
    cards: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({ status: tasks.status })
            .from(tasks)
            .where(eq(tasks.tenantId, id))
        ).map(({ status }) => status),
      ),
    /** 一轮长期目标，停在一次发邮件的批准上，看板上有它的卡。 */
    goalAskingToSend: async (signedInWith: "own" | "xiongbao") => {
      const runId = randomUUID();
      await board.opened({
        tenantId: id,
        title: "发报价",
        source: "chat",
        runRef: runId,
        executorAgentId: bot,
        channelRef: channel,
      });
      const { id: approvalId } = await runAsTenant(id, () =>
        approvals.open(
          approvalAction(
            mail(
              { x: 1 },
              {
                continuation: {
                  runId: randomUUID(),
                  threadId: thread,
                  toolCallId: randomUUID(),
                  toolName: "mcp/mail/send",
                  args: { x: 1 },
                  messages: [],
                  state: {},
                  context: [],
                  forwardedProps: {},
                  cardRef: runId,
                  initiator: { kind: "responsibility", id: runId },
                },
              },
            ) as never,
          ),
        ),
      );
      await runAsTenant(id, async () => {
        await database.insert(responsibilities).values({
          id: runId,
          ownerUserId: id,
          agentId: bot,
          channelId: channel,
          threadId: thread,
          title: "报价",
          instruction: "发报价",
          successCriteria: "发了",
          signedInWith,
        });
        await database.insert(responsibilityEvents).values({
          id: runId,
          ownerUserId: id,
          source: "manual",
          externalId: runId,
          type: "manual",
          payload: {},
        });
        await database.insert(responsibilityRuns).values({
          id: runId,
          responsibilityId: runId,
          eventId: runId,
          status: "waiting",
          waiting: { kind: "approval", approvalId } as never,
        });
      });
      return {
        decide: (word: "allow_once" | "deny") =>
          own(() => approvals.decide(id, approvalId, word, "web")),
        /** 审批的巡查轮到一次：批准了的动作在这里执行，再交给长期目标的循环接着做。 */
        settle: async () => {
          await runAsTenant(id, () =>
            database
              .update(workItems)
              .set({ runAt: sql`now() - interval '1 year'` })
              .where(eq(workItems.tenantId, id)),
          );
          await asPlatform(tick);
        },
        run: () =>
          runAsTenant(id, async () => {
            const [row] = await database
              .select({
                status: responsibilityRuns.status,
                why: responsibilityRuns.error,
              })
              .from(responsibilityRuns)
              .where(eq(responsibilityRuns.id, runId));
            return row;
          }),
      };
    },
  };
}
