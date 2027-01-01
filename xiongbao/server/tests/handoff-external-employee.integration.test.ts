import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { ɵGLOBAL_STORE } from "@copilotkit/runtime/v2";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createActivityStore } from "../src/activity/activity";
import { createDroppedTurnNotices } from "../src/agents/acp/account-cut";
import {
  createAcpSessionHints,
  createAcpTurnStarter,
  deviceAcpAgentFor,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import { createLeftWork, endOnCard } from "../src/agents/acp/left-work";
import { type AcpRelay, createAcpRelay } from "../src/agents/acp/relay";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { createHandoffDesk } from "../src/agents/handoff";
import {
  endedUnfollowed,
  endHandedWork,
  handedWorkComesBack,
  NEVER_BEGUN,
  sayWhereTurnWasAsked,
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
  acpTurns,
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
import { createThreadResultPoster } from "../src/devices/queued-results";
import { createDeviceStore } from "../src/devices/store";
import { createDelivery } from "../src/tasks/delivery";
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
/** Conversations whose person is in a run there just now. */
const busy = new Set<string>();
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
      acquire: async (run: { runId: string; threadId: string }) =>
        busy.has(run.threadId) ? null : { runId: run.runId },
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
  say: (line: Parameters<typeof sayAsBot>[0]) => sayAsBot(line),
  hopWaitsMs: HOP_WAITS_MS,
  startup,
} as unknown as Parameters<typeof startHandoffDelivery>[0]);
const turns = createAcpTurnStore(database);
const comesBack = handedWorkComesBack(database);
const starterOn = (runner: PostgresAgentRunner) =>
  createAcpTurnStarter({
    database,
    turns,
    runner,
    employeeFor: (row) => loadDeviceAcpEmployee(database, row.agentId),
    abandoned: async (row, runRef) => {
      if (runRef)
        await board.finished({
          tenantId: row.tenantId,
          runRef,
          failed: true,
          onlyUnsettled: true,
        });
      if (runRef)
        await comesBack({ tenantId: row.tenantId, runRef, text: NEVER_BEGUN });
    },
    announce: async (answer) => void (await comesBack(answer)),
  });
let startAcpTurn = starterOn(threadRunner);

// As index.ts wires them (`sayAsBot`, `tellDroppedTurns`, `closeLeftWork`).
let post = createThreadResultPoster({ database, runner: threadRunner });
const sayAsBot = async ({
  tenantId,
  agentId,
  threadId,
  id,
  text,
}: {
  tenantId: string;
  agentId: string;
  threadId: string;
  id: string;
  text: string;
}) =>
  (await post({
    tenantId,
    origin: { botId: agentId, actorId: tenantId, threadId },
    runId: id,
    text,
  })) !== "busy";
