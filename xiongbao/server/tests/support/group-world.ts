/** 一个多员工对话（自己的，或和同事一起的）；员工要本人批准一个动作，批准了、做了，接着往下说。 */
import { randomUUID } from "node:crypto";
import type { AbstractAgent } from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq, like } from "drizzle-orm";
import { createAgentProfileStore } from "../../src/agents/profile-store";
import { reopenStoppedApproval } from "../../src/approvals/reopen";
import { createApprovalResumeTick } from "../../src/approvals/resume-sweep";
import { createApprovalService } from "../../src/approvals/service";
import { createApprovalStore } from "../../src/approvals/store";
import {
  approvalAction,
  currentApprovalContext,
} from "../../src/approvals/types";
import {
  createGroupConversations,
  createGroupStore,
} from "../../src/channels/group";
import { createChannelStore } from "../../src/channels/routes";
import { createThreadIdentity } from "../../src/channels/thread-identity";
import { groupMessages, workItems } from "../../src/db/schema";
import { createResponsibilityStore } from "../../src/responsibilities/store";
import { createGroupTurnRunner } from "../../src/routines/run-turn";
import { createDelivery } from "../../src/tasks/delivery";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { withSignInFrame } from "../../src/tenant/sign-in-frame";
import { createWorkQueue } from "../../src/work/queue";
import {
  board,
  COMPUTER,
  database,
  SaysAll,
  snapshotOf,
  type World,
} from "./parked-world";

