#!/usr/bin/env bun
/**
 * The hands of `isolation-windows.ps1`: presses the trial's buttons as a person would, through the web
 * view's debugging port, and says what came of it.
 *
 *   bun drive-windows.ts first|again|call|quit --cdp PORT --server URL [--away URL] [--work DIR]
 *       [--trial DIR] [--installed DIR] [--refuse DIR|DIR|…] [--shots DIR]
 *
 * `--trial` is the trial's folder and `--installed` where the installed app keeps its pairing.
 *
 * Prints one `PASS …` line per check, and stops at the first that fails.
 */
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ACTIONS } from "../guard";

const [scenario = ""] = process.argv.slice(2);
const option = (name: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? "" : (process.argv[at + 1] ?? "");
};
const cdp = `http://127.0.0.1:${option("cdp")}`;
const server = option("server");

type Target = { type: string; url: string; webSocketDebuggerUrl: string };

async function until<T>(
  what: string,
  get: () => Promise<T | undefined | null | false | "">,
  seconds = 45,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last: unknown;
  for (;;) {
    try {
      const value = await get();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > end)
      throw new Error(`Not within ${seconds} s: ${what} (${String(last)})`);
    await Bun.sleep(200);
  }
}

/** One window's page. */
class Page {
  #next = 0;
  #answers = new Map<number, (answer: Record<string, unknown>) => void>();
  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const answer = JSON.parse(String(event.data));
      this.#answers.get(answer.id)?.(answer);
      this.#answers.delete(answer.id);
    });
  }

  static async open(what: string, is: (url: string) => boolean): Promise<Page> {
    const target = await until(`a window showing ${what}`, async () => {
      const targets = (await (
        await fetch(`${cdp}/json/list`)
      ).json()) as Target[];
      return targets.find(({ type, url }) => type === "page" && is(url));
    });
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    return new Page(socket);
  }

  send(method: string, params: object = {}): Promise<Record<string, unknown>> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${method} was not answered`)),
        20_000,
      );
      this.#answers.set(id, (answer) => {
        clearTimeout(timer);
        if (answer.error) reject(new Error(JSON.stringify(answer.error)));
        else resolve(answer.result as Record<string, unknown>);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Runs `code` as the page, as if on a person's click. */
  async run<T = unknown>(code: string): Promise<T> {
    const { result, exceptionDetails } = (await this.send("Runtime.evaluate", {
      expression: `(async () => { const $ = (id) => document.getElementById(id); ${code} })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })) as { result: { value: T }; exceptionDetails?: unknown };
    if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails));
    return result.value;
  }

  type(id: string, text: string) {
    return this.run(
      `$(${JSON.stringify(id)}).value = ${JSON.stringify(text)}; $(${JSON.stringify(id)}).dispatchEvent(new Event("input", { bubbles: true }));`,
    );
  }
  click(id: string) {
    return this.run(`$(${JSON.stringify(id)}).click();`);
  }
  text(id: string) {
    return this.run<string>(
      `return $(${JSON.stringify(id)}).textContent.trim();`,
    );
  }
  visible(id: string) {
    return this.run<boolean>(
      `return $(${JSON.stringify(id)}).getClientRects().length > 0;`,
    );
  }
  /** Whether a person sees the whole of it as the window stands: inside its edges, nothing over it. */
  whole(id: string) {
    return this.run<boolean>(`
      const at = $(${JSON.stringify(id)}).getBoundingClientRect();
      const over = document.elementFromPoint((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      return at.height > 0 && at.top >= 0 && at.bottom <= innerHeight && $(${JSON.stringify(id)}).contains(over);`);
  }

  async shot(name: string) {
    const folder = option("shots");
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    const { data } = await this.send("Page.captureScreenshot", {
      captureBeyondViewport: true,
    });
    writeFileSync(join(folder, `${name}.png`), String(data), "base64");
  }
}

function pass(line: string) {
  console.log(`PASS ${line}`);
}
function check(holds: unknown, line: string, found?: unknown) {
  if (!holds) throw new Error(`${line}（实际：${JSON.stringify(found)}）`);
  pass(line);
}

const deviceWindow = () =>
  Page.open(
    "the device window",
    (url) =>
      new URL(url).hostname === "tauri.localhost" &&
      !url.includes("banner.html"),
  );
