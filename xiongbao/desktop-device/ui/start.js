/**
 * The first two steps, and the words on them: sign in once and chat, then, only when a task needs it,
 * connect this computer. Nothing here needs a window, so `tests/start.test.ts` can check it under Bun.
 * `main.js` wires it to the page.
 */

import { COMES_BACK } from "./pairing.js";

/** @typedef {(command: string, args?: Record<string, unknown>) => Promise<unknown>} Invoke */

/** The host a person reads, for an address the shell has already checked. */
export function hostOf(server) {
  return server.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

/**
 * What the sign-in step shows. With a server of its own the build asks for nothing: the address is
 * behind 「使用其他服务器」. Without one it is the only thing asked for, and only this once.
 *
 * @param {{ defaultServer?: string | null }} view
 * @param {boolean} other the person asked for another server
 */
export function signInStep(view, other) {
  const known = view.defaultServer ?? "";
  const asksAddress = other || !known;
  return {
    asksAddress,
    offersOther: Boolean(known) && !other,
    hint: asksAddress
      ? "填平时在浏览器里打开的那个网址，只用填这一次。"
      : `会打开 ${hostOf(known)}。`,
  };
}

/**
 * Remember the server and open its workspace, where the person signs in. `retry` says the same button
 * may be pressed again to open the page anyway: this app's own check can be blocked on a network where
 * the page itself still loads.
 *
 * @param {string} server
 * @param {boolean} anyway
 * @param {Invoke} invoke
 * @returns {Promise<{ ok: true } | { ok: false, error: string, retry: boolean }>}
 */
export async function openServer(server, anyway, invoke) {
  if (!server.trim()) {
    return { ok: false, error: "请输入服务器地址。", retry: false };
  }
  try {
    await invoke("open_server", { server, anyway });
    return { ok: true };
  } catch (error) {
    const message = String(error);
    return { ok: false, error: message, retry: message.startsWith("连不上 ") };
  }
}

/** What connecting allows, for how long, and where it is taken back. One line each. */
const WINDOWS =
  "看你打开的窗口。要替你点击或输入时，每个任务都先请你当场允许，你一动鼠标就停。";
const SHARED = "文件夹和本机应用，只有在这台电脑上给这个账号添加过的才能用。";
const WORKS_HERE =
  "在这台电脑上打开网页、运行命令、处理工作文件，危险的命令会先问你。";
const MAY_WORK_HERE =
  "有的服务器还会让员工在这台电脑上打开网页、运行命令、处理工作文件，危险的命令会先问你。";
/** What quitting does and does not end, and where it ends for good. */
const ENDS =
  "退出以后重新打开会自动连上，不用再连接一次。要永久取消，在网页「设置 › 电脑与设备」里移除这台电脑。";
export const LASTS = `一直有效，开机后自动连接。${ENDS}`;
/** The same for a computer that is connected already and does not start this app by itself. */
const LASTS_OPENED = `没有开启开机自动启动，打开设备端以后才会连上。${ENDS}`;

/**
 * How long it lasts. Connecting turns starting at login on; the tray can turn it off again.
 *
 * @param {boolean} connected
 * @param {boolean | undefined} autostart
 */
export const lasts = (connected, autostart) =>
  connected && autostart === false ? LASTS_OPENED : LASTS;

/** @param {string | null | undefined} employeesRunOn */
export function connectScope(employeesRunOn) {
  if (employeesRunOn === "cloud") return [WINDOWS, SHARED];
  if (employeesRunOn === "device") return [WORKS_HERE, WINDOWS, SHARED];
  // An older server does not say, so the wider answer is on the screen before anybody agrees to it.
  return [WINDOWS, SHARED, MAY_WORK_HERE];
}

/** What another account does not get along with this computer (`runner/src/accounts.ts`). */
const STAYS_BEHIND =
  "别的账号在这里添加过的文件夹和本机应用不会给这个账号用，要用请重新添加。这台电脑上的文件不会删除。";
const TITLE = "让员工使用这台电脑";
const LEAD = "聊天不需要这一步，任务要用到这台电脑时再连接。";
const CONNECT = "连接这台电脑";
const RECONNECT = "重新连接这台电脑";
const AGAIN = "再连接一次";

/**
 * How this computer stands with the account on the screen, as the shell answers it
 * (`src-tauri/src/connect.rs`, `Standing`). Only `connected` says there is nothing to do. Whatever is
 * not known for certain, an answer this file has no words for included, warns that the computer moves
 * to that account. `changing` is an answer that can turn into another one by itself, so the window asks
 * again while the person looks at it.
 *
 * @param {string | undefined} standing
 * @param {string} [state] the shell's state: a runner that was given up on comes back only when asked
 * @param {{ comesBack?: boolean, again?: boolean }} [more] `comesBack`: what the account before added here
 *   comes back with it; `again`: the last try to connect did not work
 */
export function describeStanding(standing, state, more = {}) {
  const behind = more.comesBack ? STAYS_BEHIND + COMES_BACK : STAYS_BEHIND;
  const step = {
    connected: false,
    changing: false,
    title: TITLE,
    lead: LEAD,
    warning: "",
    action: CONNECT,
  };
  switch (standing) {
    case "new":
      return step;
    case "connected":
      return {
        ...step,
        connected: true,
        title: "这台电脑已经连接",
        lead: "它就连在下面这个账号上，不用再连接一次。",
      };
    case "away": {
      const given = state === "failed" || state === "stopped";
      return {
        ...step,
        changing: !given,
        lead: "它已经连在下面这个账号上，只是现在没有连上服务器。",
        warning: given
          ? "设备端服务停了，不会自己连上。重新连接一次就好，还是连到这个账号。"
          : "通常等一下就会自动连上。一直连不上，再重新连接一次，还是连到这个账号。",
        action: RECONNECT,
      };
    }
    case "removed":
      return {
        ...step,
        lead: "它以前连在下面这个账号上，后来被移除了。要再用，请重新连接。",
        action: RECONNECT,
      };
    case "other":
      return {
        ...step,
        warning: `这台电脑现在连接的是另一个账号。再连接一次，会改成连接到上面这个账号，原来那个账号就不能再用它。${behind}`,
      };
    default:
      return {
        ...step,
        changing: true,
        // After a try that did not work, what became of the connection before is said next to it.
        warning: `${more.again ? "" : "这台电脑以前连接过，现在不能确定连的是不是这个账号。"}再连接一次，会改成连接到上面这个账号。${behind}`,
      };
  }
}

/** @param {{ name: string, email: string }} account */
const nameOf = ({ name, email }) =>
  // 只有熊宝账号的人，邮箱是服务器编的占位（server/src/xiongbao-account/identity.ts），本人没见过。
  email && email !== name && !email.endsWith("@account.xiongbao.invalid")
    ? `${name}（${email}）`
    : name;

/**
 * What the connect step shows for the shell's answer.
 *
 * @param {{ prompt?: { account: { id: string, name: string, email: string }, standing?: string, server: string, employeesRunOn?: string | null }, refusal?: { message: string, signIn: boolean } }} answer
 * @param {string} [state] the shell's state
 * @param {{ comesBack?: boolean, again?: boolean }} [more] as for `describeStanding`
 */
export function describeConnect(answer, state, more = {}) {
  if (answer.prompt) {
    const { account, server, employeesRunOn } = answer.prompt;
    const standing = describeStanding(answer.prompt.standing, state, more);
    return {
      ...standing,
      action: more.again ? AGAIN : standing.action,
      account: nameOf(account),
      accountId: account.id,
      server,
      scope: connectScope(employeesRunOn),
      ready: true,
      signIn: false,
      error: "",
    };
  }
  const signIn = answer.refusal?.signIn ?? false;
  return {
    // Nothing is known about it yet, so nothing is said about it.
    ...describeStanding("new"),
    action: more.again ? AGAIN : CONNECT,
    // The server did not answer: it may the next time.
    changing: !!answer.refusal && !signIn,
    account: !answer.refusal
      ? "正在读取…"
      : signIn
        ? "还没有登录"
        : "暂时读不到",
    accountId: "",
    server: "",
    scope: [],
    ready: false,
    signIn,
    error: answer.refusal?.message ?? "",
  };
}

/** A refusal as the shell sends it, or anything else that went wrong, as one shape. */
export function readRefusal(error) {
  if (error && typeof error === "object" && typeof error.message === "string") {
    return { message: error.message, signIn: error.signIn === true };
  }
  return { message: String(error), signIn: false };
}

/** @param {Invoke} invoke */
export async function readPrompt(invoke) {
  try {
    return { prompt: await invoke("connect_prompt") };
  } catch (error) {
    return { refusal: readRefusal(error) };
  }
}

/**
 * Connect this computer to the account the person was shown. Null once the pairing is under way.
 *
 * @param {string} account the id of the account on the screen
 * @param {Invoke} invoke
 */
export async function connectComputer(account, invoke) {
  try {
    await invoke("connect_computer", { account });
    return null;
  } catch (error) {
    return readRefusal(error);
  }
}

/**
 * Whose this computer is now, for the page with its folders and apps: what is added there is for that
 * account's coworkers, and the workspace may be signed in as somebody else. `warning` is empty where it
 * is the same account, and where nobody is signed in to compare it with.
 *
 * @param {{ prompt?: { account: { name: string, email: string }, standing?: string }, refusal?: { signIn: boolean } }} answer
 *   as `readPrompt` resolves it; empty while it is asked for
 * @returns {{ account: string, warning: string }}
 */
export function describeWhose(answer) {
  if (!answer.prompt) {
    let account = "正在查看…";
    if (answer.refusal)
      account = answer.refusal.signIn
        ? "工作台还没有登录，登录后才能看到"
        : "暂时查不到";
    return { account, warning: "" };
  }
  const { account, standing } = answer.prompt;
  const who = nameOf(account);
  switch (standing) {
    case "connected":
    case "away":
    case "removed":
      return { account: who, warning: "" };
    case "other":
      return {
        account: `另一个账号，不是工作台里登录的 ${who}`,
        warning: `这台电脑现在连接的是另一个账号，不是工作台里登录的 ${who}。在这里添加的文件夹和本机应用，会给那个账号的员工用。`,
      };
    default:
      return {
        account: `不能确定是不是工作台里登录的 ${who}`,
        warning: `现在不能确定这台电脑连接的是不是工作台里登录的 ${who}。在这里添加的文件夹和本机应用，会给它连接的那个账号的员工用。`,
      };
  }
}
