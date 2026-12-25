import {
  classifyDesktopKeys,
  DESKTOP_APP_NAME,
  DESKTOP_APPROVAL_WORDS,
  DESKTOP_BIN_WORDS,
  DESKTOP_LIMITS,
  DESKTOP_SCROLL_DIRECTIONS,
  DESKTOP_SELF_WINDOW_REASON,
  DESKTOP_TEXT_ROLES,
  DESKTOP_WINDOW_WORDS,
  DESKTOP_WRITE_ACTIONS,
  type DesktopClipboardReadOutput,
  type DesktopClipboardWriteOutput,
  type DesktopKeyClass,
  type DesktopLaunchOutput,
  type DesktopPlatform,
  type DesktopPoint,
  type DesktopScrollDirection,
  type DesktopWriteOutput,
  desktopActionWordsOf,
  desktopActivationKey,
  desktopMessage,
  desktopSelfOrTerminalProcess,
  desktopTextNeedsApproval,
  desktopWindowWordHits,
  desktopWordHits,
} from "../../../shared/desktop-control";
import type { ActionOutcome } from "../execute";
import {
  type AgentDesktopReader,
  boundsOf,
  type DesktopControl,
  toReadError,
  toWriteError,
} from "./ad-read";
import {
  type AdRunOptions,
  type AgentDesktopCli,
  AgentDesktopError,
} from "./agent-desktop";
import type { ControlChannel } from "./control";
import { DesktopHelperError } from "./host";
import { samePlaces } from "./png-scale";
import {
  inside,
  type PlaceFound,
  picturesHavePlaces,
  placeIn,
  sameRect,
  screenPoint,
  takenPoint,
  type WindowPicture,
} from "./point";
import type { DesktopSessions } from "./session";

/**
 * The four desktop writes on agent-desktop: click, type, key and focus (plan
 * docs/plans/2026-11-12-desktop-write.md, Task 21; spec docs/specs/2026-11-12-desktop-write-agent-desktop.md
 * §4, §5 and §8).
 *
 * IN ORDER, AND NOTHING REACHES THE BINARY BEFORE THE STEP THAT ALLOWS IT:
 *  1. The platform: Linux is read only (`read_only_linux`). The legacy Windows engine never builds a
 *     writer (`actions.ts` answers `read_only_windows`).
 *  2. The session: the device's own, for this coworker (the transport's, never the payload's) and
 *     this person. Stopped, expired and absent each have their copy.
 *  3. The target: a ref resolves only from its window's latest snapshot (`stale`, `not_actionable`);
 *     a window id only if this reader listed it.
 *  4. What can never go through, whatever was approved: a password field, a system key, a combination
 *     that does not parse, text over `textMaxBytes`.
 *  5. The check on the spot, against `list-windows`: a title that turned sensitive since the read (or
 *     since the owner approved it) is refused even when approved; without `approved`, a sensitive or
 *     unknown title, a control with no name or named with an action word (click), a submit or close
 *     key, Space alone or with Shift (`desktopActivationKey`), a target that is not a text box
 *     (`DESKTOP_TEXT_ROLES`), a newline into a single-line field and any other control character
 *     (`desktopTextNeedsApproval`, type) are each refused with `needs_approval`. Every check is a
 *     shared function; the server's policy uses the title, word and key ones today, and the device is
 *     the last gate for the rest (Space, non-text targets, control characters, unnamed controls).
 *  6. The action, under the session's signal and the caller's: headless first; a pointer
 *     (`--headed`, inside the device's headed-begin/ack/end) only when agent-desktop answers that the
 *     headless route was not delivered because it is unavailable, and only if nothing was stopped
 *     meanwhile (no headed-begin is sent then).
 *
 * THE FINAL REVIEW (final-fix-brief.md), each only asking more:
 *  - C1: a window of the product itself or of a terminal (`desktopSelfOrTerminalProcess`, by its
 *    process), or whose title holds one of the product's names the server sends (`selfWindowWords`),
 *    is asked about like a sensitive title; approving and refusing words (`DESKTOP_APPROVAL_WORDS`)
 *    are action words whatever the team's list.
 *  - I1: `approved` is no longer a pass for everything. Approved, the whole title and the whole
 *    control name (click) are still checked; a window or action word the owner did not see (not in
 *    `approvedTitle`, `approvedControlName`, or the device's own reason they approved,
 *    `approvedReason`) is asked about, every such word named at once.
 *  - I2: text with a new line that only a real keyboard would type (`--headed`) is asked about
 *    unless approved, before anything is cleared or typed: on a real keyboard a new line is Enter.
 *  - I3: deleting at once (`delete` keys) is asked about like closing; on Windows and Linux so is
 *    Alt with a letter or a digit (a button's mnemonic).
 *  - M3: a write that fails says agent-desktop's code and our words, never its message.
 *
 * OUTCOMES. Success voids the window's refs (the model reads again), renews the session and says so
 * in `note`. A failure agent-desktop marks `not_delivered`, or one before anything was sent, is mapped
 * to its copy as a read's is; so is INVALID_ARGS, refused while the arguments are parsed. A
 * timeout, an abort after the command started, a failure that may have been delivered, and ANY
 * failure after `clear` succeeded are `outcome_unknown`, with
 * `outcomeUnknown: true`, never retried, and the window's refs voided. INVALID_ARGS counts as not
 * delivered only while the envelope says `not_delivered` or nothing at all.
 *
 * A FOCUS AGENT-DESKTOP HAD NO TIME TO CONFIRM (FACTS (d)). After bringing a window forward it wants to
 * see it in front twice within 0.75 s, listing every window each time; on a slow computer, or with many
 * windows, it cannot, and answers ACTION_FAILED with an unknown delivery. For that one answer the device
 * looks for itself, only reading: `list-windows` twice, and both times this very window (id, process,
 * whole title) in front and not minimized, the session still the one the owner agreed to and nothing
 * stopped. Anything else leaves the failure as it was. The focus is never sent again.
 *
 * THREE WRITES WITH NO WINDOW (Task 24): `desktop.launch`, `desktop.clipboard_read` and
 * `desktop.clipboard_write` take the same lock, platform and session steps and the same stops, then:
 *  - launch: only a name (`DESKTOP_APP_NAME`: no path, no flag) is ever passed, as `launch <app>`
 *    and nothing else; the server decides whether it is asked about. `APP_NOT_FOUND` that was not
 *    delivered is 「没有找到这个应用：<app>」.
 *  - clipboard_read: always needs `approved: true` on the device too; `clipboard-get --format text`,
 *    cut to `clipboardReadMaxChars` characters. Reading changes nothing, so it is never
 *    `outcome_unknown`.
 *  - clipboard_write: `clipboard-set --stdin` with at most `textMaxBytes`; never asked about here,
 *    since nothing is typed (the server decides).
 * No window's refs are voided by these.
 *
 * THREE WRITES BY PLACE (2026-12-22, spec 2026-11-12 §12): `desktop.click_at`, `desktop.drag` and
 * `desktop.scroll` (which may name a control by its ref instead: then it is a headless write like a
 * click). A place is in the picture the window's latest read took; ./point.ts turns it into a place on
 * the screen. A real pointer goes to a point, not to a control, so on top of the steps above:
 *  - only where a picture's layout is known (Windows today, `position_unsupported`), the window
 *    exactly where and as big as it was, with the same title, and for a click or a drag the same
 *    picture across the window at the place's height (`stale_picture`: an approval can take minutes,
 *    and a list may have moved on), in front (`not_foreground`; approved, the device brings it there first, as for a key), and
 *    no window listed above it over the place (`covered`; `list-windows` lists front to back). None of
 *    these can be approved away.
 *  - what is there is read again at that moment (`placeIn`): an action word in any name around the
 *    place, a place where no control can be told, a wheel over a control whose value it turns, and
 *    something dropped on a bin are asked about, approved or not, unless the reason the owner approved
 *    says it.
 *  - one command, inside headed-begin/ack/end, never retried. A drag that has started is let finish
 *    (half a second): ended half way, Windows would still hold the mouse button down.
 */

