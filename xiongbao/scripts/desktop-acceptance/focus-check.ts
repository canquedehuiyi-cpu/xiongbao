/**
 * Bringing a window to the front, checked on its own with the device's code as it is in this checkout.
 * No pairing, no server and no installed device app is touched: this process drives `agent-desktop.exe`
 * (the installed app's, unless told otherwise) on the acceptance's own test window.
 *
 *   bun scripts/desktop-acceptance/focus-check.ts [--engine agent-desktop.exe] [--out DIR] [--reproduce]
 *
 * agent-desktop 1.2.0 gives itself 0.75 s to see the window in front twice, going through every window
 * each time. Where that is too short it reports a failure although the window is in front, and the device
 * then looks for itself (`runner/src/desktop/ad-write.ts`). `--reproduce` opens windows until that
 * happens on a fast computer too, and fails when it cannot be made to.
 *
 * `DESKTOP_FOCUS_PASS` is the last line only when every check passed.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createAgentDesktopReader } from "../../runner/src/desktop/ad-read.ts";
import { createAgentDesktopWriter } from "../../runner/src/desktop/ad-write.ts";
import {
  type AgentDesktopCli,
  AgentDesktopError,
  createAgentDesktopCli,
} from "../../runner/src/desktop/agent-desktop.ts";
import type { ControlChannel } from "../../runner/src/desktop/control.ts";
import { createDesktopSessions } from "../../runner/src/desktop/session.ts";
import { desktopMessage } from "../../shared/desktop-control.ts";
import { aroundLines } from "./around.ts";
import { ACTOR, BOT, WINDOW_TITLE } from "./items.ts";
import { openTestWindow, type TestWindow } from "./window.ts";

export const FOCUS_PASS = "DESKTOP_FOCUS_PASS";
export const FOCUS_FAIL = "DESKTOP_FOCUS_FAIL";
const NOT_SETTLED = "Window focus did not settle on the requested window";
/** Windows opened at a time, and in all, to make agent-desktop run out of time. */
const CROWD_STEP = 80;
const CROWD_MAX = 800;
/** How often a check that needs agent-desktop to run out of time is tried again when it did not. */
const TRIES = 6;

type Run = { command: string; ms: number; said: string };

/** The device's own code over `cli`, with a session, and what it ran. */
async function device(cli: AgentDesktopCli) {
  const runs: Run[] = [];
  /** Runs once, between agent-desktop's answer to a focus and whatever the device does next. */
  let afterFocus: (() => Promise<void>) | undefined;
  const watched: AgentDesktopCli = {
    ...cli,
    async run(args, opts) {
      const command = args[0] ?? "";
      const started = Date.now();
      let said = "成功";
      try {
        return await cli.run(args, opts);
      } catch (error) {
        said =
          error instanceof AgentDesktopError
            ? `${error.code}：${error.message}`
            : error instanceof Error
              ? error.name
              : "失败";
        throw error;
      } finally {
        runs.push({ command, ms: Date.now() - started, said });
        if (command === "focus-window") {
          const then = afterFocus;
          afterFocus = undefined;
          await then?.();
        }
      }
    },
  };
  let stop: (reason: string) => void = () => {};
  // Nobody is at the mouse and nothing here needs a real pointer.
  const control: ControlChannel = {
    available: true,
    emit: () => {},
    onStop: (listener) => {
      stop = listener;
    },
    waitReady: async () => "ready",
    headed: (run) => run(),
  };
  const sessions = createDesktopSessions({ control });
  const reader = createAgentDesktopReader({
    cli: watched,
    platform: "windows",
  });
  const write = createAgentDesktopWriter({
    cli: watched,
    reader,
    sessions,
    control,
    platform: "windows",
  });
  const listed = await reader.windows();
  const windowId = listed.windows.find(
    ({ title }) => title === WINDOW_TITLE,
  )?.windowId;
  if (!windowId) throw new Error("桌面助手没有列出测试窗口。");

  let token = "";
  return {
    stop: () => stop("hotkey"),
    end: () => sessions.end(token),
    /** `desktop.focus` as the server sends it, in a session of its own. */
    async focus(then?: () => Promise<void>) {
      token = randomBytes(32).toString("hex");
      await sessions.start({ token, botId: BOT.botId, actorId: ACTOR });
      runs.length = 0;
      afterFocus = then;
      const started = Date.now();
      const outcome = await write(
        "desktop.focus",
        { session: token, actorId: ACTOR, approved: false, windowId },
        undefined,
        { botId: BOT.botId },
      );
      afterFocus = undefined;
      const at = runs.findIndex(({ command }) => command === "focus-window");
      return {
        outcome,
        ms: Date.now() - started,
        focuses: runs.filter(({ command }) => command === "focus-window"),
        looks: at < 0 ? [] : runs.slice(at + 1),
      };
    },
  };
}

