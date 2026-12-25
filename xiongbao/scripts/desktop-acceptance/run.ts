/**
 * The device's side of the eight desktop acceptance items, on one Windows machine: the installed device
 * app, a stand-in server on 127.0.0.1 and a test window. No model, no real server, and no picture leaves
 * the machine. How to use it, and what it leaves out: README.md in this directory.
 *
 *   bun scripts/desktop-acceptance/run.ts [--port 4780] [--out DIR] [--items 1,2,6] [--auto] [--crowd 200]
 *
 * `--auto`: the script presses the stop key and moves the mouse itself (CI, or nobody at the machine).
 * `--crowd`: with so many more windows open, as on a slow computer (see focus-check.ts).
 *
 * `DESKTOP_ACCEPTANCE_PASS` is the last line only when every item asked for passed.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { aroundLines, overLines } from "./around.ts";
import {
  ACTOR,
  BOT,
  type Check,
  createHands,
  ITEMS,
  type Item,
  type Person,
  runItem,
  WINDOW_TITLE,
  waitFor,
} from "./items.ts";
import { type DeviceResult, startStandIn } from "./stand-in.ts";
import { type Around, openTestWindow, type TestWindow } from "./window.ts";

export const PASS = "DESKTOP_ACCEPTANCE_PASS";
export const FAIL = "DESKTOP_ACCEPTANCE_FAIL";

/** A step the device did not do, and what was around the test window right after. */
export type Trouble = {
  action: string;
  error: string;
  ms: number;
  around: Around;
};

/** The report's text: every item, every check, and what a run on one machine did not show. */
export function report(
  version: string | null,
  results: readonly {
    item: Item;
    checks: readonly Check[];
    troubles?: readonly Trouble[];
  }[],
): { text: string; passed: boolean } {
  const good = (checks: readonly Check[]) =>
    checks.length > 0 && checks.every((check) => check.ok);
  const passed =
    results.length > 0 && results.every(({ checks }) => good(checks));
  const lines = [
    `熊宝设备端本机验收，设备端版本 ${version ?? "没有读到"}`,
    ...results.flatMap(({ item, checks, troubles = [] }) => [
      "",
      `第 ${item.number} 项 ${item.title}：${good(checks) ? "通过" : "没通过"}`,
      ...checks.flatMap((check) => [
        `  ${check.ok ? "✓" : "✗"} ${check.label}`,
        ...(check.ok || check.seen === undefined
          ? []
          : [`      实际看到：${JSON.stringify(check.seen)}`]),
      ]),
      // Steps are refused on purpose too: worth reading only in an item that did not pass.
      ...(good(checks)
        ? []
        : troubles.flatMap(({ action, error, ms, around }) => [
            `  没做成的一步：${action}，${ms} 毫秒，${error}`,
            ...aroundLines(around).map((line) => `      ${line}`),
          ])),
      `  本机测不到：${item.leftOut}`,
    ]),
    "",
    passed ? PASS : FAIL,
  ];
  return { text: `${lines.join("\n")}\n`, passed };
}

/** An answer as the log keeps it, which is for sending on: no picture, and no other window's title. */
export function forLog(result: DeviceResult): DeviceResult {
  const output = result.output as
    | {
        image?: { base64: string; width: number; height: number };
        windows?: { title: string }[];
      }
    | undefined;
  if (output?.windows)
    return {
      ...result,
      output: {
        windows: output.windows.length,
        testWindow: output.windows.filter(({ title }) => title === WINDOW_TITLE)
          .length,
      },
    };
  if (!output?.image) return result;
  const { width, height } = output.image;
  return { ...result, output: { ...output, image: { width, height } } };
}

const say = (text: string) => console.log(text);

function somebody(window: TestWindow): Person {
  const cursor = async () => JSON.stringify((await window.state()).cursor);
  return {
    pressStopKey: async () => say("\n  → 请现在按 Ctrl+Alt+Esc\n"),
    moveMouse: async () => say("\n  → 请现在动一下鼠标\n"),
    async shakeMouse() {
      say("\n  → 请连续晃动鼠标，等我说停再停\n");
      let from = await cursor();
      let moves = 0;
      await waitFor(async () => {
        const now = await cursor();
        moves = now === from ? 0 : moves + 1;
        from = now;
        return moves >= 3;
      }, 60_000);
    },
    restMouse: async () => say("\n  → 可以停了，请松开鼠标\n"),
  };
}

