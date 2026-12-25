/**
 * The focus check itself, without Windows: the device's real code between a stand-in agent-desktop and a
 * stand-in test window that share one desktop. It must fail whenever the window is not where it is said
 * to be, and what it writes down is for sending on.
 */

import { expect, test } from "bun:test";
import {
  type AgentDesktopCli,
  AgentDesktopError,
} from "../../runner/src/desktop/agent-desktop.ts";
import { checkFocus, FOCUS_FAIL, FOCUS_PASS } from "./focus-check.ts";
import { WINDOW_TITLE } from "./items.ts";
import type { Around, TestWindow, WindowState } from "./window.ts";

const AROUND: Around = {
  frame: { x: 24, y: 121, width: 976, height: 599 },
  over: [],
  front: {
    program: "desktop-acceptance-window",
    kind: "Form",
    testWindow: true,
  },
  minimized: false,
  windows: 3,
  processes: 150,
  desktop: { x: 0, y: 0, width: 1024, height: 720 },
  screens: 1,
  scale: 100,
  foregroundLockMs: 200_000,
};

/** `shortFrom`: with how many windows more agent-desktop runs out of time (0: always). */
function desktop(shortFrom: number, witness: Partial<WindowState> = {}) {
  let front = true;
  let minimized = false;
  let crowd = 0;
  const focuses: number[] = [];
  const entry = (more: object) => ({
    accessible: true,
    app_name: "desktop-acceptance-window.exe",
    bounds: AROUND.frame,
    id: "w-1",
    is_focused: false,
    minimized: false,
    pid: 7,
    process_instance: "windows-proc-v1:1:1",
    title: WINDOW_TITLE,
    visible: true,
    ...more,
  });
  const cli: AgentDesktopCli = {
    ensureReady: async () => {},
    wipeState: async () => {},
    close: async () => {},
    async run(args) {
      if (args[0] === "list-windows")
        return [
          entry({ is_focused: front && !minimized, minimized }),
          entry({ id: "w-2", pid: 8, title: "私人文件 - 记事本" }),
        ];
      if (args[0] === "focus-window") {
        expect(args).toEqual(["focus-window", "--window-id", "w-1"]);
        focuses.push(crowd);
        front = true;
        minimized = false;
        if (crowd >= shortFrom)
          throw new AgentDesktopError(
            {
              code: "ACTION_FAILED",
              message: "Window focus did not settle on the requested window",
              disposition: { delivery: "unknown" },
            },
            1,
          );
        return { focused: entry({ is_focused: true }) };
      }
      return {};
    },
  };
  const window = {
    state: async () => ({ inFront: front, minimized, ...witness }),
    around: async () => AROUND,
    crowd: async (count: number) => {
      crowd += count;
    },
    minimize: async () => {
      minimized = true;
    },
    restore: async () => {
      minimized = false;
    },
  } as unknown as TestWindow;
  return { cli, window, crowd: () => crowd };
}

const last = (text: string) => text.trimEnd().split("\n").at(-1);

test("a slow computer: the device sees for itself, and is not fooled twice over", async () => {
  const { cli, window, crowd } = desktop(0);
  const { text, passed } = await checkFocus({ cli, window, reproduce: false });
  expect(passed).toBe(true);
  expect(last(text)).toBe(FOCUS_PASS);
  expect(crowd()).toBe(0);
  expect(text).toContain(
    "ACTION_FAILED / unknown / Window focus did not settle",
  );
  expect(text.match(/设备端自己复核 2 次/g)).toHaveLength(4);
  expect(text.match(/✓ .*照旧说「不确定」/g)).toHaveLength(2);
  // For sending on: nothing of what else is open.
  expect(text).not.toContain("私人文件");
});

test("a fast computer passes, and says what it did not get to see", async () => {
  const { cli, window } = desktop(Number.POSITIVE_INFINITY);
  const { text, passed } = await checkFocus({ cli, window, reproduce: false });
  expect(passed).toBe(true);
  expect(text).toContain("没有用到复核");
  expect(text.match(/没有测到/g)).toHaveLength(2);
});

test("--reproduce opens windows until agent-desktop runs out of time, or fails", async () => {
  const busy = desktop(160);
  const done = await checkFocus({ ...busy, reproduce: true });
  expect(done.passed).toBe(true);
  expect(busy.crowd()).toBe(160);
  expect(done.text).toContain("✓ 桌面助手来不及确认的情况重现了");

  const never = desktop(Number.POSITIVE_INFINITY);
  const failed = await checkFocus({ ...never, reproduce: true });
  expect(failed.passed).toBe(false);
  expect(last(failed.text)).toBe(FOCUS_FAIL);
  expect(never.crowd()).toBe(800);
});

test("the window's own word counts, not the device's", async () => {
  for (const witness of [{ inFront: false }, { minimized: true }]) {
    const { cli, window } = desktop(0, witness);
    const { text, passed } = await checkFocus({
      cli,
      window,
      reproduce: false,
    });
    expect(passed).toBe(false);
    expect(last(text)).toBe(FOCUS_FAIL);
  }
});
