import { createHash, randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
} from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { changesNothing } from "../../../shared/runner-actions";
import type { Database } from "../db/client";
import { threadRuns, threads } from "../db/schema";
import { scrubCommand } from "../telemetry/scrub";
import { runAsTenant } from "../tenant/context";
import { VOIDED_STEP } from "../tenant/voided";
import { CALLED_OFF } from "../threads/called-off";
import { markModelFree } from "../threads/model-free";
import { conversationBusy } from "../threads/one-at-a-time";
import {
  onlyOnIdleThread,
  suppressRunnerCard,
} from "../threads/unattended-card";
import type { DispatchTarget } from "./channel";
import type { DeviceQueue, QueuedNotice, QueuedOrigin } from "./queue";

/**
 * The outcome of an action that waited for the person's machine, told to the conversation that asked.
 *
 * A Bot whose machine is away is answered "queued" and its turn ends there. The action runs later,
 * when the runner reconnects, and its receipt is stored on the queue row; without this nothing ever
 * tells the person what happened, so they ask again and a second action runs. This posts one short
 * message, in the Bot's voice, into the conversation the action was queued from, once its receipt is
 * final: the exit code and a clipped, scrubbed stdout/stderr, or that it was refused, or that its
 * outcome is unknown and the device is paused until somebody checks.
 *
 * ONCE. The queue row carries a leased `notice` marker (see `DeviceQueue.claimNotices`), so a second
 * flush, a second replica or a retried drain finds nothing to tell; the message's run id is derived
 * from the row, so a process that died after posting and before settling finds its own message on
 * the thread and does not post it again. Nothing here runs or re-runs the action.
 */

/** What posting answered: on the thread, the thread is mid-run, or there is no such conversation. */
export type QueuedResultPost = (input: {
  tenantId: string;
  origin: QueuedOrigin;
  runId: string;
  text: string;
}) => Promise<"posted" | "busy" | "gone">;

const OUTPUT_LIMIT = 1500;
const COMMAND_LIMIT = 300;
const RETRY_MS = 15_000;
const RETRY_LIMIT = 20;
const NOTICE_BATCH = 25;

function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit
    ? `${trimmed.slice(0, limit)}\n…（已截断）`
    : trimmed;
}

/** Scrubbed, clipped, and fenced so outside output cannot close the block it is shown in. */
function block(text: string, limit = OUTPUT_LIMIT): string {
  return `\`\`\`\n${clip(scrubCommand(text), limit).replace(/`{3,}/g, "ˋˋˋ")}\n\`\`\``;
}

function commandOf(payload: unknown): string | null {
  const command =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).command
      : undefined;
  return typeof command === "string" && command.trim()
    ? clip(scrubCommand(command), COMMAND_LIMIT).replace(/`/g, "ˋ")
    : null;
}

function pathOf(payload: unknown): string | null {
  const path =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).path
      : undefined;
  return typeof path === "string" && path.trim()
    ? clip(scrubCommand(path), COMMAND_LIMIT).replace(/`/g, "ˋ")
    : null;
}

/**
 * The message, in Chinese, for one concluded queued action. Never carries the output unscrubbed.
 * `colleague`: read by somebody who used an employee of the computer's person. That person's account was
 * disabled or cut is not theirs to know, only that it was not done.
 */
export function queuedResultText(
  notice: QueuedNotice,
  colleague = false,
): string {
  const command = notice.action === "exec" ? commandOf(notice.payload) : null;
  const path = notice.action === "exec" ? null : pathOf(notice.payload);
  const what = command
    ? `之前排队的命令 \`${command}\``
    : path
      ? `之前排队的操作（${notice.action}，\`${path}\`）`
      : `之前排队的操作（${notice.action}）`;
  const calledOff =
    colleague && (notice.voided || notice.accountCut)
      ? "withdrawn"
      : notice.calledOff;
  if (calledOff)
    return `${what}还没发给电脑，${CALLED_OFF[calledOff]}，已经作废，没有执行。需要的话可以让我重新发起。`;
  if (notice.voided) return `${what}没有执行：${VOIDED_STEP}`;
  if (notice.accountCut)
    return `${what}还没发给电脑，熊宝账号就停用或注销了，已经作废，没有执行。需要的话可以让我重新发起。`;
  // A read changes nothing, so a lost answer is a failure too, and never pauses the device.
  if (notice.receipt.state === "failed" && changesNothing(notice.action))
    return `${what}没有拿到结果。这是只读操作，设备上没有改动；需要的话可以让我重新读取。`;
  if (notice.removed)
    return `${what}还没发给那台电脑，电脑就被移除、换了账号或换了服务器地址，已经作废，没有执行。需要的话可以让我重新发起。`;
  if (notice.receipt.state === "failed")
    return `${what}被设备拒绝，没有执行。需要的话可以让我重新发起。`;
  if (notice.receipt.state !== "completed")
    return `${what}在设备重新连上后已发出，但没有收到确认结果：它可能已经执行，也可能没有。为避免重复执行，这台设备已暂停接收新操作，请先在设备上检查，再到设备页确认这条操作的结果。`;
  const output = notice.receipt.output;
  if (notice.action !== "exec" || !output || typeof output !== "object")
    return `${what}已在设备重新连上后执行完成。`;
  const result = output as Record<string, unknown>;
  const lines = [
    typeof result.exitCode === "number"
      ? `${what}已在设备重新连上后执行完成，退出码 ${result.exitCode}${result.timedOut === true ? "（已超时被终止）" : ""}。`
      : `${what}已在设备重新连上后执行完成${result.timedOut === true ? "（已超时被终止）" : ""}。`,
  ];
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  if (stdout) lines.push(`输出：\n${block(stdout)}`);
  if (stderr) lines.push(`错误输出：\n${block(stderr)}`);
  if (!stdout && !stderr) lines.push("没有输出。");
  if (result.truncated === true) lines.push("（设备上的输出本身已被截断。）");
  return lines.join("\n\n");
}

