/**
 * 没说完就被停下的轮次。
 *
 * 停下的一轮多半照常收尾（`RUN_FINISHED`，不带错误；带着工具的员工带一句「没说完」），从流里判断不了：定时任务、长期目标、转交会把说了一半的话当成答案
 * 交回去，看板会当成做完了等人查收。停的人又不止一个：本人点停止、管理员停用、熊宝账号断开、到时、员工被暂停，谁先停到
 * 不一定。所以由对话运行器在它停下的那一刻记，收尾的各处来问这里，不靠事后去猜。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
} from "@ag-ui/client";
import { onlyEndedEarly } from "@xiongbao/shared/run-stop";
import {
  type HeadlessWaiting,
  isHeadlessWaitingEvent,
} from "@xiongbao/toolkit/headless-tools";
import { isBotPaused, workVoided } from "../agents/lifecycle";
import {
  endsOnQuestion,
  ownDeliveryAccepted,
  ownQuestionPut,
  waitsAtComputer,
} from "../tasks/delivery-stream";
import type { Held } from "../tenant/access";
import { AccountCutError, endedAtCut } from "../xiongbao-account/sign-in";

const waits = (event: BaseEvent): boolean =>
  event.type === EventType.CUSTOM &&
  isHeadlessWaitingEvent((event as { name?: unknown }).name);

/** 这一轮停下来是在等人（批准、到电脑前），不是说完了：等到了另起一轮接着做。答它等的是什么。 */
export const endedWaiting = (
  events: readonly BaseEvent[],
): HeadlessWaiting | undefined =>
  (events.find(waits) as { value?: HeadlessWaiting } | undefined)?.value;

/** 这一轮一句话也没说，不算做完了什么。`earlier`：开始以前就有的那些话。 */
export const saidNothing = (
  events: readonly BaseEvent[],
  earlier: ReadonlySet<string>,
): boolean =>
  !events.some((event) => {
    if (
      event.type === EventType.TEXT_MESSAGE_CONTENT ||
      event.type === EventType.TEXT_MESSAGE_CHUNK
    )
      return Boolean((event as { delta?: string }).delta?.trim());
    if (event.type !== EventType.MESSAGES_SNAPSHOT) return false;
    return (event as { messages?: Message[] }).messages?.some(
      (message) =>
        message.role === "assistant" &&
        !earlier.has(message.id) &&
        Boolean(message.content?.trim()),
    );
  });

const ends = (event: BaseEvent): boolean =>
  event.type === EventType.RUN_FINISHED ||
  event.type === EventType.RUN_ERROR ||
  waits(event);

/** 这一轮停下来等本人：等他批准，或者把问题交给了他。 */
const leftWaiting = (events: readonly BaseEvent[]): boolean =>
  ownQuestionPut(events) || Boolean(endedWaiting(events));

/** 停它是因为它的人不能再用了（停用、断开），不是有人叫它停。 */
const accessLost = new AsyncLocalStorage<true>();
export const stoppingForLostAccess = <T>(stop: () => T): T =>
  accessLost.run(true, stop);

/**
 * 说完最后一句的时刻，和问来的：从收下这件活到那时，它的人一直能用没有。断过，那些话就不算数；后来才停用的不算，哪怕停用
 * 比这一问还先到数据库。没问成的（断线），空着，`lost` 留着再问。
 */
type LastWord = {
  at: number;
  inTime?: boolean;
  asked: Promise<void>;
  lost?: Running["lost"];
};

/** 正在跑的一轮。 */
type Running = {
  events: readonly BaseEvent[];
  /** 员工已经说完了，收尾还压着没发（{@link saidItsLast}）：说完时有几个事件。 */
  said?: number;
  /** 这一轮的活挂在哪张卡、哪条运行记录上。 */
  ref: string;
  /** 这一轮的活是从队列的哪一行领来的（`rowName`，tenant/working-since.ts）。 */
  row?: string;
  /** 这一轮的活是什么时候收下的，或者从什么时候起等着的。 */
  since: number;
  /** 从那以后，它的人能不能用断过没有。`until`：只问到那时为止。 */
  lost: (until?: number) => Promise<boolean>;
  last?: LastWord;
  /** 它的交付被接受的那一刻问的，和说完最后一句时问的一样。 */
  handedIn?: LastWord;
  /** 跑在别处（{@link runsElsewhere}）。 */
  elsewhere?: true;
  /** 本人交代的活，后来的话不该掐断它（{@link isOwnWork}）。 */
  own?: boolean;
  /** 它接着做的是哪一轮：停下来等本人批准的那一轮，批准以后换了个编号接着做（{@link nowDoneBy}）。 */
  carriesOn?: string;
  /** 自己计时（{@link timesItself}）。 */
  timed?: true;
  /** 没说完就被停下了；`accessLost`：因为它的人不能再用了。 */
  stopped?: { accessLost: boolean };
};
const running = new Map<string, Running>();

