import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { workItems } from "../src/db/schema";
import {
  createDeviceChannel,
  DeviceActionError,
  DeviceOfflineError,
} from "../src/devices/channel";
import {
  createDeviceQueue,
  DEVICE_BUSY,
  DEVICE_PAUSED,
  DEVICE_STOPPED,
} from "../src/devices/queue";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Only an action whose outcome is truly not known pauses a device.
 *
 * A device that answered "that failed" — a read of a file that is not there, a folder it does not
 * have — said what happened: nothing was left half-done for its owner to check. Recording that as
 * "outcome unknown" paused the whole machine for every one of the owner's Bots until somebody
 * resumed it in Settings, over a missing file. An answer marked `outcomeUnknown`, a timeout and a
 * connection lost mid-action still pause it, and so does any failure nobody classified.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const tenant = `df-${randomUUID().slice(0, 8)}`;

type Answer =
  | { ok: true; output: unknown }
  | { ok: false; error: string; outcomeUnknown?: boolean }
  | "silent";

/** A machine on a fresh device id, answering each action the way `answer` says. */
function machine(answer: (action: string) => Answer) {
  const target = {
    tenantId: tenant,
    deviceId: `pc-${randomUUID().slice(0, 8)}`,
  };
  const channel = createDeviceChannel({ queue });
  const sent: string[] = [];
  const connectionId = channel.attach(target, {
    send(value: string) {
      const frame = JSON.parse(value) as Record<string, unknown>;
      if (frame.type !== "action" || typeof frame.id !== "string") return;
      const action = String(frame.action);
      sent.push(action);
      const reply = answer(action);
      if (reply === "silent") return;
      queueMicrotask(() =>
        channel.settle(target, { type: "result", id: frame.id, ...reply }),
      );
    },
  });
  return { target, channel, sent, connectionId };
}

afterAll(async () => {
  await runAsTenant(tenant, () =>
    database
      .delete(workItems)
      .where(like(workItems.kind, `runner.action/${tenant}/%`)),
  );
  await database.$client.end({ timeout: 5 });
});

test("a failure the device reported is a failure: the device is not paused and takes the next action", async () => {
  const { target, channel, sent } = machine((action) =>
    action === "files.read"
      ? {
          ok: false,
          error: "ENOENT: no such file or directory, open 'notes.md'",
        }
      : { ok: true, output: { entries: [] } },
  );

  const read = channel.dispatch(
    target,
    "files.read",
    { path: "notes.md" },
    undefined,
    "r-1",
  );
  await expect(read).rejects.toBeInstanceOf(DeviceActionError);
  await expect(read).rejects.toMatchObject({ outcomeUnknown: false });

  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.receipt(target, "r-1")).toMatchObject({ state: "failed" });

  expect(
    await channel.dispatch<{ entries: unknown[] }>(
      target,
      "files.list",
      { path: "." },
      undefined,
      "l-1",
    ),
  ).toEqual({ entries: [] });
  expect(sent).toEqual(["files.read", "files.list"]);
});

test("an action being sent now is not taken by the backlog drain that a connect starts", async () => {
  /*
   * Connecting starts a drain of what waited (`attach` → `flush` → `drain`), and a live call writes
   * its action into the same queue before it claims it. The drain used to take it in between, run it
   * as backlog, and conclude any failure as "outcome unknown" — pausing the device over a missing
   * file, the very thing the tests above say does not happen. Raced here on purpose, ten times: the
   * live call and a drain started at the same moment.
   */
  for (let round = 0; round < 10; round += 1) {
    const { target, channel, sent } = machine(() => ({
      ok: false,
      error: "ENOENT: no such file or directory",
    }));
    const live = channel.dispatch(
      target,
      "files.read",
      { path: "gone.md" },
      undefined,
      `race-${round}`,
    );
    const [answer] = await Promise.allSettled([live, channel.flush(target)]);
    expect(answer.status).toBe("rejected");
    expect(await queue.uncertain(target)).toBe(0);
    expect(await queue.receipt(target, `race-${round}`)).toMatchObject({
      state: "failed",
    });
    expect(sent).toEqual(["files.read"]);
  }
});

