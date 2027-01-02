import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceFiles, stripComments } from "./support/source-scan";

/**
 * Whatever stands in for the store or the channel of a runner's socket says all of it.
 *
 * `runnerMessage` was once given `{ flush: async () => undefined } as never`. A cast to `never` fits
 * every parameter, so when the socket asked the channel for one thing more the type check stayed green
 * and only the run told (2026-12-26). `RunnerStore` and `RunnerChannel` name just what is asked, so
 * there is nothing left to cast for; this reads the tests and refuses one that does.
 */
const HANDLERS = /\brunner(?:Open|Message|Close)\(/g;
const CAST = /\bas\s+(?:never|any|unknown)\b/;

/** From an opening bracket to its closing one, both included. */
function bracketed(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if ("([{".includes(text[at] as string)) depth += 1;
    if (")]}".includes(text[at] as string) && --depth === 0)
      return text.slice(open, at + 1);
  }
  return text.slice(open);
}

/** The arguments of a call, each on its own. */
function argumentsOf(call: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let from = 1;
  for (let at = 1; at < call.length; at += 1) {
    const char = call[at] as string;
    if ("([{".includes(char)) depth += 1;
    const last = at === call.length - 1;
    if (last || (char === "," && depth === 0)) {
      found.push(call.slice(from, at).trim());
      from = at + 1;
    }
    if (")]}".includes(char)) depth -= 1;
  }
  return found.filter(Boolean);
}

/** Each stand-in that was cast, handed over directly or under a name declared in the same file. */
function castStandIns(dir: string): string[] {
  const found = new Set<string>();
  for (const file of sourceFiles(dir, [".test.ts", ".test.tsx"])) {
    // This file, which holds the shape as text.
    if (file === import.meta.path) continue;
    const text = stripComments(readFileSync(file, "utf8"));
    for (const call of text.matchAll(HANDLERS)) {
      const open = call.index + call[0].length - 1;
      for (const handed of argumentsOf(bracketed(text, open)).slice(0, 3)) {
        if (CAST.test(handed)) found.add(`${file}: ${handed.slice(0, 60)}`);
        if (!/^\w+$/.test(handed)) continue;
        for (const declared of text.matchAll(
          new RegExp(`\\b(?:const|let) ${handed}\\b[^=;]*= *([{])`, "g"),
        )) {
          const at = declared.index + declared[0].length - 1;
          const value = bracketed(text, at);
          const after = text.slice(at + value.length, at + value.length + 40);
          if (/^\s*as\s+(?:never|any|unknown)\b/.test(after))
            found.add(`${file}: ${handed}`);
        }
      }
    }
  }
  return [...found];
}

const fixture = mkdtempSync(join(tmpdir(), "runner-stubs-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

test("no test hands a runner's socket a stand-in the type check cannot see", () => {
  expect(castStandIns(import.meta.dir)).toEqual([]);
});

test("the reading finds a cast handed over directly and one under a name", () => {
  writeFileSync(
    join(fixture, "planted.test.ts"),
    `const store = {
  isCurrent: async () => true,
} as unknown as DeviceStore;
const whole: RunnerStore = { isCurrent, heartbeat };
await runnerMessage(ws, store, { flush: async () => undefined } as never, "{}");
await runnerOpen(ws, whole, createDeviceChannel());
runnerClose(ws as never, channel);
`,
  );
  expect(castStandIns(fixture).map((line) => line.split(": ").at(-1))).toEqual([
    "store",
    "async () => undefined } as never",
    "ws as never",
  ]);
});
