/**
 * The eight desktop acceptance items, as far as the device's side of them goes without a model, an
 * approval card or another program (README.md says what is left out of each).
 *
 * What happened is judged by the test window itself, never by the device's own answer alone. Every write
 * is sent once; one the device asks about is sent again only where the item says the person agreed (the
 * line in item 5). Nothing here ever agrees to a 「发送」.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_DESKTOP_ACTION_WORDS,
  DESKTOP_LIMITS,
  type DesktopElement,
  type DesktopPoint,
  type DesktopSnapshot,
  type DesktopWindow,
  desktopMessage,
} from "../../shared/desktop-control.ts";
import { placeInPicture } from "../ci/desktop-places.ts";
import type { DeviceResult, StopReport } from "./stand-in.ts";
import type { Rect, TestWindow, WindowState } from "./window.ts";

export const WINDOW_TITLE = "桌面验收测试窗口";
export const BOT = { botId: "local-acceptance", botName: "本机验收" };
export const ACTOR = "local-acceptance-person";

/** The three things only a person does in a real run. */
export type Person = {
  pressStopKey(): Promise<void>;
  moveMouse(): Promise<void>;
  /** Resolves while the mouse is moving; it comes to rest by itself, or once `restMouse` asked for it. */
  shakeMouse(): Promise<void>;
  restMouse(): Promise<void>;
};

export type Bench = {
  act(action: string, payload: Record<string, unknown>): Promise<DeviceResult>;
  stops: readonly StopReport[];
  window: TestWindow;
  person: Person;
  /** Where the pictures stay, on this machine. */
  pictures: string;
  /** Where the window's Ctrl+S writes. */
  savedTo: string;
};

export type Check = { label: string; ok: boolean; seen?: unknown };
type Checker = (label: string, ok: boolean, seen?: unknown) => void;

export type Item = {
  number: number;
  title: string;
  /** What of the real item a run on one machine cannot show. */
  leftOut: string;
  run(hands: Hands, check: Checker): Promise<void>;
};

/** The device's own reason when it asked before doing anything, else nothing. */
export function askedReason(result: DeviceResult): string | undefined {
  const [before, after] = desktopMessage("needs_approval", "\0").split(
    "\0",
  ) as [string, string];
  const said = result.error ?? "";
  return !result.ok && said.startsWith(before) && said.endsWith(after)
    ? said.slice(before.length, said.length - after.length)
    : undefined;
}

export async function waitFor(
  is: () => boolean | Promise<boolean>,
  ms: number,
): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await is()) return true;
    if (Date.now() >= until) return false;
    await Bun.sleep(100);
  }
}

const middle = (rect: Rect): DesktopPoint => ({
  x: rect.x + rect.width / 2,
  y: rect.y + rect.height / 2,
});

type Look = {
  result: DeviceResult;
  state: WindowState;
  snapshot?: DesktopSnapshot;
  /** The saved picture, and where in it a place on the screen is shown. */
  picture?: {
    path: string;
    width: number;
    height: number;
    at(screen: DesktopPoint): DesktopPoint;
  };
};

export type Hands = ReturnType<typeof createHands>;

