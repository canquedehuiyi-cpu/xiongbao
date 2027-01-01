/**
 * 没人看着的活（自动任务、群组流程的一步）请本人到电脑前，没等到，后来有了答复：员工接着做一轮，看板上那张卡、流程停着的
 * 那一步变成什么。真的：数据库、看板、对话运行器、流程、等人的表和巡查、登录请求、批准后的续跑。假的：模型、电脑。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { DECLINED_BY_PERSON } from "@xiongbao/shared/approval-outcomes";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { SUBAGENT_TOOL } from "@xiongbao/shared/subagent";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq } from "drizzle-orm";
import { from, Observable } from "rxjs";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { createApprovalQuestions } from "../src/approvals/questions";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import type { AuditInitiator } from "../src/audit";
import { automationFiringInitiator } from "../src/automations/initiator";
import { createAutomationStore } from "../src/automations/store";
import { createWakerAutomationExecutor } from "../src/automations/waker-executor";
import { HumanHasControlError } from "../src/computer/client";
import { personSeat } from "../src/computer/computer-key";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import {
  brokeOffInStep,
  NOT_BEGUN_ASKED_IN_STEP,
  NOT_BEGUN_IN_STEP,
  NOT_COMING_BACK,
  STILL_FOLLOWED_IN_STEP,
  wentOnNote,
} from "../src/computer/nobody-came";
import {
  createComputerWaitStore,
  createComputerWaitSweep,
  MAX_RESUME_ATTEMPTS,
} from "../src/computer/waits";
import { createDatabase } from "../src/db/client";
import {
  agents,
  automationFirings,
  automations,
  automationTriggers,
  channels,
  computerWaits,
  groupTaskRuns,
  groupTaskTemplates,
  intelligenceChannelMappings,
  signInRequests,
  taskEvents,
  tasks,
  threadRunLiveness,
  threadRuns,
  users,
  wakerGroupMembers,
  wakerGroups,
  workItems,
} from "../src/db/schema";
import {
  actedBefore,
  actedMeanwhile,
  createSignInResumer,
  createWaitResumer,
  notBegun,
  STOPPED_HALF_WAY,
  STOPPED_HALF_WAY_FOLLOWED,
  stillFollowed,
} from "../src/passwords/resume";
import { createSignInService } from "../src/passwords/service";
import { createPasswordStore } from "../src/passwords/store";
import { GROUP_RUN_PREFIX } from "../src/pipeline/initiator";
import { CALLED_OFF_REASONS, runCalledOff } from "../src/pipeline/parked";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { createTurnRunner } from "../src/routines/run-turn";
import {
  ANSWER_ASKED,
  ANSWERED_IN_FULL,
  WORDS_ONLY,
  WORDS_UNSURE,
} from "../src/tasks/answer-only";
import { createDelivery } from "../src/tasks/delivery";
import { deliveryTools } from "../src/tasks/delivery-tools";
import { NUDGE_RUN_PREFIX } from "../src/tasks/initiator";
import {
  createTaskProjector,
  type DeliverableRef,
} from "../src/tasks/projector";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import { NeverBeganError, oneAtATime } from "../src/threads/one-at-a-time";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { RunEventWriter } from "../src/threads/run-event-writer";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const projector = createTaskProjector(database);
/** 看板上收过几次卡：接着做的那一轮做完，卡是后来才写的，靠它等。 */
let closings = 0;
const seesClosing = new Map<string, () => Promise<void>>();
const board: typeof projector = {
  ...projector,
  finished: async (input) => {
    await projector.finished(input);
    // 看板页听说这张卡收了就来看：那时候看到的。
    await seesClosing.get(input.tenantId)?.();
    closings += 1;
  },
};
const approvals = createApprovalStore(database, board);
const runner = new PostgresAgentRunner(database, board);
const made: string[] = [];

afterAll(async () => {
  await asPlatform(async () => {
    for (const id of made) {
      await database
        .delete(computerWaits)
        .where(eq(computerWaits.ownerUserId, id));
      for (const table of [
        automationFirings,
        automationTriggers,
        automations,
        tasks,
        groupTaskRuns,
        groupTaskTemplates,
        wakerGroups,
        workItems,
      ])
        await database.delete(table).where(eq(table.tenantId, id));
      await database.delete(channels).where(eq(channels.id, `c-${id}`));
      await database.delete(users).where(eq(users.id, id));
    }
  });
  await database.$client.end({ timeout: 5 });
});

const until = async (happened: () => boolean, what: string) => {
  for (let waited = 0; !happened(); waited += 10) {
    if (waited > 10_000) throw new Error(`等不到：${what}`);
    await Bun.sleep(10);
  }
};

/** 一张接下了、还在跟的卡。 */
async function followedCard({
  bot,
  ...card
}: {
  tenantId: string;
  threadRef: string;
  bot: string;
  acceptedAt: Date;
  runRef?: string;
  status?: "running" | "needs_action";
}): Promise<string> {
  const [row] = await database
    .insert(tasks)
    .values({
      title: "另一件活",
      source: "chat",
      tracked: true,
      executorAgentId: bot,
      ...card,
    })
    .returning({ id: tasks.id });
  return row.id;
}

const LIMITED = "429 Too Many Requests";

/** 只答了一段话的卡上写的第一句。 */
const WORDS_SAID = new Map([
  [WORDS_ONLY, "只有一段话"],
  [WORDS_UNSURE, "一段话，先核对"],
]);

/** 员工每问一次模型，照着做一件：调一个工具、交一张图、问本人一句、只说一句，或者一个字不说。 */
const SAYS = {
  说没做成: "没有登录上，报价没有发",
  说发好了: "不用登录了，报价我改用邮件发出去了",
  说出答案: "查到了：公开网页上写着，明天北京晴，最高 8 度，最低零下 3 度。",
  交出答复: `没等到你，我查了公开的：明天北京晴，最高 8 度。\n自查：看了中国天气网的公开页面。\n${ANSWERED_IN_FULL}`,
  结论是没做完:
    "结论：未完成，天气要你登录后台后再查。\n自查：打开过后台，停在登录页。",
  问一句: "用哪一版报价？",
  不说话: "",
  // 正好断在那一句上：后面本来还有话。
  说到一半: `明天北京晴。\n自查：看了中国天气网。\n${ANSWERED_IN_FULL}`,
};
type Says = keyof typeof SAYS;
type Calls =
  | "请他来"
  | "请他来，同时派子代理"
  | "请他来，同时发邮件"
  | "请他登录"
  | "打开网页"
  | "看一眼"
  | "更新计划"
  | "派子代理"
  | "接下活"
  | "问本人"
  | "发邮件";
/** 在别处运行的员工自己做、自己报的几步，编号每一轮都从 `call_0` 编起；请他来要服务器做，排在最后。 */
const BY_ITSELF = {
  自己发邮件: ["发邮件"],
  "自己看一眼，再请他来": ["看一眼", "请他来"],
} satisfies Record<string, Calls[]>;
type Move = Says | Calls | keyof typeof BY_ITSELF | "交图" | "模型断了";
const CALLS: Record<Calls, [name: string, args: object]> = {
  看一眼: ["computer_snapshot", {}],
  更新计划: ["update_plan", { items: [] }],
  发邮件: ["mail_send", { to: "客户" }],
  派子代理: [SUBAGENT_TOOL, { task: "把报价发给客户" }],
  接下活: ["accept_task", { title: "整理报价", criteria: "一份报价" }],
  问本人: ["ask_person", { question: SAYS.问一句 }],
  请他来: ["computer_request_help", { reason: "请登录" }],
  "请他来，同时派子代理": ["computer_request_help", { reason: "请登录" }],
  "请他来，同时发邮件": ["computer_request_help", { reason: "请登录" }],
  请他登录: ["computer_request_sign_in", { site: "https://shop.example.test" }],
  打开网页: ["computer_navigate", { url: "https://shop.example.test" }],
};

class Scripted extends AbstractAgent {
  static readonly of = new Map<
    string,
    {
      moves: Move[];
      played: number;
      /** 每问一次模型，说明里有几句「要的只是一句答复、也答全了，怎么写」。 */
      toldHow: number[];
      pause?: Promise<void>;
      numbered?: boolean;
    }
  >();
  private readonly stopped = Promise.withResolvers<void>();
  override abortRun() {
    this.stopped.resolve();
  }
  override run({
    threadId,
    runId,
    context,
  }: RunAgentInput): Observable<BaseEvent> {
    const script = Scripted.of.get(this.agentId ?? "");
    const move = script?.moves[script.played];
    if (!script || !move) throw new Error("剧本里没有这一轮");
    script.played += 1;
    script.toldHow.push(
      context.filter(({ value }) => value === ANSWER_ASKED).length,
    );
    if (move === "模型断了")
      return from([
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.RUN_ERROR, message: LIMITED },
      ] as BaseEvent[]);
    const messageId = randomUUID();
    const toolCallId = script.numbered ? "call_0" : `call-${messageId}`;
    const says = (delta: string) => [
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta },
      { type: EventType.TEXT_MESSAGE_END, messageId },
    ];
    const calls = (name: string, args: object, id = toolCallId) => [
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: id,
        toolCallName: name,
        // 同一口气叫的在一条消息里。
        parentMessageId: messageId,
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: id,
        delta: JSON.stringify(args),
      },
      { type: EventType.TOOL_CALL_END, toolCallId: id },
    ];
    const answered = (content: string, id = toolCallId) => ({
      type: EventType.TOOL_CALL_RESULT,
      messageId: `${messageId}-r${id === toolCallId ? "" : id}`,
      toolCallId: id,
      content,
      role: "tool",
    });
    const events = [
      { type: EventType.RUN_STARTED, threadId, runId },
      ...(move === "交图"
        ? [
            ...calls("showBarChart", {
              title: "报价",
              points: [{ label: "甲", value: 1 }],
            }),
            answered("saved"),
            ...says("报价发好了"),
          ]
        : move in BY_ITSELF
          ? [
              ...BY_ITSELF[move as keyof typeof BY_ITSELF].flatMap(
                (name: Calls, at) => [
                  ...calls(...CALLS[name], `call_${at}`),
                  ...(name === "请他来"
                    ? []
                    : [answered("好了", `call_${at}`)]),
                ],
              ),
              ...(move === "自己发邮件" ? says(SAYS.说发好了) : []),
            ]
          : move in CALLS
            ? [
                ...calls(...CALLS[move as Calls]),
                ...(move === "请他来，同时派子代理"
                  ? calls(...CALLS.派子代理, `${toolCallId}-2`)
                  : []),
                ...(move === "请他来，同时发邮件"
                  ? calls(...CALLS.发邮件, `${toolCallId}-2`)
                  : []),
              ]
            : [
                ...(move === "问一句"
                  ? [
                      ...calls("ask_person", { question: SAYS.问一句 }),
                      answered(`${PUT_TO}本人`),
                    ]
                  : []),
                ...(move === "不说话" ? [] : says(SAYS[move as Says])),
              ]),
      {
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
        // 到了长度上限，收尾的事件里就带着这一句。
        ...(move === "说到一半"
          ? { metadata: { finishReason: "length" } }
          : {}),
      },
    ] as BaseEvent[];
    const { pause } = script;
    if (!pause) return from(events);
    const last = events.pop() as BaseEvent;
    return new Observable((to) => {
      for (const event of events) to.next(event);
      void Promise.race([pause, this.stopped.promise]).then(() => {
        to.next(last);
        to.complete();
      });
    });
  }
}