test("the same failed action asked again is not sent again and says it failed", async () => {
  const { target, channel, sent } = machine(() => ({
    ok: false,
    error: "ENOENT: no such file or directory",
  }));
  await expect(
    channel.dispatch(
      target,
      "files.read",
      { path: "gone.md" },
      undefined,
      "r-2",
    ),
  ).rejects.toMatchObject({ outcomeUnknown: false });
  await expect(
    channel.dispatch(
      target,
      "files.read",
      { path: "gone.md" },
      undefined,
      "r-2",
    ),
  ).rejects.toMatchObject({ outcomeUnknown: false });
  expect(sent).toEqual(["files.read"]);
  expect(await queue.uncertain(target)).toBe(0);
});

test("an answer marked outcomeUnknown still pauses the device", async () => {
  const { target, channel, sent } = machine(() => ({
    ok: false,
    error: "已在设备上停止。",
    outcomeUnknown: true,
  }));
  await expect(
    channel.dispatch(target, "desktop.click", { x: 1, y: 1 }, undefined, "c-1"),
  ).rejects.toMatchObject({ outcomeUnknown: true });
  expect(await queue.uncertain(target)).toBe(1);
  await expect(
    channel.dispatch(target, "files.list", { path: "." }, undefined, "l-2"),
  ).rejects.toThrow(DEVICE_PAUSED);
  expect(sent).toEqual(["desktop.click"]);
});

test("a connection lost mid-action still pauses the device", async () => {
  const { target, channel, connectionId } = machine(() => "silent");
  const pending = channel.dispatch(
    target,
    "exec",
    { command: "npm test" },
    undefined,
    "e-1",
  );
  await poll(
    async () => (await queue.receipt(target, "e-1"))?.state === "running",
  );
  channel.detach(connectionId);
  await expect(pending).rejects.toMatchObject({ outcomeUnknown: true });
  expect(await queue.uncertain(target)).toBe(1);
});

test("a device that went away before the action was sent did nothing, so it is not paused", async () => {
  const target = {
    tenantId: tenant,
    deviceId: `pc-${randomUUID().slice(0, 8)}`,
  };
  await expect(
    queue.executeOnce(
      target,
      { key: "o-1", action: "files.read", payload: {} },
      () => Promise.reject(new DeviceOfflineError(target.deviceId)),
    ),
  ).rejects.toBeInstanceOf(DeviceOfflineError);
  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.receipt(target, "o-1")).toMatchObject({ state: "failed" });
});

test("a failure nobody classified still pauses the device", async () => {
  const target = {
    tenantId: tenant,
    deviceId: `pc-${randomUUID().slice(0, 8)}`,
  };
  await expect(
    queue.executeOnce(target, { key: "x-1", action: "exec", payload: {} }, () =>
      Promise.reject(new Error("socket hang up")),
    ),
  ).rejects.toThrow("socket hang up");
  expect(await queue.uncertain(target)).toBe(1);
});

