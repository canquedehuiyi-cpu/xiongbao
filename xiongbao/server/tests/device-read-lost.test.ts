import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { workItems } from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue, runnerQueueKind } from "../src/devices/queue";
import { queuedResultText } from "../src/devices/queued-results";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A read whose answer never came does not pause the device (v0.2.21 验收用例 37、47、52).
 *
 * An outcome nobody knows pauses the owner's machine until they check it, because the action may have
 * changed something half-way. A screenshot, a page read or a file read changes nothing: there is
 * nothing on the machine to check, and pausing it stopped every later action of every Bot over a
 * picture that did not arrive. Such a read is concluded as failed instead, so the Bot can simply ask
 * again. An action that can change something still pauses the device, as before.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const tenant = `rl-${randomUUID().slice(0, 8)}`;

/** A machine on a fresh device id that never answers, so a connection lost mid-action is the end. */
function silentMachine() {
  const target = {
    tenantId: tenant,
    deviceId: `pc-${randomUUID().slice(0, 8)}`,
  };
  const channel = createDeviceChannel({ queue });
  const sent: string[] = [];
  const connectionId = channel.attach(target, {
    send(value: string) {
      const frame = JSON.parse(value) as Record<string, unknown>;
      if (frame.type === "action") sent.push(String(frame.action));
    },
  });
  return { target, channel, sent, connectionId };
}

const freshTarget = () => ({
  tenantId: tenant,
  deviceId: `pc-${randomUUID().slice(0, 8)}`,
});

afterAll(async () => {
  await runAsTenant(tenant, () =>
    database
      .delete(workItems)
      .where(like(workItems.kind, `runner.action/${tenant}/%`)),
  );
  await database.$client.end({ timeout: 5 });
});

test("a browser screenshot lost mid-action is a failed read, and the device is not paused", async () => {
  const { target, channel, connectionId } = silentMachine();
  const pending = channel.dispatch(target, "screenshot", {}, undefined, "s-1");
  await poll(
    async () => (await queue.receipt(target, "s-1"))?.state === "running",
  );
  channel.detach(connectionId);
  await expect(pending).rejects.toBeDefined();
  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.receipt(target, "s-1")).toMatchObject({
    state: "failed",
  });
});

test("the caller of a lost read hears a retryable failure, not a review it cannot do", async () => {
  const { target, channel, connectionId } = silentMachine();
  const pending = channel.dispatch(
    target,
    "files.read",
    { path: "a.txt" },
    undefined,
    "r-c",
  );
  await poll(
    async () => (await queue.receipt(target, "r-c"))?.state === "running",
  );
  channel.detach(connectionId);
  const error = await pending.then(
    () => null,
    (reason: unknown) =>
      reason as { outcomeUnknown?: boolean; message?: string },
  );
  // Read by the computer routes: `outcomeUnknown` would answer `needsReview` for a row no list shows.
  expect(error?.outcomeUnknown).toBe(false);
  expect(error?.message).toContain("只读");
});

test("the caller of a lost write still hears that its outcome is unknown", async () => {
  const { target, channel, connectionId } = silentMachine();
  const pending = channel.dispatch(
    target,
    "files.write",
    { path: "a.txt", content: "x" },
    undefined,
    "w-c",
  );
  await poll(
    async () => (await queue.receipt(target, "w-c"))?.state === "running",
  );
  channel.detach(connectionId);
  const error = await pending.then(
    () => null,
    (reason: unknown) => reason as { outcomeUnknown?: boolean },
  );
  expect(error?.outcomeUnknown).toBe(true);
});

test("a file read that failed in a way nobody classified does not pause the device", async () => {
  const target = freshTarget();
  await expect(
    queue.executeOnce(
      target,
      { key: "r-1", action: "files.read", payload: { path: "a.md" } },
      () => Promise.reject(new Error("socket hang up")),
    ),
  ).rejects.toThrow("socket hang up");
  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.receipt(target, "r-1")).toMatchObject({
    state: "failed",
  });
});

test("an action that can change something still pauses the device when its outcome is lost", async () => {
  const target = freshTarget();
  await expect(
    queue.executeOnce(
      target,
      { key: "w-1", action: "files.write", payload: { path: "a.md" } },
      () => Promise.reject(new Error("socket hang up")),
    ),
  ).rejects.toThrow("socket hang up");
  expect(await queue.uncertain(target)).toBe(1);
});

test("a read left in flight past its lease is concluded as failed, not unknown", async () => {
  const target = freshTarget();
  await queue.enqueue(target, {
    key: "g-1",
    action: "files.grep",
    payload: { pattern: "x" },
  });
  // As if the process that sent it died: claimed once, its lease run out.
  await runAsTenant(tenant, () =>
    database
      .update(workItems)
      .set({ attempts: 1, leaseUntil: new Date(Date.now() - 1000) })
      .where(
        and(
          eq(workItems.tenantId, tenant),
          eq(workItems.kind, runnerQueueKind(target)),
        ),
      ),
  );
  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.receipt(target, "g-1")).toMatchObject({
    state: "failed",
  });
});

test("a read recorded as unknown before this change no longer pauses the device or asks for a review", async () => {
  const target = freshTarget();
  await expect(
    queue.executeOnce(
      target,
      { key: "old-1", action: "snapshot", payload: {} },
      () => Promise.reject(new Error("socket hang up")),
    ),
  ).rejects.toThrow();
  // The row as an older server left it.
  await runAsTenant(tenant, () =>
    database
      .update(workItems)
      .set({ lastError: "outcome_unknown" })
      .where(
        and(
          eq(workItems.tenantId, tenant),
          eq(workItems.kind, runnerQueueKind(target)),
        ),
      ),
  );
  expect(await queue.uncertain(target)).toBe(0);
  expect(await queue.reviews(target)).toEqual([]);
});

test("the conversation is told a lost read changed nothing and can be asked again, not that the device paused", () => {
  const text = queuedResultText({
    key: "s-2",
    action: "screenshot",
    payload: {},
    origin: { botId: "b", actorId: "a", threadId: "t" },
    receipt: { state: "failed" },
  });
  expect(text).toContain("只读");
  expect(text).toContain("重新");
  expect(text).not.toContain("暂停");
});

async function poll(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