const workspace = () =>
  Page.open("the server", (url) => url.startsWith(`${server}/`));

async function seen() {
  return (await (await fetch(`${server}/__seen`)).json()) as {
    seen: { method: string; path: string }[];
    frames: { type: string; roots?: { ref: string }[] }[];
  };
}

async function ask(frame: object, count = 1): Promise<object[]> {
  const answer = await fetch(`${server}/__ask`, {
    method: "POST",
    body: JSON.stringify({ frame, count }),
  });
  if (!answer.ok) throw new Error(`/__ask said ${answer.status}`);
  return (await answer.json()) as object[];
}

/**
 * A page's call goes by UDP straight to an address, past the rules for names and pages. Apart from the
 * rest, since the web view takes ports of its own for one, whoever it is to.
 */
async function call() {
  const window = await deviceWindow();
  await until("the first step is shown", () => window.visible("sign-in"));
  await window.click("sign-in");
  const page = await workspace();
  const host = new URL(option("away")).hostname;
  const listener = createSocket("udp4");
  let heard = 0;
  listener.on("message", () => {
    heard += 1;
  });
  await new Promise<void>((ready) => listener.bind(0, host, ready));
  const { port } = listener.address();
  // The page's side first: were nothing to come even from here, nothing from there would prove nothing.
  const sender = createSocket("udp4");
  sender.send("here", port, host);
  await until("the listener hears", async () => heard === 1);
  sender.close();
  const candidates = await page.run<string[]>(`
    const call = new RTCPeerConnection({ iceServers: [{ urls: "stun:${host}:${port}" }] });
    const other = new RTCPeerConnection();
    const found = [];
    call.onicecandidate = ({ candidate }) => { if (candidate) found.push(candidate.candidate); };
    call.createDataChannel("x");
    await call.setLocalDescription(await call.createOffer());
    await other.setRemoteDescription(call.localDescription);
    await other.setLocalDescription(await other.createAnswer());
    await call.setRemoteDescription(other.localDescription);
    await call.addIceCandidate({ candidate: "candidate:1 1 udp 2122260223 ${host} ${port} typ host", sdpMid: "0" });
    await new Promise((done) => setTimeout(done, 4000));
    call.close(); other.close();
    return found;`);
  listener.close();
  check(
    heard === 1 && candidates.length === 0,
    "工作台里的网页用实时通话（WebRTC）连本机的局域网地址：一个包都没有发出去",
    { heard, candidates },
  );
}