/** A machine that answers only when the test says so, and what it was sent. */
function heldMachine(
  options: { leaseMs?: number; stopAnswerMs?: number } = {},
) {
  const target = {
    tenantId: tenant,
    deviceId: `pc-${randomUUID().slice(0, 8)}`,
  };
  const own = createDeviceQueue(database, { leaseMs: options.leaseMs });
  const channel = createDeviceChannel({
    queue: own,
    stopAnswerMs: options.stopAnswerMs,
  });
  const frames: Record<string, unknown>[] = [];
  const socket = {
    send(value: string) {
      frames.push(JSON.parse(value) as Record<string, unknown>);
    },
  };
  const connect = () => channel.attach(target, socket);
  return {
    target,
    channel,
    queue: own,
    connect,
    commands: () =>
      frames
        .filter((frame) => frame.type === "action")
        .map((frame) => (frame.payload as { command: string }).command),
    cancelled: () => frames.some((frame) => frame.type === "cancel"),
    answer: (command: string, reply: Exclude<Answer, "silent">) =>
      channel.settle(target, {
        type: "result",
        id: frames.find(
          (frame) =>
            (frame.payload as { command?: string } | undefined)?.command ===
            command,
        )?.id,
        ...reply,
      }),
    run: (command: string, timeoutMs?: number, caller?: AbortSignal) =>
      channel.dispatch(target, "exec", { command }, timeoutMs, command, caller),
  };
}

test("a command that outlasts its lease is still under way, and its answer is recorded as what happened", async () => {
  const pc = heldMachine({ leaseMs: 300 });
  pc.connect();
  const build = pc.run("build");
  await poll(async () => pc.commands().length === 1);
  await Bun.sleep(800);
  expect(await pc.queue.receipt(pc.target, "build")).toEqual({
    state: "running",
  });
  pc.answer("build", { ok: true, output: { exitCode: 0 } });
  expect(await build).toEqual({ exitCode: 0 });
  expect(await pc.queue.receipt(pc.target, "build")).toMatchObject({
    state: "completed",
  });
  expect(await pc.queue.uncertain(pc.target)).toBe(0);
});

test("a stopped command whose machine says what became of it does not pause the device", async () => {
  for (const reply of [
    { ok: false, error: "The command was stopped on the device." },
    { ok: true, output: { exitCode: 0 } },
  ] as const) {
    const pc = heldMachine();
    pc.connect();
    const stop = new AbortController();
    const run = pc.run("sleep", undefined, stop.signal);
    await poll(async () => pc.commands().length === 1);
    stop.abort();
    expect(pc.cancelled()).toBe(true);
    pc.answer("sleep", reply);
    if (reply.ok) expect(await run).toEqual(reply.output);
    else
      await expect(run).rejects.toMatchObject({
        message: reply.error,
        outcomeUnknown: false,
      });
    expect(await pc.queue.receipt(pc.target, "sleep")).toMatchObject({
      state: reply.ok ? "completed" : "failed",
    });
    expect(await pc.queue.uncertain(pc.target)).toBe(0);
  }
});

test("a stopped command the machine never answers for still pauses the device", async () => {
  const pc = heldMachine({ stopAnswerMs: 50 });
  pc.connect();
  const stop = new AbortController();
  const run = pc.run("sleep", undefined, stop.signal);
  await poll(async () => pc.commands().length === 1);
  stop.abort();
  await expect(run).rejects.toMatchObject({ outcomeUnknown: true });
  expect(await pc.queue.uncertain(pc.target)).toBe(1);
});

test("an action whose turn never came is not carried out later", async () => {
  const pc = heldMachine();
  const connection = pc.connect();
  const build = pc.run("build");
  await poll(async () => pc.commands().length === 1);
  await expect(pc.run("delete", 200)).rejects.toMatchObject({
    message: DEVICE_BUSY,
    outcomeUnknown: false,
  });
  pc.answer("build", { ok: true, output: { exitCode: 0 } });
  await build;
  expect(await pc.queue.receipt(pc.target, "delete")).toEqual({
    state: "failed",
  });
  // Nor when the machine comes back: a connect sends whatever still waits.
  pc.channel.detach(connection);
  pc.connect();
  await pc.channel.flush(pc.target);
  expect(pc.commands()).toEqual(["build"]);
});

