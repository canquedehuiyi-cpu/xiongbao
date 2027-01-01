import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import {
  HEADLESS_WAITING_EVENT,
  SEGMENT_LIMIT_MESSAGE,
} from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { EMPTY } from "rxjs";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import {
  createApprovalQuestions,
  withQuestionParking,
} from "../src/approvals/questions";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  approvalAction,
} from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  channels,
  groupTaskRuns,
  intelligenceChannelMappings,
  tasks,
  threadRunEvents,
  threadRuns,
  threads,
  users,
  wakerGroups,
  workItems,
} from "../src/db/schema";
import type { PipelineStepStateRow } from "../src/db/schema/pipeline";
import { reapAbandonedPipelineRuns } from "../src/pipeline/reap";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createTurnRunner } from "../src/routines/run-turn";
import { createDelivery, firstSentenceOf } from "../src/tasks/delivery";
import { listTaskEvents } from "../src/tasks/events";
import {
  createTaskProjector,
  type TaskProjector,
} from "../src/tasks/projector";
import { createTaskRoutes } from "../src/tasks/routes";
import { roundOnCard } from "../src/tasks/turn-cards";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { carryOnRunnerCard } from "../src/threads/unattended-card";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 一件活一张卡 (spec 2026-11-15-delivery-loop §2, §3): a followed card spans turns.
 *
 * Every turn of a thread whose coworker holds an open tracked card -- a follow-up, a nudge, a return,
 * an unrelated question -- hangs on that card: no second card, no second charge against the month,
 * one progress line, and the card's lane is not moved by the turn ending. A card nobody tracks keeps
 * the old shape, one per turn. The turns are real turns through the real runner and projector; only
 * the coworker is a stub, because what is under test is the board, not what a model said.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const quota = createQuotaService(database);
const projector = createTaskProjector(database, undefined, quota);
const delivery = createDelivery(database);
/** The board as the deployment wires it: a question a run left open parks its card after the close. */
const questions = createApprovalQuestions(database, async () => {}, projector);
const parkingBoard = withQuestionParking(projector, questions);
const approvals = createApprovalStore(database, projector);
const suite = randomUUID().slice(0, 8);
const tenants: string[] = [];

async function tenant(label: string): Promise<string> {
  const id = `dl-${label}-${suite}`;
  await runAsTenant(id, () =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  tenants.push(id);
  return id;
}

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 80 && !done(value); attempt++) {
    await settle(25);
    value = await read();
  }
  return value;
}

const reply = (text: string): BaseEvent[] =>
  [
    { type: EventType.RUN_STARTED, threadId: "t", runId: "r" },
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: text },
    { type: EventType.TEXT_MESSAGE_END, messageId: "m" },
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" },
  ] as unknown as BaseEvent[];

const failure = (message: string): BaseEvent[] =>
  [
    { type: EventType.RUN_STARTED, threadId: "t", runId: "r" },
    { type: EventType.RUN_ERROR, message },
  ] as unknown as BaseEvent[];

/** A display component drawn in the turn: on an untracked card it would be the deliverable. */
const chart = (): BaseEvent[] =>
  [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: `call-${randomUUID()}`,
      toolCallName: "showBarChart",
    },
  ] as unknown as BaseEvent[];

/**
 * One real turn through the real runner. `during` runs while the coworker is "thinking", which is
 * where a tool such as `accept_task` (Task 3) would mark the card.
 */
async function turn(input: {
  tenantId: string;
  agentId: string;
  threadId: string;
  ask: string;
  events: BaseEvent[];
  during?: (runId: string) => Promise<void>;
  board?: TaskProjector;
}): Promise<string> {
  const runId = `run-${suite}-${randomUUID().slice(0, 8)}`;
  const runner = new PostgresAgentRunner(
    database,
    input.board ?? projector,
    quota,
  );
  const agent = {
    agentId: input.agentId,
    messages: [],
    abortRun: () => undefined,
    runAgent: async (
      _input: RunAgentInput,
      handlers: { onEvent: (arg: { event: BaseEvent }) => void },
    ) => {
      await settle(20);
      await input.during?.(runId);
      for (const event of input.events) handlers.onEvent({ event });
    },
  } as unknown as AbstractAgent;
  await runAsTenant(input.tenantId, async () => {
    await new Promise<void>((resolve) => {
      runner
        .run({
          threadId: input.threadId,
          agent,
          input: {
            runId,
            threadId: input.threadId,
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
            messages: [
              { id: `msg-${randomUUID()}`, role: "user", content: input.ask },
            ],
          } as unknown as RunAgentInput,
        })
        .subscribe({
          complete: () => void resolve(),
          error: () => void resolve(),
        });
    });
  });
  return runId;
}

const cardsOf = (tenantId: string, where = eq(tasks.tenantId, tenantId)) =>
  runAsTenant(tenantId, () =>
    database
      .select()
      .from(tasks)
      .where(and(eq(tasks.tenantId, tenantId), where))
      .orderBy(asc(tasks.createdAt)),
  );

const cardOfRun = async (tenantId: string, runId: string) =>
  (await cardsOf(tenantId, eq(tasks.runRef, runId)))[0];

const eventsOf = (tenantId: string, taskId: string) =>
  runAsTenant(tenantId, () => listTaskEvents(database, { tenantId, taskId }));

/** Wait until the turn named by `runId` has written its end line on the card. */
const roundLogged = (tenantId: string, taskId: string, runId: string) =>
  until(
    () => eventsOf(tenantId, taskId),
    (rows) =>
      rows.some(
        (row) =>
          (row.kind === "run_ended" || row.kind === "run_failed") &&
          row.detail.runId === runId,
      ),
  );

const tasksUsed = async (tenantId: string) =>
  (await quota.usageFor(tenantId)).tasks;

/** A card opened by the turn, then followed the way `accept_task` (Task 3) follows it. */
const acceptInTurn =
  (tenantId: string, agentId: string, threadId: string) =>
  async (runId: string) => {
    const card = await until(
      () => cardOfRun(tenantId, runId),
      (row) => row !== undefined,
    );
    if (!card) throw new Error("the turn opened no card");
    await delivery.markTracked(tenantId, card.id, `agent:${agentId}`, {
      threadRef: threadId,
    });
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ acceptedAt: new Date() })
        .where(eq(tasks.id, card.id)),
    );
    // As `accept_task` does: this round is the card's now, and its end is written there.
    roundOnCard(runId, tenantId, card.id);
  };

/** An approval the gate would open inside the round named by `runId`, on `threadId`. */
const openApproval = (
  tenantId: string,
  agentId: string,
  threadId: string,
  runId: string,
  label: string,
) =>
  runAsTenant(tenantId, () =>
    approvals.open(
      approvalAction({
        actorId: tenantId,
        botId: agentId,
        toolRef: "computer_write_file",
        effect: "write",
        scope: "project",
        args: { path: `${label}.txt`, contents: "saved" },
        target: { filePath: `project/${label}.txt` },
        continuation: {
          runId,
          threadId,
          toolCallId: `call-${label}-${suite}`,
          toolName: "computer_write_file",
          args: { path: `${label}.txt`, contents: "saved" },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      }),
    ),
  );

/** The question `ask_person` saves when the round named by `runId` stops to ask the person. */
const askPerson = async (
  tenantId: string,
  agentId: string,
  threadId: string,
  runId: string,
  label: string,
) => {
  const key = `question-${label}-${suite}-${randomUUID().slice(0, 6)}`;
  await runAsTenant(tenantId, () =>
    database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: {
        actorId: tenantId,
        botId: agentId,
        threadId,
        runId,
        question: `${label}：发给哪位联系人？`,
        mode: "completed_question",
      },
    }),
  );
  return key;
};

const cardRow = async (tenantId: string, taskId: string) =>
  (await cardsOf(tenantId, eq(tasks.id, taskId)))[0];

/** A thread whose coworker has taken on one piece of work, as the first test sets it up. */
async function trackedThread(label: string) {
  const tenantId = await tenant(label);
  const agentId = `agent-${suite}-${label}`;
  const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
  const first = await turn({
    tenantId,
    agentId,
    threadId,
    ask: "整理并发出周报",
    events: reply("已接下。"),
    during: acceptInTurn(tenantId, agentId, threadId),
  });
  const card = await cardOfRun(tenantId, first);
  if (!card) throw new Error("no card");
  await roundLogged(tenantId, card.id, first);
  return { tenantId, agentId, threadId, cardId: card.id };
}

