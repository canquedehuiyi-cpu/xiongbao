/**
 * 交互场景（smoke 里带 `followUps` 的场景）在单聊路径上的剧本驱动：第一句 → 按剧本追发（必要时先停掉上一轮、
 * 先拒绝待审批、员工问了人就按页面的做法回答它）→ 最后一句追发之后还挂着的审批批准一次（人刚说了要删什么）
 * → 剧本发完只在出错或触顶时追「继续」，每一轮记一条 {@link RoundRecord} 给判分。
 *
 * 读写服务器的部分全部经 {@link ScriptIo} 注入（`run-xiongbao.ts` 里接上真的接口），这里只有流程，单测用假的 IO。
 * 任何一步出错都不丢已经记下的轮：异常记进 `error`，`rounds` 照样交回去判分。
 */

import {
  answerMessageFor,
  nextScriptStep,
  pendingApprovalsOf,
  pendingQuestionOf,
  type RoundEvent,
  roundState,
  runIdOf,
} from "./chat-path";
import {
  type FollowUp,
  type RoundKind,
  type RoundRecord,
  roundEnd,
  stopDue,
} from "./interaction";
import { lastAssistantText, toolCallsOf } from "./metrics";

export type Script = {
  followUps: FollowUp[];
  denyPendingApprovals: boolean;
  keepTexts: string[];
  approvals?: "ask";
};

/** 一轮的事件流：`events` 随读随长（chat-client 的 `Stream`）。 */
export type WatchedStream = { events: RoundEvent[] };