test("an action refused because the device paused while it waited is not carried out when it resumes", async () => {
  const pc = heldMachine();
  const connection = pc.connect();
  const build = pc.run("build");
  await poll(async () => pc.commands().length === 1);
  const refused = pc.run("delete").then(
    () => "carried out",
    (error: Error) => error.message,
  );
  await poll(async () => (await pc.queue.pending(pc.target)) === 2);
  pc.channel.detach(connection);
  await expect(build).rejects.toMatchObject({ outcomeUnknown: true });
  expect(await refused).toBe(DEVICE_PAUSED);
  expect(await pc.queue.receipt(pc.target, "delete")).toEqual({
    state: "failed",
  });

  expect(
    await pc.queue.review(pc.target, "build", {
      resolution: "checked_executed",
      note: "看过了，已经跑完。",
    }),
  ).toBe(true);
  pc.connect();
  await pc.channel.flush(pc.target);
  expect(pc.commands()).toEqual(["build"]);
});

test("an action whose server went away while it waited its turn is not carried out later", async () => {
  // As a process killed mid-wait leaves it: held for a caller that never comes back.
  const pc = heldMachine();
  await pc.queue.enqueue(
    pc.target,
    { key: "delete", action: "exec", payload: { command: "delete" } },
    { owner: "a process that is gone", untilMs: 50 },
  );
  await Bun.sleep(100);
  pc.connect();
  await pc.channel.flush(pc.target);
  expect(pc.commands()).toEqual([]);
  expect(await pc.queue.receipt(pc.target, "delete")).toEqual({
    state: "failed",
  });
  expect(await pc.queue.pending(pc.target)).toBe(0);
  expect(await pc.queue.uncertain(pc.target)).toBe(0);
});

test("an action whose wait the database broke off is not carried out later", async () => {
  const pc = heldMachine();
  const connection = pc.connect();
  const build = pc.run("build");
  await poll(async () => pc.commands().length === 1);
  const waiting = pc.run("delete").then(
    () => "carried out",
    (error: Error) => error.message,
  );
  await poll(async () => (await pc.queue.pending(pc.target)) === 2);
  const { receipt } = pc.queue;
  pc.queue.receipt = () => Promise.reject(new Error("connection terminated"));
  expect(await waiting).toBe("connection terminated");
  pc.queue.receipt = receipt;
  expect(await pc.queue.receipt(pc.target, "delete")).toEqual({
    state: "failed",
  });
  pc.answer("build", { ok: true, output: { exitCode: 0 } });
  await build;
  pc.channel.detach(connection);
  pc.connect();
  await pc.channel.flush(pc.target);
  expect(pc.commands()).toEqual(["build"]);
});

test("an action stopped while it waits its turn is withdrawn at once, and not carried out later", async () => {
  const pc = heldMachine();
  const connection = pc.connect();
  const build = pc.run("build");
  await poll(async () => pc.commands().length === 1);
  const stop = new AbortController();
  const stopped = pc.run("delete", undefined, stop.signal).then(
    () => "carried out",
    (error: Error) => error,
  );
  await poll(async () => (await pc.queue.pending(pc.target)) === 2);
  stop.abort();
  expect(await stopped).toMatchObject({
    message: DEVICE_STOPPED,
    outcomeUnknown: false,
  });
  expect(await pc.queue.receipt(pc.target, "delete")).toEqual({
    state: "failed",
  });
  // The one under way is nobody's to stop here.
  expect(pc.cancelled()).toBe(false);
  pc.answer("build", { ok: true, output: { exitCode: 0 } });
  await build;
  pc.channel.detach(connection);
  pc.connect();
  await pc.channel.flush(pc.target);
  expect(pc.commands()).toEqual(["build"]);
});

test("a command that waited for the machine to come back gets the time its caller gave it", async () => {
  const pc = heldMachine();
  expect(await pc.run("build", 40)).toMatchObject({ queued: true });
  pc.connect();
  // Forty milliseconds, not the minute an action without a time of its own gets.
  await poll(async () => (await pc.queue.uncertain(pc.target)) === 1);
  expect(pc.commands()).toEqual(["build"]);
});

async function poll(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
