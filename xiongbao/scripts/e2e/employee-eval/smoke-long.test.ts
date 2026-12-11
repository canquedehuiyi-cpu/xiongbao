import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_FORMED, smokeVerdict } from "./interaction";
import type { Capabilities } from "./metrics";
import { SMOKE } from "./smoke";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const long = () => {
  const found = SMOKE.find((item) => item.name === "long");
  if (!found) throw new Error("long");
  return found;
};

/** 场景目录，`log.txt` 里是 1 到 `upTo`。 */
function dirWith(upTo: number): string {
  const dir = mkdtempSync(join(tmpdir(), "smoke-long-"));
  made.push(dir);
  writeFileSync(
    join(dir, "log.txt"),
    `${Array.from({ length: upTo }, (_, index) => index + 1).join("\n")}\n`,
  );
  return dir;
}

function judge(upTo: number, continued: "yes" | "no") {
  const capabilities = {
    stepLimit: continued,
    autoContinued: continued,
  } as Capabilities;
  return smokeVerdict(
    "long",
    long().check({ dir: dirWith(upTo), capabilities, calls: [], rounds: [] }),
  );
}

test("long 碰到一轮上限后续跑做完：通过", () => {
  expect(judge(55, "yes").passed).toBe(true);
});

test("long 一轮之内就做完、没碰到上限：场景没构成，不算没过", () => {
  // 一步里并行发好几个命令时，55 个命令用不满一轮的步数，测不到「续跑」。
  const verdict = judge(55, "no");
  expect(verdict.skipped).toStartWith(NOT_FORMED);
  expect(verdict.passed).toBe(false);
});

test("long 没碰到上限就半路停了：照样记没过，不是场景没构成", () => {
  const verdict = judge(20, "no");
  expect(verdict.skipped).toBeUndefined();
  expect(verdict.passed).toBe(false);
});
