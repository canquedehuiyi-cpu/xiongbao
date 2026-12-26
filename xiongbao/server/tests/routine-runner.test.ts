import { beforeEach, describe, expect, test } from "bun:test";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { BotPausedError } from "../src/agents/lifecycle";
import type { AgentActor } from "../src/agents/profile-types";
import type {
  AgentChannel,
  ChannelActivity,
  ChannelStore,
} from "../src/channels/routes";
import {
  MODEL_NOT_CONNECTED_MESSAGE,
  ModelNotConnectedError,
} from "../src/models/model-not-connected";
import { QuotaExceeded } from "../src/quota/limits";
import {
  createRoutineRunner,
  STILL_WAITING_REASON,
  type WaitingFiring,
} from "../src/routines/runner";
import type {
  RoutineRunContext,
  RoutineRunOutcome,
  RoutineStore,
} from "../src/routines/store";
import type { TaskProjector } from "../src/tasks/projector";
import { VOIDED_REASON } from "../src/tenant/voided";
import { WAIT_AT_MOST_MS } from "../src/threads/one-at-a-time";

/**
 * A routine's turn with nobody's browser open, asserted without a database and without a model.
 *
 * The runner is the one place a headless firing does what a browser normally does — record the
 * reply as channel activity — so what is under test is the sequence and the counts: exactly one
 * activity per successful turn, exactly one run row closed, and the fatigue rule speaking once and
 * then shutting up. `runTurn` is injected, which is why nothing here dials a model, and the store
 * halves are recording stubs, which is why nothing here needs Postgres.
 *
 * The person-facing half of RoutineStore throws on contact: the runner acts as the owner but is not
 * the owner asking a question, and reaching for `create` or `listFor` from here would be a bug that
 * a test asserting only outcomes would not see.
 */

const OWNER: AgentActor = { id: "user_owner", role: "user" };

const CONTEXT: RoutineRunContext = {
  routineId: "routine_1",
  ownerUserId: "user_owner",
  // The routine's own stamp: its owner's, which is the only one the runner will act as (G01-C).
  tenantId: "user_owner",
  agentId: "bot_helper",
  channelId: "channel_1",
  instruction: "Post the standup summary.",
};

const CHANNEL: AgentChannel = {
  id: "channel_1",
  name: "Standup",
  agentIds: ["bot_helper"],
  threadId: "thread_owner_channel_1",
  active: true,
  // Nobody has said anything here yet: the runner is about to.
  lastMessageAt: null,
};

const RUN_ID = "routine_run_1";

type Recorded = {
  finished: { runId: string; status: RoutineRunOutcome; error?: string }[];
  activity: {
    actor: AgentActor;
    channelId: string;
    activity: ChannelActivity;
  }[];
  enabled: { ownerUserId: string; id: string; enabled: boolean }[];
  turns: Parameters<TurnRunner>[0][];
  /** What the firing told the task board (ticket 020), in the order it said it. */
  board: { opened: Record<string, unknown>[]; finished: string[] };
  /** Each busy signal, with how many run rows had been closed when it was sent. */
  busy: { threadId: string; busy: boolean; finishedBefore: number }[];
};

/**
 * Every `finished` call in full, and how many switch-offs had happened when it was made (spec C3).
 *
 * Kept beside `Recorded` rather than inside it, so the assertions that compare `recorded` whole keep
 * meaning exactly what they meant before the breaker reached the card.
 */
type Close = {
  input: Parameters<TaskProjector["finished"]>[0];
  switchedOffBefore: number;
};

function recordingBoard(
  recorded: Recorded,
  closes: Close[] = [],
): Pick<TaskProjector, "opened" | "finished"> {
  return {
    async opened(input) {
      recorded.board.opened.push(input as unknown as Record<string, unknown>);
      return "task_from_routine";
    },
    async finished(input) {
      recorded.board.finished.push(input.failed ? "failed" : "review");
      closes.push({ input, switchedOffBefore: recorded.enabled.length });
    },
  };
}

function unreachable(method: string): never {
  throw new Error(`the runner must not call ${method}`);
}

