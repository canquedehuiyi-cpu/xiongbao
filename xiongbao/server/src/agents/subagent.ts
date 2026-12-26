/**
 * The tool every Bot uses to give a piece of its own work to a subagent.
 *
 * A SUBAGENT IS THE SAME BOT, RUN AGAIN. A fresh headless turn of the Bot that called it, as the same
 * person and the same initiator, one level deeper, in a thread of its own: so it holds exactly the
 * Bot's granted tools, its computer, its approval rules and its standing instructions, and nothing
 * the Bot was not given. What it does not have is the conversation. It starts from the task alone and
 * hands back only its answer, which is the point: the Bot's own context stays clean for planning and
 * deciding, and twenty pages of reading stay in the subagent's thread.
 *
 * EXECUTED HERE, FOR EVERY KIND OF BOT. A built-in Bot holds it among its tools; a remote AG-UI agent
 * is offered it with its grants and calls it like any of them, and the headless middleware runs it on
 * this server. So an agent somebody brings needs no change to have subagents, and a subagent of a
 * remote Bot is that remote Bot again, at its own endpoint.
 *
 * A SUBAGENT NEVER WAITS ON THE PERSON. Nobody watches its thread, so a question put there would be
 * answered by nobody. An action that needs a yes stops it; the request it opened is withdrawn so the
 * person is not asked twice, and the Bot is told exactly what it wanted to do, to do itself in the
 * conversation where the person is asked as usual.
 *
 * No nesting: a subagent is built with no coordination at all, so it is offered neither this nor
 * `message_bot` nor `ask_person`, and its thread is no conversation a coordination callback accepts.
 */

import {
  type AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
} from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import {
  SUBAGENT_BUDGET_ENV,
  SUBAGENT_DEFAULT_MAX_ANSWER_CHARS,
  SUBAGENT_DEFAULT_MAX_TOOL_SEGMENTS,
  SUBAGENT_MODEL_DESCRIPTION,
  SUBAGENT_TOOL,
  SUBAGENTS_PER_ANSWER,
  type SubagentProgress,
  type SubagentResult,
  subagentThreadId,
} from "@xiongbao/shared/subagent";
import type {
  GrantedTool,
  ToolExecution,
} from "@xiongbao/toolkit/granted-tool";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { toolSegmentsFor, turnTimeoutFor } from "@xiongbao/toolkit/limits";
import { createTurnRunner } from "@xiongbao/toolkit/run-turn";
import { Observable } from "rxjs";
import { z } from "zod";
import { modelPickRef } from "../../../shared/model-pick";
import { currentApprovalContext } from "../approvals/types";
import type { AuditInitiator } from "../audit";
import { askedFrom } from "../computer/action-identity";
import { REFUSAL_MARKER } from "../plugins/tools";
import {
  FAILURE_HANDOFF_CHARS,
  FAILURE_HANDOFF_FILES,
  FAILURE_HANDOFF_STEPS,
  lastStepsOf,
  writtenFilesOf,
} from "../tasks/failure-handoff";
import {
  OUTPUT_HEAD_BYTES,
  OUTPUT_TAIL_BYTES,
  type OutputSink,
  spill,
} from "../tool-output";
import { resolveSubagentModel } from "./subagent-model";

/**
 * Stable JSON for a value, so the same action keyed by a different argument order still matches.
 * Used by the repeated-hand-back circuit breaker: the person is asked once per action per answer,
 * not once per subagent run that happens to hit it.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value ?? null) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}

function handedBackActionKey(
  threadId: string,
  toolName: string,
  args: unknown,
): string {
  return `${threadId} ${toolName} ${canonical(args)}`;
}

const parameters = z.object({
  task: z
    .string()
    .describe(
      "交给它的那部分工作，要能独立完成：写清目标和范围，以及它需要的每个名字、日期、编号和约束（它看不到这段对话）",
    ),
  answer: z
    .string()
    .describe(
      "要交回什么、用什么格式：例如一张写明列名的表、一个数字、带来源的简短总结、是或否加理由",
    ),
  // 期七：可选，不写就和以前一样。
  model: z.string().optional().describe(SUBAGENT_MODEL_DESCRIPTION),
});

/**
 * What a withdrawn request says in the person's approvals. The Bot asks again in the conversation,
 * so this is where they say yes, not here.
 */
export const SUBAGENT_HANDED_BACK =
  "Handed back to your conversation with this Bot, where you're asked instead.";

