import { DEVICE_CLIENT_CONNECT_PATH } from "@xiongbao/shared/connect-computer";
import { useSyncExternalStore } from "react";
import { rememberForSession } from "@/lib/session-memory";
import type { RegisteredDevice } from "./queries";

/**
 * 这个页面是不是开在设备端自己的窗口里，是的话开在哪台电脑上。
 *
 * 设备端只在服务器自己的页面上写下 `window.xiongbaoDevice`（`desktop-device/src-tauri/src/workspace.rs` 的
 * `page_note`）：一个版本号，和这台电脑配对后的设备 id，变了就再写一遍并发一个事件。普通浏览器和旧版设备端都
 * 没有它，页面就照旧给配对码。
 *
 * 只拿来决定画什么，不拿来判断谁有权做什么：能连接的只有设备端自己窗口里的那个按钮。
 */
export type ThisComputer = { version: string; deviceId: string | null };

const CHANGED = "xiongbao-device";
/** 他在设备端的「连接这台电脑」窗口里点了「暂不」（`workspace.rs` 的 `declined_note`）。 */
const DECLINED = "xiongbao-device-declined";

declare global {
  interface Window {
    xiongbaoDevice?: unknown;
  }
}

/** 认得出来才用；同一个对象每次读回同一份，`useSyncExternalStore` 靠这个判断变没变。 */
const read = new WeakMap<object, ThisComputer | null>();

export function thisComputer(): ThisComputer | null {
  const said =
    typeof window === "undefined" ? undefined : window.xiongbaoDevice;
  if (typeof said !== "object" || said === null) return null;
  const known = read.get(said);
  if (known !== undefined) return known;
  const { version, deviceId } = said as Record<string, unknown>;
  const answer =
    typeof version === "string"
      ? { version, deviceId: typeof deviceId === "string" ? deviceId : null }
      : null;
  read.set(said, answer);
  return answer;
}

function subscribe(changed: () => void) {
  window.addEventListener(CHANGED, changed);
  return () => window.removeEventListener(CHANGED, changed);
}

export function useThisComputer(): ThisComputer | null {
  return useSyncExternalStore(subscribe, thisComputer, () => null);
}

/** 列表里哪一台就是眼前这台；没配对、被移除了、或配对在别的账号下，都是没有。 */
export function pairedHere(
  here: ThisComputer | null,
  devices: readonly RegisteredDevice[],
): RegisteredDevice | undefined {
  return here?.deviceId
    ? devices.find((device) => device.deviceId === here.deviceId)
    : undefined;
}

/*
 * 设备端的那个窗口只有一个，最后是哪里请它打开的，它的「暂不」就答给哪里：换一张卡片去请、从设置页去请，前一处就
 * 不再等这个答案。答过一次也就没有了，所以连点几下、过后又从托盘打开它点「暂不」，都不会再算到谁头上。退出登录时
 * 同样忘掉：换号后迟到的「暂不」不能落到前一个账号的卡片上。
 */
let onDeclined: (() => void) | null = null;

function declined() {
  const answer = onDeclined;
  onDeclined = null;
  answer?.();
}

function forgetDeclined() {
  onDeclined = null;
  if (typeof window !== "undefined")
    window.removeEventListener(DECLINED, declined);
}

rememberForSession(forgetDeclined);

/**
 * 请设备端打开它自己的「连接这台电脑」窗口。那里写着连到谁的账号、能做什么，要人在那里按下才连。`whenDeclined`：
 * 他在那里点了「暂不」。旧版设备端不说，这时页面照旧等着，按钮也都还在。
 */
export function askToConnectThisComputer(whenDeclined: () => void) {
  // 每次请都挂一遍，不记着挂过没有：同一个函数在同一个窗口上只算一次，窗口换了也就跟着换。
  window.addEventListener(DECLINED, declined);
  onDeclined = whenDeclined;
  window.open(DEVICE_CLIENT_CONNECT_PATH, "_blank");
}
