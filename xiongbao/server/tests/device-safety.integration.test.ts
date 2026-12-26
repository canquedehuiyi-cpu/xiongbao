import { Database as Sqlite } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { createRunnerDispatcher } from "../../runner/src/dispatch";
import { createRunnerExecutor } from "../../runner/src/execute";
import { createActionJournal } from "../../runner/src/journal";
import { createRootRegistry } from "../../runner/src/roots";
import { DECLINED_BY_PERSON } from "../../shared/approval-outcomes";
import { TOOL_DISABLED } from "../src/approvals/policy";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  ApprovalRefusedError,
  approvalAction,
  withApprovalContext,
} from "../src/approvals/types";
import { computerActionIdentity } from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  approvalRequests,
  devicePairCodes,
  registeredDevices,
  revokedAccess,
  users,
  workItems,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue, runnerQueueKind } from "../src/devices/queue";
import { createDeviceRoutes } from "../src/devices/routes";
import {
  type RunnerSocketData,
  runnerClose,
  runnerMessage,
  runnerOpen,
} from "../src/devices/socket";
import { createDeviceStore } from "../src/devices/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = `device-safety-${randomUUID()}`;
const targets: { tenantId: string; deviceId: string }[] = [];
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "device-safety-"));
  roots.push(root);
  const target = { tenantId: `${suite}-${targets.length}`, deviceId: "studio" };
  targets.push(target);
  const execute = createRunnerExecutor(root);
  const item = {
    key: "append-once",
    action: "files.write",
    payload: { path: "proof.txt", contents: "one\n", append: true },
  };
  return { root, target, execute, item };
}

test("two online dispatches with one action identity append a real file once", async () => {
  const { root, target, execute, item } = await fixture();
  const channel = createDeviceChannel();
  let frames = 0;
  const connection = channel.attach(target, {
    send(value) {
      const frame = JSON.parse(value);
      frames += 1;
      expect(frame.key).toBe(item.key);
      void execute(frame).then((outcome) =>
        channel.settle(target, { id: frame.id, ...outcome }),
      );
    },
  });
  await Promise.all([
    channel.dispatch(target, item.action, item.payload, 1000, item.key),
    channel.dispatch(target, item.action, item.payload, 1000, item.key),
  ]);
  expect(frames).toBe(1);
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");
  await expect(
    channel.dispatch(
      target,
      item.action,
      { ...item.payload, contents: "different" },
      1000,
      item.key,
    ),
  ).rejects.toThrow("different request");
  channel.detach(connection);
});

test("durable online claims fence replicas and replay the recorded result after reconstruction", async () => {
  const { root, target, execute, item } = await fixture();
  let calls = 0;
  const invoke = async () => {
    calls += 1;
    return execute(item);
  };
  await Promise.all([
    createDeviceQueue(database).executeOnce(target, item, invoke, 1000),
    createDeviceQueue(database).executeOnce(target, item, invoke, 1000),
  ]);
  expect(calls).toBe(1);
  expect(
    await createDeviceQueue(database).executeOnce(target, item, invoke),
  ).toMatchObject({ ok: true });
  expect(calls).toBe(1);
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");
});

test("a lost acknowledgement leaves unknown work and never repeats a real append", async () => {
  const { root, target, execute, item } = await fixture();
  const queue = createDeviceQueue(database);
  await queue.enqueue(target, item);
  await queue.drain(target, "before-disconnect", async (action) => {
    await execute(action);
    throw new Error("reply lost after the write");
  });
  expect(await queue.receipt(target, item.key)).toMatchObject({
    state: "unknown",
  });
  expect(await queue.uncertain(target)).toBe(1);
  expect(
    await createDeviceQueue(database).drain(target, "after-restart", execute),
  ).toBe(0);
  await expect(
    createDeviceQueue(database).executeOnce(
      target,
      item,
      () => execute(item),
      1000,
    ),
  ).rejects.toThrow("可能已经执行");
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");
});

test("a crashed owner's expired durable claim is not a fresh action", async () => {
  const { target, item } = await fixture();
  const queue = createDeviceQueue(database);
  await queue.enqueue(target, item);
  await runAsTenant(target.tenantId, () =>
    database
      .update(workItems)
      .set({
        attempts: 1,
        claimedBy: "dead-process",
        leaseUntil: sql`now() - interval '1 second'`,
      })
      .where(
        and(
          eq(workItems.tenantId, target.tenantId),
          eq(workItems.kind, runnerQueueKind(target)),
        ),
      ),
  );
  let calls = 0;
  await expect(
    createDeviceQueue(database).executeOnce(
      target,
      item,
      async () => {
        calls += 1;
        return "duplicate";
      },
      1000,
    ),
  ).rejects.toThrow("可能已经执行");
  expect(calls).toBe(0);
  expect(await queue.receipt(target, item.key)).toMatchObject({
    state: "unknown",
  });
});

