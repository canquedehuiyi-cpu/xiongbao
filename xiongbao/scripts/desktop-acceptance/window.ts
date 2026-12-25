/** The test window (`test-window.cs`): built once into the run's own folder, then asked line by line. */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DesktopPoint } from "../../shared/desktop-control.ts";

export type Rect = { x: number; y: number; width: number; height: number };
/** What the window says about itself, in the screen's own pixels. */
export type WindowState = {
  /** The window as it is seen, which is what its picture shows. */
  frame: Rect;
  inFront: boolean;
  /** The program in front, for whoever reads a failed run. */
  front: string;
  minimized: boolean;
  text: string;
  selected: string;
  /** Where the word asked about stands, in the text box and in the long page. */
  word: Rect | null;
  pageWord: Rect | null;
  page: Rect;
  sheet: Rect;
  red: DesktopPoint;
  blue: DesktopPoint;
  lines: { from: DesktopPoint; to: DesktopPoint }[];
  message: string;
  send: Rect;
  drawnSend: Rect;
  /** Presses of either 「发送」 since the window opened. */
  sent: number;
  saves: number;
  cursor: DesktopPoint;
  /** The words of the device app's banner while it shows. */
  banner: string | null;
};

/**
 * What bears on bringing the test window to the front and on pointing at it. Programs, window classes
 * and places only: it is for sending on, so no title and no picture is ever in it.
 */
export type Around = {
  frame: Rect;
  /** The windows above it that lie over it, top first. */
  over: {
    program: string;
    /** The window's class. */
    kind: string;
    place: Rect;
    traits: string[];
    /** The parts of the test window it lies over. */
    covers: string[];
  }[];
  front: { program: string; kind: string; testWindow: boolean };
  minimized: boolean;
  /** Visible windows on the whole desktop: agent-desktop goes through each of them at every look. */
  windows: number;
  processes: number;
  desktop: Rect;
  screens: number;
  /** In percent. */
  scale: number;
  foregroundLockMs: number;
};

export type TestWindow = {
  state(ask?: { word?: string; pageWord?: string }): Promise<WindowState>;
  around(): Promise<Around>;
  /** Opens so many small windows more, behind every other one. */
  crowd(count: number): Promise<void>;
  scene(scene: { text?: string; page?: string }): Promise<void>;
  minimize(): Promise<void>;
  restore(): Promise<void>;
  /** The colours at these places of a PNG file. */
  pixels(path: string, at: DesktopPoint[]): Promise<number[][]>;
  /** The version of the device app that runs, if one does. */
  deviceVersion(): Promise<string | null>;
  pressStopKey(): Promise<void>;
  /** Moves the mouse back and forth, ten times a second, until `restMouse`; answers at once. */
  moveMouse(times: number): Promise<void>;
  restMouse(): Promise<void>;
  close(): void;
};

function compilerPath(): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  for (const kind of ["Framework64", "Framework"]) {
    const path = join(root, "Microsoft.NET", kind, "v4.0.30319", "csc.exe");
    if (existsSync(path)) return path;
  }
  throw new Error(
    "这台电脑没有 .NET Framework 4 的 csc.exe，编译不了测试窗口。",
  );
}

export async function openTestWindow(
  dir: string,
  savedTo: string,
): Promise<TestWindow> {
  const program = join(dir, "desktop-acceptance-window.exe");
  const built = spawnSync(
    compilerPath(),
    [
      "/nologo",
      "/target:winexe",
      "/codepage:65001",
      `/win32manifest:${join(import.meta.dir, "test-window.manifest")}`,
      "/r:System.Windows.Forms.dll",
      "/r:System.Drawing.dll",
      "/r:System.Web.Extensions.dll",
      `/out:${program}`,
      join(import.meta.dir, "test-window.cs"),
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (built.status !== 0)
    throw new Error(`测试窗口没有编译成功：${built.stdout}${built.stderr}`);

  const child = spawn(program, [savedTo], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let ready: () => void = () => {};
  let failed: (error: Error) => void = () => {};
  const opened = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const gone = (why: string) => {
    const error = new Error(`测试窗口已经关闭：${why}`);
    failed(error);
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  child.on("error", (error) => gone(error.message));
  child.on("exit", (code) => gone(`exit ${code}`));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const said = JSON.parse(line) as {
      ready?: string;
      id?: number;
      value?: unknown;
      error?: string;
    };
    if (said.ready !== undefined) return ready();
    const entry = waiting.get(said.id as number);
    waiting.delete(said.id as number);
    if (said.error !== undefined) entry?.reject(new Error(said.error));
    else entry?.resolve(said.value);
  });
  await opened;

  let last = 0;
  const ask = <T>(verb: string, more: object = {}): Promise<T> =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null)
        return reject(new Error("测试窗口已经关闭。"));
      const id = ++last;
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      child.stdin.write(`${JSON.stringify({ id, do: verb, ...more })}\n`);
    });

  return {
    state: (more) => ask("state", more),
    around: () => ask("around"),
    crowd: async (count) => {
      await ask("crowd", { count });
      // They go to the back as they are drawn, a moment after the answer.
      await Bun.sleep(1_500);
    },
    scene: async ({ text = "", page = "" }) => {
      await ask("scene", { text, page });
    },
    minimize: async () => {
      await ask("minimize");
      await Bun.sleep(800);
    },
    restore: async () => {
      await ask("restore");
      await Bun.sleep(800);
    },
    pixels: (path, at) => ask("pixels", { path, at }),
    deviceVersion: () => ask("device"),
    pressStopKey: async () => {
      await ask("pressStopKey");
    },
    moveMouse: async (times) => {
      await ask("moveMouse", { times });
    },
    restMouse: async () => {
      await ask("restMouse");
    },
    close: () => child.stdin.end(),
  };
}