/**
 * What a write that hands agent-desktop the typed text on stdin (`type`, `set-value`,
 * `clipboard-set`, each with `--stdin`) says when agent-desktop refuses its arguments (INVALID_ARGS,
 * final review round 4): our own words in place of its message, which may repeat what it read.
 */
export const DESKTOP_STDIN_INVALID_ARGS =
  "参数没有通过检查；这条命令带着要输入的文字，原始说明不显示";

export const DESKTOP_WRITE_NOTE =
  "The window may have changed: read it again before the next step.";

export const DESKTOP_LAUNCH_NOTE =
  "The app may have opened a new window: list the windows to find it.";

const BAD_PLACE = "位置写得不对";
/** What the pointer writes ask about besides action words, as the owner reads it. */
const PLACE_UNKNOWN = "认不出这个位置是什么控件";
const WHEEL_TURNS_VALUE = "滚轮可能会改动这个控件的值";
/** Controls a wheel over them turns the value of. */
const WHEEL_ROLES: ReadonlySet<string> = new Set([
  "combobox",
  "incrementor",
  "slider",
  "datefield",
  "timefield",
]);
/** A drag's own time, and the whole of it with its pickup and drop. */
const DRAG_MS = 500;
const DRAG_BUDGET_MS = 8_000;

/** What agent-desktop says when it ran out of its own time to see the window in front. */
const FOCUS_NOT_SETTLED = "Window focus did not settle on the requested window";
/** How often in a row the device then has to see it there: as often as agent-desktop itself wants to. */
const FOCUS_LOOKS = 2;
/** What makes a listed window the one that was checked, still showing what it showed. */
const SAME_WINDOW = [
  "id",
  "pid",
  "process_instance",
  "app_name",
  "title",
] as const;

const TITLE_CHANGED = "这个窗口的标题变了，请重新列出窗口再按键";
const BAD_APP = "应用名只能是应用的名字，不能带路径或参数";
const CLIPBOARD_READ_REASON = "读取剪贴板，里面可能有刚复制的密码或验证码";
/** I2: on a real keyboard a new line is Enter, which sends in a chat box and runs in a terminal. */
const HEADED_NEWLINE_REASON =
  "用真实键盘输入带换行的文字可能会直接发送，需要你先确认";
/** I1: how much of a control's whole name a reason shows, in code points. */
const REASON_NAME_MAX = 200;

export type AgentDesktopWriter = (
  action: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  /** The coworker, from the transport; a `botId` in `body` is never read. */
  context?: { botId?: string },
) => Promise<ActionOutcome>;

type Node = Record<string, unknown>;

/** agent-desktop's answers that the headless route is unavailable: a real pointer may do it. */
const HEADED_FALLBACK: ReadonlySet<string> = new Set([
  "POLICY_DENIED",
  "ACTION_NOT_SUPPORTED",
]);

/** The text `clipboard-get --format text` answered: a string, or `text` (`content`, `value`) in an object. */
function clipboardTextOf(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (!isNode(data)) return undefined;
  for (const key of ["text", "content", "value"])
    if (typeof data[key] === "string") return data[key] as string;
  // An empty clipboard.
  if ("text" in data && data.text === null) return "";
  return undefined;
}

/** A headless attempt that was not delivered and may be made again with a real pointer. */
const FALL_BACK = Symbol("fall back to --headed");

const KIND_RANK: Record<DesktopKeyClass["kind"], number> = {
  plain: 0,
  submit: 1,
  delete: 2,
  close: 3,
  system: 4,
};

/** The shared names (design decision 10) as agent-desktop's `press` reads them (FACTS (g)). */
const AD_MODIFIER: Record<string, string> = { win: "meta" };
const AD_KEY: Record<string, string> = {
  enter: "return",
  backspace: "delete",
  delete: "forwarddelete",
};

const fail = (error: string): ActionOutcome => ({ ok: false, error });
const needs = (reason: string) =>
  fail(desktopMessage("needs_approval", reason));

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(value: unknown, max: number): string {
  const s = text(value);
  return s.length > max ? s.slice(0, max) : s;
}