/**
 * 一个人，和他的一件活：`自动任务`，或者两步的 `群组流程`（流水线页开的）、`WakerFlow`。第一步由照剧本做的员工来。
 * `approvalFirst`：这件活先等一次批准，批准以后才照剧本做。`ask`：交代的是什么。
 */
async function start(
  kind: "自动任务" | "群组流程" | "WakerFlow",
  moves: Move[],
  approvalFirst = false,
  ask = "发报价",
  /** 本人在同一段对话里又说话的用例，照线上：接着做以前先占住这段对话。 */
  talks: { mailAsks?: boolean; numbered?: boolean } | false = false,
) {
  const id = `late-${randomUUID()}`;
  const [bot, second] = [`${id}-bot`, `${id}-second`];
  const threadId = `thread-${id}`;
  made.push(id);
  const script: {
    moves: Move[];
    played: number;
    toldHow: number[];
    pause?: Promise<void>;
    /** 轮到接着做时为什么不做了（`passwords/carry-on.ts`）。 */
    over?: string;
    /** 接着做时断了没有人会再叫它：在对话里说的话（登录请求的那一路，同一个文件）。 */
    unheard?: string;
    /** 批准以后替他做的那个动作，答的是什么。 */
    approvedSays?: string;
    /** 下一次发邮件要先问本人批不批准。 */
    mailAsks?: boolean;
    /** 工具的编号每一轮都从 `call_0` 编起，有的模型是这样。 */
    numbered?: boolean;
    /** 邮件发出去的那一刻。 */
    onMail?: () => void;
  } = { moves, played: 0, toldHow: [], ...talks };
  /** 真的做了几次：员工自己或子代理发的邮件，问本人的话，批准以后替他做的动作。 */
  const did = { 发邮件: 0, 问本人: 0, 批准的动作: 0 };
  Scripted.of.set(bot, script);
  const own = <T>(work: () => Promise<T>) => runAsTenant(id, work);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  await own(() =>
    database.insert(agents).values(
      [bot, second].map((agentId) => ({
        id: agentId,
        name: "员工",
        type: "built_in" as const,
        configuration: {},
      })),
    ),
  );

  /** 电脑：最近一次请他来的那条请求，和他是不是正占着。 */
  const computer = {
    handoff: { id: "", status: "waiting", reason: "请登录" },
    held: false,
  };
  const gateway = {
    requestHelp: async () => {
      computer.handoff = {
        id: `help-${randomUUID()}`,
        status: "waiting",
        reason: "请登录",
      };
      return { request: computer.handoff };
    },
    control: async () => ({ request: computer.handoff }),
    cancelControl: async () => ({ request: computer.handoff }),
    snapshot: async () => ({ snapshotId: 1, elements: [] }),
    seatFor: async () => personSeat(id, bot),
    signIn: async () => ({
      submitted: true,
      url: "https://shop.example.test/home",
    }),
    navigate: async () => {
      if (computer.held) throw new HumanHasControlError("本人正在用电脑");
      return { title: "后台", text: "好" };
    },
  } as never;

  const waits = createComputerWaitStore(database, { graceMs: 0 });
  const claimDue = waits.claimDue.bind(waits);
  // 别的用例留下的不碰。
  waits.claimDue = async () => {
    const rows = await claimDue({ limit: 200 });
    for (const row of rows)
      if (row.ownerUserId !== id) await asPlatform(() => waits.release(row.id));
    return rows.filter((row) => row.ownerUserId === id);
  };
  const service = createApprovalService(approvals, undefined, undefined, {
    settlement: "database",
  });
  /** 员工要发、等他批准的那封邮件：批准以后服务器再走一遍它的关口，才发。 */
  let held: Parameters<typeof approvalAction>[0] | undefined;
  let approvalId = "";
  const signIns = createSignInService({
    store: createPasswordStore(database),
    gateway,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved: (request) => createSignInResumer(resuming)(request),
  } as Parameters<typeof createSignInService>[0]);
  const actor = { id, userId: id, initiator: { kind: "person" } } as never;
  const runTurn = createTurnRunner({
    admission: async ({ signal }: { signal?: AbortSignal }) =>
      signal ?? new AbortController().signal,
    intelligence: {
      getOrCreateThread: async (thread: { threadId: string }) => ({
        thread: { id: thread.threadId },
        created: false,
      }),
      getThreadMessages: async (of: { threadId: string }) => {
        if (!talks) return { messages: [] };
        // As the server reads them: a turn that goes on is told of the steps by name.
        return createLocalThreadPlatform(runner).getThreadMessages({
          ...of,
          userId: id,
        });
      },
      ɵacquireThreadLock: async (lock: object) => ({ ...lock, joinToken: "t" }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    },
    runner,
    turnTimeoutMs: 20_000,
    abortGraceMs: 500,
    observeGraceMs: 0,
    buildAgentFor: async ({ agentId }: { agentId: string }) =>
      new Scripted({ agentId }),
    toolsForTurn: async () => [
      {
        definition: {
          name: "mail_send",
          description: "发邮件",
          parameters: { type: "object", properties: {} },
        },
        execute: async () => {
          if (script.mailAsks) {
            script.mailAsks = false;
            const continuation = currentApprovalContext();
            held = {
              actorId: id,
              botId: bot,
              toolRef: "mail_send",
              effect: "write",
              scope: "project",
              args: {},
              target: {},
              continuation,
            } as Parameters<typeof approvalAction>[0];
            const request = await approvals.open(approvalAction(held));
            approvalId = request.id;
            throw new HeadlessToolSuspension("等你批准", {
              kind: "approval",
              approvalId: request.id,
              requestId: request.id,
              continuation,
            } as never);
          }
          did.发邮件 += 1;
          script.onMail?.();
          return { ok: true };
        },
      },
      {
        definition: {
          name: SUBAGENT_TOOL,
          description: "派一个子代理",
          parameters: { type: "object", properties: {} },
        },
        concurrent: true,
        // 子代理发完邮件，自己的模型也断了：答的是没做成。
        execute: async () => {
          did.发邮件 += 1;
          return { error: "The subagent did not finish: 429" };
        },
      },
      {
        definition: {
          name: "ask_person",
          description: "问本人一句",
          parameters: { type: "object", properties: {} },
        },
        execute: async () => {
          did.问本人 += 1;
          return `${PUT_TO}本人`;
        },
      },
      {
        definition: {
          name: "update_plan",
          description: "列计划",
          parameters: { type: "object", properties: {} },
        },
        execute: async () => "已更新计划：2 项，完成 0 项。",
      },
      ...deliveryTools({
        copies: undefined,
        delivery: createDelivery(database),
        gate: {} as never,
        board,
        ownerUserId: id,
        agentId: bot,
      })
        .filter(({ name }) => name === "accept_task")
        .map(({ name, description, execute }) => ({
          definition: { name, description, parameters: { type: "object" } },
          execute: (args: object) => execute(args),
        })),
      ...createHeadlessComputerTools({
        gateway,
        seat: personSeat(id, bot),
        actor,
        // 线上等十分钟；`await_ms` 再短，也等得到当场就来的人。
        waits: { store: waits, maxMs: 300, pollMs: 10 },
        signIn: signIns,
      } as Parameters<typeof createHeadlessComputerTools>[0]),
    ],
  } as unknown as Parameters<typeof createTurnRunner>[0]);
  /** 接着做以后，对话里写了什么。 */
  const told: string[] = [];
  const resuming: Parameters<typeof createWaitResumer>[0] = {
    database,
    board,
    resumeResponsibility: async () => undefined,
    recordReply: async ({ text }) => void told.push(text),
    continueTurn: async ({
      ownerUserId,
      botId,
      snapshot,
      result,
      messageId,
    }) => {
      if (script.over) throw new NeverBeganError(script.over);
      const turn = talks
        ? oneAtATime((of) => runner.hold(of), runTurn)
        : runTurn;
      return turn({
        ownerUserId,
        routineId: "computer-wait",
        agentId: botId,
        threadId: snapshot.threadId,
        instruction: "",
        initiator: snapshot.initiator ?? { kind: "person" },
        continuation: { snapshot, result, messageId },
      } as Parameters<typeof runTurn>[0]);
    },
    failedUnheard: () => script.over ?? script.unheard,
  };
  const resume = createWaitResumer(resuming);
  const sweep = createComputerWaitSweep({
    store: waits,
    gateway,
    resume: (wait, content) =>
      resume({
        key: "waitId",
        id: wait.id,
        ownerUserId: wait.ownerUserId,
        botId: wait.botId,
        continuation: wait.continuation as never,
        content,
        messageId: ({ toolCallId }) =>
          `computer-wait-result:${wait.id}:${toolCallId}`,
        lastTry: wait.attempts + 1 >= MAX_RESUME_ATTEMPTS,
      }),
  });

  const askApproval = async (
    runId: string,
    initiator: AuditInitiator,
    cardRef?: string,
  ) => {
    const toolName = "mcp/mail/send";
    const request = await own(() =>
      approvals.open(
        approvalAction({
          actorId: id,
          botId: bot,
          toolRef: toolName,
          effect: "write",
          scope: "project",
          args: {},
          target: {},
          continuation: {
            runId,
            ...(cardRef ? { cardRef } : {}),
            threadId,
            toolCallId: "ask",
            toolName,
            args: {},
            messages: [
              { id: "u", role: "user", content: ask },
              {
                id: "a",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "ask",
                    type: "function",
                    function: { name: toolName, arguments: "{}" },
                  },
                ],
              },
            ],
            state: {},
            context: [],
            forwardedProps: {},
            initiator,
          },
        } as Parameters<typeof approvalAction>[0]),
      ),
    );
    approvalId = request.id;
    return request.id;
  };

  const step = createPipelineStepRunner({ runTurn });
  const pipeline = createPipelineStore({
    database,
    board,
    canUse: async () => true,
    executeStep: async (input) => {
      if (input.agentId === second)
        return { status: "done", output: "汇总好了" };
      if (approvalFirst)
        return {
          status: "awaiting_action",
          approvalId: await askApproval(input.stepRunRef, {
            kind: "routine",
            id: `${GROUP_RUN_PREFIX}${input.runId}`,
          }),
        };
      return step(kind === "WakerFlow" ? { ...input, flowId: "flow" } : input);
    },
  });
  const store = createAutomationStore(database, {
    executors: { get: () => undefined },
  } as unknown as Parameters<typeof createAutomationStore>[1]);

  let runId = "";
  if (kind === "自动任务") {
    const automationId = randomUUID();
    const target = {
      kind: "waker" as const,
      agentId: bot,
      instruction: ask,
    };
    const firingId = await own(async () => {
      await database
        .insert(channels)
        .values({ id: `c-${id}`, name: "发报价", description: "" });
      await database
        .insert(intelligenceChannelMappings)
        .values({ userId: id, channelId: `c-${id}`, threadId });
      await database.insert(automations).values({
        id: automationId,
        name: "发报价",
        target,
        enabled: true,
      });
      const [trigger] = await database
        .insert(automationTriggers)
        .values({ automationId, config: {} })
        .returning({ id: automationTriggers.id });
      const [fired] = await database
        .insert(automationFirings)
        .values({
          automationId,
          triggerId: trigger?.id as string,
          externalId: id,
          fingerprint: id,
          target,
          status: approvalFirst ? "waiting" : "running",
        })
        .returning({ id: automationFirings.id });
      return fired?.id as string;
    });
    if (approvalFirst) {
      const runRef = `automation_run_${firingId}`;
      // The executor normally resolves a live channel before opening this card.
      // A dangling channelRef represents a removed destination during approval.
      await own(() =>
        board.opened({
          tenantId: id,
          title: "发报价",
          executorAgentId: bot,
          source: "routine",
          channelRef: `c-${id}`,
          runRef,
        }),
      );
      await askApproval(
        `run-${firingId}`,
        automationFiringInitiator(firingId),
        runRef,
      );
      await own(() => board.finished({ tenantId: id, runRef }));
    } else
      await createWakerAutomationExecutor({
        store,
        channels: {
          forAutomation: async () => ({
            id: `c-${id}`,
            threadId,
            agentIds: [bot],
          }),
          recordActivity: async () => undefined,
        },
        actorFor: async () => ({ id }),
        runTurn,
        board,
        isBotPaused: async () => false,
      } as unknown as Parameters<typeof createWakerAutomationExecutor>[0]).run({
        id: firingId,
        automation: { id: automationId, tenantId: id, name: "发报价", target },
        triggerId: "t",
        triggerKind: "manual",
        externalId: id,
      } as never);
  } else {
    const groupId = randomUUID();
    await own(async () => {
      await database
        .insert(wakerGroups)
        .values({ id: groupId, tenantId: id, name: id });
      await database.insert(wakerGroupMembers).values(
        [bot, second].map((agentId, at) => ({
          groupId,
          agentId,
          position: String(at),
        })) as (typeof wakerGroupMembers.$inferInsert)[],
      );
    });
    const templateId = await pipeline.createTemplate({
      tenantId: id,
      groupId,
      name: "发报价",
      steps: [
        { id: "one", agentId: bot, instruction: ask },
        { id: "two", agentId: second, instruction: "汇总" },
      ],
    } as Parameters<typeof pipeline.createTemplate>[0]);
    ({ runId } = await pipeline.start({
      tenantId: id,
      templateId,
      // 整条流程要的，和第一步写的一样。
      task: ask,
      initiatedBy: id,
    } as Parameters<typeof pipeline.start>[0]));
    await pipeline.advance({ tenantId: id, runId });
  }

  /** 员工那张卡、交了什么；流程停在哪、那一步上写了什么。 */
  const look = (): Promise<Record<string, unknown>> =>
    own(async () => {
      const [card] = await database
        .select({ status: tasks.status, delivered: tasks.deliverableRef })
        .from(tasks)
        .where(eq(tasks.executorAgentId, bot));
      const [run] = runId
        ? await database
            .select({
              status: groupTaskRuns.status,
              steps: groupTaskRuns.steps,
            })
            .from(groupTaskRuns)
            .where(eq(groupTaskRuns.id, runId))
        : [];
      const words = card?.delivered as DeliverableRef | null | undefined;
      return {
        卡: card?.status,
        交了:
          words?.wordsOnly === true
            ? WORDS_SAID.get(words.notes?.[0] ?? "")
            : card?.delivered != null,
        ...(run ? { 流程: run.status, 写着: run.steps[0]?.error } : {}),
      };
    });
  let atClosing: Record<string, unknown> = {};
  seesClosing.set(id, async () => {
    atClosing = await look();
  });
  /** 做一件会让员工接着做一轮的事，等那一轮的卡写好。答卡刚收好时看到的。 */
  const carriesOn = async (happens: () => Promise<unknown>) => {
    const before = closings;
    await happens();
    await until(() => closings > before, "接着做的那一轮收卡");
    await Bun.sleep(50);
    return atClosing;
  };
  const answers =
    (status: "completed" | "cancelled" | "expired") => async () => {
      computer.handoff = { ...computer.handoff, status };
      await Promise.all(await sweep.tick());
    };
  const tick = createApprovalResumeTick({
    approvalQueue: createWorkQueue(database),
    approvalOwner: `t-${id}`,
    approvalService: service,
    executeApprovedAction: async () => {
      if (held) await service.gate(held as never);
      did.批准的动作 += 1;
      return script.approvedSays ?? "发出去了";
    },
    database,
    responsibilityStore: {},
    groupConversations: {
      continueWaiting: (_id: string, run: () => unknown) => run(),
    },
    approvalContinuationRunner: runTurn,
    channelStore: { recordActivity: async () => undefined },
    actorFor: async () => ({ id }),
    notify: async () => undefined,
    pipeline,
    automations: store,
    board,
    say: async () => true,
  } as unknown as Parameters<typeof createApprovalResumeTick>[0]);
  const answerTick = createPersonResponseTick({
    approvalQueue: createWorkQueue(database),
    personResponseOwner: `a-${id}`,
    authoriseQuestion: async () => undefined,
    approvalContinuationRunner: runTurn,
    responsibilityStore: {},
    responsibilityAnswerTurn: () => runTurn,
    sourceForCoordinationRun: async () => null,
    channelStore: {},
    actorFor: async () => ({ id }),
    notify: async () => undefined,
    board,
    calledOff: (tenantId: string, initiator: AuditInitiator | undefined) =>
      runCalledOff(database, tenantId, initiator),
  } as unknown as Parameters<typeof createPersonResponseTick>[0]);
  /** 流程的一步把活转交给了别的员工：他自己的一张卡，和他是谁叫起的。 */
  const anotherCard = async (runRef: string): Promise<AuditInitiator> => {
    await own(() =>
      board.opened({
        tenantId: id,
        title: "转交的活",
        executorAgentId: second,
        source: "handoff",
        channelRef: `c-${id}`,
        runRef,
      }),
    );
    return {
      kind: "handoff",
      id: bot,
      origin: { kind: "routine", id: `${GROUP_RUN_PREFIX}${runId}` },
    };
  };
  const cardOf = (runRef: string) =>
    own(async () => {
      const [card] = await database
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.runRef, runRef));
      return card?.status;
    });
  return {
    script,
    computer,
    did,
    told,
    /** 员工接着做时另外接下的活。 */
    takenOn: () =>
      own(async () =>
        database
          .select({
            卡: tasks.status,
            还在跟: tasks.tracked,
            写着: tasks.lastError,
          })
          .from(tasks)
          .where(eq(tasks.title, "整理报价")),
      ),
    anotherCard,
    /** 停下来等的那一轮，对话里更早有一件活：发过邮件，也说完了，没有再问什么。 */
    sentBefore: () =>
      asPlatform(async () => {
        const [row] = await database
          .select()
          .from(computerWaits)
          .where(eq(computerWaits.ownerUserId, id));
        const continuation = row?.continuation as { messages: Message[] };
        const messages: Message[] = [
          { id: "b1", role: "user", content: "把合同发给甲" },
          {
            id: "b2",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "b3",
                type: "function",
                function: { name: "mail_send", arguments: "{}" },
              },
            ],
          },
          { id: "b4", role: "tool", toolCallId: "b3", content: "发好了" },
          { id: "b5", role: "assistant", content: "合同发给甲了。" },
          ...continuation.messages,
        ];
        await database
          .update(computerWaits)
          .set({ continuation: { ...continuation, messages } })
          .where(eq(computerWaits.ownerUserId, id));
      }),
    id,
    bot,
    threadId,
    own,
    resuming,
    /** 他在同一段对话里又说了一句，员工做了一轮。停下来等他的，也算说完。 */
    says: (words: string) =>
      own(() =>
        runTurn({
          ownerUserId: id,
          routineId: "chat",
          agentId: bot,
          threadId,
          instruction: "",
          userMessage: { id: randomUUID(), role: "user", content: words },
          initiator: { kind: "person" },
        } as unknown as Parameters<typeof runTurn>[0]).catch(
          (error: unknown) => {
            if (!(error instanceof HeadlessToolSuspension)) throw error;
          },
        ),
      ),
    /** 同上，这一轮报的是这几个事件：它叫过什么、答了什么，都照写的。 */
    saysTo: (
      words: string,
      events: (messages: Message[]) => object[],
      ranAs: string = randomUUID(),
    ) =>
      own(async () => {
        await runner.hydrate();
        const on = { threadId, runId: ranAs };
        const messages = [
          ...runner.getThreadMessages(threadId),
          { id: randomUUID(), role: "user", content: words },
        ] as Message[];
        class Reports extends AbstractAgent {
          override run() {
            return from([
              { type: EventType.RUN_STARTED, ...on },
              ...events(messages),
              { type: EventType.RUN_FINISHED, ...on },
            ] as BaseEvent[]);
          }
        }
        const agent = new Reports({ agentId: bot });
        agent.threadId = threadId;
        agent.setMessages(messages);
        const input = {
          ...on,
          messages,
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        };
        await new Promise<void>((complete, error) =>
          runner.run({ threadId, agent, input }).subscribe({ complete, error }),
        );
        await whenRunPersisted(ranAs);
      }),
    /** 这段对话里以前接下、还在跟的另一件活。 */
    followsAnother: (acceptedAt = new Date(Date.now() - 60_000)) =>
      own(() =>
        followedCard({ tenantId: id, threadRef: threadId, bot, acceptedAt }),
      ),
    cardOf,
    askApproval,
    /** 等本人决定的那个动作，后来写着什么。 */
    decided: () =>
      own(async () => (await approvals.get(id, approvalId))?.result?.content),
    /** 员工问过一句，本人现在才答。 */
    answersQuestion: async (runRef: string) => {
      const key = randomUUID();
      const asked = {
        actorId: id,
        botId: bot,
        threadId: `asked-${id}`,
        runId: runRef,
        question: SAYS.问一句,
        mode: "completed_question",
        initiator: { kind: "routine", id: `${GROUP_RUN_PREFIX}${runId}` },
      };
      const questions = createApprovalQuestions(
        database,
        async () => undefined,
        board,
      );
      await own(async () => {
        await database
          .insert(workItems)
          .values({ kind: "person.question", key, payload: asked });
        await questions.respond(id, key, "用第二版");
        await database
          .update(workItems)
          .set({ runAt: new Date(0) })
          .where(eq(workItems.tenantId, id));
      });
      await asPlatform(answerTick);
      const [left] = await own(() =>
        database
          .select({ finished: workItems.finishedAt })
          .from(workItems)
          .where(
            and(eq(workItems.kind, "person.response"), eq(workItems.key, key)),
          ),
      );
      return left?.finished != null;
    },
    carriesOn,
    answers,
    abort: () => own(() => pipeline.abort({ tenantId: id, runId })),
    handled: () =>
      own(() =>
        pipeline.resume({
          tenantId: id,
          runId,
          output: "我处理完了",
          byPerson: true,
        }),
      ),
    skipped: () =>
      own(async () => {
        await pipeline.skip({ tenantId: id, runId, stepId: "one" });
        await pipeline.advance({ tenantId: id, runId });
      }),
    signsIn: () =>
      own(async () => {
        const [asked] = await database
          .select({ id: signInRequests.id })
          .from(signInRequests)
          .where(eq(signInRequests.ownerUserId, id));
        await signIns.submit(id, asked?.id as string, actor, {
          username: "u",
          password: "p-123456",
        });
      }),
    approve: async (decision: "allow_once" | "deny" = "allow_once") => {
      await own(() => approvals.decide(id, approvalId, decision, "web"));
      await own(() =>
        database
          .update(workItems)
          .set({ runAt: new Date(0) })
          .where(eq(workItems.tenantId, id)),
      );
      await asPlatform(tick);
    },
    look,
  };
}

