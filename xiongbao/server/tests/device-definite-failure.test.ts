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
import { createDeviceQueue, DEVICE_PAUSED } from "../src/devices/queue";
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

async function poll(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