const delivery = createDelivery(database);
const tellDropped = createDroppedTurnNotices({
  database,
  closeCard: (tenantId, runRef) =>
    board.finished({ tenantId, runRef, failed: true, onlyUnsettled: true }),
  endOnCard: (turn, error) =>
    endOnCard({ database, delivery }, turn, error, { begun: false }),
  tell: sayWhereTurnWasAsked(database, sayAsBot),
  tellAgainMs: 50,
});
const closeLeftWork = createLeftWork({
  database,
  delivery,
  bringBack: (turn) => comesBack({ ...turn, text: endedUnfollowed(turn) }),
  say: sayAsBot,
  sayAgainMs: 50,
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
async function scene(name: string, turnTimeoutMs?: number) {
  startAcpTurn = starterOn(threadRunner);
  post = createThreadResultPoster({ database, runner: threadRunner });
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
    leaving: (to) => relay.leave(to),
  });
  const store = createDeviceStore(database, {
    onRevoked: (to) => {
      channel.revoke(to);
      void tellDropped(to.tenantId);
    },
    onRemoved: async (to) => {
      await channel.letGo(to);
      void tellDropped(to.tenantId);
    },
  });
  const newRelay = (): AcpRelay =>
    createAcpRelay({
      channel,
      turns,
      startQueuedTurn: (row) => startAcpTurn(row),
      adoptTurn: (row) => startAcpTurn.adopt(row),
      removed: async (to) => !(await store.isRegistered(to)),
      closed: async (turn, { followed }) => {
        if (!followed && turn.runRef)
          await board.finished({
            tenantId: turn.tenantId,
            runRef: turn.runRef,
            failed: turn.status !== "done",
            onlyUnsettled: true,
          });
        if (!followed) await closeLeftWork(turn);
      },
      log: () => undefined,
    });
  let relay: AcpRelay = newRelay();
  const installs = () =>
    useDeviceAcp({
      relay,
      turns,
      channel,
      sessions: createAcpSessionHints(),
      turnTimeoutMs,
    } as never);
  installs();
  const activity = createActivityStore(database, {
    endTurn: (tenantId, turnId) => relay.cancelTurn(tenantId, turnId),
  });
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
  const cancels: unknown[] = [];
  let seq = 0;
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
          if (frame.type === "acp.cancel") cancels.push(frame.turnId);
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
    goesAway: () => {
      const connection = channel.connectionOf(target);
      if (connection) channel.detach(connection);
    },
    /** It connects again, and says first what it has of the turn: nothing for `lost`. */
    isBack: async (state: "running" | "ended" | "lost") => {
      await connects();
      up({
        type: "acp.inventory",
        turns: state === "lost" ? [] : [{ ...at(), state }],
      });
    },
    beats: () => relay.resumeQueued(target),
    cancels,
    /** The server is another process now: it knows nothing of the runs of the one before. */
    serverRestarts: async () => {
      computer.goesAway();
      // The runs of the one before are nobody's: their heartbeat is old.
      await runAsTenant("platform", () =>
        database.execute(
          sql`update thread_run_liveness set heartbeat_at = now() - interval '1 hour', status = 'interrupted' where run_id in (select r.id from thread_runs r join threads t on t.id = r.thread_id where t.agent_id = ${codex.id})`,
        ),
      );
      const held = ɵGLOBAL_STORE as unknown as {
        peek(threadId: string): object | undefined;
        removeThread(threadId: string, entry: object): void;
      };
      const lane = String(at().threadId);
      const entry = held.peek(lane);
      if (entry) held.removeThread(lane, entry);
      const next = new PostgresAgentRunner(database, board);
      startAcpTurn = starterOn(next);
      post = createThreadResultPoster({ database, runner: next });
      relay = newRelay();
      installs();
    },
    removed: async () => {
      const [row] = await runAsTenant(id, () =>
        database
          .select({ id: registeredDevices.id })
          .from(registeredDevices)
          .where(eq(registeredDevices.tenantId, id)),
      );
      return store.remove(id, row?.id ?? "");
    },
    /** How often the computer was given the work. */
    begun: () => prompts.length,
    /** It uses a tool in between, which ends one message and begins another. */
    usesATool: () => {
      for (const sessionUpdate of ["tool_call", "tool_call_update"])
        up({
          type: "acp.update",
          ...at(),
          seq: ++seq,
          update: {
            sessionUpdate,
            toolCallId: "t1",
            title: "ls",
            kind: "execute",
            status: "completed",
          },
        });
    },
    /** It says this in the turn it was last given. */
    says: (said: string) =>
      up({
        type: "acp.update",
        ...at(),
        seq: ++seq,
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
    turns: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({ status: acpTurns.status })
            .from(acpTurns)
            .where(eq(acpTurns.tenantId, id))
        ).map(({ status }) => status),
      ),
    /** The server took in how the work ended, and went away before it did anything about it. */
    isOver: (status: "done" | "cancelled") =>
      runAsTenant(id, () =>
        database
          .update(acpTurns)
          .set({ status })
          .where(eq(acpTurns.tenantId, id)),
      ),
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
    /** Its person presses Stop on the work, as the activity of the employee that does it offers. */
    stops: () =>
      runAsTenant(id, async () => {
        const [hop] = Object.values(await activity.forBot(id, codex.id))
          .flat()
          .filter(({ kind }) => kind === "handoff");
        expect(hop?.stoppable).toBeTrue();
        await activity.stopHandoff(id, codex.id, hop?.id ?? "");
      }),
    pauses: () =>
      runAsTenant(id, () =>
        createBotLifecycleStore(
          database,
          undefined,
          endHandedWork(database, relay),
        ).pause(id, codex.id),
      ),
    /** What of it is still on its way to the conversation, by which try or run. */
    onItsWay: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({ key: workItems.key })
            .from(workItems)
            .where(
              and(
                eq(workItems.tenantId, id),
                sql`starts_with(${workItems.key}, 'relay:')`,
                isNull(workItems.finishedAt),
              ),
            )
        ).map(({ key }) => key),
      ),
    /** The server that had the hop went away, and its lease has yet to run out. */
    hopIsLeft: () =>
      runAsTenant("platform", () =>
        database
          .update(workItems)
          .set({
            claimedBy: "gone",
            leaseUntil: sql`now() + interval '1 hour'`,
          })
          .where(mine),
      ),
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
async function longWork(name: string, turnTimeoutMs?: number) {
  const here = await scene(name, turnTimeoutMs);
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
  await here.pauses();
  await until(async () => (await here.reads()).length > 1);
  expect((await here.reads())[1]).toEndWith("小码已经暂停，这件活没有做完。");
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("what it says in several messages reads the same whether the hop still waits, is over, or only queued it", async () => {
  const say = async (here: Awaited<ReturnType<typeof scene>>) => {
    here.computer.says("我先看看目录");
    here.computer.usesATool();
    here.computer.ends("旧项目整理好了");
    await until(async () =>
      (await here.reads()).some((line) => line.includes("旧项目整理好了")),
    );
    return (await here.reads()).at(-1);
  };
  const queued = await scene("lines-queued");
  await queued.handsOver();
  await until(async () => (await queued.reads()).length > 0);
  await queued.computer.connects();
  await until(() => queued.computer.begun() === 1);
  expect(await say(queued)).toBe("我先看看目录\n\n旧项目整理好了");
  const soon = await scene("lines-soon");
  await soon.computer.connects();
  await soon.handsOver();
  await until(() => soon.computer.begun() === 1);
  expect(await say(soon)).toBe("我先看看目录\n\n旧项目整理好了");
  expect(await say(await longWork("lines-long"))).toBe(
    "我先看看目录\n\n旧项目整理好了",
  );
}, 30_000);

test("the conversation is busy as the hop stops waiting, and the work is done meanwhile: only the answer is said", async () => {
  const here = await scene("busy");
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  busy.add(here.threadId);
  await until(async () => (await here.onItsWay()).length > 0);
  const [stillAtIt] = await here.onItsWay();
  here.computer.ends("旧项目整理好了");
  await until(async () => {
    const [next] = await here.onItsWay();
    return next !== undefined && next !== stillAtIt;
  });
  busy.delete(here.threadId);
  await until(async () => (await here.reads()).length > 0, 12_000);
  await until(async () => (await here.onItsWay()).length === 0);
  expect(await here.reads()).toEqual(["旧项目整理好了"]);
}, 30_000);

/** The server could not renew its lease on the hop: another has it, and finds the work under way. */
async function leaseMoves(name: string) {
  const here = await scene(name);
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  await here.hopIsTakenUpAgain();
  await until(async () => (await here.reads()).length > 0);
  expect(await here.reads()).toEqual([STILL]);
  return here;
}

test("another server has the hop by the time the first stops waiting: the answer still comes, once", async () => {
  const here = await leaseMoves("moved");
  await settle(HOP_WAITS_MS + 200);
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 1);
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([STILL, "旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

test("another server has the hop as the work goes wrong before the first stops waiting: that is said", async () => {
  const here = await leaseMoves("moved-wrong");
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.reads()).length > 1);
  await settle(300);
  expect(await here.reads()).toEqual([
    STILL,
    expect.stringMatching(/^整理到一半\n\n小码/),
  ]);
  expect(here.computer.begun()).toBe(1);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

for (const [when, name] of [
  ["while the hop still waits", "stopped-soon"],
  ["after the hop is over", "stopped-late"],
] as const)
  test(`its person stops it in the activity ${when}: the computer stops, and it says nothing more`, async () => {
    const late = name === "stopped-late";
    const here = late ? await longWork(name) : await scene(name);
    if (!late) {
      await here.computer.connects();
      await here.handsOver();
      await until(() => here.computer.begun() === 1);
    }
    here.computer.says("整理到一半");
    await here.stops();
    await until(() => here.computer.cancels.length > 0);
    await until(async () => (await here.turns())[0] === "cancelled");
    await settle(HOP_WAITS_MS + 300);
    expect(await here.reads()).toEqual(late ? [STILL] : []);
    expect(await here.onItsWay()).toEqual([]);
    expect(here.computer.begun()).toBe(1);
    expect(await here.cards()).toEqual(["failed"]);
  }, 30_000);

test("its person stops it in the activity while it waits for the computer: never begun, and nothing more is said", async () => {
  const here = await scene("stopped-queued");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.stops();
  await until(async () => (await here.turns())[0] === "cancelled");
  await here.computer.connects();
  await settle(300);
  expect(here.computer.begun()).toBe(0);
  expect(await here.reads()).toEqual([QUEUED]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("the employee is paused after the hop is over, its computer away: said once, and the computer stops once it is back", async () => {
  const here = await longWork("paused-away");
  here.computer.goesAway();
  await here.pauses();
  await until(async () => (await here.reads()).length > 1);
  await here.computer.isBack("running");
  await until(() => here.computer.cancels.length > 0);
  await settle(300);
  expect(await here.reads()).toEqual([STILL, "小码已经暂停，这件活没有做完。"]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("the employee is paused after the server started again, before its computer is back: no run of it is known here, and it ends all the same", async () => {
  const here = await longWork("paused-restarted");
  await here.computer.serverRestarts();
  await here.pauses();
  await until(async () => (await here.turns())[0] === "cancelled");
  await here.computer.isBack("running");
  await until(() => here.computer.cancels.length > 0);
  await settle(300);
  expect(here.computer.cancels).toHaveLength(1);
  expect(await here.reads()).toEqual([STILL, "小码已经暂停，这件活没有做完。"]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

for (const [when, name, said, told] of [
  ["while the work waits for it", "removed-waits", [QUEUED], "还没开始"],
  ["while it is at it and the hop waits", "removed-soon", [], "请先核对"],
  [
    "while it is at it and the hop is over",
    "removed-late",
    [STILL],
    "请先核对",
  ],
] as const)
  test(`the computer is removed ${when}: said once, where it was asked`, async () => {
    const here =
      name === "removed-late" ? await longWork(name) : await scene(name);
    if (name === "removed-soon") await here.computer.connects();
    if (name !== "removed-late") await here.handsOver();
    if (name === "removed-soon") await until(() => here.computer.begun() === 1);
    await until(async () => (await here.reads()).length === said.length);
    await here.computer.removed();
    await until(async () => (await here.reads()).length > said.length);
    await settle(300);
    expect(await here.reads()).toEqual([
      ...said,
      expect.stringContaining(told),
    ]);
    expect(await here.cards()).toEqual(["failed"]);
    const shown = name === "removed-late" ? "failed" : "stopped";
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);

test("the employee is dismissed while the work waits for its computer: that it never began is said", async () => {
  const here = await scene("dismissed");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await runAsTenant(here.id, () =>
    database
      .update(agentProfiles)
      .set({ deletedAt: new Date() })
      .where(eq(agentProfiles.agentId, here.codex.id)),
  );
  await here.computer.connects();
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([QUEUED, NEVER_BEGUN]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

/** How long a piece of work may take here; the server's own limit is 25 minutes. */
const LIMIT_MS = 1_500;

test("its time is up with the computer there: stopped, and said once where it was asked", async () => {
  const here = await longWork("limit", LIMIT_MS);
  here.computer.says("整理到一半");
  await until(async () => (await here.reads()).length > 1);
  await settle(300);
  expect(here.computer.cancels).toHaveLength(1);
  expect(await here.reads()).toEqual([
    STILL,
    expect.stringMatching(/整理到一半\n\n.*要接着做，请再交代一次。$/),
  ]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

for (const state of ["ended", "running"] as const)
  test(`its time is up with the computer away: still under way, and what it comes back with (${state}) is said`, async () => {
    const here = await longWork(`limit-away-${state}`, LIMIT_MS);
    here.computer.goesAway();
    // Past its time: the run that followed it is over, and the work is not.
    await settle(LIMIT_MS + 500);
    expect(await here.shown()).toEqual({ inProgress: ["running", "running"] });
    expect(await here.cards()).toEqual(["running"]);

    await here.computer.isBack(state);
    if (state === "ended") here.computer.ends("旧项目整理好了");
    else {
      here.computer.says("还在整理");
      await until(() => here.computer.cancels.length > 0);
    }
    const said = state === "ended" ? "旧项目整理好了" : "还在整理";
    await until(async () =>
      (await here.reads()).some((line) => line.includes(said)),
    );
    expect((await here.reads()).filter((line) => line.includes(said))).toEqual([
      expect.stringContaining(said),
    ]);
    expect(await here.cards()).toEqual([
      state === "ended" ? "awaiting_review" : "failed",
    ]);
  }, 30_000);

test("nobody follows the work any more while the hop still waits, its computer away: not done, and its answer comes back later", async () => {
  const here = await scene("limit-in-hop", HOP_WAITS_MS / 3);
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  here.computer.goesAway();
  await until(async () => (await here.reads()).length > 0);
  expect(await here.reads()).toEqual([STILL]);
  expect(await here.cards()).toEqual(["running"]);
  await here.computer.isBack("ended");
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([STILL, "旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

test("the server starts again while it is at the work, and the computer no longer has it: said where it was asked", async () => {
  const here = await longWork("restart-lost");
  await here.computer.serverRestarts();
  await here.computer.isBack("lost");
  await until(async () => (await here.reads()).length > 1);
  await settle(300);
  expect(await here.reads()).toEqual([
    STILL,
    expect.stringContaining("请先核对"),
  ]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("the server goes while the hop waits, and the work is done before the hop is tried again: not given out again, its answer said once", async () => {
  const here = await scene("restart-done");
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  // Nobody has the hop until its lease runs out, and nobody follows the work.
  await here.hopIsLeft();
  await here.computer.serverRestarts();
  await here.computer.isBack("ended");
  here.computer.ends("旧项目整理好了");
  await until(async () => (await here.reads()).length > 0);
  await here.hopIsTakenUpAgain();
  await until(here.hopIsOver);
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual(["旧项目整理好了"]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

for (const status of ["done", "cancelled"] as const)
  test(`the server goes as the work is over (${status}) and nothing of that came back: not given out again, and said`, async () => {
    const here = await scene(`over-${status}`);
    await here.computer.connects();
    await here.handsOver();
    await until(() => here.computer.begun() === 1);
    await here.hopIsLeft();
    await here.computer.serverRestarts();
    await here.isOver(status);
    await here.hopIsTakenUpAgain();
    await until(here.hopIsOver);
    await until(async () => (await here.reads()).length > 0);
    await settle(300);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([endedUnfollowed({ status })]);
  }, 30_000);