test("unknown online outcomes block fresh identities across replicas until the owner reviews them", async () => {
  const { root, target, execute, item } = await fixture();
  const queue = createDeviceQueue(database);
  const actualDrain = queue.drain;
  let initialDrain = Promise.resolve(0);
  queue.drain = (...args) => (initialDrain = actualDrain(...args));
  const channel = createDeviceChannel({ queue });
  const journal = createActionJournal(join(root, "online-actions.sqlite"));
  let frames = 0;
  let firstFrameId = "";
  const connection = channel.attach(target, {
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type !== "action") return;
      frames += 1;
      firstFrameId ||= frame.id;
      void journal
        .execute("own-deployment/device", frame.key, frame, execute)
        .then((outcome) => {
          if (frame.key === item.key) return;
          channel.settle(target, { id: frame.id, ...outcome });
        });
    },
  });
  await initialDrain;
  await expect(
    channel.dispatch(target, item.action, item.payload, 1000, item.key),
  ).rejects.toThrow();
  expect(await queue.uncertain(target)).toBe(1);
  await expect(
    channel.dispatch(
      target,
      item.action,
      item.payload,
      1000,
      "fresh-model-toolcall",
    ),
  ).rejects.toThrow("已暂停");
  const replica = createDeviceQueue(database);
  await expect(
    replica.executeOnce(
      target,
      { ...item, key: "fresh-after-restart" },
      () => execute(item),
      1000,
    ),
  ).rejects.toThrow("已暂停");
  await expect(
    replica.enqueue(target, { ...item, key: "offline-fresh" }),
  ).rejects.toThrow("已暂停");
  expect(
    channel.settle(target, { id: firstFrameId, ok: true, output: {} }),
  ).toBeFalse();
  expect(frames).toBe(1);
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");

  await runAsTenant(target.tenantId, () =>
    database.insert(users).values({
      id: target.tenantId,
      email: `${target.tenantId}@example.test`,
      name: "Owner",
    }),
  );
  const store = createDeviceStore(database);
  const code = await store.mintPairCode(target.tenantId, target.tenantId);
  const registered = await store.redeemPairCode({
    code: code.code,
    deviceId: target.deviceId,
    name: "Own device",
    platform: "linux",
  });
  if (!registered) throw new Error("Own fixture pairing failed.");
  const app = (actorId: string) =>
    createDeviceRoutes(
      store,
      async (context, next) => {
        context.set("actor", {
          id: actorId,
          email: `${actorId}@example.test`,
          role: "user",
        });
        await next();
      },
      replica,
    );
  const path = `/${registered.device.id}/actions`;
  expect((await app("foreign-owner").request(path)).status).toBe(404);
  expect(
    (
      await app("foreign-owner").request(`${path}/review`, {
        method: "POST",
        body: "{}",
      })
    ).status,
  ).toBe(404);
  const records = await (await app(target.tenantId).request(path)).json();
  expect(records.actions).toHaveLength(1);
  expect(records.actions[0]).toMatchObject({
    key: item.key,
    action: item.action,
    payload: item.payload,
    review: null,
  });
  const reviewInput = {
    key: item.key,
    resolution: "checked_executed",
    note: "Checked proof.txt and stopped related commands.",
  };
  expect(
    (
      await app(target.tenantId).request(`${path}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reviewInput),
      })
    ).status,
  ).toBe(400);
  expect(await replica.uncertain(target)).toBe(1);
  const reviewed = await app(target.tenantId).request(`${path}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...reviewInput, confirmedChecked: true }),
  });
  expect(reviewed.status).toBe(200);
  expect(await reviewed.json()).toMatchObject({ paused: false, uncertain: 0 });
  expect((await replica.reviews(target))[0]?.review).toMatchObject({
    by: target.tenantId,
    resolution: "checked_executed",
  });
  await expect(
    replica.executeOnce(target, item, () => execute(item)),
  ).rejects.toThrow("可能已经执行");
  await channel.dispatch(
    target,
    item.action,
    item.payload,
    1000,
    "owner-approved-next-action",
  );
  expect(frames).toBe(2);
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\none\n");
  journal.close();
  channel.detach(connection);
}, 10000);

test("a simultaneous new action waits for the current receipt and stops when it becomes unknown", async () => {
  const { root, target, execute, item } = await fixture();
  const queue = createDeviceQueue(database);
  let firstWritten: () => void = () => {};
  const written = new Promise<void>((resolve) => {
    firstWritten = resolve;
  });
  let loseReceipt: () => void = () => {};
  const lost = new Promise<void>((resolve) => {
    loseReceipt = resolve;
  });
  const first = queue
    .executeOnce(
      target,
      item,
      async () => {
        await execute(item);
        firstWritten();
        await lost;
        throw new Error("lost receipt");
      },
      1000,
    )
    .catch((error) => error);
  await written;
  let secondCalls = 0;
  const second = createDeviceQueue(database)
    .executeOnce(
      target,
      { ...item, key: "concurrent-new-identity" },
      async () => {
        secondCalls += 1;
        return execute(item);
      },
      1000,
    )
    .catch((error) => error);
  loseReceipt();
  expect(await first).toBeInstanceOf(Error);
  expect(await second).toBeInstanceOf(Error);
  expect(secondCalls).toBe(0);
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");
});

