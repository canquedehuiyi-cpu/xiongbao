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
 * @param {{ state: string, attempt?: number, inSeconds?: number, message?: string }} state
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
      return { text: `出错：${state.message}`, tone: "bad" };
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
 * Whether the code typed at the form was taken: this computer is on its account from here on, connected yet
 * or not. The run that tries a code is in none of these; the shell comes to them once the runner paired.
 *
 * @param {{ state: { state: string } }} view
 */
export const codeTaken = (view) =>
  ["online", "offline", "starting", "restarting"].includes(view.state.state);

/**
 * Whether a code that did not work also stopped the connection this computer had. Trying a code stops the
 * runner first, and nothing starts it again after a refusal, or when the try itself could not be started;
 * the pairing from before is still there to go back to.
 *
 * Only while the try itself is what went wrong. A code that was taken has already moved this computer
 * to its account, so a runner that keeps failing after it has no connection from before to go back to.
 *
 * @param {{ paired: boolean, state: { state: string, message?: string } }} view
 * @param {boolean} codeTyped the last pairing was started from the code form
 */
export const stoppedByCode = (view, codeTyped) =>
  codeTyped &&
  view.paired &&
  view.state.state === "failed" &&
  // The words `supervise.rs` opens these two with, and none of what goes wrong once a code was taken.
  /^(配对失败|无法启动设备端服务)/.test(view.state.message ?? "");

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
 */
export function forgetWarning(paired) {
  return paired
    ? "更换后，这台电脑会断开原来的服务器，回到登录这一步。在这里添加过的文件夹和本机应用不会给别的账号用，换一个服务器地址也要重新添加，文件不会删除。原服务器上的这台设备记录，需要在那边网页的「设置 › 电脑与设备」里手动移除。"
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