function harness(options: {
  context?: RoutineRunContext | null;
  channel?: AgentChannel | null;
  failures?: number;
  runTurn?: TurnRunner;
  recordActivity?: () => Promise<void>;
  /** The month's ceiling already spent (ticket 022): the firing must not dial the model at all. */
  overQuota?: boolean;
  /** The fatigue count cannot be read (spec C3: the card must still close). */
  failuresError?: Error;
  /** The switch-off cannot be written (spec C3: the card must not claim it happened). */
  setEnabledError?: Error;
  signalBusy?: () => Promise<void>;
  /** F03：这位内置员工没有模型可调（部署没密钥、没绑定）。 */
  noModel?: boolean;
  /** 额度被问了几次，记在这里。 */
  quotaAsked?: { count: number };
  /** 这条例行任务之前的运行记录（新的在前，不含这一次）。 */
  previousRuns?: { status: string; error: string | null }[];
  /** 这一次是怎么起的：排期、人点「立即运行」、事件触发。 */
  source?: "schedule" | "run_now" | "trigger";
  /** How the runner reads the owner's real role (交付前审计 F12); the channel is read as this actor. */
  actorFor?: (userId: string) => Promise<AgentActor>;
  expectedActor?: AgentActor;
  conversation?: Parameters<typeof createRoutineRunner>[0]["conversation"];
  /** Whether the owner's account is disabled, or was since this firing was due. */
  accessRevokedOf?: (userId: string) => Promise<boolean>;
}) {
  const closes: Close[] = [];
  const recorded: Recorded = {
    finished: [],
    activity: [],
    enabled: [],
    turns: [],
    board: { opened: [], finished: [] },
    busy: [],
  };

  const routineStore: RoutineStore = {
    create: () => unreachable("create"),
    conversationFor: () => unreachable("conversationFor"),
    linkGoal: () => unreachable("linkGoal"),
    startManualRun: () => unreachable("startManualRun"),
    async listRuns(ownerUserId, id) {
      expect(ownerUserId).toBe(CONTEXT.ownerUserId);
      expect(id).toBe(CONTEXT.routineId);
      const at = new Date();
      return [
        {
          id: RUN_ID,
          status: null,
          error: null,
          source: options.source ?? "schedule",
        },
        ...(options.previousRuns ?? []).map((run, index) => ({
          ...run,
          id: `${RUN_ID}-before-${index}`,
          source: "schedule",
        })),
      ].map((run) => ({
        ...run,
        startedAt: at,
        finishedAt: null,
      })) as never;
    },
    routineForFiring: () => unreachable("routineForFiring"),
    reapAbandonedRuns: () => unreachable("reapAbandonedRuns"),
    recordSweep: () => unreachable("recordSweep"),
    lastSweptAt: () => unreachable("lastSweptAt"),
    markUnschedulable: () => unreachable("markUnschedulable"),
    listFor: () => unreachable("listFor"),
    update: () => unreachable("update"),
    remove: () => unreachable("remove"),
    dueRoutines: () => unreachable("dueRoutines"),
    advanceNextRun: () => unreachable("advanceNextRun"),
    insertRun: () => unreachable("insertRun"),

    async runContext(runId) {
      expect(runId).toBe(RUN_ID);
      return options.context === undefined ? CONTEXT : options.context;
    },
    async finishRun(runId, status, error) {
      recorded.finished.push({ runId, status, error });
    },
    async consecutiveFailures(routineId) {
      expect(routineId).toBe(CONTEXT.routineId);
      // Read AFTER the failure is on the row, or the tenth failure reads as the ninth: hoisting
      // this read above `finishRun` in the runner would keep every other assertion here green.
      expect(recorded.finished).toHaveLength(1);
      expect(recorded.finished[0]).toMatchObject({
        runId: RUN_ID,
        status: "failed",
      });
      if (options.failuresError) throw options.failuresError;
      return options.failures ?? 0;
    },
    async setEnabled(ownerUserId, id, enabled) {
      if (options.setEnabledError) throw options.setEnabledError;
      recorded.enabled.push({ ownerUserId, id, enabled });
    },
  };

  const channelStore: ChannelStore = {
    create: () => unreachable("channels.create"),
    list: () => unreachable("channels.list"),
    setPinned: () => unreachable("channels.setPinned"),
    markRead: () => unreachable("channels.markRead"),
    rename: () => unreachable("channels.rename"),
    softDelete: () => unreachable("channels.softDelete"),
    direct: () => unreachable("channels.direct"),
    forAutomation: () => unreachable("channels.forAutomation"),
    forImThread: () => unreachable("channels.forImThread"),
    imThreadAgent: () => unreachable("channels.imThreadAgent"),
    signalChannelBusy: () => unreachable("channels.signalChannelBusy"),
    signalWork: () => unreachable("channels.signalWork"),
    workIn: () => unreachable("channels.workIn"),

    async get(actor, channelId) {
      expect(actor).toEqual(options.expectedActor ?? OWNER);
      expect(channelId).toBe(CONTEXT.channelId);
      return options.channel === undefined ? CHANNEL : options.channel;
    },
    async recordActivity(actor, channelId, activity) {
      recorded.activity.push({ actor, channelId, activity });
      if (options.recordActivity) await options.recordActivity();
    },
    async signalBusy(threadId, busy) {
      recorded.busy.push({
        threadId,
        busy,
        finishedBefore: recorded.finished.length,
      });
      if (options.signalBusy) await options.signalBusy();
    },
  };

  const runTurn: TurnRunner = async (input) => {
    recorded.turns.push(input);
    if (options.runTurn) return await options.runTurn(input);
    return { replyText: "Three people are blocked." };
  };

  return {
    recorded,
    closes,
    runner: createRoutineRunner({
      routineStore,
      channelStore,
      runTurn,
      board: recordingBoard(recorded, closes),
      modelNotConnected: async (agentId) => {
        expect(agentId).toBe(CONTEXT.agentId);
        return options.noModel ? new ModelNotConnectedError() : null;
      },
      quota: {
        async assertCapacity() {
          if (options.quotaAsked) options.quotaAsked.count += 1;
          if (options.overQuota) {
            throw new QuotaExceeded("tasksPerMonth", 50, 50, "Free");
          }
        },
      } as unknown as Parameters<typeof createRoutineRunner>[0]["quota"],
      ...(options.actorFor ? { actorFor: options.actorFor } : {}),
      ...(options.conversation ? { conversation: options.conversation } : {}),
      ...(options.accessRevokedOf
        ? { accessRevokedOf: options.accessRevokedOf }
        : {}),
    }),
  };
}