const DONE = { 卡: "awaiting_review", 交了: true };
const FAILED = { 卡: "failed", 交了: false };
/** 群组流程停着等本人。 */
const PARKED = {
  卡: "running",
  交了: false,
  流程: "awaiting_action",
  写着: undefined,
};
const ABORTED = { ...FAILED, 流程: "aborted" };

describe("没等到本人，已经记成没做完的卡", () => {
  test("请求过期以后员工又请他来，他当场来了、做完了：待查收，交的东西在", async () => {
    const s = await start("自动任务", ["请他来", "请他来", "交图"]);
    expect(await s.look()).toEqual(FAILED);
    await s.carriesOn(async () => {
      const first = s.computer.handoff.id;
      const quick = until(
        () => s.computer.handoff.id !== first,
        "又请他来",
      ).then(() => {
        s.computer.handoff.status = "completed";
      });
      await s.answers("expired")();
      await quick;
    });
    expect(await s.look()).toEqual(DONE);
  }, 30_000);

  test.each([
    [["交图"], DONE],
    [["说没做成"], FAILED],
    [["看一眼", "说没做成"], FAILED],
    // 换了个办法做的，做成没有只有本人看得出来。
    [["发邮件", "说发好了"], { ...DONE, 交了: false }],
  ] as [Move[], Record<string, unknown>][])(
    "他点了取消，员工接着做时%j",
    async (moves, then) => {
      const s = await start("自动任务", ["请他来", ...moves]);
      await s.carriesOn(s.answers("cancelled"));
      expect(await s.look()).toEqual(then);
    },
    30_000,
  );

  test("WakerFlow 的一步照样：没等到记没做完，本人来了、做完了是待查收", async () => {
    const s = await start("WakerFlow", ["请他来", "交图"]);
    expect(await s.look()).toMatchObject(FAILED);
    await s.carriesOn(s.answers("completed"));
    expect(await s.look()).toMatchObject(DONE);
  }, 30_000);

  test("他不批准，员工更新一下计划、说没做成：没做完，不说成待查收", async () => {
    const s = await start("自动任务", ["更新计划", "说没做成"], true);
    await s.carriesOn(() => s.approve("deny"));
    expect(await s.look()).toEqual(FAILED);
  }, 30_000);

  test("他不批准，被拒动作不执行；员工改用其他方式交出结果时不误丢", async () => {
    const s = await start("自动任务", ["交图"], true);
    await s.carriesOn(() => s.approve("deny"));
    expect(s.did.批准的动作).toBe(0);
    expect(await s.look()).toEqual(DONE);
  }, 30_000);

  test("自动任务先批准、又请他来，没等到：记没做完，不说成待查收", async () => {
    const s = await start("自动任务", ["请他来", "说没做成"], true);
    await s.carriesOn(s.approve);
    expect(await s.look()).toEqual(FAILED);
    await s.carriesOn(s.answers("cancelled"));
    expect(await s.look()).toEqual(FAILED);
  }, 30_000);
});