describe("one tracked piece of work, one card", () => {
  test("follow-up, nudge-like and return-like turns on a tracked card's thread add no new card and charge quota once", async () => {
    const tenantId = await tenant("three");
    const agentId = `agent-${suite}-a`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const before = await tasksUsed(tenantId);

    const first = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "核对三家供应商的发票",
      events: reply("好的，已接下。预计四十分钟交。"),
      during: acceptInTurn(tenantId, agentId, threadId),
    });
    const card = await cardOfRun(tenantId, first);
    if (!card) throw new Error("no card");
    await roundLogged(tenantId, card.id, first);
    expect(await tasksUsed(tenantId)).toBe(before + 1);

    const later: string[] = [];
    for (const ask of [
      "进度怎么样了？",
      "【催办】「核对发票」已到预计时间，请交已做完的部分或申请延期。",
      "退回：缺 C 家的发票，请补上。",
    ]) {
      const runId = await turn({
        tenantId,
        agentId,
        threadId,
        ask,
        events: reply("收到，正在处理 C 家。稍后交。"),
      });
      later.push(runId);
      await roundLogged(tenantId, card.id, runId);
    }

    const rows = await cardsOf(tenantId, eq(tasks.executorAgentId, agentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(card.id);
    expect(rows[0]?.status).toBe("running");
    expect(rows[0]?.tracked).toBe(true);
    expect(rows[0]?.threadRef).toBe(threadId);
    // The card charged once, when it was opened; the three turns that hung on it charged nothing.
    expect(await tasksUsed(tenantId)).toBe(before + 1);

    const events = await eventsOf(tenantId, card.id);
    expect(events.filter((row) => row.kind === "dispatched")).toHaveLength(1);
    // One end line and one progress line per turn, the first turn included.
    expect(events.filter((row) => row.kind === "run_ended")).toHaveLength(4);
    const progress = events.filter((row) => row.kind === "progress");
    expect(progress).toHaveLength(4);
    expect(progress[0]?.detail.text).toBe("好的，已接下。");
    expect(progress.slice(1).map((row) => row.detail.runId)).toEqual(later);
    expect(progress[1]?.detail.text).toBe("收到，正在处理 C 家。");
    expect(progress[1]?.actor).toBe(`agent:${agentId}`);
  });

  test("an unrelated turn on a tracked thread logs one progress line and does not advance the card", async () => {
    const tenantId = await tenant("unrelated");
    const agentId = `agent-${suite}-b`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const first = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "做一份竞品对比",
      events: reply("已接下，预计下午三点交。"),
      during: acceptInTurn(tenantId, agentId, threadId),
    });
    const card = await cardOfRun(tenantId, first);
    if (!card) throw new Error("no card");
    await roundLogged(tenantId, card.id, first);
    const linesBefore = (await eventsOf(tenantId, card.id)).length;

    // Nothing to do with the work, and it even draws a chart: on an untracked card that is a
    // deliverable and a move to 查收结果. Here it must be neither.
    const runId = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "顺便问一下，今天上海天气怎么样？",
      events: [
        ...chart(),
        ...reply("今天上海多云，最高二十度！要不要我再查一下明天的？"),
      ],
    });
    await roundLogged(tenantId, card.id, runId);

    const rows = await cardsOf(tenantId, eq(tasks.executorAgentId, agentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("running");
    expect(rows[0]?.deliverableRef).toBeNull();
    const added = (await eventsOf(tenantId, card.id)).slice(linesBefore);
    expect(added.map((row) => row.kind)).toEqual(["progress", "run_ended"]);
    expect(added[0]?.detail).toEqual({
      runId,
      text: "今天上海多云，最高二十度！",
    });
  });

  test("a second accept on the same thread opens a new tracked card and later turns attach to it", async () => {
    const tenantId = await tenant("second");
    const agentId = `agent-${suite}-c`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const first = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "整理三月报表",
      events: reply("已接下。"),
      during: acceptInTurn(tenantId, agentId, threadId),
    });
    const cardA = await cardOfRun(tenantId, first);
    if (!cardA) throw new Error("no card");
    await roundLogged(tenantId, cardA.id, first);

    // A turn on card A in which the coworker takes on a SECOND piece of work: Task 3's `accept_task`
    // opens a new card for it; simulated here with the projector, `markTracked` and `accepted_at`.
    let cardB = "";
    const second = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "另外再帮我订下周的会议室",
      events: reply("好的，会议室这件也接下了。"),
      during: async (runId) => {
        cardB = await projector.opened({
          tenantId,
          title: "订下周的会议室",
          executorAgentId: agentId,
          source: "chat",
          channelRef: threadId,
          runRef: `${runId}:accept`,
        });
        await delivery.markTracked(tenantId, cardB, `agent:${agentId}`, {
          threadRef: threadId,
        });
        await runAsTenant(tenantId, () =>
          database
            .update(tasks)
            .set({ acceptedAt: new Date(Date.now() + 1000) })
            .where(eq(tasks.id, cardB)),
        );
      },
    });
    await roundLogged(tenantId, cardA.id, second);
    expect(
      (await delivery.openTrackedCard(tenantId, threadId, agentId))?.id,
    ).toBe(cardB);

    const third = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "会议室订好了吗？",
      events: reply("正在查空闲的会议室。"),
    });
    await roundLogged(tenantId, cardB, third);
    const onA = await eventsOf(tenantId, cardA.id);
    expect(onA.some((row) => row.detail.runId === third)).toBe(false);
    const rows = await cardsOf(tenantId, eq(tasks.executorAgentId, agentId));
    expect(rows.map((row) => row.id).sort()).toEqual([cardA.id, cardB].sort());
    expect(rows.every((row) => row.status === "running")).toBe(true);
  });

  test("a failed run keeps the tracked card running with last_error and a run_failed event", async () => {
    const tenantId = await tenant("failed");
    const agentId = `agent-${suite}-d`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const first = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "汇总上周的工单",
      events: reply("已接下。"),
      during: acceptInTurn(tenantId, agentId, threadId),
    });
    const card = await cardOfRun(tenantId, first);
    if (!card) throw new Error("no card");
    await roundLogged(tenantId, card.id, first);

    const broken = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "继续",
      events: failure("模型连接中断"),
    });
    await roundLogged(tenantId, card.id, broken);
    let [row] = await cardsOf(tenantId, eq(tasks.id, card.id));
    expect(row?.status).toBe("running");
    expect(row?.lastError).toBe("模型连接中断");
    const failed = (await eventsOf(tenantId, card.id)).filter(
      (line) => line.kind === "run_failed",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail).toEqual({
      runId: broken,
      error: "模型连接中断",
    });
    // A round is recorded once: a second report of the same run writes nothing.
    await delivery.runEnded(tenantId, card.id, {
      runId: broken,
      failed: true,
      error: "again",
    });
    // Its end, and the hand-over to the next round written with it (spec 2026-11-25 5.4).
    expect(
      (await eventsOf(tenantId, card.id))
        .filter((line) => line.detail.runId === broken)
        .map((line) => line.kind),
    ).toEqual(["run_failed", "failure_handoff"]);

    // The next round that works clears it.
    const mended = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "再试一次",
      events: reply("这次好了。"),
    });
    await roundLogged(tenantId, card.id, mended);
    [row] = await cardsOf(tenantId, eq(tasks.id, card.id));
    expect(row?.status).toBe("running");
    expect(row?.lastError).toBeNull();
    expect(
      (await cardsOf(tenantId, eq(tasks.executorAgentId, agentId))).length,
    ).toBe(1);
  });

  test("an approval raised in a round hung on a tracked card parks the card, and the decision brings it back", async () => {
    const tenantId = await tenant("approval");
    const agentId = `agent-${suite}-i`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const approvals = createApprovalStore(database, projector);
    const first = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "把报表写进项目目录",
      events: reply("已接下。"),
      during: acceptInTurn(tenantId, agentId, threadId),
    });
    const card = await cardOfRun(tenantId, first);
    if (!card) throw new Error("no card");
    await roundLogged(tenantId, card.id, first);

    /** A later round that stops to ask, the way the approval gate files it: under the round's run id. */
    const askingRound = async (label: string) => {
      let approvalId = "";
      const runId = await turn({
        tenantId,
        agentId,
        threadId,
        ask: `写入 ${label}`,
        events: reply("需要你批准写文件。"),
        during: async (round) => {
          const opened = await runAsTenant(tenantId, () =>
            approvals.open(
              approvalAction({
                actorId: tenantId,
                botId: agentId,
                toolRef: "computer_write_file",
                effect: "write",
                scope: "project",
                args: { path: `${label}.txt`, contents: "saved" },
                target: { filePath: `project/${label}.txt` },
                continuation: {
                  runId: round,
                  threadId,
                  toolCallId: `call-${label}-${suite}`,
                  toolName: "computer_write_file",
                  args: { path: `${label}.txt`, contents: "saved" },
                  messages: [],
                  state: {},
                  context: [],
                  forwardedProps: {},
                },
              }),
            ),
          );
          approvalId = opened.id;
          await until(
            async () => (await cardsOf(tenantId, eq(tasks.id, card.id)))[0],
            (row) => row?.pendingApprovalId === approvalId,
          );
        },
      });
      await roundLogged(tenantId, card.id, runId);
      return { runId, approvalId };
    };

    const allowed = await askingRound("allow");
    let [row] = await cardsOf(tenantId, eq(tasks.id, card.id));
    // The round is over, and the card still waits on the person: the round ending does not move it.
    expect(row?.status).toBe("needs_action");
    expect(row?.pendingApprovalId).toBe(allowed.approvalId);
    expect(row?.activeRunRef).toBeNull();
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, allowed.approvalId, "allow_once", "web"),
    );
    row = (
      await until(
        () => cardsOf(tenantId, eq(tasks.id, card.id)),
        (rows) => rows[0]?.status === "running",
      )
    )[0];
    expect(row?.status).toBe("running");
    expect(row?.pendingApprovalId).toBeNull();

    // A denial ends that round's action, not the work: a followed card never becomes `failed`.
    const denied = await askingRound("deny");
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, denied.approvalId, "deny", "web"),
    );
    row = (
      await until(
        () => cardsOf(tenantId, eq(tasks.id, card.id)),
        (rows) => rows[0]?.pendingApprovalId === null,
      )
    )[0];
    expect(row?.status).toBe("running");
    expect(
      (await cardsOf(tenantId, eq(tasks.executorAgentId, agentId))).length,
    ).toBe(1);

    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(
          inArray(approvalRequests.id, [allowed.approvalId, denied.approvalId]),
        ),
    );
  });

  test("a round that outlives the person's 验收 cannot pull the card back", async () => {
    const { tenantId, agentId, threadId, cardId } = await trackedThread("late");
    // Delivered: the card waits on the person (Task 3's `deliver_task` puts it here).
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ status: "awaiting_review" })
        .where(eq(tasks.id, cardId)),
    );
    let approvalId = "";
    const round = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "再把附件也发我一份",
      events: reply("好的，我需要先写一个文件。"),
      during: async (runId) => {
        expect((await cardRow(tenantId, cardId))?.activeRunRef).toBe(runId);
        // While the round runs, the person reviews the delivery…
        expect(
          await delivery.review(tenantId, cardId, `user:${tenantId}`, "review"),
        ).toBe(true);
        // …and then the round stops to ask for an approval.
        approvalId = (
          await openApproval(tenantId, agentId, threadId, runId, "late")
        ).id;
        await settle(50);
      },
    });
    await settle(100);
    let row = await cardRow(tenantId, cardId);
    expect(row?.status).toBe("done");
    expect(row?.pendingApprovalId).toBeNull();
    expect(row?.activeRunRef).toBeNull();
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, approvalId, "allow_once", "web"),
    );
    await settle(100);
    row = await cardRow(tenantId, cardId);
    expect(row?.status).toBe("done");
    // The round's end is not written on a card that is over.
    const lines = await eventsOf(tenantId, cardId);
    expect(lines.some((line) => line.detail.runId === round)).toBe(false);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, approvalId)),
    );
  });

  test("a round left named on the card by a crash is closed as superseded when the next round hangs on it", async () => {
    const { tenantId, agentId, threadId, cardId } =
      await trackedThread("crash");
    const crashed = `run-${suite}-crashed`;
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ activeRunRef: crashed })
        .where(eq(tasks.id, cardId)),
    );
    const next = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "继续",
      events: reply("继续做。"),
    });
    await roundLogged(tenantId, cardId, next);
    const superseded = (await eventsOf(tenantId, cardId)).filter(
      (line) => line.detail.runId === crashed,
    );
    expect(superseded.map((line) => [line.kind, line.detail])).toEqual([
      ["run_failed", { runId: crashed, reason: "superseded" }],
    ]);
    // Its end, should it ever arrive, writes nothing more.
    await delivery.runEnded(tenantId, cardId, {
      runId: crashed,
      failed: false,
      firstSentence: "晚到的一句。",
    });
    expect(
      (await eventsOf(tenantId, cardId)).filter(
        (line) => line.detail.runId === crashed,
      ),
    ).toHaveLength(1);
    expect((await cardRow(tenantId, cardId))?.activeRunRef).toBeNull();
  });

  test("a card held since its person's account was disabled stops saying so while a new round runs, and says it again if that round did not start", async () => {
    const { tenantId, cardId } = await trackedThread("held");
    const said = async () => (await cardRow(tenantId, cardId))?.lastError;
    await suspendTenant(database, tenantId, { id: "admin" });
    await restoreTenant(database, tenantId);
    expect(await said()).toBe(VOIDED_REASON);

    // Taken back before it started: nobody is working on it, and nothing will start by itself.
    const refused = `run-${suite}-held-refused`;
    expect(await delivery.attachRun(tenantId, cardId, refused)).toBe(true);
    expect(await said()).toBeNull();
    await delivery.detachRun(tenantId, cardId, refused);
    expect(await cardRow(tenantId, cardId)).toMatchObject({
      status: "running",
      activeRunRef: null,
      lastError: VOIDED_REASON,
    });

    const failed = `run-${suite}-held-failed`;
    expect(await delivery.attachRun(tenantId, cardId, failed)).toBe(true);
    expect(await said()).toBeNull();
    await delivery.runEnded(tenantId, cardId, {
      runId: failed,
      failed: true,
      error: "这一轮没做成。",
    });
    // An error of a round stands until a later one ends, and taking that one back changes nothing.
    const later = `run-${suite}-held-later`;
    expect(await delivery.attachRun(tenantId, cardId, later)).toBe(true);
    expect(await said()).toBe("这一轮没做成。");
    await delivery.detachRun(tenantId, cardId, later);
    expect(await said()).toBe("这一轮没做成。");
  });

  test("a card held before anybody took it on stops saying so once somebody does", async () => {
    // An external employee's round is hung on its card by taking it on, never by `attachRun`.
    const { tenantId, agentId, threadId, cardId } =
      await trackedThread("held-new");
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ acceptedAt: null })
        .where(eq(tasks.id, cardId)),
    );
    await suspendTenant(database, tenantId, { id: "admin" });
    await restoreTenant(database, tenantId);
    expect((await cardRow(tenantId, cardId))?.lastError).toBe(VOIDED_REASON);
    const runId = `run-${suite}-held-new`;
    await delivery.accept(tenantId, cardId, {
      runId,
      threadRef: threadId,
      dueAt: null,
      actor: `agent:${agentId}`,
    });
    expect(await cardRow(tenantId, cardId)).toMatchObject({
      status: "running",
      activeRunRef: runId,
      lastError: null,
    });
  });

  test("ask_person in a round hung on a tracked card parks the card, and the answer brings it back", async () => {
    const { tenantId, agentId, threadId, cardId } = await trackedThread("ask");
    let key = "";
    const round = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "把周报发出去",
      events: reply("发给谁？我先问一下你。"),
      board: parkingBoard,
      during: async (runId) => {
        key = await askPerson(tenantId, agentId, threadId, runId, "ask");
      },
    });
    await roundLogged(tenantId, cardId, round);
    const parked = await until(
      () => cardRow(tenantId, cardId),
      (row) => row?.status === "needs_action",
    );
    expect(parked?.status).toBe("needs_action");
    expect(parked?.pendingApprovalId).toBe(key);
    expect(parked?.activeRunRef).toBeNull();

    await runAsTenant(tenantId, () =>
      questions.respond(tenantId, key, "发给王经理"),
    );
    const back = await cardRow(tenantId, cardId);
    expect(back?.status).toBe("running");
    expect(back?.pendingApprovalId).toBeNull();
    expect(
      (await cardsOf(tenantId, eq(tasks.executorAgentId, agentId))).length,
    ).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(workItems)
        .where(
          and(
            inArray(workItems.kind, ["person.question", "person.response"]),
            eq(workItems.key, key),
          ),
        ),
    );
  });

  /**
   * The approval resume loop carries a parked round on through the server's headless turn runner
   * (`approvals/resume-sweep.ts`): a new turn on the same thread, with a run id of its own and no
   * card of its own (`cardOwnedByCaller` unset). It reaches the thread runner like any turn, so it
   * hangs on the followed card under ITS run id -- the id the gate files the next approval under --
   * and reports its end there.
   */
  test("the approval continuation of a hung round hangs on the card, parks it on a new approval and logs its end", async () => {
    const { tenantId, agentId, threadId, cardId } =
      await trackedThread("resume");
    let firstApproval = "";
    const parkedRound = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "把文件写进项目目录",
      events: reply("需要你批准写文件。"),
      during: async (runId) => {
        firstApproval = (
          await openApproval(tenantId, agentId, threadId, runId, "resume-1")
        ).id;
      },
    });
    await roundLogged(tenantId, cardId, parkedRound);
    expect((await cardRow(tenantId, cardId))?.status).toBe("needs_action");
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, firstApproval, "allow_once", "web"),
    );
    await until(
      () => cardRow(tenantId, cardId),
      (row) => row?.status === "running",
    );

    let continuationRun = "";
    let secondApproval = "";
    class ContinuingAgent extends AbstractAgent {
      override async runAgent(
        parameters?: RunAgentParameters,
        subscriber?: AgentSubscriber,
      ): Promise<RunAgentResult> {
        const input = parameters as RunAgentInput;
        continuationRun = input.runId;
        secondApproval = (
          await openApproval(
            tenantId,
            agentId,
            threadId,
            input.runId,
            "resume-2",
          )
        ).id;
        await until(
          () => cardRow(tenantId, cardId),
          (row) => row?.pendingApprovalId === secondApproval,
        );
        const messageId = `reply-${input.runId}`;
        const emit = (event: BaseEvent) =>
          subscriber?.onEvent?.({ event } as Parameters<
            NonNullable<AgentSubscriber["onEvent"]>
          >[0]);
        emit({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        });
        emit({
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        });
        emit({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: "第一个文件写好了。还要再写一个。",
        });
        emit({ type: EventType.TEXT_MESSAGE_END, messageId });
        emit({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        });
        this.messages = [
          ...this.messages,
          {
            id: messageId,
            role: "assistant",
            content: "第一个文件写好了。还要再写一个。",
          },
        ] as typeof this.messages;
        return { result: undefined, newMessages: [] };
      }
      run() {
        return EMPTY;
      }
    }
    const continuationRunner = createTurnRunner({
      admission: async ({ signal }) => signal ?? new AbortController().signal,
      // The platform client, inert: a headless turn needs a thread and a lock, neither under test here.
      intelligence: {
        getOrCreateThread: async (params: { threadId: string }) => ({
          thread: { id: params.threadId },
          created: false,
        }),
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async (params: {
          threadId: string;
          runId: string;
        }) => ({
          threadId: params.threadId,
          runId: params.runId,
          joinToken: "test",
        }),
        ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
        ɵcleanupThreadLock: async () => undefined,
      } as never,
      runner: new PostgresAgentRunner(database, projector, quota) as never,
      buildAgentFor: async () => new ContinuingAgent({ agentId }),
    });
    const usedBefore = await tasksUsed(tenantId);
    // The resume loop's own call (`approvals/resume-sweep.ts`), with the parked round's snapshot.
    await runAsTenant(tenantId, () =>
      continuationRunner({
        ownerUserId: tenantId,
        routineId: "approval",
        agentId,
        threadId,
        instruction: "",
        continuation: {
          snapshot: {
            runId: parkedRound,
            threadId,
            toolCallId: `call-resume-1-${suite}`,
            toolName: "computer_write_file",
            args: { path: "resume-1.txt", contents: "saved" },
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
          result: { content: "saved" },
          messageId: `resume-${randomUUID()}`,
        },
      }),
    );
    await roundLogged(tenantId, cardId, continuationRun);
    expect(continuationRun).not.toBe(parkedRound);
    const row = await cardRow(tenantId, cardId);
    // The approval the continuation raised holds the card; the round's end did not release it.
    expect(row?.status).toBe("needs_action");
    expect(row?.pendingApprovalId).toBe(secondApproval);
    expect(row?.activeRunRef).toBeNull();
    const ended = (await eventsOf(tenantId, cardId)).filter(
      (line) => line.detail.runId === continuationRun,
    );
    expect(ended.map((line) => line.kind)).toEqual(["progress", "run_ended"]);
    expect(ended[0]?.detail.text).toBe("第一个文件写好了。");
    // No second card, no second charge.
    expect(
      (await cardsOf(tenantId, eq(tasks.executorAgentId, agentId))).length,
    ).toBe(1);
    expect(await tasksUsed(tenantId)).toBe(usedBefore);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(inArray(approvalRequests.id, [firstApproval, secondApproval])),
    );
  });

  test("a board close that throws does not stop a hung round from ending on its card", async () => {
    const { tenantId, agentId, threadId, cardId } =
      await trackedThread("broken-close");
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    let closes = 0;
    try {
      const round = await turn({
        tenantId,
        agentId,
        threadId,
        ask: "继续核对",
        events: reply("核对到第二家了。"),
        board: {
          ...projector,
          finished: async () => {
            closes++;
            throw new Error("看板写不进去");
          },
        },
      });
      const lines = await roundLogged(tenantId, cardId, round);
      expect(closes).toBe(1);
      expect(
        lines
          .filter((line) => line.detail.runId === round)
          .map((line) => line.kind),
      ).toEqual(["progress", "run_ended"]);
      expect((await cardRow(tenantId, cardId))?.activeRunRef).toBeNull();
    } finally {
      quiet.mockRestore();
    }
  });

  /*
   * 「当作一件活来跟」 pressed while the turn that opened the card is still answering. The round is the
   * card's from then on, as it is when the coworker calls `accept_task` mid-turn: the card names it
   * (so the coworker reads busy, not resting, until it ends) and its end is written there.
   */
  test("a card followed by the person mid-turn names that round until it ends, and logs its end", async () => {
    const tenantId = await tenant("track-mid");
    const agentId = `agent-${suite}-track-mid`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    let during: { cardId: string; activeRunRef: string | null } | undefined;
    const runId = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "帮我核对这份报价",
      events: reply("核对好了。"),
      during: async (run) => {
        const card = await until(
          () => cardOfRun(tenantId, run),
          (row) => row !== undefined,
        );
        if (!card) throw new Error("the turn opened no card");
        const followed = await delivery.track(
          tenantId,
          card.id,
          `user:${tenantId}`,
        );
        expect(followed.ok).toBe(true);
        during = {
          cardId: card.id,
          activeRunRef:
            (await cardRow(tenantId, card.id))?.activeRunRef ?? null,
        };
      },
    });
    if (!during) throw new Error("the turn never ran");
    expect(during.activeRunRef).toBe(runId);
    const events = await roundLogged(tenantId, during.cardId, runId);
    expect(
      events.filter(
        (row) => row.kind === "run_ended" && row.detail.runId === runId,
      ),
    ).toHaveLength(1);
    const after = await cardRow(tenantId, during.cardId);
    expect(after?.tracked).toBe(true);
    expect(after?.activeRunRef).toBeNull();
  });

  test("a card followed once its turn is over names no round", async () => {
    const tenantId = await tenant("track-after");
    const agentId = `agent-${suite}-track-after`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const runId = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "一加一等于几？",
      events: reply("等于二。"),
    });
    const card = await until(
      () => cardOfRun(tenantId, runId),
      (row) => row?.status === "awaiting_review",
    );
    if (!card) throw new Error("no card");
    expect(
      (await delivery.track(tenantId, card.id, `user:${tenantId}`)).ok,
    ).toBe(true);
    const after = await cardRow(tenantId, card.id);
    expect(after?.tracked).toBe(true);
    expect(after?.activeRunRef).toBeNull();
  });

  test("untracked cards keep one card per turn", async () => {
    const tenantId = await tenant("untracked");
    const agentId = `agent-${suite}-e`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const before = await tasksUsed(tenantId);
    const runs = [
      // The same chart the unrelated turn above draws on a tracked card: here it IS the deliverable.
      await turn({
        tenantId,
        agentId,
        threadId,
        ask: "一加一等于几？画个图。",
        events: [...chart(), ...reply("等于二。")],
      }),
      await turn({
        tenantId,
        agentId,
        threadId,
        ask: "那二加二呢？",
        events: reply("等于四。"),
      }),
    ];
    const rows = await until(
      () => cardsOf(tenantId, eq(tasks.executorAgentId, agentId)),
      (list) =>
        list.length === 2 &&
        list.every((row) => row.status === "awaiting_review"),
    );
    expect(rows.map((row) => row.runRef)).toEqual(runs);
    expect(rows.every((row) => row.status === "awaiting_review")).toBe(true);
    expect(rows.every((row) => !row.tracked)).toBe(true);
    expect(rows[0]?.deliverableRef).toMatchObject({
      kind: "deliverable",
      components: [{ name: "showBarChart" }],
    });
    expect(rows[1]?.deliverableRef).toBeNull();
    expect(await tasksUsed(tenantId)).toBe(before + 2);
    for (const row of rows)
      expect(await eventsOf(tenantId, row.id)).toEqual([]);
  });

  test("a cancelled or reviewed card stays ended: a late finished(), approval park or resume does not move it", async () => {
    const tenantId = await tenant("cancel");
    const runRef = `run-${suite}-${randomUUID().slice(0, 8)}`;
    const approvalId = `ap-${randomUUID()}`;
    const id = await projector.opened({
      tenantId,
      title: "取消的活",
      executorAgentId: `agent-${suite}-f`,
      source: "chat",
      channelRef: `thread-${suite}-cancel`,
      runRef,
    });
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ status: "cancelled", pendingApprovalId: approvalId })
        .where(eq(tasks.id, id)),
    );
    await projector.needsAction({ tenantId, runRef, approvalId });
    await projector.resumed({ tenantId, approvalId, failed: false });
    await projector.finished({ tenantId, runRef, failed: false });
    await projector.finished({ tenantId, runRef, failed: true });
    expect(await projector.reviewed({ tenantId, taskId: id })).toBe(false);
    expect(await projector.archived({ tenantId, taskId: id })).toBe(false);
    const [row] = await cardsOf(tenantId, eq(tasks.id, id));
    expect(row?.status).toBe("cancelled");

    // A reviewed card is over in the same way.
    const doneRun = `run-${suite}-${randomUUID().slice(0, 8)}`;
    const doneId = await projector.opened({
      tenantId,
      title: "验收过的活",
      executorAgentId: `agent-${suite}-f`,
      source: "chat",
      runRef: doneRun,
    });
    await runAsTenant(tenantId, () =>
      database
        .update(tasks)
        .set({ status: "done", pendingApprovalId: approvalId })
        .where(eq(tasks.id, doneId)),
    );
    await projector.needsAction({ tenantId, runRef: doneRun, approvalId });
    await projector.resumed({ tenantId, approvalId, failed: true });
    await projector.finished({ tenantId, runRef: doneRun, failed: false });
    expect((await cardsOf(tenantId, eq(tasks.id, doneId)))[0]?.status).toBe(
      "done",
    );

    // A cancelled tracked card is over: the next turn on its thread is not hung on it.
    await delivery.markTracked(tenantId, id, `user:${tenantId}`);
    expect(
      await delivery.openTrackedCard(
        tenantId,
        `thread-${suite}-cancel`,
        `agent-${suite}-f`,
      ),
    ).toBeNull();
  });

  test("reclaimAbandoned and pipeline reap skip tracked cards", async () => {
    const tenantId = await tenant("reclaim");
    const agentId = `agent-${suite}-g`;
    const stale = new Date(Date.now() - 30 * 60_000);
    const ids = {
      tracked: randomUUID(),
      untracked: randomUUID(),
      stepTracked: randomUUID(),
      stepUntracked: randomUUID(),
    };
    const groupId = randomUUID();
    const crew = randomUUID();
    const refs = {
      stepTracked: `step-${suite}-tracked`,
      stepUntracked: `step-${suite}-untracked`,
    };
    const step = (
      id: string,
      runRef: string,
      taskId: string,
    ): PipelineStepStateRow =>
      ({
        id,
        agentId,
        instruction: "mock only",
        state: "running",
        runRef,
        taskId,
      }) as PipelineStepStateRow;
    await runAsTenant(tenantId, async () => {
      await database.insert(tasks).values([
        {
          id: ids.tracked,
          tenantId,
          title: "tracked routine card",
          executorAgentId: agentId,
          source: "routine",
          tracked: true,
          updatedAt: stale,
        },
        {
          id: ids.untracked,
          tenantId,
          title: "untracked routine card",
          executorAgentId: agentId,
          source: "routine",
          updatedAt: stale,
        },
        {
          id: ids.stepTracked,
          tenantId,
          title: "tracked step",
          executorAgentId: agentId,
          source: "group_run",
          runRef: refs.stepTracked,
          tracked: true,
        },
        {
          id: ids.stepUntracked,
          tenantId,
          title: "untracked step",
          executorAgentId: agentId,
          source: "group_run",
          runRef: refs.stepUntracked,
        },
      ]);
      await database
        .insert(wakerGroups)
        .values({ id: groupId, tenantId, name: `delivery ${suite}` });
      await database.insert(groupTaskRuns).values({
        id: crew,
        tenantId,
        groupId,
        status: "running",
        steps: [
          step("one", refs.stepTracked, ids.stepTracked),
          step("two", refs.stepUntracked, ids.stepUntracked),
        ],
        updatedAt: stale,
      });
    });

    await projector.reclaimAbandoned({ olderThanMs: 10 * 60_000 });
    await reapAbandonedPipelineRuns(database, projector, {
      olderThanMs: 10 * 60_000,
    });

    const status = new Map(
      (await cardsOf(tenantId, inArray(tasks.id, Object.values(ids)))).map(
        (row) => [row.id, row.status],
      ),
    );
    // The untracked controls show both passes ran over this tenant.
    expect(status.get(ids.untracked)).toBe("failed");
    expect(status.get(ids.stepUntracked)).toBe("failed");
    expect(status.get(ids.tracked)).toBe("running");
    expect(status.get(ids.stepTracked)).toBe("running");

    await runAsTenant(tenantId, async () => {
      await database
        .delete(groupTaskRuns)
        .where(eq(groupTaskRuns.tenantId, tenantId));
      await database.delete(wakerGroups).where(eq(wakerGroups.id, groupId));
    });
  });

  test("archiving a tracked awaiting_review card reviews it and logs reviewed", async () => {
    const tenantId = await tenant("archive");
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: tenantId,
        email: `${tenantId}@example.test`,
        role: "user",
      });
      await next();
    };
    const routes = createTaskRoutes(database, requireUser, projector);
    const id = randomUUID();
    await runAsTenant(tenantId, () =>
      database.insert(tasks).values({
        id,
        tenantId,
        title: "交付了的活",
        executorAgentId: `agent-${suite}-h`,
        source: "chat",
        status: "awaiting_review",
        tracked: true,
        threadRef: `thread-${suite}-archive`,
      }),
    );
    const response = await runAsTenant(tenantId, () =>
      routes.request(
        new Request(`http://xiongbao.test/${id}/archive`, { method: "POST" }),
      ),
    );
    expect(response.status).toBe(200);
    const [row] = await cardsOf(tenantId, eq(tasks.id, id));
    expect(row?.status).toBe("done");
    const lines = await eventsOf(tenantId, id);
    expect(lines.map((line) => [line.kind, line.actor, line.detail])).toEqual([
      ["reviewed", `user:${tenantId}`, { via: "archive" }],
    ]);

    // A second archive of the now-done card is refused, and logs nothing.
    const again = await runAsTenant(tenantId, () =>
      routes.request(
        new Request(`http://xiongbao.test/${id}/archive`, { method: "POST" }),
      ),
    );
    expect(again.status).toBe(409);
    expect(await eventsOf(tenantId, id)).toHaveLength(1);
  });
});