/** 说完了，之后没有再开始（页面上的工具做完，会接着再来一段）。 */
function saidSince({ events, said = -1 }: Running): boolean {
  return (
    said > events.findLastIndex((event) => event.type === EventType.RUN_STARTED)
  );
}

/** 这一轮已经到头了：说完了、收了尾，或者停下来等人，之后没有再开始。再停它，什么也没打断。 */
function reachedEnd(run: Running): boolean {
  const { events } = run;
  const started = events.findLastIndex(
    (event) => event.type === EventType.RUN_STARTED,
  );
  return events.findLastIndex(ends) > started || saidSince(run);
}

/**
 * 员工说完了，只是收尾还压着：在列这一轮留下的文件（`computer/turn-artifacts.ts`），或者在交活（外部员工，
 * `agents/acp/agent.ts`）。运行器还没看到收尾，这时再停它，什么也没打断。
 */
export function saidItsLast(runId: string): void {
  const run = running.get(runId);
  // 外部员工说两次：写下做完以前一次，收尾时一次。算头一次的：停用落在中间，活是停用以前做完的。
  if (!run || (run.last && saidSince(run))) return;
  run.said = run.events.length;
  run.last = askLast(run);
}

function askLast({ lost }: Running): LastWord {
  const word: LastWord = { at: Date.now(), asked: Promise.resolve(), lost };
  ask(word);
  return word;
}

function ask(word: LastWord): void {
  word.asked =
    word.lost?.(word.at).then(
      (lost) => {
        word.inTime = !lost;
        word.lost = undefined;
      },
      () => {},
    ) ?? word.asked;
}

/** 问到了没有。头一次没问成的再问一次：问的是说完的那一刻，晚一点问，答案也一样。 */
async function answered(word: LastWord | undefined): Promise<void> {
  await word?.asked;
  if (word?.inTime !== undefined || !word) return;
  ask(word);
  await word.asked;
}

/** 该说的都说完了，也没有留下什么等本人。 */
const nothingLeft = (run: Running): boolean =>
  saidWhole(run) && !leftWaiting(run.events);

/**
 * 这一轮在停用以前就说完了，正在收尾：没有什么要停的，活也不作废。说完了、还没问到的，等问到了再答：反正已经没有什么
 * 可停的。
 */
export function saidInTime(runId: string): boolean | Promise<boolean> {
  const run = running.get(runId);
  const last = run?.last;
  if (!run || !last || !nothingLeft(run)) return false;
  return (
    last.inTime ??
    answered(last).then(() => last.inTime === true && nothingLeft(run))
  );
}

/**
 * 活做完的那一刻：交付被接受了，或者话全说完了。交付以后再说的只是客套话，说没说完都一样：当成没做完，请本人再试
 * 一次，同一件活就做了两遍。还有什么等本人的，没有这一刻。
 */
const doneAt = (run: Running): LastWord | undefined =>
  leftWaiting(run.events)
    ? undefined
    : (run.handedIn ?? (saidWhole(run) ? run.last : undefined));

/** `held`：还没问到的，拿说完的时刻问它。恢复的那笔事务用，它知道这次是从什么时候停用的。 */
const inTime = (
  { since }: Running,
  word: LastWord | undefined,
  held?: Held,
): boolean =>
  word !== undefined && (word.inTime ?? held?.(since, word.at) ?? false);

/** 停用以前活就做完了，只剩收尾和记下结果。交付以后还在说的，照样会被停下。 */
const doneInTime = (run: Running, held?: Held): boolean =>
  inTime(run, doneAt(run), held);

/**
 * 停用以前就做完、正在收尾的那些活（{@link doneAt}），按各自的卡和运行记录，和各自领来的那一行：结果由它们自己记，
 * 那一行也由领了它的那一处收掉。只有这个进程里跑着的。
 */
export const endingInTime = (
  held?: Held,
): { refs: string[]; rows: string[] } => {
  const runs = [...running.values()].filter((run) => doneInTime(run, held));
  return {
    refs: runs.map(({ ref }) => ref),
    rows: runs.flatMap(({ row }) => row ?? []),
  };
};