describe("他来了，员工接着做到一半停了", () => {
  test.each([
    ["自动任务", "不说话", { ...DONE, 交了: false }],
    [
      "群组流程",
      "不说话",
      { ...PARKED, 卡: "awaiting_review", 写着: wentOnNote("") },
    ],
    ["自动任务", "模型断了", FAILED],
  ] as const)(
    "%s，发过邮件以后%s：不从头再做一遍，请本人看",
    async (kind, stops, then) => {
      const s = await start(kind, ["请他来", "发邮件", stops, "发邮件", stops]);
      await s.carriesOn(s.answers("completed"));
      await s.answers("completed")();
      await Bun.sleep(100);
      expect(s.did.发邮件).toBe(1);
      expect(await s.look()).toEqual(then);
    },
    30_000,
  );

  test.each([
    ["派了子代理，它发完邮件自己也断了", "派子代理", "发邮件"],
    ["问了本人一句", "问本人", "问本人"],
  ] as const)(
    "%s，模型又断了：不从头再做一遍，请本人看",
    async (_, move, what) => {
      const s = await start("自动任务", [
        "请他来",
        move,
        "模型断了",
        move,
        "说发好了",
      ]);
      await s.carriesOn(s.answers("completed"));
      await s.answers("completed")();
      await Bun.sleep(100);
      expect([s.did[what], s.script.played]).toEqual([1, 3]);
      expect(s.told).toEqual([
        what === "发邮件"
          ? STOPPED_HALF_WAY
          : notBegun(new Error(LIMITED), true),
      ]);
      expect(await s.look()).toEqual(FAILED);
    },
    30_000,
  );

  test.each(["自动任务", "群组流程"] as const)(
    "%s，只看过页面、更新过计划模型就断了：什么也没做过，自己再试，做成了",
    async (kind) => {
      const s = await start(kind, [
        "请他来",
        "看一眼",
        "更新计划",
        "模型断了",
        "发邮件",
        "说发好了",
      ]);
      for (let tick = 0; tick < 2; tick += 1) {
        await s.answers("completed")();
        await Bun.sleep(100);
      }
      expect([s.did.发邮件, s.script.played]).toEqual([1, 6]);
      expect(await s.look()).toMatchObject({ 卡: "awaiting_review" });
    },
    30_000,
  );
});

describe("他来了，员工还没动手，模型就限流了", () => {
  const limited = new Error(LIMITED);

  test("只问了本人一句：写还没开始、等他答，不从头再问一遍，也不叫他先核对", async () => {
    const s = await start("自动任务", ["请他来", "问本人", "模型断了"]);
    await s.carriesOn(s.answers("completed"));
    await s.answers("completed")();
    await Bun.sleep(100);
    expect([s.did.问本人, s.script.played]).toEqual([1, 3]);
    expect(s.told).toEqual([notBegun(limited, true)]);
    expect(s.told[0]).toContain("限流");
    expect(await s.look()).toEqual(FAILED);
  }, 30_000);

  test.each([
    ["问了本人一句", "问本人", NOT_BEGUN_ASKED_IN_STEP],
    ["接下了活", "接下活", NOT_BEGUN_IN_STEP],
  ] as const)(
    "群组流程里%s：那一步上写还没开始",
    async (_, move, note) => {
      const s = await start("群组流程", ["请他来", move, "模型断了"]);
      await s.carriesOn(s.answers("completed"));
      await Bun.sleep(100);
      expect(await s.look()).toMatchObject({
        流程: "awaiting_action",
        写着: note,
      });
    },
    30_000,
  );

  test("接下了活：那张卡也收掉、写明还没开始，不留着一直在跟", async () => {
    const s = await start("自动任务", ["请他来", "接下活", "模型断了"]);
    await s.carriesOn(s.answers("completed"));
    await s.answers("completed")();
    await Bun.sleep(100);
    expect(s.script.played).toBe(3);
    expect(s.told).toEqual([notBegun(limited, false)]);
    expect(await s.takenOn()).toEqual([
      {
        卡: "failed",
        还在跟: false,
        写着: expect.stringContaining("还没开始做"),
      },
    ]);
  }, 30_000);

  test("接下活、又发了邮件才限流：可能动过手了，请他先核对；那张卡照旧跟着，不叫他重新交代", async () => {
    const s = await start("自动任务", [
      "请他来",
      "接下活",
      "发邮件",
      "模型断了",
    ]);
    await s.carriesOn(s.answers("completed"));
    await Bun.sleep(100);
    expect(s.told).toEqual([STOPPED_HALF_WAY_FOLLOWED]);
    expect(await s.takenOn()).toMatchObject([{ 还在跟: true }]);
  }, 30_000);

  test("只看过页面，一直限流：自己再试，试到头了在对话里说还没开始", async () => {
    const tries = MAX_RESUME_ATTEMPTS;
    const s = await start(
      "自动任务",
      [
        "请他来",
        ...Array.from({ length: tries }, () => ["看一眼", "模型断了"] as const),
        "发邮件",
      ].flat() as Move[],
    );
    for (let tried = 1; tried <= tries + 1; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
      expect(s.told).toEqual(tried < tries ? [] : [notBegun(limited, false)]);
    }
    expect([s.did.发邮件, s.script.played]).toEqual([0, 1 + 2 * tries]);
    expect(await s.look()).toEqual(FAILED);
  }, 60_000);

  test("他登录好了，员工还没动手就限流：没有人会再叫它，当场写还没开始", async () => {
    const s = await start("群组流程", ["请他登录", "看一眼", "模型断了"]);
    s.script.unheard = "这一轮没有做完";
    await s.carriesOn(s.signsIn);
    await Bun.sleep(100);
    expect(await s.look()).toMatchObject({
      流程: "awaiting_action",
      写着: NOT_BEGUN_IN_STEP,
    });
  }, 30_000);
});

