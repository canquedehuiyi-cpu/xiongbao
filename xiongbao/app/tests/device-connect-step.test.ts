/**
 * The device app's window (`desktop-device/ui`), the real page over a stand-in for its shell: what
 * somebody sees when connecting this computer did not work. The rules and words alone are tested next to
 * them (`desktop-device/tests/pairing.test.ts`), where nothing is installed and so no page can be drawn.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const ui = join(import.meta.dir, "../../desktop-device/ui");

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

type State = {
  state: string;
  message?: string;
  before?: string;
};

/** The page's own clock, turned by the test: nothing here waits, and nothing goes on after the test. */
const ticks = new Map<number, () => unknown>();
let intervals = 0;
const { setInterval: runtimeInterval, clearInterval: runtimeClear } =
  globalThis;
afterEach(() => {
  ticks.clear();
  globalThis.setInterval = runtimeInterval;
  globalThis.clearInterval = runtimeClear;
  document.body.innerHTML = "";
});

let opened = 0;
async function openWindow(from: { paired: boolean; standing: string }) {
  const html = readFileSync(join(ui, "index.html"), "utf8");
  document.body.innerHTML = (
    html.match(/<body[^>]*>([\s\S]*)<\/body>/)?.[1] ?? ""
  ).replace(/<script[\s\S]*?<\/script>/g, "");
  Element.prototype.scrollIntoView = () => {};
  const shell = {
    view: {
      state: { state: from.paired ? "online" : "unpaired" } as State,
      label: "",
      paired: from.paired,
      comesBack: from.paired,
      server: "https://a.example.com",
      defaultServer: null,
      name: null,
      browserMissing: false,
      autostart: true,
      log: "",
      version: "1",
      update: { status: "idle" },
    },
    standing: from.standing,
    folders: [] as { ref: string; name: string; path: string }[],
    calls: [] as string[],
    /** What a command does; one that is not here does nothing. */
    does: {} as Record<string, () => unknown>,
  };
  let held: { command: string; until: Promise<void> } | undefined;
  const invoke = async (command: string) => {
    if (command === "status") {
      const view = structuredClone(shell.view);
      if (held?.command === command) {
        const { until } = held;
        held = undefined;
        await until;
      }
      return view;
    }
    shell.calls.push(command);
    if (shell.does[command]) return shell.does[command]();
    if (command === "connect_prompt")
      return {
        account: { id: "u2", name: "乙", email: "b@example.com" },
        standing: shell.standing,
        server: "a.example.com",
        employeesRunOn: "device",
      };
    if (command === "list_roots") return { roots: shell.folders };
    if (command === "list_apps") return { apps: [] };
    return null;
  };
  Object.assign(window, { __TAURI__: { core: { invoke } } });
  // For as long as the test runs: a card of the page starts its own clock only once it is shown.
  globalThis.setInterval = ((run: () => unknown) => {
    ticks.set(++intervals, run);
    return intervals;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => {
    ticks.delete(id);
  }) as unknown as typeof clearInterval;
  opened++;
  await import(`${ui}/main.js?window=${opened}`);
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    await Bun.sleep(0);
  };
  /** A second goes by. */
  const tick = async () => {
    for (const run of [...ticks.values()]) await run();
    await settle();
  };
  const at = (id: string) => {
    const found = document.getElementById(id);
    if (!found) throw new Error(`no #${id}`);
    return found;
  };
  const visible = (id: string) => {
    for (let on: HTMLElement | null = at(id); on; on = on.parentElement)
      if (on.hidden) return false;
    return true;
  };
  await settle();
  return {
    shell,
    tick,
    visible,
    /** What can be read there; empty when it is not on the screen. */
    read: (id: string) =>
      visible(id) ? (at(id).textContent ?? "").trim() : "",
    screen: () =>
      ["start", "connect", "waiting", "status"].filter((id) => visible(id)),
    press: async (id: string) => {
      if (!visible(id)) throw new Error(`#${id} is not on the screen`);
      at(id).click();
      await settle();
    },
    /** The workspace page's 「连接这台电脑」. */
    asked: async () => {
      await (
        window as unknown as { showConnect(): Promise<void> }
      ).showConnect();
      await settle();
    },
    typeCode: async () => {
      for (const [id, value] of [
        ["server-input", "a.example.com"],
        ["code-input", "AB12CD34"],
      ] as const)
        (at(id) as HTMLInputElement).value = value;
      at("form").dispatchEvent(
        new Event("submit", { cancelable: true, bubbles: true }),
      );
      await settle();
    },
    /** The next answer to this command is on its way until `arrives` is called. */
    delayed: (command: string) => {
      let arrives = () => {};
      held = { command, until: new Promise((done) => (arrives = done)) };
      return { arrives: () => arrives() };
    },
    /** The shell's side of a try: under way, then what came of it. */
    trying: (command: "connect_computer" | "pair") => {
      shell.does[command] = () => {
        shell.view.state = { state: "pairing" };
        shell.standing = "unsure";
        return null;
      };
    },
    came: async (state: State) => {
      shell.view.state = state;
      await tick();
    },
  };
}