test("reviewing a tracked awaiting_review card logs reviewed", async () => {
  const tenantId = await tenant("review");
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: tenantId,
      email: `${tenantId}@example.test`,
      role: "user",
    });
    await next();
  };
  const routes = createTaskRoutes(database, requireUser, projector);
  const id = randomUUID();
  await runAsTenant(tenantId, () =>
    database.insert(tasks).values({
      id,
      tenantId,
      title: "等验收的活",
      executorAgentId: `agent-${suite}-j`,
      source: "chat",
      status: "awaiting_review",
      tracked: true,
      threadRef: `thread-${suite}-review`,
    }),
  );
  const review = () =>
    runAsTenant(tenantId, () =>
      routes.request(
        new Request(`http://xiongbao.test/${id}/review`, { method: "POST" }),
      ),
    );
  expect((await review()).status).toBe(200);
  const [row] = await cardsOf(tenantId, eq(tasks.id, id));
  expect(row?.status).toBe("done");
  expect(
    (await eventsOf(tenantId, id)).map((line) => [
      line.kind,
      line.actor,
      line.detail,
    ]),
  ).toEqual([["reviewed", `user:${tenantId}`, { via: "review" }]]);
  expect((await review()).status).toBe(409);
  expect(await eventsOf(tenantId, id)).toHaveLength(1);
});

