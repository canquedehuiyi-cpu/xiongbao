import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { concatMap, defer, type Observable } from "rxjs";
import { blockedRound } from "../../app/src/lib/tasks/delivery-chat";
import { reopenStoppedApproval } from "../src/approvals/reopen";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import { runIdFor } from "../src/channels/group-run-id";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { groupMessages, taskEvents, tasks, workItems } from "../src/db/schema";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { heldSinceCut } from "../src/tasks/account-cut";
import { createDelivery } from "../src/tasks/delivery";
import { roundOnCard } from "../src/tasks/turn-cards";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
} from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { groupWorld } from "./support/group-world";
import {
  board,
  COMPUTER,
  database,
  listingFiles,
  SaysAll,
  setUp,
  snapshotOf,
  talks,
  tearDown,
  until,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

/** 批准的动作已经做了，接着说完了、正在列文件，停用又恢复：作废，但不能叫他「重新说一遍」，说了就又做一遍。 */
for (const shared of [true, false])
  for (const slow of [false, true])
    test(`${shared ? "有同事的群" : "自己的多员工对话"}里，批准的动作做了、接着的一轮说完了正在列文件，停用${slow ? "，收尾以后才" : "又"}恢复`, async () => {
      const w = await world("mail");
      const g = await groupWorld(w, { shared, asksFirst: true });
      if (shared) {
        const colleague = await world("mail");
        await runAsTenant(w.id, () =>
          g.groups.addMember(w.id, g.channel.id, {
            email: `${colleague.id}@example.test`,
          }),
        );
      }
      const key = await g.say("@Ada 把订单提交了");
      await g.drain();
      expect((await g.lines(key))[0]?.status).toBe("waiting");
      await g.allow();
      const files = listingFiles();
      try {
        const ticked = g.tick();
        await files.listing;
        await w.ban();
        if (!slow) await w.back();
        files.release();
        await ticked;
        await Bun.sleep(300);
        if (slow) await w.back();
        expect(g.sent()).toBe(1);
        const [line] = await g.lines(key);
        const [card] = await w.cards();
        if (shared) {
          expect(line).toMatchObject({
            status: "failed",
            text: GROUP_WAITING_ENDED,
          });
          // 收尾以后才恢复的，那时卡已经按说完了的收了。
          if (!slow)
            expect(card).toEqual({
              status: "failed",
              why: VOIDED_ACTION_REASONS.done,
            });
        } else {
          expect(line).toMatchObject({
            status: "completed",
            text: "订单都提交了",
          });
          expect(card).toEqual({ status: "awaiting_review", why: null });
        }
      } finally {
        files.release();
        configureTurnArtifacts(undefined);
      }
    }, 30_000);

/**
 * 在跟的卡，后来的一轮停在批准上；批准了、动作做了，接着做的一轮（真的运行器）说完了、正在列文件，停用又恢复。
 * 卡停在那里等本人，卡上要说那个动作做过了：只写「请重新交代」，他照做就又做一遍。
 */
test("在跟的卡：批准的动作做了，接着的一轮说完了正在列文件，停用又恢复，卡上说动作做过了", async () => {
  const w = await world("mail");
  const { id, bot } = w;
  const threadId = `thread-${id}`;
  const own = <T>(work: () => Promise<T>) => runAsTenant(id, work);
  await talks(w);
  const delivery = createDelivery(database);
  const store = createApprovalStore(database, board);
  const approvals = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  const mail = {
    actorId: id,
    botId: bot,
    toolRef: "mcp/mail/send",
    effect: "write",
    scope: "project",
    args: {},
    target: {},
  } as const;
  const first = randomUUID();
  const card = (await board.opened({
    tenantId: id,
    title: "发报价",
    source: "chat",
    runRef: first,
    executorAgentId: bot,
    channelRef: threadId,
  })) as string;
  await delivery.accept(id, card, {
    runId: first,
    threadRef: threadId,
    dueAt: null,
    actor: `agent:${bot}`,
  } as never);
  await delivery.runEnded(id, card, { runId: first, failed: false });
  // 又一轮，停在批准上。
  const second = randomUUID();
  expect(await delivery.attachRun(id, card, second)).toBe(true);
  const { id: approvalId } = await own(() =>
    store.open(
      approvalAction({
        ...mail,
        continuation: {
          ...snapshotOf(w, { runId: second }),
          toolName: mail.toolRef,
        },
      } as never),
    ),
  );
  const face = () =>
    own(async () => {
      const [row] = await database
        .select({
          status: tasks.status,
          why: tasks.lastError,
          pending: tasks.pendingApprovalId,
        })
        .from(tasks)
        .where(eq(tasks.id, card));
      return row;
    });
  await until(face, (row) => row?.pending === approvalId);
  await delivery.runEnded(id, card, { runId: second, failed: false });
  const agent = new SaysAll({ agentId: bot });
  let sent = 0;
  const tick = createApprovalResumeTick({
    approvalQueue: createWorkQueue(database),
    approvalOwner: `cards-${id}`,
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
      resolveTarget: async () => ({ threadId }),
    }),
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    }),
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    reopen: (request) => reopenStoppedApproval(database, request, board),
    say: async () => true,
  });
  await withSignInFrame(
    async () => ({ userId: id, via: "own" as const }),
    () => own(() => store.decide(id, approvalId, "allow_once", "web")),
  );
  await own(() =>
    database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(eq(workItems.tenantId, id)),
  );
  const files = listingFiles();
  try {
    const ticked = asPlatform(tick);
    await files.listing;
    await w.ban();
    await w.back();
    files.release();
    await ticked;
    await Bun.sleep(300);
    expect({ sent, ran: agent.ran }).toEqual({ sent: 1, ran: 1 });
    expect((await face())?.why).toBe(VOIDED_ACTION_REASONS.done);
  } finally {
    files.release();
    configureTurnArtifacts(undefined);
  }
}, 30_000);

