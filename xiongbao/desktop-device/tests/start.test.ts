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
  describeStanding,
  describeWhose,
  hostOf,
  LASTS,
  lasts,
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
  expect(LASTS).toContain("退出以后重新打开会自动连上");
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

const prompt = { account, server: "bot.example.com", employeesRunOn: "cloud" };
const says = (standing?: string) => {
  const step = describeConnect({ prompt: { ...prompt, standing } });
  return { ...step, words: `${step.title}${step.lead}${step.warning}` };
};
const MOVES = "会改成连接到上面这个账号";

test("already connected as this account: it says so, and there is nothing left to confirm", () => {
  const step = says("connected");
  expect(step.connected).toBe(true);
  expect(step.title).toBe("这台电脑已经连接");
  expect(step.warning).toBe("");
  expect(step.account).toBe("小王（w@example.com）");
  for (const other of ["new", "away", "removed", "other", "unsure"])
    expect(says(other).connected, other).toBe(false);
});

test("connecting that moves this computer to another account says so, also when that is only possible", () => {
  expect(says("other").warning).toContain("另一个账号");
  expect(says("other").warning).toContain(MOVES);
  // Nobody knows, an answer this window has no words for, and none at all: all keep the warning.
  for (const unsure of ["unsure", "something-new", undefined]) {
    expect(says(unsure).warning, unsure).toContain("不能确定");
    expect(says(unsure).warning, unsure).toContain(MOVES);
  }
  // What another account added on this computer is not that account's, and nothing is deleted.
  for (const moves of ["other", "unsure", undefined]) {
    expect(says(moves).warning, moves).toContain(
      "别的账号在这里添加过的文件夹和本机应用不会给这个账号用，要用请重新添加",
    );
    expect(says(moves).warning, moves).toContain("文件不会删除");
  }
  // The same account, or nobody's yet: nothing moves, so nothing says it does.
  for (const same of ["new", "connected", "away", "removed"]) {
    expect(says(same).words, same).not.toContain("改成");
    expect(says(same).words, same).not.toContain("重新添加");
  }
  expect(says("other").scope.join("")).toContain(
    "只有在这台电脑上给这个账号添加过的才能用",
  );
  expect(says("away").warning).toContain("还是连到这个账号");
});

test("moving to another account says what comes back with the one before, where the shell knows that it does", () => {
  const warning = (standing: string, comesBack?: boolean) =>
    describeConnect({ prompt: { ...prompt, standing } }, "online", {
      comesBack,
    }).warning;
  for (const moves of ["other", "unsure"]) {
    expect(warning(moves, true), moves).toContain(
      "以后在同一个服务器地址连回原来的账号，它的文件夹、本机应用、工作文件和浏览器登录都会恢复，不用重新添加。",
    );
    // A server that does not name accounts starts every connection empty.
    expect(warning(moves, false), moves).not.toContain("都会恢复");
    expect(warning(moves), moves).not.toContain("都会恢复");
  }
  for (const same of ["new", "connected", "away", "removed"])
    expect(warning(same, true), same).not.toContain("都会恢复");
});

test("the page with the folders says whose this computer is, and warns where that is not who is signed in", () => {
  const whose = (standing: string) =>
    describeWhose({ prompt: { ...prompt, standing } });
  for (const same of ["connected", "away", "removed"])
    expect(whose(same), same).toEqual({
      account: "小王（w@example.com）",
      warning: "",
    });
  for (const not of ["other", "unsure", "something-new"]) {
    expect(whose(not).account, not).toContain("小王（w@example.com）");
    expect(whose(not).account, not).not.toBe("小王（w@example.com）");
    // Before anything is added there: whose coworkers get it.
    expect(whose(not).warning, not).toContain(
      "在这里添加的文件夹和本机应用，会给",
    );
  }
  expect(whose("other").warning).toContain("另一个账号");
  expect(whose("unsure").warning).toContain("不能确定");
  // Nobody to compare it with: nothing is made up.
  expect(describeWhose({})).toEqual({ account: "正在查看…", warning: "" });
  expect(describeWhose({ refusal: { signIn: true } })).toEqual({
    account: "工作台还没有登录，登录后才能看到",
    warning: "",
  });
  expect(describeWhose({ refusal: { signIn: false } }).account).toBe(
    "暂时查不到",
  );
});