async function first() {
  const window = await deviceWindow();
  await until("the first step is shown", () => window.visible("start"));
  check(
    await window.visible("trial"),
    "窗口顶上写明这是试用版，并有「退出试用版」",
  );
  await window.shot("1-sign-in");

  const away = option("away");
  await window.click("start-other");
  for (const address of [away, "https://bot.example.com", "bot.example.com"]) {
    await window.type("start-server", address);
    await window.click("sign-in");
    const said = await until("the refusal", () => window.text("start-error"));
    check(
      said.includes("试用版只连这台电脑"),
      `登录时填 ${address === away ? "本机的局域网地址" : address}：拒绝`,
      said,
    );
  }
  await window.type("server-input", away);
  await window.type("code-input", "ABCD-1234");
  await window.run('$("form").requestSubmit();');
  const code = await until("the refusal", () => window.text("form-error"));
  check(
    code.includes("试用版只连这台电脑"),
    "用配对码连本机的局域网地址：拒绝",
    code,
  );

  // The way a person has it: opened fresh, one press.
  await window.run("location.reload();");
  await until("the page is back", () => window.visible("sign-in"));
  check(
    (await window.text("start-hint")).includes("localhost:3775"),
    "不用填地址，默认就是本机试用服务",
  );
  await window.click("sign-in");
  const page = await workspace();
  await until("the page knows it is in the app", () =>
    page.run("return window.xiongbaoDevice?.version;"),
  );
  pass("点「登录」打开本机试用服务的工作台");

  for (const address of [away, "https://www.example.com"]) {
    const reached = await page.run(
      `return await fetch(${JSON.stringify(address)}, { mode: "no-cors" }).then(() => true, () => false);`,
    );
    check(
      reached === false,
      `工作台里的网页访问 ${address === away ? "本机的局域网地址" : address}：连不出去`,
    );
  }
  await page.run(`location.href = ${JSON.stringify(away)};`);
  await Bun.sleep(1500);
  const at = await page.run<string>("return location.href;");
  check(at.startsWith(`${server}/`), "工作台不能跳到别的地址", at);
  const opened = await page.run<boolean>(
    `const other = window.open(${JSON.stringify(away)}); return other === null;`,
  );
  check(opened, "工作台不能开出别的地址的窗口");

  // As the workspace page asks for it, then the button in the app's own window.
  await page.click("connect");
  await until("the account is named", async () =>
    (await window.text("connect-account")).includes("试用者"),
  );
  const scope = await window.text("connect-scope");
  check(
    scope.includes("工作文件夹") && !scope.includes("运行命令"),
    "连接前写明员工只能看和改文件",
    scope,
  );
  check(
    (await window.whole("connect-yes")) &&
      (await window.whole("connect-later")),
    "「连接这台电脑」和「暂不」都整个露在窗口里",
  );
  await window.shot("2-connect");
  await window.click("connect-yes");
  await until(
    "this computer is online",
    async () => (await window.text("state")) === "在线",
  );
  pass("连接这台电脑：在线");
  check(
    (await window.text("autostart")) === "未开启",
    "配对后没有开机自动启动",
  );
  for (const id of ["apps", "desktop"])
    check(
      !(await window.visible(id)),
      `窗口里没有「${id === "apps" ? "本机应用" : "桌面操作"}」`,
    );

  const add = async (path: string, write = false) => {
    await window.type("folder-name", "工作资料");
    await window.type("folder-path", path);
    await window.run(
      `$("folder-error").textContent = ""; $("folder-write").checked = ${write}; $("folder-form").requestSubmit();`,
    );
    return until("an answer about the folder", async () => {
      const error = await window.text("folder-error");
      if (error) return { error };
      const list = await window.text("folder-list");
      return list.includes(path) ? { error: "" } : undefined;
    });
  };
  for (const folder of option("refuse").split("|").filter(Boolean)) {
    const { error } = await add(folder);
    check(
      error.includes("试用版") && !error.includes("没有给出回应"),
      `添加文件夹 ${folder}：拒绝`,
      error,
    );
  }
  const work = option("work");
  check((await add(work, true)).error === "", "添加普通工作文件夹：可以");
  await window.shot("3-online");
  await page.shot("4-workspace");

  // What a coworker can do here, as the server asks for it.
  const root = await until("the folder is reported", async () => {
    const { frames } = await seen();
    return frames.findLast(({ type }) => type === "heartbeat")?.roots?.[0]?.ref;
  });
  let id = 0;
  const driven = new Set<string>();
  const act = async (action: string, payload: object) => {
    driven.add(action);
    const [answer] = await ask({
      ...{ type: "action", id: `${++id}`, key: `drive-${id}` },
      ...{ action, payload },
    });
    return answer as { ok: boolean; error?: string; output?: unknown };
  };
  const written = await act("files.write", {
    ...{ root, writable: true, path: "试用.txt", contents: "写在试用版里" },
  });
  const read = await act("files.read", { root, path: "试用.txt" });
  check(
    written.ok && JSON.stringify(read).includes("写在试用版里"),
    "员工能写、能读添加的文件夹",
    [written, read],
  );
  const edited = await act("files.edit", {
    ...{ root, writable: true, path: "试用.txt" },
    ...{ old_string: "写在", new_string: "改在" },
  });
  const bytes = await act("files.read_bytes", { root, path: "试用.txt" });
  check(edited.ok && bytes.ok, "员工能改、能下载添加的文件夹里的文件", [
    edited,
    bytes,
  ]);
  for (const [action, payload] of [
    ["files.glob", { root, pattern: "*.txt" }],
    ["files.list", { root }],
    ["files.stat", { root, path: "试用.txt" }],
  ] as const) {
    const found = await act(action, payload);
    check(
      found.ok && /试用\.txt|"kind":"file"/.test(JSON.stringify(found.output)),
      `员工能查文件（${action}）`,
      found,
    );
  }
  for (const [action, payload] of [
    ["files.grep", { root, pattern: "试用" }],
    ["exec", { command: "whoami" }],
    ["desktop.windows", { botId: "b" }],
    ["navigate", { botId: "b", url: server }],
    ["apps.discover", {}],
  ] as const) {
    const refused = await act(action, payload);
    check(
      !refused.ok && refused.error?.includes("试用版"),
      `员工要 ${action}：拒绝`,
      refused,
    );
  }
  const own = join(option("trial"), "data", "runner", "runner-workspace");
  for (const name of ["device.json", "runner\\runner-state.json"]) {
    const file = join(option("installed"), name);
    for (const [from, where] of [
      [own, {}],
      [work, { root }],
    ] as const) {
      const steps = relative(from, file);
      // It has to be the way there, or a refusal would say nothing.
      if (!steps.startsWith("..") || !existsSync(resolve(from, steps)))
        throw new Error(`${steps} does not lead from ${from} to a file.`);
      for (const path of [file, steps])
        for (const action of ["files.read", "files.read_bytes"]) {
          const refused = await act(action, { ...where, path });
          // The runner answers the second one this way, for whatever is outside its own workspace.
          const absent = '{"status":"absent"}';
          check(
            refused.ok
              ? action === "files.read_bytes" &&
                  JSON.stringify(refused.output) === absent
              : /absolute|'\.\.'|相对路径/.test(refused.error ?? ""),
            `员工要读正式版的 ${path}（${action}）：没有给`,
            refused,
          );
        }
    }
  }
  const forgotten = await act("roots.forget", { ref: "no-such-folder" });
  check(
    JSON.stringify(forgotten.output) === '{"removed":false}',
    "员工要去掉一个没有的文件夹（roots.forget）：什么都没去掉",
    forgotten,
  );
  const left = [...ACTIONS].filter((action) => !driven.has(action));
  check(left.length === 0, "放行的每一种动作都试过了", left);
}

