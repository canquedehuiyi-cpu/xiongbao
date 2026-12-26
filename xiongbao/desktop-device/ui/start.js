/**
 * The first two steps, and the words on them: sign in once and chat, then, only when a task needs it,
 * connect this computer. Nothing here needs a window, so `tests/start.test.ts` can check it under Bun.
 * `main.js` wires it to the page.
 */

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
const SHARED = "文件夹和本机应用，只有你在这里添加过的才能用。";
const WORKS_HERE =
  "在这台电脑上打开网页、运行命令、处理工作文件，危险的命令会先问你。";
const MAY_WORK_HERE =
  "有的服务器还会让员工在这台电脑上打开网页、运行命令、处理工作文件，危险的命令会先问你。";
export const LASTS =
  "一直有效，开机后自动连接。随时可以在网页「设置 › 电脑与设备」里移除这台电脑。";

/** @param {string | null | undefined} employeesRunOn */
export function connectScope(employeesRunOn) {
  if (employeesRunOn === "cloud") return [WINDOWS, SHARED];
  if (employeesRunOn === "device") return [WORKS_HERE, WINDOWS, SHARED];
  // An older server does not say, so the wider answer is on the screen before anybody agrees to it.
  return [WINDOWS, SHARED, MAY_WORK_HERE];
}

/**
 * What the connect step shows for the shell's answer.
 *
 * @param {{ prompt?: { account: { id: string, name: string, email: string }, server: string, employeesRunOn?: string | null }, refusal?: { message: string, signIn: boolean } }} answer
 */
export function describeConnect(answer) {
  if (answer.prompt) {
    const { account, server, employeesRunOn } = answer.prompt;
    // 只有熊宝账号的人，邮箱是服务器编的占位（server/src/xiongbao-account/identity.ts），本人没见过。
    const who =
      account.email &&
      account.email !== account.name &&
      !account.email.endsWith("@account.xiongbao.invalid")
        ? `${account.name}（${account.email}）`
        : account.name;
    return {
      account: who,
      accountId: account.id,
      server,
      scope: connectScope(employeesRunOn),
      ready: true,
      signIn: false,
      error: "",
    };
  }
  return {
    account: answer.refusal ? "还没有登录" : "正在读取…",
    accountId: "",
    server: "",
    scope: [],
    ready: false,
    signIn: answer.refusal?.signIn ?? false,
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