/**
 * 审计 F04：普通单聊（没人跟进的卡）里一轮停下来等审批，人点了「允许一次」或「拒绝」，审批续跑的那一轮
 * 是同一件活的后半段：挂在原来那张卡上，不再开第二张卡、不再扣第二次本月任务；拒绝了，那张卡如实结束，
 * 不说「待查收」。续跑和审批续跑循环（`approvals/resume-sweep.ts`）一样，经服务端的 `createTurnRunner`
 * 带着原来那一轮的快照进真的 runner。
 */
describe("an approval in a plain chat turn", () => {
  /** 一轮普通单聊：要写文件，审批开在这一轮的 run id 上，这一轮随后结束（等人决定）。 */
  async function parkedChat(label: string) {
    const tenantId = await tenant(label);
    const agentId = `agent-${suite}-${label}`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    let approvalId = "";
    const runId = await turn({
      tenantId,
      agentId,
      threadId,
      ask: `保存${label}.txt，等待批准`,
      events: reply("需要你批准写文件。"),
      during: async (round) => {
        approvalId = (
          await openApproval(tenantId, agentId, threadId, round, label)
        ).id;
      },
    });
    return { tenantId, agentId, threadId, runId, approvalId };
  }

  /**
   * 一轮经服务端 `createTurnRunner`（带 `serverTurnScope`）进真的 runner 的轮次：审批续跑循环的续跑、
   * 或者例行任务那样自己开卡（`cardOwnedByCaller` + 自己的 `runRef`）的入口。`during` 在员工「想」的
   * 时候跑，工具在这里开审批。返回这一轮自己的 run id。
   */
  async function headless(input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    says: string;
    continuation?: {
      snapshot: ApprovalContinuation;
      result: { content: string; error?: string };
      messageId: string;
    };
    cardOwnedByCaller?: boolean;
    runRef?: string;
    /** 这一轮说完以后又停下来等本人。 */
    waits?: boolean;
    during?: (runId: string) => Promise<void>;
  }): Promise<string> {
    let ownRun = "";
    class HeadlessAgent extends AbstractAgent {
      override async runAgent(
        parameters?: RunAgentParameters,
        subscriber?: AgentSubscriber,
      ): Promise<RunAgentResult> {
        const run = parameters as RunAgentInput;
        ownRun = run.runId;
        await input.during?.(run.runId);
        const messageId = `reply-${run.runId}`;
        const emit = (event: BaseEvent) =>
          subscriber?.onEvent?.({ event } as Parameters<
            NonNullable<AgentSubscriber["onEvent"]>
          >[0]);
        emit({
          type: EventType.RUN_STARTED,
          threadId: run.threadId,
          runId: run.runId,
        });
        if (input.says) {
          emit({
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            role: "assistant",
          });
          emit({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: input.says,
          });
          emit({ type: EventType.TEXT_MESSAGE_END, messageId });
        }
        if (input.waits)
          emit({
            type: EventType.CUSTOM,
            name: HEADLESS_WAITING_EVENT,
            value: { kind: "computer_handoff", message: input.says },
          } as BaseEvent);
        emit({
          type: EventType.RUN_FINISHED,
          threadId: run.threadId,
          runId: run.runId,
        });
        if (input.says)
          this.messages = [
            ...this.messages,
            { id: messageId, role: "assistant", content: input.says },
          ] as typeof this.messages;
        return { result: undefined, newMessages: [] };
      }
      run() {
        return EMPTY;
      }
    }
    const runner = createTurnRunner({
      admission: async ({ signal }) => signal ?? new AbortController().signal,
      intelligence: {
        getOrCreateThread: async (params: { threadId: string }) => ({
          thread: { id: params.threadId },
          created: false,
        }),
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async (params: {
          threadId: string;
          runId: string;
        }) => ({
          threadId: params.threadId,
          runId: params.runId,
          joinToken: "test",
        }),
        ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
        ɵcleanupThreadLock: async () => undefined,
      } as never,
      runner: new PostgresAgentRunner(database, projector, quota) as never,
      buildAgentFor: async () => new HeadlessAgent({ agentId: input.agentId }),
    });
    await runAsTenant(input.tenantId, () =>
      runner({
        ownerUserId: input.tenantId,
        routineId: "approval",
        agentId: input.agentId,
        threadId: input.threadId,
        instruction: "",
        ...(input.continuation ? { continuation: input.continuation } : {}),
        ...(input.cardOwnedByCaller ? { cardOwnedByCaller: true } : {}),
        ...(input.runRef ? { runRef: input.runRef } : {}),
      }),
    );
    return ownRun;
  }

  /**
   * 审批续跑循环做的那一次续跑：和 `resume-sweep.ts` 一样，快照取自审批行上存着的
   * `action.continuation`，加上这次决定的结果。返回续跑自己的 run id。
   */
  async function carriedOn(input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    approvalId: string;
    result: string;
    says: string;
    during?: (runId: string) => Promise<void>;
  }): Promise<string> {
    const request = await runAsTenant(input.tenantId, () =>
      approvals.get(input.tenantId, input.approvalId),
    );
    const snapshot = request.action.continuation;
    if (!snapshot) throw new Error("the approval holds no continuation");
    return headless({
      ...input,
      continuation: {
        snapshot,
        // 被拒的，存下的答复里 `error` 也是那句话（`approvals/service.ts`）。
        result: {
          content: input.result,
          ...(request.status === "denied" ? { error: input.result } : {}),
        },
        messageId: `resume-${randomUUID()}`,
      },
    });
  }

  /** 这位员工名下的卡，等它们不再变化再读（看板写入是发出去不等的）。 */
  const settledCards = async (tenantId: string, agentId: string) => {
    let previous = "";
    let rows = await cardsOf(tenantId, eq(tasks.executorAgentId, agentId));
    for (let stable = 0, attempt = 0; stable < 3 && attempt < 60; attempt++) {
      await settle(25);
      rows = await cardsOf(tenantId, eq(tasks.executorAgentId, agentId));
      const now = JSON.stringify(
        rows.map((row) => [row.id, row.status, row.pendingApprovalId]),
      );
      stable = now === previous ? stable + 1 : 0;
      previous = now;
    }
    return rows;
  };

  test("allowed once, the carried-on turn finishes the same card and the month counts one task", async () => {
    const parked = await parkedChat("allow-once");
    const { tenantId, agentId } = parked;
    // 这一轮结束了，卡还在等人：「需要操作」，挂着这条审批。
    let rows = await settledCards(tenantId, agentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.runRef).toBe(parked.runId);
    expect(rows[0]?.status).toBe("needs_action");
    expect(rows[0]?.pendingApprovalId).toBe(parked.approvalId);
    expect(await tasksUsed(tenantId)).toBe(1);

    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, parked.approvalId, "allow_once", "web"),
    );
    rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => row.status)).toEqual(["running"]);

    const continuationRun = await carriedOn({
      ...parked,
      result: "saved",
      says: "已保存 allow-once.txt。",
    });
    expect(continuationRun).not.toBe(parked.runId);
    rows = await settledCards(tenantId, agentId);
    // 一件活一张卡：续跑没有另开一张，卡还是原来那一轮的，做完了等查收。
    expect(rows).toHaveLength(1);
    expect(rows[0]?.runRef).toBe(parked.runId);
    expect(rows[0]?.status).toBe("awaiting_review");
    expect(rows[0]?.pendingApprovalId).toBeNull();
    // 本月任务只算一次：卡上的计量和本月的计数都是 1。
    expect(rows.reduce((sum, row) => sum + row.quotaUnits, 0)).toBe(1);
    expect(await tasksUsed(tenantId)).toBe(1);

    // 再点一次「允许一次」：已经决定过了，什么都不变。
    await expect(
      runAsTenant(tenantId, () =>
        approvals.decide(tenantId, parked.approvalId, "allow_once", "web"),
      ),
    ).rejects.toThrow();
    rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => row.status)).toEqual(["awaiting_review"]);
    expect(await tasksUsed(tenantId)).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("declined, the carried-on turn stays on the same card, which ends declined rather than waiting for review", async () => {
    const parked = await parkedChat("decline");
    const { tenantId, agentId } = parked;
    await settledCards(tenantId, agentId);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, parked.approvalId, "deny", "web"),
    );
    let rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => row.status)).toEqual(["failed"]);

    // 被拒之后员工照样接着说一句（「好的，没有写」），这一轮好好地结束了，卡也不能因此变回「待查收」。
    await carriedOn({
      ...parked,
      result: "The person declined this action. It was not carried out.",
      says: "好的，没有保存 decline.txt。",
    });
    rows = await settledCards(tenantId, agentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.runRef).toBe(parked.runId);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.pendingApprovalId).toBeNull();
    expect(rows.reduce((sum, row) => sum + row.quotaUnits, 0)).toBe(1);
    expect(await tasksUsed(tenantId)).toBe(1);

    // 再点、再读：同一个结果。
    await expect(
      runAsTenant(tenantId, () =>
        approvals.decide(tenantId, parked.approvalId, "deny", "web"),
      ),
    ).rejects.toThrow();
    rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => row.status)).toEqual(["failed"]);
    expect(await tasksUsed(tenantId)).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("nobody came to the computer in time and the card failed: once they came and the Bot finished, it waits for review; asked to come again, called off, never come or answered with nothing, it does not", async () => {
    const tenantId = await tenant("came-late");
    const agentId = `agent-${suite}-came-late`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    // 自动任务的卡挂在那一次自己的编号下，没等到本人时记成没做完（`automations/waker-executor.ts`）。
    const cardRef = `firing-${randomUUID()}`;
    await projector.opened({
      tenantId,
      title: "每天发报价",
      executorAgentId: agentId,
      source: "routine",
      channelRef: threadId,
      runRef: cardRef,
    });
    await projector.finished({ tenantId, runRef: cardRef, failed: true });
    const answered = (content: object, says: string, waits = false) =>
      headless({
        tenantId,
        agentId,
        threadId,
        says,
        waits,
        continuation: {
          snapshot: {
            runId: `run-${suite}-came-late`,
            cardRef,
            threadId,
            toolCallId: "call-1",
            toolName: "computer_request_help",
            args: {},
            messages: [
              { id: "u", role: "user", content: "发报价" },
              {
                id: "a",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "computer_request_help",
                      arguments: "{}",
                    },
                  },
                ],
              },
            ],
            state: {},
            context: [],
            forwardedProps: {},
          },
          result: { content: JSON.stringify(content) },
          messageId: `resume-${randomUUID()}`,
        },
      });
    const status = async () =>
      (await settledCards(tenantId, agentId)).map((row) => [
        row.runRef,
        row.status,
      ]);
    // 他取消了、一直没来过期了（`computer/waits.ts`）：员工只是说一声没做成。
    for (const handoffStatus of ["cancelled", "expired"]) {
      await answered({ ok: false, handoffStatus }, "没有登录上，报价没发。");
      expect(await status()).toEqual([[cardRef, "failed"]]);
    }
    // 来了，员工又请他来一次，或者一句话也没说：还是什么都没做完。
    await answered({ ok: true }, "还要您输一下验证码。", true).catch(
      () => undefined,
    );
    expect(await status()).toEqual([[cardRef, "failed"]]);
    await answered({ ok: true }, "").catch(() => undefined);
    expect(await status()).toEqual([[cardRef, "failed"]]);
    await answered({ ok: true }, "报价发好了。");
    expect(await status()).toEqual([[cardRef, "awaiting_review"]]);
  });

  /** 审批被撤回、不再续跑（子代理收尾时 `withdrawPending(resume: false)`）。 */
  const withdraw = (tenantId: string, runId: string) =>
    runAsTenant(tenantId, async () => {
      const policy = approvals.policy;
      if (!policy) throw new Error("the approval store has no policy");
      return policy.withdrawPending(
        tenantId,
        "交回了",
        (action) => action.runId === runId,
        { resume: false },
      );
    });

  test("withdrawn without a carry-on after the turn ended, the card does not stay waiting on it and can be filed away", async () => {
    const parked = await parkedChat("withdraw-after");
    const { tenantId, agentId } = parked;
    await settledCards(tenantId, agentId);
    expect(await withdraw(tenantId, parked.runId)).toEqual([parked.approvalId]);
    const rows = await settledCards(tenantId, agentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("awaiting_review");
    expect(rows[0]?.pendingApprovalId).toBeNull();
    expect(
      await projector.archived({ tenantId, taskId: rows[0]?.id ?? "" }),
    ).toBe(true);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("withdrawn to be carried on (a rule now allows it), the card is running again rather than waiting on it", async () => {
    const parked = await parkedChat("withdraw-resume");
    const { tenantId, agentId } = parked;
    await settledCards(tenantId, agentId);
    const withdrawn = await runAsTenant(tenantId, async () => {
      const policy = approvals.policy;
      if (!policy) throw new Error("the approval store has no policy");
      return policy.withdrawPending(
        tenantId,
        "规则允许了",
        (action) => action.runId === parked.runId,
      );
    });
    expect(withdrawn).toEqual([parked.approvalId]);
    const rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => [row.status, row.pendingApprovalId])).toEqual([
      ["running", null],
    ]);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("withdrawn while the turn is still running, the turn's end does not park the card on it either", async () => {
    const tenantId = await tenant("withdraw-before");
    const agentId = `agent-${suite}-withdraw-before`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    let approvalId = "";
    await turn({
      tenantId,
      agentId,
      threadId,
      ask: "保存withdraw-before.txt",
      events: reply("需要你批准写文件。"),
      during: async (round) => {
        approvalId = (
          await openApproval(tenantId, agentId, threadId, round, "wd-before")
        ).id;
        await settle(50);
        expect(await withdraw(tenantId, round)).toEqual([approvalId]);
      },
    });
    const rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => [row.status, row.pendingApprovalId])).toEqual([
      ["awaiting_review", null],
    ]);
    // 停卡的写入晚于撤回落地（发出去不等的写入可能这样排）：已经决定过的审批不再把卡停住。
    await projector.needsAction({
      tenantId,
      runRef: rows[0]?.runRef ?? "",
      approvalId,
    });
    expect(
      (await settledCards(tenantId, agentId)).map((row) => row.status),
    ).toEqual(["awaiting_review"]);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, approvalId)),
    );
  });

  test("a turn started from inside the carried-on turn (a subagent) files its own card and leaves the carried-on card alone", async () => {
    const parked = await parkedChat("nested");
    const { tenantId, agentId } = parked;
    await settledCards(tenantId, agentId);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, parked.approvalId, "allow_once", "web"),
    );
    await settledCards(tenantId, agentId);
    let nestedRun = "";
    let midway: { runRef: string | null; status: string }[] = [];
    await carriedOn({
      ...parked,
      result: "saved",
      says: "做完了，子任务的结果也收好了。",
      during: async () => {
        nestedRun = await turn({
          tenantId,
          agentId,
          threadId: `sub-${suite}-${randomUUID().slice(0, 8)}`,
          ask: "子任务",
          events: reply("子任务完成"),
        });
        midway = (await settledCards(tenantId, agentId)).map((row) => ({
          runRef: row.runRef,
          status: row.status,
        }));
      },
    });
    // 嵌套那一轮结束、续跑还在跑：它有自己的卡，原来那张卡还在进行中。
    expect(midway).toEqual([
      { runRef: parked.runId, status: "running" },
      { runRef: nestedRun, status: "awaiting_review" },
    ]);
    const rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => [row.runRef, row.status])).toEqual([
      [parked.runId, "awaiting_review"],
      [nestedRun, "awaiting_review"],
    ]);
    // 续跑没再扣；嵌套那一轮是另一件活，照常算一次。
    expect(await tasksUsed(tenantId)).toBe(2);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("a carried-on turn that stops on a second approval parks the same card on it, and that one's carry-on finishes it, still one task", async () => {
    const parked = await parkedChat("chain");
    const { tenantId, agentId, threadId } = parked;
    await settledCards(tenantId, agentId);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, parked.approvalId, "allow_once", "web"),
    );
    await settledCards(tenantId, agentId);
    let second = "";
    await carriedOn({
      ...parked,
      result: "saved",
      says: "第一个写好了，第二个也要你批准。",
      during: async (round) => {
        second = (
          await openApproval(tenantId, agentId, threadId, round, "chain-2")
        ).id;
      },
    });
    let rows = await settledCards(tenantId, agentId);
    // 第二个审批还等着人：还是这一张卡，停在需要操作上，挂着第二个审批。
    expect(
      rows.map((row) => [row.runRef, row.status, row.pendingApprovalId]),
    ).toEqual([[parked.runId, "needs_action", second]]);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, second, "allow_once", "web"),
    );
    rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => row.status)).toEqual(["running"]);
    await carriedOn({
      ...parked,
      approvalId: second,
      result: "saved",
      says: "两个都写好了。",
    });
    rows = await settledCards(tenantId, agentId);
    expect(
      rows.map((row) => [row.runRef, row.status, row.pendingApprovalId]),
    ).toEqual([[parked.runId, "awaiting_review", null]]);
    expect(await tasksUsed(tenantId)).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(inArray(approvalRequests.id, [parked.approvalId, second])),
    );
  });

  test("a carried-on turn that stops on a question parks the same card on it", async () => {
    const parked = await parkedChat("chain-ask");
    const { tenantId, agentId, threadId } = parked;
    await settledCards(tenantId, agentId);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, parked.approvalId, "allow_once", "web"),
    );
    await settledCards(tenantId, agentId);
    let question = "";
    const board = withQuestionParking(projector, questions);
    const request = await runAsTenant(tenantId, () =>
      approvals.get(tenantId, parked.approvalId),
    );
    const snapshot = request.action.continuation;
    if (!snapshot) throw new Error("no continuation");
    // 续跑这一轮里员工 ask_person：问题记在续跑自己的 run id 下，同时记着它所属的那张卡。
    const continuationRun = await new Promise<string>((resolve, reject) => {
      const runner = new PostgresAgentRunner(database, board, quota);
      const runId = `run-${suite}-${randomUUID().slice(0, 8)}`;
      const agent = {
        agentId,
        messages: [],
        abortRun: () => undefined,
        runAgent: async (
          _input: RunAgentInput,
          handlers: { onEvent: (arg: { event: BaseEvent }) => void },
        ) => {
          await settle(20);
          question = await askPerson(tenantId, agentId, threadId, runId, "q");
          for (const event of reply("要先问你一句。"))
            handlers.onEvent({ event });
        },
      } as unknown as AbstractAgent;
      runAsTenant(tenantId, () =>
        carryOnRunnerCard(parked.runId, () =>
          runner
            .run({
              threadId,
              agent,
              input: {
                runId,
                threadId,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
                messages: [
                  { id: `msg-${randomUUID()}`, role: "user", content: "继续" },
                ],
              } as unknown as RunAgentInput,
            })
            .subscribe({ complete: () => resolve(runId), error: reject }),
        ),
      );
    });
    expect(continuationRun).not.toBe(parked.runId);
    const rows = await settledCards(tenantId, agentId);
    expect(
      rows.map((row) => [row.runRef, row.status, row.pendingApprovalId]),
    ).toEqual([[parked.runId, "needs_action", question]]);
    expect(await tasksUsed(tenantId)).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, parked.approvalId)),
    );
  });

  test("an entry that files its own card under its own key (a routine) carries on after an approval on that card, still one task", async () => {
    const tenantId = await tenant("routine-approval");
    const agentId = `agent-${suite}-routine-approval`;
    const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
    const routineRun = `routine_run_${randomUUID()}`;
    // 例行任务先在自己的 key 下开卡并扣一次（`routines/runner.ts`），再让这一轮跑。
    await projector.opened({
      tenantId,
      title: "每天整理日报",
      executorAgentId: agentId,
      source: "routine",
      triggerSource: "routine",
      channelRef: threadId,
      runRef: routineRun,
    });
    expect(await tasksUsed(tenantId)).toBe(1);
    let approvalId = "";
    const firing = await headless({
      tenantId,
      agentId,
      threadId,
      says: "需要你批准写文件。",
      cardOwnedByCaller: true,
      runRef: routineRun,
      during: async (round) => {
        approvalId = (
          await openApproval(tenantId, agentId, threadId, round, "routine")
        ).id;
      },
    });
    expect(firing).not.toBe(routineRun);
    let rows = await settledCards(tenantId, agentId);
    expect(
      rows.map((row) => [row.runRef, row.status, row.pendingApprovalId]),
    ).toEqual([[routineRun, "needs_action", approvalId]]);
    await runAsTenant(tenantId, () =>
      approvals.decide(tenantId, approvalId, "allow_once", "web"),
    );
    await carriedOn({
      tenantId,
      agentId,
      threadId,
      approvalId,
      result: "saved",
      says: "日报写好了。",
    });
    rows = await settledCards(tenantId, agentId);
    expect(rows.map((row) => [row.runRef, row.status])).toEqual([
      [routineRun, "awaiting_review"],
    ]);
    expect(await tasksUsed(tenantId)).toBe(1);
    await runAsTenant(tenantId, () =>
      database
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, approvalId)),
    );
  });
});

