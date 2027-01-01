import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createActivityStore } from "../src/activity/activity";
import {
  createAcpSessionHints,
  createAcpTurnStarter,
  deviceAcpAgentFor,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import { createAcpRelay } from "../src/agents/acp/relay";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { createHandoffDesk } from "../src/agents/handoff";
import {
  handedWorkComesBack,
  startHandoffDelivery,
} from "../src/agents/handoff-wiring";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { loadDeviceAcpEmployee } from "../src/agents/runtime-agents";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  registeredDevices,
  tasks,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import { createDeviceStore } from "../src/devices/store";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue, WORK_OFFERED_TOPIC } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Work one employee hands to an external one (Codex and the like), which works on its person's computer:
 * that computer may be off when the work is handed over, and the work may take far longer than a hop waits.
 * Through the delivery the server starts (`startHandoffDelivery`) and the starter of waiting turns
 * (`createAcpTurnStarter`), on the real queue, board, pairing, relay and PostgreSQL. Only the computer is
 * not real: it answers as `computer` says.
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
/** How long a hop waits for its answer here; the server's own wait is minutes. */
const HOP_WAITS_MS = 600;
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean | Promise<boolean>, ms = 6_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await what()) return true;
    await settle(25);
  }
  return false;
};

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
/** What a group was told: a conversation that maps to no channel of its own is a group's. */
const toldGroups: { threadId: string; agentId: string; text: string }[] = [];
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
  board,
  threadIdentity: { mint: () => randomUUID() },
  groupConversations: {
    announceHandoff: async (line: (typeof toldGroups)[number]) =>
      void toldGroups.push(line),
  },
  channelStore: {
    signalWork: async () => undefined,
    signalBusy: async () => undefined,
    recordActivity: async () => undefined,
  },
  hopWaitsMs: HOP_WAITS_MS,
  startup,
} as unknown as Parameters<typeof startHandoffDelivery>[0]);
const activity = createActivityStore(database);
const turns = createAcpTurnStore(database);
const comesBack = handedWorkComesBack(database);
const startAcpTurn = createAcpTurnStarter({
  database,
  turns,
  runner: threadRunner,
  employeeFor: (row) => loadDeviceAcpEmployee(database, row.agentId),
  abandoned: async (row, runRef) => {
    if (runRef)
      await board.finished({
        tenantId: row.tenantId,
        runRef,
        failed: true,
        onlyUnsettled: true,
      });
  },
  announce: async (answer) => void (await comesBack(answer)),
});

const hired: string[] = [];
beforeEach(async () => {
  toldGroups.length = 0;
  await clear();
});
afterAll(async () => {
  for (const stop of stops) await stop();
  await clear();
  await runAsTenant("platform", async () => {
    for (const id of hired)
      await database
        .update(agentProfiles)
        .set({ deletedAt: new Date() })
        .where(eq(agentProfiles.agentId, id));
  });
  useDeviceAcp(null);
  resetBotLifecycleForTests();
  await database.$client.end({ timeout: 5 });
});