const throwingTurn: TurnRunner = async () => {
  throw new Error("the model refused");
};

describe("createRoutineRunner", () => {
  test("runs the owner's thread and records the reply exactly once", async () => {
    const { runner, recorded } = harness({});

    await runner.run(RUN_ID);

    expect(recorded.turns).toEqual([
      {
        ownerUserId: CONTEXT.ownerUserId,
        // Carried so the turn's audit rows say a routine ran this, not that the owner did.
        routineId: CONTEXT.routineId,
        agentId: CONTEXT.agentId,
        threadId: CHANNEL.threadId,
        instruction: CONTEXT.instruction,
        // The turn's own id, minted before it starts: the conversation is held under it.
        runId: expect.any(String),
        // The card's own key, so the model this turn ran on is read back onto that card (story H4).
        runRef: RUN_ID,
        // The firing opened this run's card above, so it tells the runner not to file a second one
        // (and not to charge the month twice) — audit N10, ticket WP-1.2.
        cardOwnedByCaller: true,
      },
    ]);
    // The count, not merely that one happened: a second record would ring a second unread dot.
    expect(recorded.activity).toHaveLength(1);
    expect(recorded.activity[0]?.actor).toEqual(OWNER);
    expect(recorded.activity[0]?.channelId).toBe(CONTEXT.channelId);
    expect(recorded.activity[0]?.activity.text).toBe(
      "Three people are blocked.",
    );
    expect(recorded.activity[0]?.activity.agentId).toBe(CONTEXT.agentId);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "succeeded", error: undefined },
    ]);
    expect(recorded.enabled).toEqual([]);
  });

  test("records a thrown turn as a failure carrying its message", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 1,
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: "the model refused" },
    ]);
  });

  test("a turn its person stopped half-way is recorded as a failure, and its half reply is not said", async () => {
    const { runner, recorded } = harness({
      runTurn: async () => ({ replyText: "先看了第一段", stopped: true }),
      failures: 2,
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: RUN_ENDED_EARLY },
    ]);
    expect(recorded.activity).toEqual([]);
  });

  test("says so once on the first failure after a success", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 1,
    });

    await runner.run(RUN_ID);

    expect(recorded.activity).toHaveLength(1);
    expect(recorded.activity[0]?.activity.text).toBe(
      "This routine failed: the model refused",
    );
    expect(recorded.activity[0]?.activity.agentId).toBe(CONTEXT.agentId);
    expect(recorded.enabled).toEqual([]);
  });

  test("says nothing on the second consecutive failure", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 2,
    });

    await runner.run(RUN_ID);

    expect(recorded.activity).toEqual([]);
    expect(recorded.enabled).toEqual([]);
    expect(recorded.finished).toHaveLength(1);
  });

  test("switches the routine off after ten consecutive failures", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 10,
    });

    await runner.run(RUN_ID);

    expect(recorded.enabled).toEqual([
      {
        ownerUserId: CONTEXT.ownerUserId,
        id: CONTEXT.routineId,
        enabled: false,
      },
    ]);
    expect(recorded.activity).toHaveLength(1);
    expect(recorded.activity[0]?.activity.text).toBe(
      "This routine has failed ten times in a row, so I have switched it off. Ask me to turn it back on when whatever it needs is working.",
    );
  });

  test("skips a firing whose channel is gone without running a turn", async () => {
    const { runner, recorded } = harness({ channel: null });

    await runner.run(RUN_ID);

    expect(recorded.turns).toEqual([]);
    expect(recorded.activity).toEqual([]);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: "the channel is gone" },
    ]);
  });

  /** Somebody who is out cannot see a shared group either: the reason is the account, not the channel. */
  test("the owner's account is disabled: the firing is void, though the channel cannot be found", async () => {
    const { runner, recorded } = harness({
      channel: null,
      accessRevokedOf: async () => true,
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: VOIDED_REASON },
    ]);
    expect(recorded.turns).toEqual([]);
  });

  test("the owner's account is disabled under the turn: void, not a failure, and nothing for the fatigue rule", async () => {
    let out = false;
    const { runner, recorded, closes } = harness({
      failures: 10,
      accessRevokedOf: async () => out,
      runTurn: async () => {
        out = true;
        throw new Error("The headless turn was cancelled.");
      },
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: VOIDED_REASON },
    ]);
    expect(recorded.enabled).toEqual([]);
    expect(recorded.activity).toEqual([]);
    expect(closes.map(({ input }) => input)).toEqual([
      expect.objectContaining({
        runRef: RUN_ID,
        failed: true,
        voided: "begun",
      }),
    ]);
  });

  test("refused at the door as its owner's account was disabled: void, and given back to the month", async () => {
    let out = false;
    const { runner, recorded, closes } = harness({
      accessRevokedOf: async () => out,
      runTurn: async () => {
        out = true;
        throw new BotPausedError(VOIDED_REASON);
      },
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: VOIDED_REASON },
    ]);
    expect(closes.map(({ input }) => input.voided)).toEqual(["not begun"]);
  });

  test("does nothing at all for a run row that is gone", async () => {
    const { runner, recorded } = harness({ context: null });

    await runner.run(RUN_ID);

    expect(recorded).toEqual({
      finished: [],
      activity: [],
      enabled: [],
      turns: [],
      board: { opened: [], finished: [] },
      busy: [],
    });
  });

  // Audit M2: the internal endpoint takes a run id and nothing else, so a finished id presented
  // again must not fire the routine again.
  test.each(["succeeded", "failed", "skipped", "waiting"] as const)(
    "never runs again a run row already closed as %p",
    async (status) => {
      const { runner, recorded } = harness({
        context: { ...CONTEXT, status },
      });

      await runner.run(RUN_ID);
      await runner.run(RUN_ID);

      expect(recorded).toEqual({
        finished: [],
        activity: [],
        enabled: [],
        turns: [],
        board: { opened: [], finished: [] },
        busy: [],
      });
    },
  );

  test("runs a run row that is still open", async () => {
    const { runner, recorded } = harness({
      context: { ...CONTEXT, status: null },
    });

    await runner.run(RUN_ID);

    expect(recorded.turns).toHaveLength(1);
    expect(recorded.finished).toEqual([{ runId: RUN_ID, status: "succeeded" }]);
  });

  test("keeps a succeeded run recorded when the channel cannot be written to", async () => {
    const { runner, recorded } = harness({
      recordActivity: async () => {
        throw new Error("that channel is gone");
      },
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "succeeded", error: undefined },
    ]);
  });

  test("keeps a failed run recorded when the notification cannot be posted", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 1,
      recordActivity: async () => {
        throw new Error("that channel is gone");
      },
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: "the model refused" },
    ]);
  });

  test("truncates a failure reason at the code-point cap without splitting an emoji", async () => {
    // 170 code points: an ASCII run long enough to push the cut (at code point 159) into the
    // middle of the run of astral emoji that follows, so the cut has to land between code points,
    // never inside one of their surrogate pairs.
    const longReason = `${"a".repeat(150)}${"\u{1F600}".repeat(20)}`;
    const { runner, recorded } = harness({
      runTurn: async () => {
        throw new Error(longReason);
      },
      failures: 1,
    });

    await runner.run(RUN_ID);

    expect(recorded.activity).toHaveLength(1);
    const posted = recorded.activity[0]?.activity.text ?? "";
    expect(posted.startsWith("This routine failed: ")).toBe(true);
    const reasonPart = posted.slice("This routine failed: ".length);

    // Capped at MAX_NOTIFIED_REASON (160) code points: 159 kept, plus the implementation's own
    // ellipsis character — read runner.ts's `shorten` rather than assume a format here.
    expect(Array.from(reasonPart)).toHaveLength(160);
    expect(reasonPart).toBe(`${"a".repeat(150)}${"\u{1F600}".repeat(9)}…`);

    // The cut is measured in code points, not UTF-16 units, so no emoji is split into a lone
    // surrogate: the string stays well-formed and a code-point split round-trips cleanly.
    expect(reasonPart.isWellFormed()).toBe(true);
    expect(Array.from(reasonPart).join("")).toBe(reasonPart);
  });

  test("posts a thrown non-Error value with String(error)", async () => {
    const { runner, recorded } = harness({
      runTurn: async () => {
        throw "not an Error object";
      },
      failures: 1,
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: "not an Error object" },
    ]);
    expect(recorded.activity).toHaveLength(1);
    expect(recorded.activity[0]?.activity.text).toBe(
      "This routine failed: not an Error object",
    );
  });
  /*
   * The conversation reads "a routine is running" from the open run row, so the signal that says
   * it is over has to come after the row is closed. Sent before, the event would still list the
   * routine and the row would stay on screen until something else happened in the conversation.
   */
  test("shows the conversation working while it fires, and clears it after the run is closed", async () => {
    const { runner, recorded } = harness({});

    await runner.run(RUN_ID);

    expect(recorded.busy).toEqual([
      { threadId: CHANNEL.threadId, busy: true, finishedBefore: 0 },
      { threadId: CHANNEL.threadId, busy: false, finishedBefore: 1 },
    ]);
  });

  test("clears the working signal when the turn fails", async () => {
    const { runner, recorded } = harness({
      runTurn: throwingTurn,
      failures: 2,
    });

    await runner.run(RUN_ID);

    expect(recorded.busy.map((signal) => signal.busy)).toEqual([true, false]);
    expect(recorded.busy.at(-1)?.finishedBefore).toBe(1);
  });

  test("still runs and records the firing when the working signal cannot be sent", async () => {
    const { runner, recorded } = harness({
      signalBusy: async () => {
        throw new Error("the socket is down");
      },
    });

    await runner.run(RUN_ID);

    expect(recorded.turns).toHaveLength(1);
    expect(recorded.finished).toEqual([{ runId: RUN_ID, status: "succeeded" }]);
  });

  test("signals nothing for a firing that never runs", async () => {
    const { runner, recorded } = harness({ channel: null });

    await runner.run(RUN_ID);

    expect(recorded.busy).toEqual([]);
  });
});

