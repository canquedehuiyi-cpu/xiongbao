import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AbstractAgent, EventType } from "@ag-ui/client";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import { createActivityStore } from "../src/activity/activity";
import {
  createDroppedTurnNotices,
  TURN_OF_REMOVED_COMPUTER,
  takeBackAcpTurns,
} from "../src/agents/acp/account-cut";
import {
  createAcpSessionHints,
  deviceAcpAgentFor,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import { createAcpRelay } from "../src/agents/acp/relay";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { createHandoffDesk } from "../src/agents/handoff";
import {
  sayWhereTurnWasAsked,
  startHandoffDelivery,
} from "../src/agents/handoff-wiring";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { loadDeviceAcpEmployee } from "../src/agents/runtime-agents";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  registeredDevices,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import { createDeviceStore } from "../src/devices/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue, WORK_OFFERED_TOPIC } from "../src/work/queue";
import {
  forEveryone,
  QUEUED_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Work handed to an external employee, waiting for its turn while the computer it works on is removed or
 * becomes another account's, and is connected again. Through the delivery the server starts
 * (`startHandoffDelivery`), which takes one hop after another, whoever's they are: the real queue, desk,
 * pairing, relay and PostgreSQL. The computer only writes down what it was sent.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const workQueue = createWorkQueue(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const board = createTaskProjector(database);
const threadRunner = new PostgresAgentRunner(database, board);
configureBotLifecycle({ database });
const suite = randomUUID().slice(0, 8);
const ROOT = "fld_0123456789abcdefghijkl";
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean | Promise<boolean>, ms = 4_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await what()) return true;
    await settle(25);
  }
  return false;
};

/** An employee still busy with another hop: it answers once it is let go. */
const slow = { id: "", started: 0, free: () => {} };
class Slow extends AbstractAgent {
  run() {
    slow.started += 1;
    return new Observable<never>((out) => {
      const say = out.next.bind(out) as (event: unknown) => void;
      const at = { threadId: this.threadId, runId: "slow" };
      say({ type: EventType.RUN_STARTED, ...at });
      slow.free = () => {
        say({ type: EventType.RUN_FINISHED, ...at });
        out.complete();
      };
    });
  }
  clone() {
    return new Slow();
  }
}

/** What was said and in which conversations; `now`: they are mid-run, and nothing can be said there. */
const said: string[] = [];
const saidIn: string[] = [];
const talking = { now: false };
const say = async ({ threadId, text }: { threadId: string; text: string }) => {
  if (talking.now) return false;
  said.push(text);
  saidIn.push(threadId);
  return true;
};
/** As the server starts it: what it says of an external employee's turn dropped while it waited. */
const tellsDropped = createDroppedTurnNotices({
  database,
  closeCard: async () => undefined,
  tell: sayWhereTurnWasAsked(database, say),
  tellAgainMs: 50,
});
const stops: (() => unknown)[] = [];
const startup = {
  async acquire<T>(open: () => Promise<T>, close: (opened: T) => unknown) {
    const opened = await open();
    stops.push(() => close(opened));
    return opened;
  },
  acquireSync<T>(open: () => T, close: (opened: T) => unknown) {
    const opened = open();
    stops.push(() => close(opened));
    return opened;
  },
};
/** A hop left by another test would take one of the few places in a sweep. */
const clear = () =>
  runAsTenant("platform", () =>
    database
      .update(workItems)
      .set({ finishedAt: new Date() })
      .where(
        and(eq(workItems.kind, "bot.message"), isNull(workItems.finishedAt)),
      ),
  );
