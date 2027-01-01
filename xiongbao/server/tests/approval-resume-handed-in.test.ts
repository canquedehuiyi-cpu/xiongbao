import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import {
  EmptyTurnError,
  settle,
  type TurnRunner,
} from "@xiongbao/toolkit/run-turn";
import {
  CONTINUATION_FAILED,
  createApprovalResumeTick,
} from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import {
  type ApprovalRecord,
  type ApprovalStore,
  approvalAction,
} from "../src/approvals/types";
import { automationFiringInitiator } from "../src/automations/initiator";
import type { ChannelStore } from "../src/channels/routes";
import { NOBODY_CAME } from "../src/computer/nobody-came";
import type { Database } from "../src/db/client";
import {
  intelligenceChannelMappings,
  responsibilityRuns,
  routineRuns,
} from "../src/db/schema";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { acceptedDelivery } from "../src/tasks/delivery-end";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../src/work/queue";

/**
 * 批准后续跑以「交付即收尾」结束（prod-anomalies 2.3 ①）。
 *
 * 最后一个要批准的动作获准之后，续跑这一段以被接受的 `deliver_task` 结束、没再说话。原来 run-turn 把它算成
 * 空轮，续跑循环当它失败：每 10 秒 release、从同一处重跑，同一张卡交付 5～6 次，审批停在 `consumed`。这里
 * 用真的审批服务（服务器自己在审批行上结算）和真的续跑循环，只把队列、审批行和续跑器换成内存里的替身，
 * 把循环转到重试次数用完，看续跑器跑了几次、队列项怎么收、审批记录到了什么状态。
 */

const OWNER = "owner-handed-in";
const APPROVAL = "approval-handed-in";
/** The automation firing the turn was started by, as the snapshot's initiator names it. */
const FIRING_ID = "7f1d1c2e-9b7a-4c55-8a40-2a4f3c9e0b11";

const action = approvalAction({
  actorId: OWNER,
  botId: "bot",
  toolRef: "computer_run_command",
  effect: "write",
  scope: "fixture.invalid",
  args: {},
  continuation: {
    runId: "original-run",
    threadId: "thread",
    toolCallId: "call",
    toolName: "computer_run_command",
    args: {},
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
    // A turn an automation fired: the decision settles that firing as well.
    initiator: automationFiringInitiator(FIRING_ID),
  },
});

/** The approval row, already run and its answer saved: the state every retry of the item meets. */
function approvalRow() {
  const row: ApprovalRecord = {
    id: APPROVAL,
    ownerUserId: OWNER,
    action,
    status: "consumed",
    decision: "allow_once",
    result: { content: "ran" },
    createdAt: new Date(0),
    decidedAt: new Date(0),
    consumedAt: new Date(0),
    completedAt: null,
  };
  const unused = async (): Promise<never> => {
    throw new Error("not used here");
  };
  const store: ApprovalStore = {
    enabled: async () => true,
    setEnabled: unused,
    open: unused,
    get: async (owner, id) => {
      if (owner !== row.ownerUserId || id !== row.id)
        throw new Error("not owned");
      return structuredClone(row);
    },
    list: unused,
    decide: unused,
    consume: unused,
    saveResult: async () => false,
    finish: async () => {
      row.status = "completed";
      row.completedAt = new Date();
    },
    rules: unused,
    revoke: unused,
    getRecoveryContext: async () => ({
      request: structuredClone(row),
      tenantId: OWNER,
      parentActionDigest: action.actionDigest,
      parentRunId: action.runId,
      parentToolCallId: action.toolCallId,
    }),
  };
  return { row, store };
}

/** The work queue, in memory: a released item is handed out again, one try more, until its tries run out. */
function approvalQueue() {
  const calls = { finish: 0, release: 0 };
  let open = true;
  let attempts = 0;
  const queue = {
    claim: async () => {
      if (!open || attempts >= DEFAULT_MAX_ATTEMPTS) return [];
      attempts++;
      return [
        {
          kind: "approval.resume",
          key: APPROVAL,
          tenantId: OWNER,
          payload: { ownerUserId: OWNER, approvalId: APPROVAL },
          attempts,
        },
      ];
    },
    finish: async () => {
      calls.finish++;
      open = false;
      return true;
    },
    release: async () => {
      calls.release++;
      return true;
    },
  } as unknown as WorkQueue;
  return { queue, calls };
}