/** The strings in `value`, when it is a list; nothing otherwise. */
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * What a reason this device gave says the owner saw (round 2, Minor-2), read by its own grammar:
 * the product's own window or a terminal (the reason starts with that sentence), the window's words
 * (between the marks of `窗口标题含「…」`), and the control's words (between the marks of
 * `控件名含「…」`, up to its `：`, after which the control's name is free text and never read). Only
 * words between the marks count, and only where the reason put them.
 */
function seenInReason(reason: string): {
  self: boolean;
  title: string[];
  control: string[];
  /** Its sentences before the control's words, whole: what this device writes and no name can. */
  said: string[];
} {
  const marked = (list: string) =>
    [...list.matchAll(/「([^「」]*)」/g)].map((match) => match[1] as string);
  const control = reason.search(/(?:^|；)控件名含「/);
  const head = control < 0 ? reason : reason.slice(0, control);
  const tail = control < 0 ? "" : reason.slice(control);
  const title = /(?:^|；)窗口标题含((?:「[^「」]*」)+)(?=；|$)/.exec(head);
  const words = /^；?控件名含((?:「[^「」]*」)+)(?=：|；|$)/.exec(tail);
  return {
    self: reason.startsWith(DESKTOP_SELF_WINDOW_REASON),
    title: title ? marked(title[1] as string) : [],
    control: words ? marked(words[1] as string) : [],
    said: head.split("；"),
  };
}