test("a carried-on turn whose card is gone is asked the month like any new card (审计 F04)", async () => {
  const tenantId = await tenant("carry-missing");
  const agentId = `agent-${suite}-carry-missing`;
  const threadId = `thread-${suite}-${randomUUID().slice(0, 8)}`;
  const asked: string[] = [];
  const counting = {
    ...quota,
    assertCapacity: async (
      ...args: Parameters<typeof quota.assertCapacity>
    ) => {
      asked.push(args[1]);
      return quota.assertCapacity(...args);
    },
  } as typeof quota;
  const carry = (cardRef: string) =>
    new Promise<string>((resolve, reject) => {
      const runner = new PostgresAgentRunner(database, projector, counting);
      const runId = `run-${suite}-${randomUUID().slice(0, 8)}`;
      const agent = {
        agentId,
        messages: [],
        abortRun: () => undefined,
        runAgent: async (
          _input: RunAgentInput,
          handlers: { onEvent: (arg: { event: BaseEvent }) => void },
        ) => {
          for (const event of reply("接着做完了。"))
            handlers.onEvent({ event });
        },
      } as unknown as AbstractAgent;
      runAsTenant(tenantId, () =>
        carryOnRunnerCard(cardRef, () =>
          runner
            .run({
              threadId,
              agent,
              input: {
                runId,
                threadId,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
                messages: [
                  { id: `msg-${randomUUID()}`, role: "user", content: "继续" },
                ],
              } as unknown as RunAgentInput,
            })
            .subscribe({ complete: () => resolve(runId), error: reject }),
        ),
      );
    });
  // The card it carries on is there: no second charge, and the month is not asked.
  const existing = `run-${suite}-carry-existing`;
  await projector.opened({
    tenantId,
    title: "已有的卡",
    executorAgentId: agentId,
    source: "chat",
    channelRef: threadId,
    runRef: existing,
  });
  await carry(existing);
  expect(asked).toEqual([]);
  // The card is gone (or never was): the turn files a new one, so the month is asked first.
  await carry(`run-${suite}-carry-gone`);
  expect(asked).toEqual(["tasksPerMonth"]);
});

