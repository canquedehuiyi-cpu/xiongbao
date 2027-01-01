import { RequestError } from "@/lib/client";

/**
 * 断网时浏览器自己的话是英文的（「Failed to fetch」），换成人看得懂的；服务器说的照原样。
 */
export async function reached<T>(send: () => Promise<T>): Promise<T> {
  // 发出去以前就没有网。发出去以后才断的，服务器也许已经照办，不能说「什么都没有改」。
  const offline = navigator.onLine === false;
  try {
    return await send();
  } catch (failed) {
    const name = failed instanceof Error ? failed.name : undefined;
    const late = name === "TimeoutError";
    if (
      failed instanceof RequestError ||
      !(late || name === "TypeError" || name === "AbortError")
    )
      throw failed;
    // 发出去以前就没有网：肯定没送到，话留在原处，照实说什么都没有改。
    if (offline)
      throw new Error("没有连上服务器，什么都没有改。请看一下网络，再试一次。");
    // 断在路上的带着原来的错误：要不要替本人留着、等核对，看的是它（`isUnheard`）。
    throw new Error(
      late
        ? "服务器一直没有回应，不知道改过来没有。请再试一次。"
        : "和服务器的连接断了，不知道改过来没有。请再试一次。",
      { cause: failed },
    );
  }
}

/**
 * A press that gives something, takes it back or settles something: sent now or not at all.
 *
 * TanStack Query keeps a mutation pressed with no network and sends it once there is one. By then the
 * person may have said 「暂不」, cancelled or walked away, and nothing on the page says that it is still
 * to come. So with no network it fails at once, in words, and pressing again is theirs.
 */
export const atOnce = <Variables = void, Answer = void>(
  send: (variables: Variables) => Promise<Answer>,
) => ({
  networkMode: "always" as const,
  mutationFn: (variables: Variables): Promise<Answer> =>
    reached(() => send(variables)),
});

/** What a card's buttons press to let an app be used: while one is under way, 「暂不」 would say what is not so. */
export const ALLOWING = ["allowing-an-app"] as const;