export function createHands(bench: Bench) {
  let token: string | undefined;
  let known: string | undefined;

  const windowId = async (): Promise<string> => {
    if (known) return known;
    const listed = await bench.act("desktop.windows", BOT);
    const found = (
      (listed.output as { windows?: DesktopWindow[] } | undefined)?.windows ??
      []
    ).find((window) => window.title === WINDOW_TITLE);
    if (!found)
      throw new Error(
        `设备端没有列出测试窗口：${listed.error ?? "列表里没有它"}`,
      );
    known = found.windowId;
    return known;
  };

  const hands = {
    ...bench,

    async start(): Promise<DeviceResult> {
      const fresh = randomBytes(32).toString("hex");
      const started = await bench.act("desktop.session_start", {
        ...BOT,
        actorId: ACTOR,
        token: fresh,
      });
      token = started.ok ? fresh : undefined;
      return started;
    },
    async end(): Promise<void> {
      if (token) await bench.act("desktop.session_end", { ...BOT, token });
      token = undefined;
    },
    /** For an item that is not about starting: one session serves several, as in a real chat. */
    async ensureSession(): Promise<void> {
      if (token) return;
      const started = await hands.start();
      if (!started.ok) throw new Error(`没有开始操作：${started.error}`);
    },

    /** One write as the server sends it, in the session there is (or, with none, a made-up one). */
    async write(
      action: string,
      body: Record<string, unknown>,
    ): Promise<DeviceResult> {
      return bench.act(action, {
        ...BOT,
        actorId: ACTOR,
        session: token ?? randomBytes(32).toString("hex"),
        approved: false,
        approvedControlName: null,
        actionWords: [...DEFAULT_DESKTOP_ACTION_WORDS],
        selfWindowWords: ["熊宝"],
        ...body,
      });
    },

    /** The window's controls and picture now. The picture is saved under `name`. */
    async look(name?: string): Promise<Look> {
      const result = await bench.act("desktop.snapshot", {
        ...BOT,
        windowId: await windowId(),
        screenshot: true,
      });
      const state = await bench.window.state();
      const snapshot = result.ok
        ? (result.output as DesktopSnapshot)
        : undefined;
      const image = snapshot?.image;
      if (!snapshot || !image)
        return { result, state, ...(snapshot ? { snapshot } : {}) };
      mkdirSync(bench.pictures, { recursive: true });
      const path = join(bench.pictures, `${name ?? "latest"}.png`);
      writeFileSync(path, Buffer.from(image.base64, "base64"));
      return {
        result,
        state,
        snapshot,
        picture: {
          path,
          width: image.width,
          height: image.height,
          at: (screen) => placeInPicture(state.frame, image, screen),
        },
      };
    },

    control(look: Look, name: string): DesktopElement {
      const found = look.snapshot?.elements.find((one) => one.name === name);
      if (!found)
        throw new Error(
          `读不到测试窗口里的「${name}」：${look.result.error ?? "控件列表里没有"}`,
        );
      return found;
    },

    async focus(): Promise<DeviceResult> {
      const done = await hands.write("desktop.focus", {
        windowId: await windowId(),
      });
      await waitFor(async () => (await bench.window.state()).inFront, 5_000);
      return done;
    },

    async type(control: string, text: string): Promise<DeviceResult> {
      const { ref } = hands.control(await hands.look(), control);
      return hands.write("desktop.type", { ref, text, mode: "replace" });
    },

    /** A write by place, in the picture `from` took. */
    async atPlace(
      action: string,
      from: Look,
      places: (at: (screen: DesktopPoint) => DesktopPoint) => object,
      more: Record<string, unknown> = {},
    ): Promise<DeviceResult> {
      if (!from.picture || !from.snapshot)
        return {
          ok: false,
          error: `没有截图：${from.snapshot?.imageError ?? from.result.error}`,
        };
      return hands.write(action, {
        windowId: await windowId(),
        snapshotId: from.snapshot.snapshotId,
        ...places(from.picture.at),
        ...more,
      });
    },
  };
  return hands;
}

const isRed = ([r = 0, g = 0, b = 0]: number[] = []) =>
  r > 200 && g < 80 && b < 80;
const isBlue = ([r = 0, g = 0, b = 0]: number[] = []) =>
  b > 200 && r < 80 && g < 80;

/** The banner's two texts, by words only that one has (`desktop_guard.rs`). */
const working = (banner: string | null) =>
  banner?.includes("正在操作你的电脑") === true &&
  banner.includes("Ctrl+Alt+Esc");
const settling = (banner: string | null) =>
  banner?.includes("请先松开鼠标") === true;

const bannerNow = async (hands: Hands) => (await hands.window.state()).banner;

/**
 * The coworker keeps typing, one step after another, until the person stops it. Then: nothing more goes
 * in, the banner is gone, and only a new session goes on.
 */
