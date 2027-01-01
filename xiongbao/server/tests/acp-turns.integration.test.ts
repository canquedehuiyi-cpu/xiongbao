import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import {
  createDroppedTurnNotices,
  type DroppedTurn,
  TURN_OF_REMOVED_COMPUTER,
  takeBackAcpTurns,
} from "../src/agents/acp/account-cut";
import { createAcpRelay } from "../src/agents/acp/relay";
import {
  type AcpTurnRow,
  acpPromptOf,
  createAcpTurnStore,
} from "../src/agents/acp/turns";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agents,
  tasks,
  threads,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { dropWaiting } from "../src/devices/queue";
import { runAsTenant } from "../src/tenant/context";
import type { SignedInWith } from "../src/tenant/sign-in-frame";
import { writeTakenBack } from "../src/threads/called-off";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 外部员工的轮次表（turns.ts）和它上面的路由（relay.ts），真库。
 * 每个用例用自己的租户，互不依赖先后。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createAcpTurnStore(database);
const suite = `acp-${randomUUID().slice(0, 8)}`;
const people: string[] = [];
const employees: string[] = [];

afterAll(async () => {
  await runAsTenant("platform", async () => {
    await database.delete(acpTurns).where(inArray(acpTurns.tenantId, people));
    await database.delete(users).where(inArray(users.id, people));
    await database.delete(agents).where(inArray(agents.id, employees));
  });
  await database.$client.close();
});

async function person(): Promise<string> {
  const id = `${suite}-user-${randomUUID()}`;
  people.push(id);
  await runAsTenant(id, () =>
    database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name: "ACP Turns Test" }),
  );
  return id;
}

const turnId = () => `turn-${randomUUID()}`;

async function enqueue(
  tenantId: string,
  lane: { agentId?: string; threadId?: string; deviceId?: string } = {},
): Promise<string> {
  const id = turnId();
  await store.enqueue({
    tenantId,
    agentId: lane.agentId ?? "agent-1",
    threadId: lane.threadId ?? "thread-1",
    deviceId: lane.deviceId ?? "laptop",
    turnId: id,
    prompt: [{ type: "text", text: id }],
  });
  return id;
}

const setStatus = (
  tenantId: string,
  id: string,
  status: AcpTurnRow["status"],
  lastSeq?: number,
) => store.setStatus(tenantId, id, status, lastSeq);

function relayFor(tenantId: string) {
  const started: AcpTurnRow[] = [];
  const logs: string[] = [];
  const relay = createAcpRelay({
    channel: {
      notify: () => true,
      isReachable: () => true,
      connectionOf: () => "conn-1",
    },
    turns: store,
    startQueuedTurn: async (row) => {
      started.push(row);
    },
    log: (message) => logs.push(message),
  });
  return {
    relay,
    started,
    logs,
    target: { tenantId, deviceId: "laptop" },
  };
}

test("a removed computer takes along what was queued for it: told once, and not begun when it is paired again", async () => {
  const owner = await person();
  const other = await person();
  const queued = await enqueue(owner);
  const running = await enqueue(owner, { threadId: "thread-2" });
  await setStatus(owner, running, "running");
  const elsewhere = await enqueue(owner, { deviceId: "desk" });
  const theirs = await enqueue(other);
  const { relay, started, target } = relayFor(owner);
  await runAsTenant(owner, () =>
    database.transaction((transaction) => dropWaiting(transaction, target)),
  );
  const statusOf = async (tenantId: string, id: string) =>
    (await store.get(tenantId, id))?.status;
  expect(await statusOf(owner, queued)).toBe("cancelled");
  expect(await statusOf(owner, running)).toBe("running");
  expect(await statusOf(owner, elsewhere)).toBe("queued");
  expect(await statusOf(other, theirs)).toBe("queued");
  expect(await relay.resumeQueued(target)).toBe(0);
  expect(started).toEqual([]);
  const told: DroppedTurn[] = [];
  const tell = createDroppedTurnNotices({
    database,
    closeCard: async () => undefined,
    tell: async (turn) => told.push(turn) > 0,
  });
  await tell(owner);
  await tell(owner);
  expect(told.map(({ turnId: id, text }) => [id, text])).toEqual([
    [queued, TURN_OF_REMOVED_COMPUTER],
  ]);
});

