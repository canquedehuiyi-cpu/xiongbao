/**
 * The pairing window's rules (ui/pairing.js), without a window: what the form accepts, what it says
 * when it does not, which screen each state shows, and what is handed to the shell's `pair` command.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  describeFailedTry,
  describeState,
  forgetServer,
  forgetWarning,
  normalizeServer,
  screenFor,
  submitPairing,
  triedWell,
  validatePairing,
} from "../ui/pairing.js";

const shell = readFileSync(
  join(import.meta.dir, "../src-tauri/src/supervise.rs"),
  "utf8",
);
const page = readFileSync(join(import.meta.dir, "../ui/main.js"), "utf8");

const form = {
  server: " https://bot.example.com/ ",
  code: " AB12CD34 ",
  name: " 前台电脑 ",
};

test("a filled-in form is tidied and passed on", () => {
  expect(validatePairing(form)).toEqual({
    ok: true,
    value: {
      server: "https://bot.example.com",
      code: "AB12CD34",
      name: "前台电脑",
    },
  });
});

test("each field says what is wrong with it, in Chinese", () => {
  expect(validatePairing({ ...form, server: "ftp://bot.example.com" })).toEqual(
    {
      ok: false,
      field: "server",
      error: "服务器地址需要以 https:// 或 http:// 开头。",
    },
  );
  expect(validatePairing({ ...form, server: " " })).toMatchObject({
    field: "server",
    error: "请输入服务器地址。",
  });
  expect(validatePairing({ ...form, code: "   " })).toMatchObject({
    ok: false,
    field: "code",
    error: "请输入配对码。",
  });
  expect(validatePairing({ ...form, code: "AB 12" })).toMatchObject({
    field: "code",
  });
  expect(validatePairing({ ...form, name: "名".repeat(121) })).toMatchObject({
    field: "name",
  });
  expect(validatePairing({ ...form, name: "名".repeat(120) }).ok).toBe(true);
});

test("server addresses match the runner's own rule", () => {
  expect(normalizeServer("http://10.0.0.5:3000//")).toEqual({
    server: "http://10.0.0.5:3000",
  });
  expect(normalizeServer("https://").error).toBe("服务器地址不完整。");
  expect(normalizeServer("ftp://x").error).toBeDefined();
});

test("an address may be typed without its scheme, as the shell completes it (sidecar.rs)", () => {
  expect(normalizeServer("bot.example.com").server).toBe(
    "https://bot.example.com",
  );
  expect(normalizeServer("bot.example.com:8443/").server).toBe(
    "https://bot.example.com:8443",
  );
  expect(normalizeServer("localhost:4780").server).toBe(
    "http://localhost:4780",
  );
  expect(normalizeServer("127.0.0.1:4780").server).toBe(
    "http://127.0.0.1:4780",
  );
  expect(normalizeServer("localhost.example.com").server).toBe(
    "https://localhost.example.com",
  );
});

test("what people copy from the browser is a page on the server: only the server counts (sidecar.rs does the same)", () => {
  for (const typed of [
    "https://bot.example.com/sign",
    "bot.example.com/sign?invited=1#invitation=abc",
    "https://bot.example.com/sign?invited=1#invitation=a/b",
    "https://bot.example.com?next=/x",
    "https://bot.example.com#top",
  ])
    expect(normalizeServer(typed).server).toBe("https://bot.example.com");
  expect(normalizeServer("http://10.0.0.5:3000/channel/1").server).toBe(
    "http://10.0.0.5:3000",
  );
  expect(normalizeServer("https:///sign").error).toBe("服务器地址不完整。");
});

test("submitting checks first and never calls the shell with a bad form", async () => {
  const calls: unknown[] = [];
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
  };
  expect(await submitPairing({ ...form, code: "" }, invoke)).toBe(
    "请输入配对码。",
  );
  expect(calls).toEqual([]);

  expect(await submitPairing(form, invoke)).toBeNull();
  expect(calls).toEqual([
    [
      "pair",
      { server: "https://bot.example.com", code: "AB12CD34", name: "前台电脑" },
    ],
  ]);
});

test("a refusal from the shell is shown as it was given", async () => {
  const invoke = async () => {
    throw "这台电脑已配对到 https://a。";
  };
  expect(await submitPairing(form, invoke)).toBe(
    "这台电脑已配对到 https://a。",
  );
});

test("the window asks for a sign-in first, then offers to connect this computer, then shows the status", () => {
  const server = "https://bot.example.com";
  const unpaired = { state: "unpaired" };
  expect(screenFor({ paired: false, server: null, state: unpaired })).toBe(
    "start",
  );
  // Signed in to a server without pairing: chatting works, connecting is offered.
  expect(screenFor({ paired: false, server, state: unpaired })).toBe("connect");
  expect(
    screenFor({ paired: false, server, state: { state: "pairing" } }),
  ).toBe("pairing");
  // A refused pairing goes back to where it was tried.
  expect(screenFor({ paired: false, server, state: { state: "failed" } })).toBe(
    "connect",
  );
  expect(
    screenFor({ paired: false, server: null, state: { state: "failed" } }),
  ).toBe("start");
  expect(screenFor({ paired: true, server, state: { state: "offline" } })).toBe(
    "status",
  );
});

test("a computer paired before can be connected again when the workspace page asks, and only then", () => {
  const view = {
    paired: true,
    server: "https://bot.example.com",
    state: { state: "offline" },
  };
  expect(screenFor(view)).toBe("status");
  expect(screenFor(view, true)).toBe("connect");
  expect(screenFor({ ...view, state: { state: "pairing" } }, true)).toBe(
    "pairing",
  );
});

test("changing the server says what is lost, and nothing about a device record there never was", () => {
  expect(forgetWarning(true)).toContain("「设置 › 电脑与设备」里手动移除");
  expect(forgetWarning(true)).toContain("不会给别的账号用");
  expect(forgetWarning(false)).not.toContain("设备");
  // What comes back is said only where it does.
  expect(forgetWarning(true, true)).toContain("连回原来的账号");
  expect(forgetWarning(true)).not.toContain("连回原来的账号");
});

test("every state the shell reports has words, matching the tray's", () => {
  expect(describeState({ state: "online" })).toEqual({
    text: "在线",
    tone: "ok",
  });
  expect(describeState({ state: "offline" }).text).toBe("离线，正在重连");
  expect(
    describeState({ state: "restarting", attempt: 2, inSeconds: 4 }).text,
  ).toBe("设备端服务已退出，4 秒后第 2 次重启");
  expect(describeState({ state: "failed", message: "boom" })).toEqual({
    text: "出错：boom",
    tone: "bad",
  });
  // A try to connect says so itself, on the tray too.
  expect(
    describeState({
      state: "failed",
      message: "没有连上：boom",
      before: "kept",
    }),
  ).toEqual({ text: "没有连上：boom", tone: "bad" });
  expect(describeState({ state: "unpaired" }).text).toBe("未配对");
});

test("changing the server asks the shell to forget the pairing and reports a refusal", async () => {
  const calls: unknown[] = [];
  expect(
    await forgetServer(async (command: string) => {
      calls.push(command);
    }),
  ).toBeNull();
  expect(calls).toEqual(["forget_server"]);
  expect(
    await forgetServer(async () => {
      throw "无法清除原来的配对记录：拒绝访问";
    }),
  ).toBe("无法清除原来的配对记录：拒绝访问");
});

test("a try counts as worked from the first state after it, connected yet or not", () => {
  for (const state of ["starting", "online", "offline", "restarting"])
    expect(triedWell({ state: { state } })).toBe(true);
  // What goes wrong later is not about the try any more, and the shell then says nothing of before.
  expect(triedWell({ state: { state: "failed" } })).toBe(true);
  // While it is tried, after a refusal, and with nothing paired at all, it did not.
  for (const state of ["pairing", "stopped", "unpaired"])
    expect(triedWell({ state: { state } })).toBe(false);
  for (const before of ["untouched", "kept", "ended", "unsure"])
    expect(triedWell({ state: { state: "failed", before } })).toBe(false);
  // The states are the shell's own names, and a try is told apart from an ordinary start.
  for (const state of ["Starting", "Online", "Offline", "Restarting"])
    expect(shell).toContain(`State::${state}`);
  expect(shell).toContain("shared.set(if pairing {");
  // The button's try too: whoever pressed it stays at the step until it worked.
  expect(page).toContain("if (triedBy && triedWell(view)) {");
  expect(page).toContain('triedBy = "button";');
  expect(page).toContain('triedBy = "code";');
});

const tried = (before: string, paired = true, byCode = false) =>
  describeFailedTry({ paired, state: { state: "failed", before } }, byCode);

test("a try that did not work says what became of the connection there was, and offers the way back only where there is one", () => {
  for (const before of ["untouched", "kept"]) {
    expect(tried(before)?.restore, before).toBe(true);
    expect(tried(before)?.text, before).toContain("这次没连上不影响它");
    expect(tried(before)?.text, before).toContain("「恢复原来的连接」");
  }
  expect(tried("ended")?.restore).toBe(false);
  expect(tried("ended")?.text).toContain("恢复不了");
  expect(tried("ended")?.text).not.toContain("「恢复原来的连接」");
  // Not known, and a word this window does not have: said as it is, and it may be tried.
  for (const before of ["unsure", "something-new"]) {
    expect(tried(before)?.restore, before).toBe(true);
    expect(tried(before)?.text, before).toContain("说不准");
  }
  // One that never had a connection lost none.
  for (const before of ["untouched", "kept", "ended", "unsure"])
    expect(tried(before, false), before).toEqual({ text: "", restore: false });
});

test("a typed code is spoken of to whoever typed it, and to nobody who only pressed the button", () => {
  expect(tried("kept", true, true)?.text).toContain("配对码已经用掉了");
  expect(tried("ended", false, true)?.text).toContain("换一个新的");
  expect(tried("unsure", true, true)?.text).toContain("可能已经用掉");
  // Not taken: whether it is still good is what the refusal itself says.
  expect(tried("untouched", true, true)?.text).not.toContain("配对码");
  for (const before of ["untouched", "kept", "ended", "unsure"])
    for (const paired of [true, false])
      expect(tried(before, paired)?.text, before).not.toContain("配对码");
});

test("whatever is not a try that failed has nothing from before to speak of", () => {
  for (const state of ["online", "pairing", "starting", "offline", "stopped"])
    expect(describeFailedTry({ paired: true, state: { state } }, true)).toBe(
      null,
    );
  // The code was taken, and the service then failed: this computer is on its new account.
  expect(
    describeFailedTry({ paired: true, state: { state: "failed" } }, true),
  ).toBe(null);
  // The shell has these four, and no fifth.
  const list = shell.match(/pub enum Before \{([\s\S]*?)\n\}/)?.[1] ?? "";
  expect(
    [...list.matchAll(/^ {4}([A-Z][a-z]+),$/gm)].map((name) =>
      (name[1] ?? "").toLowerCase(),
    ),
  ).toEqual(["untouched", "kept", "ended", "unsure"]);
});

test("the reason, the way back and the next try are at the form, at the step and on the status page", () => {
  const html = readFileSync(join(import.meta.dir, "../ui/index.html"), "utf8");
  const part = (from: string, to: string) =>
    html.slice(html.indexOf(from)).split(to)[0] ?? "";
  const form = part('<form id="form">', "</form>");
  const step = part('<div id="connect-decide">', "</section>");
  const status = part('<section id="status"', "</section>");
  for (const [where, ids] of [
    [form, ["form-error", "form-stopped-text", "form-restart"]],
    [step, ["connect-error", "connect-stopped", "connect-restore"]],
    [status, ["status-stopped", "status-again", "restart"]],
  ] as const)
    for (const id of ids) expect(where).toContain(`id="${id}"`);
  // It submits nothing, and does not look like the main button of the form.
  expect(form).toContain(
    '<button id="form-restart" type="button" class="quiet">',
  );
  // Read before either button is reached.
  expect(step.indexOf("connect-stopped")).toBeLessThan(
    step.indexOf('id="connect-yes"'),
  );
});

test("nothing a person reads in the window is a command line", () => {
  const runner = readFileSync(
    join(import.meta.dir, "../../runner/src/index.ts"),
    "utf8",
  );
  const said = [...runner.matchAll(/"([^"\n]*[\u4e00-\u9fff][^"\n]*)"/g)].map(
    (words) => words[1] ?? "",
  );
  expect(said.length).toBeGreaterThan(5);
  // What begins with an argument is about that argument, for whoever typed it in a terminal.
  for (const words of said.filter((words) => !words.startsWith("--")))
    expect(words).not.toMatch(/(^|[^\w-])--?[a-z]/);
});