await clear();
await startHandoffDelivery({
  config: {
    databaseUrl: testDatabaseUrl(),
    keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  },
  database,
  bootAuditStore: { insert: async () => undefined },
  actorFor: async (id: string) => ({ id, role: "user" }),
  copilotRuntime: {
    agentFor: async ({
      actor,
      botId,
    }: {
      actor: { id: string };
      botId: string;
    }) => {
      if (botId === slow.id) return new Slow();
      const employee = await loadDeviceAcpEmployee(database, botId);
      return employee && deviceAcpAgentFor(employee, { tenantId: actor.id });
    },
    history: async () => [],
    threadLock: {
      acquire: async ({ runId }: { runId: string }) => ({ runId }),
      renew: async () => undefined,
      release: async () => undefined,
    },
    threadRunner: () => threadRunner,
  },
  threadIdentity: { mint: () => randomUUID() },
  groupConversations: { announceHandoff: async () => undefined },
  channelStore: {
    signalWork: async () => undefined,
    signalBusy: async () => undefined,
    recordActivity: async () => undefined,
  },
  board,
  say,
  startup,
} as unknown as Parameters<typeof startHandoffDelivery>[0]);
const activity = createActivityStore(database);

const hired: string[] = [];
beforeEach(async () => {
  said.length = 0;
  saidIn.length = 0;
  talking.now = false;
  await clear();
});
afterAll(async () => {
  for (const stop of stops) await stop();
  await clear();
  if (hired.length > 0)
    await runAsTenant("platform", () =>
      database
        .update(agentProfiles)
        .set({ deletedAt: new Date() })
        .where(inArray(agentProfiles.agentId, hired)),
    );
  useDeviceAcp(null);
  resetBotLifecycleForTests();
  await database.$client.end({ timeout: 5 });
});

async function person(name: string) {
  const id = `hopcomp-${name}-${suite}`;
  const botId = `${id}-bot`;
  const threadId = randomUUID();
  await runAsTenant(id, async () => {
    await database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name: "Owner" });
    await database
      .insert(agents)
      .values({ id: botId, name: "员工", type: "built_in", configuration: {} });
    await database
      .insert(threads)
      .values({ id: threadId, agentId: botId, messagesSnapshot: [] });
    await database
      .insert(threadRuns)
      .values({ id: `${threadId}-r1`, threadId, agentId: botId });
  });
  return { id, botId, threadId };
}