async function again() {
  const window = await deviceWindow();
  await until(
    "online again",
    async () => (await window.text("state")) === "在线",
  );
  const page = await workspace();
  const signedIn = await until("the page answers", () =>
    page.run("return (await fetch('/api/me')).status === 200;"),
  );
  check(signedIn, "再次打开：还登录着，自动连上，不用再配对");
  check(
    (await window.text("folder-list")).includes(option("work")),
    "再次打开：添加的文件夹还在",
  );

  await page.click("connect");
  await until(
    "it says that it is connected",
    async () => (await window.text("connect-title")) === "这台电脑已经连接",
  );
  check(
    (await window.whole("connect-back")) &&
      !(await window.visible("connect-yes")) &&
      !(await window.visible("connect-again")),
    "同一个账号已经连着，再点连接：写明已经连接，只有「返回工作台」，不提改绑",
  );
  await window.shot("5-connected-already");
  await window.click("connect-back");

  // The warning makes this step its tallest.
  await fetch(`${server}/__as/u2`, { method: "POST" });
  await page.click("connect");
  const warning = await until("the warning", async () =>
    (await window.visible("connect-again")) ? window.text("connect-again") : "",
  );
  check(
    warning.includes("另一个账号"),
    "换一个账号登录，再点连接：提醒会改绑",
    warning,
  );
  await window.shot("6-another-account");
  const whole = await Promise.all(
    ["connect-again", "connect-yes", "connect-later"].map((id) =>
      window.whole(id),
    ),
  );
  check(
    whole.every(Boolean),
    "提醒出现以后，它和「连接这台电脑」「暂不」都整个露在窗口里",
    [whole, await window.run("return [innerWidth, innerHeight];")],
  );
  await window.click("connect-later");
  await fetch(`${server}/__as/u1`, { method: "POST" });
  await Bun.sleep(1000);
  const pairings = (await seen()).seen.filter(
    ({ path }) => path === "/api/runner/register",
  );
  check(
    (await window.text("state")) === "在线" && pairings.length === 1,
    "点「暂不」：没有改绑，还在线，从头到尾只配对过一次",
    pairings,
  );
}

async function quit() {
  const window = await deviceWindow();
  // The window goes with it, so there may be nobody left to answer.
  await Promise.race([
    window.click("trial-quit").catch(() => undefined),
    Bun.sleep(2000),
  ]);
}

const scenarios: Record<string, () => Promise<void>> = {
  first,
  again,
  call,
  quit,
};
const chosen = scenarios[scenario];
if (!chosen) {
  console.error(`Unknown scenario: ${scenario}`);
  process.exit(2);
}
try {
  await chosen();
  process.exit(0);
} catch (error) {
  console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