/**
 * The database as the loop reads it: no goal run waits on this, and the thread is a one-to-one
 * conversation's (`channel-1`) only when `conversation` says so. Every update is kept, by table.
 */
function fakeDatabase(conversation: boolean, goalRun?: string) {
  const updates: { table: unknown; values: Record<string, unknown> }[] = [];
  const query = (rows: unknown[]): unknown => {
    const chain: unknown = new Proxy(() => undefined, {
      get: (_target, property) =>
        property === "then"
          ? (resolve: (value: unknown[]) => void) => resolve(rows)
          : () => chain,
    });
    return chain;
  };
  const database = {
    select: () => ({
      from: (table: unknown) =>
        query(
          table === intelligenceChannelMappings && conversation
            ? [{ channelId: "channel-1" }]
            : table === responsibilityRuns && goalRun
              ? [{ id: goalRun, goal: "active" }]
              : [],
        ),
    }),
    // Nobody took the work back since they decided (`threads/called-off.ts`).
    execute: async () => [{ why: null }],
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        updates.push({ table, values });
        return query([]);
      },
    }),
  } as unknown as Database;
  const routineUpdates = () =>
    updates
      .filter((update) => update.table === routineRuns)
      .map((update) => update.values);
  return { database, routineUpdates };
}

/** The rest of the turn after the approval: read, then `deliver_task`, accepted. */
const handedIn: Message[] = [
  {
    id: "assistant-deliver",
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: "deliver-1",
        type: "function",
        function: { name: "deliver_task", arguments: "{}" },
      },
    ],
  },
  {
    id: "tool-deliver",
    role: "tool",
    toolCallId: "deliver-1",
    content: JSON.stringify({ delivered: true, taskId: "card-1" }),
  },
];

/**
 * A continuation runner whose turn starts and ends as `messages` and `handedIn` say, settled by the
 * toolkit's own `settle` exactly as `createTurnRunner` does: silence that is not a hand-in is
 * {@link EmptyTurnError}.
 */
function continuation(input: {
  messages: Message[];
  handedIn?: (toolName: string, result: string) => boolean;
}) {
  const ran: unknown[] = [];
  const initiators: unknown[] = [];
  const runner: TurnRunner = async (turn) => {
    ran.push(turn.continuation);
    initiators.push(turn.initiator);
    turn.onStarted?.();
    const outcome = settle({
      stopped: false,
      added: input.messages,
      chunks: [],
      pendingInterrupts: [],
      componentNames: new Set(),
      ...(input.handedIn ? { handedIn: input.handedIn } : {}),
    });
    if (outcome.kind === "empty") throw new EmptyTurnError();
    if (outcome.kind !== "completed") throw new Error(outcome.kind);
    return { replyText: outcome.replyText };
  };
  return { runner, ran, initiators };
}

function resumeLoop(
  runner: TurnRunner,
  options: {
    /** The thread is a one-to-one conversation's, which has a line to write. */
    conversation?: boolean;
    /** Writing a line into the conversation fails, as for a Bot taken out of it. */
    lineFails?: boolean;
    /** Settles when the rest of the crew's plan has run. */
    crewWorks?: Promise<void>;
    /** The approval is an action step's, which the pipeline carries out itself. */
    action?: boolean;
    /** The goal's run that waits on the approval. */
    goalRun?: string;
    /** The run waiting on it is a WakerFlow's, which can be retried from the step that failed. */
    flow?: boolean;
  } = {},
) {
  const { row, store } = approvalRow();
  const { queue, calls } = approvalQueue();
  const { database, routineUpdates } = fakeDatabase(
    options.conversation ?? false,
    options.goalRun,
  );
  const goals: unknown[][] = [];
  const lines: { text: string; id: string | undefined }[] = [];
  const notified: { id: string; text: string }[] = [];
  /** Which turn each of those was said to carry on. */
  const carriedOn: (string | undefined)[] = [];
  const crew: unknown[] = [];
  /** The rest of the crew's plan being driven, and how often the decision had been finished by then. */
  const droveOn: { run: unknown; finished: number }[] = [];
  const firings: unknown[][] = [];
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: "approval-owner",
    approvalService: createApprovalService(store, undefined, undefined, {
      settlement: "database",
    }),
    executeApprovedAction: async () => {
      throw new Error("the approved action already ran");
    },
    database,
    responsibilityStore: {
      resumeWaiting: async (...answer: unknown[]) => goals.push(answer) > 0,
    } as unknown as ResponsibilityStore,
    groupConversations: { continueWaiting: (_approvalId, run) => run() },
    approvalContinuationRunner: runner,
    channelStore: {
      recordActivity: async (
        _actor: unknown,
        _channelId: string,
        activity: { text: string },
        source?: { id: string },
      ) => {
        if (options.lineFails) throw new Error("Agent not found");
        lines.push({ text: activity.text, id: source?.id });
      },
    } as unknown as ChannelStore,
    actorFor: async (id) => ({ id, role: "user" }),
    notify: async (_scope, input) => {
      notified.push({ id: input.id, text: input.text });
      carriedOn.push(input.turn);
    },
    pipeline: {
      actionHoldingApproval: async () =>
        options.action ? { runId: "flow-run", tenantId: OWNER } : null,
      resumeAction: async (input) => {
        crew.push(input);
        return true;
      },
      runHoldingApproval: async () => ({
        runId: "crew-run",
        tenantId: OWNER,
        ...(options.flow ? { flowId: "flow-1" } : {}),
      }),
      resume: async (input) => {
        crew.push(input);
        return { status: "running" };
      },
      waitOnNext: async (input) => {
        crew.push(input);
      },
      advance: async (run) => {
        droveOn.push({ run, finished: calls.finish });
        await options.crewWorks;
      },
    },
    automations: {
      settleWaitingFiring: async (...args: unknown[]) => {
        firings.push(args);
        return true;
      },
    },
  });
  /** Ticks as the server's loop would, for every try the queue would hand out. */
  const runOut = async () => {
    for (let i = 0; i <= DEFAULT_MAX_ATTEMPTS; i++) await tick();
  };
  return {
    goals,
    row,
    calls,
    tick,
    runOut,
    lines,
    notified,
    carriedOn,
    crew,
    droveOn,
    firings,
    routineUpdates,
  };
}

