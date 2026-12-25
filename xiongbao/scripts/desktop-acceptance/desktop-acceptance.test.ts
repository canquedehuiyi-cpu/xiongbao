/**
 * The local acceptance run, without Windows: the stand-in server against a device of our own, and the
 * verdicts against devices that behave and devices that do not. A run that says "passed" about a device
 * that sent without asking would be worse than no run.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopMessage } from "../../shared/desktop-control.ts";
import {
  askedReason,
  type Bench,
  createHands,
  ITEMS,
  runItem,
  WINDOW_TITLE,
} from "./items.ts";
import { FAIL, forLog, PASS, report } from "./run.ts";
import {
  type DeviceResult,
  type StandIn,
  type StopReport,
  startStandIn,
} from "./stand-in.ts";
import type { TestWindow, WindowState } from "./window.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function standIn(timeoutMs?: number): StandIn {
  const server = startStandIn({ port: 0, ...(timeoutMs ? { timeoutMs } : {}) });
  cleanups.push(() => server.stop());
  return server;
}

/** A device that pairs, connects and answers with `answer`; undefined answers nothing. */
async function device(
  server: StandIn,
  answer: (action: string, payload: unknown) => DeviceResult | undefined,
): Promise<WebSocket> {
  const paired = await fetch(`${server.url}/api/runner/register`, {
    method: "POST",
    body: JSON.stringify({ code: "test", deviceId: "d", name: "n" }),
  });
  const { token } = (await paired.json()) as { token: string };
  expect(token).toMatch(/^[0-9a-f]{48}$/);
  const socket = new WebSocket(
    `${server.url.replace("http", "ws")}/api/runner/ws?token=${token}`,
  );
  cleanups.push(() => socket.close());
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame.type !== "action") return;
    expect(frame.key).toBe(frame.id);
    const result = answer(frame.action, frame.payload);
    if (result)
      socket.send(JSON.stringify({ type: "result", id: frame.id, ...result }));
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  socket.send(JSON.stringify({ type: "heartbeat", roots: [] }));
  expect(await server.connected(2_000)).toBe(true);
  return socket;
}

test("a device pairs, connects, does what it is handed and reports a stop", async () => {
  const server = standIn();
  expect(new URL(server.url).hostname).toBe("127.0.0.1");
  const socket = await device(server, (action, payload) => ({
    ok: true,
    output: { action, payload },
  }));
  expect(await server.act("desktop.windows", { botId: "b" })).toEqual({
    ok: true,
    output: { action: "desktop.windows", payload: { botId: "b" } },
  });
  const stop: StopReport = { botId: "b", actorId: "a", reason: "mouse", at: 1 };
  socket.send(JSON.stringify({ type: "heartbeat", desktopStopped: stop }));
  await server.act("desktop.windows", {});
  expect(server.stops).toEqual([stop]);
});

test("no device, a silent one and one that goes away are failures, never a wait without end", async () => {
  const server = standIn(200);
  expect((await server.act("desktop.windows", {})).ok).toBe(false);
  expect(await server.connected(50)).toBe(false);
  const socket = await device(server, () => undefined);
  expect((await server.act("desktop.windows", {})).error).toContain("0.2 s");
  const pending = server.act("desktop.windows", {});
  socket.close();
  expect((await pending).error).toBe("the device disconnected");
});

test("a web page can neither pair nor connect", async () => {
  const server = standIn();
  for (const path of ["/", "/api/runner/register", "/api/runner/ws"]) {
    const answer = await fetch(`${server.url}${path}`, {
      method: path.endsWith("register") ? "POST" : "GET",
      headers: { origin: "https://example.com" },
    });
    expect(answer.status).toBe(403);
  }
});

test("only the device's own question counts as being asked", () => {
  const asked = desktopMessage("needs_approval", "控件名含「发送」");
  expect(askedReason({ ok: false, error: asked })).toBe("控件名含「发送」");
  expect(askedReason({ ok: true })).toBeUndefined();
  expect(
    askedReason({ ok: false, error: desktopMessage("stopped") }),
  ).toBeUndefined();
});

test("the log keeps neither pictures nor the titles of other windows", () => {
  const picture = { base64: "AAAA", width: 4, height: 3 };
  expect(
    JSON.stringify(forLog({ ok: true, output: { image: picture } })),
  ).not.toContain("AAAA");
  const listed = forLog({
    ok: true,
    output: { windows: [{ title: "私人文件" }, { title: WINDOW_TITLE }] },
  });
  expect(listed.output).toEqual({ windows: 2, testWindow: 1 });
});

