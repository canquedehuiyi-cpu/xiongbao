/**
 * Signing in once, and connecting this computer without a code (ui/start.js): what is asked for, what
 * is said before anything is allowed, and what is handed to the shell.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  connectComputer,
  connectScope,
  describeConnect,
  hostOf,
  LASTS,
  openServer,
  readPrompt,
  signInStep,
} from "../ui/start.js";

const page = readFileSync(join(import.meta.dir, "../ui/index.html"), "utf8");

test("a build with its own server asks for nothing before 「登录」", () => {
  const step = signInStep({ defaultServer: "https://bot.example.com" }, false);
  expect(step).toEqual({
    asksAddress: false,
    offersOther: true,
    hint: "会打开 bot.example.com。",
  });
  expect(
    signInStep({ defaultServer: "https://bot.example.com" }, true),
  ).toMatchObject({ asksAddress: true, offersOther: false });
});

test("a build without one asks for the address, and nothing else", () => {
  for (const view of [{}, { defaultServer: null }]) {
    expect(signInStep(view, false)).toMatchObject({
      asksAddress: true,
      offersOther: false,
    });
  }
  const start = page.slice(
    page.indexOf('<section id="start"'),
    page.indexOf('<section id="connect"'),
  );
  expect(start.match(/<input/g)).toHaveLength(1);
  expect(start).not.toContain("配对码");
});

test("signing in hands the shell the address, and a server that cannot be reached may be opened anyway", async () => {
  const calls: unknown[] = [];
  const reached = async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
  };
  expect(await openServer("bot.example.com", false, reached)).toEqual({
    ok: true,
  });
  expect(calls).toEqual([
    ["open_server", { server: "bot.example.com", anyway: false }],
  ]);
  const refuses = (message: string) => async () => {
    throw message;
  };
  expect(
    await openServer("x.cn", false, refuses("连不上 x.cn，请检查网络后再试。")),
  ).toMatchObject({ ok: false, retry: true });
  // An address that answers as something else is a mistake to correct, not one to push past.
  expect(
    await openServer("x.cn", false, refuses("x.cn 上没有找到数字员工的服务。")),
  ).toMatchObject({ ok: false, retry: false });
  expect(await openServer("  ", false, reached)).toMatchObject({ ok: false });
  expect(calls).toHaveLength(1);
});

const account = { id: "u1", name: "小王", email: "w@example.com" };

test("before connecting, the window names the account, what is allowed, for how long and where it ends", () => {
  const described = describeConnect({
    prompt: { account, server: "bot.example.com", employeesRunOn: "cloud" },
  });
  expect(described).toMatchObject({
    account: "小王（w@example.com）",
    accountId: "u1",
    server: "bot.example.com",
    ready: true,
  });
  expect(described.scope.join("")).toContain("每个任务都先请你当场允许");
  expect(LASTS).toContain("一直有效");
  expect(LASTS).toContain("「设置 › 电脑与设备」里移除");
  expect(
    describeConnect({
      prompt: { account: { ...account, name: account.email }, server: "x" },
    }).account,
  ).toBe("w@example.com");
  // Signed in with the 熊宝 account alone: the address is one the server made up, nobody has seen it.
  expect(
    describeConnect({
      prompt: {
        account: {
          ...account,
          email: "xb-3f2a9c1e4b7d4a10@account.xiongbao.invalid",
        },
        server: "x",
      },
    }).account,
  ).toBe("小王");
});

test("a server whose coworkers work on this computer says so first, and one that does not say gets the wider answer", () => {
  expect(connectScope("cloud").join("")).not.toContain("运行命令");
  expect(connectScope("device")[0]).toContain("运行命令");
  for (const unknown of [undefined, null, "elsewhere"]) {
    expect(connectScope(unknown).join("")).toContain("运行命令");
  }
});

test("nothing can be connected until the account is known; signing in is offered when that is what is missing", async () => {
  expect(describeConnect({})).toMatchObject({ ready: false, signIn: false });
  const answer = await readPrompt(async () => {
    throw { message: "请先在工作台里登录，再回来连接。", signIn: true };
  });
  expect(describeConnect(answer)).toMatchObject({
    account: "还没有登录",
    ready: false,
    signIn: true,
    error: "请先在工作台里登录，再回来连接。",
  });
  expect(
    describeConnect(
      await readPrompt(async () => {
        throw new Error("boom");
      }),
    ),
  ).toMatchObject({ ready: false, signIn: false, error: "boom" });
});

test("connecting names the account that was on the screen, and keeps a refusal's words", async () => {
  const calls: unknown[] = [];
  expect(
    await connectComputer("u1", async (command, args) => {
      calls.push([command, args]);
    }),
  ).toBeNull();
  expect(calls).toEqual([["connect_computer", { account: "u1" }]]);
  expect(
    await connectComputer("u1", async () => {
      throw { message: "套餐只能连接一台电脑。", signIn: false };
    }),
  ).toEqual({ message: "套餐只能连接一台电脑。", signIn: false });
});

test("the window's own page has every element the script looks up", () => {
  const script = readFileSync(join(import.meta.dir, "../ui/main.js"), "utf8");
  const ids = new Set(
    [...script.matchAll(/\$\("([a-z-]+)"\)/g)].map((match) => match[1]),
  );
  expect(ids.size).toBeGreaterThan(40);
  for (const id of ids) expect(page, id).toContain(`id="${id}"`);
});

test("a host is an address without its scheme or path", () => {
  expect(hostOf("https://bot.example.com/x")).toBe("bot.example.com");
  expect(hostOf("http://10.0.0.5:3000")).toBe("10.0.0.5:3000");
});
