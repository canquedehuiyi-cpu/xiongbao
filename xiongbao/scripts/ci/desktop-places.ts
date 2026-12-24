/*
 * The Windows half of the desktop probe that points at places in a picture (`desktop.click_at`,
 * `desktop.scroll`, `desktop.drag`; spec 2026-11-12 §12), against a real Notepad.
 *
 * What the runner did is judged by Windows itself (`desktop-places.ps1`: DWM and Notepad's own text box), not
 * by agent-desktop: where a word is on the screen, where the window's visible frame starts, and what is
 * selected afterwards. A place in the picture is worked out from that frame, so a wrong guess in
 * `runner/src/desktop/point.ts` about the picture's border selects another word and fails here.
 *
 * Every write is sent once. One the device asks about first (`needs_approval`, nothing ran) is sent
 * again with its own reason, as the server does once the owner said yes.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import {
  type DesktopPoint,
  type DesktopSnapshot,
  type DesktopWindow,
  desktopMessage,
} from "../../shared/desktop-control.ts";

type Result = { ok: boolean; output?: unknown; error?: string };
type Rect = { x: number; y: number; width: number; height: number };

export const DESKTOP_PLACE_CHECKS = {
  layout: "Windows: a window's picture is its visible frame, pixel for pixel",
  click: "Windows: a double click by place selects the word there",
  drag: "Windows: dragging by place selects from one word to another",
  scroll: "Windows: scrolling by place moves the page and back",
  maximised: "Windows: places are right in a maximised window too",
  stale: "Windows: a picture from before the window changed is refused",
  covered: "Windows: a place under another window is refused",
  minimised:
    "Windows: a minimised window has no picture, says how to get one, and focusing it restores it",
} as const;

const WORDS = ["ALPHA", "BRAVO", "CHARLIE", "DELTA"] as const;
const COVER_WAIT_MS = 15_000;

/** The page the checks point at: four words on its first line, and enough lines to scroll. */
export const PLACES_TEXT = [
  WORDS.join(" "),
  ...Array.from(
    { length: 200 },
    (_, at) => `row ${String(at + 1).padStart(3, "0")}`,
  ),
].join("\r\n");