describe("请他来以前已经动过手，他来了以后一动手模型就限流", () => {
  const limited = new Error(LIMITED);
  const before = { before: true, asked: false, followed: false };

  test("发过邮件，一直限流：写以前动过手、请他先看看，不说什么都没有改动", async () => {
    const s = await start("自动任务", [
      "发邮件",
      "请他来",
      ...Array.from({ length: MAX_RESUME_ATTEMPTS }, () => "模型断了" as const),
    ]);
    for (let tried = 1; tried <= MAX_RESUME_ATTEMPTS; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
    }
    expect(s.did.发邮件).toBe(1);
    expect(s.told).toEqual([actedBefore(limited, false)]);
    expect(s.told[0]).not.toContain("什么都没有改动");
    expect(s.told[0]).toContain("限流");
    expect(await s.look()).toEqual(FAILED);
  }, 30_000);

  test.each([
    ["又问了他一句", ["发邮件", "请他来", "问本人", "模型断了"], true],
    ["请他登录，头一次就限流", ["发邮件", "请他登录", "模型断了"], false],
  ] as [string, Move[], boolean][])(
    "群组流程，发过邮件，%s：那一步上写以前动过手",
    async (_, moves, asked) => {
      const s = await start("群组流程", moves);
      s.script.unheard = "这一轮没有做完";
      await s.carriesOn(
        moves[1] === "请他登录" ? s.signsIn : s.answers("completed"),
      );
      await Bun.sleep(100);
      const { 写着 } = await s.look();
      expect(写着).toBe(brokeOffInStep({ ...before, asked }));
      expect(写着).toContain("已经动过手");
      expect(写着).not.toContain("什么都没有改动");
    },
    30_000,
  );

  test("发邮件的是更早交代、说完了的一件：只说这次交代的还没开始，不说什么都没有改动，以前做过的不用再交代", async () => {
    const s = await start("自动任务", [
      "请他来",
      ...Array.from({ length: MAX_RESUME_ATTEMPTS }, () => "模型断了" as const),
    ]);
    await s.sentBefore();
    for (let tried = 1; tried <= MAX_RESUME_ATTEMPTS; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
    }
    expect(s.told).toEqual([notBegun(limited, false, false, true)]);
    expect(s.told[0]).toContain("这次交代的还没开始做");
    expect(s.told[0]).toContain("以前做过的不用再交代");
    expect(s.told[0]).not.toContain("什么都没有改动");
  }, 30_000);

  test("更早动过手，这次刚接下活就限流：那张卡也只说这次交代的还没开始", async () => {
    const s = await start("自动任务", ["请他来", "接下活", "模型断了"]);
    await s.sentBefore();
    await s.carriesOn(s.answers("completed"));
    await Bun.sleep(100);
    expect(s.told).toEqual([notBegun(limited, false, false, true)]);
    expect(await s.takenOn()).toEqual([
      {
        卡: "failed",
        还在跟: false,
        写着: "员工接下以后出错停了，这次交代的还没开始做；以前做过的不用再交代。",
      },
    ]);
  }, 30_000);

  const breaks = (times: number) =>
    Array.from({ length: times }, () => "模型断了" as const);
  type Waited = Awaited<ReturnType<typeof start>>;
  const comes = async (s: Waited, times = MAX_RESUME_ATTEMPTS) => {
    for (let tried = 1; tried <= times; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
    }
  };
  const WAITED = [
    ["先把邮件发了", "不等了，先把邮件发了", ["发邮件", "说发好了"], true],
    ["只让他看了一眼", "到哪一步了？", ["看一眼", "说没做成"], false],
  ] as [string, string, Move[], boolean][];
  test.each(WAITED)(
    "停着等他的时候他%s：后来一直限流，照实说做过没有",
    async (_, words, moves, acted) => {
      const s = await start(
        "自动任务",
        ["请他来", ...moves, ...breaks(MAX_RESUME_ATTEMPTS)],
        false,
        undefined,
        {},
      );
      await s.says(words);
      await comes(s);
      expect(s.told).toEqual([
        acted ? actedMeanwhile(limited, false) : notBegun(limited, false),
      ]);
      expect(s.told[0]?.includes("什么都没有改动")).toBe(!acted);
    },
    30_000,
  );

  test.each(WAITED)(
    "停着等他的时候他%s，后来刚接下活就限流：那张卡也照实说",
    async (_, words, moves, acted) => {
      const s = await start(
        "自动任务",
        ["请他来", ...moves, "接下活", "模型断了"],
        false,
        undefined,
        {},
      );
      await s.says(words);
      await s.carriesOn(s.answers("completed"));
      await Bun.sleep(100);
      expect(s.told).toEqual([
        acted ? actedMeanwhile(limited, false) : notBegun(limited, false),
      ]);
      const [card] = await s.takenOn();
      expect(card?.卡).toBe("failed");
      expect(card?.写着?.includes("请先看看做到哪了")).toBe(acted);
      expect(card?.写着?.includes("什么都没有改动")).toBe(!acted);
    },
    30_000,
  );

  test.each(WAITED)(
    "停着等他登录的时候他%s，他登录好了一限流就不再叫它：当场照实说做过没有",
    async (_, words, moves, acted) => {
      const s = await start(
        "自动任务",
        ["请他登录", ...moves, "模型断了"],
        false,
        undefined,
        {},
      );
      s.script.unheard = "你处理完登录以后，这件事没能接着做：429";
      await s.says(words);
      await s.signsIn();
      await until(() => s.told.length > 0, "对话里说一句");
      expect(s.told).toEqual([
        acted ? actedMeanwhile(limited, false) : notBegun(limited, false),
      ]);
    },
    30_000,
  );

  const TWICE: [
    string,
    Move,
    (s: Waited) => Promise<unknown>,
    { mailAsks?: boolean; numbered?: boolean }?,
  ][] = [
    ["请他来，他来了", "请他来", (s) => s.answers("completed")()],
    [
      "请他来，他来了，编号每一轮都从头编起",
      "请他来",
      (s) => s.answers("completed")(),
      { numbered: true },
    ],
    [
      "请他来的时候一口气还叫了别的，没有轮到，他来了",
      "请他来，同时发邮件",
      (s) => s.answers("completed")(),
    ],
    ["请他登录，他登录好了", "请他登录", (s) => s.signsIn()],
    [
      "请他批准，他没有批准",
      "发邮件",
      (s) => s.approve("deny"),
      { mailAsks: true },
    ],
  ];
  test.each(
    TWICE.flatMap(([first, ...how]) =>
      WAITED.map(
        ([did, ...rest]) =>
          [did, first, rest, how] as [string, string, typeof rest, typeof how],
      ),
    ),
  )(
    "头一回停着等他的时候他%s（%s），接着做又停下来请他来：后来一直限流，照实说做过没有",
    async (_, __, [words, moves, acted], [stops, comesBack, talks = {}]) => {
      const s = await start(
        "自动任务",
        [stops, ...moves, "请他来", ...breaks(MAX_RESUME_ATTEMPTS)],
        false,
        undefined,
        talks,
      );
      await s.says(words);
      await comesBack(s);
      await until(() => s.script.played === moves.length + 2, "又停下来请他来");
      await Bun.sleep(100);
      await comes(s);
      expect(s.did.发邮件).toBe(acted ? 1 : 0);
      expect(s.told.at(-1)).toBe(
        acted ? actedMeanwhile(limited, false) : notBegun(limited, false),
      );
    },
    30_000,
  );

  // 内存里只留最近一百轮：再往后，每一轮都把更早的话整段再带一遍。
  test.each([
    ["以前只有一轮", 1, false],
    ["以前有一百多轮", 105, false],
    ["以前有一百多轮，他来了刚接下活就限流，那张卡也照实说", 105, true],
  ])(
    "邮件发了还没说完就被他下一句顶掉，那一轮不在对话里；接着停下来请他来，后来一直限流：叫他先看看，不说还没开始（%s）",
    async (_, rounds, taken) => {
      const s = await start(
        "自动任务",
        [
          ...Array.from({ length: rounds }, () => "说发好了" as const),
          "发邮件",
          "说发好了",
          "请他来",
          ...(taken
            ? (["接下活", "模型断了"] as const)
            : breaks(MAX_RESUME_ATTEMPTS)),
        ],
        false,
        undefined,
        {},
      );
      for (let round = 1; round < rounds; round += 1)
        await s.says(`看看第 ${round} 天的天气`);
      const over = Promise.withResolvers<void>();
      s.script.onMail = () => {
        s.script.pause = over.promise;
      };
      const first = s.says("给客户发报价").catch(() => undefined);
      await until(() => s.script.played === rounds + 2, "邮件发了，正在说");
      s.script.pause = undefined;
      await s.says("快一点");
      over.resolve();
      await first;
      if (taken) {
        await s.carriesOn(s.answers("completed"));
        await Bun.sleep(100);
        const [card] = await s.takenOn();
        expect(card?.写着).toContain("请先看看做到哪了");
      } else await comes(s);
      expect(s.did.发邮件).toBe(1);
      expect(s.told.at(-1)).toBe(actedMeanwhile(limited, false));
    },
    60_000,
  );

  test("在别处运行的员工，编号每一轮都从头编起：头一轮自己发了邮件，他又说一句，这一轮请他来，后来一直限流：叫他先看看，不说还没开始", async () => {
    const s = await start(
      "自动任务",
      [
        "说发好了",
        "自己发邮件",
        "自己看一眼，再请他来",
        ...breaks(MAX_RESUME_ATTEMPTS),
      ],
      false,
      undefined,
      {},
    );
    await s.says("给甲和乙发报价");
    await s.says("继续");
    await comes(s);
    expect(s.told.at(-1)).toBe(actedMeanwhile(limited, false));
  }, 30_000);

  test("头一回停着等他的时候发了邮件，第二回他来了刚接下活就限流：那张卡也照实说", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "发邮件", "说发好了", "请他来", "接下活", "模型断了"],
      false,
      undefined,
      {},
    );
    await s.says("不等了，先把邮件发了");
    await s.answers("completed")();
    await Bun.sleep(100);
    await s.carriesOn(s.answers("completed"));
    await Bun.sleep(100);
    expect(s.told.at(-1)).toBe(actedMeanwhile(limited, false));
    const [card] = await s.takenOn();
    expect(card?.写着).toContain("请先看看做到哪了");
  }, 30_000);

  test("邮件是更早那件发的，停着等他的时候只看了一眼：只说这次交代的还没开始", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "看一眼", "说没做成", ...breaks(MAX_RESUME_ATTEMPTS)],
      false,
      undefined,
      {},
    );
    await s.sentBefore();
    await s.says("到哪一步了？");
    await comes(s);
    expect(s.told).toEqual([notBegun(limited, false, false, true)]);
  }, 30_000);

  test("停着等他的时候他批准了更早那封邮件，服务器替员工发了：后来一直限流，不说什么都没有改动", async () => {
    const s = await start(
      "自动任务",
      ["发邮件", "请他来", "说发好了", ...breaks(MAX_RESUME_ATTEMPTS)],
      false,
      "把合同发给甲",
      { mailAsks: true },
    );
    await s.says("登录后台查一下今天的订单");
    await s.approve();
    expect(s.did.批准的动作).toBe(1);
    await comes(s);
    expect(s.told).toEqual([actedMeanwhile(limited, false)]);
  }, 30_000);

  test("停着等他的时候员工发了邮件，那一轮又被他下一句顶掉：后来一直限流，不说什么都没有改动", async () => {
    const s = await start(
      "自动任务",
      [
        "请他来",
        "发邮件",
        "说发好了",
        "说没做成",
        ...breaks(MAX_RESUME_ATTEMPTS),
      ],
      false,
      undefined,
      {},
    );
    const over = Promise.withResolvers<void>();
    s.script.onMail = () => {
      s.script.pause = over.promise;
    };
    const first = s.says("先把合同发给甲").catch(() => undefined);
    await until(() => s.did.发邮件 === 1, "邮件发出去");
    await Bun.sleep(50);
    s.script.pause = undefined;
    await s.says("到哪一步了？");
    over.resolve();
    await first;
    await comes(s);
    expect(s.told).toEqual([actedMeanwhile(limited, false)]);
  }, 30_000);

  test.each([
    ["记下了发过邮件", true],
    ["什么都没来得及记", false],
  ])(
    "停着等他的时候另外交代的一轮随服务器重启断了，%s：不说什么都没有改动",
    async (_, written) => {
      const s = await start(
        "自动任务",
        ["请他来", "问本人", "模型断了"],
        false,
        undefined,
        { numbered: true },
      );
      s.script.numbered = false;
      const runId = randomUUID();
      await s.own(async () => {
        const writer = new RunEventWriter(database, {
          tenant: s.id,
          threadId: s.threadId,
          runId,
          agentId: s.bot,
          startedAt: Date.now() - 60_000,
        });
        const call = { toolCallId: "call_0" };
        writer.push({
          type: EventType.RUN_STARTED,
          threadId: s.threadId,
          runId,
        } as BaseEvent);
        if (written)
          for (const event of [
            {
              type: EventType.TOOL_CALL_START,
              ...call,
              toolCallName: "mail_send",
            },
            { type: EventType.TOOL_CALL_END, ...call },
          ] as BaseEvent[])
            writer.push(event);
        await writer.flush();
        await database
          .update(threadRunLiveness)
          .set({ heartbeatAt: new Date(Date.now() - 60_000) })
          .where(eq(threadRunLiveness.runId, runId));
      });
      await s.answers("completed")();
      await Bun.sleep(100);
      expect(s.told).toEqual([actedMeanwhile(limited, true)]);
    },
    30_000,
  );

  const step = (id: string, name: string, content: string) => () => [
    { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name },
    { type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: "{}" },
    { type: EventType.TOOL_CALL_END, toolCallId: id },
    {
      type: EventType.TOOL_CALL_RESULT,
      messageId: randomUUID(),
      toolCallId: id,
      content,
    },
  ];
  const mailed = (id: string = randomUUID()) => step(id, "mail_send", "发好了");
  /** 停着等他的时候发过邮件，后来一直限流。 */
  const waited = (numbered = false) =>
    start(
      "自动任务",
      ["请他来", ...breaks(MAX_RESUME_ATTEMPTS)],
      false,
      undefined,
      { numbered },
    );
  const didThings = [actedMeanwhile(limited, false)];

  test("停着等他的时候发过邮件，编号和请他来的那一步一样：不说什么都没有改动", async () => {
    const s = await waited(true);
    await s.saysTo("先把邮件发了", mailed("call_0"));
    await comes(s);
    expect(s.told).toEqual(didThings);
  }, 30_000);

  test.each([["前"], ["后"]])(
    "停着等他的时候发过邮件，%s一轮看了一眼用的是同一个编号：不说什么都没有改动",
    async (looked) => {
      const s = await waited();
      const look = () =>
        s.saysTo("到哪一步了？", step("call_0", "computer_snapshot", "登录页"));
      if (looked === "前") await look();
      await s.saysTo("先把邮件发了", mailed("call_0"));
      if (looked === "后") await look();
      await comes(s);
      expect(s.told).toEqual(didThings);
    },
    30_000,
  );

  test.each([
    ["发过邮件", "mail_send", randomUUID(), true],
    ["发过邮件，编号和请他来的那一步一样", "mail_send", "call_0", true],
    ["只看了一眼", "computer_snapshot", randomUUID(), false],
  ])(
    "停着等他的时候%s，只写进了对话、没有报过这一步：照实说做过没有",
    async (_, name, id, acted) => {
      const s = await waited(id === "call_0");
      await s.saysTo("接着做", (messages) => [
        {
          type: EventType.MESSAGES_SNAPSHOT,
          messages: [
            ...messages,
            {
              id: `a-${id}`,
              role: "assistant",
              content: "",
              toolCalls: [
                { id, type: "function", function: { name, arguments: "{}" } },
              ],
            },
            { id: `t-${id}`, role: "tool", toolCallId: id, content: "好了" },
          ],
        },
      ]);
      await comes(s);
      expect(s.told).toEqual([
        acted ? actedMeanwhile(limited, false) : notBegun(limited, false),
      ]);
    },
    30_000,
  );

  test("停着等他的时候他批准了发邮件，编号都从头编起：不说什么都没有改动，刚接下的那张卡也一样", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "发邮件", "说发好了", "接下活", "模型断了"],
      false,
      undefined,
      { mailAsks: true, numbered: true },
    );
    await s.says("先把邮件发了");
    await s.approve();
    expect(s.did.批准的动作).toBe(1);
    s.script.numbered = false;
    await s.carriesOn(s.answers("completed"));
    await Bun.sleep(100);
    expect(s.told).toEqual(didThings);
    const [card] = await s.takenOn();
    expect(card?.写着).toContain("请先看看做到哪了");
  }, 30_000);

  test("停着等他的时候叫了发邮件，还没答就断了，请他来的答复倒写上了：编号一样也不当成没有做", async () => {
    const s = await waited(true);
    const [start, args, end, result] = mailed("call_0")() as [
      object,
      object,
      object,
      object,
    ];
    await s.saysTo("先把邮件发了", () => [start, args, end]);
    await s.saysTo("到哪一步了？", () => [
      { ...result, content: `${DECLINED_BY_PERSON}没空` },
    ]);
    await comes(s);
    expect(s.told).toEqual(didThings);
  }, 30_000);

  test.each([[true], [false]])(
    "停着等他的时候他不批准发邮件，又叫了一次没答就断了，不批准那句再报一遍：不当成第二次也没有做（编号从头编起：%p）",
    async (numbered) => {
      const s = await waited(numbered);
      const mail = mailed("call_0")() as object[];
      const no = { ...mail[3], content: DECLINED_BY_PERSON };
      await s.saysTo("把邮件发了", () => [...mail.slice(0, 3), no]);
      await s.saysTo("那还是发吧", () => mail.slice(0, 3));
      await s.saysTo("到哪一步了？", () => [no]);
      await comes(s);
      expect(s.told).toEqual(didThings);
    },
    30_000,
  );

  test("停着等他的时候看了一眼，同一个结果报了两遍：还是没有动过手", async () => {
    const s = await waited();
    const look = step("look", "computer_snapshot", "登录页")() as object[];
    await s.saysTo("到哪一步了？", () => look);
    await s.saysTo("看到什么了？", () => look.slice(3));
    await comes(s);
    expect(s.told).toEqual([notBegun(limited, false, false, false)]);
  }, 30_000);

  test("停着等他的时候看了一眼，结果是下一轮才写上的：还是没有动过手", async () => {
    const s = await waited();
    const [start, args, end, result] = step(
      "look",
      "computer_snapshot",
      "登录页",
    )() as [object, object, object, object];
    await s.saysTo("到哪一步了？", () => [start, args, end]);
    await s.saysTo("看到什么了？", () => [result]);
    await comes(s);
    expect(s.told).toEqual([notBegun(limited, false, false, false)]);
  }, 30_000);

  test("停着等他的时候发过邮件，数据库的钟比服务器快几秒：不说什么都没有改动", async () => {
    const s = await waited();
    const ranAs = randomUUID();
    await s.saysTo("先把邮件发了", mailed(), ranAs);
    await s.own(() =>
      database
        .update(threadRuns)
        .set({ createdAt: new Date(Date.now() + 5_000) })
        .where(eq(threadRuns.id, ranAs)),
    );
    await comes(s);
    expect(s.told).toEqual(didThings);
  }, 30_000);

  test("请他来的同时派了子代理，子代理发了邮件：后来一直限流，不说什么都没有改动", async () => {
    const s = await start(
      "自动任务",
      ["请他来，同时派子代理", ...breaks(MAX_RESUME_ATTEMPTS)],
      false,
      undefined,
      {},
    );
    expect(s.did.发邮件).toBe(1);
    await comes(s);
    expect(s.told).toEqual([actedBefore(limited, false)]);
  }, 30_000);

  test("限流到只剩最后一次时他正和员工说话：不算一次，说完了照样接着做", async () => {
    const s = await start(
      "自动任务",
      [
        "请他来",
        ...breaks(MAX_RESUME_ATTEMPTS - 1),
        "发邮件",
        "说没做成",
        "说发好了",
      ],
      false,
      undefined,
      {},
    );
    await comes(s, MAX_RESUME_ATTEMPTS - 1);
    const over = Promise.withResolvers<void>();
    s.script.onMail = () => {
      s.script.pause = over.promise;
    };
    const talking = s.says("先把合同发给甲");
    await until(() => s.did.发邮件 === 1, "邮件发出去");
    await comes(s, 2);
    const meanwhile = [...s.told];
    over.resolve();
    await talking;
    expect(meanwhile).toEqual([]);
    s.script.pause = undefined;
    await comes(s, 1);
    expect(s.told).toEqual([SAYS.说发好了]);
  }, 30_000);

  test("查做过什么的时候数据库出错：照样告诉他没做成，不说什么都没有改动，也不再问他一遍", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "问本人", "模型断了", "问本人", "模型断了"],
      false,
      undefined,
      {},
    );
    s.resuming.database = new Proxy(database, {
      get: (target, key, receiver) =>
        key === "select"
          ? (fields: Record<string, unknown>) => {
              if (fields && "content" in fields)
                throw new Error("canceling statement due to statement timeout");
              return target.select(fields as never);
            }
          : Reflect.get(target, key, receiver),
    });
    await comes(s, 2);
    expect(s.did.问本人).toBe(1);
    expect(s.told).toEqual([actedMeanwhile(limited, true)]);
  }, 30_000);

  test("群组流程的一步里也有更早的一件：重新开是整步从头来，写先看看", async () => {
    const s = await start("群组流程", ["请他来", "模型断了"]);
    await s.sentBefore();
    s.script.unheard = "这一轮没有做完";
    await s.carriesOn(s.answers("completed"));
    await Bun.sleep(100);
    expect(await s.look()).toMatchObject({ 写着: brokeOffInStep(before) });
  }, 30_000);

  test("以前批准过的动作已经替他做了：那一步上也写动过手", async () => {
    const s = await start("群组流程", ["请他登录", "模型断了"], true);
    await s.carriesOn(s.approve);
    s.script.unheard = "这一轮没有做完";
    await s.carriesOn(s.signsIn);
    await Bun.sleep(100);
    expect(await s.look()).toMatchObject({
      流程: "awaiting_action",
      写着: brokeOffInStep(before),
    });
  }, 30_000);
});