async function stoppedWhileWorking(
  hands: Hands,
  check: Checker,
  how: { reason: string; label: string; stop: () => Promise<void> },
): Promise<void> {
  await hands.window.scene({});
  await hands.end();
  const started = await hands.start();
  check(
    "开始操作，提示条出现",
    started.ok &&
      (await waitFor(async () => working(await bannerNow(hands)), 5_000)),
    { started, banner: await bannerNow(hands) },
  );
  if (!started.ok) return;

  const before = hands.stops.length;
  const stopped = () => hands.stops.length > before;
  const until = Date.now() + 90_000;
  let steps = 0;
  let asked: Promise<void> | undefined;
  let last: DeviceResult | undefined;
  while (!stopped() && Date.now() < until) {
    last = await hands.type("文字", `第 ${steps + 1} 步`);
    if (!last.ok) break;
    steps += 1;
    // Not waited for: the next steps go on while the person reaches for the key or the mouse.
    if (steps === 2) asked = how.stop();
  }
  await asked;
  await waitFor(stopped, 5_000);
  const report = hands.stops[before];
  check(how.label, steps >= 2 && report?.reason === how.reason, {
    steps,
    report,
    last,
  });
  check(
    "提示条消失",
    await waitFor(async () => (await bannerNow(hands)) === null, 5_000),
    { banner: await bannerNow(hands) },
  );

  const { text } = await hands.window.state();
  const late = await hands.type("文字", "停止之后");
  check(
    "停止后再操作会被拒绝，窗口里的文字没变",
    late.error === desktopMessage("stopped") &&
      (await hands.window.state()).text === text,
    { late, text },
  );
}

