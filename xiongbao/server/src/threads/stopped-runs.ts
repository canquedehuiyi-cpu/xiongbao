/**
 * 没说完就被停下的轮次。
 *
 * 停下的一轮多半照常收尾（`RUN_FINISHED`，不带错误；带着工具的员工带一句「没说完」），从流里判断不了：定时任务、长期目标、转交会把说了一半的话当成答案
 * 交回去，看板会当成做完了等人查收。停的人又不止一个：本人点停止、管理员停用、熊宝账号断开、到时、员工被暂停，谁先停到
 * 不一定。所以由对话运行器在它停下的那一刻记，收尾的各处来问这里，不靠事后去猜。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type AbstractAgent, type BaseEvent, EventType } from "@ag-ui/client";
import { onlyEndedEarly } from "@xiongbao/shared/run-stop";
import { isHeadlessWaitingEvent } from "@xiongbao/toolkit/headless-tools";
import { isBotPaused } from "../agents/lifecycle";
import {
  endsOnQuestion,
  ownDeliveryAccepted,
  waitsAtComputer,
} from "../tasks/delivery-stream";
import { AccountCutError, endedAtCut } from "../xiongbao-account/sign-in";

const waits = (event: BaseEvent): boolean =>
  event.type === EventType.CUSTOM &&
  isHeadlessWaitingEvent((event as { name?: unknown }).name);

/** 这一轮停下来是在等人（批准、到电脑前），不是说完了：等到了另起一轮接着做。 */
export const endedWaiting = (events: readonly BaseEvent[]): boolean =>
  events.some(waits);

const ends = (event: BaseEvent): boolean =>
  event.type === EventType.RUN_FINISHED ||
  event.type === EventType.RUN_ERROR ||
  waits(event);

/** 停它是因为它的人不能再用了（停用、断开），不是有人叫它停。 */
const accessLost = new AsyncLocalStorage<true>();
export const stoppingForLostAccess = <T>(stop: () => T): T =>
  accessLost.run(true, stop);

/** 正在跑的一轮。 */
type Running = {
  events: readonly BaseEvent[];
  /** 员工已经说完了，收尾还压着没发（{@link saidItsLast}）：说完时有几个事件。 */
  said?: number;
  /** 跑在别处（{@link runsElsewhere}）。 */
  elsewhere?: true;
  /** 本人交代的活，后来的话不该掐断它（{@link isOwnWork}）。 */
  own?: boolean;
  /** 它接着做的是哪一轮：停下来等本人批准的那一轮，批准以后换了个编号接着做（{@link nowDoneBy}）。 */
  carriesOn?: string;
  /** 没说完就被停下了；`accessLost`：因为它的人不能再用了。 */
  stopped?: { accessLost: boolean };
};
const running = new Map<string, Running>();

/** 这一轮已经到头了：说完了、收了尾，或者停下来等人，之后没有再开始。再停它，什么也没打断。 */
function reachedEnd({ events, said = -1 }: Running): boolean {
  const started = events.findLastIndex(
    (event) => event.type === EventType.RUN_STARTED,
  );
  return events.findLastIndex(ends) > started || said > started;
}

/**
 * 员工说完了，只是收尾还压着：在列这一轮留下的文件（`computer/turn-artifacts.ts`），或者在交活（外部员工，
 * `agents/acp/agent.ts`）。运行器还没看到收尾，这时再停它，什么也没打断。
 */
export function saidItsLast(runId: string): void {
  const run = running.get(runId);
  if (run) run.said = run.events.length;
}

/** 这一轮的员工跑在别处，走网址连的：它问过本人以后停不停，我们管不到。 */
export function runsElsewhere(runId: string): void {
  const run = running.get(runId);
  if (run) run.elsewhere = true;
}

/**
 * 这一轮做的是本人交代的活：他说的一句话，或者那件活接着做的部分。他后来再说的不掐断它，等它做完（`ownWork`，
 * `postgres-runner.ts`）。例行任务、长期目标这些自己开工的不算，照旧让本人先说。
 */
export function isOwnWork(runId: string, carriesOn?: string): void {
  const run = running.get(runId);
  if (!run) return;
  run.own = true;
  if (carriesOn) run.carriesOn = carriesOn;
}