export async function groupWorld(
  w: World,
  {
    shared,
    agent = new SaysAll({ agentId: w.bot }),
    asksFirst = false,
    more = {},
    names = ["Ada", "Grace"],
    tools = async () => [COMPUTER],
  }: {
    shared: boolean;
    agent?: AbstractAgent & { ran: number };
    asksFirst?: boolean;
    more?: Record<string, unknown>;
    names?: string[];
    /** 员工手上有哪些工具。 */
    tools?: () => Promise<never[]>;
  },
) {
  const { id } = w;
  const actor = { id, role: "user" as const };
  const own = <T>(work: () => Promise<T>) => runAsTenant(id, work);
  const profiles = createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  );
  const identity = createThreadIdentity("test-deployment");
  const channelStore = createChannelStore(database, profiles, identity);
  const bots: string[] = [];
  await own(async () => {
    for (const name of names)
      bots.push(
        (
          await profiles.create(actor, {
            name,
            title: "员工",
            roleDescription: "回答简短。",
            visibility: "private",
          })
        ).id,
      );
  });
  const queue = createWorkQueue(database);
  const approvals = createApprovalStore(database, board);
  const service = createApprovalService(approvals, undefined, undefined, {
    settlement: "database",
  });
  const turn = createGroupTurnRunner({
    ...w.ports,
    buildAgentFor: async () => agent,
    toolsForTurn: tools,
  });
  const mail = (botId: string) =>
    ({
      actorId: id,
      botId,
      toolRef: "mcp/mail/send",
      effect: "write",
      scope: "project",
      args: {},
      target: {},
    }) as const;
  let asked = "";
  let askedBy = "";
  let sent = 0;
  /** 批准的动作做了以后，员工接着往下做，又停在第二件的批准上，或者请本人到电脑前；不给就照常把话说完。 */
  let asksAgain: "approval" | "computer" | undefined;
  const askAgain = async (turn: {
    onStarted?(): void;
    continuation: {
      snapshot: { runId: string; cardRef?: string; threadId: string };
    };
  }) => {
    turn.onStarted?.();
    const { snapshot } = turn.continuation;
    if (asksAgain === "computer") {
      const wait = await w.store.open({
        ownerUserId: id,
        botId: askedBy,
        kind: "help",
        requestId: w.handoff.id,
        label: "请登录",
        toolCallId: "call-1",
        threadId: snapshot.threadId,
        continuation: {
          ...snapshotOf(w, {
            runId: randomUUID(),
            cardRef: snapshot.cardRef ?? snapshot.runId,
          }),
          threadId: snapshot.threadId,
        },
      } as never);
      throw new HeadlessToolSuspension("等他到电脑前", {
        kind: "computer",
        waitId: wait?.id,
      } as never);
    }
    const { id: approvalId } = await approvals.open(
      approvalAction({
        ...mail(askedBy),
        args: { again: true },
        continuation: {
          ...snapshot,
          runId: `again-${randomUUID()}`,
          cardRef: snapshot.cardRef ?? snapshot.runId,
          toolCallId: "call-2",
        },
      } as never),
    );
    asked = approvalId;
    throw new HeadlessToolSuspension("等批准第二件", {
      kind: "approval",
      approvalId,
    });
  };
  const activity: { text: string; agentId: string | null }[] = [];
  const groups = createGroupConversations({
    store: createGroupStore(database, () => identity.mint()),
    queue,
    owner: `group-${id}`,
    roster: async () =>
      bots.map((bot, at) => ({ id: bot, name: names[at] as string })),
    runTurn: async (input: never) => {
      const { runId, threadId, agentId } = input as {
        runId: string;
        threadId: string;
        agentId: string;
      };
      if (!asksFirst || asked) return turn(input);
      const { id: approvalId } = await approvals.open(
        approvalAction({
          ...mail(agentId),
          continuation: {
            runId,
            threadId,
            toolCallId: "call-1",
            toolName: "mcp/mail/send",
            args: {},
            messages: [
              { id: "u", role: "user", content: "把订单提交了" },
              {
                id: "a",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: { name: "mcp/mail/send", arguments: "{}" },
                  },
                ],
              },
            ],
            state: {},
            context: [],
            forwardedProps: {},
            initiator: { kind: "person" },
          },
        } as never),
      );
      asked = approvalId;
      askedBy = agentId;
      throw new HeadlessToolSuspension("等批准", {
        kind: "approval",
        approvalId,
      });
    },
    caps: { maxDepth: 1, maxPerRun: 1 },
    mayAddress: async () => true,
    auditStore: { insert: async () => {} },
    createChannel: (_o: string, agentIds: string[], options: never) =>
      channelStore.create(actor, agentIds, options),
    progressEveryMs: 0,
    board,
    delivery: createDelivery(database),
    announce: async () => {},
    activity: async (_t: unknown, agentId: string | null, text: string) =>
      void activity.push({ text, agentId }),
    ...more,
  } as never);
  // 本人把电脑交还了：群里那一位接着做。
  w.resumeDeps.continueTurn = ({ waitKey, snapshot, result, messageId }) =>
    groups.continueWaiting(waitKey, (hooks) =>
      turn({
        ...hooks,
        ownerUserId: id,
        routineId: "computer-wait",
        agentId: askedBy,
        threadId: snapshot.threadId,
        instruction: "",
        initiator: { kind: "person" },
        continuation: { snapshot, result, messageId },
      } as never),
    );
  const channel = shared
    ? await own(() => groups.create(id, { agentIds: bots }))
    : await own(() => channelStore.create(actor, bots));
  const say = async (text: string, options?: { taskId?: string }) => {
    const key = `group-${randomUUID()}`;
    await own(() => groups.send(id, channel.id, { id: key, text }, options));
    return key;
  };
  const drain = () =>
    asPlatform(async () => {
      while (await groups.sweep()) {}
    });
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `group-${id}`,
    approvalService: service,
    executeApprovedAction: async () => {
      await service.gate({
        ...mail(askedBy),
        continuation: currentApprovalContext(),
      } as never);
      sent += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId: `thread-${id}` }),
    }),
    groupConversations: groups,
    approvalContinuationRunner: (input) =>
      asksAgain ? askAgain(input as never) : turn(input),
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    reopen: (request) => reopenStoppedApproval(database, request, board),
    say: async () => true,
  });
  const due = () =>
    own(() =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(eq(workItems.tenantId, id)),
    );
  const allow = async () => {
    await withSignInFrame(
      async () => ({ userId: id, via: "own" as const }),
      () => own(() => approvals.decide(id, asked, "allow_once", "web")),
    );
    await due();
  };
  const lines = (key: string, as?: string) =>
    (as ? <T>(work: () => Promise<T>) => runAsTenant(as, work) : asPlatform)(
      () =>
        database
          .select({
            agentId: groupMessages.agentId,
            status: groupMessages.status,
            text: groupMessages.text,
            details: groupMessages.details,
          })
          .from(groupMessages)
          .where(like(groupMessages.id, `${key}:%`)),
    );
  return {
    groups,
    channel,
    bots,
    agent,
    say,
    drain,
    allow,
    tick: () => asPlatform(tick),
    due,
    lines,
    activity,
    asked: () => asked,
    sent: () => sent,
    askAgainNext: (at: "approval" | "computer" = "approval") => {
      asksAgain = at;
    },
  };
}
