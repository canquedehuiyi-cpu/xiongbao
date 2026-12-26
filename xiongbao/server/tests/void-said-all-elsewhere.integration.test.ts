import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { reopenStoppedApproval } from "../src/approvals/reopen";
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
  channels,
  groupMessages,
  groupTaskRuns,
  routineRuns,
  wakerGroupMembers,
  wakerGroups,
  workItems,
} from "../src/db/schema";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import {
  VOIDED_IN_GROUP,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  COMPUTER,
  database,
  firing,
  listingFiles,
  SaysAll,
  setUp,
  snapshotOf,
  talks,
  tearDown,
  until,
  type World,
  world,
} from "./support/parked-world";

const rooms: string[] = [];
beforeAll(setUp);
afterAll(async () => {
  await asPlatform(() =>
    database.delete(channels).where(inArray(channels.id, rooms)),
  );
  await tearDown();
});

/** 有电脑的员工说完了、正在列文件。 */
const saysAll = (w: World) => {
  const agent = new SaysAll({ agentId: w.bot });
  return {
    agent,
    turn: createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    }),
  };
};

for (const [what, stops, restored] of [
  ["管理员停用（还停着）", true, false],
  ["管理员停用又恢复", true, true],
  ["没有停用（对照）", false, false],
] as const)
  test(`群里的一位员工已经说完、正在列文件，${what}：他的照实记做完${stops ? "，还没轮到的那位不答" : ""}`, async () => {
    const w = await world("mail");
    const files = listingFiles();
    try {
      const actor = { id: w.id, role: "user" as const };
      const profiles = createAgentProfileStore(
        database,
        new URL("https://managed.example.test/ag-ui"),
      );
      const identity = createThreadIdentity("test-deployment");
      const names = ["Ada", "Grace"];
      const both: string[] = [];
      const channel = await runAsTenant(w.id, async () => {
        for (const name of names) {
          const { id } = await profiles.create(actor, {
            name,
            title: "员工",
            roleDescription: "回答简短。",
            visibility: "private",
          });
          both.push(id);
        }
        return createChannelStore(database, profiles, identity).create(
          actor,
          both,
        );
      });
      rooms.push(channel.id);
      const { agent, turn } = saysAll(w);
      const groups = createGroupConversations({
        store: createGroupStore(database, () => identity.mint()),
        queue: createWorkQueue(database),
        owner: `rv1-${randomUUID()}`,
        roster: async () =>
          both.map((id, at) => ({ id, name: names[at] as string })),
        runTurn: turn,
        caps: { maxDepth: 1, maxPerRun: 1 },
        mayAddress: async () => true,
        auditStore: { insert: async () => {} },
        createChannel: async () => channel,
        progressEveryMs: 0,
        board,
      } as never);
      const key = `rv1-${randomUUID()}`;
      await runAsTenant(w.id, () =>
        groups.send(w.id, channel.id, {
          id: key,
          text: "@Ada @Grace 把订单提交了",
        }),
      );
      const swept = asPlatform(async () => {
        while (await groups.sweep()) {}
      });
      await files.listing;
      if (stops) await w.ban();
      if (restored) await w.back();
      files.release();
      await swept;
      await Bun.sleep(300);
      const lines = await asPlatform(() =>
        database
          .select({
            agentId: groupMessages.agentId,
            status: groupMessages.status,
            text: groupMessages.text,
          })
          .from(groupMessages)
          .where(like(groupMessages.id, `${key}:%`)),
      );
      const done = { status: "completed", text: "订单都提交了" };
      const byAda = lines.find(({ agentId }) => agentId === both[0]);
      const byGrace = lines.find(({ agentId }) => agentId === both[1]);
      expect(byAda).toMatchObject(done);
      expect(byGrace).toMatchObject(
        stops ? { status: "failed", text: VOIDED_IN_GROUP } : done,
      );
      expect(agent.ran).toBe(stops ? 1 : 2);
      expect((await w.cards()).map(({ status }) => status)).toContain(
        "awaiting_review",
      );
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

/** 流程整个作废，那一步也跟着：它自己的收尾已经记不进去，卡不能一直写着进行中。 */
for (const disabled of [true, false])
  test(`小组流程的一步已经说完、正在列文件，${disabled ? "管理员停用又恢复：流程作废，下一步不做，没有一张卡还写着进行中" : "没有停用（对照）：照常做完"}`, async () => {
    const w = await world("mail");
    const files = listingFiles();
    try {
      const groupId = randomUUID();
      await runAsTenant(w.id, async () => {
        await database
          .insert(wakerGroups)
          .values({ id: groupId, tenantId: w.id, name: `组-${groupId}` });
        await database
          .insert(wakerGroupMembers)
          .values({ groupId, agentId: w.bot, position: "0" });
      });
      const { agent, turn } = saysAll(w);
      const pipeline = createPipelineStore({
        database,
        board,
        canUse: async () => true,
        executeStep: createPipelineStepRunner({ runTurn: turn }),
      });
      const templateId = await pipeline.createTemplate({
        tenantId: w.id,
        groupId,
        name: "订单",
        steps: [
          { id: "one", agentId: w.bot, instruction: "提交订单" },
          { id: "two", agentId: w.bot, instruction: "记到表里" },
        ],
      } as never);
      const { runId } = await runAsTenant(w.id, () =>
        pipeline.start({
          tenantId: w.id,
          templateId,
          task: "把订单提交了",
          initiatedBy: w.id,
        }),
      );
      const advanced = runAsTenant(w.id, () =>
        pipeline.advance({ tenantId: w.id, runId }),
      );
      await files.listing;
      if (disabled) {
        await w.ban();
        await w.back();
      }
      files.release();
      await advanced;
      await Bun.sleep(300);
      const [run] = await runAsTenant(w.id, () =>
        database
          .select({ status: groupTaskRuns.status })
          .from(groupTaskRuns)
          .where(eq(groupTaskRuns.id, runId)),
      );
      expect(run?.status).toBe(disabled ? "failed" : "done");
      expect(agent.ran).toBe(disabled ? 1 : 2);
      const cards = await w.cards();
      expect(cards).toHaveLength(disabled ? 2 : 3);
      for (const card of cards)
        expect(card).toEqual(
          disabled
            ? // 小组的卡以后可能归同事看，不提是谁的账号停用过。
              { status: "failed", why: withoutWhoseAccount(VOIDED_REASON) }
            : { status: "awaiting_review", why: null },
        );
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

for (const when of [
  "没有停用（对照）",
  "管理员停用又恢复",
  "管理员停用，等对话存好这句话时恢复",
  "等对话存好这句话时管理员停用又恢复",
] as const)
  test(`批准以后接着做的一轮已经说完、正在列文件，${when}：例行任务照实记做完`, async () => {
    const w = await world("mail");
    const files = listingFiles();
    const reached = Promise.withResolvers<void>();
    const stored = Promise.withResolvers<void>();
    try {
      const store = createApprovalStore(database, board);
      const approvals = createApprovalService(store, undefined, undefined, {
        settlement: "database",
      });
      const own = <T>(work: () => Promise<T>) => runAsTenant(w.id, work);
      const mail = {
        actorId: w.id,
        botId: w.bot,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: {},
        target: {},
      } as const;
      await talks(w);
      const f = await firing(w, null);
      const { id: approvalId } = await own(() =>
        store.open(
          approvalAction({
            ...mail,
            continuation: {
              ...snapshotOf(w, {
                initiator: { kind: "routine", id: f.routineId },
                cardRef: f.runId,
              }),
              toolName: mail.toolRef,
            },
          } as never),
        ),
      );
      await own(() =>
        database
          .update(routineRuns)
          .set({ status: "waiting", waiting: { kind: "approval", approvalId } })
          .where(eq(routineRuns.id, f.runId)),
      );
      await until(f.read, ({ card }) => card === "needs_action");
      const { agent, turn } = saysAll(w);
      let sent = 0;
      const said: string[] = [];
      const tick = createApprovalResumeTick({
        approvalQueue: createWorkQueue(database),
        approvalOwner: `rv1-${w.id}`,
        approvalService: approvals,
        executeApprovedAction: async () => {
          await approvals.gate({
            ...mail,
            continuation: currentApprovalContext(),
          } as never);
          sent += 1;
          return "发出去了";
        },
        database,
        responsibilityStore: createResponsibilityStore(database, {
          resolveTarget: async () => ({ threadId: `thread-${w.id}` }),
        }),
        groupConversations: { continueWaiting: (_id, run) => run() },
        approvalContinuationRunner: turn,
        channelStore: {
          recordActivity: async (
            _actor: unknown,
            _channel: unknown,
            { text }: { text: string },
          ) => void said.push(text),
        } as never,
        actorFor: async () => ({ id: w.id }) as never,
        // 真的接的是 `waitForReplyInTranscript`，最多等十秒。
        transcriptHolds: async () => {
          reached.resolve();
          await stored.promise;
        },
        notify: async () => undefined,
        reopen: (request) => reopenStoppedApproval(database, request, board),
        say: async ({ text }) => {
          said.push(text);
          return true;
        },
      });
      await withSignInFrame(
        async () => ({ userId: w.id, via: "own" as const }),
        () => own(() => store.decide(w.id, approvalId, "allow_once", "web")),
      );
      await own(() =>
        database
          .update(workItems)
          .set({ runAt: new Date(0) })
          .where(eq(workItems.tenantId, w.id)),
      );
      const ticked = asPlatform(tick);
      await files.listing;
      if (when.startsWith("管理员停用")) await w.ban();
      if (when === "管理员停用又恢复") await w.back();
      files.release();
      await reached.promise;
      if (when.startsWith("等对话存好")) await w.ban();
      if (when.includes("等对话存好")) await w.back();
      stored.resolve();
      await ticked;
      const left = await until(f.read, ({ card }) => card !== "running");
      expect({ sent, ran: agent.ran, said }).toEqual({
        sent: 1,
        ran: 1,
        said: ["订单都提交了"],
      });
      expect(left).toEqual({
        status: "succeeded",
        error: null,
        card: "awaiting_review",
        why: null,
      });
    } finally {
      files.release();
      stored.resolve();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);