describe("the 熊宝 account is cut", () => {
  const asked = async (
    tenantId: string,
    via: SignedInWith | "before",
    status: AcpTurnRow["status"] = "queued",
  ) => {
    const id = turnId();
    const content = [{ type: "text", text: id }];
    await store.enqueue({
      tenantId,
      agentId: "agent-1",
      threadId: `thread-${id}`,
      deviceId: "laptop",
      turnId: id,
      prompt:
        via === "before"
          ? content
          : { content, runRef: `run-${id}`, signedInWith: via },
    });
    if (status !== "queued") await setStatus(tenantId, id, status);
    return id;
  };
  const cut = (tenantId: string, keepOwn = true) =>
    runAsTenant(tenantId, () =>
      database.transaction((tx) => takeBackAcpTurns(tx, tenantId, { keepOwn })),
    );
  const stateOf = async (tenantId: string, id: string) => {
    const row = await store.get(tenantId, id);
    if (!row) throw new Error("no turn");
    return [row.status, acpPromptOf(row).accountCut === true] as const;
  };

  test("what was queued by it, or by nobody knows whom, is cancelled; what the computer has is marked; the original sign-in's stays", async () => {
    const owner = await person();
    const other = await person();
    const [mail, bear, unknown, before] = [
      await asked(owner, "own"),
      await asked(owner, "xiongbao"),
      await asked(owner, "unknown"),
      await asked(owner, "before"),
    ];
    const running = await asked(owner, "xiongbao", "running");
    const mine = await asked(owner, "own", "awaiting");
    const over = await asked(owner, "xiongbao", "done");
    const theirs = await asked(other, "xiongbao");
    await cut(owner);
    await cut(owner);
    for (const id of [bear, unknown, before])
      expect(await stateOf(owner, id)).toEqual(["cancelled", true]);
    expect(await stateOf(owner, running)).toEqual(["running", true]);
    expect(await stateOf(owner, mail)).toEqual(["queued", false]);
    expect(await stateOf(owner, mine)).toEqual(["awaiting", false]);
    expect(await stateOf(owner, over)).toEqual(["done", false]);
    expect(await stateOf(other, theirs)).toEqual(["queued", false]);
    // What was asked is still there to read.
    const row = await store.get(owner, before);
    expect(row && acpPromptOf(row).content).toEqual([
      { type: "text", text: before },
    ]);
    // Where no other sign-in is left, nothing stays.
    await cut(owner, false);
    expect(await stateOf(owner, mail)).toEqual(["cancelled", true]);
    expect(await stateOf(owner, mine)).toEqual(["awaiting", true]);
  });

  test("claimed at that very moment and put back: cancelled, not queued again", async () => {
    const owner = await person();
    const dropped: string[] = [];
    const turns = createAcpTurnStore(database, {
      onDropped: (tenantId) => dropped.push(tenantId),
    });
    const [bear, mail] = [
      await asked(owner, "xiongbao"),
      await asked(owner, "own"),
    ];
    for (const id of [bear, mail])
      expect(await turns.claim(owner, id)).not.toBeNull();
    await cut(owner);
    for (const id of [bear, mail]) await turns.unclaim(owner, id);
    expect(await stateOf(owner, bear)).toEqual(["cancelled", true]);
    expect(await stateOf(owner, mail)).toEqual(["queued", false]);
    expect(dropped).toEqual([owner]);
  });

  test("asked for by it and only stored after the cut: refused", async () => {
    const owner = await person();
    await runAsTenant(owner, () =>
      database.insert(xiongbaoAccountLinks).values({
        userId: owner,
        accountId: owner,
        userName: "小王",
        disabled: true,
      }),
    );
    await expect(asked(owner, "xiongbao")).rejects.toThrow("is cut");
    expect(await stateOf(owner, await asked(owner, "own"))).toEqual([
      "queued",
      false,
    ]);
  });

  test("its conversation is told once, later when it is busy or the telling failed", async () => {
    const owner = await person();
    const [first, second] = [
      await asked(owner, "xiongbao"),
      await asked(owner, "xiongbao"),
    ];
    await asked(owner, "xiongbao", "running");
    await cut(owner);
    const closed: string[] = [];
    const told: string[] = [];
    let answer: (turn: DroppedTurn) => Promise<boolean> = async () => false;
    const tell = createDroppedTurnNotices({
      database,
      closeCard: async (_tenant, runRef) => void closed.push(runRef),
      tell: async (turn) => {
        const said = await answer(turn);
        if (said) told.push(turn.turnId);
        return said;
      },
    });
    await tell(owner);
    expect(told).toEqual([]);
    answer = async ({ turnId: id }) => {
      if (id === first) throw new Error("no such conversation");
      return true;
    };
    await tell(owner);
    expect(told).toEqual([second]);
    answer = async () => true;
    await tell(owner);
    await tell(owner);
    expect(told).toEqual([second, first]);
    expect(new Set(closed)).toEqual(new Set([`run-${first}`, `run-${second}`]));
  });

  test("没说成的，不用等电脑再连上，过一会自己再说", async () => {
    const owner = await person();
    const turn = await asked(owner, "xiongbao");
    await cut(owner);
    const told: string[] = [];
    let tries = 0;
    const tell = createDroppedTurnNotices({
      database,
      closeCard: async () => undefined,
      tell: async ({ turnId: id }) => {
        // 对话正忙两次，第三次才说成。
        if (++tries < 3) return false;
        told.push(id);
        return true;
      },
      tellAgainMs: 5,
    });
    await tell(owner);
    expect(told).toEqual([]);
    for (let i = 0; i < 200 && told.length === 0; i++) await Bun.sleep(10);
    expect(told).toEqual([turn]);
    // 说成了就不再说。
    await Bun.sleep(50);
    expect(tries).toBe(3);
  });
});