/**
 * 失败交接（设计稿 2026-11-25-borrowed-improvements 5.4）：看板卡一轮在 `runEnded` 里按失败结束时，同一事务里
 * 写 `run_failed` 和一份 `failure_handoff`；被接替的一轮不写。下一轮开头取最近一份还没带过的，带过就不再给。
 */
describe("failure handoff", () => {
  const OK = JSON.stringify({ ok: true });
  const call = (id: string, tool: string, args: object, answer = OK) =>
    [
      { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: tool },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: id,
        delta: JSON.stringify(args),
      },
      { type: EventType.TOOL_CALL_END, toolCallId: id },
      {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: id,
        messageId: `result-${id}`,
        content: answer,
      },
    ] as unknown as BaseEvent[];
  const NEXT_STEP = "先看上面的进度和文件，从断点接着做，别从头再来";

  test("a failed round writes run_failed and a failure_handoff together, from its own events", async () => {
    const { tenantId, agentId, threadId, cardId } =
      await trackedThread("handoff");
    const key = `sk-${"Q9w8E7r6".repeat(4)}`;
    const broken = await turn({
      tenantId,
      agentId,
      threadId,
      ask: "继续做表",
      events: [
        { type: EventType.RUN_STARTED, threadId: "t", runId: "r" },
        ...call("h1", "computer_read_file", { path: "data.csv" }),
        ...call("h2", "computer_write_file", {
          path: "table.md",
          contents: "| a |",
        }),
        ...call(
          "h3",
          "computer_run_command",
          { command: `curl -H "x-api-key: ${key}" https://api.example.test` },
          JSON.stringify({ ok: false, error: "exit 1" }),
        ),
        { type: EventType.RUN_ERROR, message: SEGMENT_LIMIT_MESSAGE },
      ] as unknown as BaseEvent[],
    });
    await roundLogged(tenantId, cardId, broken);
    const lines = (await eventsOf(tenantId, cardId)).filter(
      (line) => line.detail.runId === broken,
    );
    expect(lines.map((line) => line.kind)).toEqual([
      "run_failed",
      "failure_handoff",
    ]);
    const handoff = lines[1];
    expect(handoff?.actor).toBe("system");
    expect(handoff?.detail.stoppedAt).toBe("被停下了：步数到顶");
    const text = String(handoff?.detail.text);
    expect(text).toContain("被停下了：步数到顶");
    // 做到哪：卡上最近的进度（第一轮的「已接下。」）。
    expect(text).toContain("已接下。");
    expect(text).toContain("computer_write_file");
    expect(text).toContain("table.md");
    expect(text).toContain(NEXT_STEP);
    expect(text.length).toBeLessThanOrEqual(1500);
    // Review Focus 5：工具参数里的密钥不进卡片历史。
    expect(JSON.stringify(handoff?.detail)).not.toContain(key);

    // 下一轮开头取它一次：第一次是那段话，第二次没有了。
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBe(text);
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBeNull();
    const carried = (await eventsOf(tenantId, cardId)).filter(
      (line) => line.kind === "failure_handoff_carried",
    );
    expect(carried.map((line) => line.detail)).toEqual([
      { handoffId: handoff?.id },
    ]);
  });

  test("a superseded round writes no handoff, and its late end writes nothing", async () => {
    const { tenantId, cardId } = await trackedThread("handoff-superseded");
    const replaced = `run-${suite}-replaced`;
    const newer = `run-${suite}-newer`;
    expect(await delivery.attachRun(tenantId, cardId, replaced)).toBe(true);
    expect(await delivery.attachRun(tenantId, cardId, newer)).toBe(true);
    await delivery.runEnded(tenantId, cardId, {
      runId: replaced,
      failed: true,
      error: SEGMENT_LIMIT_MESSAGE,
      events: call("s1", "computer_read_file", { path: "a.md" }),
    });
    const lines = await eventsOf(tenantId, cardId);
    expect(
      lines
        .filter((line) => line.detail.runId === replaced)
        .map((line) => [line.kind, line.detail.reason]),
    ).toEqual([["run_failed", "superseded"]]);
    expect(lines.some((line) => line.kind === "failure_handoff")).toBe(false);
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBeNull();
  });

  test("only the newest handoff is handed on, and none once a later round has ended well", async () => {
    const { tenantId, cardId } = await trackedThread("handoff-newest");
    const fail = (runId: string, error: string) =>
      delivery.runEnded(tenantId, cardId, {
        runId,
        failed: true,
        error,
        events: [],
      });
    await fail(`run-${suite}-older`, "第一次出错。");
    await fail(`run-${suite}-newest`, "第二次出错。");
    const taken = await delivery.takeFailureHandoff(tenantId, cardId);
    expect(taken).toContain("出错了：第二次出错。");
    // 更早那份不再补带。
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBeNull();

    await fail(`run-${suite}-third`, "第三次出错。");
    await delivery.runEnded(tenantId, cardId, {
      runId: `run-${suite}-mended`,
      failed: false,
      firstSentence: "这次做完了。",
    });
    // 之后那一轮做成了：从断点接着做的话已经过时，不带。
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBeNull();
  });

  test("a hand-over that cannot be built is skipped, and run_failed still commits", async () => {
    const { tenantId, threadId, cardId } =
      await trackedThread("handoff-broken");
    const runId = `run-${suite}-broken-events`;
    expect(await delivery.attachRun(tenantId, cardId, runId)).toBe(true);
    // 这一轮存下的事件里有一条是不合法的 JSON 字符串：拼交接时读它会抛错。
    await runAsTenant(tenantId, () =>
      database
        .insert(threadRunEvents)
        .values({ tenantId, threadId, runId, seq: 0, event: "{not json" }),
    );
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      await delivery.runEnded(tenantId, cardId, {
        runId,
        failed: true,
        error: "这一轮出错了。",
      });
      expect(
        quiet.mock.calls
          .map((call) => String(call[0]))
          .filter(
            (line) =>
              line.includes('"type":"failure-handoff-skipped"') &&
              line.includes(runId),
          ),
      ).toHaveLength(1);
    } finally {
      quiet.mockRestore();
    }
    const lines = (await eventsOf(tenantId, cardId)).filter(
      (line) => line.detail.runId === runId,
    );
    expect(lines.map((line) => line.kind)).toEqual(["run_failed"]);
    const card = await cardRow(tenantId, cardId);
    expect(card?.lastError).toBe("这一轮出错了。");
    expect(card?.activeRunRef).toBeNull();
    expect(await delivery.takeFailureHandoff(tenantId, cardId)).toBeNull();
  });
});

