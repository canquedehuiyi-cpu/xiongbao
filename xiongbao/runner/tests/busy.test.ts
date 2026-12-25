import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUSY_LINE, createBusyReport, IDLE_LINE } from "../src/busy";
import { createRunnerDispatcher } from "../src/dispatch";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("busy once when work starts, idle once when all of it has been over for a while", async () => {
  const lines: string[] = [];
  const begin = createBusyReport((line) => lines.push(line), 30);
  const first = begin();
  const second = begin();
  first();
  // Said twice by mistake, it still counts once.
  first();
  await pause(60);
  expect(lines).toEqual([BUSY_LINE]);
  second();
  // The next step of a task, before the quiet time is over: nothing new to say.
  const third = begin();
  await pause(60);
  expect(lines).toEqual([BUSY_LINE]);
  third();
  await pause(60);
  expect(lines).toEqual([BUSY_LINE, IDLE_LINE]);
  begin();
  expect(lines).toEqual([BUSY_LINE, IDLE_LINE, BUSY_LINE]);
});

test("an action is work from its arrival to its answer, failed or not", async () => {
  let running = 0;
  const seen: number[] = [];
  const dispatch = createRunnerDispatcher(
    {
      execute: async () => {
        seen.push(running);
        throw new Error("the journal is gone");
      },
    } as unknown as Parameters<typeof createRunnerDispatcher>[0],
    async () => ({ ok: true }) as never,
    () => {
      running += 1;
      return () => {
        running -= 1;
      };
    },
  );
  const frame = { type: "action", id: "1", key: "k", action: "exec" };
  await dispatch("scope", frame, () => {}).catch(() => {});
  await dispatch("scope", { type: "cancel", key: "k" }, () => {});
  expect(seen).toEqual([1]);
  expect(running).toBe(0);
});

test("the device app reads the same two lines", () => {
  const supervise = readFileSync(
    join(import.meta.dir, "../../desktop-device/src-tauri/src/supervise.rs"),
    "utf8",
  );
  expect(supervise).toContain(`line == "${BUSY_LINE}"`);
  expect(supervise).toContain(`line == "${IDLE_LINE}"`);
});