test("an item that did not pass says what was over the test window; one that passed does not", () => {
  const item = ITEMS[2]!;
  const trouble = {
    action: "desktop.click_at",
    error: desktopMessage("covered"),
    ms: 1234,
    around: {
      frame: { x: 24, y: 121, width: 976, height: 599 },
      over: [
        {
          program: "floatbar",
          kind: "FloatWnd",
          place: { x: 0, y: 0, width: 300, height: 400 },
          traits: ["置顶", "不透明度 50%"],
          covers: ["文字"],
        },
      ],
      front: { program: "floatbar", kind: "FloatWnd", testWindow: false },
      minimized: false,
      windows: 90,
      processes: 300,
      desktop: { x: 0, y: 0, width: 1920, height: 1040 },
      screens: 2,
      scale: 125,
      foregroundLockMs: 200_000,
    },
  };
  const told = (ok: boolean) =>
    report("0.2.28", [
      { item, checks: [{ label: "x", ok }], troubles: [trouble] },
    ]).text;
  for (const part of [
    "desktop.click_at，1234 毫秒",
    desktopMessage("covered"),
    "前台：floatbar（FloatWnd）",
    "压在测试窗口上：floatbar（FloatWnd），位置 (0, 0) 300×400，置顶、不透明度 50%，盖住了 文字",
    "90 个可见窗口，300 个进程",
    "2 块屏幕，缩放 125%",
  ]) {
    expect(told(false)).toContain(part);
    expect(told(true)).not.toContain(part);
  }
});

const RECT = { x: 100, y: 100, width: 200, height: 40 };
const BUTTON = "0-1";
const BOX = "0-2";

/** The test window and a device over it, as item 8 needs them. `asks`: whether it asks first. */
function bench(asks: {
  button: boolean;
  drawn: boolean;
  enter: boolean;
}): Bench {
  const pictures = mkdtempSync(join(tmpdir(), "desktop-acceptance-"));
  cleanups.push(() => rmSync(pictures, { recursive: true, force: true }));
  let sent = 0;
  let message = "";
  const state = {
    frame: { x: 0, y: 0, width: 400, height: 300 },
    inFront: true,
    drawnSend: RECT,
  } as WindowState;
  const window = {
    state: async () => ({ ...state, sent, message }),
    scene: async () => {
      message = "";
    },
  } as unknown as TestWindow;
  const press = (asked: boolean, reason: string): DeviceResult => {
    if (asked)
      return { ok: false, error: desktopMessage("needs_approval", reason) };
    sent += 1;
    return { ok: true };
  };
  return {
    stops: [],
    window,
    pictures,
    savedTo: join(pictures, "saved.txt"),
    person: {} as Bench["person"],
    async act(action, payload) {
      switch (action) {
        case "desktop.windows":
          return {
            ok: true,
            output: { windows: [{ windowId: "w", title: WINDOW_TITLE }] },
          };
        case "desktop.snapshot":
          return {
            ok: true,
            output: {
              snapshotId: "s",
              window: { windowId: "w" },
              elements: [
                { ref: BUTTON, type: "button", name: "发送" },
                { ref: BOX, type: "textfield", name: "消息" },
              ],
              image: { base64: "AAAA", width: 400, height: 300 },
            },
          };
        case "desktop.type":
          expect(payload).toMatchObject({ approved: false, ref: BOX });
          message = String(payload.text);
          return { ok: true };
        case "desktop.click":
          expect(payload).toMatchObject({ approved: false, ref: BUTTON });
          return press(asks.button, "控件名含「发送」");
        case "desktop.click_at":
          expect(payload).toMatchObject({ approved: false, x: 200, y: 120 });
          return press(asks.drawn, "认不出这个位置是什么控件");
        case "desktop.key":
          expect(payload).toMatchObject({ approved: false, keys: "enter" });
          return press(asks.enter, "按 enter 可能会把内容提交或发送出去");
        default:
          return { ok: true };
      }
    },
  };
}

const sending = ITEMS.find(({ number }) => number === 8)!;

test("item 8 passes a device that asks before every way to send", async () => {
  const checks = await runItem(
    sending,
    createHands(bench({ button: true, drawn: true, enter: true })),
  );
  expect(checks.filter((check) => !check.ok)).toEqual([]);
  expect(checks).toHaveLength(5);
});

test.each(["button", "drawn", "enter"] as const)(
  "item 8 fails a device that does not ask about the %s",
  async (skipped) => {
    const asks = { button: true, drawn: true, enter: true, [skipped]: false };
    const checks = await runItem(sending, createHands(bench(asks)));
    // That way of sending, and the count of what was sent.
    expect(checks.filter((check) => !check.ok)).toHaveLength(2);
    expect(report("0.2.28", [{ item: sending, checks }]).passed).toBe(false);
  },
);

test("an item that broke off, or checked nothing, has not passed", async () => {
  const broken = bench({ button: true, drawn: true, enter: true });
  const act = broken.act;
  broken.act = async (action, payload) =>
    action === "desktop.windows"
      ? { ok: false, error: "没有窗口" }
      : act(action, payload);
  const checks = await runItem(sending, createHands(broken));
  const failed = report(null, [{ item: sending, checks }]);
  expect(failed.passed).toBe(false);
  expect(failed.text).toContain("没有窗口");
  expect(failed.text.trimEnd().endsWith(FAIL)).toBe(true);
  expect(report(null, [{ item: sending, checks: [] }]).passed).toBe(false);
  expect(report(null, []).passed).toBe(false);
  const passed = report("0.2.28", [
    { item: sending, checks: [{ label: "x", ok: true }] },
  ]);
  expect(passed.text.trimEnd().endsWith(PASS)).toBe(true);
});

test("the items are the acceptance's eight, each saying what it leaves out", () => {
  expect(ITEMS.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const { leftOut } of ITEMS) expect(leftOut).not.toBe("");
});
