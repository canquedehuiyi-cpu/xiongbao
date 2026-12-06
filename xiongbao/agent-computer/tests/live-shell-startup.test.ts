import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBash, startupFile } from "../src/live-shell";
import { MARK_OSC } from "../src/shell-marks";

/**
 * The live shell's startup file, run the way bash runs it before every prompt (v0.2.21 验收第 09 条，用例 18、53).
 *
 * The prompt hook reads this turn's id from a file the computer writes. When that file cannot be opened
 * (gone, or not the shell's user's to read), the hook used to print bash's own complaint onto the
 * terminal before every prompt: its `2>/dev/null` came after the `<`, and bash opens redirections left
 * to right, so the failed open was reported before stderr was sent anywhere. The mark itself still has
 * to arrive, with no turn in it.
 */
test("a turn file the shell cannot open prints nothing, and the prompt mark still arrives", () => {
  const scratch = mkdtempSync(join(tmpdir(), "live-shell-startup-"));
  try {
    const rc = join(scratch, "rc");
    writeFileSync(rc, startupFile(join(scratch, "no-such-turn")));
    const ran = Bun.spawnSync([
      findBash(),
      "--noprofile",
      "--norc",
      "-c",
      `source '${rc}'; (exit 4); __xiongbao_prompt`,
    ]);
    expect(ran.stderr.toString()).toBe("");
    expect(ran.stdout.toString()).toBe(`\x1b]${MARK_OSC};D;;4\x07`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * An employee with its own Linux user: the terminal is a bash the root helper starts as that user, only
 * ever watched and typed into by a person (the employee's commands go through the helper's `run`). It
 * has no turn to read, and the computer's private directory is not that user's to open, so its startup
 * file does not name one.
 */
test("a startup file without a turn file names none and still marks each prompt", () => {
  const text = startupFile(null);
  expect(text).not.toContain("read -r turn");
  expect(text).not.toContain(".xiongbao-shell-");
  const scratch = mkdtempSync(join(tmpdir(), "live-shell-startup-"));
  try {
    const rc = join(scratch, "rc");
    writeFileSync(rc, text);
    const ran = Bun.spawnSync([
      findBash(),
      "--noprofile",
      "--norc",
      "-c",
      `source '${rc}'; (exit 2); __xiongbao_prompt`,
    ]);
    expect(ran.stderr.toString()).toBe("");
    expect(ran.stdout.toString()).toBe(`\x1b]${MARK_OSC};D;;2\x07`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