/** A person whose employee hands work to their external one, in the conversation they have with the first. */
async function scene(name: string) {
  const id = `hopext-${name}-${suite}`;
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
  const deviceId = `pc-ext-${name}-${suite}`;
  const target = { tenantId: id, deviceId };
  const channel = createDeviceChannel({
    queue: createDeviceQueue(database),
    authorize: (to, version) => store.isRegistered(to, version),
  });
  const store = createDeviceStore(database, {
    onRevoked: (to) => channel.revoke(to),
  });
  const relay = createAcpRelay({
    channel,
    turns,
    startQueuedTurn: startAcpTurn,
    log: () => undefined,
  } as unknown as Parameters<typeof createAcpRelay>[0]);
  useDeviceAcp({
    relay,
    turns,
    channel,
    sessions: createAcpSessionHints(),
  } as never);
  const { code } = await store.mintPairCode(id, id);
  await store.redeemPairCode({
    code,
    deviceId,
    name: "电脑",
    platform: "win32",
  });
  await runAsTenant(id, () =>
    database
      .update(registeredDevices)
      .set({ roots: [{ ref: ROOT, name: "web" }], lastSeenAt: new Date() })
      .where(
        and(
          eq(registeredDevices.tenantId, id),
          eq(registeredDevices.deviceId, deviceId),
        ),
      ),
  );
  const up = (frame: Record<string, unknown>) =>
    relay.fromRunner(
      {
        ...target,
        connectionId: channel.connectionOf(target) ?? undefined,
      } as never,
      frame,
    );
  const prompts: Record<string, unknown>[] = [];
  const connects = async () => {
    const [row] = await runAsTenant(id, () =>
      database
        .select({ tokenHash: registeredDevices.tokenHash })
        .from(registeredDevices)
        .where(
          and(
            eq(registeredDevices.tenantId, id),
            eq(registeredDevices.deviceId, deviceId),
          ),
        ),
    );
    channel.attach(
      target,
      {
        send(raw) {
          const frame = JSON.parse(raw) as Record<string, unknown>;
          const { agentId, threadId: lane } = frame;
          if (frame.type === "acp.open")
            queueMicrotask(() =>
              up({
                type: "acp.session",
                agentId,
                threadId: lane,
                sessionId: "s",
                loaded: true,
              }),
            );
          if (frame.type === "acp.prompt") prompts.push(frame);
        },
      },
      row?.tokenHash,
    );
  };
  const codex = await runAsTenant(id, () =>
    profiles.create({ id, role: "user" }, {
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
  const desk = createHandoffDesk({
    queue: workQueue,
    profiles,
    mayAddress: async () => true,
    actorFor: async (who: string) => ({ id: who, role: "user" }),
    auditStore: { insert: async () => undefined },
    caps: { maxDepth: 2, maxPerRun: 3 },
  } as unknown as Parameters<typeof createHandoffDesk>[0]);
  const mine = and(
    eq(workItems.tenantId, id),
    eq(workItems.kind, "bot.message"),
    sql`${workItems.payload}->>'toBotId' = ${codex.id}`,
  );
  const at = () => {
    const { agentId, threadId: lane, turnId } = prompts.at(-1) ?? {};
    return { agentId, threadId: lane, turnId };
  };
  const computer = {
    connects: async () => {
      await connects();
      await relay.resumeQueued(target);
    },
    /** How often the computer was given the work. */
    begun: () => prompts.length,
    /** It says this in the turn it was last given. */
    says: (said: string) =>
      up({
        type: "acp.update",
        ...at(),
        seq: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: said },
        },
      }),
    /** It says this, if anything, and ends the turn it was last given. */
    ends: (said: string, stopReason = "end_turn") => {
      if (said) computer.says(said);
      up({ type: "acp.turn.end", ...at(), stopReason });
    },
  };
  return {
    id,
    codex,
    threadId,
    computer,
    handsOver: async () => {
      const out = await runAsTenant(id, () =>
        desk.send({
          from: {
            actorId: id,
            botId,
            threadId,
            runId: `${threadId}-r1`,
            depth: 0,
          } as never,
          target: codex.name,
          envelope: { task: "整理旧项目" } as never,
        }),
      );
      expect(out.ok).toBe(true);
    },
    /** What its person reads in the conversation the work was handed over in, without the numbers of a name. */
    reads: () =>
      runAsTenant(id, async () => {
        const [row] = await database
          .select({ messages: threads.messagesSnapshot })
          .from(threads)
          .where(eq(threads.id, threadId));
        return ((row?.messages ?? []) as { content: unknown }[]).map(
          ({ content }) => String(content).replaceAll(codex.name, "小码"),
        );
      }),
    /** The board's cards for the work, in the order they were filed. */
    cards: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({ status: tasks.status })
            .from(tasks)
            .where(
              and(eq(tasks.tenantId, id), eq(tasks.executorAgentId, codex.id)),
            )
            .orderBy(asc(tasks.createdAt))
        ).map(({ status }) => status),
      ),
    /** What the activity of both employees says of the work. */
    shown: () =>
      runAsTenant(id, async () => {
        const at: Record<string, string[]> = {};
        for (const who of [botId, codex.id])
          for (const [where, items] of Object.entries(
            await activity.forBot(id, who),
          ))
            for (const item of items)
              if (item.kind === "handoff" && item.title === "整理旧项目") {
                at[where] ??= [];
                at[where].push(item.status);
              }
        return at;
      }),
    /** The server that had the hop went away before it could say that the hop was over. */
    hopIsTakenUpAgain: () =>
      runAsTenant("platform", async () => {
        await database
          .update(workItems)
          .set({ finishedAt: null, claimedBy: null, leaseUntil: null })
          .where(mine);
        await database.execute(
          sql`select pg_notify(${WORK_OFFERED_TOPIC}, 'bot.message')`,
        );
      }),
    hopIsOver: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({ finishedAt: workItems.finishedAt })
            .from(workItems)
            .where(mine)
        ).every(({ finishedAt }) => finishedAt !== null),
      ),
    /** A hop put back to be tried again is due now, and the delivery is told so rather than finds out. */
    minuteLater: () =>
      runAsTenant("platform", async () => {
        await database.update(workItems).set({ runAt: sql`now()` }).where(mine);
        await database.execute(
          sql`select pg_notify(${WORK_OFFERED_TOPIC}, 'bot.message')`,
        );
      }),
  };
}