describe("acp turn store", () => {
  test("enqueue is idempotent and reads are scoped to the tenant", async () => {
    const owner = await person();
    const stranger = await person();
    const id = await enqueue(owner);
    await store.enqueue({
      tenantId: owner,
      agentId: "agent-1",
      threadId: "thread-1",
      deviceId: "laptop",
      turnId: id,
      prompt: [{ type: "text", text: "again" }],
    });
    const row = await store.get(owner, id);
    expect(row?.status).toBe("queued");
    expect(row?.prompt).toEqual([{ type: "text", text: id }]);
    expect(await store.get(stranger, id)).toBeNull();
    expect(await store.claim(stranger, id)).toBeNull();
    expect((await store.get(owner, id))?.status).toBe("queued");
  });

  test("nextForThread is the oldest queued turn of the lane, and none while one of it is active", async () => {
    const owner = await person();
    const first = await enqueue(owner);
    const second = await enqueue(owner);
    const otherAgent = await enqueue(owner, { agentId: "agent-2" });
    expect(
      (await store.nextForThread(owner, "thread-1", "agent-1"))?.turnId,
    ).toBe(first);
    await setStatus(owner, first, "awaiting");
    expect(await store.nextForThread(owner, "thread-1", "agent-1")).toBeNull();
    // Another employee in the same group thread is its own lane.
    expect(
      (await store.nextForThread(owner, "thread-1", "agent-2"))?.turnId,
    ).toBe(otherAgent);
    await setStatus(owner, first, "done");
    expect(
      (await store.nextForThread(owner, "thread-1", "agent-1"))?.turnId,
    ).toBe(second);
  });

  test("a final status is never changed, and lastSeq only grows", async () => {
    const owner = await person();
    const id = await enqueue(owner);
    expect(await setStatus(owner, id, "running", 4)).toBeTrue();
    await store.recordSeq(owner, id, 2);
    expect((await store.get(owner, id))?.lastSeq).toBe(4);
    expect(await setStatus(owner, id, "interrupted", 7)).toBeTrue();
    expect(await setStatus(owner, id, "done")).toBeFalse();
    expect(await setStatus(owner, id, "running")).toBeFalse();
    const row = await store.get(owner, id);
    expect(row?.status).toBe("interrupted");
    expect(row?.lastSeq).toBe(7);
  });

  test("setStatus naming another tenant changes nothing", async () => {
    const owner = await person();
    const stranger = await person();
    const id = await enqueue(owner);
    expect(await setStatus(stranger, id, "done")).toBeFalse();
    // Whatever frame the caller is in, only the tenant it names.
    expect(
      await runAsTenant("platform", () =>
        store.setStatus(stranger, id, "done"),
      ),
    ).toBeFalse();
    expect((await store.get(owner, id))?.status).toBe("queued");
  });

  test("countQueued counts what the device has not taken yet", async () => {
    const owner = await person();
    const queued = await enqueue(owner);
    const sent = await enqueue(owner, { threadId: "thread-2" });
    const running = await enqueue(owner, { threadId: "thread-3" });
    await enqueue(owner, { agentId: "agent-2" });
    await setStatus(owner, sent, "sent");
    await setStatus(owner, running, "running");
    expect(await store.countQueued(owner, "agent-1")).toBe(2);
    await setStatus(owner, queued, "cancelled");
    expect(await store.countQueued(owner, "agent-1")).toBe(1);
  });

  test("queuedForDevice and activeForDevice list one device's turns, oldest first", async () => {
    const owner = await person();
    const a = await enqueue(owner);
    const b = await enqueue(owner, { threadId: "thread-2" });
    const elsewhere = await enqueue(owner, { deviceId: "desktop" });
    const busy = await enqueue(owner, { threadId: "thread-3" });
    await setStatus(owner, busy, "running");
    expect(
      (await store.queuedForDevice(owner, "laptop")).map((r) => r.turnId),
    ).toEqual([a, b]);
    expect(
      (await store.activeForDevice(owner, "laptop")).map((r) => r.turnId),
    ).toEqual([busy]);
    expect(
      (await store.queuedForDevice(owner, "desktop")).map((r) => r.turnId),
    ).toEqual([elsewhere]);
  });

  test("claim takes a queued turn once; unclaim puts a sent one back", async () => {
    const owner = await person();
    const id = await enqueue(owner);
    const [one, two] = await Promise.all([
      store.claim(owner, id),
      store.claim(owner, id),
    ]);
    // Typed, because `["sent", undefined]` on its own widens to `(string | undefined)[]` and then
    // `toEqual` cannot tell it is the same domain the claim returns.
    const expected: (AcpTurnRow["status"] | undefined)[] = ["sent", undefined];
    expect([one?.status, two?.status].sort()).toEqual(expected.sort());
    // When it was handed over: its time runs from there, whichever run follows it.
    const { claimedAt } = acpPromptOf((one ?? two) as AcpTurnRow);
    expect(Math.abs(Date.now() - Number(claimedAt))).toBeLessThan(5_000);
    await store.unclaim(owner, id);
    expect((await store.get(owner, id))?.status).toBe("queued");
    await setStatus(owner, id, "running");
    await store.unclaim(owner, id);
    expect((await store.get(owner, id))?.status).toBe("running");
  });

  test("openInLane is null for a lane this device never had", async () => {
    const owner = await person();
    const id = await enqueue(owner);
    expect(
      (await store.openInLane(owner, "laptop", "agent-1", "thread-1"))?.map(
        (r) => r.turnId,
      ),
    ).toEqual([id]);
    await setStatus(owner, id, "done");
    expect(
      await store.openInLane(owner, "laptop", "agent-1", "thread-1"),
    ).toEqual([]);
    expect(
      await store.openInLane(owner, "desktop", "agent-1", "thread-1"),
    ).toBeNull();
    expect(
      await store.openInLane(owner, "laptop", "agent-2", "thread-1"),
    ).toBeNull();
  });
});