let logged: ReturnType<typeof spyOn>;
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => logged.mockRestore());

const loggedTypes = () =>
  logged.mock.calls.map(
    ([line]: unknown[]) => (JSON.parse(String(line)) as { type: string }).type,
  );

test("续跑以被接受的交付结束、没说话：只跑一次，队列项收尾，审批记为完成", async () => {
  const { runner, ran } = continuation({
    messages: handedIn,
    handedIn: acceptedDelivery,
  });
  const loop = resumeLoop(runner);
  await loop.runOut();

  expect(ran).toHaveLength(1);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.row.status).toBe("completed");
  expect(loggedTypes()).not.toContain("approval-resume-error");
  expect(loggedTypes()).not.toContain("approval-continuation-ended");
  // What waited on the decision is settled as a turn that answered.
  expect(loop.routineUpdates()).toMatchObject([
    { status: "succeeded", error: null },
  ]);
  expect(loop.firings).toEqual([[FIRING_ID]]);
  expect(loop.crew).toEqual([
    { tenantId: OWNER, runId: "crew-run", output: "", drive: false },
  ]);
});

test.each([
  ["批准", "allow_once", { at: new Date(0).toISOString() }],
  // 说了不行的，没有谁要它接着做后面的：还算原来那一轮。
  ["不批准", "deny", { turn: "original-run" }],
] as const)(
  "本人%s以后接着做的那一轮，记着本人是什么时候要它接着做的",
  async (_what, decision, resumed) => {
    const { runner, initiators } = continuation({
      messages: handedIn,
      handedIn: acceptedDelivery,
    });
    const loop = resumeLoop(runner);
    loop.row.decision = decision;
    await loop.runOut();
    expect(initiators).toEqual([
      { ...automationFiringInitiator(FIRING_ID), resumed },
    ]);

    // 长期目标的那一次交回给目标自己接着做，也带着这一句。
    const goal = resumeLoop(runner, { goalRun: "goal-run" });
    goal.row.decision = decision;
    await goal.runOut();
    expect(goal.goals).toEqual([
      [
        OWNER,
        "goal-run",
        expect.anything(),
        resumed,
        // 哪一种都带着是什么时候答的：之后又收回的，就不接着做。
        new Date(0).toISOString(),
      ],
    ]);
  },
);

test("被挡回的交付不算交付；续跑已经开始，空轮也不再从同一处重跑", async () => {
  const bounced: Message[] = [
    handedIn[0] as Message,
    {
      id: "tool-deliver",
      role: "tool",
      toolCallId: "deliver-1",
      content: JSON.stringify({ bounced: true }),
    },
  ];
  const { runner, ran } = continuation({
    messages: bounced,
    handedIn: acceptedDelivery,
  });
  const loop = resumeLoop(runner);
  await loop.runOut();

  // Still the empty turn it was (the conversation's run says so); the decision is not run again.
  expect(ran).toHaveLength(1);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.row.status).toBe("completed");
  expect(loggedTypes()).toContain("approval-continuation-ended");
  expect(loggedTypes()).not.toContain("approval-resume-error");
});

