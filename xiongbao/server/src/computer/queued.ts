/**
 * 电脑不在线时，要在上面做的一步由 `devices/channel.ts` 收下排队，答的只有 `{ queued: true, key }`：还没有做，
 * 也没有内容可读，连上以后才会去做。工具外面再包一层 `ok: true`，说的是「收下了」，不是「做成了」。
 */
export function isQueued(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { queued?: unknown }).queued === true
  );
}