/** `runId` 那件活现在由哪一轮在做：批准以后接着做的那一半有自己的编号。没有在接着做的，就是它自己。 */
export function nowDoneBy(runId: string): string {
  for (const [id, { carriesOn, stopped }] of running)
    if (carriesOn === runId && !stopped) return id;
  return runId;
}

/** 外部员工的活在它的电脑上自己排队，后来的话不用在这边等，也不在这边拦。 */
export function linesUpItself(runId: string): void {
  const run = running.get(runId);
  if (run) run.own = false;
}

/** 这一轮跑在这个进程里。 */
export const isRunHere = (runId: string): boolean => running.has(runId);

/**
 * 正在跑的这一轮是不是本人交代的活，做到哪一步了：还在做，或者说完了正在收尾。他停下了的不算；在等他到电脑前或登录网站的
 * 也不算，那一等可能要十分钟，他这时说话多半就是来答它的。
 */
export function ownWorkOf(runId: string): "working" | "ending" | undefined {
  const run = running.get(runId);
  if (!run?.own || run.stopped || waitsAtComputer(run.events)) return undefined;
  return reachedEnd(run) ? "ending" : "working";
}

/** 不是从这边停的，它自己那头没说完就停了：外部员工在电脑上被取消，或者电脑关了机。 */
export function stoppedOnItsOwn(runId: string): void {
  const run = running.get(runId);
  if (run && !reachedEnd(run)) run.stopped ??= { accessLost: false };
}

/** 流里的这个错误只是这一轮被停下时带出来的，不是它真出了错。 */
export const onlyStopped = (
  runId: string,
  error: Parameters<typeof onlyEndedEarly>[0] | undefined,
): boolean =>
  running.get(runId)?.stopped !== undefined && onlyEndedEarly(error ?? {});

/** 一轮怎么收的尾：没说完就被停下的，记着为什么停；没被打断的是 `whole`。`asked`：停下以前已经问了本人，只等他答。 */
type Ending = "whole" | { accessLost: boolean; asked: boolean };
/** 收尾以后马上就有人来问，留一小时足够。先记的先到期。 */
const KEPT_MS = 60 * 60_000;
const endings = new Map<string, { ending: Ending; until: number }>();

function noteEnding(runId: string, ending: Ending): void {
  const now = Date.now();
  for (const [id, { until }] of endings) {
    if (until > now) break;
    endings.delete(id);
  }
  // 换到最后去，先记的才先到期。
  endings.delete(runId);
  endings.set(runId, { ending, until: now + KEPT_MS });
}

/**
 * 还没开始就被停下、又碰上对话正忙的一轮：没有开工，也不再回去等，所以没经过 {@link watchForStop}。照停下的记，不然
 * 问起来像是说完了。在停它的那一处的上下文里调，才知道是不是因为它的人不能再用了。
 */
export const stoppedBeforeItBegan = (runId: string): void =>
  noteEnding(runId, {
    accessLost: accessLost.getStore() === true,
    asked: false,
  });

/** 本人停下它的时候，它已经把问题交给了本人，只是还没开口说别的：该做的做了，剩下的等他答。 */
export const askedThenStopped = (runId: string): boolean => {
  const ending = endings.get(runId)?.ending;
  return (
    ending !== undefined &&
    ending !== "whole" &&
    ending.asked &&
    !ending.accessLost
  );
};

/** 看板要当成没做完的：没说完就停下的，除非它已经把问题交给了本人，卡接着等他答。 */
const leftShort = (ending: Ending): boolean =>
  ending !== "whole" && !ending.asked;

/** 等过本人、正接着做的那些轮次，按各自等的那一项记着说完了没有。 */
const carriedWait = new AsyncLocalStorage<string>();
const carrying = new Map<string, () => boolean>();

/**
 * 本人答了，接着做等着 `waitId` 那一项的一轮。没做成、以后还要再来的，不留下什么；做成了的，{@link carryOnSaid} 一直
 * 答得出它说完了没有，到 {@link carriedOn} 为止。
 */
export async function carryingOn<T>(
  waitId: string,
  work: () => Promise<T>,
): Promise<T> {
  carrying.delete(waitId);
  try {
    return await carriedWait.run(waitId, work);
  } catch (error) {
    carrying.delete(waitId);
    throw error;
  }
}