test("续跑到一半被本人停下：协作流程的这一步、例行任务的那一次、自动任务的那一次都算没做成，后面的不拿说了一半的话接着做", async () => {
  const loop = resumeLoop(
    async (turn) => {
      turn.onStarted?.();
      return { replyText: "我先看看", stopped: true };
    },
    { conversation: true },
  );
  await loop.tick();
  expect(loop.crew).toEqual([
    {
      tenantId: OWNER,
      runId: "crew-run",
      error: RUN_ENDED_EARLY,
      drive: false,
    },
  ]);
  expect(loop.routineUpdates()).toEqual([
    expect.objectContaining({ status: "failed", error: RUN_ENDED_EARLY }),
  ]);
  expect(loop.firings).toEqual([[FIRING_ID, RUN_ENDED_EARLY]]);
  // 会话列表的那一行和聊天软件里，都写明没说完。
  const shown = `${RUN_ENDED_EARLY}\n\n我先看看`;
  expect(loop.lines.map(({ text }) => text)).toEqual([shown]);
  expect(loop.notified.map(({ text }) => text)).toEqual([shown]);
});

test.each([
  { what: "等本人到电脑前", kind: "computer_handoff", waitId: "wait-1" },
  { what: "等本人登录网站", kind: "handoff", signInRequestId: "sign-in-1" },
])(
  "批准以后接着做，又停下来$what ：例行任务那一次改成等这个；自动任务的那一次和 WakerFlow 的这一步没人会来告诉，记没做完；群组流程的这一步停着，等他点「我处理完了」",
  async ({ what: _what, ...waiting }) => {
    const stops = async (at: Record<string, unknown>, flow: boolean) => {
      const loop = resumeLoop(
        async (turn) => {
          turn.onStarted?.();
          throw new HeadlessToolSuspension("请你登录一下", {
            ...waiting,
            ...at,
          });
        },
        { flow },
      );
      await loop.tick();
      expect(loop.firings).toEqual([[FIRING_ID, NOBODY_CAME]]);
      expect(loop.calls).toEqual({ finish: 1, release: 0 });
      return loop;
    };
    const failed = [
      { tenantId: OWNER, runId: "crew-run", error: NOBODY_CAME, drive: false },
    ];
    const crew = await stops({}, false);
    // 他的回答才找得到它。
    expect(crew.routineUpdates()).toEqual([{ waiting, error: "请你登录一下" }]);
    // 不用整条重开，把前面的步骤又做一遍。
    expect(crew.crew).toEqual([]);
    // 这一轮自己先到了时限的，一直都是记没做完。
    expect((await stops({ outOfTime: true }, false)).crew).toEqual(failed);
    expect((await stops({}, true)).crew).toEqual(failed);
  },
);

test("批准以后接着做，停在网页的验证上：群组流程的这一步也停着，不往下做", async () => {
  const loop = resumeLoop(async (turn) => {
    turn.onStarted?.();
    throw new HeadlessToolSuspension("这一页要验证", {
      kind: "computer_handoff",
    });
  });
  await loop.tick();
  expect(loop.crew).toEqual([]);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
});

test("团队的后续步骤在这次决定收尾之后才接着做，做多久都不占着它的队列项", async () => {
  const { runner } = continuation({
    messages: handedIn,
    handedIn: acceptedDelivery,
  });
  // The rest of the plan never ends here: the tick still does.
  const loop = resumeLoop(runner, { crewWorks: new Promise(() => {}) });
  await loop.tick();

  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.droveOn).toEqual([
    { run: { tenantId: OWNER, runId: "crew-run" }, finished: 1 },
  ]);
});

test("流程里的动作获批：只做这一步，后续步骤在这次决定收尾之后才接着做", async () => {
  const { runner, ran } = continuation({ messages: [] });
  // The steps after the action never end here: the worker still takes the next decision.
  const loop = resumeLoop(runner, {
    action: true,
    crewWorks: new Promise(() => {}),
  });
  await loop.tick();

  expect(ran).toEqual([]);
  expect(loop.crew).toEqual([
    {
      tenantId: OWNER,
      runId: "flow-run",
      approvalId: APPROVAL,
      drive: false,
    },
  ]);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.droveOn).toEqual([
    { run: { tenantId: OWNER, runId: "flow-run" }, finished: 1 },
  ]);
});

