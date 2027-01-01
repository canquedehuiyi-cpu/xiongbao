/**
 * 批准卡上的内容不悄悄截断。放不下的地方写明一共多少、还有多少没显示：以前一封发给 25 个人的邮件，卡片只列前
 * 20 个，没有一个字提到还有 5 个，点了「允许」25 个人都收到。
 *
 * 服务器交给页面的内容（`server/src/approvals/types.ts` 的 `approvalPreview`）、网页上的卡片、聊天软件的卡片和
 * 手机推送，写的都是这里的话。
 */

/** 内容大到服务器也给不全时，写在这一项末尾的话。 */
export const textCutNote = (total: number, left: number): string =>
  `…（共 ${total} 字，太长了，还有 ${left} 字没有显示）`;
export const listCutNote = (total: number, left: number): string =>
  `（共 ${total} 项，太长了，还有 ${left} 项没有显示）`;
const TEXT_CUT = /…（共 (\d+) 字，太长了，还有 \d+ 字没有显示）$/;
const LIST_CUT = /^（共 (\d+) 项，太长了，还有 \d+ 项没有显示）$/;

/** 一项内容先摆多少：名单几个、文字几个字、几行。 */
export type FoldRoom = { entries: number; chars: number; lines: number };
/** 网页卡片上先摆的，其余的点开看。 */
export const CARD_ROOM: FoldRoom = { entries: 20, chars: 600, lines: 12 };

/** 先摆出来的开头，和「共 25 人，还有 5 人没显示」。 */
export type Folded = { head: string; note: string };

const folded = (head: string, total: number, shown: number, unit: string) => ({
  head,
  note: `共 ${total} ${unit}，还有 ${total - shown} ${unit}没显示`,
});

/** 一段文字一共多少字；服务器给的时候已经截过的，按原来的长度算。 */
const textTotal = (text: string): number =>
  Number(TEXT_CUT.exec(text)?.[1] ?? text.length);

/** 太长的文字先摆的开头；放得下的是 undefined，照原样全摆。 */
export function foldText(
  text: string,
  room: FoldRoom = CARD_ROOM,
): Folded | undefined {
  let end = Math.min(text.length, room.chars);
  let line = -1;
  for (let count = 0; count < room.lines; count++) {
    line = text.indexOf("\n", line + 1);
    if (line < 0) break;
  }
  if (line >= 0) end = Math.min(end, line);
  // 不从一个字（表情占两个单元）的中间切开。
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
  if (!text.slice(end).trim()) return undefined;
  return folded(`${text.slice(0, end)}…`, textTotal(text), end, "字");
}

/** 一份名单有几个，按什么数：都是邮箱地址就按「人」，别的按「项」。 */
function listTotal(entries: readonly unknown[]): {
  total: number;
  unit: string;
} {
  const last = entries.at(-1);
  const cut = typeof last === "string" ? LIST_CUT.exec(last) : null;
  const people = (cut ? entries.slice(0, -1) : entries).every(
    (entry) =>
      typeof entry === "string" &&
      /^(?:[^<>]{0,200}<)?[^\s@<>]+@[^\s@<>]+>?$/.test(entry),
  );
  return {
    total: cut ? Number(cut[1]) : entries.length,
    unit: people ? "人" : "项",
  };
}

/** 一份名单摆成文字：都是文字的用逗号连起来，别的照 JSON 写。 */
export const listText = (entries: readonly unknown[]): string =>
  entries.every((entry) => typeof entry === "string")
    ? entries.join(", ")
    : JSON.stringify(entries, null, 2);

/** 太长的名单先摆的前几个，一个都不切开；放得下的是 undefined。 */
export function foldList(
  entries: readonly unknown[],
  room: FoldRoom = CARD_ROOM,
): Folded | undefined {
  let shown = 0;
  while (
    shown < Math.min(entries.length, room.entries) &&
    !foldText(listText(entries.slice(0, shown + 1)), room)
  )
    shown++;
  if (shown === entries.length) return undefined;
  // 头一个就放不下的，按文字摆开头。
  if (shown === 0) return foldText(listText(entries), room);
  const { total, unit } = listTotal(entries);
  return folded(`${listText(entries.slice(0, shown))} …`, total, shown, unit);
}

/** 「25 人」「1320 字」：一项内容有多少，给不列内容、只说有多少的地方用。 */
export function amountOf(value: unknown): string {
  if (Array.isArray(value)) {
    const { total, unit } = listTotal(value);
    return `${total} ${unit}`;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `${textTotal(text ?? "")} 字`;
}