test("the runner's local journal fences duplicates, another connection, and reconstruction", async () => {
  const { root, execute, item } = await fixture();
  const path = join(root, "actions.sqlite");
  const journal = createActionJournal(path);
  const second = createActionJournal(path);
  const action = { action: item.action, payload: item.payload };
  const results = await Promise.all([
    journal.execute("deployment/device", item.key, action, execute),
    second.execute("deployment/device", item.key, action, execute),
  ]);
  expect(results.some((r) => r.ok)).toBeTrue();
  journal.close();
  second.close();
  const restarted = createActionJournal(path);
  expect(
    await restarted.execute("deployment/device", item.key, action, execute),
  ).toMatchObject({ ok: true });
  expect(
    await restarted.execute(
      "deployment/device",
      "lost-reply",
      action,
      async (value) => {
        await execute(value);
        throw new Error("crash after write");
      },
    ),
  ).toMatchObject({ ok: false, outcomeUnknown: true });
  restarted.close();
  const again = createActionJournal(path);
  expect(
    await again.execute("deployment/device", "lost-reply", action, execute),
  ).toMatchObject({ ok: false, outcomeUnknown: true });
  again.close();
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\none\n");
});

test("a separate runner process dying after an append leaves a durable unknown receipt", async () => {
  const { root, execute, item } = await fixture();
  const path = join(root, "process-actions.sqlite");
  const journalModule = new URL("../../runner/src/journal.ts", import.meta.url)
    .pathname;
  const executorModule = new URL("../../runner/src/execute.ts", import.meta.url)
    .pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    const { createActionJournal } = await import(${JSON.stringify(journalModule)});
    const { createRunnerExecutor } = await import(${JSON.stringify(executorModule)});
    const journal = createActionJournal(${JSON.stringify(path)});
    const executor = createRunnerExecutor(${JSON.stringify(root)});
    await journal.execute('deployment/device', 'process-crash', ${JSON.stringify(item)}, async (action) => {
      await executor(action);
      process.exit(23);
    });
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await child.exited).toBe(23);
  const recovered = createActionJournal(path);
  expect(
    await recovered.execute(
      "deployment/device",
      "process-crash",
      item,
      execute,
    ),
  ).toMatchObject({ ok: false, outcomeUnknown: true });
  recovered.close();
  expect(await readFile(join(root, "proof.txt"), "utf8")).toBe("one\n");
});

test("real runner sockets stop after removal, credential rotation, ban, or owner deletion", async () => {
  for (const reason of ["remove", "rotate", "ban", "delete-owner"]) {
    const { target } = await fixture();
    const email = `${target.tenantId}@example.test`;
    await runAsTenant(target.tenantId, () =>
      database
        .insert(users)
        .values({ id: target.tenantId, email, name: reason }),
    );
    // This is a separate replica's channel: there is no local onRevoked callback to save the test.
    const store = createDeviceStore(database);
    const channel = createDeviceChannel({
      authorize: (t, version) => store.isRegistered(t, version),
      validationIntervalMs: 10,
    });
    const pair = async () => {
      const code = await store.mintPairCode(target.tenantId, target.tenantId);
      const paired = await store.redeemPairCode({
        code: code.code,
        deviceId: target.deviceId,
        name: reason,
        platform: null,
      });
      if (!paired) throw new Error("Pairing failed.");
      return paired;
    };
    const first = await pair();
    const server = Bun.serve<RunnerSocketData>({
      port: 0,
      async fetch(request, server) {
        const token = new URL(request.url).searchParams.get("token") ?? "";
        const owner = await store.deviceForToken(token);
        if (!owner) return new Response("Not a device", { status: 401 });
        if (server.upgrade(request, { data: { runner: owner } })) return;
        return new Response("Upgrade required", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          void runnerOpen(ws, store, channel).catch(() => ws.close(1008));
        },
        message: (ws, value) => {
          void runnerMessage(ws, store, channel, value).catch(() =>
            ws.close(1008),
          );
        },
        close: (ws) => runnerClose(ws, channel),
      },
    });
    const socket = new WebSocket(
      `ws://127.0.0.1:${server.port}/?token=${first.token}`,
    );
    const messages: string[] = [];
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (e) => resolve(e.code)),
    );
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("message", (e) => {
        messages.push(String(e.data));
        if (String(e.data).includes("welcome")) resolve();
      });
      socket.addEventListener("error", () =>
        reject(new Error("Socket failed")),
      );
    });
    const pending = channel
      .dispatch(
        target,
        "files.write",
        { path: "not-executed" },
        1000,
        "during-revocation",
      )
      .then(
        () => "unexpected-success",
        (e: Error & { outcomeUnknown?: boolean }) => e,
      );
    // No executor is installed on this fixture socket, so no side effect is produced by this probe.
    if (reason === "remove")
      await store.remove(target.tenantId, first.device.id);
    if (reason === "rotate") await pair();
    if (reason === "ban")
      await runAsTenant("platform", () =>
        database.insert(revokedAccess).values({ email, revokedBy: suite }),
      );
    if (reason === "delete-owner")
      await runAsTenant("platform", () =>
        database.delete(users).where(eq(users.id, target.tenantId)),
      );
    await channel.validateConnections();
    expect(await closed).toBe(1008);
    expect(channel.isReachable(target)).toBeFalse();
    expect(await pending).toBeInstanceOf(Error);
    const before = messages.length;
    await expect(
      channel.dispatch(target, "files.write", {}, 1000, "after-revocation"),
    ).rejects.toBeInstanceOf(Error);
    expect(messages.length).toBe(before);
    expect(await store.deviceForToken(first.token)).toBeNull();
    expect(
      (await fetch(`http://127.0.0.1:${server.port}/?token=${first.token}`))
        .status,
    ).toBe(401);
    channel.revoke(target);
    server.stop(true);
  }
});