describe("活早就接下了、卡还在跟，他来了以后员工还没动手就限流", () => {
  test("自动任务：说它到时间会自己接着做，不叫他重新交代，那张卡照旧跟着", async () => {
    const s = await start("自动任务", [
      "接下活",
      "请他来",
      ...Array.from({ length: MAX_RESUME_ATTEMPTS }, () => "模型断了" as const),
    ]);
    for (let tried = 1; tried <= MAX_RESUME_ATTEMPTS; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
    }
    expect(s.told).toEqual([notBegun(new Error(LIMITED), false, true)]);
    expect(s.told[0]).toContain("不用重新交代");
    expect(await s.takenOn()).toMatchObject([{ 还在跟: true }]);
  }, 30_000);

  test("跟着的是这段对话里的另一件活：这一件没有人会再叫，照实写还没开始", async () => {
    const s = await start("自动任务", [
      "请他来",
      ...Array.from({ length: MAX_RESUME_ATTEMPTS }, () => "模型断了" as const),
    ]);
    await s.followsAnother();
    for (let tried = 1; tried <= MAX_RESUME_ATTEMPTS; tried += 1) {
      await s.answers("completed")();
      await Bun.sleep(50);
    }
    expect(s.told).toEqual([notBegun(new Error(LIMITED), false)]);
    expect(s.told[0]).not.toContain("不用重新交代");
  }, 30_000);

  test("认的是这件活自己的卡：这一轮的，催办叫起来的，或者最后接下的；等本人的不算还在跟", async () => {
    const id = `late-${randomUUID()}`;
    made.push(id);
    await asPlatform(() =>
      database.insert(users).values({ id, email: `${id}@example.test` }),
    );
    const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 0, minute));
    await runAsTenant(id, async () => {
      const card = (
        minute: number,
        more: { runRef?: string; status?: "running" | "needs_action" } = {},
      ) =>
        followedCard({
          tenantId: id,
          threadRef: "room",
          bot: "bot",
          acceptedAt: at(minute),
          ...more,
        });
      const first = await card(1);
      const waiting = await card(2, { status: "needs_action" });
      await card(3, { runRef: "round" });
      const followed = (
        snapshot: object,
        tookOn = false,
        until = at(9),
      ): Promise<boolean> =>
        stillFollowed(
          database,
          { ownerUserId: id, botId: "bot" } as never,
          { threadId: "room", runId: "none", ...snapshot } as never,
          tookOn,
          until,
        );
      const nudged = (taskId: string) => ({
        initiator: { kind: "routine", id: `${NUDGE_RUN_PREFIX}${taskId}` },
      });
      expect(await followed({})).toBe(false);
      expect(await followed({ runId: "round" })).toBe(true);
      expect(await followed({ cardRef: "round" })).toBe(true);
      expect(await followed(nudged(first))).toBe(true);
      expect(await followed(nudged(waiting))).toBe(false);
      // 最后接下的那一张，不是随便哪一张。
      expect(await followed({}, true)).toBe(true);
      expect(await followed({}, true, at(2))).toBe(false);
      expect(await followed({}, true, at(1))).toBe(true);
      expect(await followed({}, true, at(0))).toBe(false);
      expect(await followed({ threadId: "elsewhere" }, true)).toBe(false);
      // 接下以后他又说了一句，叫起来的那一轮：卡上记着它，也是这件活的。
      await database.insert(taskEvents).values({
        tenantId: id,
        taskId: first,
        kind: "run_ended",
        actor: "system",
        detail: { runId: "later" },
      });
      expect(await followed({ runId: "later" })).toBe(true);
    });
  });

  test("群组流程：那一步上写先不要重新开，免得做两遍", async () => {
    const s = await start("群组流程", ["接下活", "请他登录", "模型断了"]);
    s.script.unheard = "这一轮没有做完";
    await s.carriesOn(s.signsIn);
    await Bun.sleep(100);
    expect(await s.look()).toMatchObject({
      流程: "awaiting_action",
      写着: STILL_FOLLOWED_IN_STEP,
    });
    expect(STILL_FOLLOWED_IN_STEP).toContain("先不要重新开");
    expect(await s.takenOn()).toMatchObject([{ 还在跟: true }]);
  }, 30_000);
});