/** 这一轮开始以后，它的人能不能用断过没有，哪怕已经恢复了。不在这个进程里跑的问不到，答没断过。 */
export const accessLostSince = async (runId: string): Promise<boolean> =>
  (await running.get(runId)?.lost()) === true;

/** 正在跑的这一轮，它的活是什么时候收下的，或者从什么时候起等着的。写进交给别处运行的员工的凭证里。 */
export const acceptedSince = (runId: string): number | undefined =>
  running.get(runId)?.since;

/** 正在跑的这一轮，它的活挂在哪张卡、哪条运行记录上：接着做的一轮有自己的编号，它的活还是原来那一件。 */
export const workOf = (runId: string): string | undefined =>
  running.get(runId)?.ref;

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
/** 这一轮做多久由它的员工自己计时，到时自己停：外部员工的一件活可能换几轮跟着，时间从交给电脑那一刻算。 */
export function timesItself(runId: string): void {
  const run = running.get(runId);
  if (run) run.timed = true;
}
export const isTimedByItself = (runId: string): boolean =>
  running.get(runId)?.timed === true;

/** 不是从这边停的，它自己那头没说完就停了：外部员工在电脑上被取消，或者电脑关了机。 */
export function stoppedOnItsOwn(runId: string): void {
  const run = running.get(runId);
  if (run && !reachedEnd(run)) run.stopped ??= { accessLost: false };
}

/** 这一轮没说完就被停下了，不是自己出的错。这一轮过去以前问。 */
export const wasStopped = (runId: string): boolean =>
  running.get(runId)?.stopped !== undefined;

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
const endings = new Map<
  string,
  { ending: Ending; last?: LastWord; until: number }
>();

function noteEnding(runId: string, ending: Ending, last?: LastWord): void {
  const now = Date.now();
  for (const [id, { until }] of endings) {
    if (until > now) break;
    endings.delete(id);
  }
  // 换到最后去，先记的才先到期。
  endings.delete(runId);
  endings.set(runId, { ending, last, until: now + KEPT_MS });
}

/** 收了尾的这一轮，活是停用以前就做完的：照实记做完，后来停用的不作废它。问过 {@link saidAll} 以后才答得准。 */
export const endedInTime = (runId: string): boolean =>
  endings.get(runId)?.last?.inTime === true;