/**
 * Ticket 020 (spec C2/C3): a firing nobody watched still leaves a card.
 *
 * Before this, the board only ever saw a person's turn — `postgres-runner` was the projector's sole
 * caller — so the work a coworker did at 03:00 existed only in a run row nobody opens. What is under
 * test here is the pairing: exactly one card per firing, closed by the same run ref it was opened
 * with, and no card at all when the ceiling meant the firing never happened.
 */
describe("the board a headless firing leaves", () => {
  test("opens one card for the coworker and files it back under the same run", async () => {
    const { runner, recorded } = harness({});

    await runner.run(RUN_ID);

    expect(recorded.board.opened).toEqual([
      {
        tenantId: CONTEXT.tenantId,
        title: "Post the standup summary.",
        executorAgentId: "bot_helper",
        source: "routine",
        // Story C2: the 自主工作 lane's sub-label (例行) reads this, not the lane.
        triggerSource: "routine",
        channelRef: "channel_1",
        runRef: RUN_ID,
        deviceId: null,
      },
    ]);
    // The review lane, because a reply is something to look at rather than a done deal.
    expect(recorded.board.finished).toEqual(["review"]);
  });

  test("a firing that failed closes its card as failed", async () => {
    const { runner, recorded } = harness({ runTurn: throwingTurn });

    await runner.run(RUN_ID);

    expect(recorded.board.opened).toHaveLength(1);
    expect(recorded.board.finished).toEqual(["failed"]);
  });

  test("over the month's ceiling there is no card, no turn, and no failure", async () => {
    const { runner, recorded } = harness({ overQuota: true });

    await runner.run(RUN_ID);

    expect(recorded.board.opened).toEqual([]);
    expect(recorded.turns).toEqual([]);
    /*
     * `skipped`, not `failed`: the fatigue rule switches a routine off after ten consecutive
     * failures, and a workspace that simply used its month would otherwise lose the routine for
     * being full. The reason is still said out loud, in the run row and in the channel.
     */
    expect(recorded.finished).toEqual([
      {
        runId: RUN_ID,
        status: "skipped",
        error:
          "The Free plan allows 50 tasks per month; this workspace is using 50.",
      },
    ]);
    expect(recorded.activity).toHaveLength(1);
  });

  test("F03 审查后修复：没有模型可调时不问额度、不开卡、不跑，记 skipped 并在对话里说「还没接入模型」", async () => {
    const quotaAsked = { count: 0 };
    const { runner, recorded } = harness({ noModel: true, quotaAsked });

    await runner.run(RUN_ID);

    expect(quotaAsked.count).toBe(0);
    expect(recorded.board.opened).toEqual([]);
    expect(recorded.turns).toEqual([]);
    // skipped，不是 failed：没接模型不是例行任务坏了，不该累积到十次被自动停用。
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: MODEL_NOT_CONNECTED_MESSAGE },
    ]);
    expect(recorded.activity.map((entry) => entry.activity.text)).toEqual([
      MODEL_NOT_CONNECTED_MESSAGE,
    ]);
  });

  test("F03 复核：上一次已因没接模型跳过并说过，这一次只记 skipped，不在对话里再说一遍", async () => {
    const { runner, recorded } = harness({
      noModel: true,
      previousRuns: [{ status: "skipped", error: MODEL_NOT_CONNECTED_MESSAGE }],
    });

    await runner.run(RUN_ID);

    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: MODEL_NOT_CONNECTED_MESSAGE },
    ]);
    expect(recorded.activity).toEqual([]);
  });

  test("F03 复核：人点「立即运行」时，上一次说过也照样告诉他为什么没跑", async () => {
    const { runner, recorded } = harness({
      noModel: true,
      source: "run_now",
      previousRuns: [{ status: "skipped", error: MODEL_NOT_CONNECTED_MESSAGE }],
    });

    await runner.run(RUN_ID);

    expect(recorded.activity.map((entry) => entry.activity.text)).toEqual([
      MODEL_NOT_CONNECTED_MESSAGE,
    ]);
  });

  test("F03 复核：上一次是别的结果（跑成了、或别的原因跳过），没接模型时照常说一句", async () => {
    for (const previous of [
      { status: "succeeded", error: null },
      { status: "skipped", error: "The Free plan allows 50 tasks per month." },
    ]) {
      const { runner, recorded } = harness({
        noModel: true,
        previousRuns: [previous],
      });

      await runner.run(RUN_ID);

      expect(recorded.activity.map((entry) => entry.activity.text)).toEqual([
        MODEL_NOT_CONNECTED_MESSAGE,
      ]);
    }
  });

  test("a firing waiting on a person reviews, rather than pretending to be approved", async () => {
    const { runner, recorded } = harness({
      runTurn: async () => {
        throw new HeadlessToolSuspension("A tool is waiting for you.", {
          kind: "native_approval",
          requestId: "request-1",
        });
      },
    });

    await runner.run(RUN_ID);

    // No approval row exists for a headless suspension, so the card is not filed against one.
    expect(recorded.board.finished).toEqual(["review"]);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "waiting", error: "A tool is waiting for you." },
    ]);
  });
});