test("after a try that did not work the button says that it is another try", () => {
  const again = { again: true };
  for (const standing of ["new", "away", "removed", "other", "unsure"])
    expect(
      describeConnect({ prompt: { ...prompt, standing } }, "failed", again)
        .action,
      standing,
    ).toBe("再连接一次");
  expect(describeConnect({}, "failed", again).action).toBe("再连接一次");
  expect(says("new").action).toBe("连接这台电脑");
});

test("an answer that can change by itself is asked for again, a settled one is not", () => {
  for (const changing of ["away", "unsure", undefined])
    expect(says(changing).changing, changing).toBe(true);
  for (const settled of ["new", "connected", "removed", "other"])
    expect(says(settled).changing, settled).toBe(false);
  // The server did not answer: nobody is told they are signed out, and it is tried again.
  const silent = { refusal: { message: "连不上服务器。", signIn: false } };
  expect(describeConnect(silent)).toMatchObject({
    account: "暂时读不到",
    changing: true,
  });
  const nobody = { refusal: { message: "请先登录。", signIn: true } };
  expect(describeConnect(nobody).changing).toBe(false);
});

test("a service that was given up on does not come back by itself, and nobody is told to wait for it", () => {
  for (const state of ["failed", "stopped"]) {
    const step = describeConnect(
      { prompt: { ...prompt, standing: "away" } },
      state,
    );
    expect(step.warning, state).toContain("不会自己连上");
    expect(step.warning, state).toContain("还是连到这个账号");
    expect(step.changing, state).toBe(false);
  }
  const waiting = { prompt: { ...prompt, standing: "away" } };
  expect(describeConnect(waiting, "offline").warning).toContain("自动连上");
});

test("a computer that does not start this app by itself is not said to connect at start", () => {
  expect(lasts(false, false)).toContain("开机后自动连接");
  expect(lasts(true, true)).toContain("开机后自动连接");
  expect(lasts(true, false)).not.toContain("开机后自动连接");
  for (const text of [lasts(false, false), lasts(true, false)]) {
    expect(text).toContain("重新打开会自动连上");
    expect(text).toContain("移除这台电脑");
  }
});

test("while the account is being read, or nobody is signed in, nothing is said about whose computer it is", () => {
  for (const answer of [{}, { refusal: { message: "x", signIn: true } }])
    expect(describeConnect(answer)).toMatchObject({
      connected: false,
      warning: "",
    });
});

test("every way the shell answers has words here", () => {
  const shell = readFileSync(
    join(import.meta.dir, "../src-tauri/src/connect.rs"),
    "utf8",
  );
  const list = shell.match(/pub enum Standing \{([\s\S]*?)\n\}/)?.[1] ?? "";
  const names = [...list.matchAll(/^ {4}([A-Z][a-z]+),$/gm)].map((name) =>
    (name[1] ?? "").toLowerCase(),
  );
  expect(names.sort()).toEqual(
    ["new", "connected", "away", "removed", "other", "unsure"].sort(),
  );
  const unknown = describeStanding("something-new");
  for (const name of names)
    if (name !== "unsure")
      expect(describeStanding(name), name).not.toEqual(unknown);
});

test("the warning, what went wrong and both buttons are in the part that stays in the window", () => {
  const decide = page.slice(
    page.indexOf('<div id="connect-decide">'),
    page.indexOf('<details id="by-code"'),
  );
  for (const id of [
    "connect-again",
    "connect-error",
    "connect-yes",
    "connect-back",
    "connect-later",
  ])
    expect(decide, id).toContain(`id="${id}"`);
  expect(page).toMatch(
    /#connect-decide \{[^}]*position: sticky;[^}]*bottom: 0;/,
  );
});

test("the settings say what quitting does not end, and where it ends for good", () => {
  const status = page.slice(
    page.indexOf('<section id="status"'),
    page.indexOf('<section id="folders"'),
  );
  expect(status).toContain("重新打开会自动连上");
  expect(status).toContain("「设置 › 电脑与设备」里移除它");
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