/** 那一项的结果都记好了。 */
export const carriedOn = (waitId: string): boolean => carrying.delete(waitId);

/** 接着做的那一轮已经说完，只剩收尾和记下结果：这时断开，照它的结果记做完。 */
export const carryOnSaid = (waitId: string): boolean =>
  carrying.get(waitId)?.() === true;

/** 从头到尾说完了：没有人停它，没有出错，也没有又停下来等本人。 */
function saidWhole({ events, said = -1, stopped }: Running): boolean {
  const started = events.findLastIndex(
    (event) => event.type === EventType.RUN_STARTED,
  );
  const ended = events.slice(started + 1).filter(ends);
  return (
    !stopped &&
    (ended.length > 0 || said > started) &&
    ended.every((event) => event.type === EventType.RUN_FINISHED)
  );
}

/**
 * 看着这一轮有没有被停下。从这边停它，每一种停法最后都落在 `agent.abortRun` 上，在它动手以前看一眼：还没到头的，就是没说完。
 *
 * `short` 在这一轮收尾时调用，记下它怎么收的尾，答看板要不要当成没做完。交付已经被接受的不算没说完，活已经交了，停掉的
 * 只是后面的话。`release`：这一轮过去了。
 */
export function watchForStop(
  agent: AbstractAgent,
  runId: string,
  events: readonly BaseEvent[],
): { short: () => boolean; release: () => void } {
  const run: Running = { events };
  running.set(runId, run);
  // 只认接着做的那一轮：它自己又叫起来的（转交、子任务），在它后面才来。
  const waitId = carriedWait.getStore();
  const carried = waitId !== undefined && !carrying.has(waitId);
  if (carried) carrying.set(waitId, () => saidWhole(run));
  const abort = agent.abortRun;
  agent.abortRun = () => {
    const before = run.stopped;
    // 先记再停：有的员工在 `abortRun` 里就把尾收完了。
    if (before || !reachedEnd(run))
      run.stopped = {
        accessLost: before?.accessLost || accessLost.getStore() === true,
      };
    try {
      abort.call(agent);
    } catch (error) {
      // 没停成，这一轮接着跑。
      run.stopped = before;
      throw error;
    }
  };
  return {
    short: () => {
      const ending: Ending =
        run.stopped && !ownDeliveryAccepted(events)
          ? {
              ...run.stopped,
              asked: endsOnQuestion(events, run.elsewhere === true),
            }
          : "whole";
      noteEnding(runId, ending);
      return leftShort(ending);
    },
    release: () => {
      if (running.get(runId) === run) running.delete(runId);
      if (carried && carrying.has(waitId)) {
        // 只留答案，这一轮的事件不跟着留。
        const said = saidWhole(run);
        carrying.set(waitId, () => said);
      }
    },
  };
}

/**
 * 没人看着的一轮收了尾，问它说完了没有。因为它的人不能再用了、没说完就停下的，抛出来，不把说了一半的话当成答案：
 * 整个人停用的，和生命周期检查（`agents/lifecycle.ts`）先停到它时说的一样；只断开熊宝账号的，说是断开了。
 *
 * 本人自己点了停止的不抛，答 `false`：抛出来，排队的活会过一会儿自己又开始做一遍。由叫它起来的那一处记成没做完，
 * 不把说了一半的话当成答复。别的副本传过来的停止可能没带原因，所以再问一次这个人此刻还能不能用。
 */
export async function saidAll(run: {
  runId: string;
  ownerUserId: string;
  agentId: string;
}): Promise<boolean> {
  // 不是这个进程的对话运行器跑的，这里没有。
  const ending = endings.get(run.runId)?.ending;
  // 停下以前已经把问题交给了本人：这一轮要说的说完了，剩下的等他答了再做。
  if (ending === "whole" || ending?.asked) return true;
  if (await endedAtCut(run.ownerUserId, run.runId)) throw new AccountCutError();
  if (!ending) return true;
  if (ending.accessLost || (await isBotPaused(run.ownerUserId, run.agentId)))
    throw new Error("The headless turn was cancelled.");
  return false;
}