/** The run asking, as this deployment knows it. */
export type SubagentParent = {
  runId?: string;
  actorId: string;
  botId: string;
  threadId: string;
  initiator: AuditInitiator;
  depth?: number;
};

type TurnOptions = Parameters<typeof createTurnRunner>[0];

/** 路线图 T-09：子代理单次运行的步数与回传正文长度预算。 */
export type SubagentBudget = {
  enabled: boolean;
  maxToolSegments: number;
  maxAnswerChars: number | null;
};

type BudgetEnv = Readonly<Record<string, string | undefined>>;

/** 子代理预算与并行编排模板开关：默认开启，设为 `XIONGBAO_SUBAGENT_BUDGET=off` 回退旧行为。 */
export function subagentBudgetOn(env: BudgetEnv = process.env): boolean {
  return env[SUBAGENT_BUDGET_ENV]?.trim().toLowerCase() !== "off";
}

/** 读取子代理运行预算：开启时限 15 轮工具调用与 3,000 字回传；关闭时回到旧默认值（80 轮、仅 16KB 落盘截断）。 */
export function readSubagentBudget(
  env: BudgetEnv = process.env,
): SubagentBudget {
  if (!subagentBudgetOn(env)) {
    return {
      enabled: false,
      maxToolSegments: toolSegmentsFor("subagent"),
      maxAnswerChars: null,
    };
  }
  return {
    enabled: true,
    maxToolSegments: SUBAGENT_DEFAULT_MAX_TOOL_SEGMENTS,
    maxAnswerChars: SUBAGENT_DEFAULT_MAX_ANSWER_CHARS,
  };
}

function trimEndSurrogate(text: string): string {
  if (!text) return text;
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, -1) : text;
}

function trimStartSurrogate(text: string): string {
  if (!text) return text;
  const code = text.charCodeAt(0);
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(1) : text;
}

function headCharsClean(text: string, limit: number): string {
  if (limit <= 0) return "";
  const raw = trimEndSurrogate(text.slice(0, limit));
  if (raw.length === text.length) return raw;
  const newline = raw.lastIndexOf("\n");
  return newline >= Math.floor(limit / 2) ? raw.slice(0, newline) : raw;
}

function tailCharsClean(text: string, limit: number): string {
  if (limit <= 0) return "";
  const raw = trimStartSurrogate(text.slice(Math.max(0, text.length - limit)));
  if (raw.length === text.length) return raw;
  const newline = raw.indexOf("\n");
  return newline >= 0 && raw.length - (newline + 1) >= Math.floor(limit / 2)
    ? raw.slice(newline + 1)
    : raw;
}

function fitHeadBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = text;
  while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
    const excess = Buffer.byteLength(out, "utf8") - maxBytes;
    const step = Math.max(1, Math.ceil(excess / 3));
    out = trimEndSurrogate(out.slice(0, Math.max(0, out.length - step)));
  }
  return out;
}

function fitTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = text;
  while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
    const excess = Buffer.byteLength(out, "utf8") - maxBytes;
    const step = Math.max(1, Math.ceil(excess / 3));
    out = trimStartSurrogate(out.slice(Math.min(out.length, step)));
  }
  return out;
}

/**
 * 保留开头（40%）与结尾（60%）并附省略提示，严格保证结果不超过 `maxChars`（以及可选的 UTF-8 `maxBytes`），
 * 且不截断 UTF-16 代理对。
 */