/**
 * Spec C3: the circuit breaker is visible on the card, not only in the channel.
 *
 * The tenth consecutive failure switches the routine off (threshold, switch-off and message are the
 * fatigue rule's, unchanged), and the card that firing opened closes `failed` exactly once, carrying a
 * `circuit_breaker` reference the board draws as 已熔断·已自动停用. Any other failure closes as a plain
 * failure, and a switch-off that did not happen is never drawn as one.
 */
describe("the circuit breaker on the card", () => {
  test("the tenth failure closes its card failed once, carrying the breaker, after the switch-off", async () => {
    const { runner, recorded, closes } = harness({
      runTurn: throwingTurn,
      failures: 10,
    });

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input).toEqual({
      tenantId: CONTEXT.tenantId,
      runRef: RUN_ID,
      failed: true,
      deliverableRef: {
        kind: "circuit_breaker",
        failures: 10,
        routineId: CONTEXT.routineId,
      },
    });
    // The badge says 已自动停用, so the routine is off before the card says so.
    expect(closes[0]?.switchedOffBefore).toBe(1);
    expect(recorded.board.finished).toEqual(["failed"]);
    expect(recorded.enabled).toEqual([
      {
        ownerUserId: CONTEXT.ownerUserId,
        id: CONTEXT.routineId,
        enabled: false,
      },
    ]);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: "the model refused" },
    ]);
    expect(recorded.activity.map((entry) => entry.activity.text)).toEqual([
      "This routine has failed ten times in a row, so I have switched it off. Ask me to turn it back on when whatever it needs is working.",
    ]);
  });

  test("a failure count past the limit still carries the count it was read at", async () => {
    const { runner, closes } = harness({ runTurn: throwingTurn, failures: 12 });

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input.deliverableRef).toEqual({
      kind: "circuit_breaker",
      failures: 12,
      routineId: CONTEXT.routineId,
    });
  });

  test("the ninth failure closes as a plain failure, with no breaker and no switch-off", async () => {
    const { runner, recorded, closes } = harness({
      runTurn: throwingTurn,
      failures: 9,
    });

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input).toEqual({
      tenantId: CONTEXT.tenantId,
      runRef: RUN_ID,
      failed: true,
    });
    expect(closes[0]?.input.deliverableRef).toBeUndefined();
    expect(recorded.enabled).toEqual([]);
    expect(recorded.activity).toEqual([]);
  });

  test("the first failure says so in the channel and carries no breaker", async () => {
    const { runner, recorded, closes } = harness({
      runTurn: throwingTurn,
      failures: 1,
    });

    await runner.run(RUN_ID);

    expect(closes.map((close) => close.input.deliverableRef)).toEqual([
      undefined,
    ]);
    expect(recorded.activity.map((entry) => entry.activity.text)).toEqual([
      "This routine failed: the model refused",
    ]);
  });

  test("a switch-off that could not be written is not drawn as one, and the card still closes failed", async () => {
    const { runner, recorded, closes } = harness({
      runTurn: throwingTurn,
      failures: 10,
      setEnabledError: new Error("routines table unavailable"),
    });

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input).toEqual({
      tenantId: CONTEXT.tenantId,
      runRef: RUN_ID,
      failed: true,
    });
    // Nor is the switch-off announced: the routine is still on.
    expect(recorded.activity).toEqual([]);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "failed", error: "the model refused" },
    ]);
  });

  test("an unreadable fatigue count still closes the card failed, once", async () => {
    const { runner, recorded, closes } = harness({
      runTurn: throwingTurn,
      failuresError: new Error("routine_runs unavailable"),
    });

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input).toEqual({
      tenantId: CONTEXT.tenantId,
      runRef: RUN_ID,
      failed: true,
    });
    expect(recorded.enabled).toEqual([]);
    expect(recorded.activity).toEqual([]);
  });

  test("a succeeded firing never carries a breaker", async () => {
    const { runner, closes } = harness({});

    await runner.run(RUN_ID);

    expect(closes).toHaveLength(1);
    expect(closes[0]?.input).toEqual({
      tenantId: CONTEXT.tenantId,
      runRef: RUN_ID,
      onlyUnsettled: true,
    });
  });
});

