import { describe, expect, test } from "bun:test";
import { readOpening } from "../../scripts/ci/desktop-probe-opening";
import { desktopMessage } from "../../shared/desktop-control";
import { toReadError } from "../src/desktop/ad-read";
import { AgentDesktopError } from "../src/desktop/agent-desktop";

/** What the runner reports when agent-desktop answers with this code, in its own words. */
const answered = (code: string, message: string) => ({
  ok: false,
  error: toReadError(new AgentDesktopError({ code, message }, 1), "macos")
    .message,
});
const TIMED_OUT = answered("TIMEOUT", "Operation exceeded its deadline");
const UNRESPONSIVE = answered("APP_UNRESPONSIVE", "The window list changed");
const snapshot = (value: string) => ({
  ok: true,
  output: { elements: [{ ref: "a-1:0", value }] },
});
const withText = (read: { elements: { value?: string }[] }) =>
  read.elements.some((element) => element.value === "文字");

/** Answers in order, and then the last one for ever. */
function machine(...answers: { ok: boolean }[]) {
  const sent: Record<string, unknown>[] = [];
  const run = async (_action: string, body: Record<string, unknown>) => {
    sent.push(body);
    return answers[Math.min(sent.length, answers.length) - 1]!;
  };
  return { run, sent };
}
const QUICK = { waitMs: 5_000, pauseMs: 1 };

describe("the desktop probe reading an editor that is still opening", () => {
  test("the runner's words for the failure on macos-latest are the ones it was seen with", () => {
    expect(TIMED_OUT.error).toBe(
      "桌面操作没有成功：TIMEOUT：Operation exceeded its deadline",
    );
  });

  test("a read given up early or under a changing window list is sent again", async () => {
    const { run, sent } = machine(
      TIMED_OUT,
      UNRESPONSIVE,
      snapshot(""),
      TIMED_OUT,
      snapshot("文字"),
    );
    const read = await readOpening(run, { windowId: "w" }, withText, QUICK);
    expect(read).toEqual(snapshot("文字"));
    expect(sent).toEqual(Array(5).fill({ windowId: "w" }));
  });

  test("a window that never answers fails with what it said, after a bounded wait", async () => {
    const { run, sent } = machine(TIMED_OUT);
    const read = await readOpening(run, {}, withText, {
      waitMs: 60,
      pauseMs: 10,
    });
    expect(read).toEqual(TIMED_OUT);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThanOrEqual(10);
  });

  test("text that never shows goes back as it was read", async () => {
    const { run } = machine(snapshot("别的"));
    expect(
      await readOpening(run, {}, withText, { waitMs: 30, pauseMs: 10 }),
    ).toEqual(snapshot("别的"));
  });

  test("a read that used up the whole wait is not sent again", async () => {
    let sent = 0;
    const read = await readOpening(
      async () => {
        sent++;
        await Bun.sleep(40);
        return TIMED_OUT;
      },
      {},
      withText,
      { waitMs: 20, pauseMs: 1 },
    );
    expect(read).toEqual(TIMED_OUT);
    expect(sent).toBe(1);
  });

  test("any other failure is final at once", async () => {
    for (const failure of [
      answered("INTERNAL", "a TIMEOUT somewhere in the message"),
      answered("PERM_DENIED", "not granted"),
      answered("WINDOW_NOT_FOUND", "gone"),
      // The runner's own limit, after which the command was killed.
      { ok: false, error: desktopMessage("timeout", "20") },
    ]) {
      const { run, sent } = machine(failure, snapshot("文字"));
      expect(await readOpening(run, {}, withText, QUICK)).toEqual(failure);
      expect(sent.length).toBe(1);
    }
  });
});