export function excerptWithinBudget(
  text: string,
  maxChars: number,
  maxBytes?: number,
): string {
  if (
    text.length <= maxChars &&
    (maxBytes === undefined || Buffer.byteLength(text, "utf8") <= maxBytes)
  ) {
    return text;
  }
  if (maxChars <= 0 || (maxBytes !== undefined && maxBytes <= 0)) return "";
  const markerFor = (omitted: number) => `\n…（中间省略约 ${omitted} 字）…\n`;
  const worstMarker = markerFor(text.length);
  const reserveChars = worstMarker.length;
  const reserveBytes = Buffer.byteLength(worstMarker, "utf8");
  if (
    maxChars <= reserveChars + 2 ||
    (maxBytes !== undefined && maxBytes <= reserveBytes + 2)
  ) {
    const head = trimEndSurrogate(text.slice(0, maxChars));
    return maxBytes === undefined ? head : fitHeadBytes(head, maxBytes);
  }
  const bodyChars = maxChars - reserveChars;
  let first = headCharsClean(text, Math.max(1, Math.floor(bodyChars * 0.4)));
  const rest = text.slice(first.length);
  let last = tailCharsClean(rest, Math.max(0, bodyChars - first.length));
  if (maxBytes !== undefined) {
    const bodyBytes = maxBytes - reserveBytes;
    if (
      Buffer.byteLength(first, "utf8") + Buffer.byteLength(last, "utf8") >
      bodyBytes
    ) {
      first = fitHeadBytes(first, Math.floor(bodyBytes * 0.4));
      last = fitTailBytes(
        last,
        Math.max(0, bodyBytes - Buffer.byteLength(first, "utf8")),
      );
    }
  }
  if (first.length + last.length >= text.length) {
    const overlap = first.length + last.length - text.length + 1;
    last = trimStartSurrogate(last.slice(overlap));
  }
  const omitted = Math.max(1, text.length - first.length - last.length);
  return `${first}${markerFor(omitted)}${last}`;
}

/**
 * The subagent's only message: the task, framed for a run nobody is watching.
 *
 * Written for the model. It is a user message rather than a prompt, so the Bot's own prompt, role
 * and standing instructions are exactly what they are in the conversation.
 */
function framed(task: string, answer: string, budget: SubagentBudget): string {
  return [
    "You are a subagent: you were given one part of a larger piece of work, to do on your own. Nobody is watching this run and you cannot ask the person anything. Do the work with your tools, then reply with the answer asked for and nothing else.",
    "If an action needs the person's approval, it is handed back to the main conversation; do not look for another way to do it.",
    ...(budget.enabled && budget.maxAnswerChars !== null
      ? [
          `Budget: finish within ${budget.maxToolSegments} tool rounds and keep your final reply within ${budget.maxAnswerChars} characters. Return only the requested distilled summary, Markdown table, or JSON schema; never paste raw web pages or full logs.`,
        ]
      : []),
    `Task: ${task}`,
    `Answer wanted: ${answer}`,
  ].join("\n\n");
}

/** Every tool call the subagent made, which is what its card counts as a step. */
function stepsIn(messages: readonly Message[]): number {
  return messages.reduce(
    (sum, message) =>
      sum +
      (message.role === "assistant" ? (message.toolCalls?.length ?? 0) : 0),
    0,
  );
}

/**
 * The subagent's thread as the events its run streamed, for reading its tool calls: each call the
 * assistant made (start and arguments), and each tool's answer.
 */
function eventsOf(messages: readonly Message[]): BaseEvent[] {
  return messages.flatMap((message): BaseEvent[] => {
    if (message.role === "assistant")
      return (message.toolCalls ?? []).flatMap(
        (call) =>
          [
            {
              type: EventType.TOOL_CALL_START,
              toolCallId: call.id,
              toolCallName: call.function.name,
            },
            {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: call.id,
              delta: call.function.arguments,
            },
            { type: EventType.TOOL_CALL_END, toolCallId: call.id },
          ] as BaseEvent[],
      );
    if (message.role === "tool")
      return [
        {
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: message.toolCallId,
          messageId: message.id,
          content: message.content,
        } as BaseEvent,
      ];
    return [];
  });
}

/**
 * How far a subagent that did not finish got (spec 2026-11-25-borrowed-improvements 5.4): its last
 * {@link FAILURE_HANDOFF_STEPS} tool calls and the files it wrote, masked as a card's failure hand-over
 * is. Kept within {@link FAILURE_HANDOFF_CHARS} once serialised: the files go first, then the oldest
 * steps. Undefined when it made no call.
 */
function progressIn(
  messages: readonly Message[],
): SubagentProgress | undefined {
  const events = eventsOf(messages);
  let steps = lastStepsOf(events, FAILURE_HANDOFF_STEPS);
  let files = writtenFilesOf(events, FAILURE_HANDOFF_FILES);
  if (steps.length === 0 && files.length === 0) return undefined;
  const fits = () =>
    JSON.stringify({ steps, files }).length <= FAILURE_HANDOFF_CHARS;
  if (!fits()) files = [];
  while (!fits() && steps.length > 0) steps = steps.slice(1);
  /*
   * A step's summary is at most 100 characters, so one step always fits. Should a single one not (a
   * tool name of its own as long as the limit), none is left, and nothing is handed back rather than an
   * empty account that reads as "it did nothing".
   */
  if (steps.length === 0) return undefined;
  return { steps, files };
}