/** One run id per queue row, so a post that landed is recognised on the thread rather than repeated. */
export function queuedResultRunId(target: DispatchTarget, key: string): string {
  const digest = createHash("sha256")
    .update(`${target.tenantId}\n${target.deviceId}\n${key}`)
    .digest("hex")
    .slice(0, 32);
  return `device-result-${digest}`;
}

/**
 * Said in a group, where others read it too: not what it was, whose computer, nor how it was taken back.
 */
export const GAVE_UP_IN_GROUP =
  "刚才说要等电脑连上再做的事已经作废，没有执行。还需要的话，请在这里再说一次。";

export function createQueuedResultNotices(options: {
  queue: DeviceQueue;
  post: QueuedResultPost;
  /**
   * Where the person reads of work done in this thread, where that is not the thread itself (`toldIn` in
   * `threads/called-off.ts`): a colleague's work, done where nobody looks, and a group.
   */
  toldIn?: (
    tenantId: string,
    threadId: string,
  ) => Promise<
    { threadId: string; agentId: string; group: boolean } | undefined
  >;
  /** One line in a group, once under its id. */
  sayInGroup?: (line: {
    tenantId: string;
    threadId: string;
    agentId: string;
    id: string;
    text: string;
  }) => Promise<unknown>;
  retryMs?: number;
}) {
  const { queue, post } = options;
  /**
   * What was never sent is told where it was asked for as well, or they would wait for it for ever. What was
   * carried out is not: in a group its output would be read by everybody.
   */
  const tellWhereAsked = async (
    target: DispatchTarget,
    notice: QueuedNotice,
  ): Promise<"posted" | "busy" | "gone"> => {
    const { origin } = notice;
    if (
      !(
        notice.voided ||
        notice.accountCut ||
        notice.calledOff ||
        notice.removed
      )
    )
      return "gone";
    const tenantId = origin.actorId;
    const there = await options.toldIn?.(tenantId, origin.threadId);
    if (!there) return "gone";
    const { threadId, agentId } = there;
    if (there.group) {
      // One line for one press, however many steps waited and on however many computers.
      const id = createHash("sha256")
        .update(`${threadId}\n${notice.endedAt ?? notice.key}`)
        .digest("hex")
        .slice(0, 32);
      await options.sayInGroup?.({
        tenantId,
        threadId,
        agentId,
        id: `device-given-up-${id}`,
        text: GAVE_UP_IN_GROUP,
      });
      return "posted";
    }
    return post({
      tenantId,
      origin: { ...origin, botId: agentId, threadId },
      runId: `${queuedResultRunId(target, notice.key)}-asked`,
      text: `交给同事做的那件事里，${queuedResultText(
        notice,
        tenantId !== target.tenantId,
      )}`,
    });
  };
  const retryMs = options.retryMs ?? RETRY_MS;
  const retries = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const schedule = (target: DispatchTarget, delayMs: number) => {
    const id = `${target.tenantId}/${target.deviceId}`;
    if (timers.has(id)) return;
    const timer = setTimeout(() => {
      timers.delete(id);
      void announce(target).catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    timers.set(id, timer);
  };

  async function announce(target: DispatchTarget): Promise<number> {
    const owner = randomUUID();
    const due = await queue.claimNotices(target, owner);
    let posted = 0;
    let deferred = false;
    for (const notice of due) {
      let outcome: "posted" | "busy" | "gone";
      try {
        outcome = await post({
          // Where it was asked, which is a colleague's own conversation when they used this employee.
          tenantId: notice.origin.actorId,
          origin: notice.origin,
          runId: queuedResultRunId(target, notice.key),
          text: queuedResultText(
            notice,
            notice.origin.actorId !== target.tenantId,
          ),
        });
        // In the thread it was done in first: whoever goes on there reads it in the history.
        if (
          outcome !== "busy" &&
          (await tellWhereAsked(target, notice)) === "busy"
        )
          outcome = "busy";
      } catch (error) {
        console.warn(
          "[devices] a queued action's result could not be posted yet:",
          error instanceof Error ? error.message : error,
        );
        outcome = "busy";
      }
      if (outcome === "busy") deferred = true;
      await queue
        .settleNotice(
          target,
          notice.key,
          owner,
          outcome === "busy"
            ? null
            : outcome === "posted"
              ? "posted"
              : "skipped",
        )
        .catch(() => undefined);
      if (outcome === "posted") posted += 1;
    }
    /*
     * A conversation mid-run is not interrupted for this: the notice goes back and is tried again
     * shortly, a bounded number of times (the machine's next reconnect tries it again as well). A
     * full batch means more may be owed, so the next batch follows at once.
     */
    const id = `${target.tenantId}/${target.deviceId}`;
    if (deferred) {
      const attempt = (retries.get(id) ?? 0) + 1;
      if (attempt <= RETRY_LIMIT) {
        retries.set(id, attempt);
        schedule(target, retryMs);
      } else retries.delete(id);
    } else {
      retries.delete(id);
      if (due.length >= NOTICE_BATCH) schedule(target, 0);
    }
    return posted;
  }
  return { announce };
}

/** Just enough of the deployment's thread runner (`threads/postgres-runner.ts`) to post one reply. */
export type NoticeRunner = {
  hydrate: (threadId?: string) => Promise<void>;
  isRunning: (request: { threadId: string }) => Promise<boolean>;
  getThreadMessages: (threadId: string) => Message[];
  run: (request: {
    threadId: string;
    agent: AbstractAgent;
    input: {
      threadId: string;
      runId: string;
      messages: Message[];
      tools: [];
      context: [];
      state: Record<string, never>;
      forwardedProps: Record<string, never>;
    };
  }) => Observable<BaseEvent>;
};

/** The Bot saying one fixed thing: no model, no tools, the same events a short answer produces. */
class FixedReply extends AbstractAgent {
  constructor(
    agentId: string,
    private readonly text: string,
  ) {
    super({ agentId });
    markModelFree(this);
  }

  run(input: { threadId: string; runId: string }): Observable<BaseEvent> {
    const messageId = `${input.runId}-message`;
    const events: BaseEvent[] = [
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: this.text,
      } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent,
    ];
    return new Observable<BaseEvent>((subscriber) => {
      for (const event of events) subscriber.next(event);
      subscriber.complete();
    });
  }
}

/**
 * Post through the same runner a person's turn runs through, so the message is in the transcript, in
 * the history the next turn reads, and in PostgreSQL, exactly like any other answer of that Bot.
 *
 * In the person's own tenant frame. The thread has to be that tenant's and that Bot's own: a thread
 * id that reads as another tenant's or another Bot's is a conversation this notice does not belong
 * in, and is skipped rather than written. A thread with a run in flight is left alone (the runner
 * would supersede the person's own turn), and the notice is tried again later.
 */
export function createThreadResultPoster(options: {
  database: Database;
  runner: NoticeRunner;
  /** Bump the conversation in the roster once the message is on record. Best effort. */
  announce?: (input: {
    tenantId: string;
    origin: QueuedOrigin;
    text: string;
  }) => Promise<void>;
}): QueuedResultPost {
  const { database, runner } = options;
  return ({ tenantId, origin, runId, text }) =>
    runAsTenant(tenantId, async () => {
      const [thread] = await database
        .select({ agentId: threads.agentId, tenantId: threads.tenantId })
        .from(threads)
        .where(eq(threads.id, origin.threadId))
        .limit(1);
      if (
        !thread ||
        thread.tenantId !== tenantId ||
        thread.agentId !== origin.botId
      )
        return "gone";
      const [already] = await database
        .select({ id: threadRuns.id })
        .from(threadRuns)
        .where(eq(threadRuns.id, runId))
        .limit(1);
      if (already) return "posted";
      await runner.hydrate(origin.threadId);
      if (await runner.isRunning({ threadId: origin.threadId })) return "busy";
      const history = runner.getThreadMessages(origin.threadId);
      const agent = new FixedReply(origin.botId, text);
      agent.threadId = origin.threadId;
      agent.setMessages(history);
      try {
        await suppressRunnerCard(() =>
          onlyOnIdleThread(
            () =>
              new Promise<void>((resolve, reject) => {
                runner
                  .run({
                    threadId: origin.threadId,
                    agent,
                    input: {
                      threadId: origin.threadId,
                      runId,
                      messages: history,
                      tools: [],
                      context: [],
                      state: {},
                      forwardedProps: {},
                    },
                  })
                  .subscribe({ error: reject, complete: resolve });
              }),
          ),
        );
      } catch (error) {
        // A turn came in since the question above: it is not stopped for this either.
        if (conversationBusy(error)) return "busy";
        throw error;
      }
      await options
        .announce?.({ tenantId, origin, text })
        .catch(() => undefined);
      return "posted";
    });
}
