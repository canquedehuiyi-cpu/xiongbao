/** 群里的一轮停下来等本人：真的数据库、群存储、审批、看板和审批巡查；模型和要批准的动作由用的人给。 */
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { createAgentProfileStore } from "../../src/agents/profile-store";
import { reopenStoppedApproval } from "../../src/approvals/reopen";
import { createApprovalResumeTick } from "../../src/approvals/resume-sweep";
import { createApprovalService } from "../../src/approvals/service";
import { createApprovalStore } from "../../src/approvals/store";
import type { ApprovalAction } from "../../src/approvals/types";
import {
  createGroupConversations,
  createGroupStore,
} from "../../src/channels/group";
import { createChannelStore } from "../../src/channels/routes";
import { createThreadIdentity } from "../../src/channels/thread-identity";
import {
  approvalRequests,
  groupBotThreads,
  groupMessages,
  tasks,
  workItems,
} from "../../src/db/schema";
import { createResponsibilityStore } from "../../src/responsibilities/store";
import { createDelivery } from "../../src/tasks/delivery";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { withSignInFrame } from "../../src/tenant/sign-in-frame";
import { createWorkQueue } from "../../src/work/queue";
import { board, database, world } from "./parked-world";

type Turn = {
  agentId: string;
  runId: string;
  threadId: string;
  onText?: (text: string) => void;
};
export async function groupParkedWorld(options: {
  turn: (input: Turn) => Promise<{ replyText: string }>;
  resumed: (input: { onStarted?: () => void }) => Promise<unknown>;
}) {
  await asPlatform(() => database.delete(workItems));
  const w = await world();
  const actor = { id: w.id, role: "user" as const };
  const profiles = createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  );
  const identity = createThreadIdentity("test-deployment");
  const channelStore = createChannelStore(database, profiles, identity);
  const names = ["Ada", "Grace", "Hal"];
  const bots: string[] = [];
  await runAsTenant(w.id, async () => {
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
  const seen = { executed: 0, said: [] as unknown[] };
  const groups = createGroupConversations({
    store: createGroupStore(database, () => identity.mint()),
    queue,
    owner: `group-parked-${w.id}`,
    roster: async () =>
      bots.map((id, at) => ({ id, name: names[at] as string })),
    runTurn: options.turn,
    caps: { maxDepth: 1, maxPerRun: 1 },
    mayAddress: async () => true,
    auditStore: { insert: async () => {} },
    createChannel: (_o: string, ids: string[], opts: never) =>
      channelStore.create(actor, ids, opts),
    progressEveryMs: 0,
    board,
    delivery: createDelivery(database),
    announce: async () => {},
    activity: async () => {},
  } as never);
  const channel = await runAsTenant(w.id, () =>
    groups.create(w.id, { agentIds: bots }),
  );
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `group-parked-${w.id}`,
    approvalService: service,
    executeApprovedAction: async (action: ApprovalAction) => {
      // 和真的执行器一样先过闸（approvals/execute.ts）：复核那一次停在这里，批准过的才往下做。
      await service.gate({
        actorId: action.actorId,
        botId: action.botId,
        toolRef: action.toolRef,
        effect: action.effect,
        scope: action.scope,
        args: action.args,
        target: action.target,
        continuation: action.continuation,
      } as never);
      seen.executed += 1;
      return "done";
    },
    database,
    responsibilityStore: createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId: `thread-${w.id}` }),
    }),
    groupConversations: groups,
    approvalContinuationRunner: options.resumed,
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id: w.id }) as never,
    notify: async (_scope: unknown, input: unknown) => {
      seen.said.push(input);
    },
    reopen: (req: never) => reopenStoppedApproval(database, req, board),
    say: async (line: unknown) => {
      seen.said.push(line);
      return true;
    },
    board,
  } as never);
  const decide = async (approvalId: string) => {
    await withSignInFrame(
      async () => ({ userId: w.id, via: "own" as const }),
      () =>
        runAsTenant(w.id, () =>
          approvals.decide(w.id, approvalId, "allow_once", "web"),
        ),
    );
    await due(approvalId);
  };
  const due = (approvalId: string) =>
    asPlatform(() =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(eq(workItems.key, approvalId)),
    );
  return {
    w,
    bots,
    groups,
    channel,
    approvals,
    seen,
    decide,
    due,
    tick: () => asPlatform(tick),
    sweep: () =>
      asPlatform(async () => {
        while (await groups.sweep()) {}
      }),
    send: (text: string) => {
      const id = `group-${randomUUID()}`;
      return runAsTenant(w.id, () =>
        groups.send(w.id, channel.id, { id, text }),
      ).then(() => id);
    },
    lines: (key: string) =>
      asPlatform(() =>
        database
          .select({
            id: groupMessages.id,
            status: groupMessages.status,
            text: groupMessages.text,
          })
          .from(groupMessages)
          .where(like(groupMessages.id, `${key}:%`)),
      ),
    cards: () =>
      asPlatform(() =>
        database.select().from(tasks).where(eq(tasks.tenantId, w.id)),
      ),
    requests: () =>
      asPlatform(() =>
        database
          .select({
            id: approvalRequests.id,
            status: approvalRequests.status,
          })
          .from(approvalRequests)
          .where(eq(approvalRequests.ownerUserId, w.id)),
      ),
    thread: async (agentId: string) =>
      (
        await asPlatform(() =>
          database
            .select({ threadId: groupBotThreads.threadId })
            .from(groupBotThreads)
            .where(
              and(
                eq(groupBotThreads.channelId, channel.id),
                eq(groupBotThreads.agentId, agentId),
                eq(groupBotThreads.ownerUserId, w.id),
              ),
            ),
        )
      )[0]?.threadId ?? "",
  };
}