async function scene(name: string) {
  const me = await person(name);
  const deviceId = `pc-${name}-${suite}`;
  const target = { tenantId: me.id, deviceId };
  const channel = createDeviceChannel({
    queue: createDeviceQueue(database),
    authorize: (to, version) => store.isRegistered(to, version),
  });
  const store = createDeviceStore(database, {
    onRevoked: (to) => channel.revoke(to),
  });
  const pairs = async (who: string) => {
    const { code } = await store.mintPairCode(who, who);
    expect(
      await store.redeemPairCode({
        code,
        deviceId,
        name: "电脑",
        platform: "win32",
      }),
    ).not.toBeNull();
    // What the computer reports as it connects: an account that is back has its folders again.
    await runAsTenant(who, () =>
      database
        .update(registeredDevices)
        .set({ roots: [{ ref: ROOT, name: "web" }], lastSeenAt: new Date() })
        .where(
          and(
            eq(registeredDevices.tenantId, who),
            eq(registeredDevices.deviceId, deviceId),
          ),
        ),
    );
  };
  const frames: Record<string, unknown>[] = [];
  const turns = createAcpTurnStore(database);
  const relay = createAcpRelay({
    channel,
    turns,
    startQueuedTurn: async () => undefined,
    log: () => undefined,
  } as unknown as Parameters<typeof createAcpRelay>[0]);
  useDeviceAcp({
    relay,
    turns,
    channel,
    sessions: createAcpSessionHints(),
  } as never);
  const behaves = { fails: false };
  const up = (frame: Record<string, unknown>) =>
    queueMicrotask(() =>
      relay.fromRunner(
        {
          ...target,
          connectionId: channel.connectionOf(target) ?? undefined,
        } as never,
        frame,
      ),
    );
  const online = async () => {
    const [row] = await runAsTenant(me.id, () =>
      database
        .select()
        .from(registeredDevices)
        .where(
          and(
            eq(registeredDevices.tenantId, me.id),
            eq(registeredDevices.deviceId, deviceId),
          ),
        ),
    );
    channel.attach(
      target,
      {
        send(raw) {
          const frame = JSON.parse(raw) as Record<string, unknown>;
          if (!String(frame.type).startsWith("acp.")) return;
          frames.push(frame);
          const { agentId, threadId, turnId } = frame;
          if (frame.type === "acp.open")
            up({
              type: "acp.session",
              agentId,
              threadId,
              sessionId: "s",
              loaded: true,
            });
          if (frame.type === "acp.prompt")
            up({
              type: "acp.turn.end",
              agentId,
              threadId,
              turnId,
              stopReason: behaves.fails ? "error" : "end_turn",
            });
        },
      },
      row?.tokenHash,
    );
  };
  await pairs(me.id);
  const codex = await runAsTenant(me.id, () =>
    profiles.create({ id: me.id, role: "user" }, {
      name: `小码${name}${suite}`,
      title: "工程师",
      roleDescription: "写代码",
      visibility: "private",
      external: {
        deviceId,
        harness: "codex",
        workdirRef: ROOT,
        permissions: {
          editInside: "direct",
          touchOutside: "ask",
          runCommand: "dangerous",
          network: "ask",
          push: "ask",
        },
      },
    } as never),
  );
  hired.push(codex.id);
  await online();
  const desk = createHandoffDesk({
    queue: workQueue,
    profiles,
    mayAddress: async () => true,
    actorFor: async (id: string) => ({ id, role: "user" }),
    auditStore: { insert: async () => undefined },
    caps: { maxDepth: 2, maxPerRun: 3 },
  } as unknown as Parameters<typeof createHandoffDesk>[0]);
  const handsOver = async () => {
    const out = await runAsTenant(me.id, () =>
      desk.send({
        from: {
          actorId: me.id,
          botId: me.botId,
          threadId: me.threadId,
          runId: `${me.threadId}-r1`,
          depth: 0,
        } as never,
        target: codex.name,
        envelope: { task: "删掉旧项目" } as never,
      }),
    );
    expect(out.ok).toBe(true);
  };
  const mine = and(
    eq(workItems.tenantId, me.id),
    eq(workItems.kind, "bot.message"),
    sql`${workItems.payload}->>'toBotId' = ${codex.id}`,
  );
  const homeward = and(
    eq(workItems.tenantId, me.id),
    eq(workItems.kind, "bot.message"),
    sql`${workItems.payload}->>'answerIn' = ${me.threadId}`,
  );
  const hop = () =>
    runAsTenant(
      me.id,
      async () => (await database.select().from(workItems).where(mine))[0],
    );
  return {
    /** How the activity page has the hop. */
    shown: async () =>
      runAsTenant(me.id, async () => {
        const all = await activity.forBot(me.id, me.botId);
        return [...all.inProgress, ...all.scheduled, ...all.completed]
          .filter(({ kind }) => kind === "handoff")
          .map(({ status }) => status);
      }),
    me,
    codex,
    deviceId,
    pairs,
    online,
    /** Switched off: still theirs. */
    off: () => channel.revoke(target),
    /** What waits at the external employee for its computer. */
    waiting: async () =>
      (
        await runAsTenant(me.id, () =>
          database.select().from(acpTurns).where(eq(acpTurns.tenantId, me.id)),
        )
      ).map(({ status }) => status),
    /** As the queue leaves it where a hop is put back (`release`). */
    saysWhyPutBack: (why: string) =>
      runAsTenant("platform", () =>
        database.update(workItems).set({ lastError: why }).where(mine),
      ),
    /** The employee's answer on its way to the conversation that asked. */
    goingHome: async () =>
      (
        await runAsTenant(me.id, () =>
          database.select().from(workItems).where(homeward),
        )
      ).map((row) => ({ over: row.finishedAt !== null, why: row.lastError })),
    /** Behind somebody else's long hop, say. */
    stillOnItsWay: () =>
      runAsTenant("platform", () =>
        database
          .update(workItems)
          .set({
            finishedAt: null,
            claimedBy: null,
            runAt: sql`now() + interval '1 hour'`,
          })
          .where(homeward),
      ),
    /** A day later the hop's row is gone. */
    sweptAway: () =>
      runAsTenant("platform", () => database.delete(workItems).where(mine)),
    behaves,
    handsOver,
    over: async () => (await hop())?.finishedAt != null,
    /** Not done, and put back to be tried again. */
    failed: async () => (await hop())?.lastError != null,
    /** It is due now, and the delivery is told so rather than finds out. */
    minuteLater: () =>
      runAsTenant("platform", async () => {
        await database.update(workItems).set({ runAt: sql`now()` }).where(mine);
        await database.execute(
          sql`select pg_notify(${WORK_OFFERED_TOPIC}, 'bot.message')`,
        );
      }),
    prompts: () => frames.filter(({ type }) => type === "acp.prompt").length,
    removes: async () => {
      const row = (await store.list(me.id)).find(
        (each) => each.deviceId === deviceId,
      );
      expect(await store.remove(me.id, row?.id ?? "")).toBe(true);
    },
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** Somebody else's hop is being answered, and this server takes one at a time. */
async function busyWithSomebodyElse(name: string) {
  const other = await person(`${name}-other`);
  slow.id = other.botId;
  slow.started = 0;
  await runAsTenant(other.id, () =>
    workQueue.offer({
      kind: "bot.message",
      key: `slow:${randomUUID()}`,
      payload: {
        fromBotId: `${other.botId}-x`,
        toBotId: other.botId,
        actorId: other.id,
        threadId: other.threadId,
        runId: "r",
        depth: 1,
        task: "慢慢做",
      },
    }),
  );
  expect(await until(() => slow.started === 1)).toBe(true);
}

const back = async (here: Scene) => {
  await here.pairs(here.me.id);
  await here.online();
};
const CHANGES: [string, boolean, (here: Scene) => Promise<void>][] = [
  ["nothing became of it", true, async () => undefined],
  ["it was connected once more", true, back],
  [
    "it was removed",
    false,
    async (here) => {
      await here.removes();
      await back(here);
    },
  ],
  [
    "another account had it",
    false,
    async (here) => {
      await here.pairs((await person(`${here.deviceId}-other`)).id);
      await back(here);
    },
  ],
];
const removedAndBack = CHANGES[2]?.[2] as (here: Scene) => Promise<void>;

for (const [n, [what, begins, change]] of CHANGES.entries())
  test(`work for an external employee waits behind another hop, ${what}, and the computer is here: ${begins ? "begun" : "not begun, and said so"}`, async () => {
    const here = await scene(`waits-${n}`);
    await busyWithSomebodyElse(`waits-${n}`);
    await here.handsOver();
    await change(here);
    expect(here.prompts()).toBe(0);
    slow.free();
    expect(await until(here.over)).toBe(true);
    expect(here.prompts()).toBe(begins ? 1 : 0);
    expect(said).toEqual(
      begins
        ? []
        : [expect.stringContaining(`交给${here.codex.name}的这件活还没开始`)],
    );
    expect(saidIn).toEqual(begins ? [] : [here.me.threadId]);
    expect(await here.shown()).toEqual([begins ? "delivered" : "stopped"]);
  });

for (const [n, [what, begins, change]] of CHANGES.entries())
  test(`work for an external employee went wrong and is to be tried again, ${what}, and the computer is here: ${begins ? "begun again" : "not begun again, and they are asked to look first"}`, async () => {
    const here = await scene(`again-${n}`);
    here.behaves.fails = true;
    await here.handsOver();
    expect(await until(here.failed)).toBe(true);
    expect(here.prompts()).toBe(1);
    await change(here);
    here.behaves.fails = false;
    await here.minuteLater();
    expect(await until(here.over)).toBe(true);
    expect(here.prompts()).toBe(begins ? 2 : 1);
    expect(said).toEqual(begins ? [] : [expect.stringContaining("请先核对")]);
    expect(await here.shown()).toEqual([begins ? "delivered" : "stopped"]);
  });

test("the conversation that asked is mid-run as its turn comes: it is not begun, and is over once that can be said", async () => {
  const here = await scene("mid-run");
  await busyWithSomebodyElse("mid-run");
  await here.handsOver();
  await removedAndBack(here);
  talking.now = true;
  slow.free();
  expect(await until(here.failed)).toBe(true);
  expect(said).toEqual([]);
  talking.now = false;
  await here.minuteLater();
  expect(await until(here.over)).toBe(true);
  expect(here.prompts()).toBe(0);
  expect(said).toEqual([expect.stringContaining("还没开始")]);
});

/** Handed over while the computer is off: the hop is over, and the turn waits at the external employee. */
async function handedOverWhileOff(name: string) {
  const here = await scene(name);
  here.off();
  await here.handsOver();
  expect(await until(here.over)).toBe(true);
  expect(await here.waiting()).toEqual(["queued"]);
  expect(await here.shown()).toEqual(["queued"]);
  return here;
}
/** The same, but a first try began, and went wrong: it is the second that found the computer off. */
async function triedAndThenOff(name: string) {
  const here = await scene(name);
  here.behaves.fails = true;
  await here.handsOver();
  expect(await until(here.failed)).toBe(true);
  expect(here.prompts()).toBe(1);
  here.off();
  await here.minuteLater();
  expect(await until(here.over)).toBe(true);
  expect(await here.waiting()).toContain("queued");
  return here;
}
const isToldWhereItWasAsked = async (here: Scene, why = "那台电脑就被移除") => {
  expect(here.prompts()).toBe(0);
  expect(said).toEqual([
    expect.stringContaining(`交给${here.codex.name}的这件活还没开始，${why}`),
  ]);
  expect(saidIn).toEqual([here.me.threadId]);
};

for (const [n, [what, waits, change]] of CHANGES.entries())
  test(`the computer was off as the work was handed over, ${what}: ${waits ? "it still waits" : "over, and said where it was asked"}`, async () => {
    const here = await handedOverWhileOff(`off-${n}`);
    await change(here);
    await tellsDropped(here.me.id);
    if (waits) {
      expect(await here.waiting()).toEqual(["queued"]);
      expect(said).toEqual([]);
      expect(await here.shown()).toEqual(["queued"]);
      return;
    }
    await isToldWhereItWasAsked(here);
    expect(await here.waiting()).toEqual(["cancelled"]);
    expect(await here.shown()).toEqual(["stopped"]);
    // Once.
    await tellsDropped(here.me.id);
    expect(said).toHaveLength(1);
  });

test("the same with the conversation that asked mid-run: said there once it is over", async () => {
  const here = await handedOverWhileOff("off-mid-run");
  talking.now = true;
  await removedAndBack(here);
  await tellsDropped(here.me.id);
  expect(said).toEqual([]);
  talking.now = false;
  expect(await until(() => said.length > 0)).toBe(true);
  await isToldWhereItWasAsked(here);
  expect(await here.shown()).toEqual(["stopped"]);
});

test("the same a day later, with the hop's row swept away: still said where it was asked", async () => {
  const here = await handedOverWhileOff("off-swept");
  await here.sweptAway();
  await here.removes();
  await tellsDropped(here.me.id);
  await isToldWhereItWasAsked(here);
});

test("their whole account is cut instead: said where it was asked, and not shown as delivered", async () => {
  const here = await handedOverWhileOff("off-cut");
  await runAsTenant(here.me.id, () =>
    takeBackAcpTurns(database, here.me.id, { keepOwn: false }),
  );
  await tellsDropped(here.me.id);
  await isToldWhereItWasAsked(here, "熊宝账号就停用或注销了");
  expect(await here.shown()).toEqual(["stopped"]);
});

test("their whole account was disabled and is back: said where it was asked and to whom it went, and not shown as delivered", async () => {
  const here = await handedOverWhileOff("off-disabled");
  await suspendTenant(database, here.me.id, { id: "boss" });
  await tellsDropped(here.me.id);
  expect(said).toEqual([]);
  await restoreTenant(database, here.me.id);
  await tellsDropped(here.me.id);
  const told = `交给${here.codex.name}的这件活还没开始就作废了`;
  expect(said).toEqual([expect.stringContaining(`账号停用过，${told}`)]);
  expect(saidIn).toEqual([here.me.threadId]);
  expect(await here.shown()).toEqual(["stopped"]);
  // In a group nobody reads whose account it was.
  expect(forEveryone(said[0] ?? "").startsWith(told)).toBe(true);
  await here.online();
  expect(here.prompts()).toBe(0);
});

test("the same when a first try had begun and the computer was off for the second: they are asked to look first", async () => {
  const here = await triedAndThenOff("tried-disabled");
  await suspendTenant(database, here.me.id, { id: "boss" });
  await restoreTenant(database, here.me.id);
  await tellsDropped(here.me.id);
  expect(said).toEqual([
    expect.stringMatching(
      new RegExp(
        `^账号停用过，交给${here.codex.name}的这件活还没开始就作废了，.*请先看看`,
      ),
    ),
  ]);
  expect(saidIn).toEqual([here.me.threadId]);
  expect(await here.shown()).toEqual(["stopped"]);
});

for (const [what, swept] of [
  ["soon", false],
  ["a day later, with the hop's row swept away", true],
] as const)
  test(`a first try had begun and the computer was off for the second, and it is removed ${what}: they are asked to look first`, async () => {
    const here = await triedAndThenOff(`tried-${swept}`);
    if (swept) await here.sweptAway();
    await removedAndBack(here);
    await tellsDropped(here.me.id);
    expect(here.prompts()).toBe(1);
    expect(said).toEqual([
      expect.stringMatching(
        new RegExp(`^交给${here.codex.name}的这件活还没做完，.*请先核对`),
      ),
    ]);
    expect(saidIn).toEqual([here.me.threadId]);
    if (!swept) expect(await here.shown()).toEqual(["stopped"]);
  });

test("a first try had begun, the computer was off for the second, and their account is cut: not said to be unbegun", async () => {
  const here = await triedAndThenOff("tried-cut");
  await runAsTenant(here.me.id, () =>
    takeBackAcpTurns(database, here.me.id, { keepOwn: false }),
  );
  await tellsDropped(here.me.id);
  expect(said).toEqual([
    QUEUED_CUT_REASON.replace("这件活", `交给${here.codex.name}的这件活`),
  ]);
  expect(saidIn).toEqual([here.me.threadId]);
  expect(await here.shown()).toEqual(["stopped"]);
});

test("the hop was put back once before anything began, and its row still says why: not begun, and not shown as delivered", async () => {
  const here = await scene("off-put-back");
  here.off();
  await busyWithSomebodyElse("off-put-back");
  await here.handsOver();
  await here.saysWhyPutBack("the database went away");
  slow.free();
  expect(await until(here.over)).toBe(true);
  await here.removes();
  await tellsDropped(here.me.id);
  await isToldWhereItWasAsked(here);
  expect(await here.shown()).toEqual(["stopped"]);
});

test("that it will go on once the computer is back is still on its way as it is dropped: it is not said after that", async () => {
  const here = await handedOverWhileOff("off-on-its-way");
  expect(await until(async () => (await here.goingHome()).length > 0)).toBe(
    true,
  );
  await here.stillOnItsWay();
  await here.removes();
  await tellsDropped(here.me.id);
  await isToldWhereItWasAsked(here);
  expect(await here.goingHome()).toEqual([
    { over: true, why: TURN_OF_REMOVED_COMPUTER },
  ]);
});

test("asked of the external employee itself: said in its own conversation, as ever", async () => {
  const here = await scene("off-direct");
  const threadId = randomUUID();
  await runAsTenant(here.me.id, async () => {
    await database
      .insert(threads)
      .values({ id: threadId, agentId: here.codex.id, messagesSnapshot: [] });
    await createAcpTurnStore(database).enqueue({
      tenantId: here.me.id,
      agentId: here.codex.id,
      threadId,
      deviceId: here.deviceId,
      turnId: randomUUID(),
      prompt: { content: [], runRef: randomUUID() },
    });
  });
  await here.removes();
  await tellsDropped(here.me.id);
  expect(said).toEqual([TURN_OF_REMOVED_COMPUTER]);
  expect(saidIn).toEqual([threadId]);
});
