/**
 * The pairing window's rules (ui/pairing.js), without a window: what the form accepts, what it says
 * when it does not, which screen each state shows, and what is handed to the shell's `pair` command.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  codeTaken,
  describeState,
  forgetServer,
  forgetWarning,
  normalizeServer,
  screenFor,
  stoppedByCode,
  submitPairing,
  validatePairing,
} from "../ui/pairing.js";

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

test("a code counts as taken from the first state after the try, connected yet or not", () => {
  for (const state of ["starting", "online", "offline", "restarting"])
    expect(codeTaken({ state: { state } })).toBe(true);
  // While it is tried, after a refusal, and with nothing paired at all, it was not.
  for (const state of ["pairing", "failed", "stopped", "unpaired"])
    expect(codeTaken({ state: { state } })).toBe(false);
  // The states are the shell's own names, and a try is told apart from an ordinary start.
  const shell = readFileSync(
    join(import.meta.dir, "../src-tauri/src/supervise.rs"),
    "utf8",
  );
  for (const state of ["Starting", "Online", "Offline", "Restarting"])
    expect(shell).toContain(`State::${state}`);
  expect(shell).toContain("shared.set(if pairing {");
  // Once it was taken, whatever goes wrong is not said at the form any more.
  const page = readFileSync(join(import.meta.dir, "../ui/main.js"), "utf8");
  expect(page).toContain("if (codeTyped && codeTaken(view)) {");
});

test("a refused code says that the connection there was has stopped too, and offers the way back", () => {
  const failed = {
    state: "failed",
    message: "配对失败：该配对码无效或已过期。",
  };
  expect(stoppedByCode({ paired: true, state: failed }, true)).toBe(true);
  // The try never got as far as the code: the connection was stopped for it all the same.
  const unstarted = {
    state: "failed",
    message: "无法启动设备端服务：os error 740",
  };
  expect(stoppedByCode({ paired: true, state: unstarted }, true)).toBe(true);
  // One that never had a connection lost none; and the button says it on the status page.
  expect(stoppedByCode({ paired: false, state: failed }, true)).toBe(false);
  expect(stoppedByCode({ paired: true, state: failed }, false)).toBe(false);
  // The code was taken and this computer is on its account now: nothing from before to go back to.
  const shell = readFileSync(
    join(import.meta.dir, "../src-tauri/src/supervise.rs"),
    "utf8",
  );
  for (const words of ['"配对失败：', '"配对失败，', '"无法启动设备端服务：'])
    expect(shell).toContain(words);
  for (const message of [
    "设备端服务连续 5 次异常退出，已停止自动重启。日志：runner.log",
    "设备端服务拒绝启动。",
  ])
    expect(
      stoppedByCode(
        { paired: true, state: { state: "failed", message } },
        true,
      ),
    ).toBe(false);
  for (const state of ["online", "pairing", "starting", "offline"])
    expect(stoppedByCode({ paired: true, state: { state } }, true)).toBe(false);
  const page = readFileSync(join(import.meta.dir, "../ui/index.html"), "utf8");
  const form = page.slice(page.indexOf('<form id="form">'));
  const said = form.slice(0, form.indexOf("</form>"));
  expect(said).toContain('<div id="form-stopped" hidden>');
  expect(said).toContain("这台电脑原来的连接也停了");
  // It submits nothing, and does not look like the main button of the form.
  expect(said).toContain(
    '<button id="form-restart" type="button" class="quiet">',
  );
});
