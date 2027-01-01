import type { AbstractAgent } from "@ag-ui/client";
import { STEP_LIMIT_EVENT } from "@xiongbao/shared/step-limit";
import { TURN_LIMIT_EVENT } from "@xiongbao/shared/turn-notices";
import { useCallback, useSyncExternalStore } from "react";
import { client, RequestError } from "@/lib/client";
import { rememberForSession } from "@/lib/session-memory";

/**
 * 一段对话最近的一轮是不是正常说完的，只为一件事：他在卡片上点了连接、电脑连上或者应用能用以后，卡片能不能自动
 * 替他说「请继续」（`lib/copilot/carry-on.ts`）。
 *
 * 只认一种：在这一页里从头跑到尾、正常说完的。他按了停止、出了错、步数或时间用完、停下来等他答复，都不算；
 * 没看见怎么收尾的（刷新过、别的窗口跑的、服务器替他接着跑的、离开又回来以后才答了那张卡的）也不算，不去猜。
 * 列「哪些不行」总会漏，所以反过来：不算的一律不记，不分是哪一种。
 *
 * 按对话记在这一页里，不记在组件上：他去「电脑与设备」连好电脑再回来，对话是重新画的，那一轮还是那一轮。
 * 记的是那一轮收尾时的最后一条消息，后面再多出一条，它就不是最近的了。退出登录就忘掉。
 *
 * 这一页看不见的（别的窗口刚说了话，到点的任务刚跑起来），开口以前再问一次服务器：{@link isLastTurn}。
 */
type Kept =
  /** 这一页正跑着它。 */
  | { how: "going" }
  /** 跑完了，也正常，正在查还有没有什么在等他。 */
  | { how: "checking"; last: string }
  | { how: "well"; runId: string; last: string };

const kept = new Map<string, Kept>();
/** 这一页自己发出去、正跑着的那一趟的编号，按对话记。 */
const running = new Map<string, string>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};
const listen = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
rememberForSession(() => {
  kept.clear();
  running.clear();
  changed();
});

type Said = { id: string; role: string };

/** 最后一条有人或员工说过的话、或者一步的结果；界面自己插的行不算。 */
function lastOf(messages: readonly Said[]): string {
  return (
    messages.findLast((message) =>
      ["user", "assistant", "tool"].includes(message.role),
    )?.id ?? ""
  );
}

export type WatchedTurn = {
  /** 盯着这一轮的每一趟：用到浏览器的一轮是好几趟，算最后那一趟怎么收的尾。返回不再盯。 */
  watch: (agent: Pick<AbstractAgent, "subscribe">) => () => void;
  /**
   * 整轮走完了，`answered` 是没有抛错，`messages` 是这时的对话。每一趟都没出错、最后一趟是正常说完的，才答 true：
   * 还要查有没有什么在等他，查完说 {@link settle}。
   * 要在界面知道员工闲下来之前说，卡片才不会抢在查完之前画出「继续」。
   */
  over: (answered: boolean, messages: readonly Said[]) => boolean;
  /** 查完了：`clear` 是没有什么在等他。这期间他按了停止、又开了一轮、或者退出登录了，就不记。 */
  settle: (clear: boolean) => void;
};

/** 这一页要跑一轮了。 */
export function beginWatchedTurn(threadId: string): WatchedTurn {
  let mine: Kept = { how: "going" };
  const become = (next: Kept | undefined) => {
    if (kept.get(threadId) !== mine) return false;
    if (next) {
      mine = next;
      kept.set(threadId, next);
    } else kept.delete(threadId);
    changed();
    return next !== undefined;
  };
  kept.set(threadId, mine);
  changed();
  let failed = false;
  /** 最后一趟正常说完时它的编号；还没说完、停下来等他、被叫停，都是空的。 */
  let finished: string | null = null;
  /** 最近发出去的一趟。 */
  let sent: string | undefined;
  return {
    watch(agent) {
      const subscription = agent.subscribe({
        // 每一趟发出去以前，不等它的开始事件：连接断在第一个事件以前的，也不再是上一趟的收尾。
        onRunInitialized: ({ input }) => {
          finished = null;
          sent = input.runId;
          running.set(threadId, sent);
        },
        onRunFinishedEvent: ({ event, input }) => {
          const { outcome } = event as { outcome?: { type?: unknown } | null };
          // 编号用发出去的那个，服务器记的是它；接进来的外部员工在收尾事件里写的可能是自己的。
          finished =
            !outcome || outcome.type === "success" ? input.runId : null;
        },
        onRunErrorEvent: () => {
          failed = true;
        },
        onRunFailed: () => {
          failed = true;
        },
        onCustomEvent: ({ event }) => {
          // 步数用完、时间到了：运行照样以 RUN_FINISHED 收尾，可事情没有说完。
          if (
            event.name === STEP_LIMIT_EVENT ||
            event.name === TURN_LIMIT_EVENT
          )
            failed = true;
        },
      });
      return () => subscription.unsubscribe();
    },
    over: (answered, messages) => {
      if (running.get(threadId) === sent) running.delete(threadId);
      return become(
        answered && !failed && finished !== null
          ? { how: "checking", last: lastOf(messages) }
          : undefined,
      );
    },
    settle(clear) {
      become(
        clear && !failed && finished !== null && mine.how === "checking"
          ? { how: "well", runId: finished, last: mine.last }
          : undefined,
      );
    },
  };
}