/*
 * 交付前审计 F12（2026-12-12）：管理员在部门受限的会话里建的定时任务，执行时被当成普通用户去取会话，
 * 取不到就记「the channel is gone」跳过。执行时要按属主的真实角色取会话；角色读不出来时按普通用户，
 * 不越权。
 */
describe("the owner's real role", () => {
  test("an administrator owner reads the channel as an administrator, and the turn runs", async () => {
    const admin: AgentActor = { id: OWNER.id, role: "admin" };
    const { runner, recorded } = harness({
      actorFor: async (userId) => ({ id: userId, role: "admin" }),
      expectedActor: admin,
    });
    await runner.run(RUN_ID);
    expect(recorded.turns).toHaveLength(1);
    expect(recorded.finished[0]?.status).toBe("succeeded");
  });

  test("when the role cannot be read, the owner is read as a plain user", async () => {
    const { runner, recorded } = harness({
      actorFor: async () => {
        throw new Error("roles table unreachable");
      },
    });
    await runner.run(RUN_ID);
    expect(recorded.turns).toHaveLength(1);
  });
});

describe("a firing whose conversation is in use", () => {
  const taken = () =>
    Object.assign(new Error("in use"), { name: "ThreadBusyError" });
  const kept: WaitingFiring[] = [];
  const conversation = (keeps: boolean, busy: () => boolean) => ({
    hold: async () => {
      if (busy()) throw taken();
      return { release: async () => undefined };
    },
    keep: async (firing: WaitingFiring) => {
      kept.push(firing);
      return keeps;
    },
  });
  beforeEach(() => {
    kept.length = 0;
  });

  test("is kept, with nothing opened, said, recorded or shown as working", async () => {
    const { runner, recorded } = harness({
      conversation: conversation(true, () => true),
    });
    await runner.run(RUN_ID);
    expect(kept).toEqual([
      expect.objectContaining({
        routineRunId: RUN_ID,
        routineId: CONTEXT.routineId,
        threadId: CHANNEL.threadId,
        carded: false,
      }),
    ]);
    expect(recorded).toEqual({
      finished: [],
      activity: [],
      enabled: [],
      turns: [],
      board: { opened: [], finished: [] },
      busy: [],
    });
  });

  test("is skipped when the one before it has not started yet", async () => {
    const { runner, recorded } = harness({
      conversation: conversation(false, () => true),
    });
    await runner.run(RUN_ID);
    expect(recorded.finished).toEqual([
      { runId: RUN_ID, status: "skipped", error: STILL_WAITING_REASON },
    ]);
    expect(recorded.activity).toEqual([]);
    expect(recorded.board.finished).toEqual([]);
  });

  test("a connection lost before it has its conversation leaves it waiting; after two hours it is raised", async () => {
    let refuse: () => Error = taken;
    const { runner, recorded } = harness({
      conversation: {
        hold: async () => {
          throw refuse();
        },
        keep: async (firing) => {
          kept.push(firing);
          return true;
        },
      },
    });
    await runner.run(RUN_ID);
    const [firing] = kept;
    if (!firing) throw new Error("not kept");
    refuse = () => new Error("connection lost");
    expect(await runner.attempt(firing, Date.now())).toEqual({ carded: false });
    expect(recorded.finished).toEqual([]);
    await expect(
      runner.attempt(firing, Date.now() - WAIT_AT_MOST_MS),
    ).rejects.toThrow("connection lost");
  });

  test("a person writes as it starts: the card stays and is closed if it does not run after all", async () => {
    const quotaAsked = { count: 0 };
    let refusals = 1;
    const options = {
      quotaAsked,
      context: { ...CONTEXT },
      conversation: conversation(true, () => false),
      runTurn: (async () => {
        if (refusals-- > 0) throw taken();
        return { replyText: "Three people are blocked." };
      }) as TurnRunner,
    };
    const { runner, recorded, closes } = harness(options);
    await runner.run(RUN_ID);
    expect(kept.map((firing) => firing.carded)).toEqual([true]);
    expect(recorded.finished).toEqual([]);
    expect(recorded.board).toEqual({
      opened: [expect.anything()],
      finished: [],
    });
    const [firing] = kept;
    if (!firing) throw new Error("not kept");

    // Paused before it is its turn: skipped, and the card it left open is closed with it.
    options.context.enabled = false;
    expect(await runner.attempt(firing, Date.now())).toBeUndefined();
    expect(recorded.finished.map((run) => run.status)).toEqual(["skipped"]);
    expect(closes.map(({ input }) => input)).toEqual([
      expect.objectContaining({
        runRef: RUN_ID,
        failed: true,
        onlyUnsettled: true,
      }),
    ]);

    // Not paused: it runs, on the same card, and the month is not asked again.
    options.context.enabled = true;
    recorded.finished.length = 0;
    expect(await runner.attempt(firing, Date.now())).toBeUndefined();
    expect(recorded.finished.map((run) => run.status)).toEqual(["succeeded"]);
    expect(recorded.board.finished).toEqual(["failed", "review"]);
    expect(quotaAsked.count).toBe(1);
  });
});