test("a computer not allowed on any more is told what to stop before its connection closes, whoever finds out; one nobody can ask about is only closed", async () => {
  const target = { tenantId: "leaving", deviceId: "laptop" };
  type Channel = ReturnType<typeof createDeviceChannel>;
  const finders: Record<string, (channel: Channel) => Promise<unknown>> = {
    "the check of every second": (channel) => channel.validateConnections(),
    "an action on its way there": (channel) =>
      channel.dispatch(target, "files.read", {}).catch(() => undefined),
    "a read that waits for nothing": (channel) =>
      channel
        .dispatch(target, "files.read", {}, 1000, undefined, undefined, {
          durable: false,
        })
        .catch(() => undefined),
  };
  for (const [finder, find] of Object.entries(finders))
    for (const [answer, seenThen] of [
      ["no", ["leaving", "close"]],
      ["nobody knows", ["close"]],
      ["no, and telling it fails", ["leaving", "close"]],
    ] as const) {
      const seen: string[] = [];
      const channel = createDeviceChannel({
        authorize: async () => {
          if (answer === "nobody knows") throw new Error("database away");
          return false;
        },
        leaving: async (left) => {
          expect(channel.isReachable(left)).toBeTrue();
          seen.push("leaving");
          if (answer !== "no") throw new Error("database away");
          return true;
        },
        validationIntervalMs: 60_000,
      });
      channel.attach(
        target,
        { send: () => seen.push("sent"), close: () => seen.push("close") },
        "v1",
      );
      await find(channel);
      expect({ finder, answer, seen }).toEqual({
        finder,
        answer,
        seen: [...seenThen],
      });
      expect(channel.isReachable(target)).toBeFalse();
    }
});

test("a command the computer is at is stopped when its owner takes the computer away or is disabled; one paired again goes on with it", async () => {
  const ways = {
    removed: async ({ store, target }: AtWork) => {
      const [device] = await store.list(target.tenantId);
      expect(
        await store.remove(target.tenantId, String(device?.id)),
      ).toBeTrue();
    },
    disabled: async ({ channel, target }: AtWork) => {
      await runAsTenant("platform", () =>
        database.insert(revokedAccess).values({
          email: `${target.tenantId}@example.test`,
          revokedBy: suite,
        }),
      );
      await channel.validateConnections();
    },
    "paired again": async ({ pair }: AtWork) => {
      await pair();
    },
  };
  type AtWork = Awaited<ReturnType<typeof atWork>>;
  /** The computer's own dispatcher and shell, at a command that writes a file when it is through. */
  const atWork = async () => {
    const { root, target, execute } = await fixture();
    await runAsTenant(target.tenantId, () =>
      database.insert(users).values({
        id: target.tenantId,
        email: `${target.tenantId}@example.test`,
        name: "Owner",
      }),
    );
    const store = createDeviceStore(database, {
      onRevoked: (left) => channel.revoke(left),
      onRemoved: (left) => channel.letGo(left),
    });
    const channel = createDeviceChannel({
      queue: createDeviceQueue(database),
      authorize: (left, version) => store.isRegistered(left, version),
      // What the relay answers: whether its person is disabled, or the computer is gone.
      leaving: async (left) => !(await store.isRegistered(left)),
      validationIntervalMs: 60_000,
    });
    const pair = async () => {
      const { code } = await store.mintPairCode(
        target.tenantId,
        target.tenantId,
      );
      const paired = await store.redeemPairCode({
        code,
        deviceId: target.deviceId,
        name: "Studio",
        platform: null,
      });
      const owner = paired && (await store.deviceForToken(paired.token));
      if (!owner) throw new Error("Pairing failed.");
      return owner.credentialVersion;
    };
    const journal = createActionJournal(join(root, "journal.sqlite"));
    const handle = createRunnerDispatcher(journal, execute);
    const scope = `${target.tenantId}/${target.deviceId}`;
    let open = true;
    const connection = channel.attach(
      target,
      {
        send: (value) =>
          void handle(scope, JSON.parse(value), (answer) => {
            if (open) channel.settle(target, answer, connection);
          }),
        close: () => {
          open = false;
        },
      },
      await pair(),
    );
    const answer = channel
      .dispatch(target, "exec", {
        command: "echo started > started.txt; sleep 1; echo done > done.txt",
      })
      .then(
        () => "answered",
        () => "not answered",
      );
    const there = (file: string) =>
      stat(join(root, file)).then(
        () => true,
        () => false,
      );
    while (!(await there("started.txt"))) await Bun.sleep(10);
    return { store, channel, target, pair, answer, there, journal };
  };
  for (const [way, stop] of Object.entries(ways)) {
    const work = await atWork();
    await stop(work);
    expect({ way, answer: await work.answer }).toEqual({
      way,
      answer: "not answered",
    });
    expect(work.channel.isReachable(work.target)).toBeFalse();
    await Bun.sleep(1_500);
    expect({ way, done: await work.there("done.txt") }).toEqual({
      way,
      done: way === "paired again",
    });
    work.journal.close();
  }
}, 30_000);