const REASON = "没有连上：服务器没有同意连接（HTTP 503）。请稍后再试一次。";
const failed = (before: string): State => ({
  state: "failed",
  message: REASON,
  before,
});

/** Somebody else has this computer, the workspace is signed in as 乙, and connecting it does not work. */
async function triedInVain(before: string, by: "button" | "code" = "button") {
  const page = await openWindow({ paired: true, standing: "other" });
  await page.asked();
  const command = by === "button" ? "connect_computer" : "pair";
  page.trying(command);
  if (by === "button") await page.press("connect-yes");
  else await page.typeCode();
  expect(page.screen()).toEqual(["waiting"]);
  await page.came(failed(before));
  return page;
}

test("a try that did not work stays at the step, with the reason, the next try and the way back", async () => {
  const page = await triedInVain("kept");
  // It stays, however often the window looks.
  for (let look = 0; look < 3; look++) {
    expect(page.screen()).toEqual(["connect"]);
    expect(page.read("connect-account")).toBe("乙（b@example.com）");
    expect(page.read("connect-error")).toBe(REASON);
    expect(page.read("connect-stopped")).toContain("原来的连接先停了");
    expect(page.read("connect-yes")).toBe("再连接一次");
    expect(page.read("connect-restore")).toBe("恢复原来的连接");
    // Nobody who pressed the button ever saw a code.
    expect(page.read("connect")).not.toContain("配对码");
    expect(page.read("form-error")).toBe("");
    expect(page.visible("form-restart")).toBe(false);
    await page.tick();
  }
  page.shell.calls.length = 0;
  await page.press("connect-yes");
  expect(page.shell.calls).toContain("connect_computer");
  expect(page.screen()).toEqual(["waiting"]);
  await page.came({ state: "starting" });
  expect(page.screen()).toEqual(["status"]);
});

test("the connection from before comes back when it is asked for, and the page then says whose it is", async () => {
  const page = await triedInVain("untouched");
  page.shell.does.restart = () => {
    page.shell.view.state = { state: "starting" };
    return null;
  };
  await page.press("connect-restore");
  expect(page.shell.calls).toContain("restart");
  expect(page.screen()).toEqual(["status"]);
  await page.came({ state: "online" });
  // 乙 is about to add a folder: it would be for the coworkers of the account from before.
  expect(page.read("whose")).toContain("不能确定是不是");
  expect(page.read("folder-whose")).toContain("乙（b@example.com）");
  expect(page.read("app-whose")).toContain("会给它连接的那个账号的员工用");
  expect(page.visible("status-again")).toBe(false);
  page.shell.standing = "connected";
  await page.tick();
  expect(page.read("whose")).toBe("乙（b@example.com）");
  expect(page.visible("folder-whose")).toBe(false);
});

test("a connection that cannot be brought back is not offered, neither at the step nor on the status page", async () => {
  const page = await triedInVain("ended");
  expect(page.read("connect-stopped")).toContain("恢复不了");
  expect(page.visible("connect-restore")).toBe(false);
  expect(page.read("connect-yes")).toBe("再连接一次");
  await page.press("connect-later");
  expect(page.screen()).toEqual(["status"]);
  expect(page.read("state")).toBe(REASON);
  expect(page.read("status-stopped")).toContain("恢复不了");
  expect(page.visible("restart")).toBe(false);
  // The way on is still there for whoever left the step.
  await page.press("status-again");
  expect(page.screen()).toEqual(["connect"]);
  expect(page.read("connect-error")).toBe(REASON);
});

test("a way back that does not work says why where it was pressed, and nothing is forgotten", async () => {
  const page = await triedInVain("unsure");
  page.shell.does.restart = () => {
    throw "无法启动设备端服务：拒绝访问";
  };
  await page.press("connect-restore");
  expect(page.screen()).toEqual(["connect"]);
  expect(page.read("connect-error")).toBe("无法启动设备端服务：拒绝访问");
  expect(page.read("connect-restore")).toBe("恢复原来的连接");
  await page.press("connect-later");
  await page.press("restart");
  expect(page.read("status-error")).toBe("无法启动设备端服务：拒绝访问");
});

