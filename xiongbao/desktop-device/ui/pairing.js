/**
 * The pairing form's rules and the words for each state, with nothing that needs a window, so
 * `tests/pairing.test.ts` can check them under Bun. `main.js` wires them to the page.
 *
 * The Rust side checks the same things again (`src-tauri/src/sidecar.rs`): this copy is here so a
 * mistake is pointed out next to the field, before anything is started.
 */

/**
 * An address as a person types it: without a scheme it is https, or plain http for this very computer.
 *
 * @param {string} input
 * @returns {{ server: string, error?: undefined } | { error: string, server?: undefined }}
 */
export function normalizeServer(input) {
  const typed = input.trim();
  if (!typed) return { error: "请输入服务器地址。" };
  const address = typed.includes("://")
    ? typed
    : `${/^(localhost|127\.0\.0\.1)([:/]|$)/.test(typed) ? "http" : "https"}://${typed}`;
  const match = address.match(/^(https?:\/\/)(.*)$/);
  if (!match) return { error: "服务器地址需要以 https:// 或 http:// 开头。" };
  // 照提示从浏览器抄来的常是登录页、对话或邀请链接：只认它在哪台服务器上，后面的不要。
  const rest = match[2].split(/[/?#]/)[0];
  if (!rest || /\s/.test(rest)) return { error: "服务器地址不完整。" };
  return { server: match[1] + rest };
}

/**
 * @param {{ server: string, code: string, name: string }} form
 * @returns {{ ok: true, value: { server: string, code: string, name: string } } | { ok: false, field: "server" | "code" | "name", error: string }}
 */
export function validatePairing(form) {
  const server = normalizeServer(form.server);
  if (server.error !== undefined) {
    return { ok: false, field: "server", error: server.error };
  }
  const code = form.code.trim();
  if (!code) return { ok: false, field: "code", error: "请输入配对码。" };
  if (code.length > 64 || /\s/.test(code)) {
    return { ok: false, field: "code", error: "配对码格式不正确。" };
  }
  const name = form.name.trim();
  if ([...name].length > 120) {
    return { ok: false, field: "name", error: "设备名称不能超过 120 个字符。" };
  }
  return { ok: true, value: { server: server.server, code, name } };
}

/**
 * What the window shows for the state `status` returns.
 *
 * @param {{ state: string, attempt?: number, inSeconds?: number, message?: string, before?: string }} state
 * @returns {{ text: string, tone: "ok" | "wait" | "bad" | "idle" }}
 */
export function describeState(state) {
  switch (state.state) {
    case "online":
      return { text: "在线", tone: "ok" };
    case "pairing":
      return { text: "正在配对…", tone: "wait" };
    case "starting":
      return { text: "正在连接…", tone: "wait" };
    case "offline":
      return { text: "离线，正在重连", tone: "wait" };
    case "restarting":
      return {
        text: `设备端服务已退出，${state.inSeconds} 秒后第 ${state.attempt} 次重启`,
        tone: "wait",
      };
    case "failed":
      return {
        // What did not work was connecting, and the reason begins with that.
        text: state.before ? (state.message ?? "") : `出错：${state.message}`,
        tone: "bad",
      };
    case "stopped":
      return { text: "已停止", tone: "idle" };
    default:
      return { text: "未配对", tone: "idle" };
  }
}

/**
 * Which part of the window to show: signing in until a server is known, then connecting this computer
 * (which chatting does not need), and the status once it is paired. `asked` when the workspace page's
 * 「连接这台电脑」 brought the window up: a computer paired before can be connected again then.
 *
 * @param {{ paired: boolean, server?: string | null, state: { state: string } }} view
 * @param {boolean} [asked]
 */
export function screenFor(view, asked = false) {
  if (view.state.state === "pairing") return "pairing";
  if (asked && view.server) return "connect";
  if (view.paired) return "status";
  return view.server ? "connect" : "start";
}

/**
 * Whether the last try to connect worked: this computer is on its account from here on, connected yet or
 * not, and what goes wrong later is no longer about the try. The run that tries is in none of these; the
 * shell comes to them once the runner paired.
 *
 * @param {{ state: { state: string, before?: string } }} view
 */
export const triedWell = (view) =>
  ["online", "offline", "starting", "restarting"].includes(view.state.state) ||
  (view.state.state === "failed" && !view.state.before);

/** By what a try that did not work left of the connection from before (`Before` in `supervise.rs`). */
const STILL_GOOD =
  "为了这次连接，这台电脑原来的连接先停了，这次没连上不影响它。不再试的话，可以点「恢复原来的连接」接着用。";
const EARLIER = {
  untouched: STILL_GOOD,
  kept: STILL_GOOD,
  ended: "这台电脑原来的连接已经失效，恢复不了，只能再连接一次。",
  unsure:
    "为了这次连接，这台电脑原来的连接先停了，现在说不准它还能不能用。可以再连接一次，也可以点「恢复原来的连接」试试。",
};

/**
 * What going back to the account from before brings back (`runner/src/accounts.ts`). Said only where the
 * shell knows it to be so: a server from before accounts had a name starts every connection empty.
 */
export const COMES_BACK =
  "以后在同一个服务器地址连回原来的账号，它的文件夹、本机应用、工作文件和浏览器登录都会恢复，不用重新添加。";

/**
 * What a try to connect that did not work means for the connection this computer had. Trying stops the
 * runner first, and nothing starts it again by itself. Null unless the try itself is what went wrong:
 * one that worked has moved this computer to its account, with nothing from before to go back to.
 *
 * `restore` says that there is something to go back to, or may be.
 *
 * @param {{ paired: boolean, state: { state: string, before?: string } }} view
 * @param {boolean} codeTyped a code was typed at the form; whoever pressed the button never saw one
 * @returns {{ text: string, restore: boolean } | null}
 */
export function describeFailedTry(view, codeTyped) {
  const before = view.state.state === "failed" ? view.state.before : undefined;
  if (!before) return null;
  let code = "";
  if (codeTyped && before !== "untouched")
    code =
      before === "unsure"
        ? "刚才的配对码可能已经用掉了，再连接请换一个新的。"
        : "刚才的配对码已经用掉了，再连接要换一个新的。";
  return {
    text: (view.paired ? (EARLIER[before] ?? EARLIER.unsure) : "") + code,
    restore: view.paired && before !== "ended",
  };
}

/**
 * Submit the form: check it, then hand it to the shell. Resolves to the message to show under the
 * form, or null when the pairing run has started.
 *
 * @param {{ server: string, code: string, name: string }} form
 * @param {(command: string, args?: Record<string, unknown>) => Promise<unknown>} invoke
 */
export async function submitPairing(form, invoke) {
  const checked = validatePairing(form);
  if (!checked.ok) return checked.error;
  try {
    await invoke("pair", checked.value);
    return null;
  } catch (error) {
    return String(error);
  }
}

/**
 * What the 「更换服务器」 confirmation says before anything is changed.
 *
 * @param {boolean} paired whether this computer is connected, or only signed in to chat
 * @param {boolean} [comesBack] what the account added here comes back with it
 */
export function forgetWarning(paired, comesBack = false) {
  return paired
    ? `更换后，这台电脑会断开原来的服务器，回到登录这一步。在这里添加过的文件夹和本机应用不会给别的账号用，换一个服务器地址也要重新添加，文件不会删除。${comesBack ? COMES_BACK : ""}原服务器上的这台设备记录，需要在那边网页的「设置 › 电脑与设备」里手动移除。`
    : "更换后会回到登录这一步。你在原来服务器上的对话都还在那边。";
}

/**
 * Unpair from the current server so the form can pair to another. Resolves to an error message,
 * or null once the form is back.
 *
 * @param {(command: string, args?: object) => Promise<unknown>} invoke
 * @returns {Promise<string | null>}
 */
export async function forgetServer(invoke) {
  try {
    await invoke("forget_server");
    return null;
  } catch (error) {
    return String(error);
  }
}