test("the command on a computer taken away stops at once, also when nobody can say what else to stop", async () => {
  const target = { tenantId: "leaving", deviceId: "laptop" };
  const sent: string[] = [];
  let answer = (_stop: boolean) => {};
  const channel = createDeviceChannel({
    leaving: () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
  });
  channel.attach(target, {
    send: (value) => sent.push(JSON.parse(value).type),
    close: () => sent.push("close"),
  });
  const command = channel.dispatch(target, "exec", { command: "sleep 9" }).then(
    () => "answered",
    () => "not answered",
  );
  const left = channel.letGo(target);
  expect(sent.at(-1)).toContain("cancel");
  answer(false);
  await left;
  expect(sent.at(-1)).toBe("close");
  expect(await command).toBe("not answered");
});

test("a command that is about to be sent as the computer is taken away is stopped too", async () => {
  const target = { tenantId: "leaving", deviceId: "laptop" };
  const sent: string[] = [];
  const asked = Promise.withResolvers<boolean>();
  const others = Promise.withResolvers<boolean>();
  const channel = createDeviceChannel({
    authorize: () => asked.promise,
    leaving: () => others.promise,
    validationIntervalMs: 60_000,
  });
  channel.attach(
    target,
    {
      send: (value) => sent.push(JSON.parse(value).type),
      close: () => sent.push("close"),
    },
    "v1",
  );
  const command = channel.dispatch(target, "exec", { command: "sleep 9" }).then(
    () => "answered",
    () => "not answered",
  );
  const left = channel.letGo(target);
  // Asked before the removal, answered after it: it is still sent.
  asked.resolve(true);
  await Bun.sleep(5);
  expect(sent.filter((type) => type !== "action")).toEqual([]);
  expect(sent).toHaveLength(1);
  others.resolve(true);
  await left;
  expect(sent.slice(1)).toEqual(["cancel", "close"]);
  expect(await command).toBe("not answered");
});

test("a computer that is slow to go does not keep the others in", async () => {
  const closed: string[] = [];
  let letGo = () => {};
  const channel = createDeviceChannel({
    authorize: async () => false,
    leaving: ({ deviceId }) =>
      deviceId === "slow"
        ? new Promise<boolean>((resolve) => {
            letGo = () => resolve(true);
          })
        : Promise.resolve(true),
    validationIntervalMs: 60_000,
  });
  for (const deviceId of ["slow", "quick"])
    channel.attach(
      { tenantId: "leaving", deviceId },
      { send: () => undefined, close: () => closed.push(deviceId) },
      "v1",
    );
  const checked = channel.validateConnections();
  await Bun.sleep(5);
  expect(closed).toEqual(["quick"]);
  letGo();
  await checked;
  expect(closed).toEqual(["quick", "slow"]);
});

/*
 * SEC1 (docs/specs/2026-11-02-sec1-employee-tool-permissions.md §6.3): the employee's settings drive
 * the gate in front of a paired machine. The real gateway, the real runner transport and device
 * channel, a real runner executor behind its real journal, and the real approval store: an action
 * the gate refuses or holds sends the runner no frame and leaves its journal empty, and an approved
 * one runs on the machine exactly once.
 */