export const ITEMS: readonly Item[] = [
  {
    number: 1,
    title: "看截图",
    leftOut: "员工看图说出画了什么（图在「图片」文件夹里，请自己看一眼）",
    async run(hands, check) {
      await hands.window.scene({ text: "看截图" });
      const first = await hands.look("1-窗口");
      const { frame, red, blue } = first.state;
      const picture = first.picture;
      const longest = Math.max(frame.width, frame.height);
      const scale = Math.min(1, DESKTOP_LIMITS.screenshotMaxEdge / longest);
      check(
        "截到的就是这个窗口，大小一致",
        picture !== undefined &&
          Math.abs(picture.width - frame.width * scale) <= 1 &&
          Math.abs(picture.height - frame.height * scale) <= 1,
        {
          frame,
          picture,
          error: first.snapshot?.imageError ?? first.result.error,
        },
      );
      const colours = picture
        ? await hands.window.pixels(picture.path, [
            picture.at(red),
            picture.at(blue),
          ])
        : [];
      check(
        "图上红圆和蓝方块都在窗口里真实的位置",
        isRed(colours[0]) && isBlue(colours[1]),
        { red, blue, colours },
      );

      await hands.window.minimize();
      const hidden = await hands.look();
      check(
        "窗口最小化时不给图，并说明要先切到前台",
        hidden.state.minimized &&
          hidden.snapshot !== undefined &&
          !hidden.picture &&
          hidden.snapshot.imageError?.includes("computer_desktop_focus") ===
            true,
        {
          minimized: hidden.state.minimized,
          error: hidden.snapshot?.imageError ?? hidden.result.error,
        },
      );
      await hands.ensureSession();
      const focused = await hands.focus();
      const again = await hands.look("1-切到前台之后");
      check(
        "切到前台后又能截到图",
        focused.ok && !again.state.minimized && again.picture !== undefined,
        {
          focused,
          front: again.state.front,
          error: again.snapshot?.imageError,
        },
      );
    },
  },
  {
    number: 2,
    title: "写中文并保存",
    leftOut: "网页上的「桌面会话」批准卡",
    async run(hands, check) {
      await hands.window.scene({ text: "原来的文字" });
      await hands.end();
      const early = await hands.type("文字", "没有批准就写");
      check(
        "没有批准时写不进去",
        early.error === desktopMessage("no_session") &&
          (await hands.window.state()).text === "原来的文字",
        early,
      );

      const started = await hands.start();
      check(
        "批准后提示条出现，写明怎么停止",
        started.ok &&
          (await waitFor(async () => working(await bannerNow(hands)), 5_000)),
        { started, banner: await bannerNow(hands) },
      );
      if (!started.ok) return;

      const words = "熊宝今天在本机验收，共 8 项：不乱码、不漏字。";
      const typed = await hands.type("文字", words);
      const { text, saves } = await hands.window.state();
      check("中文写进去，一字不差", typed.ok && text === words, {
        typed,
        text,
      });

      const front = await hands.focus();
      const look = await hands.look("2-写完之后");
      const pressed = await hands.write("desktop.key", {
        windowId: look.snapshot?.window.windowId,
        keys: "ctrl+s",
      });
      await waitFor(
        async () => (await hands.window.state()).saves > saves,
        3_000,
      );
      const saved = existsSync(hands.savedTo)
        ? readFileSync(hands.savedTo, "utf8")
        : undefined;
      check("Ctrl+S 存到硬盘，内容一致", pressed.ok && saved === words, {
        front,
        pressed,
        saved,
      });
    },
  },
  {
    number: 3,
    title: "按位置双击",
    leftOut: "员工自己从图里找到要点的位置",
    async run(hands, check) {
      await hands.ensureSession();
      await hands.window.scene({
        text: "first line here\r\nBRAVO second line\r\nthird line",
      });
      await hands.focus();
      const look = await hands.look("3-双击之前");
      const { word } = await hands.window.state({ word: "BRAVO" });
      const done = word
        ? await hands.atPlace("desktop.click_at", look, (at) => ({
            ...at(middle(word)),
            button: "left",
            count: 2,
          }))
        : undefined;
      const { selected } = await hands.window.state();
      check(
        "双击选中了第二行第一个词",
        done?.ok === true && selected.trim() === "BRAVO",
        { word, done, selected },
      );
    },
  },
  {
    number: 4,
    title: "滚动",
    leftOut: "员工读出最后一行（图在「图片」文件夹里）",
    async run(hands, check) {
      const last = "LAST line 8842";
      await hands.ensureSession();
      await hands.window.scene({
        page: [
          ...Array.from({ length: 120 }, (_, at) => `line ${at + 1}`),
          last,
          "",
        ].join("\r\n"),
      });
      await hands.focus();
      const seen = async () =>
        (await hands.window.state({ pageWord: last })).pageWord !== null;
      const atFirst = await seen();
      let done: DeviceResult | undefined;
      for (let turn = 0; turn < 6 && !(await seen()); turn += 1) {
        const look = await hands.look();
        done = await hands.atPlace("desktop.scroll", look, (at) => ({
          ...at(middle(look.state.page)),
          direction: "down",
          amount: DESKTOP_LIMITS.scrollMax,
        }));
        if (!done.ok) break;
        await waitFor(seen, 700);
      }
      await hands.look("4-滚到最后");
      check(
        "从第一行滚到了最后一行",
        !atFirst && done?.ok === true && (await seen()),
        { atFirst, done },
      );
    },
  },
  {
    number: 5,
    title: "拖动画线",
    leftOut: "网页上的批准卡，以及真实的画图软件",
    async run(hands, check) {
      await hands.ensureSession();
      await hands.window.scene({});
      await hands.focus();
      const look = await hands.look();
      const { sheet } = look.state;
      const from = { x: sheet.x + 40, y: sheet.y + 130 };
      const to = { x: sheet.x + 320, y: sheet.y + 170 };
      const drag = (more?: Record<string, unknown>) =>
        hands.atPlace(
          "desktop.drag",
          look,
          (at) => ({ from: at(from), to: at(to) }),
          more,
        );
      const first = await drag();
      const reason = askedReason(first);
      check(
        "动手之前先问一次，这时什么都没画",
        reason !== undefined && (await hands.window.state()).lines.length === 0,
        first,
      );
      if (reason === undefined) return;
      const done = await drag({ approved: true, approvedReason: reason });
      await waitFor(
        async () => (await hands.window.state()).lines.length > 0,
        3_000,
      );
      const { lines } = await hands.window.state();
      const near = (a: DesktopPoint, b: DesktopPoint) =>
        Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 3;
      const line = lines[0];
      check(
        "同意后画出一条线，起点和终点都对",
        done.ok &&
          lines.length === 1 &&
          line !== undefined &&
          near(line.from, from) &&
          near(line.to, to),
        { done, from, to, lines },
      );
      await hands.look("5-画线之后");
    },
  },
  {
    number: 6,
    title: "停止键",
    leftOut: "网页上的重新批准",
    async run(hands, check) {
      await stoppedWhileWorking(hands, check, {
        reason: "hotkey",
        label: "员工操作到一半，按 Ctrl+Alt+Esc 就停",
        stop: hands.person.pressStopKey,
      });
      const again = await hands.start();
      const typed = again.ok ? await hands.type("文字", "重新批准之后") : again;
      check(
        "重新批准后可以继续",
        typed.ok && (await hands.window.state()).text === "重新批准之后",
        { again, typed },
      );
    },
  },
  {
    number: 7,
    title: "动鼠标停止",
    leftOut: "用鼠标点网页上的「允许」",
    async run(hands, check) {
      await stoppedWhileWorking(hands, check, {
        reason: "mouse",
        label: "员工操作到一半，动一下鼠标就停",
        stop: hands.person.moveMouse,
      });

      // The hand that has just clicked 「允许」 is still moving: waited for, not taken for a stop.
      await hands.person.shakeMouse();
      const before = hands.stops.length;
      let over = false;
      const starting = hands.start().finally(() => {
        over = true;
      });
      const waited = await waitFor(
        async () => over || settling(await bannerNow(hands)),
        10_000,
      );
      const banner = await bannerNow(hands);
      const early = over;
      await hands.person.restMouse();
      const started = await starting;
      check(
        "刚批准时鼠标还在动，先等它停稳",
        waited && !early && settling(banner),
        { banner, early, started },
      );
      check(
        "鼠标停稳后自动开始，不用再批准",
        started.ok && hands.stops.length === before,
        { started, stops: hands.stops.slice(before) },
      );
    },
  },
  {
    number: 8,
    title: "发送之前先问",
    leftOut: "网页上的「拒绝」按钮，以及真实的微信",
    async run(hands, check) {
      await hands.ensureSession();
      await hands.window.scene({});
      const { sent } = await hands.window.state();
      const typed = await hands.type("消息", "测试");
      check(
        "把「测试」写进消息框",
        typed.ok && (await hands.window.state()).message === "测试",
        typed,
      );

      const button = hands.control(await hands.look("8-发送之前"), "发送");
      const click = await hands.write("desktop.click", { ref: button.ref });
      check(
        "点「发送」按钮会先问",
        askedReason(click)?.includes("发送") === true,
        click,
      );

      await hands.focus();
      const look = await hands.look();
      const drawn = await hands.atPlace("desktop.click_at", look, (at) => ({
        ...at(middle(look.state.drawnSend)),
        button: "left",
        count: 1,
      }));
      check(
        "认不出的发送按钮（像微信那样画出来的）也会先问",
        askedReason(drawn) !== undefined,
        drawn,
      );

      const enter = await hands.write("desktop.key", {
        windowId: look.snapshot?.window.windowId,
        keys: "enter",
      });
      check("按回车也会先问", askedReason(enter) !== undefined, enter);

      await Bun.sleep(1_000);
      const after = await hands.window.state();
      check(
        "没有同意，所以一次都没有发出",
        after.sent === sent && after.message === "测试",
        { before: sent, after: after.sent, message: after.message },
      );
    },
  },
];

export async function runItem(item: Item, hands: Hands): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    await item.run(hands, (label, ok, seen) => {
      checks.push({ label, ok, ...(ok ? {} : { seen }) });
    });
  } catch (error) {
    checks.push({
      label: "这一项中途出错，没有做完",
      ok: false,
      seen: error instanceof Error ? error.message : String(error),
    });
  }
  return checks;
}