export async function checkFocus(opts: {
  cli: AgentDesktopCli;
  window: TestWindow;
  reproduce: boolean;
}): Promise<{ text: string; passed: boolean }> {
  const { cli, window, reproduce } = opts;
  const lines: string[] = [];
  let passed = true;
  const check = (label: string, ok: boolean, ...more: string[]) => {
    passed &&= ok;
    lines.push(
      `${ok ? "✓" : "✗"} ${label}`,
      ...more.map((one) => `    ${one}`),
    );
  };

  /** agent-desktop alone, as device app 0.2.28 took its word; true when it ran out of time. */
  const alone = async (label: string): Promise<boolean> => {
    const windows = (await cli.run(["list-windows"])) as {
      id: string;
      title: string | null;
    }[];
    const id = windows.find(({ title }) => title === WINDOW_TITLE)?.id;
    if (!id) throw new Error("桌面助手没有列出测试窗口。");
    const started = Date.now();
    let said = "成功";
    let short = false;
    try {
      await cli.run(["focus-window", "--window-id", id]);
    } catch (error) {
      if (!(error instanceof AgentDesktopError)) throw error;
      said = `${error.code} / ${error.delivery ?? "没说"} / ${error.message}`;
      short = error.message === NOT_SETTLED;
    }
    const ms = Date.now() - started;
    const { inFront, minimized } = await window.state();
    lines.push(
      `· 桌面助手单独切换，${label}：${ms} 毫秒，${said}；测试窗口自己说${inFront && !minimized ? "在前台" : "不在前台"}`,
    );
    return short;
  };

  const listing: number[] = [];
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    await cli.run(["list-windows"]);
    listing.push(Date.now() - started);
  }
  lines.push(
    `· 桌面助手列一遍窗口：${listing.join("、")} 毫秒（切换后它要在 750 毫秒内列完两遍）`,
  );

  let short = await alone("已在前台");
  await window.minimize();
  short = (await alone("最小化时")) || short;
  let crowd = 0;
  if (reproduce) {
    // Twice in a row, so that the checks below meet it too.
    for (let row = 0; row < 2 && crowd <= CROWD_MAX; ) {
      if (await alone(`多开 ${crowd} 个窗口`)) {
        row += 1;
        continue;
      }
      row = 0;
      if (crowd === CROWD_MAX) break;
      await window.crowd(CROWD_STEP);
      crowd += CROWD_STEP;
    }
    short = await alone(`多开 ${crowd} 个窗口`);
  }

  const it = await device(cli);
  try {
    let looked = false;
    for (const minimized of [false, true, false, true]) {
      if (minimized) await window.minimize();
      const { outcome, ms, focuses, looks } = await it.focus();
      const state = await window.state();
      looked ||= looks.length > 0;
      check(
        `这份代码切换，${minimized ? "最小化时" : "已在前台"}：成功，窗口真的在前台，只切换了一次`,
        outcome.ok && state.inFront && !state.minimized && focuses.length === 1,
        `${ms} 毫秒；桌面助手：${focuses.map(({ said, ms: took }) => `${said}（${took} 毫秒）`).join("；")}`,
        looks.length > 0
          ? `设备端自己复核 ${looks.length} 次：${looks.map(({ ms: took }) => `${took} 毫秒`).join("、")}`
          : "桌面助手自己确认到了，没有用到复核",
        ...(outcome.ok ? [] : [outcome.error]),
      );
    }
    if (reproduce)
      check("桌面助手来不及确认的情况重现了，复核真的用到了", looked);

    for (const [label, then] of [
      ["切换后窗口又被最小化", () => window.minimize()],
      ["切换后按了停止键", async () => it.stop()],
    ] as const) {
      let tried: Awaited<ReturnType<typeof it.focus>> | undefined;
      // Only when agent-desktop ran out of time is there anything for the device to judge.
      for (let i = 0; i < (reproduce || looked ? TRIES : 1); i++) {
        const one = await it.focus(then);
        await window.restore();
        if (one.focuses[0]?.said.endsWith(NOT_SETTLED)) {
          tried = one;
          break;
        }
      }
      if (!tried) {
        if (reproduce) check(`${label}：没有重现`, false);
        else lines.push(`· ${label}：桌面助手这次自己确认到了，没有测到`);
        continue;
      }
      const { outcome, focuses } = tried;
      check(
        `${label}：不算成功，照旧说「不确定」，也不重试`,
        !outcome.ok &&
          outcome.error === desktopMessage("outcome_unknown") &&
          focuses.length === 1,
        outcome.ok ? "设备端说成功了" : outcome.error,
      );
    }
  } finally {
    it.end();
  }

  const around = aroundLines(await window.around());
  return {
    passed,
    text: `${[
      "桌面操作「切到前台」单独检查",
      ...lines,
      "",
      ...around,
      "",
      passed ? FOCUS_PASS : FOCUS_FAIL,
    ].join("\n")}\n`,
  };
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.log("这个检查只能在 Windows 上跑。");
    return 2;
  }
  const { values } = parseArgs({
    options: {
      engine: { type: "string" },
      out: { type: "string" },
      reproduce: { type: "boolean", default: false },
    },
  });
  const engine = resolve(
    values.engine ??
      join(
        process.env.LOCALAPPDATA ?? "",
        "熊宝数字员工 设备端",
        "agent-desktop.exe",
      ),
  );
  if (!existsSync(engine)) {
    console.log(
      `没有找到桌面助手：${engine}\n请用 --engine 写明 agent-desktop.exe 在哪里。`,
    );
    return 2;
  }
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const out = resolve(values.out ?? join(tmpdir(), `xiongbao-focus-${stamp}`));
  mkdirSync(out, { recursive: true });
  const window = await openTestWindow(out, join(out, "保存的文字.txt"));
  const cli = createAgentDesktopCli({
    binary: engine,
    stateDir: join(out, "state"),
  });
  try {
    console.log("正在检查，大约一分钟，请先不要碰鼠标和键盘。");
    const { text, passed } = await checkFocus({
      cli,
      window,
      reproduce: values.reproduce,
    });
    writeFileSync(join(out, "focus-report.txt"), text);
    console.log(
      `\n结果在 ${join(out, "focus-report.txt")}\n\n${text.trimEnd()}`,
    );
    return passed ? 0 : 1;
  } finally {
    window.close();
    await cli.close();
  }
}

if (import.meta.main) process.exit(await main());
