/**
 * The 「设备端版本」 row and its button, from the shell's `update` status (src-tauri/src/update.rs), with
 * nothing that needs a window, so `tests/update.test.ts` can check it under Bun. `main.js` wires it.
 */

/**
 * @param {string} version this app's version
 * @param {{ state: string, version?: string, message?: string } | undefined} update
 * @returns {{ text: string, tone: "ok" | "wait" | "bad" | "", action: string | null }}
 */
export function describeUpdate(version, update) {
  const state = update?.state ?? "off";
  switch (state) {
    case "idle":
      return { text: version, tone: "", action: "检查更新" };
    case "checking":
      return { text: `${version} · 正在检查更新…`, tone: "wait", action: null };
    case "upToDate":
      return {
        text: `${version} · 已是最新版本`,
        tone: "ok",
        action: "检查更新",
      };
    case "downloading":
      return {
        text: `${version} · 正在下载新版本 ${update.version}…`,
        tone: "wait",
        action: null,
      };
    case "ready":
      return {
        text: `${version} · 新版本 ${update.version} 已下载`,
        tone: "wait",
        action: `安装 ${update.version} 并重新打开`,
      };
    case "installing":
      return {
        text: `正在安装新版本 ${update.version}…`,
        tone: "wait",
        action: null,
      };
    case "failed":
      return {
        text: `${version} · ${update.message ?? "检查更新失败"}`,
        tone: "bad",
        action: "重试",
      };
    default:
      // A build without an update key (development and CI builds): no button.
      return { text: version, tone: "", action: null };
  }
}

/**
 * The button's click: the shell checks, or installs an update that is ready.
 * @param {(command: string) => Promise<unknown>} invoke
 */
export function updateNow(invoke) {
  return invoke("update_now");
}
