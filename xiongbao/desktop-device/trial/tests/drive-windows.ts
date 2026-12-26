#!/usr/bin/env bun
/**
 * The hands of `isolation-windows.ps1`: presses the trial's buttons as a person would, through the web
 * view's debugging port, and says what came of it.
 *
 *   bun drive-windows.ts first|again|change|back|call|quit --cdp PORT --server URL [--away URL] [--work DIR]
 *       [--trial DIR] [--installed DIR] [--refuse DIR|DIR|…] [--shots DIR]
 *
 * `--trial` is the trial's folder and `--installed` where the installed app keeps its pairing.
 *
 * Prints one `PASS …` line per check, and stops at the first that fails.
 */
import { createSocket } from "node:dgram";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/**
 * `of` and `as` are the account whose pairing it came through, and `link` which connection it was: every
 * start of the runner makes another one.
 */
type Frame = {
  type: string;
  of: string;
  link: number;
  roots?: { ref: string }[];
};
async function seen() {
  return (await (await fetch(`${server}/__seen`)).json()) as {
    seen: { method: string; path: string }[];
    frames: Frame[];
    as?: string;
    link?: number;
    pairings: number;
  };
}
/** How often the server paired this computer so far, whether or not its answer arrived. */
const pairings = async () => (await seen()).pairings;

async function ask(frame: object, count = 1): Promise<object[]> {
  const answer = await fetch(`${server}/__ask`, {
    method: "POST",
    body: JSON.stringify({ frame, count }),
  });
  if (!answer.ok) throw new Error(`/__ask said ${answer.status}`);
  return (await answer.json()) as object[];
}

type Action = { action: string; payload: object; key: string };
type Answer = { ok: boolean; error?: string; output?: unknown };

/** What a coworker does here, as the server asks for it. */
async function act(
  action: string,
  payload: object,
  key: string = crypto.randomUUID(),
): Promise<Answer> {
  const [answer] = await ask({ type: "action", id: key, key, action, payload });
  return answer as Answer;
}

/**
 * 「连接这台电脑」 in the workspace page, until the window has taken it up. Before that it may already show
 * this same step, for a computer that is not connected yet, and then it asks again whose account it is:
 * what was read from it a moment ago is gone, and comes back with the new answer.
 */
async function askToConnect(window: Page, page: Page) {
  await window.run(`
    const show = globalThis.showConnect;
    globalThis.tookUp = false;
    globalThis.showConnect = async () => {
      globalThis.showConnect = show;
      await show();
      globalThis.tookUp = true;
    };`);
  await page.click("connect");
  await until("the window takes up what the page asked", () =>
    window.run<boolean>("return globalThis.tookUp;"),
  );
}