const QUEUED = "小码的电脑现在离线，这件活已排队，电脑回来后自动继续。";
const STILL = "小码还没做完这件活，做完会在这里告诉你。";

test("handed over while the computer is off: in the queue until it is back, then the answer comes to where it was asked", async () => {
  const here = await scene("off");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  expect(await here.reads()).toEqual([QUEUED]);
  expect(await here.cards()).toEqual(["running"]);
  expect(await here.shown()).toEqual({ scheduled: ["queued", "queued"] });

  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  expect(await here.shown()).toEqual({ inProgress: ["running", "running"] });
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([QUEUED, "旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
  // Said under the name of the employee that did it, where a group would show it too.
  expect(toldGroups.at(-1)).toMatchObject({
    threadId: here.threadId,
    agentId: here.codex.id,
    text: "旧项目整理好了",
  });
  expect(here.computer.begun()).toBe(1);
}, 30_000);

test("the same, and the employee does it without a word: that it is done is said all the same", async () => {
  const here = await scene("wordless");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  here.computer.ends("");
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([QUEUED, "小码做完了这件活。"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

test("a server gone as the hop was handed over: another finds the work waiting, and does not hand it over again", async () => {
  const here = await scene("taken-up");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.hopIsTakenUpAgain();
  await until(here.hopIsOver);
  expect(await here.cards()).toEqual(["running"]);
  expect(await here.shown()).toEqual({ scheduled: ["queued", "queued"] });
  await here.computer.connects();
  await until(() => here.computer.begun() > 0);
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).includes("旧项目整理好了"));
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([QUEUED, "旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("handed over while the computer is off, and it goes wrong once it is back: said where it was asked", async () => {
  const here = await scene("wrong");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.reads()).length > 1);
  const [, told = ""] = await here.reads();
  expect(told).toStartWith("整理到一半\n\n小码");
  expect(await here.cards()).toEqual(["failed"]);
  expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
}, 30_000);

test("a hop waits for work that is soon done, and its answer is all that is said", async () => {
  const here = await scene("soon");
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 0);
  await settle(HOP_WAITS_MS + 400);
  expect(await here.reads()).toEqual(["旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

/** Work under way for longer than a hop waits: the hop is over and says so, and the work goes on. */
async function longWork(name: string) {
  const here = await scene(name);
  await here.computer.connects();
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  expect(await here.reads()).toEqual([STILL]);
  return here;
}

test("work that takes longer than a hop waits is not given to the computer again, and its answer comes back", async () => {
  const here = await longWork("long");
  await here.minuteLater();
  await settle(800);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([STILL]);
  expect(await here.cards()).toEqual(["running"]);
  expect(await here.shown()).toEqual({ inProgress: ["running", "running"] });

  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([STILL, "旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("work that takes longer than a hop waits and then goes wrong: said where it was asked, and not tried again", async () => {
  const here = await longWork("long-wrong");
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.reads()).length > 1);
  const [, told = ""] = await here.reads();
  expect(told).toStartWith("整理到一半\n\n小码");
  await here.minuteLater();
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.cards()).toEqual(["failed"]);
  expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
}, 30_000);

test("the employee is paused while it works for longer than a hop waits: it stops, and that is said where it was asked", async () => {
  const here = await longWork("long-paused");
  here.computer.says("整理到一半");
  await runAsTenant(here.id, () =>
    createBotLifecycleStore(database).pause(here.id, here.codex.id),
  );
  await until(async () => (await here.reads()).length > 1);
  expect((await here.reads())[1]).toEndWith("小码已经暂停，这件活没有做完。");
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);