describe("本人没来，员工用一段话作答", () => {
  const ASK = "登录后台，查一下明天北京的天气";
  /** 卡上照实写着只有一段话。 */
  const ANSWERED = { ...DONE, 交了: "只有一段话" };
  test.each([
    [
      "要的就是答复，写死答全了、怎么查的：待查收",
      ASK,
      ["看一眼", "交出答复"],
      ANSWERED,
    ],
    // 服务器不猜话里答上了没有。
    ["只说了一段话，没写明答全了：没做完", ASK, ["看一眼", "说出答案"], FAILED],
    ["要的是答复，没做成：没做完", ASK, ["看一眼", "说没做成"], FAILED],
    ["写了结论，结论是没做完：没做完", ASK, ["看一眼", "结论是没做完"], FAILED],
    ["要的是答复，又问他一句：还没做完", ASK, ["问一句"], FAILED],
    [
      "还要一份文件，只给了答复：没做完",
      `${ASK}，做成表格`,
      ["看一眼", "交出答复"],
      FAILED,
    ],
    ["要文件，真交了：待查收", `${ASK}，做成表格`, ["交图"], DONE],
    [
      "要动手，只说了话：没做完",
      "去店铺后台点一下续费按钮",
      ["看一眼", "说出答案"],
      FAILED,
    ],
    [
      "要的是答复，话说到一半被截断：没做完",
      ASK,
      ["看一眼", "说到一半"],
      FAILED,
    ],
    [
      "还要动手，真发了：待查收",
      `${ASK}，发给客户`,
      ["发邮件", "说出答案"],
      { ...DONE, 交了: false },
    ],
    [
      "发过邮件，又写答全了：待查收，不说没有动手",
      ASK,
      ["发邮件", "交出答复"],
      { ...DONE, 交了: false },
    ],
    [
      "子代理发完邮件才断，答的是没做成，又写答全了：待查收，叫他先核对",
      ASK,
      ["派子代理", "交出答复"],
      { ...DONE, 交了: "一段话，先核对" },
    ],
  ] as [string, string, Move[], Record<string, unknown>][])(
    "%s",
    async (_, ask, moves, then) => {
      const s = await start("自动任务", ["请他来", ...moves], false, ask);
      expect(await s.look()).toEqual(FAILED);
      await s.carriesOn(s.answers("cancelled"));
      expect(await s.look()).toEqual(then);
    },
    30_000,
  );

  test("要的就是答复，还没说模型就断了：没做完；自己再试，答全了才是待查收", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "更新计划", "模型断了", "交出答复"],
      false,
      ASK,
    );
    await s.answers("cancelled")();
    await Bun.sleep(100);
    expect(await s.look()).toEqual(FAILED);
    // 什么都没做过，自己再试，这回答全了。
    await s.carriesOn(s.answers("cancelled"));
    expect(await s.look()).toEqual(ANSWERED);
  }, 30_000);

  test("他批准的那一步没有收到结果，员工又写答全了：不说没有动手，叫他先核对", async () => {
    const s = await start("自动任务", ["看一眼", "交出答复"], true, ASK);
    s.script.approvedSays = JSON.stringify({
      ok: false,
      error: "这项操作可能已经执行，但没有收到结果。",
      outcomeUnknown: true,
    });
    await s.carriesOn(s.approve);
    expect(s.did.批准的动作).toBe(1);
    expect(await s.look()).toEqual({ ...DONE, 交了: "一段话，先核对" });
  }, 30_000);

  test("他不批准，员工换个办法查到了、答全了：待查收", async () => {
    const s = await start("自动任务", ["看一眼", "交出答复"], true, ASK);
    await s.carriesOn(() => s.approve("deny"));
    expect(await s.look()).toEqual(ANSWERED);
  }, 30_000);

  test("群组流程的一步：卡待查收，那一步写明员工说了什么，等他点", async () => {
    const s = await start(
      "群组流程",
      ["请他来", "看一眼", "交出答复"],
      false,
      ASK,
    );
    await s.carriesOn(s.answers("cancelled"));
    expect(await s.look()).toEqual({
      ...ANSWERED,
      流程: "awaiting_action",
      写着: wentOnNote(SAYS.交出答复),
    });
    // 本人自己做完、点了「我处理完了」：卡上不再写这件活还没有做完。
    await s.handled();
    expect(await s.look()).toMatchObject({
      流程: "done",
      卡: "awaiting_review",
      交了: false,
    });
  }, 30_000);

  test("群组流程的一步，他不批准以后员工答全了：流程收这一步时，卡上那句话还在", async () => {
    const s = await start("群组流程", ["看一眼", "交出答复"], true, ASK);
    await s.carriesOn(() => s.approve("deny"));
    for (let i = 0; i < 100 && (await s.look()).流程 === "running"; i += 1)
      await Bun.sleep(20);
    // 流程记下这一步以后，才再收一次卡（`pipeline/store.ts` `closeCard`）。
    await Bun.sleep(200);
    expect(await s.look()).toMatchObject({
      卡: ANSWERED.卡,
      交了: ANSWERED.交了,
    });
  }, 30_000);

  test.each([
    ["老实说没做成：没做完", ["看一眼", "说没做成"], "failed"],
    ["换个办法真的发了：待查收", ["发邮件", "说发好了"], "awaiting_review"],
  ] as const)(
    "群组流程的一步，他不批准以后员工%s，流程再收一次卡也不改",
    async (_, turns, card) => {
      const s = await start("群组流程", [...turns], true);
      await s.carriesOn(() => s.approve("deny"));
      for (let i = 0; i < 100 && (await s.look()).流程 === "running"; i += 1)
        await Bun.sleep(20);
      await Bun.sleep(200);
      expect(await s.look()).toMatchObject({ 卡: card, 交了: false });
    },
    30_000,
  );

  test("怎么写才算答全了，只在他没来、不批准以后告诉员工；后来他来了就不说了", async () => {
    const s = await start(
      "自动任务",
      ["请他来", "看一眼", "请他来", "看一眼", "说发好了"],
      false,
      ASK,
    );
    expect(s.script.toldHow).toEqual([0]);
    await s.carriesOn(s.answers("cancelled"));
    expect(s.script.toldHow).toEqual([0, 1, 1]);
    await s.carriesOn(s.answers("completed"));
    expect(s.script.toldHow).toEqual([0, 1, 1, 0, 0]);
  }, 30_000);
});

