/**
 * 电脑不在线时，服务器把要在上面做的一步收下排队，答的是 `{ ok: true, queued: true, key }`
 * （`server/src/devices/channel.ts`）：收下了，什么都还没做，连上以后才会去做。
 *
 * 那个 `ok: true` 说的是「收下了」。照它画，一份还没写的文件就成了「保存了文件」，还带一条下载链接。
 */
export function waitsForComputer(answer: unknown): boolean {
  if (!answer || typeof answer !== "object") return false;
  const { queued, key } = answer as { queued?: unknown; key?: unknown };
  return queued === true && typeof key === "string";
}

/**
 * 排着队的一步，行上接在后面的话。说的是排进去那一刻：以后连上做成了，这条旧行读起来也还是对的，做的
 * 结果写在对话后面。
 */
export const WAITS_FOR_COMPUTER = "电脑当时不在线，连上以后再做";