async function governedRunner(
  options: {
    hostCommandsCap?: "allow" | "ask" | "never";
    /** Story RES2: the coworker works in a writable project folder on the machine. */
    project?: boolean;
    /** A second machine of the same person, which `move` sends the coworker's next calls to. */
    second?: boolean;
  } = {},
) {
  const { root, target } = await fixture();
  const botId = `${suite}-bot-${targets.length}`;
  await runAsTenant(target.tenantId, () =>
    database.insert(users).values({
      id: target.tenantId,
      email: `${target.tenantId}@example.test`,
      name: "Owner",
    }),
  );
  const store = createApprovalStore(database);
  const policy = store.policy;
  if (!policy) throw new Error("The approval store has no policy surface.");
  if (options.hostCommandsCap) {
    // The team row is written by an administrator's request (covered in
    // approvals-policy.integration); here only the value the gate reads is changed.
    const teamSettings = policy.teamSettings.bind(policy);
    policy.teamSettings = async () => ({
      ...(await teamSettings()),
      hostCommandsCap: options.hostCommandsCap as "allow" | "ask" | "never",
    });
  }
  const service = createApprovalService(store);
  const projectFolder = join(root, "project");
  await mkdir(projectFolder, { recursive: true });
  const registry = options.project
    ? createRootRegistry({ dataDir: join(root, "runner-data") })
    : undefined;
  const projectRoot = registry?.add("项目", projectFolder, "write");
  const execute = createRunnerExecutor(root, undefined, registry);
  const journalPath = join(root, "runner-actions.sqlite");
  const journal = createActionJournal(journalPath);
  const channel = createDeviceChannel();
  let frames = 0;
  const connection = channel.attach(target, {
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type !== "action") return;
      frames += 1;
      void journal
        .execute("sec1/device", frame.key ?? frame.id, frame, execute)
        .then((outcome) =>
          channel.settle(target, { id: frame.id, ...outcome }),
        );
    },
  });
  const secondTarget = { tenantId: target.tenantId, deviceId: "laptop" };
  let current = target;
  let secondFrames = 0;
  const secondRoot = join(root, "second");
  await mkdir(secondRoot, { recursive: true });
  const executeOnSecond = createRunnerExecutor(secondRoot);
  const secondConnection = options.second
    ? channel.attach(secondTarget, {
        send(raw) {
          const frame = JSON.parse(raw);
          if (frame.type !== "action") return;
          secondFrames += 1;
          void executeOnSecond(frame).then((outcome) =>
            channel.settle(secondTarget, { id: frame.id, ...outcome }),
          );
        },
      })
    : undefined;
  const gateway = createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error(
          "A paired machine is never located through the provider.",
        );
      },
      status: async (seat) => ({ botId: seat.botId, state: "ready" }),
      list: async () => [],
      stop: async () => ({ wasRunning: false }),
      reset: async () => ({ cleared: false }),
    },
    transport: createRunnerTransport(channel),
    resolveDevice: async () => current,
    ...(projectRoot
      ? {
          projects: {
            resolve: async () => ({
              ok: true as const,
              projectId: `${botId}-project`,
              rootRef: projectRoot.ref,
              writable: true,
            }),
          },
        }
      : {}),
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    approvalGate: service.gate,
  });
  const context = (
    command: string,
    toolName = "computer_run_command",
    args: Record<string, unknown> = { command },
    call = command,
  ): ApprovalContinuation => ({
    runId: `${botId}-run`,
    threadId: `${botId}-thread`,
    toolCallId: `${botId}-call-${call}`,
    toolName,
    args,
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: { kind: "routine", id: `${botId}-routine` },
  });
  const run = (command: string, call = command) =>
    runAsTenant(target.tenantId, () =>
      withApprovalContext(context(command, undefined, undefined, call), () =>
        computerActionIdentity.run(`${botId}-call-${call}`, () =>
          gateway.runCommand(
            personSeat(target.tenantId, botId),
            { id: target.tenantId, userId: target.tenantId },
            { command },
          ),
        ),
      ),
    );
  const write = (path: string, contents: string) =>
    runAsTenant(target.tenantId, () =>
      withApprovalContext(
        context(`write ${path}`, "computer_write_file", { path, contents }),
        () =>
          computerActionIdentity.run(`${botId}-call-write ${path}`, () =>
            gateway.writeFile(
              personSeat(target.tenantId, botId),
              { id: target.tenantId, userId: target.tenantId },
              { path, contents },
            ),
          ),
      ),
    );
  const journalRows = () => {
    const db = new Sqlite(journalPath, { readonly: true });
    try {
      return (
        db.query("SELECT count(*) AS n FROM actions").get() as { n: number }
      ).n;
    } finally {
      db.close();
    }
  };
  return {
    root,
    target,
    botId,
    store,
    service,
    run,
    write,
    projectFolder,
    frames: () => frames,
    journalRows,
    /** The coworker's next calls go to the person's other machine, or back to the first one. */
    move: (to: "first" | "second") => {
      current = to === "second" ? secondTarget : target;
    },
    secondRoot,
    secondFrames: () => secondFrames,
    close: () => {
      journal.close();
      channel.detach(connection);
      if (secondConnection) channel.detach(secondConnection);
    },
  };
}

test("SEC1: a runner command the employee disabled is refused at the gate; the runner gets no frame and its journal stays empty", async () => {
  const runner = await governedRunner();
  try {
    await runAsTenant(runner.target.tenantId, () =>
      runner.service.createRule(runner.target.tenantId, {
        botId: runner.botId,
        toolRef: "computer_run_command",
        effect: "*",
        scope: "*",
        behaviour: "deny",
      }),
    );
    await mkdir(join(runner.root, "keep"));
    const refused = await runner
      .run("rm -rf keep")
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApprovalRefusedError);
    expect((refused as Error).message).toBe(TOOL_DISABLED);
    // A harmless command is refused just the same: the tool itself is off.
    await expect(runner.run("pwd")).rejects.toThrow(TOOL_DISABLED);
    expect(runner.frames()).toBe(0);
    expect(runner.journalRows()).toBe(0);
    expect((await stat(join(runner.root, "keep"))).isDirectory()).toBeTrue();
    // Nothing was opened for anybody to approve.
    expect(
      await runAsTenant(runner.target.tenantId, () =>
        runner.store.list(runner.target.tenantId),
      ),
    ).toEqual([]);
  } finally {
    runner.close();
  }
});