test("开始之后才失败的续跑不重跑：单聊里写一条失败说明并通知，例行任务、自动任务和团队步骤都以失败收尾", async () => {
  const ran: unknown[] = [];
  const runner: TurnRunner = async (turn) => {
    ran.push(turn.continuation);
    turn.onStarted?.();
    throw new Error("The model provider is having problems right now.");
  };
  const loop = resumeLoop(runner, { conversation: true });
  await loop.runOut();

  expect(ran).toHaveLength(1);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.row.status).toBe("completed");
  // The person reads that the turn did not finish, in the conversation and where they decided.
  const failedLine = `approval:${APPROVAL}:failed`;
  expect(loop.lines).toEqual([{ text: CONTINUATION_FAILED, id: failedLine }]);
  expect(loop.notified).toEqual([
    { id: failedLine, text: CONTINUATION_FAILED },
  ]);
  // Of the turn that asked: whatever else was said there since, it goes back to where that one came from.
  expect(loop.carriedOn).toEqual(["original-run"]);
  // Everything that waited ends as the failure it was, with the error.
  const error = "The model provider is having problems right now.";
  expect(loop.routineUpdates()).toMatchObject([{ status: "failed", error }]);
  expect(loop.firings).toEqual([[FIRING_ID, error]]);
  expect(loop.crew).toEqual([
    { tenantId: OWNER, runId: "crew-run", error, drive: false },
  ]);
  expect(loggedTypes()).toContain("approval-continuation-ended");
});

test("续跑答完之后写会话出错：照样收尾，例行任务、自动任务、团队步骤照样结束，外部通知照样发", async () => {
  const ran: unknown[] = [];
  const runner: TurnRunner = async (turn) => {
    ran.push(turn.continuation);
    turn.onStarted?.();
    return { replyText: "I ran the check and handed the card in." };
  };
  const loop = resumeLoop(runner, { conversation: true, lineFails: true });
  await loop.runOut();

  expect(ran).toHaveLength(1);
  expect(loop.calls).toEqual({ finish: 1, release: 0 });
  expect(loop.row.status).toBe("completed");
  expect(loop.notified).toEqual([
    {
      id: `approval:${APPROVAL}`,
      text: "I ran the check and handed the card in.",
    },
  ]);
  expect(loop.carriedOn).toEqual(["original-run"]);
  expect(loop.routineUpdates()).toMatchObject([
    { status: "succeeded", error: null },
  ]);
  expect(loop.firings).toEqual([[FIRING_ID]]);
  expect(loop.crew).toEqual([
    {
      tenantId: OWNER,
      runId: "crew-run",
      output: "I ran the check and handed the card in.",
      drive: false,
    },
  ]);
  expect(loggedTypes()).toContain("approval-continuation-step-failed");
  expect(loggedTypes()).not.toContain("approval-resume-error");
});

test("还没开始就失败的续跑照旧放回队列重试：什么都没执行", async () => {
  const ran: unknown[] = [];
  const runner: TurnRunner = async (turn) => {
    ran.push(turn.continuation);
    throw new Error("Thread lock denied");
  };
  const loop = resumeLoop(runner);
  await loop.tick();

  expect(ran).toHaveLength(1);
  expect(loop.calls).toEqual({ finish: 0, release: 1 });
  expect(loop.row.status).toBe("consumed");
  expect(loggedTypes()).toContain("approval-resume-error");
});

/*
 * The server builds its approval continuation runner in index.ts, which cannot be imported without
 * starting the server, so the wiring is read as source (as `restart-recovery-sweep.test.ts` does).
 * Without `handedIn`, run-turn reports the hand-in above as an empty turn again.
 */
test("index.ts 给审批续跑用的 runner 选项传了 handedIn: acceptedDelivery", () => {
  const source = readFileSync(
    join(import.meta.dir, "..", "src", "index.ts"),
    "utf8",
  );
  const start = source.indexOf("const approvalContinuationOptions");
  expect(start).toBeGreaterThan(-1);
  const options = source.slice(start, source.indexOf("\n  };\n", start));
  expect(options).toContain("handedIn: acceptedDelivery");
  expect(source).toContain(
    'import { acceptedDelivery } from "./tasks/delivery-end";',
  );
});