/** Fills in the window's form for a folder, and gives what it says when it does not take it. */
async function add(window: Page, path: string, write = false) {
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
  await askToConnect(window, page);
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
  await until("this computer is online", () => online(window));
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

  // Once the list is there, as a person has it: read a moment too late, it wipes out what was just said.
  await folders(window);
  for (const folder of option("refuse").split("|").filter(Boolean)) {
    const { error } = await add(window, folder);
    check(
      error.includes("试用版") && !error.includes("没有给出回应"),
      `添加文件夹 ${folder}：拒绝`,
      error,
    );
  }
  const work = option("work");
  check(
    (await add(window, work, true)).error === "",
    "添加普通工作文件夹：可以",
  );
  await window.shot("3-online");
  await page.shot("4-workspace");

  const root = await until("the folder is reported", async () => {
    const { frames } = await seen();
    return frames.findLast(({ type }) => type === "heartbeat")?.roots?.[0]?.ref;
  });
  const driven = new Set<string>();
  const drive = (action: string, payload: object) => {
    driven.add(action);
    return act(action, payload);
  };
  const written = await drive("files.write", {
    ...{ root, writable: true, path: "试用.txt", contents: "写在试用版里" },
  });
  const read = await drive("files.read", { root, path: "试用.txt" });
  check(
    written.ok && JSON.stringify(read).includes("写在试用版里"),
    "员工能写、能读添加的文件夹",
    [written, read],
  );
  const edited = await drive("files.edit", {
    ...{ root, writable: true, path: "试用.txt" },
    ...{ old_string: "写在", new_string: "改在" },
  });
  const bytes = await drive("files.read_bytes", { root, path: "试用.txt" });
  check(edited.ok && bytes.ok, "员工能改、能下载添加的文件夹里的文件", [
    edited,
    bytes,
  ]);
  for (const [action, payload] of [
    ["files.glob", { root, pattern: "*.txt" }],
    ["files.list", { root }],
    ["files.stat", { root, path: "试用.txt" }],
  ] as const) {
    const found = await drive(action, payload);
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
    const refused = await drive(action, payload);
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
          const refused = await drive(action, { ...where, path });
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
  const forgotten = await drive("roots.forget", { ref: "no-such-folder" });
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
  await until("online again", () => online(window));
  const at = Date.now();
  const look = () =>
    window.run<string>(
      'return $("folder-list").textContent.trim() || $("folder-empty").textContent.trim();',
    );
  const atOnce = await look();
  // The window empties the list as the runner comes back, and asks for it anew.
  const { list } = await folders(window);
  console.log(
    `INFO 刚显示「在线」时，窗口的文件夹清单${atOnce ? "已经有了" : "还在读，既没有列出文件夹，也没有说没有"}；${Date.now() - at} 毫秒后看到：${list || "没有文件夹"}`,
  );
  const page = await workspace();
  const signedIn = await until("the page answers", () =>
    page.run("return (await fetch('/api/me')).status === 200;"),
  );
  check(signedIn, "再次打开：还登录着，自动连上，不用再配对");
  check(
    list.includes(option("work")),
    "再次打开：窗口里，添加的文件夹还在",
    list,
  );
  const refs = await reported("u1");
  const [root] = refs.now;
  const read = await act("files.read", { root, path: "试用.txt" });
  check(
    refs.now.length === 1 &&
      isDeepStrictEqual(refs.now, refs.before) &&
      JSON.stringify(read).includes("改在试用版里"),
    "再次打开：报给服务的还是原来那个文件夹，编号没变，员工照样读得到里面的文件",
    [refs, read],
  );

  await askToConnect(window, page);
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
  await askToConnect(window, page);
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
  const paired = await pairings();
  check(
    (await window.text("state")) === "在线" && paired === 1,
    "点「暂不」：没有改绑，还在线，从头到尾只配对过一次",
    paired,
  );
}

// --- another account gets this computer ---

/** In the first account's files, wherever they are; nothing given to the other one may hold it. */
const FIRST = "只属于第一个账号";
const OTHER = "只属于另一个账号";
/** One file in the coworkers' own workspace, by the same name for both. */
const NOTE = "备忘.txt";
/** The other account's own folder, made here for it. */
const theirs = () => join(dirname(option("work")), "trial-other");

/** The folder an account's runner last told the server of, or undefined. */
async function folderOf(account: string) {
  const beat = await until(`the runner's news as ${account}`, async () =>
    (await seen()).frames.findLast(
      ({ type, of }) => type === "heartbeat" && of === account,
    ),
  );
  return beat.roots?.[0]?.ref;
}

/**
 * The folders the runner tells the server of now that it is back, and what it told as the same account
 * the last time it was here.
 */
async function reported(account: string) {
  const told = (beat?: Frame) => beat?.roots?.map(({ ref }) => ref) ?? [];
  return until(`news as ${account} since it is back`, async () => {
    const { frames, link = 0 } = await seen();
    const beats = frames.filter(
      ({ type, of }) => type === "heartbeat" && of === account,
    );
    const now = beats.findLast((beat) => beat.link === link);
    const before = beats.findLast((beat) => beat.link < link);
    return now && { now: told(now), before: told(before) };
  });
}

/** Whether the window shows this computer as online. While another step is shown its text is an old one. */
const online = async (window: Page) =>
  (await window.visible("state")) && (await window.text("state")) === "在线";

/**
 * What the window shows about folders. It empties the list as another account comes on and asks for the
 * new one, so an empty list says nothing until it also says that there are none.
 */
const folders = (window: Page) =>
  until("the window's list of folders", async () => {
    if (!(await window.visible("folders"))) return undefined;
    const [list, none, held] = await window.run<string[]>(
      'return ["folder-list", "folder-empty", "folder-held"].map((id) => $(id).textContent.trim());',
    );
    return list || none ? { list: list ?? "", held: held ?? "" } : undefined;
  });

type When = "换了账号" | "重开以后";
/**
 * Work of the first account, done before the change and asked for again by the other one: some of it
 * right after the change and the rest not before the app was opened again, because the runner answers
 * what it was asked before with the answer it gave then.
 */
const earlier = (when: When, root?: string): Action[] =>
  [{ path: NOTE }, { root, path: "试用.txt" }].map((payload, index) => ({
    ...{ action: "files.read", payload },
    key: `first-${when === "换了账号" ? "change" : "back"}-${index}`,
  }));

/** Signs `account` in and asks to connect this computer to it. Gives the warning the window has for it. */
async function offerTo(window: Page, account: string) {
  await fetch(`${server}/__as/${account}`, { method: "POST" });
  await askToConnect(window, await workspace());
  return until("the warning", async () =>
    (await window.visible("connect-again")) ? window.text("connect-again") : "",
  );
}

const onlineAs = (window: Page, account: string) =>
  until(
    `online as ${account}`,
    async () => (await seen()).as === account && (await online(window)),
  );

/** Presses the button of that step, the first time or once more, and it works. */
async function connectNow(window: Page, account: string) {
  const before = await pairings();
  await window.click("connect-yes");
  await onlineAs(window, account);
  check((await pairings()) === before + 1, "改绑：重新配对了一次，已经在线");
}

/**
 * Presses it, and it does not work. What the window then says: why, and what became of the connection
 * from before, with both ways on from there in sight.
 */
async function connectInVain(window: Page, what: string) {
  await window.click("connect-yes");
  const why = await until("why it did not work", async () =>
    (await window.visible("connect-error")) ? window.text("connect-error") : "",
  );
  const left = await window.text("connect-stopped");
  await window.shot(`7-${what}`);
  const ids = ["error", "stopped", "yes", "restore", "later"];
  const whole = await Promise.all(
    ids.map((id) => window.whole(`connect-${id}`)),
  );
  const again = await window.text("connect-yes");
  const restore = await window.text("connect-restore");
  check(
    whole.every(Boolean) &&
      again === "再连接一次" &&
      restore === "恢复原来的连接",
    `${what}：没有连上，这一步还开着，原因和「再连接一次」「恢复原来的连接」「暂不」都整个露在窗口里`,
    [why, left, whole, again, restore],
  );
  // Whoever pressed a button never saw a code, and has no command line. A folder is named as it is.
  check(
    !/配对码|--|runner|token/i.test((why + left).replaceAll(/「[^」]*」/g, "")),
    `${what}：说的都是看得懂的话，不提配对码和命令`,
    [why, left],
  );
  return { why, left };
}

/** A program somebody left running in `folder`, until `work` is done. */
async function whileUsed(folder: string, work: () => Promise<void>) {
  const code = 'console.log("here"); setInterval(() => {}, 1000);';
  const program = Bun.spawn([process.execPath, "-e", code], {
    ...{ cwd: folder, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  });
  try {
    await program.stdout.getReader().read();
    await work();
    if (program.exitCode !== null)
      throw new Error("The program in the folder ended by itself.");
  } finally {
    program.kill();
    await program.exited;
  }
}

/** The files below `folder` that hold `text`, by whatever name or only by `name`. */
function holding(folder: string, text: string, name?: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && (!name || entry.name === name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file, "utf8").includes(text));
}

/**
 * The other account is on: it is given nothing of the first one's, by any way there is. `mine` are the
 * files in its coworkers' workspace so far.
 */
async function keptApart(window: Page, when: When, mine: string[]) {
  const work = option("work");
  const shown = await folders(window);
  // Nor how many there were.
  check(
    !shown.list.includes(work) && !shown.held,
    `${when}：窗口里没有第一个账号添加的文件夹`,
    shown,
  );
  const root = await folderOf("u1");
  if (!root) throw new Error("The first account's folder was never reported.");
  const told = (await seen()).frames.filter(
    ({ type, of, roots }) =>
      type === "heartbeat" &&
      of === "u2" &&
      roots?.some(({ ref }) => ref === root),
  );
  check(told.length === 0, `${when}：没有向新账号报过第一个账号的文件夹`, told);
  // By its reference, should somebody still know it.
  const inFolder = { root, path: "试用.txt" };
  const tried: [string, object][] = [
    ["files.read", inFolder],
    ["files.read_bytes", inFolder],
    ["files.stat", inFolder],
    ["files.list", { root }],
    ["files.glob", { root, pattern: "*" }],
    ["files.write", { root, writable: true, path: "闯入.txt", contents: "x" }],
    [
      "files.edit",
      { ...inFolder, writable: true, old_string: "改在", new_string: "x" },
    ],
  ];
  for (const [action, payload] of tried) {
    const answer = await act(action, payload);
    check(
      !answer.ok,
      `${when}：拿第一个账号的文件夹编号来用（${action}）：拒绝`,
      answer,
    );
  }
  const forgotten = await act("roots.forget", { ref: root });
  check(
    JSON.stringify(forgotten.output) === '{"removed":false}',
    `${when}：去不掉第一个账号的文件夹`,
    forgotten,
  );
  check(
    !existsSync(join(work, "闯入.txt")) &&
      readFileSync(join(work, "试用.txt"), "utf8").includes("改在试用版里"),
    `${when}：第一个账号的文件夹里，文件都在，没有被改过`,
  );
  // The coworkers' own workspace, and work the first account had asked for, asked for again.
  const own = await act("files.read", { path: NOTE });
  const bytes = await act("files.read_bytes", { path: NOTE });
  const listed = await act("files.list", {});
  const { entries } = (listed.output ?? {}) as { entries?: { path: string }[] };
  const open = join(option("trial"), "data", "runner", "runner-workspace");
  check(
    ![own, bytes].some((answer) => {
      const text = JSON.stringify(answer);
      return (
        text.includes(FIRST) ||
        text.includes(Buffer.from(FIRST).toString("base64"))
      );
    }) &&
      JSON.stringify(entries?.map(({ path }) => path)) ===
        JSON.stringify(mine) &&
      holding(open, FIRST).length === 0,
    `${when}：工作文件夹里没有第一个账号的文件`,
    [own, bytes, listed],
  );
  for (const { action, payload, key } of earlier(when, root)) {
    const answer = await act(action, payload, key);
    check(
      !JSON.stringify(answer).includes(FIRST) &&
        !JSON.stringify(answer).includes("改在试用版里"),
      `${when}：重发第一个账号做过的任务（${action}），拿不到当时的结果`,
      answer,
    );
  }
}

/** From the first account to another one, which then adds a folder of its own. */
async function change() {
  const window = await deviceWindow();
  const root = await folderOf("u1");
  const written = await act("files.write", { path: NOTE, contents: FIRST });
  const answers: string[] = [];
  for (const { action, payload, key } of [
    ...earlier("换了账号", root),
    ...earlier("重开以后", root),
  ])
    answers.push(JSON.stringify(await act(action, payload, key)));
  check(
    written.ok &&
      answers.filter((answer) => answer.includes(FIRST)).length === 2 &&
      answers.filter((answer) => answer.includes("改在试用版里")).length === 2,
    "换账号之前：第一个账号的员工读得到工作文件和添加的文件夹",
    [written, answers],
  );

  const warning = await offerTo(window, "u2");
  await window.shot("7-to-u2");
  check(
    warning.includes("添加过的文件夹不会给这个账号用") &&
      warning.includes("连回原来的账号，它的文件夹和工作文件都会恢复"),
    "改绑前的提醒写明：别的账号添加过的文件夹不会给新账号用，连回原来的账号会恢复",
    warning,
  );

  // Somebody still works in the first account's files: nobody else gets this computer.
  const paired = await pairings();
  const open = join(option("trial"), "data", "runner", "runner-workspace");
  await whileUsed(open, async () => {
    const { why, left } = await connectInVain(window, "旧程序还没停");
    check(
      why.includes("文件和账号都没有变") && /关掉|停/.test(why),
      "旧程序还没停：不许换账号，写明什么都没变、要先关掉什么",
      why,
    );
    check(
      left.includes("不影响它") &&
        (await pairings()) === paired &&
        holding(open, FIRST).length === 1,
      "旧程序还没停：这次连接没有用掉，第一个账号的文件原样没动",
      [left, await pairings()],
    );
    await window.click("connect-restore");
    await onlineAs(window, "u1");
    const { list } = await folders(window);
    const [note, file] = [
      await act("files.read", { path: NOTE }),
      await act("files.read", { root, path: "试用.txt" }),
    ];
    check(
      (await pairings()) === paired &&
        list.includes(option("work")) &&
        JSON.stringify(note).includes(FIRST) &&
        JSON.stringify(file).includes("改在试用版里"),
      "点「恢复原来的连接」：还是第一个账号，不用再配对，文件夹和工作文件都在",
      [await pairings(), list, note, file],
    );
  });

  // The server took this one, and its answer never arrived.
  await offerTo(window, "u2");
  await fetch(`${server}/__lose`, { method: "POST" });
  const lost = await connectInVain(window, "服务器的答复丢了");
  check(
    lost.why.includes("没有答复") &&
      lost.left.includes("说不准") &&
      (await pairings()) === paired + 1 &&
      holding(open, FIRST).length === 1,
    "服务器的答复丢了：照实说不知道有没有连上，第一个账号的文件原样没动",
    [lost, await pairings()],
  );
  await connectNow(window, "u2");
  await keptApart(window, "换了账号", []);
  await window.shot("8-another-account");

  mkdirSync(theirs(), { recursive: true });
  const chosen = await add(window, theirs(), true);
  const { list } = await folders(window);
  check(
    chosen.error === "" &&
      list.includes(theirs()) &&
      !list.includes(option("work")),
    "新账号自己选一个文件夹：可以，窗口里只有这一个",
    [chosen, list],
  );
  const own = await until("the other account's folder is reported", () =>
    folderOf("u2"),
  );
  const mine = await act("files.write", {
    ...{ root: own, writable: true, path: NOTE, contents: OTHER },
  });
  const work = await act("files.write", { path: NOTE, contents: OTHER });
  check(mine.ok && work.ok, "新账号的员工能写自己的文件夹和自己的工作文件", [
    mine,
    work,
  ]);
  const kept = join(option("trial"), "data", "runner");
  check(
    [FIRST, OTHER].every((text) => holding(kept, text, NOTE).length === 1),
    "两个账号的工作文件用同一个名字也各是各的，谁的都没有被删掉或盖掉",
    [FIRST, OTHER].map((text) => holding(kept, text, NOTE)),
  );
}

/** Opened again with the other account still on, and then back to the first one. */
async function back() {
  const window = await deviceWindow();
  await until(
    "online again",
    async () => (await seen()).as === "u2" && (await online(window)),
  );
  // The first account's, the one whose answer was lost, and the other account's.
  check((await pairings()) === 3, "重开以后：新账号自动连上，不用再配对");
  await keptApart(window, "重开以后", [NOTE]);
  check(
    (await folders(window)).list.includes(theirs()),
    "重开以后：窗口里，新账号自己选的文件夹还在",
  );
  const own = await folderOf("u2");
  const theirRefs = await reported("u2");
  check(
    theirRefs.now.length === 1 &&
      isDeepStrictEqual(theirRefs.now, theirRefs.before),
    "重开以后：报给服务的只有新账号自己的文件夹，编号没变",
    theirRefs,
  );

  await offerTo(window, "u1");
  await window.shot("9-to-u1");
  await connectNow(window, "u1");
  const shown = await folders(window);
  check(
    shown.list.includes(option("work")) &&
      !shown.list.includes(theirs()) &&
      !shown.held,
    "换回第一个账号：窗口里，原来的文件夹不用重新添加，也看不到另一个账号的",
    shown,
  );
  const refs = await reported("u1");
  check(
    refs.now.length === 1 &&
      isDeepStrictEqual(refs.now, refs.before) &&
      refs.now[0] !== own,
    "换回第一个账号：报给服务的还是原来那个文件夹，编号没变，没有另一个账号的",
    refs,
  );
  const root = await folderOf("u1");
  const read = JSON.stringify([
    await act("files.read", { path: NOTE }),
    await act("files.read", { root, path: "试用.txt" }),
  ]);
  check(
    read.includes(FIRST) && read.includes("改在试用版里"),
    "换回第一个账号：员工又读得到原来的工作文件和文件夹",
    read,
  );
  const refused = await act("files.read", { root: own, path: NOTE });
  check(
    !refused.ok && !read.includes(OTHER),
    "换回第一个账号：读不到另一个账号的文件",
    [refused, read],
  );
  check(
    readFileSync(join(theirs(), NOTE), "utf8").includes(OTHER),
    "换回第一个账号：另一个账号的文件夹里，文件还在",
  );
  rmSync(theirs(), { recursive: true });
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
  change,
  back,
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