describe("acp relay on the real store", () => {
  test("a frame for another tenant's turn is dropped", async () => {
    const owner = await person();
    const intruder = await person();
    const id = await enqueue(owner);
    await setStatus(owner, id, "running");
    const { relay, logs } = relayFor(intruder);
    const heard: unknown[] = [];
    relay.subscribe(id, (frame) => heard.push(frame));
    // The intruder's own device, same device id, frames naming the owner's turn.
    const from = { tenantId: intruder, deviceId: "laptop" };
    relay.fromRunner(from, {
      type: "acp.update",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: id,
      seq: 1,
      update: { sessionUpdate: "agent_message_chunk" },
    });
    relay.fromRunner(from, {
      type: "acp.turn.end",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: id,
      stopReason: "end_turn",
      interrupted: false,
    });
    relay.fromRunner(from, {
      type: "acp.inventory",
      instanceId: "x",
      turns: [],
      requestIds: [],
    });
    expect(await relay.drain(from)).toBeTrue();
    expect(heard).toEqual([]);
    expect(logs.length).toBe(2);
    const row = await store.get(owner, id);
    expect(row?.status).toBe("running");
    expect(row?.lastSeq).toBe(0);
  });

  test("resumeQueued starts queued turns per thread in creation order, one at a time per thread", async () => {
    const owner = await person();
    const { relay, started, target } = relayFor(owner);
    const first = await enqueue(owner);
    const second = await enqueue(owner);
    const third = await enqueue(owner);
    expect(await relay.resumeQueued(target)).toBe(1);
    expect(await relay.resumeQueued(target)).toBe(0);
    expect(started.map((row) => row.turnId)).toEqual([first]);
    expect((await store.get(owner, first))?.status).toBe("sent");
    const end = (id: string) => ({
      type: "acp.turn.end",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: id,
      stopReason: "end_turn",
      interrupted: false,
    });
    // An end lets the thread's next turn go, without waiting for a heartbeat.
    relay.fromRunner(target, end(first));
    await relay.drain(target);
    await Bun.sleep(50);
    await relay.drain(target);
    expect(started.map((row) => row.turnId)).toEqual([first, second]);
    relay.fromRunner(target, end(second));
    await relay.drain(target);
    await Bun.sleep(50);
    await relay.drain(target);
    expect(started.map((row) => row.turnId)).toEqual([first, second, third]);
    expect((await store.get(owner, first))?.status).toBe("done");
  });

  test("a paused employee's turn stays queued while the computer comes and goes, and starts once it is resumed", async () => {
    const owner = await person();
    const { relay, started, target } = relayFor(owner);
    const employee = `${suite}-paused-${randomUUID()}`;
    employees.push(employee);
    await runAsTenant(owner, () =>
      database.insert(agents).values({
        id: employee,
        name: "外部员工",
        type: "built_in",
        configuration: {},
      }),
    );
    const lifecycle = createBotLifecycleStore(database);
    const held = await enqueue(owner, { agentId: employee, threadId: "held" });
    const other = await enqueue(owner, { threadId: "other" });
    await runAsTenant(owner, () => lifecycle.pause(owner, employee));
    expect(await relay.resumeQueued(target)).toBe(1);
    expect(await relay.resumeQueued(target)).toBe(0);
    expect(started.map((row) => row.turnId)).toEqual([other]);
    expect((await store.get(owner, held))?.status).toBe("queued");
    await runAsTenant(owner, () => lifecycle.resume(owner, employee));
    expect(await relay.resumeQueued(target)).toBe(1);
    expect(started.map((row) => row.turnId)).toEqual([other, held]);
  });

  const ofRun = (owner: string, runRef: string, thread = "thread-1") => {
    const id = turnId();
    return {
      id,
      queued: () =>
        store.enqueue({
          tenantId: owner,
          agentId: "agent-1",
          threadId: thread,
          deviceId: "laptop",
          turnId: id,
          prompt: { content: [{ type: "text", text: id }], runRef },
        }),
    };
  };

  test("the turns of a run that are not over: those it queued and the one it follows, its tenant's only", async () => {
    const owner = await person();
    const other = await person();
    const run = `run-${randomUUID()}`;
    const first = ofRun(owner, run);
    const second = ofRun(owner, run, "thread-2");
    const over = ofRun(owner, run, "thread-3");
    const another = ofRun(owner, `${run}-2`);
    const theirs = ofRun(other, run);
    for (const { queued } of [first, second, over, another, theirs])
      await queued();
    await setStatus(owner, second.id, "running");
    await setStatus(owner, over.id, "done");
    const open = async (tenantId: string, runId: string) =>
      (await store.openFor(tenantId, runId)).map((row) => row.turnId);
    expect(await open(owner, run)).toEqual([first.id, second.id]);
    expect(await open(owner, `acp-${second.id}-1a2b`)).toEqual([second.id]);
    expect(await open(owner, `acp-${over.id}-1a2b`)).toEqual([]);
    expect(await open(owner, `acp-${second.id}`)).toEqual([]);
    expect(await open(other, run)).toEqual([theirs.id]);
  });

  test("ended in an error over there: kept with the turn, and only once it is over", async () => {
    const owner = await person();
    const wrong = ofRun(owner, "run-wrong");
    await wrong.queued();
    expect(await store.setStatus(owner, wrong.id, "done", 4, true)).toBeTrue();
    const kept = async () =>
      acpPromptOf((await store.get(owner, wrong.id)) as AcpTurnRow);
    expect(await kept()).toMatchObject({ runRef: "run-wrong", failed: true });
    const right = ofRun(owner, "run-right", "thread-2");
    await right.queued();
    await setStatus(owner, right.id, "done");
    expect(await store.setStatus(owner, right.id, "done", 9, true)).toBeFalse();
    expect(
      acpPromptOf((await store.get(owner, right.id)) as AcpTurnRow).failed,
    ).toBeUndefined();
  });

  test("begun under a server that did not write down when: that it had begun is kept once it is over, and not of one that had not", async () => {
    const owner = await person();
    const kept = async (id: string) =>
      acpPromptOf((await store.get(owner, id)) as AcpTurnRow).claimedAt;
    const begun = ofRun(owner, "run-begun");
    await begun.queued();
    await setStatus(owner, begun.id, "running");
    expect(await kept(begun.id)).toBeUndefined();
    await setStatus(owner, begun.id, "cancelled");
    expect(Math.abs(Date.now() - Number(await kept(begun.id)))).toBeLessThan(
      60_000,
    );
    const unbegun = ofRun(owner, "run-unbegun", "thread-2");
    await unbegun.queued();
    await setStatus(owner, unbegun.id, "cancelled");
    expect(await kept(unbegun.id)).toBeUndefined();
  });

  test("work its person stopped is not queued, neither before it is written nor while it is", async () => {
    const owner = await person();
    const stop = (runId: string) =>
      runAsTenant(owner, () =>
        writeTakenBack(database, owner, `turn:${runId}`, {
          why: "stopped",
          runId,
        }),
      );
    const before = ofRun(owner, "run-before");
    await stop("run-before");
    await expect(before.queued()).rejects.toThrow("stopped this work");
    expect(await store.get(owner, before.id)).toBeNull();

    // Stopped between the look and the write: whoever did it found no turn to cancel.
    const during = ofRun(owner, "run-during");
    const between = new Proxy(database, {
      get(of, name, receiver) {
        if (name !== "transaction") return Reflect.get(of, name, receiver);
        return async (...args: Parameters<typeof database.transaction>) => {
          const done = await of.transaction(...args);
          await stop("run-during");
          return done;
        };
      },
    });
    await expect(
      createAcpTurnStore(between).enqueue({
        tenantId: owner,
        agentId: "agent-1",
        threadId: "thread-1",
        deviceId: "laptop",
        turnId: during.id,
        prompt: { content: [], runRef: "run-during" },
      }),
    ).rejects.toThrow("stopped this work");
    expect((await store.get(owner, during.id))?.status).toBe("cancelled");
    // Other work of theirs is.
    const other = ofRun(owner, "run-other");
    await other.queued();
    expect((await store.get(owner, other.id))?.status).toBe("queued");
  });

  test("work another employee handed over keeps where it was asked; work of its own does not", async () => {
    const owner = await person();
    const askedIn = `${suite}-asked-${randomUUID().slice(0, 8)}`;
    await runAsTenant(owner, async () => {
      await database
        .insert(threads)
        .values({ id: askedIn, agentId: "agent-2" });
      for (const source of ["handoff", "chat"] as const)
        await database.insert(tasks).values({
          title: "修一下登录页",
          executorAgentId: "agent-1",
          runRef: `${askedIn}-${source}-run`,
          channelRef: askedIn,
          source,
        });
    });
    for (const source of ["handoff", "chat"] as const) {
      const turn = ofRun(owner, `${askedIn}-${source}-run`, source);
      await turn.queued();
      const prompt = acpPromptOf(
        (await store.get(owner, turn.id)) as AcpTurnRow,
      );
      expect(prompt.askedIn).toBe(source === "handoff" ? askedIn : undefined);
      expect(prompt.content).toEqual([{ type: "text", text: turn.id }]);
    }
  });

  test("a turn awaiting permission holds only its own lane", async () => {
    const owner = await person();
    const { relay, started, target } = relayFor(owner);
    const waiting = await enqueue(owner, { threadId: "thread-a" });
    await setStatus(owner, waiting, "awaiting");
    await enqueue(owner, { threadId: "thread-a" });
    const other = await enqueue(owner, { threadId: "thread-b" });
    expect(await relay.resumeQueued(target)).toBe(1);
    expect(started.map((row) => row.turnId)).toEqual([other]);
    // The other lane's turn runs while the first still waits.
    relay.fromRunner(target, {
      type: "acp.turn.ack",
      agentId: "agent-1",
      threadId: "thread-b",
      turnId: other,
    });
    expect(await relay.drain(target)).toBeTrue();
    expect((await store.get(owner, other))?.status).toBe("running");
    expect((await store.get(owner, waiting))?.status).toBe("awaiting");
    expect(await relay.resumeQueued(target)).toBe(0);
  });

  test("two threads on one device run in parallel", async () => {
    const owner = await person();
    const { relay, started, target } = relayFor(owner);
    const a1 = await enqueue(owner, { threadId: "thread-a" });
    await enqueue(owner, { threadId: "thread-a" });
    const b1 = await enqueue(owner, { threadId: "thread-b" });
    // A second employee in thread-a is its own lane too.
    const c1 = await enqueue(owner, {
      threadId: "thread-a",
      agentId: "agent-2",
    });
    expect(await relay.resumeQueued(target)).toBe(3);
    expect(started.map((row) => row.turnId).sort()).toEqual(
      [a1, b1, c1].sort(),
    );
  });
});