test("a typed code that did not work says so at the form, and that it is used up", async () => {
  const page = await triedInVain("kept", "code");
  expect(page.screen()).toEqual(["connect"]);
  expect(page.read("form-error")).toBe(REASON);
  expect(page.read("form-stopped-text")).toContain("配对码已经用掉了");
  expect(page.read("form-restart")).toBe("恢复原来的连接");
  expect(page.read("connect-error")).toBe("");
  expect(page.visible("connect-restore")).toBe(false);
  // Sent again with nothing filled in: that is what is said, and it stays.
  (document.getElementById("code-input") as HTMLInputElement).value = "";
  document
    .getElementById("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  await page.tick();
  await page.tick();
  expect(page.read("form-error")).toContain("配对码");
  expect(page.read("form-error")).not.toBe(REASON);
  expect(page.read("form-restart")).toBe("恢复原来的连接");
});

test("a try that was refused after the runner was stopped keeps the way back", async () => {
  for (const by of ["button", "code"] as const) {
    const page = await openWindow({ paired: true, standing: "other" });
    await page.asked();
    const why = "无法启动设备端服务：找不到文件";
    page.shell.does[by === "button" ? "connect_computer" : "pair"] = () => {
      page.shell.view.state = {
        state: "failed",
        message: why,
        before: "untouched",
      };
      throw by === "button" ? { message: why, signIn: false } : why;
    };
    if (by === "button") await page.press("connect-yes");
    else await page.typeCode();
    await page.tick();
    expect(page.screen(), by).toEqual(["connect"]);
    const [error, restore] =
      by === "button"
        ? ["connect-error", "connect-restore"]
        : ["form-error", "form-restart"];
    expect(page.read(error), by).toBe(why);
    expect(page.read(restore), by).toBe("恢复原来的连接");
  }
});

test("a state read before the press does not count as the answer to it", async () => {
  const page = await openWindow({ paired: true, standing: "other" });
  await page.asked();
  // The window asks for the state each second; one such answer is on its way while the button is pressed.
  const earlier = page.delayed("status");
  const looking = page.tick();
  await Bun.sleep(0);
  page.trying("connect_computer");
  await page.press("connect-yes");
  earlier.arrives();
  await looking;
  expect(page.screen()).toEqual(["waiting"]);
  await page.came(failed("kept"));
  expect(page.screen()).toEqual(["connect"]);
});

test("a computer that never had a connection is told of none", async () => {
  const page = await openWindow({ paired: false, standing: "new" });
  await page.asked();
  page.trying("connect_computer");
  await page.press("connect-yes");
  await page.came(failed("untouched"));
  expect(page.screen()).toEqual(["connect"]);
  expect(page.read("connect-error")).toBe(REASON);
  expect(page.read("connect-stopped")).toBe("");
  expect(page.visible("connect-restore")).toBe(false);
  expect(page.read("connect-yes")).toBe("再连接一次");
});

test("a runner that comes back under the page has its lists read again, and what was typed stays", async () => {
  const page = await openWindow({ paired: true, standing: "connected" });
  page.shell.folders = [{ ref: "fld_a", name: "甲的合同", path: "/a" }];
  await page.press("discover-refresh");
  expect(page.read("folder-list")).toContain("甲的合同");
  const name = document.getElementById("folder-name") as HTMLInputElement;
  name.value = "正在填写";
  // Taken over from outside this window, and started again from it.
  page.shell.folders = [];
  await page.came({ state: "failed", message: "已停止" });
  await page.came({ state: "starting" });
  await page.came({ state: "online" });
  expect(page.read("folder-list")).toBe("");
  expect(name.value).toBe("正在填写");
  // Only the network was away: nothing is read again.
  page.shell.calls.length = 0;
  await page.came({ state: "offline" });
  await page.came({ state: "online" });
  expect(page.shell.calls).not.toContain("list_roots");
});

test("opened again: until the runner has answered nothing is said about folders, then they are there", async () => {
  const page = await openWindow({ paired: true, standing: "connected" });
  const none = page.read("folder-empty");
  expect(none).not.toBe("");
  const roots = [{ ref: "fld_a", name: "甲的合同", path: "/a" }];
  let answers = () => {};
  page.shell.does.list_roots = () =>
    new Promise((done) => (answers = () => done({ roots })));
  await page.came({ state: "starting" });
  await page.came({ state: "online" });
  expect(page.read("folder-list")).toBe("");
  expect(page.read("folder-empty")).toBe("");
  answers();
  await page.came({ state: "online" });
  expect(page.read("folder-list")).toContain("甲的合同");
  expect(page.read("folder-empty")).toBe("");
});