describe("first sentence of a reply", () => {
  test("cuts at Chinese or English sentence punctuation and at 60 characters", () => {
    expect(firstSentenceOf("好的，已接下。预计四十分钟交。")).toBe(
      "好的，已接下。",
    );
    expect(firstSentenceOf("  Done! Next I will check C.")).toBe("Done!");
    expect(firstSentenceOf("Version 3.5 is out. More later")).toBe(
      "Version 3.5 is out.",
    );
    expect(firstSentenceOf("第一行没有标点\n第二行")).toBe("第一行没有标点");
    expect(firstSentenceOf("字".repeat(80))).toBe("字".repeat(60));
    expect(firstSentenceOf("   \n ")).toBeUndefined();
  });
});

/**
 * A group's followed card hangs on the viewer × coworker group thread (`group_bot_threads`), never on
 * the channel: the channel carries every Bot's answers to every member, and only the one thread is
 * this coworker's conversation with this person.
 */
describe("group", () => {
  const profileStore = createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  );
  const threadIdentity = createThreadIdentity("test-deployment");
  const channelStore = createChannelStore(
    database,
    profileStore,
    threadIdentity,
  );
  const prefix = `dl-group-${suite}`;
  const createdAgents: string[] = [];
  const createdChannels: string[] = [];

  afterAll(async () => {
    await runAsTenant("platform", async () => {
      await database.delete(workItems).where(like(workItems.key, `${prefix}%`));
      for (const id of createdChannels) {
        await database
          .delete(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.channelId, id));
        await database.delete(channels).where(eq(channels.id, id));
      }
      if (createdAgents.length) {
        await database
          .delete(agentProfiles)
          .where(inArray(agentProfiles.agentId, createdAgents));
        await database.delete(agents).where(inArray(agents.id, createdAgents));
      }
    });
  });

  test("group: tracked card lives on the viewer×employee group thread, other group messages do not attach", async () => {
    const ownerId = await tenant("group");
    const owner: AgentActor = { id: ownerId, role: "user" };
    await runAsTenant(ownerId, async () => {
      const make = async (name: string) => {
        const profile = await profileStore.create(owner, {
          name,
          title: "Tester",
          roleDescription: "Answer briefly.",
          visibility: "private",
        });
        createdAgents.push(profile.id);
        return profile.id;
      };
      const ada = await make("Ada");
      const grace = await make("Grace");
      const channel = await channelStore.create(owner, [ada, grace]);
      createdChannels.push(channel.id);

      const calls: Parameters<TurnRunner>[0][] = [];
      let accept = false;
      let asked = "";
      let ask = false;
      let breakClose = false;
      const conversations = createGroupConversations({
        store: createGroupStore(database, () => threadIdentity.mint()),
        queue: createWorkQueue(database),
        owner: `${prefix}-replica`,
        roster: async (ownerUserId, channelId) => {
          const actor: AgentActor = { id: ownerUserId, role: "user" };
          const found = await channelStore.get(actor, channelId);
          if (!found || found.agentIds.length < 2) return null;
          const bots = [];
          for (const agentId of found.agentIds) {
            const profile = await profileStore.get(actor, agentId);
            if (profile) bots.push({ id: agentId, name: profile.name });
          }
          return bots;
        },
        runTurn: async (input) => {
          calls.push(input);
          if (accept && input.agentId === ada) {
            // `accept_task` (Task 3) in Ada's turn: no thread named, so the card's own record says
            // which thread it is -- and for a group card that must be the group thread.
            const card = await cardOfRun(ownerId, input.runId ?? "");
            if (!card) throw new Error("Ada's turn opened no card");
            await delivery.markTracked(ownerId, card.id, `agent:${ada}`);
          }
          if (ask && input.agentId === ada)
            // `ask_person` in a later round on Ada's card: the question names this round's run.
            asked = await askPerson(
              ownerId,
              ada,
              input.threadId ?? "",
              input.runId ?? "",
              "group",
            );
          return {
            replyText:
              input.agentId === ada ? "核对中。还差 C 家。" : "我来看看。",
          };
        },
        caps: { maxDepth: 0, maxPerRun: 2 },
        mayAddress: async () => false,
        auditStore: { insert: async () => undefined },
        progressEveryMs: 0,
        // As the deployment wires it: a question a turn left open parks its card after the close.
        board: {
          ...parkingBoard,
          finished: async (input) => {
            if (breakClose) throw new Error("看板写不进去");
            await parkingBoard.finished(input);
          },
        },
        delivery,
      });
      const drain = async () => {
        for (let i = 0; i < 10 && (await conversations.sweep()); i++) {}
      };
      const usedBefore = await tasksUsed(ownerId);

      accept = true;
      await conversations.send(ownerId, channel.id, {
        id: `${prefix}-m1`,
        text: "@Ada 核对三家供应商的发票",
      });
      await drain();
      accept = false;

      const [adaCard] = await cardsOf(ownerId, eq(tasks.executorAgentId, ada));
      if (!adaCard) throw new Error("no card for Ada");
      const adaThread = calls[0]?.threadId;
      expect(adaCard.tracked).toBe(true);
      expect(adaCard.threadRef).toBe(adaThread ?? "missing");
      expect(adaCard.threadRef).not.toBe(channel.id);
      expect(adaCard.status).toBe("running");

      await conversations.send(ownerId, channel.id, {
        id: `${prefix}-m2`,
        text: "@Ada 进度怎么样？",
      });
      await conversations.send(ownerId, channel.id, {
        id: `${prefix}-m3`,
        text: "@Grace 帮我看看这份合同",
      });
      await drain();

      const adaCards = await cardsOf(ownerId, eq(tasks.executorAgentId, ada));
      expect(adaCards).toHaveLength(1);
      expect(adaCards[0]?.status).toBe("running");
      // The follow-up ran on Ada's group thread, its runner card suppressed: the tracked card is it.
      const followUp = calls.find(
        (call) => call.agentId === ada && call !== calls[0],
      );
      expect(followUp?.threadId).toBe(adaThread);
      expect(followUp?.cardOwnedByCaller).toBe(true);
      const lines = await eventsOf(ownerId, adaCard.id);
      expect(lines.map((line) => line.kind)).toEqual([
        "dispatched",
        "progress",
        "run_ended",
        "progress",
        "run_ended",
      ]);
      expect(lines[3]?.detail).toEqual({
        runId: followUp?.runId,
        text: "核对中。",
      });

      // Grace's message is her own work on her own thread: a card of its own, untracked.
      const graceCards = await cardsOf(
        ownerId,
        eq(tasks.executorAgentId, grace),
      );
      expect(graceCards).toHaveLength(1);
      expect(graceCards[0]?.tracked).toBe(false);
      expect(graceCards[0]?.status).toBe("awaiting_review");
      // Ada's card once, Grace's once; the follow-up on Ada's card charged nothing.
      expect(await tasksUsed(ownerId)).toBe(usedBefore + 2);

      // A later round on Ada's card stops to ask the person: the card waits on them.
      ask = true;
      await conversations.send(ownerId, channel.id, {
        id: `${prefix}-m4`,
        text: "@Ada 发出去吧",
      });
      await drain();
      ask = false;
      const parked = (
        await cardsOf(ownerId, eq(tasks.executorAgentId, ada))
      )[0];
      expect(parked?.id).toBe(adaCard.id);
      expect(parked?.status).toBe("needs_action");
      expect(parked?.pendingApprovalId).toBe(asked);
      expect(parked?.activeRunRef).toBeNull();
      await runAsTenant(ownerId, () =>
        database
          .delete(workItems)
          .where(
            and(
              eq(workItems.kind, "person.question"),
              eq(workItems.key, asked),
            ),
          ),
      );

      // A board close that throws: the round on Ada's card still ends there.
      breakClose = true;
      const quiet = spyOn(console, "error").mockImplementation(() => {});
      try {
        await conversations.send(ownerId, channel.id, {
          id: `${prefix}-m5`,
          text: "@Ada 还差几家？",
        });
        await drain();
      } finally {
        quiet.mockRestore();
        breakClose = false;
      }
      const broken = calls.at(-1);
      expect(broken?.agentId).toBe(ada);
      const brokenLines = (await eventsOf(ownerId, adaCard.id)).filter(
        (line) => line.detail.runId === broken?.runId,
      );
      expect(brokenLines.map((line) => line.kind)).toEqual([
        "progress",
        "run_ended",
      ]);
      expect(
        (await cardsOf(ownerId, eq(tasks.id, adaCard.id)))[0]?.activeRunRef,
      ).toBeNull();
    });
  });

  test("group: a round that cannot be hung on the followed card says so and runs on a card of its own", async () => {
    const ownerId = await tenant("group-hang");
    const owner: AgentActor = { id: ownerId, role: "user" };
    await runAsTenant(ownerId, async () => {
      const make = async (name: string) => {
        const profile = await profileStore.create(owner, {
          name,
          title: "Tester",
          roleDescription: "Answer briefly.",
          visibility: "private",
        });
        createdAgents.push(profile.id);
        return profile.id;
      };
      const ada = await make("Ada");
      const grace = await make("Grace");
      const channel = await channelStore.create(owner, [ada, grace]);
      createdChannels.push(channel.id);
      const calls: Parameters<TurnRunner>[0][] = [];
      let breakLookup = false;
      let breakAttach = false;
      const conversations = createGroupConversations({
        store: createGroupStore(database, () => threadIdentity.mint()),
        queue: createWorkQueue(database),
        owner: `${prefix}-hang-replica`,
        roster: async () => [
          { id: ada, name: "Ada" },
          { id: grace, name: "Grace" },
        ],
        runTurn: async (input) => {
          calls.push(input);
          return { replyText: "在做。" };
        },
        caps: { maxDepth: 0, maxPerRun: 2 },
        mayAddress: async () => false,
        auditStore: { insert: async () => undefined },
        progressEveryMs: 0,
        board: parkingBoard,
        delivery: {
          ...delivery,
          openTrackedCard: (...args) =>
            breakLookup
              ? Promise.reject(new Error("在跟卡查不出来"))
              : delivery.openTrackedCard(...args),
          attachRun: (...args) =>
            breakAttach
              ? Promise.reject(new Error("挂不上卡"))
              : delivery.attachRun(...args),
        },
      });
      const drain = async () => {
        for (let i = 0; i < 10 && (await conversations.sweep()); i++) {}
      };
      // Ada's card, followed on her group thread with this person.
      await conversations.send(ownerId, channel.id, {
        id: `${prefix}-h1`,
        text: "@Ada 核对三家供应商的发票",
      });
      await drain();
      const [adaCard] = await cardsOf(ownerId, eq(tasks.executorAgentId, ada));
      if (!adaCard) throw new Error("no card for Ada");
      await delivery.markTracked(ownerId, adaCard.id, `user:${ownerId}`);

      const logged: string[] = [];
      const quiet = spyOn(console, "error").mockImplementation(
        (line: unknown) => {
          logged.push(String(line));
        },
      );
      try {
        breakAttach = true;
        await conversations.send(ownerId, channel.id, {
          id: `${prefix}-h2`,
          text: "@Ada 进度怎么样？",
        });
        await drain();
        breakAttach = false;
        breakLookup = true;
        await conversations.send(ownerId, channel.id, {
          id: `${prefix}-h3`,
          text: "@Ada 还差几家？",
        });
        await drain();
      } finally {
        quiet.mockRestore();
        breakAttach = false;
        breakLookup = false;
      }
      const types = logged.map(
        (line) => (JSON.parse(line) as { type?: string }).type,
      );
      expect(types).toContain("group-turn-attach-failed");
      expect(types).toContain("group-turn-tracked-card-lookup-failed");

      // Neither round claimed the followed card: each was filed on a card of its own, under its run.
      const [attachFailed, lookupFailed] = calls.slice(-2);
      expect(attachFailed).toBeDefined();
      expect(lookupFailed).toBeDefined();
      const cards = await cardsOf(ownerId, eq(tasks.executorAgentId, ada));
      expect(cards).toHaveLength(3);
      for (const round of [attachFailed, lookupFailed]) {
        const own = cards.find((card) => card.runRef === round?.runId);
        expect(own).toBeDefined();
        expect(own?.tracked).toBe(false);
        expect(round?.cardOwnedByCaller).toBe(true);
      }
      // The followed card is as it was: no round named on it, no line from either round.
      const followed = cards.find((card) => card.id === adaCard.id);
      expect(followed).toBeDefined();
      expect(followed?.activeRunRef).toBeNull();
      expect(
        (await eventsOf(ownerId, adaCard.id)).map((line) => line.kind),
      ).toEqual(["dispatched"]);
    });
  });
});

afterAll(async () => {
  for (const id of tenants) {
    await runAsTenant(id, async () => {
      await database
        .delete(threadRunEvents)
        .where(
          inArray(
            threadRunEvents.threadId,
            database
              .select({ id: threads.id })
              .from(threads)
              .where(eq(threads.tenantId, id)),
          ),
        );
      await database
        .delete(threadRuns)
        .where(
          inArray(
            threadRuns.threadId,
            database
              .select({ id: threads.id })
              .from(threads)
              .where(eq(threads.tenantId, id)),
          ),
        );
      await database.delete(threads).where(eq(threads.tenantId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
    });
  }
  /*
   * The queue items these people's turns left behind -- above all an approval's `approval.resume`,
   * which outlives the approval it names. Left in a shared database they are claimed ahead of a later
   * suite's own, run by run (`tests/tasks.integration.test.ts` gives its resume ten tries).
   */
  await runAsTenant("platform", () =>
    database.delete(workItems).where(inArray(workItems.tenantId, tenants)),
  );
  // `task_events` is append-only for the application role; its rows stay, under tenants nobody has.
  await runAsTenant("platform", () =>
    database.delete(users).where(inArray(users.id, tenants)),
  );
  await database.$client.close();
});