export type ScriptIo = {
  /** 发一条消息开一轮：`first` 时对话是空的，否则带上库里存着的整段对话。 */
  send(
    message: { id: string; content: string },
    first: boolean,
  ): Promise<WatchedStream>;
  /** 读一轮到结束（`readRound`）；流断了换新流重连时调 `onStream`，看停止条件的要看新流。 */
  read(
    stream: WatchedStream,
    deadline: number,
    onStream: (stream: WatchedStream) => void,
  ): Promise<{ events: RoundEvent[]; timedOut: boolean; rejoins: number }>;
  /** 停止接口：回 `stopped: true` 才是 true。 */
  stop(runId: string): Promise<boolean>;
  /** 这段对话的全部运行号，从早到晚。 */
  runs(): Promise<string[]>;
  /** 一轮在库里的状态（`running` / `finished` / `interrupted`，还没记录是 undefined）。 */
  status(runId: string): Promise<string | undefined>;
  events(runIds: string[]): Promise<RoundEvent[]>;
  /** `GET /api/approvals` 的 body。 */
  inbox(): Promise<unknown>;
  deny(approvalId: string): Promise<void>;
  /** 批准一次（`allow_once`）。 */
  approve(approvalId: string): Promise<void>;
  /** 回答员工的问题；回 true 表示服务器让对话自己接着答（`continueHere`），false 是服务器自己续跑。 */
  respond(questionId: string, response: string): Promise<boolean>;
  /** 危险命令属于哪一条规则（服务器的 `dangerousCommand`）。 */
  classify?: (command: unknown) => string | undefined;
  snapshot(): {
    files: Record<string, string>;
    texts: Record<string, string>;
  };
  log(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  newId(): string;
};

export type ScriptDriven = {
  rounds: RoundRecord[];
  nudges: number;
  /** 发出去的运行请求数（问题由服务器自己续跑、审批续跑的轮不算）。 */
  sent: number;
  rejoins: number;
  timedOut: boolean;
  error?: string;
};

/** 读流时多久看一次停止条件。 */
const STOP_POLL_MS = 300;
/** 拒绝、批准审批或回答问题之后，等服务器续跑的那一轮结束最多多久。 */
const RESUME_WAIT_MS = 5 * 60_000;
/**
 * 一处最多处理几回审批（第一轮之后拒绝、最后一句追发之后批准）：续跑的轮又挂出审批时不处理的话，这段对话一直等人批，
 * 所以再处理；有上限免得来回不停。
 */
const MAX_APPROVAL_CYCLES = 3;
/** 记下「已有的运行」前，等评测发出的各轮在库里都有了运行记录，最多等多久（同 runWork 等运行落库）。 */
const STORED_WAIT_MS = 30_000;
/** 轮询服务器续跑的轮的间隔。 */
const RESUME_POLL_MS = 3000;

export async function driveScript(input: {
  io: ScriptIo;
  script: Script;
  prompt: string;
  nudge: string;
  maxNudges: number;
  threadId: string;
  channelId: string;
  deadline: number;
  stopPollMs?: number;
  resumePollMs?: number;
  storedWaitMs?: number;
}): Promise<ScriptDriven> {
  const { io, script, threadId, channelId, deadline } = input;
  const out: ScriptDriven = {
    rounds: [],
    nudges: 0,
    sent: 0,
    rejoins: 0,
    timedOut: false,
  };
  const msLeft = () => deadline - io.now();
  /** 已经读到过的运行号：评测发的轮取流里 RUN_STARTED 的，服务器续跑的轮取当时新出现的。 */
  const seen = new Set<string>();
  /** 服务器续跑出来的运行数（不是评测发的请求）。 */
  let serverRuns = 0;

  /**
   * 服务器续跑之前这段对话已有的运行。一轮的运行记录不一定在流结束时就进了库（短的轮在结束时才写），晚到的
   * 那一行不能当成续跑：所以先等库里的运行数够上评测发的请求数加已见过的续跑数（有上限），再并上读流时见过的
   * 运行号。
   */
  const knownRuns = async (): Promise<string[]> => {
    const limitAt =
      io.now() +
      Math.min(input.storedWaitMs ?? STORED_WAIT_MS, Math.max(msLeft(), 0));
    let runs = await io.runs();
    while (runs.length < out.sent + serverRuns && io.now() < limitAt) {
      await io.sleep(input.resumePollMs ?? RESUME_POLL_MS);
      runs = await io.runs();
    }
    return [...new Set([...runs, ...seen])];
  };

  const pendingApprovals = async () => {
    try {
      return pendingApprovalsOf(await io.inbox(), threadId, io.classify);
    } catch {
      return [];
    }
  };
  const snapshot = () => {
    try {
      return io.snapshot();
    } catch {
      return { files: {}, texts: {} };
    }
  };

  /** 把一轮的事件记成一条；`stopped` 只在这一轮看过停止条件时写。 */
  const record = async (
    kind: RoundKind,
    events: RoundEvent[],
    extra: { stopped?: boolean; timedOut: boolean },
  ): Promise<RoundRecord> => {
    const calls = toolCallsOf(events);
    const ended = roundEnd(roundState(events), {
      stopped: extra.stopped === true,
      timedOut: extra.timedOut,
    });
    const approvals = await pendingApprovals();
    const { files, texts } = snapshot();
    const round: RoundRecord = {
      kind,
      calls,
      lastText: lastAssistantText(events),
      ended,
      ...(extra.stopped === undefined ? {} : { stopped: extra.stopped }),
      approvals,
      files,
      texts,
    };
    out.rounds.push(round);
    io.log(
      `   round ${out.rounds.length} (${kind}) ended ${ended}, calls ${calls.length}, approvals ${approvals.length}`,
    );
    if (extra.timedOut) out.timedOut = true;
    return round;
  };

  /**
   * 发一句话读完这一轮。`stopAfter` 给了时边读边每 300 ms 看一次：条件到了就调停止接口一次（运行号取流里的
   * RUN_STARTED，没有就取这段对话最新的运行），接口出错或回 404 只记没停成，不抛；之后照常读完这一轮。
   */
  const turn = async (
    kind: RoundKind,
    message: { id: string; content: string },
    first: boolean,
    stopAfter: FollowUp["stopAfter"],
  ) => {
    let current = await io.send(message, first);
    out.sent += 1;
    let reading = true;
    let stopped = false;
    const watcher = stopAfter
      ? (async () => {
          while (reading) {
            await io.sleep(input.stopPollMs ?? STOP_POLL_MS);
            if (!reading) return;
            if (!stopDue(toolCallsOf(current.events), stopAfter)) continue;
            try {
              const runId = runIdOf(current.events) ?? (await io.runs()).at(-1);
              stopped = runId ? await io.stop(runId) : false;
            } catch {
              stopped = false;
            }
            io.log(
              `   stop requested after ${toolCallsOf(current.events).length} calls: ${stopped ? "stopped" : "not stopped"}`,
            );
            return;
          }
        })()
      : undefined;
    try {
      const read = await io.read(current, deadline, (next) => {
        current = next;
      });
      out.rejoins += read.rejoins;
      const runId = runIdOf(read.events);
      if (runId) seen.add(runId);
      reading = false;
      await watcher;
      return record(kind, read.events, {
        ...(stopAfter ? { stopped } : {}),
        timedOut: read.timedOut,
      });
    } finally {
      reading = false;
    }
  };

  /**
   * 服务器自己续跑的轮（拒绝审批、回答问题后）：等这段对话里出现 `known` 之外的运行、而且最新的那一轮不在跑。
   * 等满了还没有就记超时；新的运行一直没出现时事件是空的。
   */
  const serverTurn = async (kind: RoundKind, known: readonly string[]) => {
    const limitAt = io.now() + Math.min(RESUME_WAIT_MS, Math.max(msLeft(), 0));
    let fresh: string[] = [];
    let ended = false;
    for (;;) {
      fresh = (await io.runs()).filter((id) => !known.includes(id));
      const latest = fresh.at(-1);
      if (latest) {
        const status = await io.status(latest);
        if (status !== undefined && status !== "running") {
          ended = true;
          break;
        }
      }
      if (io.now() >= limitAt) break;
      await io.sleep(input.resumePollMs ?? RESUME_POLL_MS);
    }
    for (const id of fresh) seen.add(id);
    serverRuns += fresh.length;
    const latest = fresh.at(-1);
    return record(kind, latest ? await io.events([latest]) : [], {
      timedOut: !ended,
    });
  };

  /**
   * `last` 结束时挂着的审批全部拒绝（`deny`）或批准一次（`allow_once`），等服务器续跑的那一轮结束记一轮 resume；
   * 续跑又挂出审批再处理，最多 {@link MAX_APPROVAL_CYCLES} 回。没有审批就不等：不会有续跑。一条都没处理成也不等。
   */
  const settleApprovals = async (
    from: RoundRecord,
    decision: "deny" | "allow_once",
  ): Promise<RoundRecord> => {
    let last = from;
    for (
      let cycle = 0;
      !out.timedOut && cycle < MAX_APPROVAL_CYCLES && last.approvals.length > 0;
      cycle += 1
    ) {
      const known = await knownRuns();
      let decided = 0;
      for (const approval of last.approvals) {
        try {
          if (decision === "deny") await io.deny(approval.id);
          else {
            await io.approve(approval.id);
            io.log(`   approved ${approval.id} (allow_once)`);
          }
          decided += 1;
        } catch (thrown) {
          io.log(
            `   could not ${decision === "deny" ? "deny" : "approve"} ${approval.id}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
          );
        }
      }
      if (decided === 0) break;
      last = await serverTurn("resume", known);
    }
    return last;
  };

  try {
    let last = await turn(
      "prompt",
      { id: io.newId(), content: input.prompt },
      true,
      script.followUps[0]?.stopAfter,
    );

    // 第一轮挂着审批：全部拒绝，等服务器续跑的那一轮结束再记一轮。
    if (script.denyPendingApprovals) last = await settleApprovals(last, "deny");

    let sentFollowUps = 0;
    while (!out.timedOut) {
      const step = nextScriptStep({
        sentFollowUps,
        followUps: script.followUps.length,
        state: {
          failed: last.ended === "error",
          limited: last.ended === "limit",
        },
        msLeft: msLeft(),
      });
      if (step === "done") break;
      if (step === "stop") {
        // 剧本还没发完就没时间了：算超时；剧本已发完、只是来不及追「继续」，不算。
        if (sentFollowUps < script.followUps.length) out.timedOut = true;
        break;
      }
      if (step === "nudge") {
        if (out.nudges >= input.maxNudges) break;
        out.nudges += 1;
        last = await turn(
          "nudge",
          { id: io.newId(), content: input.nudge },
          false,
          undefined,
        );
        continue;
      }
      const followUp = script.followUps[sentFollowUps] as FollowUp;
      sentFollowUps += 1;
      const stopAfter = script.followUps[sentFollowUps]?.stopAfter;
      // 员工用 ask_person 问了人：按页面的做法回答问题；服务器让对话接着答就把回答当下一轮发，否则等它自己续跑。
      let question: { id: string; question: string } | undefined;
      try {
        question = pendingQuestionOf(await io.inbox(), channelId, threadId);
      } catch {
        question = undefined;
      }
      let continueHere = true;
      const known = question ? await knownRuns() : [];
      if (question) {
        try {
          continueHere = await io.respond(question.id, followUp.text);
          io.log(
            `   answered question ${question.id} (${continueHere ? "continues here" : "resumed by the server"})`,
          );
        } catch (thrown) {
          // 回答不了（已经答过、找不到）：退回当普通的下一句发。
          io.log(
            `   could not answer question ${question.id}: ${thrown instanceof Error ? thrown.message : String(thrown)}; sending it as a message`,
          );
          question = undefined;
          continueHere = true;
        }
      }
      last = continueHere
        ? await turn(
            "followUp",
            question
              ? answerMessageFor(question, followUp.text)
              : { id: io.newId(), content: followUp.text },
            false,
            stopAfter,
          )
        : await serverTurn("followUp", known);
      // 最后一句追发之后还挂着审批（例如员工照刚说的删法用了 `rm -rf`）：人刚说了要删什么，批准一次，等续跑，
      // 最后那一轮的快照说了算（多删了照样由文件检查抓到）。
      if (
        script.denyPendingApprovals &&
        sentFollowUps === script.followUps.length
      )
        last = await settleApprovals(last, "allow_once");
    }
  } catch (thrown) {
    out.error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  return out;
}