const powershell = () =>
  win32.join(
    process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

const asked = (op: string, extra: string[]) => [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  join(import.meta.dir, "desktop-places.ps1"),
  "-Op",
  op,
  ...extra,
];

/** One question to Windows; its answer, or what went wrong as `error`. */
function windowsSays(op: string, ...extra: string[]): Record<string, unknown> {
  const said = spawnSync(powershell(), asked(op, extra), {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  const line = (said.stdout ?? "").trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { error: `${said.status}: ${said.stderr || line}`.slice(0, 2_000) };
  }
}

const rectOf = (value: unknown): Rect | undefined => {
  const rect = value as Partial<Rect> | undefined;
  return [rect?.x, rect?.y, rect?.width, rect?.height].every(Number.isFinite)
    ? (rect as Rect)
    : undefined;
};

/** The place in a picture that shows this place on the screen, by the window's visible frame. */
export function placeInPicture(
  frame: Rect,
  image: { width: number; height: number },
  screen: DesktopPoint,
): DesktopPoint {
  return {
    x: Math.floor(((screen.x - frame.x) * image.width) / frame.width),
    y: Math.floor(((screen.y - frame.y) * image.height) / frame.height),
  };
}

export async function windowsPlaceChecks({
  assert,
  run,
  write,
  editor,
  pictures,
  inFront,
}: {
  assert: (ok: unknown, label: string, seen?: unknown) => void;
  run: (action: string, payload: Record<string, unknown>) => Promise<Result>;
  /** A write in the probe's session, sent once. */
  write: (action: string, body: Record<string, unknown>) => Promise<Result>;
  /** A Notepad of its own, showing {@link PLACES_TEXT}. */
  editor: DesktopWindow;
  /** Where the pictures are left for whoever reads the run. */
  pictures: string;
  /** Waits until the window is the one in front. */
  inFront: (windowId: string) => Promise<boolean>;
}): Promise<void> {
  const checks = DESKTOP_PLACE_CHECKS;
  const { windowId } = editor;
  mkdirSync(pictures, { recursive: true });

  const front = async () =>
    (await write("desktop.focus", { windowId })).ok && inFront(windowId);

  /** The window's picture now, with the frame Windows says it has. */
  const look = async (name: string) => {
    const read = await run("desktop.snapshot", { windowId, screenshot: true });
    const snapshot = read.ok ? (read.output as DesktopSnapshot) : undefined;
    const said = windowsSays("frame");
    const frame = rectOf(said.frame);
    const image = snapshot?.image;
    if (image)
      writeFileSync(
        join(pictures, `${name}.png`),
        Buffer.from(image.base64, "base64"),
      );
    const seen = {
      snapshotId: snapshot?.snapshotId,
      bounds: snapshot?.window.bounds,
      picture: image && { width: image.width, height: image.height },
      windows: said,
      read: snapshot ? snapshot.imageError : read,
    };
    return snapshot && image && frame
      ? { snapshotId: snapshot.snapshotId, image, frame, seen }
      : { seen };
  };
  type Look = Awaited<ReturnType<typeof look>>;

  /** A write by place, and once more with the device's own reason when it asks first. */
  const point = async (
    action: string,
    from: Look,
    body: (at: (screen: DesktopPoint) => DesktopPoint) => object,
  ) => {
    if (!("image" in from) || !from.image)
      return { ok: false, error: "no picture" } as Result;
    const { image, frame, snapshotId } = from;
    const payload = {
      windowId,
      snapshotId,
      ...body((screen) => placeInPicture(frame, image, screen)),
    };
    const first = await write(action, payload);
    const [before, after] = desktopMessage("needs_approval", "\0").split("\0");
    const reason =
      !first.ok &&
      first.error?.startsWith(before as string) &&
      first.error.endsWith(after as string)
        ? first.error.slice(
            (before as string).length,
            -(after as string).length,
          )
        : undefined;
    if (reason === undefined) return first;
    console.log(JSON.stringify({ asked: action, reason }));
    return write(action, {
      ...payload,
      approved: true,
      approvedReason: reason,
    });
  };

  const wordAt = (word: string) => {
    const said = windowsSays("word", "-Text", word);
    return { said, rect: rectOf(said) };
  };
  const middle = (rect: Rect): DesktopPoint => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  const selected = () => windowsSays("selection");
  const doubleClick = async (word: string, name: string) => {
    const at = wordAt(word);
    const from = await look(name);
    const done = at.rect
      ? await point("desktop.click_at", from, (place) => ({
          ...place(middle(at.rect as Rect)),
          button: "left",
          count: 2,
        }))
      : undefined;
    const now = selected();
    return {
      from,
      // Told what it clicked as well: a plain text box is nothing to ask the owner about.
      passed:
        done?.ok === true &&
        (done.output as { control?: unknown }).control !== undefined &&
        String(now.text ?? "").trim() === word,
      seen: { word: at.said, look: from.seen, done, selected: now },
    };
  };

  const ready = await front();
  const first = await look("window");
  assert(
    ready &&
      "image" in first &&
      first.image !== undefined &&
      first.image.width === first.frame.width &&
      first.image.height === first.frame.height,
    checks.layout,
    { ready, look: first.seen },
  );

  const click = await doubleClick("BRAVO", "before-click");
  assert(click.passed, checks.click, click.seen);

  const [start, end] = [wordAt("ALPHA"), wordAt("CHARLIE")];
  const before = await look("before-drag");
  const dragged =
    start.rect && end.rect
      ? await point("desktop.drag", before, (place) => {
          const [a, b] = [start.rect as Rect, end.rect as Rect];
          return {
            from: place({ x: a.x + 1, y: a.y + a.height / 2 }),
            to: place({ x: b.x + b.width + 1, y: b.y + b.height / 2 }),
          };
        })
      : undefined;
  const held = selected();
  assert(
    dragged?.ok === true &&
      String(held.text ?? "").trim() === WORDS.slice(0, 3).join(" "),
    checks.drag,
    {
      start: start.said,
      end: end.said,
      look: before.seen,
      dragged,
      selected: held,
    },
  );

  const wheel = async (direction: "down" | "up", name: string) =>
    point("desktop.scroll", await look(name), (place) => ({
      ...place(middle(before.frame as Rect)),
      direction,
      amount: 10,
    }));
  const top = wordAt("ALPHA");
  const down = await wheel("down", "before-scroll");
  await Bun.sleep(500);
  const moved = wordAt("ALPHA");
  const up = down.ok ? await wheel("up", "scrolled") : undefined;
  await Bun.sleep(500);
  const back = wordAt("ALPHA");
  assert(
    down.ok &&
      up?.ok === true &&
      top.rect !== undefined &&
      (moved.said.hidden === true ||
        (moved.rect !== undefined && moved.rect.y < top.rect.y)) &&
      back.rect?.y === top.rect.y,
    checks.scroll,
    { top: top.said, down, moved: moved.said, up, back: back.said },
  );

  // A window over the page that stays on top while Notepad is the one in front.
  const page = middle(before.frame ?? { x: 0, y: 0, width: 0, height: 0 });
  const cover = spawn(
    powershell(),
    asked("cover", [
      "-X",
      String(Math.round(page.x)),
      "-Y",
      String(Math.round(page.y)),
    ]),
    { stdio: "ignore", windowsHide: true },
  );
  try {
    const deadline = Date.now() + COVER_WAIT_MS;
    let shown = false;
    while (!shown && Date.now() < deadline) {
      const listed = await run("desktop.windows", {});
      shown = (
        (listed.output as { windows?: DesktopWindow[] } | undefined)?.windows ??
        []
      ).some((window) => window.title === "desktop-probe cover");
      if (!shown) await Bun.sleep(250);
    }
    const again = shown && (await front());
    const under = await point(
      "desktop.click_at",
      await look("covered"),
      (at) => ({
        ...at(page),
        button: "left",
        count: 1,
      }),
    );
    assert(
      again && !under.ok && under.error === desktopMessage("covered"),
      checks.covered,
      { shown, again, under },
    );
  } finally {
    cover.kill();
  }

  // Minimised, as the person may have left it: controls and no picture; in front again, a picture.
  await front();
  const iconic = windowsSays("minimize");
  const hidden = await run("desktop.snapshot", { windowId, screenshot: true });
  const without = hidden.ok ? (hidden.output as DesktopSnapshot) : undefined;
  const restored = await front();
  const shownAgain = await look("restored");
  assert(
    iconic.iconic === true &&
      without?.window.minimized === true &&
      without.image === undefined &&
      without.imageError?.includes("computer_desktop_focus") === true &&
      without.elements.length > 0 &&
      restored &&
      "image" in shownAgain &&
      shownAgain.image !== undefined &&
      shownAgain.image.width === shownAgain.frame.width &&
      shownAgain.image.height === shownAgain.frame.height,
    checks.minimised,
    {
      iconic,
      without: without
        ? {
            window: without.window,
            imageError: without.imageError,
            elements: without.elements.length,
          }
        : hidden,
      restored,
      look: shownAgain.seen,
    },
  );

  // The picture from before the window was maximised, then a new one.
  await front();
  const old = await look("before-maximise");
  const zoomed = windowsSays("maximize");
  const late = await point("desktop.click_at", old, (place) => ({
    ...place(middle(old.frame as Rect)),
    button: "left",
    count: 1,
  }));
  assert(
    zoomed.zoomed === true &&
      !late.ok &&
      late.error === desktopMessage("stale_picture"),
    checks.stale,
    { zoomed, late },
  );
  const large = await doubleClick("DELTA", "maximised");
  assert(large.passed, checks.maximised, { zoomed, ...large.seen });
}