/**
 * 他在这段对话里按了停止，不管停的是哪一轮、是谁开的头：之前记下的不算了，正跑着的那一轮也不再算正常说完，
 * 哪怕它的收尾事件还是照常来了。
 */
export function turnStopped(threadId: string): void {
  if (kept.delete(threadId)) changed();
}

/**
 * 告诉服务器他按了停止：这段对话里还等着电脑上线的操作作废，不然旧电脑一上线就会执行。停下这一轮本身不管这些，
 * 它们早就交出去了。正好断网、服务器正在重启的，过一会儿再说，网络一恢复就说，说到成为止；说明是多久以前按的、按的
 * 是哪一趟：这期间他又交代的不算在里面，哪怕这句话在路上耽搁了，他先排着的下一句已经开始了。
 */
export async function giveUpWaiting(threadId: string): Promise<void> {
  const pressed = Date.now();
  const runId = running.get(threadId);
  const ago = () => Date.now() - pressed;
  for (let pause = 1_000; ago() < STOP_SAID_FOR_MS; pause *= 2)
    try {
      await client(`/api/threads/${encodeURIComponent(threadId)}/stopped`, {
        method: "POST",
        body: { ago: ago(), ...(runId ? { runId } : {}) },
        signal: AbortSignal.timeout(10_000),
      });
      return;
    } catch (error) {
      // 服务器听到了，不收（比如已经退出登录）：再说也一样。
      if (error instanceof RequestError && error.status < 500) return;
      await onlineAgainOr(Math.min(pause, 30_000));
    }
}
/** 一直说不成，说到什么时候为止。 */
const STOP_SAID_FOR_MS = 60 * 60_000;

/** 等这么久，或者等到网络恢复。 */
const onlineAgainOr = (ms: number) =>
  new Promise<void>((go) => {
    const over = () => {
      clearTimeout(timer);
      window.removeEventListener("online", over);
      go();
    };
    const timer = setTimeout(over, ms);
    window.addEventListener("online", over);
  });

/**
 * 服务器收下的最后一轮还是它，他也没有收回这件事：没有哪个窗口又说了话，没有别的事在这段对话里跑起来，员工没有
 * 暂停，活没有取消或者换人。问不到就当不是，由他按「继续」。
 */
export async function isLastTurn(turn: TurnEnd | undefined): Promise<boolean> {
  if (turn?.how !== "well") return false;
  const { threadId, runId } = turn;
  try {
    const response = await client(
      `/api/threads/${encodeURIComponent(threadId)}/last-turn?${new URLSearchParams({ runId })}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    return ((await response.json()) as { last?: unknown }).last === true;
  } catch {
    return false;
  }
}

/** 卡片看到的：刚跑完还在查、正常说完了。别的都是空的。 */
export type TurnEnd =
  | { how: "checking" }
  | { how: "well"; threadId: string; runId: string };

export function useTurnEnd(
  threadId: string,
  messages: readonly Said[],
): TurnEnd | undefined {
  const entry = useSyncExternalStore(
    listen,
    useCallback(() => kept.get(threadId), [threadId]),
    () => undefined,
  );
  if (entry?.how === "checking") return { how: "checking" };
  return entry?.how === "well" && entry.last === lastOf(messages)
    ? { how: "well", threadId, runId: entry.runId }
    : undefined;
}