/** 刚被停下的这一轮，活在停用以前就做完了没有：先听说它被停、还没问过 {@link saidAll} 的那一处问。 */
export async function doneBeforeStop(runId: string): Promise<boolean> {
  const run = running.get(runId);
  const last = run ? doneAt(run) : endings.get(runId)?.last;
  await answered(last);
  return last?.inTime === true;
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
type CarriedOn = { said: () => boolean; inTime: (held?: Held) => boolean };
const carrying = new Map<string, CarriedOn>();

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
  carrying.get(waitId)?.said() === true;

/** 还得是停用以前就做完的：这时整个人停用，也照它的结果记做完，不作废。 */
export const carryOnInTime = (waitId: string, held?: Held): boolean =>
  carrying.get(waitId)?.inTime(held) === true;

/** 这样的每一项。 */
export const carryOnsInTime = (held?: Held): string[] =>
  [...carrying.keys()].filter((waitId) => carryOnInTime(waitId, held));

/** 领活的那一处记结果的时候，它的那一轮：流已经关了，{@link endingInTime} 还要认得它。 */
type Recording = { forget?: () => void; over?: true; left: number };
const beingRecorded = new AsyncLocalStorage<Recording>();

/** 还有一处没记好。答的那个函数叫一次：最后一处也记好了，才忘掉那一轮。 */
function oneMore(held: Recording): () => void {
  held.left += 1;
  let called = false;
  return () => {
    if (called) return;
    called = true;
    held.left -= 1;
    if (held.left > 0) return;
    held.over = true;
    held.forget?.();
  };
}

/** 领来的一件活，从起那一轮到结果都记好（包括领来的那一行收掉）为止：`during` 里起那一轮，都记好了叫 `recorded`。 */
export function recording() {
  const held: Recording = { left: 0 };
  return {
    during: <T>(work: () => Promise<T>): Promise<T> =>
      beingRecorded.run(held, work),
    recorded: oneMore(held),
  };
}

/**
 * 领来的那一行先收掉，活还在做：外部员工做得比转交等得久（`agents/handoff-delivery.ts`）。那一轮要一直认得，不然后来
 * 停它、到时了都记不上，没做完的会当成做完。结果也带回去了，叫答的那个函数。不在领来的活里的，什么也不用等。
 */
export function recordsLater(): () => void {
  const held = beingRecorded.getStore();
  return held && !held.over ? oneMore(held) : () => {};
}

/** 同上，`work` 从起那一轮做到都记好。 */
export async function untilRecorded<T>(work: () => Promise<T>): Promise<T> {
  const { during, recorded } = recording();
  try {
    return await during(work);
  } finally {
    recorded();
  }
}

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
 * `saw` 每来一个事件调用一次：看到收尾（`RUN_FINISHED`）的，收尾没有压过，这时才算说完；看到交付被接受的，活这时
 * 就做完了。
 *
 * `short` 在这一轮收尾时调用，记下它怎么收的尾，答看板要不要当成没做完。交付已经被接受的不算没说完，活已经交了，停掉的
 * 只是后面的话。`over`：活做完以后才停用的，也没有留下什么等本人，不作废，照实记做完，不管有没有人来停它、是不是
 * 又恢复了。`release`：这一轮过去了。
 */
export function watchForStop(
  agent: AbstractAgent,
  runId: string,
  events: readonly BaseEvent[],
  about: Pick<Running, "ref" | "row" | "since" | "lost">,
): {
  saw: (event: BaseEvent) => void;
  short: () => boolean;
  over: () => Promise<boolean>;
  release: () => void;
} {
  const run: Running = { events, ...about };
  running.set(runId, run);
  // 只认接着做的那一轮：它自己又叫起来的（转交、子任务），在它后面才来。
  const waitId = carriedWait.getStore();
  const carried = waitId !== undefined && !carrying.has(waitId);
  if (carried)
    carrying.set(waitId, {
      said: () => saidWhole(run),
      inTime: (held) => doneInTime(run, held),
    });
  const forget = () => {
    if (running.get(runId) === run) running.delete(runId);
  };
  // 也只认领来的活自己的那一轮。都记好以后才叫起来的，没有人再来收它。
  const held = beingRecorded.getStore();
  const recorded = held !== undefined && !held.forget && !held.over;
  if (recorded) held.forget = forget;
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
    saw: ({ type }) => {
      if (type === EventType.RUN_FINISHED && !saidSince(run))
        run.last = askLast(run);
      if (
        type === EventType.TOOL_CALL_RESULT &&
        !run.handedIn &&
        ownDeliveryAccepted(events)
      )
        run.handedIn = askLast(run);
    },
    short: () => {
      const ending: Ending =
        run.stopped && !ownDeliveryAccepted(events)
          ? {
              ...run.stopped,
              asked: endsOnQuestion(events, run.elsewhere === true),
            }
          : "whole";
      noteEnding(runId, ending, doneAt(run));
      return leftShort(ending);
    },
    over: async () => {
      await answered(doneAt(run));
      return doneInTime(run);
    },
    release: () => {
      if (!recorded || !doneAt(run)) forget();
      if (carried && carrying.has(waitId)) {
        // 只留答案，这一轮的事件不跟着留。
        const said = saidWhole(run);
        const done = doneAt(run);
        carrying.set(waitId, {
          said: () => said,
          inTime: (held) => inTime(run, done, held),
        });
      }
    },
  };
}

/**
 * 没人看着的一轮收了尾，问它说完了没有。因为它的人不能再用了、没说完就停下的，抛出来，不把说了一半的话当成答案：
 * 整个人停用的，和生命周期检查（`agents/lifecycle.ts`）先停到它时说的一样；只断开熊宝账号的，说是断开了。
 * 停用以后才说完、还没来得及停它的也一样。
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
  const { ending, last } = endings.get(run.runId) ?? {};
  if (ending === "whole") {
    await answered(last);
    if (!last || (last.inTime ?? !(await workVoided(run.ownerUserId))))
      return true;
    throw new Error("The headless turn was cancelled.");
  }
  // 停下以前已经把问题交给了本人：这一轮要说的说完了，剩下的等他答了再做。整个人停用的，那个问题也一起作废了。
  if (ending?.asked && !(await workVoided(run.ownerUserId))) return true;
  if (await endedAtCut(run.ownerUserId, run.runId)) throw new AccountCutError();
  if (!ending) return true;
  if (ending.accessLost || (await isBotPaused(run.ownerUserId, run.agentId)))
    throw new Error("The headless turn was cancelled.");
  return false;
}
