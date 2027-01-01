import type { Attachment } from "@copilotkit/react-core/v2";
import { useEffect } from "react";
import { currentPageUserId } from "@/lib/auth/session-watch";
import { newId } from "@/lib/new-id";
import { rememberForSession } from "@/lib/session-memory";
import { dropFiles, keepFiles, readFiles, readyFiles } from "./kept-files";
import {
  forgetUnsent,
  holdUnsent,
  keepUnsent,
  leaveUnsent,
  NOWHERE,
  newUnsent,
  type UnsentMessage,
  type UnsentPlace,
  unsentAt,
} from "./unsent";

/**
 * 新对话的第一句话，从按下发送到对话打开。这一段里还没有对话，原来话只在内存里：挑员工、建对话、传附件的几秒里断开、
 * 刷新或者关掉页面，字和选好的文件就都没了，也没人告诉本人。
 *
 * 所以按下时就记进 `unsent.ts`（对话的位置写 `NOWHERE`），文件另存（`kept-files.ts`）；对话建好了就搬进那段对话，没建成
 * 就留着，由本人放回输入框再发。从不自己重新开始。
 *
 * 没开始成的话回到输入框里时，由那个输入框「拿着」：别处不列它，改了重发、或者清空了，就是不要原来那条了；没动它就
 * 走开，照旧列出来。
 */

export type FirstWords = {
  text: string;
  commandIds?: string[];
  /** 用 `@` 点名的那位。 */
  agentId?: string | null;
  /** 「发给」里选的，按顺序。 */
  to?: readonly string[];
  files?: readonly File[];
};

export const AWAY_REASON = "对话建好的时候你已经离开，这句话还没有发出去。";
const TAKEN_AWAY_REASON = "页面离开的时候它还在输入框里，没有发送。";
const SIGNED_OUT_REASON = "还没开始对话就退出登录了，这句话没有发出去。";

/** 正在开始的，和它记在谁名下。 */
const starting = new Map<
  string,
  { place: UnsentPlace; message: UnsentMessage }
>();
/** 每一句按下发送的时候是谁、是这一页上的第几次登录。 */
const asked = new Map<string, { place: UnsentPlace; session: number }>();
let session = 0;
/** 回到这一页输入框里的那几条。 */
const box = {
  ids: new Map<string, UnsentPlace>(),
  empty: true,
  files: 0,
  full: false,
};

/*
 * 在这一页退出登录不重新加载页面，挑员工、建对话、传附件这几步却还在往下走，再走就算到下一个登录的人头上了。到此为止，
 * 话记在原来那个人名下。
 */
rememberForSession(() => {
  for (const id of [...starting.keys()]) startFailed(id, SIGNED_OUT_REASON);
  leaveBox();
  session += 1;
});

/** 按下发送的那个人还在不在：开始对话的每一步之前都要问。 */
export const stillTheirs = (id: string): boolean =>
  (asked.get(id)?.session ?? session) === session;

/** 同上，不在了就不往下走。 */
export function mustBeTheirs(id: string): void {
  if (!stillTheirs(id)) throw new Error(SIGNED_OUT_REASON);
}

function placeFor(accountId = currentPageUserId()): UnsentPlace {
  return accountId
    ? { accountId, channelId: NOWHERE }
    : { accountId: "", channelId: NOWHERE, pageOnly: true };
}

const fileKey = (place: UnsentPlace, id: string) => `${place.accountId}:${id}`;

/** 按了发送。同一条说两遍只记一遍：首页一按就记，真正开始时又说一次。 */
export function keepStart(id: string, words: FirstWords): void {
  if (starting.has(id)) return;
  const place = asked.get(id)?.place ?? placeFor();
  if (!asked.has(id)) asked.set(id, { place, session });
  const files = words.files ?? [];
  const message = newUnsent({
    id,
    text: words.text,
    commandIds: words.commandIds ?? [],
    agentId: words.agentId ?? null,
    to: words.to ?? [],
    files: files.map((file) => file.name),
  });
  starting.set(id, { place, message });
  keepFiles(fileKey(place, id), files);
  keepUnsent(place, message);
}