function nobody(window: TestWindow): Person {
  return {
    pressStopKey: window.pressStopKey,
    moveMouse: () => window.moveMouse(1),
    // Ten seconds unless told to rest: the device waits fifteen for the mouse, then gives up.
    shakeMouse: () => window.moveMouse(100),
    restMouse: window.restMouse,
  };
}

function options(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", default: "4780" },
      out: { type: "string" },
      items: { type: "string" },
      auto: { type: "boolean", default: false },
      crowd: { type: "string", default: "0" },
    },
  });
  const crowd = Number(values.crowd);
  if (!Number.isInteger(crowd) || crowd < 0 || crowd > 500)
    throw new Error("--crowd 要是 0 到 500 的整数。");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("--port 要是 1 到 65535 的整数。");
  const wanted = values.items?.split(",").map(Number);
  const items = ITEMS.filter(
    ({ number }) => !wanted || wanted.includes(number),
  );
  if (items.length === 0 || (wanted && items.length !== new Set(wanted).size))
    throw new Error("--items 写 1 到 8 的编号，用逗号隔开。");
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return {
    port,
    items,
    crowd,
    auto: values.auto,
    out: resolve(values.out ?? join(tmpdir(), `xiongbao-acceptance-${stamp}`)),
  };
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    say("本机验收只能在 Windows 上跑。");
    return 2;
  }
  const { port, items, crowd, auto, out } = options(process.argv.slice(2));
  mkdirSync(out, { recursive: true });
  const log = join(out, "details.jsonl");
  const standIn = startStandIn({ port });
  let window: TestWindow | undefined;
  try {
    say(`替身服务器已在本机启动：${standIn.url}`);
    say("请在设备端里填这个服务器地址，配对码填 test，然后点配对。");
    say("正在等设备端连上来……");
    if (!(await standIn.connected(auto ? 120_000 : 900_000))) {
      say("设备端没有连上来，验收没有开始。");
      return 1;
    }
    const status = await standIn.act("desktop.session_status", {
      ...BOT,
      actorId: ACTOR,
    });
    const state = status.output as
      | { writable?: boolean; reason?: string }
      | undefined;
    if (state?.writable !== true) {
      say(`设备端现在不能操作桌面：${state?.reason ?? status.error}`);
      say(
        "请确认已设置环境变量 XIONGBAO_DESKTOP_ENGINE=agent-desktop，并重新打开设备端。",
      );
      return 1;
    }

    const savedTo = join(out, "保存的文字.txt");
    window = await openTestWindow(out, savedTo);
    const version = await window.deviceVersion();
    if (crowd > 0) await window.crowd(crowd);
    const witness = window;
    let troubles: Trouble[] = [];
    const hands = createHands({
      stops: standIn.stops,
      window,
      person: auto ? nobody(window) : somebody(window),
      pictures: join(out, "图片"),
      savedTo,
      async act(action, payload) {
        const started = Date.now();
        const result = await standIn.act(action, payload);
        const ms = Date.now() - started;
        const around = result.ok ? undefined : await witness.around();
        if (around)
          troubles.push({ action, error: result.error ?? "", ms, around });
        // The session's token is only good in this run, but a log is for sending on.
        const { session: _session, token: _token, ...asked } = payload;
        appendFileSync(
          log,
          `${JSON.stringify({ action, asked, ms, result: forLog(result), ...(around ? { around } : {}) })}\n`,
        );
        return result;
      },
    });
    say(
      auto
        ? "设备端已连上，开始验收。"
        : "设备端已连上，开始验收。除非我让你动，请不要碰鼠标和键盘。",
    );
    const covered = overLines(await witness.around());
    if (covered.length > 0) {
      say("注意：有别的窗口压在测试窗口上，盖住的地方设备端会拒绝点击。");
      for (const line of covered) say(`  ${line}`);
    }
    const results: { item: Item; checks: Check[]; troubles: Trouble[] }[] = [];
    for (const item of items) {
      say(`第 ${item.number} 项 ${item.title}……`);
      troubles = [];
      results.push({ item, checks: await runItem(item, hands), troubles });
    }
    await hands.end();

    const { text, passed } = report(version, results);
    writeFileSync(join(out, "report.txt"), text);
    say(`\n报告和图片在 ${out}\n`);
    say(text.trimEnd());
    return passed ? 0 : 1;
  } finally {
    window?.close();
    await standIn.stop();
  }
}

if (import.meta.main) process.exit(await main());
