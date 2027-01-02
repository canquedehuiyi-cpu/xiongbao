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
 * 排着队的一步，行上接在后面的话。这条行以后不会改，所以说的是排进去那一刻：后来做成了、没做成、作废了，
 * 都另外写在对话后面，不能和这里说反。
 */
export const WAITS_FOR_COMPUTER = "电脑当时不在线，等它连上才做，结果写在后面";
