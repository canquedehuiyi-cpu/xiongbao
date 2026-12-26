import { DEVICE_CLIENT_CONNECT_PATH } from "@xiongbao/shared/connect-computer";
import { useSyncExternalStore } from "react";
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

/** 请设备端打开它自己的「连接这台电脑」窗口。那里写着连到谁的账号、能做什么，要人在那里按下才连。 */
export function askToConnectThisComputer() {
  window.open(DEVICE_CLIENT_CONNECT_PATH, "_blank");
}