describe("群组流程的一步停着等本人", () => {
  test.each([false, true])(
    "他点了取消：卡跟着流程停着，写明员工自己接着做了、最后说了什么（先等过批准：%p）",
    async (approvalFirst) => {
      const s = await start("群组流程", ["请他来", "说没做成"], approvalFirst);
      if (approvalFirst) await s.carriesOn(s.approve);
      expect(await s.look()).toEqual(PARKED);
      const seen = await s.carriesOn(s.answers("cancelled"));
      expect(seen).toEqual({ ...PARKED, 写着: wentOnNote(SAYS.说没做成) });
      expect(await s.look()).toEqual(seen);
      await s.abort();
      expect(await s.look()).toMatchObject(ABORTED);
    },
    30_000,
  );

  test("他点了取消，员工改用邮件发好了：看得到这句话，不叫他重新开一次", async () => {
    const s = await start("群组流程", ["请他来", "发邮件", "说发好了"]);
    await s.carriesOn(s.answers("cancelled"));
    const { 写着, ...rest } = await s.look();
    expect(rest).toEqual({
      卡: "awaiting_review",
      交了: false,
      流程: "awaiting_action",
    });
    expect(写着).toStartWith(
      `员工自己接着往下做了，最后说：「${SAYS.说发好了}」。做成了就点「我处理完了」`,
    );
  }, 30_000);

  test.each([
    ["他点了取消，员工改问他一句", false],
    ["他不批准，员工说没做成", true],
  ] as const)(
    "%s：那一步上不写",
    async (_name, denies) => {
      const s = denies
        ? await start("群组流程", ["说没做成"], true)
        : await start("群组流程", ["请他来", "问一句"]);
      const seen = await s.carriesOn(
        denies ? () => s.approve("deny") : s.answers("cancelled"),
      );
      expect(seen.写着).toBeUndefined();
    },
    30_000,
  );

  test.each([
    ["自己做完、点了「我处理完了」", "handled"],
    ["跳过了这一步", "skipped"],
  ] as const)(
    "他%s，再交还电脑：员工不再做一遍",
    async (_name, by) => {
      const s = await start("群组流程", ["请他来", "发邮件", "说发好了"]);
      await s[by]();
      await s.answers("completed")();
      await Bun.sleep(200);
      expect([s.did.发邮件, s.script.played]).toEqual([0, 1]);
      expect(await s.look()).toMatchObject({ 流程: "done" });
    },
    30_000,
  );

  test("他来了，员工接着做时又停在他正占着的电脑前：也写明", async () => {
    const s = await start("群组流程", ["请他登录", "打开网页", "交图"]);
    expect(await s.look()).toEqual(PARKED);
    s.computer.held = true;
    await s.carriesOn(s.signsIn);
    expect(await s.look()).toEqual({ ...PARKED, 写着: NOT_COMING_BACK });
  }, 30_000);

  test("他登录好了，轮到接着做时已经不做了：那一步也写明，卡是没做完", async () => {
    const s = await start("群组流程", ["请他登录", "交图"]);
    s.script.over = "这段对话已经删掉了。";
    await s.carriesOn(s.signsIn);
    expect(await s.look()).toEqual({
      ...FAILED,
      流程: "awaiting_action",
      写着: NOT_COMING_BACK,
    });
  }, 30_000);

  test("批准以后停在他正占着的电脑前：也写明", async () => {
    const s = await start("群组流程", ["打开网页"], true);
    s.computer.held = true;
    await s.carriesOn(s.approve);
    expect(await s.look()).toEqual({ ...PARKED, 写着: NOT_COMING_BACK });
  }, 30_000);

  test("他来了，员工做完了：这一步的卡待查收，流程等他点「我处理完了」", async () => {
    const s = await start("群组流程", ["请他来", "交图"], true);
    await s.carriesOn(s.approve);
    await s.carriesOn(s.answers("completed"));
    expect(await s.look()).toEqual({ ...PARKED, ...DONE });
    await s.handled();
    expect(await s.look()).toMatchObject({ 流程: "done" });
  }, 30_000);
});

describe("本人中止了的流程", () => {
  test("员工正接着做：做完了，卡也还是没做完", async () => {
    const s = await start("群组流程", ["请他来", "交图"]);
    const goOn = Promise.withResolvers<void>();
    s.script.pause = goOn.promise;
    await s.carriesOn(async () => {
      const coming = s.answers("completed")();
      await until(() => s.script.played === 2, "员工接着做");
      await s.abort();
      goOn.resolve();
      await coming;
    });
    expect(await s.look()).toMatchObject(ABORTED);
  }, 30_000);

  test("停着等批准时中止，后来才点批准：动作不做，员工也不接着做，卡还是没做完", async () => {
    const s = await start("群组流程", ["交图"], true);
    await s.abort();
    await s.approve();
    await Bun.sleep(200);
    expect(await s.look()).toMatchObject(ABORTED);
    expect([s.did.批准的动作, s.script.played]).toEqual([0, 0]);
    expect(await s.decided()).toBe(CALLED_OFF_REASONS.not_done);
  }, 30_000);

  test("转交给别的员工的那一份，中止以后才批准：也不接着做，他的卡记没做完", async () => {
    const s = await start("群组流程", ["请他来", "交图"]);
    const runRef = `handed-${randomUUID()}`;
    await s.askApproval(runRef, await s.anotherCard(runRef), runRef);
    await s.abort();
    await s.approve();
    expect([s.did.批准的动作, s.script.played]).toEqual([0, 1]);
    expect(await s.cardOf(runRef)).toBe("failed");
  }, 30_000);

  test("员工问过一句，中止以后才答：不接着做，挂着这一句的卡记没做完", async () => {
    const s = await start("群组流程", ["请他来", "交图"]);
    const runRef = `asked-${randomUUID()}`;
    await s.anotherCard(runRef);
    await s.abort();
    expect(await s.answersQuestion(runRef)).toBe(true);
    expect(s.script.played).toBe(1);
    expect(await s.cardOf(runRef)).toBe("failed");
  }, 30_000);

  test("员工接着做到一半时中止：几秒里停下，后面的不再做", async () => {
    const s = await start("群组流程", ["请他来", "看一眼", "发邮件"]);
    s.script.pause = new Promise(() => undefined);
    const coming = s.answers("completed")();
    await until(() => s.script.played === 2, "员工接着做");
    await s.abort();
    const at = Date.now();
    await coming;
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(s.did.发邮件).toBe(0);
    expect(await s.look()).toMatchObject(ABORTED);
  }, 30_000);
});