/** 没能开始。`inBox`：字和附件已经还在输入框里了。 */
export function startFailed(
  id: string,
  reason: string,
  { inBox = false }: { inBox?: boolean } = {},
): void {
  const start = starting.get(id);
  if (!start) return;
  starting.delete(id);
  keepUnsent(start.place, {
    ...start.message,
    status: "unsent",
    reason,
  });
  if (inBox && stillTheirs(id)) putInBox(id, start.place);
}

/**
 * 对话建好了，附件也传好了：这句话从此记在那段对话里。交回记下的那一条，打开对话时用它发出去。`away` 是建好时本人
 * 已经不在看了，那就还没有发：列出来，打开那段对话时发。
 */
export function startOpened(
  id: string,
  channelId: string,
  attachments: Attachment[],
  { away = false }: { away?: boolean } = {},
): UnsentMessage | undefined {
  const start = starting.get(id);
  if (!start) return undefined;
  starting.delete(id);
  forgetStart(id, start.place);
  if (start.place.pageOnly) return undefined;
  const { to: _to, files: _files, ...rest } = start.message;
  const message: UnsentMessage = { ...rest, attachments };
  keepUnsent(
    { accountId: start.place.accountId, channelId },
    away ? { ...message, status: "unsent", reason: AWAY_REASON } : message,
  );
  return message;
}

/** 本人不要了，或者已经用不着了。 */
export function forgetStart(id: string, place = placeFor()): void {
  box.ids.delete(id);
  forgetUnsent(place, id);
  dropFiles(fileKey(place, id));
}

/** 这个人没开始成的那几句，先写的在前。 */
export const unstartedOf = (accountId: string): UnsentMessage[] =>
  unsentAt(placeFor(accountId));

/** 离开时输入框里还有没发的字：账号断开是整页跳走，不留一份就没了。 */
export function keepTyped(words: FirstWords): void {
  const files = words.files ?? [];
  if (!words.text.trim() && files.length === 0) return;
  // 框里的字就是它改出来的，不留两份。
  forgetBoxed();
  const id = newId();
  keepStart(id, words);
  startFailed(id, TAKEN_AWAY_REASON);
}

/** 放回输入框的这一条要的东西。`lost` 是没能留住的文件。 */
export type PutBack = {
  message: UnsentMessage;
  files: readonly File[];
  lost: readonly string[];
};

/** 本人按了「放回输入框」。别的窗口已经拿去了就给 null。拿到以后要么放进框里（`putInBox`），要么放下（`putDown`）。 */
export async function takeStart(
  accountId: string,
  id: string,
): Promise<PutBack | null> {
  const place = placeFor(accountId);
  const message = unsentAt(place).find((entry) => entry.id === id);
  if (!message || !holdUnsent(place, id)) return null;
  const files = await readFiles(fileKey(place, id));
  const left = files.map((file) => file.name);
  const lost = (message.files ?? []).filter((name) => {
    const at = left.indexOf(name);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
  return { message, files, lost };
}

export function putDown(accountId: string, id: string): void {
  leaveUnsent(placeFor(accountId), id);
}

/** 它的字现在在这一页的输入框里。 */
export function putInBox(id: string, place = placeFor()): void {
  if (holdUnsent(place, id)) box.ids.set(id, place);
}

/** 输入框里有没有字、有几个文件，每变一次说一次。从有到空：本人删掉了，或者发出去了，原来那条不再留。 */
export function noteBox(now: { empty?: boolean; files?: number }): void {
  Object.assign(box, now);
  const full = !box.empty || box.files > 0;
  if (box.full && !full) forgetBoxed();
  box.full = full;
}

/** 框里的正在发出去，或者已经另存了：原来那条不再留。 */
export function forgetBoxed(): void {
  for (const [id, place] of [...box.ids]) forgetStart(id, place);
}

/** 离开这一页，或者框里换了别的：没动过的照旧留着。 */
export function leaveBox(): void {
  for (const [id, place] of box.ids) leaveUnsent(place, id);
  box.ids.clear();
  box.empty = true;
  box.files = 0;
  box.full = false;
}

/** 有新对话输入框的那一页挂着它。`id` 是框里的字从哪一条来的。 */
export function useStartBox(id: string | undefined): void {
  useEffect(() => {
    if (id) putInBox(id);
  }, [id]);
  useEffect(() => {
    readyFiles();
    return leaveBox;
  }, []);
}