/** A name as a reason shows it: at most `REASON_NAME_MAX` code points, an ellipsis when cut. */
function shownName(name: string): string {
  const chars = Array.from(name);
  return chars.length > REASON_NAME_MAX
    ? `${chars.slice(0, REASON_NAME_MAX).join("")}…`
    : name;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** An abort as the CLI layer reports one; `sent` when something was sent before it. */
function abortError(sent = false): Error & { sent: boolean } {
  const error = new Error("The desktop request was aborted.");
  error.name = "AbortError";
  return Object.assign(error, { sent });
}

/** The one failed focus that says nothing about the window, only that the time was too short. */
function focusNotSettled(error: unknown): boolean {
  return (
    error instanceof AgentDesktopError &&
    error.code === "ACTION_FAILED" &&
    error.delivery === "unknown" &&
    error.message === FOCUS_NOT_SETTLED
  );
}

/**
 * `classifyDesktopKeys`, and on Windows the stricter of it and the same combination with `cmd` read
 * as `win`: agent-desktop sends `cmd` to the Windows key there, so `cmd+r` is `win+r`.
 */
export function classifyKeysOn(
  keys: string,
  platform: DesktopPlatform,
): DesktopKeyClass | undefined {
  const base = classifyDesktopKeys(keys);
  if (!base || platform !== "windows") return base;
  const parts = keys.toLowerCase().split("+");
  const key = parts.pop() as string;
  if (!parts.includes("cmd")) return base;
  const asWin = classifyDesktopKeys(
    [...parts.map((part) => (part === "cmd" ? "win" : part)), key].join("+"),
  );
  if (!asWin || KIND_RANK[asWin.kind] <= KIND_RANK[base.kind]) return base;
  return { kind: asWin.kind, normalized: base.normalized, force: false };
}

/** A normalized combination (`ctrl+alt+shift+cmd+win+key`) in agent-desktop's names. */
export function adCombo(normalized: string): string {
  const parts = normalized.split("+");
  const key = parts.pop() as string;
  return [
    ...parts.map((modifier) => AD_MODIFIER[modifier] ?? modifier),
    AD_KEY[key] ?? key,
  ].join("+");
}

/** `delivered_verified`, or a focus agent-desktop reports done, is verified; anything else is not. */
function deliveryOf(data: unknown): DesktopWriteOutput["delivery"] {
  if (!isNode(data)) return "unverified";
  const disposition = data.disposition;
  if (isNode(disposition) && disposition.delivery === "delivered_verified")
    return "verified";
  const focused = data.focused;
  if (isNode(focused) && focused.is_focused === true) return "verified";
  return "unverified";
}

/**
 * An error agent-desktop does not say was delivered: `not_delivered`, or no disposition at all. Only
 * for the codes that are refused before anything is done (INVALID_ARGS, APP_NOT_FOUND for launch).
 */
function saysNotSent(error: AgentDesktopError): boolean {
  return error.notDelivered || error.delivery === undefined;
}

/**
 * A command that read the typed text on stdin, refused as agent-desktop read its arguments
 * (INVALID_ARGS, final review round 4): the same refusal (its code, whether it was delivered), in our
 * own words instead of its message, which may repeat what it read. Anything else as it is.
 */
function withoutInput(error: unknown): unknown {
  if (!(error instanceof AgentDesktopError) || error.code !== "INVALID_ARGS")
    return error;
  return new AgentDesktopError(
    {
      code: error.code,
      message: DESKTOP_STDIN_INVALID_ARGS,
      ...(error.delivery !== undefined
        ? { disposition: { delivery: error.delivery } }
        : {}),
    },
    error.exitCode,
  );
}

/** Whether a write that failed this way may have changed something. */
function mayHaveChanged(error: unknown): boolean {
  // INVALID_ARGS is agent-desktop refusing its arguments as it parses them, before any action
  // (FACTS, 其它发现: a bare `@e1` ref; plan design decision 1: exit code 2 is an argument error),
  // unless its own disposition says the action may have been delivered.
  if (error instanceof AgentDesktopError)
    return !(
      error.notDelivered ||
      (error.code === "INVALID_ARGS" && saysNotSent(error))
    );
  if (isAbort(error)) return (error as { sent?: boolean }).sent !== false;
  if (error instanceof DesktopHelperError) return error.sent;
  return true;
}

type Target = {
  windowId: string;
  adWindowId: string;
  pid: number;
  adRef?: string;
  control?: DesktopControl;
};

/** A pointer write's places, in the picture and on the screen (a drag's start, then its end). */
type Places = {
  picture: WindowPicture;
  points: DesktopPoint[];
  /** Undefined when the picture does not fit the window's bounds, so nowhere in it can be told. */
  screen: DesktopPoint[] | undefined;
};

function pointOf(value: unknown): DesktopPoint | undefined {
  if (!isNode(value)) return undefined;
  const { x, y } = value;
  return typeof x === "number" &&
    typeof y === "number" &&
    Number.isInteger(x) &&
    Number.isInteger(y)
    ? { x, y }
    : undefined;
}

const xy = (point: DesktopPoint) => `${point.x},${point.y}`;

/** A control named by its ref, as `placeIn` tells one: a wheel over it is judged the same way. */
function placeOfControl(control: DesktopControl | undefined): PlaceFound {
  return { names: [], roles: control ? [control.type] : [] };
}

/**
 * What a pointer write asks about: `found` is what is at its place (a drag's start, then its end), and
 * `seen` what the owner has approved already, from this device's own reason. The words come last, as
 * in every reason (`seenInReason` reads them there).
 */
function pointerFindings(
  action: string,
  found: PlaceFound[],
  words: readonly string[],
  seen: { control: string[]; said: string[] },
): string[] {
  const findings: string[] = [];
  const ask = (reason: string) => {
    if (!seen.said.includes(reason)) findings.push(reason);
  };
  if (action === "desktop.scroll") {
    if (
      found.some((place) => place.roles.some((role) => WHEEL_ROLES.has(role)))
    )
      ask(WHEEL_TURNS_VALUE);
    // Turning a wheel presses nothing: a name, or none, says nothing about it (spec §12).
    return findings;
  }
  if (found.some((place) => !place.control)) ask(PLACE_UNKNOWN);
  const names = found.flatMap((place) => place.names);
  const asked = [
    ...words,
    ...(action === "desktop.drag" ? DESKTOP_BIN_WORDS : []),
  ];
  const hits = asked.filter(
    (word, index) =>
      asked.indexOf(word) === index &&
      !seen.control.includes(word) &&
      names.some((name) => desktopWordHits(name, [word]).length > 0),
  );
  if (hits.length > 0) {
    const name =
      names.find((one) => desktopWordHits(one, hits).length > 0) ?? "";
    findings.push(`控件名含「${hits.join("」「")}」：「${shownName(name)}」`);
  }
  return findings;
}

export function createAgentDesktopWriter(opts: {
  cli: AgentDesktopCli;
  reader: AgentDesktopReader;
  sessions: DesktopSessions;
  control: ControlChannel;
  platform: DesktopPlatform;
  now?: () => number;
  /**
   * Whether a window's process is the product itself or a terminal (final review C1). Always
   * `desktopSelfOrTerminalProcess` in the product; a test of something else may stand in for it.
   */
  selfOrTerminal?: (process: string) => boolean;
}): AgentDesktopWriter {
  const { cli, reader, sessions, control, platform } = opts;
  const now = opts.now ?? Date.now;
  const selfOrTerminal = opts.selfOrTerminal ?? desktopSelfOrTerminalProcess;

  const write: AgentDesktopWriter = async (action, body, signal, context) => {
    const started = now();
    if (!DESKTOP_WRITE_ACTIONS.has(action))
      return fail(desktopMessage("unsupported"));

    // 1. The platform.
    if (platform === "linux") return fail(desktopMessage("read_only_linux"));

    // 2. The session. The coworker is the transport's.
    const token = body.session;
    const botId = text(context?.botId);
    const actorId = text(body.actorId);
    const state = sessions.check(token, botId, actorId);
    if (state === "stopped") return fail(desktopMessage("stopped"));
    if (state === "expired") return fail(desktopMessage("session_expired"));
    if (state !== "ok") return fail(desktopMessage("no_session"));
    // Taken now: a stop of this session aborts this very action.
    const sessionSignal = sessions.signal;
    const approved = body.approved === true;

    const signals = [sessionSignal, signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const runSignal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);
    const run = async (args: string[], o: AdRunOptions = {}) => {
      try {
        return await cli.run(args, {
          ...o,
          ...(runSignal ? { signal: runSignal } : {}),
        });
      } catch (error) {
        throw o.stdin === undefined ? error : withoutInput(error);
      }
    };

    /**
     * `focus`, which brings `window` (as it was listed and checked) to the front, sent once. When
     * agent-desktop had no time to see it there, the device looks for itself (see the top).
     */
    const seenInFront = async (
      window: Node,
      focus: () => Promise<unknown>,
    ): Promise<unknown> => {
      try {
        return await focus();
      } catch (error) {
        if (!focusNotSettled(error)) throw error;
        let focused: Node | undefined;
        for (let look = 0; look < FOCUS_LOOKS; look++) {
          let listed: unknown;
          try {
            listed = await run(["list-windows"]);
          } catch (failed) {
            throw isAbort(failed) ? abortError(true) : error;
          }
          if (
            runSignal?.aborted ||
            sessions.check(token, botId, actorId) !== "ok"
          )
            throw abortError(true);
          focused = (Array.isArray(listed) ? listed : [])
            .filter(isNode)
            .find(
              (entry) =>
                entry.is_focused === true &&
                entry.minimized !== true &&
                SAME_WINDOW.every((key) => entry[key] === window[key]),
            );
          if (!focused) throw error;
        }
        return { focused };
      }
    };

    /**
     * A failure as the owner and the model read it; `changed` once something may have been done,
     * which voids `windowId`'s refs when there is one.
     */
    const failureIn = (
      error: unknown,
      changed: boolean,
      windowId?: string,
      asRead = false,
    ): ActionOutcome => {
      if (changed) {
        if (windowId !== undefined) reader.invalidate(windowId);
        return {
          ok: false,
          error: desktopMessage("outcome_unknown"),
          outcomeUnknown: true,
        };
      }
      if (isAbort(error))
        return fail(
          sessionSignal?.aborted
            ? desktopMessage("stopped")
            : "已在设备上停止。",
        );
      const mapped = (asRead ? toReadError : toWriteError)(error, platform);
      if (mapped instanceof DesktopHelperError) {
        if (mapped.code === "mac_permission")
          control.emit({ event: "permission-needed" });
        return fail(mapped.message);
      }
      return fail(desktopMessage("failed"));
    };

    const succeeded = <T>(output: T): ActionOutcome => {
      sessions.check(token, botId, actorId);
      return { ok: true, output };
    };

    // The writes with no window.
    if (action === "desktop.launch") {
      const app = body.app;
      if (typeof app !== "string" || !DESKTOP_APP_NAME.test(app))
        return fail(desktopMessage("failed", BAD_APP));
      let data: unknown;
      try {
        data = await run(["launch", app]);
      } catch (error) {
        if (
          error instanceof AgentDesktopError &&
          error.code === "APP_NOT_FOUND" &&
          saysNotSent(error)
        )
          return fail(`没有找到这个应用：${app}`);
        return failureIn(error, mayHaveChanged(error));
      }
      return succeeded<DesktopLaunchOutput>({
        app,
        durationMs: Math.max(0, now() - started),
        delivery: deliveryOf(data),
        note: DESKTOP_LAUNCH_NOTE,
      });
    }
    if (action === "desktop.clipboard_read") {
      // Every time, whatever the session: the clipboard often holds a password just copied.
      if (!approved) return needs(CLIPBOARD_READ_REASON);
      let data: unknown;
      try {
        data = await run(["clipboard-get", "--format", "text"]);
      } catch (error) {
        // Reading changes nothing; and it fails as a read does (its wording pinned since Task 24).
        return failureIn(error, false, undefined, true);
      }
      const whole = clipboardTextOf(data);
      if (whole === undefined)
        return fail(desktopMessage("failed", "看不懂剪贴板里的内容"));
      // Cut on a character, never inside one.
      const chars = Array.from(whole);
      const truncated = chars.length > DESKTOP_LIMITS.clipboardReadMaxChars;
      return succeeded<DesktopClipboardReadOutput>({
        text: truncated
          ? chars.slice(0, DESKTOP_LIMITS.clipboardReadMaxChars).join("")
          : whole,
        truncated,
        durationMs: Math.max(0, now() - started),
      });
    }
    if (action === "desktop.clipboard_write") {
      const content = body.text;
      if (typeof content !== "string")
        return fail(desktopMessage("failed", "没有要写入剪贴板的文字"));
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > DESKTOP_LIMITS.textMaxBytes)
        return fail(desktopMessage("failed", "文字太长"));
      try {
        await run(["clipboard-set", "--stdin"], { stdin: content });
      } catch (error) {
        return failureIn(error, mayHaveChanged(error));
      }
      return succeeded<DesktopClipboardWriteOutput>({
        bytes,
        durationMs: Math.max(0, now() - started),
      });
    }

    // 3. The target.
    let target: Target;
    let places: Places | undefined;
    const byRef =
      action === "desktop.click" ||
      action === "desktop.type" ||
      (action === "desktop.scroll" && body.ref !== undefined);
    const byPlace =
      action === "desktop.click_at" ||
      action === "desktop.drag" ||
      (action === "desktop.scroll" && !byRef);
    if (byRef) {
      const resolved = reader.resolveRef(body.ref as string);
      if (resolved === "stale") return fail(desktopMessage("stale"));
      if (resolved === "not_actionable")
        return fail(desktopMessage("not_actionable"));
      const ad = reader.adWindow(resolved.windowId);
      if (!ad) return fail(desktopMessage("stale"));
      target = { ...resolved, pid: ad.pid };
    } else {
      const windowId = text(body.windowId);
      const ad = windowId === "" ? undefined : reader.adWindow(windowId);
      if (!ad) return fail(desktopMessage("no_window"));
      target = { windowId, ...ad };
    }
    const { windowId, adWindowId } = target;
    if (byPlace) {
      if (!picturesHavePlaces(platform))
        return fail(desktopMessage("position_unsupported"));
      const points = (
        action === "desktop.drag" ? [body.from, body.to] : [body]
      ).map(pointOf);
      const picture = reader.picture?.(windowId, text(body.snapshotId));
      if (!picture) return fail(desktopMessage("stale_picture"));
      const told: DesktopPoint[] = [];
      for (const point of points) {
        const { width, height } = picture;
        if (!point || !inside({ x: 0, y: 0, width, height }, point))
          return fail(desktopMessage("failed", BAD_PLACE));
        told.push(point);
      }
      const screen = told.flatMap((point) => screenPoint(picture, point) ?? []);
      places = {
        picture,
        points: told,
        screen: screen.length === told.length ? screen : undefined,
      };
    }

    // 4. What no approval allows.
    let typed = "";
    let mode: "replace" | "append" = "replace";
    let keys: DesktopKeyClass | undefined;
    if (action === "desktop.type") {
      if (target.control?.password)
        return fail(desktopMessage("password_field"));
      if (typeof body.text !== "string")
        return fail(desktopMessage("failed", "没有要输入的文字"));
      if (body.mode !== "replace" && body.mode !== "append")
        return fail(desktopMessage("failed", "输入方式不对"));
      typed = body.text;
      mode = body.mode;
      if (Buffer.byteLength(typed, "utf8") > DESKTOP_LIMITS.textMaxBytes)
        return fail(desktopMessage("failed", "文字太长"));
    }
    let scroll:
      | { direction: DesktopScrollDirection; amount: number }
      | undefined;
    if (action === "desktop.scroll") {
      const direction = DESKTOP_SCROLL_DIRECTIONS.find(
        (one) => one === body.direction,
      );
      const { amount } = body;
      if (
        !direction ||
        typeof amount !== "number" ||
        !Number.isInteger(amount) ||
        amount < 1 ||
        amount > DESKTOP_LIMITS.scrollMax
      )
        return fail(desktopMessage("failed", "滚动的方向或格数不对"));
      scroll = { direction, amount };
    }
    if (
      action === "desktop.click_at" &&
      ((body.button !== "left" && body.button !== "right") ||
        (body.count !== 1 && body.count !== 2))
    )
      return fail(desktopMessage("failed", "点击方式不对"));
    const keysText = text(body.keys);
    if (action === "desktop.key") {
      keys = classifyKeysOn(keysText, platform);
      if (!keys) return fail(desktopMessage("failed", "按键格式不对"));
      if (keys.kind === "system")
        return fail(desktopMessage("system_keys", keysText));
    }

    /** A failure as the owner and the model read it; `changed` once something may have been done. */
    const failure = (error: unknown, changed: boolean): ActionOutcome =>
      failureIn(error, changed, windowId);

    /*
     * The owner answers a card in another window, often on this very computer, and that puts it in
     * front. Approved, the window the card named is brought back before anything is looked at, or the
     * approval would be spent on `not_foreground` every time. Whatever comes of it, step 5 looks.
     */
    if (approved && (places?.screen || action === "desktop.key"))
      try {
        const listed = await run(["list-windows"]);
        const named = (Array.isArray(listed) ? listed : [])
          .filter(isNode)
          .find((entry) => entry.id === adWindowId && entry.pid === target.pid);
        // Only as the owner saw it: a chat window that has gone on to another chat meanwhile is not
        // what was approved. A place is held to its picture's title, which step 5 checks whole.
        const same = places
          ? text(named?.title) === places.picture.title
          : clip(text(named?.title), DESKTOP_LIMITS.titleMax) ===
            body.approvedTitle;
        if (named && named.is_focused !== true && same)
          await seenInFront(named, () =>
            run(["focus-window", "--window-id", adWindowId]),
          );
      } catch (error) {
        return failure(error, false);
      }

    // What is at each place, read before the window is looked at, so that look is the later one.
    let found: PlaceFound[] = [];
    const onScreen = places?.screen ?? [];
    /** A click or a drag: whether the picture still shows what is there. */
    let samePicture = true;
    if (places?.screen) {
      let tree: unknown;
      try {
        tree = await run(
          [
            "snapshot",
            "--window-id",
            adWindowId,
            "--include-bounds",
            "--max-depth",
            String(DESKTOP_LIMITS.pointTreeMaxDepth),
            "--timeout-ms",
            String(DESKTOP_LIMITS.adSnapshotTimeoutMs),
          ],
          { timeoutMs: DESKTOP_LIMITS.adCommandTimeoutMs },
        );
        if (action !== "desktop.scroll") {
          const shot = await run(["screenshot", "--window-id", adWindowId]);
          const { picture, points } = places;
          samePicture = samePlaces(
            picture.png,
            new Uint8Array(
              Buffer.from(isNode(shot) ? text(shot.data) : "", "base64"),
            ),
            points.map((point) => takenPoint(picture, point)),
          );
        }
      } catch (error) {
        return failureIn(error, false, windowId, true);
      }
      found = onScreen.map((point) => placeIn(tree, point));
    }

    // 5. The window as it is now.
    let live: Node | undefined;
    /** The windows listed before it: in front of it. */
    let above: Node[] = [];
    try {
      const listed = await run(["list-windows"]);
      const windows = (Array.isArray(listed) ? listed : []).filter(isNode);
      const at = windows.findIndex(
        (entry) => entry.id === adWindowId && entry.pid === target.pid,
      );
      live = windows[at];
      above = windows.slice(0, Math.max(at, 0));
    } catch (error) {
      // Listing changes nothing.
      return failure(error, false);
    }
    if (!live) return fail(desktopMessage("no_window"));
    const liveTitle = text(live.title);
    const title = clip(liveTitle, DESKTOP_LIMITS.titleMax);
    // The product's own names (C1), from the server's brand, count as window words too.
    const selfWords = strings(body.selfWindowWords);
    const titleWords = desktopWindowWordHits(liveTitle, selfWords);
    const titleWord = titleWords[0];
    // The product itself or a terminal (C1), by its process or by its title.
    const selfWindow =
      selfOrTerminal(text(live.app_name)) ||
      titleWords.some((word) => !DESKTOP_WINDOW_WORDS.includes(word));
    const approvedTitle =
      typeof body.approvedTitle === "string" ? body.approvedTitle : undefined;
    // The device's own reason the owner approved, read by its words, title and control apart.
    // One reason, or (round 3) a list of them: each read on its own, what they say together.
    const reasonSeen = (
      typeof body.approvedReason === "string"
        ? [body.approvedReason]
        : strings(body.approvedReason)
    )
      .map(seenInReason)
      .reduce(
        (all, one) => ({
          self: all.self || one.self,
          title: [...all.title, ...one.title],
          control: [...all.control, ...one.control],
          said: [...all.said, ...one.said],
        }),
        {
          self: false,
          title: [] as string[],
          control: [] as string[],
          said: [] as string[],
        },
      );
    /*
     * I1 checks a name the card showed, and the process it showed, only when the server says which
     * (null: none). A server from before says nothing, and could not ask again after an approval:
     * the device then checks as it did, rather than refusing every such approved write.
     */
    const namesShown = "approvedControlName" in body;
    const approvedControlName =
      typeof body.approvedControlName === "string"
        ? body.approvedControlName
        : "";
    const processShown = "approvedProcess" in body;
    const approvedProcess =
      typeof body.approvedProcess === "string" ? body.approvedProcess : "";
    const liveProcess = text(live.app_name);
    const words = desktopActionWordsOf(strings(body.actionWords));
    const allWords = [...words, ...DESKTOP_APPROVAL_WORDS];
    // The whole name: the one shown is cut to `nameMax`, and a word past that must not go unseen.
    const name =
      action === "desktop.click"
        ? (reader.fullName?.(body.ref as string) ?? target.control?.name ?? "")
        : "";
    // Compared whole: a word added past the `titleMax` characters shown still changes the title.
    // A stand-in reader without whole titles falls back to the cut ones.
    const readFull = reader.readFullTitle?.(windowId);
    const readTitle = reader.readTitle?.(windowId);
    const changedSinceRead =
      readFull !== undefined
        ? readFull !== liveTitle
        : readTitle !== undefined && readTitle !== title;
    // Approved or not: a title that is sensitive now (judged whole) and is not the one that was read,
    // or not the one approved (as shown, cut the same way).
    if (
      titleWord !== undefined &&
      (changedSinceRead ||
        (approvedTitle !== undefined && approvedTitle !== title))
    )
      return needs(`窗口标题刚刚变成含「${titleWord}」，请重新列出窗口`);
    /*
     * Every finding at once (round 2, Minor-1), approved or not, in one order: the product's own
     * window or a terminal, the window's words, the rest, and the control's words last (on the
     * approved path with its whole name, the only free text in a reason).
     */
    const findings: string[] = [];
    if (approved) {
      /*
       * I1: approved for what the owner saw. The product's own window or a terminal the card did
       * not show (round 2, Important-2), a window word in the whole title, or an action word in the
       * whole name, that was not on the card (the title, the process, the control's name, or the
       * device's own reason approved) is asked about.
       */
      if (
        processShown &&
        selfOrTerminal(liveProcess) &&
        !selfOrTerminal(approvedProcess) &&
        !reasonSeen.self
      )
        findings.push(DESKTOP_SELF_WINDOW_REASON);
      const titleSeen = [
        ...desktopWindowWordHits(approvedTitle ?? "", selfWords),
        ...reasonSeen.title,
      ];
      const unseenTitle =
        approvedTitle === undefined
          ? []
          : titleWords.filter(
              (word) =>
                !titleSeen.includes(word) &&
                // The product's own names are what the reason for its own window says.
                !(reasonSeen.self && !DESKTOP_WINDOW_WORDS.includes(word)),
            );
      if (unseenTitle.length > 0)
        findings.push(`窗口标题含「${unseenTitle.join("」「")}」`);
      const nameSeen = [
        ...desktopWordHits(approvedControlName, allWords),
        ...reasonSeen.control,
      ];
      const unseenName = namesShown
        ? desktopWordHits(name, allWords).filter(
            (word) => !nameSeen.includes(word),
          )
        : [];
      if (unseenName.length > 0)
        findings.push(
          `控件名含「${unseenName.join("」「")}」：「${shownName(name)}」`,
        );
    } else {
      if (liveTitle.trim() === "") findings.push("没能确认窗口的标题");
      // C1: the product's own window or a terminal, every time.
      if (selfWindow) findings.push(DESKTOP_SELF_WINDOW_REASON);
      const sensitive = titleWords.filter((word) =>
        DESKTOP_WINDOW_WORDS.includes(word),
      );
      if (sensitive.length > 0)
        findings.push(`窗口标题含「${sensitive.join("」「")}」`);
      if (keys?.kind === "submit")
        findings.push(`按 ${keysText} 可能会把内容提交或发送出去`);
      if (keys?.kind === "close") findings.push(`按 ${keysText} 会关闭程序`);
      if (keys?.kind === "delete")
        findings.push(`按 ${keysText} 可能会直接删除文件或内容`);
      // Tab to a button and Space presses it: as good as an unasked click (round 1). On Windows and
      // Linux, Alt with a letter presses the button it names (I3).
      if (action === "desktop.key" && desktopActivationKey(keysText, platform))
        findings.push("这个按键可能会按下当前选中的按钮，需要你先确认");
      if (action === "desktop.type") {
        const role = target.control?.type ?? "";
        if (!DESKTOP_TEXT_ROLES.has(role))
          findings.push("目标不是输入框，需要你先确认");
        // FACTS (b) and round 1: a textarea, or a textfield inside a scrollarea, is multi-line.
        const multiline =
          role === "textarea" ||
          (role === "textfield" && target.control?.singleLine !== true);
        const newline = !multiline && /[\r\n]/.test(typed);
        if (newline) findings.push("往单行输入框里输入带换行的文字");
        // A new line already named is not named again as a control character.
        if (desktopTextNeedsApproval(typed, multiline || newline))
          findings.push("输入的文字含控制字符或特殊的换行符");
      }
      if (action === "desktop.click") {
        // A control with no name cannot be told apart from any other (round 1).
        if (name.trim() === "") findings.push("没能确认要操作的控件");
        const hits = [
          ...desktopWordHits(name, words),
          ...desktopWordHits(name, DESKTOP_APPROVAL_WORDS),
        ].filter((word, index, all) => all.indexOf(word) === index);
        if (hits.length > 0) findings.push(`控件名含「${hits.join("」「")}」`);
      }
    }
    if (places) {
      // None of these can be approved, so they are said before anything is asked.
      if (
        !sameRect(boundsOf(live.bounds), places.picture.bounds) ||
        liveTitle !== places.picture.title ||
        !samePicture
      )
        return fail(desktopMessage("stale_picture"));
      if (!places.screen) return fail(desktopMessage("position_unsupported"));
      if (live.is_focused !== true)
        return fail(desktopMessage("not_foreground"));
      const over = above
        .filter((entry) => entry.minimized !== true)
        .map((entry) => boundsOf(entry.bounds));
      if (
        onScreen.some((point) =>
          over.some((rect) => rect !== undefined && inside(rect, point)),
        )
      )
        return fail(desktopMessage("covered"));
    }
    if (places || action === "desktop.scroll")
      findings.push(
        ...pointerFindings(
          action,
          places ? found : [placeOfControl(target.control)],
          allWords,
          approved ? reasonSeen : { control: [], said: [] },
        ),
      );
    if (findings.length > 0) return needs(findings.join("；"));
    // A key press goes to the window in front, and only there.
    if (action === "desktop.key" && live.is_focused !== true)
      return fail(
        // Left behind because it is not what the card showed: only a new list puts that right.
        approved && title !== body.approvedTitle
          ? desktopMessage("failed", TITLE_CHANGED)
          : desktopMessage("not_foreground"),
      );

    // 6. The action.
    let physical = false;
    /** Something on the screen may have changed already (`clear` succeeded). */
    let partial = false;
    /** Headless; `FALL_BACK` when agent-desktop says that route is unavailable and was not delivered. */
    const semantic = async (args: string[], stdin?: string) => {
      try {
        return await run(args, stdin === undefined ? {} : { stdin });
      } catch (error) {
        if (
          error instanceof AgentDesktopError &&
          error.notDelivered &&
          HEADED_FALLBACK.has(error.code)
        )
          return FALL_BACK;
        throw error;
      }
    };
    /** A real pointer, with the device's mouse check paused around it. */
    const headed = (args: string[], stdin?: string, whole = false) => {
      // Stopped while the headless attempt ran: no pause is announced and nothing physical runs.
      if (runSignal?.aborted) return Promise.reject(abortError());
      physical = true;
      return control.headed(() =>
        run(args, {
          headed: true,
          ...(whole ? { whole } : {}),
          ...(stdin === undefined ? {} : { stdin }),
        }),
      );
    };

    const adRef = target.adRef as string;
    // I2: only a real keyboard is left, and on it a new line is Enter.
    const keyboardNewline = !approved && /[\r\n]/.test(typed);
    let data: unknown;
    try {
      switch (action) {
        case "desktop.click":
          data = await semantic(["click", adRef]);
          if (data === FALL_BACK) data = await headed(["click", adRef]);
          break;
        case "desktop.type":
          if (mode === "replace") {
            data = await semantic(["set-value", adRef, "--stdin"], typed);
            if (data === FALL_BACK) {
              // Asked before the box is cleared: nothing has changed yet.
              if (keyboardNewline) return needs(HEADED_NEWLINE_REASON);
              await run(["clear", adRef]);
              partial = true;
              data = await headed(["type", adRef, "--stdin"], typed);
            }
          } else {
            data = await semantic(["type", adRef, "--stdin"], typed);
            if (data === FALL_BACK) {
              if (keyboardNewline) return needs(HEADED_NEWLINE_REASON);
              data = await headed(["type", adRef, "--stdin"], typed);
            }
          }
          break;
        case "desktop.click_at":
          data = await headed([
            "mouse-click",
            `--xy=${xy(onScreen[0] as DesktopPoint)}`,
            "--button",
            body.button as string,
            "--count",
            String(body.count),
          ]);
          break;
        case "desktop.drag": {
          const [from, to] = onScreen as [DesktopPoint, DesktopPoint];
          data = await headed(
            [
              "drag",
              `--from-xy=${xy(from)}`,
              `--to-xy=${xy(to)}`,
              "--duration",
              String(DRAG_MS),
              "--timeout-ms",
              String(DRAG_BUDGET_MS),
            ],
            undefined,
            true,
          );
          break;
        }
        case "desktop.scroll": {
          const { direction, amount } = scroll as NonNullable<typeof scroll>;
          if (places) {
            const { x, y } = onScreen[0] as DesktopPoint;
            // Up and right are positive.
            const lines =
              direction === "up" || direction === "right" ? amount : -amount;
            const axis =
              direction === "up" || direction === "down" ? "dy" : "dx";
            data = await headed([
              "mouse-wheel",
              `--x=${x}`,
              `--y=${y}`,
              `--${axis}=${lines}`,
            ]);
            break;
          }
          const args = [
            "scroll",
            adRef,
            "--direction",
            direction,
            "--amount",
            String(amount),
          ];
          data = await semantic(args);
          if (data === FALL_BACK) data = await headed(args);
          break;
        }
        case "desktop.key": {
          const combo = keys as DesktopKeyClass;
          // Real keyboard input, but no pointer: the mouse check stays on.
          physical = true;
          data = await run(
            ["press", adCombo(combo.normalized), "--window-id", adWindowId],
            combo.force && approved ? { force: true } : {},
          );
          break;
        }
        default: {
          // desktop.focus. FACTS (d): headless works; `--headed` only if it is ever refused.
          const args = ["focus-window", "--window-id", adWindowId];
          data = await seenInFront(live, async () => {
            const done = await semantic(args);
            return done === FALL_BACK ? headed(args) : done;
          });
        }
      }
    } catch (error) {
      return failure(error, partial || mayHaveChanged(error));
    }

    reader.invalidate(windowId);
    sessions.check(token, botId, actorId);
    const output: DesktopWriteOutput = {
      physical,
      durationMs: Math.max(0, now() - started),
      delivery: deliveryOf(data),
      window: {
        windowId,
        title,
        process: clip(live.app_name, DESKTOP_LIMITS.titleMax),
      },
      ...(target.control && action !== "desktop.focus"
        ? {
            control: { type: target.control.type, name: target.control.name },
          }
        : {}),
      // What a click or a wheel by place landed on, when it could be told.
      ...(found.length === 1 && found[0]?.control
        ? {
            control: {
              type: found[0].control.type,
              name: clip(found[0].control.name, DESKTOP_LIMITS.nameMax),
            },
          }
        : {}),
      note: DESKTOP_WRITE_NOTE,
    };
    return { ok: true, output };
  };

  /**
   * ONE WRITE AT A TIME, from resolving its ref to voiding the refs afterwards. The CLI queue only
   * keeps commands from overlapping; without this, two writes on one snapshot would both resolve
   * their target before either ran, and the second would act on a window the first just changed.
   */
  let tail: Promise<void> = Promise.resolve();
  return async (action, body, signal, context) => {
    const prev = tail;
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The next write waits for the one before this and for this one, even if this one gives up.
    tail = prev.then(() => mine);
    try {
      const sessionSignal = sessions.signal;
      const signals = [signal, sessionSignal].filter(
        (s): s is AbortSignal => s !== undefined,
      );
      if (!(await turn(prev, signals)))
        // Stopped while waiting: nothing was resolved, checked or sent.
        return fail(
          sessionSignal?.aborted
            ? desktopMessage("stopped")
            : "已在设备上停止。",
        );
      return await write(action, body, signal, context);
    } finally {
      release();
    }
  };
}

/** Waits for `prev`; false as soon as any of `signals` aborts (or already has). */
function turn(prev: Promise<void>, signals: AbortSignal[]): Promise<boolean> {
  if (signals.some((s) => s.aborted)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      for (const s of signals) s.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => done(false);
    for (const s of signals)
      s.addEventListener("abort", onAbort, { once: true });
    void prev.then(() => done(true));
  });
}