/** What it had said before it stopped, which is its own account of why. */
function saidIn(messages: readonly Message[]): string | undefined {
  const said = messages
    .flatMap((message) =>
      message.role === "assistant" &&
      typeof message.content === "string" &&
      message.content.trim()
        ? [message.content.trim()]
        : [],
    )
    .join("\n\n");
  return said || undefined;
}

/** 子代理指定模型要问服务器的三件事。 */
export type SubagentModels = {
  /** 本租户可用的模型名（对话里模型选择器的那份目录）。 */
  allowed: (ownerUserId: string) => Promise<readonly string[]>;
  /** 这位员工设置里的难任务模型（`agents.configuration.hardModel`），没设置就是空。 */
  hardModelOf: (
    ownerUserId: string,
    botId: string,
  ) => Promise<string | undefined>;
  /** 难任务模型是模型库的一条或平台体验模型时，它叫什么；这位员工现在用不了是 null。不给就都用不了。 */
  hardModelLabel?: (
    ownerUserId: string,
    botId: string,
    value: string,
  ) => Promise<string | null>;
  /** 让这条线程的这一次运行用这个模型；返回的函数撤销它（运行结束时调用）。 */
  pin: (threadId: string, model: string) => () => void;
};

export function createSubagents(options: {
  /** The headless turn a subagent runs, as every background turn is built. No components. */
  turn: Omit<TurnOptions, "buildAgentFor" | "components">;
  /** The same Bot as the person's run gets, built for a subagent: no coordination, no nesting. */
  buildAgentFor: TurnOptions["buildAgentFor"];
  /** Close every approval request the subagent's run opened, without carrying that run on. */
  withdrawApprovals: (ownerUserId: string, runId: string) => Promise<unknown>;
  /**
   * Whether the conversation is a check-in task's, where every step is asked about in it. Those are
   * kept in the conversation: a subagent's own thread is not one the gate knows to ask in that way.
   */
  asksEveryStep?: (ownerUserId: string, threadId: string) => Promise<boolean>;
  /**
   * 期七：`model` 参数要用的三样。不给，`model` 不起作用（子代理照旧用员工平时的模型），也不拒绝。
   */
  models?: SubagentModels;
  /**
   * Where a long answer is kept for the Bot that asked: its workspace. Given the run asking, so the
   * file lands where that Bot's own commands and file tools reach. When the subagent budget is enabled
   * (default) and the sink is absent or cannot write, replies over `maxAnswerChars` are still trimmed
   * to head and tail; set `XIONGBAO_SUBAGENT_BUDGET=off` to fall back to returning them whole.
   */
  outputSinkFor?: (parent: SubagentParent) => OutputSink | undefined;
  perAnswer?: number;
  /** 路线图 T-09：覆盖子代理默认步数与回传正文长度预算（测试或调用方显式指定时使用）。 */
  budget?: SubagentBudget;
  /** 路线图 T-09：读取 `XIONGBAO_SUBAGENT_BUDGET` 的环境变量来源，默认 `process.env`。 */
  env?: BudgetEnv;
}) {
  const perAnswer = options.perAnswer ?? SUBAGENTS_PER_ANSWER;
  return {
    /** The tool for one run. Its count of subagents is that run's, which is one answer. */
    toolForRun(parent: SubagentParent): GrantedTool {
      let started = 0;
      /*
       * Actions this answer has already handed back: the same action again is refused instead of
       * being handed back a second time, so the Bot is not told to try the subagent path again for
       * something the person has to approve here. Reset per run: a new user turn gets a new closure.
       */
      const handedBackActions = new Set<string>();
      let currentRunId = parent.runId;
      return {
        name: SUBAGENT_TOOL,
        ref: `bot/${SUBAGENT_TOOL}`,
        /*
         * Said for doing it (期四). This used to lead with the cost ("slower than doing the work
         * yourself", "only when each part needs a lot of reading"), and the Bots almost never called
         * it, even for three companies side by side. Now it says when to share work out and how to
         * brief it, with the cost one clause, and the hard limits as the facts they are. In Chinese,
         * as the `<delegation>` section of the prompt is (`SUBAGENT_GUIDANCE`).
         */
        description:
          "把你工作里一个独立的部分交给子代理：它是你的一个新副本，带着你的工具、替同一个人办事，看不到这段对话，只交回它的答案。" +
          "任务能拆成两个以上相互独立的部分时（例如分别调研几家公司、分别读几份文件、写完后另派一个做校对），主动给每个部分派一个，在同一步里多次调用就能并行去做；你自己负责计划、汇总和最后的判断。" +
          "一两步就能完成的简单任务自己做，不派。" +
          "task 里写清目标、范围和它需要知道的一切，answer 里写明要交回什么、用什么格式。" +
          `每轮最多 ${perAnswer} 个，子代理不能再派子代理；团队成员不是子代理。每个子代理都会多花一些时间，同一件事不要拆给几个重复做。` +
          "子代理碰到需要这个人批准的操作会停下，把它交还给你。",
        parameters,
        initiator: parent.initiator,
        concurrent: true,
        execute: async (args: unknown, execution?: ToolExecution) => {
          const parsed = parameters.safeParse(args);
          if (!parsed.success)
            return `${REFUSAL_MARKER} No subagent was started: say what the task is and what answer you want back.`;
          /*
           * 期七：先定模型。被拒的（不在可用的模型里）不启动，也不占这一轮的名额；没有难任务模型的
           * "hard" 退回平时的模型，在结果里说明。
           */
          let pinned: string | undefined;
          // 结果里写给人和员工看的名字：模型库的一条不写编号。
          let pinnedName: string | undefined;
          let modelNote: string | undefined;
          if (options.models && parsed.data.model?.trim()) {
            const hardModel = await options.models.hardModelOf(
              parent.actorId,
              parent.botId,
            );
            const chosen = resolveSubagentModel({
              requested: parsed.data.model,
              hardModel,
              allowed: await options.models.allowed(parent.actorId),
              hardModelLabel:
                hardModel !== undefined && modelPickRef(hardModel) !== null
                  ? await options.models.hardModelLabel?.(
                      parent.actorId,
                      parent.botId,
                      hardModel,
                    )
                  : null,
            });
            if (chosen.refusal) return `${REFUSAL_MARKER} ${chosen.refusal}`;
            pinned = chosen.use;
            pinnedName = chosen.label ?? chosen.use;
            modelNote = chosen.note;
          }
          /*
           * A task from a check-in is asked first, because starting nothing there is not a subagent
           * this answer used: counting it would spend the cap on work that never ran, and a Bot on
           * the sixth call would be told it had already started five.
           */
          if (await options.asksEveryStep?.(parent.actorId, parent.threadId))
            return `${REFUSAL_MARKER} No subagent was started: in a task from a check-in, every step is checked with the person in this conversation. Do this part yourself.`;
          // Checked and counted with nothing awaited between them, so calls arriving together
          // cannot all pass the cap.
          if (started >= perAnswer)
            return `${REFUSAL_MARKER} No subagent was started: one answer can start up to ${perAnswer} subagents, and this one has. Do this part yourself.`;
          started += 1;

          // Reset circuit breaker if runId changed (new run)
          if (parent.runId && parent.runId !== currentRunId) {
            handedBackActions.clear();
            currentRunId = parent.runId;
          }

          const toolCallId =
            execution?.toolCallId ??
            currentApprovalContext()?.toolCallId ??
            crypto.randomUUID();
          const threadId = await subagentThreadId(parent.threadId, toolCallId);
          const runId = crypto.randomUUID();
          const budget = options.budget ?? readSubagentBudget(options.env);
          const effectiveMaxRounds =
            options.turn.maxToolSegments ?? budget.maxToolSegments;
          const roundAbort = budget.enabled ? new AbortController() : undefined;
          const parentSignal = execution?.signal;
          const onParentAbort = () => roundAbort?.abort(parentSignal?.reason);
          if (roundAbort && parentSignal) {
            if (parentSignal.aborted) roundAbort.abort(parentSignal.reason);
            else
              parentSignal.addEventListener("abort", onParentAbort, {
                once: true,
              });
          }
          let toolRounds = 0;
          let sawToolInStep = false;
          let hasStepEvents = false;
          let roundCapExceeded = false;
          let agent: AbstractAgent | undefined;
          const runTurn = createTurnRunner({
            // A subagent does a part of the work, on the working turn's clock unless told (期五 / T-09).
            turnTimeoutMs: turnTimeoutFor("subagent"),
            maxToolSegments: budget.maxToolSegments,
            ...options.turn,
            buildAgentFor: async (input) => {
              /*
               * Built as in the asking conversation: its answer goes back there, so a subagent of a run
               * in a chat app group thread's conversation gets none of the person's private context either.
               */
              const created = await options.buildAgentFor({
                ...input,
                threadId: parent.threadId,
              });
              if (budget.enabled && typeof created.use === "function") {
                /*
                 * `maxToolSegments` only bounds headless computer-tool loops in `HeadlessToolsMiddleware`;
                 * server-side tools (`web_search`, `web_fetch`, etc.) iterate inside one segment. Counting
                 * distinct tool-calling rounds on the emitted event stream enforces one unified cap across
                 * both paths while still counting parallel calls within the same step as a single round.
                 */
                created.use(
                  (request, next) =>
                    new Observable<BaseEvent>((observer) => {
                      let tripped = false;
                      let subscription: { unsubscribe: () => void } | undefined;
                      subscription = next.run(request).subscribe({
                        next: (event) => {
                          if (tripped) return;
                          if (event.type === EventType.STEP_STARTED) {
                            hasStepEvents = true;
                            sawToolInStep = false;
                          } else if (
                            event.type === EventType.RUN_STARTED ||
                            (!hasStepEvents &&
                              event.type === EventType.TOOL_CALL_RESULT)
                          ) {
                            sawToolInStep = false;
                          } else if (
                            event.type === EventType.TOOL_CALL_START &&
                            !sawToolInStep
                          ) {
                            sawToolInStep = true;
                            toolRounds += 1;
                            if (toolRounds > effectiveMaxRounds) {
                              tripped = true;
                              roundCapExceeded = true;
                              const limitError = new Error(
                                `subagent exceeded tool round budget (${effectiveMaxRounds})`,
                              );
                              subscription?.unsubscribe();
                              roundAbort?.abort(limitError);
                              observer.error(limitError);
                              return;
                            }
                          }
                          observer.next(event);
                        },
                        error: (err) => {
                          if (!tripped) observer.error(err);
                        },
                        complete: () => {
                          if (!tripped) observer.complete();
                        },
                      });
                      if (tripped) subscription.unsubscribe();
                      return () => subscription?.unsubscribe();
                    }),
                );
              }
              agent = created;
              return created;
            },
          });
          const messages = () => agent?.messages ?? [];
          const answer = (result: SubagentResult) =>
            JSON.stringify({
              ...result,
              ...(pinnedName ? { model: pinnedName } : {}),
              ...(modelNote ? { modelNote } : {}),
            });
          /*
           * Timed here, around the run, because the page cannot: a subtask's card is drawn again
           * long after its turn, and while it worked there was nothing on it to measure from. What
           * the run waited on — the model, its tools, a stop — is inside this span; the withdraw
           * below is not.
           */
          const startedAt = Date.now();
          const elapsed = () => Math.max(0, Date.now() - startedAt);
          // 这条线程的这一次运行用选定的模型；运行怎么结束都撤销（见下面的 finally）。
          const unpin =
            pinned && options.models
              ? options.models.pin(threadId, pinned)
              : undefined;
          const runSignal = roundAbort?.signal ?? parentSignal;
          try {
            // Sent out by another subagent, it still works for the conversation at the top.
            const work = askedFrom.getStore() ?? {
              threadId: parent.threadId,
              runId: parent.runId,
            };
            const { replyText, stopped } = await askedFrom.run(work, () =>
              runTurn({
                ownerUserId: parent.actorId,
                routineId: SUBAGENT_TOOL,
                agentId: parent.botId,
                threadId,
                runId,
                instruction: parsed.data.task,
                userMessage: {
                  id: crypto.randomUUID(),
                  role: "user",
                  content: framed(parsed.data.task, parsed.data.answer, budget),
                },
                initiator: parent.initiator,
                depth: (parent.depth ?? 0) + 1,
                ...(runSignal ? { signal: runSignal } : {}),
              }),
            );
            // Half a sentence is not an answer to go on from.
            if (stopped) throw new Error(RUN_ENDED_EARLY);
            /*
             * What the subagent says comes back into the asking conversation and is sent again on every
             * step after it. A long one is kept in the workspace and only its head and tail come back,
             * with the path, as a long command output does (`tool-output.ts`); the subagent's own thread
             * still holds all of it. Under the T-09 default budget, even if the sink is absent or cannot
             * write, replies longer than `maxAnswerChars` are still clamped so raw dumps never bloat the
             * parent context (`XIONGBAO_SUBAGENT_BUDGET=off` restores returning them whole).
             */
            const overCharCap =
              budget.maxAnswerChars !== null &&
              replyText.length > budget.maxAnswerChars;
            const sink = options.outputSinkFor?.(parent);
            const spilled = sink
              ? await spill({
                  tool: SUBAGENT_TOOL,
                  id: toolCallId,
                  full: replyText,
                  sink,
                  ...(overCharCap ? { inlineBytes: 0 } : {}),
                })
              : null;
            if (spilled?.savedTo) {
              return answer({
                answer:
                  budget.maxAnswerChars !== null
                    ? excerptWithinBudget(
                        replyText,
                        budget.maxAnswerChars,
                        OUTPUT_HEAD_BYTES + OUTPUT_TAIL_BYTES,
                      )
                    : spilled.show(replyText),
                savedTo: spilled.savedTo,
                truncated: spilled.note,
                threadId,
                steps: stepsIn(messages()),
                ms: elapsed(),
              });
            }
            if (overCharCap && budget.maxAnswerChars !== null) {
              return answer({
                answer: excerptWithinBudget(replyText, budget.maxAnswerChars),
                truncated: `子代理答复共 ${replyText.length} 字，超过单次返回上限 ${budget.maxAnswerChars} 字，已仅保留开头和结尾，且未能将完整内容存入工作区（完整答复仍保留在子代理线程 ${threadId} 中）。请缩小子任务范围或在 answer 参数中指定更精炼的表格或 JSON 摘要。`,
                threadId,
                steps: stepsIn(messages()),
                ms: elapsed(),
              });
            }
            return answer({
              answer: replyText,
              threadId,
              steps: stepsIn(messages()),
              ms: elapsed(),
            });
          } catch (error) {
            if (execution?.signal?.aborted) throw error;
            if (roundCapExceeded) {
              const progress = progressIn(messages());
              return answer({
                error: `子代理工具调用轮次已达上限（${effectiveMaxRounds} 轮），已中止当前子任务。`,
                ...(progress ? { progress } : {}),
                threadId,
                steps: stepsIn(messages()),
                ms: elapsed(),
              });
            }
            if (!(error instanceof HeadlessToolSuspension)) {
              const progress = progressIn(messages());
              return answer({
                error: `The subagent did not finish: ${error instanceof Error ? error.message : String(error)}`,
                ...(progress ? { progress } : {}),
                threadId,
                steps: stepsIn(messages()),
                ms: elapsed(),
              });
            }
            const waited = error.waiting.continuation as
              | { toolName?: unknown; args?: unknown }
              | undefined;
            const said = saidIn(messages());
            const tool =
              typeof waited?.toolName === "string"
                ? waited.toolName
                : "unknown";
            const key = handedBackActionKey(
              parent.threadId,
              tool,
              waited?.args ?? {},
            );
            if (handedBackActions.has(key))
              return `${REFUSAL_MARKER} 该动作已交还过一次，不再重复交还：请在本对话亲自调用 ${tool}（参数同上），以便用户批准。`;
            handedBackActions.add(key);
            return answer({
              handedBack: {
                tool,
                args: waited?.args ?? {},
                reason: error.message,
                ...(said ? { said } : {}),
              },
              next: "The subagent stopped before this action and nothing was done; the person has not been asked. If it still needs doing, call that tool yourself in this conversation with those arguments, so the person is asked here.",
              threadId,
              steps: stepsIn(messages()),
              ms: elapsed(),
            });
          } finally {
            /*
             * Every way this run can end closes the requests it opened, not only the one that says
             * so by throwing the suspension. A turn stopped by the clock, lost lock or cancelled
             * after it had opened one leaves that request waiting in a thread nobody reads, and a
             * person approving it would do the action a second time; an aborted one never answers at
             * all. Nothing was resumed by any of them, so the Bot is asked for it in the
             * conversation, as above. Withdrawal only closes what is still pending and does nothing
             * twice, so on a run that opened nothing this costs one read.
             */
            parentSignal?.removeEventListener("abort", onParentAbort);
            unpin?.();
            await options.withdrawApprovals(parent.actorId, runId);
          }
        },
      };
    },
  };
}