/**
 * 在跟的卡上的一轮，停用以前就说完了、正在列文件：回答记成做完，卡的经过里也该是这一轮说完了，不是「没有做完」，更不该
 * 给下一轮留一份「上一轮没做完就停了，从断点接着做」。
 */
for (const mode of ["quick", "slow"] as const)
  test(`自己的多员工对话里，挂在跟的卡上的一轮说完了、正在列文件，停用恢复（${mode}）`, async () => {
    const w = await world("mail");
    const g = await groupWorld(w, { shared: false });
    const delivery = createDelivery(database);
    // 先答一轮，员工在这一轮里接下了活。
    const first = await g.say("@Ada 帮我盯订单");
    await g.drain();
    const [card] = await runAsTenant(w.id, () =>
      database.select().from(tasks).where(eq(tasks.tenantId, w.id)),
    );
    expect((await g.lines(first))[0]?.status).toBe("completed");
    const threadRef = (
      await asPlatform(() =>
        database
          .select({ threadId: groupMessages.threadId })
          .from(groupMessages)
          .where(eq(groupMessages.id, `${first}:${g.bots[0]}`)),
      )
    )[0]?.threadId as string;
    await delivery.accept(
      w.id,
      card?.id as string,
      {
        runId: randomUUID(),
        threadRef,
        dueAt: null,
        actor: `agent:${g.bots[0]}`,
      } as never,
    );
    const files = listingFiles();
    try {
      const key = await g.say("@Ada 把订单提交了");
      const swept = g.drain();
      await files.listing;
      await w.ban();
      if (mode === "quick") await w.back();
      files.release();
      await swept;
      await Bun.sleep(300);
      if (mode === "slow") await w.back();
      const [line] = await g.lines(key);
      const events = await runAsTenant(w.id, () =>
        database
          .select({ kind: taskEvents.kind, detail: taskEvents.detail })
          .from(taskEvents)
          .where(eq(taskEvents.tenantId, w.id))
          .orderBy(taskEvents.createdAt),
      );
      const round = runIdFor(`${key}:${g.bots[0]}`);
      expect({
        line: line?.status,
        round: events
          .filter(
            ({ detail }) => (detail as { runId?: string }).runId === round,
          )
          .map(({ kind }) => kind),
      }).toEqual({ line: "completed", round: ["progress", "run_ended"] });
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

/** 说完以前先接下另一件活（`accept_task`）：这一轮的编号从原来的卡挪到新开的那一张上。 */
class TakesOnAnother extends SaysAll {
  constructor(
    agentId: string,
    private readonly takeOn: (runId: string) => Promise<unknown>,
  ) {
    super({ agentId });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    return defer(() => this.takeOn(input.runId)).pipe(
      concatMap(() => super.run(input)),
    );
  }
}

for (const another of ["", "接下了", "接下又交付了", "接下又被取消了"])
  test(`普通对话：挂在跟的卡上的一轮${another ? `把另一件活也${another}，` : ""}说完了、正在列文件，停用又恢复：卡停着等本人，对话里也写已停下，不自己催、不叫下一轮从断点接着做`, async () => {
    const w = await world("mail");
    const { id, bot } = w;
    const threadId = `thread-${id}`;
    await talks(w);
    const delivery = createDelivery(database);
    const open = (title: string, runRef?: string) =>
      board.opened({
        tenantId: id,
        title,
        source: "chat",
        ...(runRef ? { runRef } : {}),
        executorAgentId: bot,
        channelRef: threadId,
      } as never) as Promise<string>;
    const accept = (card: string, runId: string) =>
      delivery.accept(id, card, {
        runId,
        threadRef: threadId,
        dueAt: null,
        actor: `agent:${bot}`,
      } as never);
    const first = randomUUID();
    const cards = [await open("发报价", first)];
    await accept(cards[0] as string, first);
    await delivery.runEnded(id, cards[0] as string, {
      runId: first,
      failed: false,
    });
    const agent = another
      ? new TakesOnAnother(bot, async (runId) => {
          const card = await open("记到表里");
          await accept(card, runId);
          roundOnCard(runId, id, card);
          if (another === "接下了") cards.push(card);
          else
            await runAsTenant(id, () =>
              database
                .update(tasks)
                .set(
                  another === "接下又交付了"
                    ? { status: "awaiting_review" }
                    : { status: "cancelled", activeRunRef: null },
                )
                .where(eq(tasks.id, card)),
            );
        })
      : new SaysAll({ agentId: bot });
    const turn = createTurnRunner({
      ...w.ports,
      buildAgentFor: async () => agent,
      toolsForTurn: async () => [COMPUTER],
    });
    const files = listingFiles();
    try {
      const ran = runAsTenant(id, () =>
        turn({
          ownerUserId: id,
          routineId: "follow-up",
          agentId: bot,
          threadId,
          instruction: "把订单提交了",
          initiator: { kind: "person" },
        } as never),
      );
      await files.listing;
      await w.ban();
      await w.back();
      files.release();
      await ran;
      await Bun.sleep(300);
      expect(cards).toHaveLength(another === "接下了" ? 2 : 1);
      for (const card of cards) {
        const history = await runAsTenant(id, () =>
          database
            .select()
            .from(taskEvents)
            .where(eq(taskEvents.taskId, card))
            .orderBy(taskEvents.createdAt),
        );
        expect({
          // 停着的卡，检查交付的不催（`delivery-checker.ts`）。
          held: await runAsTenant(id, () => heldSinceCut(database, id, card)),
          shown: blockedRound(history as never),
          handoff: await asPlatform(() =>
            delivery.peekFailureHandoff(id, card),
          ),
        }).toEqual({
          held: true,
          shown: { lastStep: null, voided: true },
          handoff: null,
        });
      }
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);