test("SEC1: a dangerous runner command waits for approval with no frame sent, then runs on the machine exactly once", async () => {
  const runner = await governedRunner();
  try {
    await mkdir(join(runner.root, "scratch"));
    await Bun.write(join(runner.root, "scratch", "data.txt"), "x");
    const held = await runner
      .run("rm -rf scratch")
      .catch((error: unknown) => error);
    expect(held).toBeInstanceOf(HeadlessToolSuspension);
    expect(runner.frames()).toBe(0);
    expect(runner.journalRows()).toBe(0);
    expect((await stat(join(runner.root, "scratch"))).isDirectory()).toBeTrue();
    const [request] = await runAsTenant(runner.target.tenantId, () =>
      runner.store.list(runner.target.tenantId),
    );
    expect(request?.action.policy).toMatchObject({
      behaviour: "ask",
      source: "dangerous_command",
    });
    // Asking again while it waits sends nothing either.
    await expect(runner.run("rm -rf scratch")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    expect(runner.frames()).toBe(0);
    await runAsTenant(runner.target.tenantId, () =>
      runner.service.decide(
        runner.target.tenantId,
        request?.id as string,
        "allow_once",
        "web",
      ),
    );
    await expect(runner.run("rm -rf scratch")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(runner.frames()).toBe(1);
    expect(runner.journalRows()).toBe(1);
    await expect(stat(join(runner.root, "scratch"))).rejects.toThrow();
    // The approval is spent: the same call again is not a second run.
    await runner.run("rm -rf scratch").catch(() => undefined);
    expect(runner.frames()).toBe(1);
  } finally {
    runner.close();
  }
});

test("SEC1: with the team's host-command cap at never, a runner command is refused before anything reaches the machine (D5)", async () => {
  const runner = await governedRunner({ hostCommandsCap: "never" });
  try {
    await expect(runner.run("ls")).rejects.toThrow("set to never run");
    expect(runner.frames()).toBe(0);
    expect(runner.journalRows()).toBe(0);
  } finally {
    runner.close();
  }
});

test("SEC1: with the cap at ask, a harmless runner command waits for approval and sends nothing (D5)", async () => {
  const runner = await governedRunner({ hostCommandsCap: "ask" });
  try {
    await expect(runner.run("ls")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    expect(runner.frames()).toBe(0);
    const [request] = await runAsTenant(runner.target.tenantId, () =>
      runner.store.list(runner.target.tenantId),
    );
    expect(request?.action.policy?.source).toBe("host_command_cap");
  } finally {
    runner.close();
  }
});

test("RES2: a dangerous command in the coworker's project folder waits for approval with no frame sent, then runs there exactly once", async () => {
  const runner = await governedRunner({ project: true });
  try {
    await mkdir(join(runner.projectFolder, "build"));
    await mkdir(join(runner.root, "build"));
    const held = await runner
      .run("rm -rf build")
      .catch((error: unknown) => error);
    expect(held).toBeInstanceOf(HeadlessToolSuspension);
    expect(runner.frames()).toBe(0);
    expect(runner.journalRows()).toBe(0);
    const [request] = await runAsTenant(runner.target.tenantId, () =>
      runner.store.list(runner.target.tenantId),
    );
    expect(request?.action.policy).toMatchObject({
      behaviour: "ask",
      source: "dangerous_command",
    });
    await runAsTenant(runner.target.tenantId, () =>
      runner.service.decide(
        runner.target.tenantId,
        request?.id as string,
        "allow_once",
        "web",
      ),
    );
    await expect(runner.run("rm -rf build")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(runner.frames()).toBe(1);
    // It ran in the project's folder, not in the workspace.
    await expect(stat(join(runner.projectFolder, "build"))).rejects.toThrow();
    expect((await stat(join(runner.root, "build"))).isDirectory()).toBeTrue();
  } finally {
    runner.close();
  }
});

test("RES2: writing a file that may hold secrets in the project folder asks first and sends nothing", async () => {
  const runner = await governedRunner({ project: true });
  try {
    const held = await runner
      .write(".env", "TOKEN=x\n")
      .catch((error: unknown) => error);
    expect(held).toBeInstanceOf(HeadlessToolSuspension);
    expect(runner.frames()).toBe(0);
    const [request] = await runAsTenant(runner.target.tenantId, () =>
      runner.store.list(runner.target.tenantId),
    );
    expect(request?.action.policy?.source).toBe("sensitive_path");
    await expect(stat(join(runner.projectFolder, ".env"))).rejects.toThrow();
    // An ordinary file in the project is written there without asking.
    await expect(runner.write("README.md", "# 项目\n")).resolves.toBeTruthy();
    expect(
      await readFile(join(runner.projectFolder, "README.md"), "utf8"),
    ).toBe("# 项目\n");
  } finally {
    runner.close();
  }
});

/*
 * AN APPROVAL IS FOR ONE COMPUTER (2026-12-26). The coworker's next call can go to another of the
 * person's machines (another task, a restart, a removed machine): what they allowed on the first one
 * is asked about again there, and never carried out unasked.
 */
test("a command allowed on one machine is not run on another one, and still runs once on its own", async () => {
  const runner = await governedRunner({ second: true });
  const owner = runner.target.tenantId;
  const requests = () => runAsTenant(owner, () => runner.store.list(owner));
  const allow = (id: string | undefined) =>
    runAsTenant(owner, () =>
      runner.service.decide(owner, id as string, "allow_once", "web"),
    );
  try {
    for (const root of [runner.root, runner.secondRoot])
      await mkdir(join(root, "scratch"));
    await expect(runner.run("rm -rf scratch")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    const [asked] = await requests();
    expect(asked?.action.machine).toBe(runner.target.deviceId);
    await allow(asked?.id);

    runner.move("second");
    await expect(runner.run("rm -rf scratch")).rejects.toThrow("has changed");
    expect([runner.frames(), runner.secondFrames()]).toEqual([0, 0]);
    expect(
      (await stat(join(runner.secondRoot, "scratch"))).isDirectory(),
    ).toBeTrue();

    // The first answer still stands for the machine it was given for, once.
    runner.move("first");
    await expect(runner.run("rm -rf scratch")).resolves.toMatchObject({
      exitCode: 0,
    });
    expect([runner.frames(), runner.secondFrames()]).toEqual([1, 0]);
    await expect(stat(join(runner.root, "scratch"))).rejects.toThrow();

    // Tried again on the other machine, it is a question of its own, about that machine.
    runner.move("second");
    await expect(runner.run("rm -rf scratch", "again")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    const second = (await requests()).find((each) => each.id !== asked?.id);
    expect(second).toMatchObject({
      status: "pending",
      action: { machine: "laptop" },
    });
    expect(second?.action.actionDigest).not.toBe(asked?.action.actionDigest);
    expect(runner.secondFrames()).toBe(0);
    expect(
      (await stat(join(runner.secondRoot, "scratch"))).isDirectory(),
    ).toBeTrue();
  } finally {
    runner.close();
  }
});

test("a request kept before computers were named is asked about again after the upgrade, on whichever machine", async () => {
  const runner = await governedRunner({ second: true });
  const owner = runner.target.tenantId;
  try {
    await mkdir(join(runner.root, "scratch"));
    await expect(runner.run("rm -rf scratch")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    const [asked] = await runAsTenant(owner, () => runner.store.list(owner));
    if (!asked) throw new Error("Nothing was asked.");
    // The row as the version before wrote it: the same action and its digest, with no computer.
    const { machine: _machine, ...before } = asked.action;
    const { actionDigest } = approvalAction(before);
    await runAsTenant(owner, () =>
      database
        .update(approvalRequests)
        .set({ action: { ...before, actionDigest }, actionDigest })
        .where(eq(approvalRequests.id, asked.id)),
    );
    await runAsTenant(owner, () =>
      runner.service.decide(owner, asked.id, "allow_once", "web"),
    );
    await expect(runner.run("rm -rf scratch")).rejects.toThrow("has changed");
    expect([runner.frames(), runner.secondFrames()]).toEqual([0, 0]);
    expect((await stat(join(runner.root, "scratch"))).isDirectory()).toBeTrue();
    await expect(runner.run("rm -rf scratch", "again")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
  } finally {
    runner.close();
  }
});

/*
 * What a standing answer and a "no" cover is not about the computer, as before: "Always allow here"
 * and "Allow for this conversation" are for this coworker, tool and place on all of the person's
 * machines, and a declined action stays declined on the other one until they have spoken again.
 */
test("a standing answer, and a no, hold on the person's other machine too", async () => {
  for (const decision of ["allow_always", "allow_conversation"] as const) {
    const runner = await governedRunner({ second: true });
    const owner = runner.target.tenantId;
    try {
      await runAsTenant(owner, () => runner.store.setEnabled(owner, true));
      await expect(runner.run("pwd")).rejects.toBeInstanceOf(
        HeadlessToolSuspension,
      );
      const [asked] = await runAsTenant(owner, () => runner.store.list(owner));
      await runAsTenant(owner, () =>
        runner.service.decide(owner, asked?.id as string, decision, "web"),
      );
      runner.move("second");
      await expect(runner.run("ls", "later")).resolves.toMatchObject({
        exitCode: 0,
      });
      expect([runner.frames(), runner.secondFrames()]).toEqual([0, 1]);
    } finally {
      runner.close();
    }
  }
  const runner = await governedRunner({ second: true });
  const owner = runner.target.tenantId;
  try {
    await expect(runner.run("rm -rf scratch")).rejects.toBeInstanceOf(
      HeadlessToolSuspension,
    );
    const [asked] = await runAsTenant(owner, () => runner.store.list(owner));
    await runAsTenant(owner, () =>
      runner.service.decide(owner, asked?.id as string, "deny", "web"),
    );
    runner.move("second");
    const refused = await runner
      .run("rm -rf scratch", "again")
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApprovalRefusedError);
    expect((refused as Error).message).toBe(DECLINED_BY_PERSON);
    expect([runner.frames(), runner.secondFrames()]).toEqual([0, 0]);
  } finally {
    runner.close();
  }
});

afterAll(async () => {
  for (const target of targets) {
    await runAsTenant(target.tenantId, async () => {
      await database
        .delete(workItems)
        .where(eq(workItems.tenantId, target.tenantId));
      await database
        .delete(registeredDevices)
        .where(eq(registeredDevices.tenantId, target.tenantId));
      await database
        .delete(devicePairCodes)
        .where(eq(devicePairCodes.tenantId, target.tenantId));
    });
    await runAsTenant("platform", async () => {
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${target.tenantId}@example.test`));
      await database.delete(users).where(eq(users.id, target.tenantId));
    });
  }
  for (const root of roots) await rm(root, { recursive: true, force: true });
  await database.$client.end({ timeout: 5 });
});
