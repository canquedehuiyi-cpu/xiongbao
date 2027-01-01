import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { ɵGLOBAL_STORE } from "@copilotkit/runtime/v2";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  StringChunk,
  sql,
} from "drizzle-orm";
import { createActivityStore } from "../src/activity/activity";
import {
  createDroppedTurnNotices,
  TURN_OF_REMOVED_COMPUTER,
  takeBackAcpTurns,
} from "../src/agents/acp/account-cut";
import {
  createAcpSessionHints,
  createAcpTurnStarter,
  deviceAcpAgentFor,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import {
  cancelExternalTurns,
  createAcpDelivery,
} from "../src/agents/acp/delivery";
import {
  closeInterruptedCard,
  closesAbandoned,
  closesTurns,
  createLeftWork,
  endOnCard,
  LEFT_WORK,
} from "../src/agents/acp/left-work";
import { type AcpRelay, createAcpRelay } from "../src/agents/acp/relay";
import {
  type AcpTurnStore,
  CUT_MARKS,
  createAcpTurnStore,
  promptMarked,
} from "../src/agents/acp/turns";
import {
  createHandoffDesk,
  HANDOFF_KIND,
  type HandoffEnvelope,
  handoffRunId,
} from "../src/agents/handoff";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import {
  bringHomeWhatIsOwed,
  endedUnfollowed,
  endWorkUnderWay,
  handedWorkComesBack,
  handedWorkEnds,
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
  channels,
  groupBotThreads,
  registeredDevices,
  taskEvents,
  tasks,
  threadRuns,
  threads,
  users,
  verifications,
  workItems,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import { createThreadResultPoster } from "../src/devices/queued-results";
import { createDeviceStore } from "../src/devices/store";
import { interruptStaleRuns } from "../src/recovery/interrupted-runs";
import { createCardTurns } from "../src/tasks/card-turns";
import { createDelivery } from "../src/tasks/delivery";
import { runDeliveryCheck } from "../src/tasks/delivery-checker";
import { appendTaskEvent } from "../src/tasks/events";
import { createNudgeRuns } from "../src/tasks/nudge-run";
import { createTaskProjector } from "../src/tasks/projector";
import { createTaskRoutes } from "../src/tasks/routes";
import { endTurn } from "../src/tasks/turn-cards";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { banPerson, liftBan } from "../src/tenant/bans";
import { runAsTenant } from "../src/tenant/context";
import {
  configureQueuedSignIn,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import { reasonOfRun } from "../src/tenant/void-actions";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import {
  createWorkQueue,
  DEFAULT_MAX_ATTEMPTS,
  WORK_OFFERED_TOPIC,
} from "../src/work/queue";
import { QUEUED_CUT_REASON } from "../src/xiongbao-account/sign-in";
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
/** What a test puts in the way, until it takes it out again: none of it is there for the next test. */
const inTheWay: {
  /** Before a hop's work is given out. */
  history?: () => Promise<unknown>;
  /** While what a run was told at its end is handed in. */
  handIn?: () => Promise<unknown>;
  /** Instead of the turns the employee's run asks for its turn. */
  turns?: Partial<AcpTurnStore>;
  /** Around a transaction of the delivery. */
  transaction?: (run: () => Promise<unknown>) => Promise<unknown>;
  /** As the delivery writes down that a hop is over. */
  finish?: () => void;
  /** As the delivery closes a card. */
  close?: () => void;
  /** Before a statement of a transaction of the delivery, by how that begins. */
  statement?: (begins: string) => Promise<unknown>;
  /** Before a transaction of the delivery is written down, which it reads by: the pool has two connections. */
  commit?: (transaction: Pick<typeof database, "select">) => Promise<unknown>;
  /** The server goes before it says of what was dropped. */
  noNotice?: true;
  /** The employee's turns are written on the card that is followed, as the server does (`createAcpDelivery`). */
  onCard?: true;
} = {};
const lost = () => {
  throw new Error("the connection to the database was lost");
};
/** The delivery's own database. */
const delivering = new Proxy(database, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (key === "transaction" && inTheWay.transaction) {
      const around = inTheWay.transaction;
      return (...work: Parameters<typeof database.transaction>) =>
        around(() => target.transaction(...work));
    }
    if (key === "transaction" && inTheWay.commit)
      return (work: Parameters<typeof database.transaction>[0]) =>
        target.transaction(async (transaction) => {
          const done = await work(transaction);
          await inTheWay.commit?.(transaction);
          return done;
        });
    if (key === "transaction" && inTheWay.statement)
      return (work: Parameters<typeof database.transaction>[0]) =>
        target.transaction((transaction) =>
          work(
            new Proxy(transaction, {
              get(inner, name) {
                const value = Reflect.get(inner, name);
                if (name !== "execute")
                  return typeof value === "function"
                    ? value.bind(inner)
                    : value;
                return async (query: SQL) => {
                  const [begins] = query.queryChunks;
                  if (begins instanceof StringChunk)
                    await inTheWay.statement?.(begins.value.join(""));
                  return inner.execute(query);
                };
              },
            }),
          ),
        );
    if (key === "update" && inTheWay.finish) {
      const { finish } = inTheWay;
      return (table: typeof workItems) => ({
        set: (row: Record<string, unknown>) => {
          if (table === workItems && "finishedAt" in row) finish();
          return target.update(table).set(row);
        },
      });
    }
    return typeof value === "function" ? value.bind(target) : value;
  },
});
/** What a group was told: a conversation that maps to no channel of its own is a group's. */
const toldGroups: {
  threadId: string;
  agentId: string;
  text: string;
  fixed?: string;
}[] = [];
/** The board, as the delivery closes its cards there. */
const closing = new Proxy(board, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (key !== "finished") return value;
    return async (...card: Parameters<typeof board.finished>) => {
      inTheWay.close?.();
      return target.finished(...card);
    };
  },
});
const delivers = (at: typeof startup, owedEveryMs?: number) =>
  startHandoffDelivery({
    config: {
      databaseUrl: testDatabaseUrl(),
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    },
    database: delivering,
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
      history: async () => {
        await inTheWay.history?.();
        return [];
      },
      threadLock: {
        acquire: async (run: { runId: string; threadId: string }) =>
          busy.has(run.threadId) ? null : { runId: run.runId },
        renew: async () => undefined,
        release: async () => undefined,
      },
      threadRunner: () => threadRunner,
    },
    board: closing,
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
    tellDropped: (tenantId: string) => tellDropped(tenantId),
    hopWaitsMs: HOP_WAITS_MS,
    owedEveryMs,
    startup: at,
  } as unknown as Parameters<typeof startHandoffDelivery>[0]);
await delivers(startup);
/** Another server of the deployment delivers too, until `ends`. */
const anotherServer = async (owedEveryMs?: number) => {
  const closes: (() => unknown)[] = [];
  const open = <T>(opened: T, close: (opened: T) => unknown) => {
    closes.push(() => close(opened));
    return opened;
  };
  await delivers(
    {
      acquire: async (opens, close) => open(await opens(), close),
      acquireSync: (opens, close) => open(opens(), close),
    },
    owedEveryMs,
  );
  return {
    ends: async () => {
      for (const close of closes) await close();
    },
  };
};
const turns = createAcpTurnStore(database);
const comesBack = handedWorkComesBack(database);
const starterOn = (runner: PostgresAgentRunner) =>
  createAcpTurnStarter({
    database,
    turns,
    runner,
    employeeFor: (row) => loadDeviceAcpEmployee(database, row.agentId),
    accessLost: (userId, since) => accessLost(database, userId, since),
    abandoned: (row, runRef) => closesAbandoned(closed)(row, runRef),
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
  (await withWorkSignIn(tenantId, "unknown", () =>
    post({
      tenantId,
      origin: { botId: agentId, actorId: tenantId, threadId },
      runId: id,
      text,
    }),
  )) !== "busy";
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
const notices = async (tenantId: string) => {
  if (!inTheWay.noNotice) await tellDropped(tenantId);
};
const bringsOwed = bringHomeWhatIsOwed({ database, board, tellDropped });
const closeLeftWork = createLeftWork({
  database,
  delivery,
  bringBack: handedWorkEnds(database),
  say: sayAsBot,
  sayAgainMs: 50,
});
const closed = closesTurns({
  board,
  expire: () => undefined,
  leftWork: closeLeftWork,
});

/** What a server that is gone was running: here it goes on, and would into the test files after this one. */
type HeldRun = { isRunning: boolean; agent: { abortRun(): void } | null };
const ofGoneServers: HeldRun[] = [];
const hired: string[] = [];
beforeEach(async () => {
  toldGroups.length = 0;
  for (const what of Object.keys(inTheWay))
    delete inTheWay[what as keyof typeof inTheWay];
  await clear();
});
afterAll(async () => {
  for (const stop of stops) await stop();
  for (const run of ofGoneServers) run.agent?.abortRun();
  await until(() => ofGoneServers.every(({ isRunning }) => !isRunning));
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
      void notices(to.tenantId);
    },
    onRemoved: async (to) => {
      await channel.letGo(to);
      void notices(to.tenantId);
    },
  });
  const newRelay = (): AcpRelay =>
    createAcpRelay({
      channel,
      turns,
      startQueuedTurn: (row) => startAcpTurn(row),
      adoptTurn: (row) => startAcpTurn.adopt(row),
      suspended: (tenantId) => isAccessRevoked(database, tenantId),
      removed: async (to) => !(await store.isRegistered(to)),
      closed,
      log: () => undefined,
    });
  let relay: AcpRelay = newRelay();
  const installs = () =>
    useDeviceAcp({
      relay,
      turns: new Proxy(turns, {
        get: (target, key) =>
          Reflect.get(inTheWay.turns ?? {}, key) ?? Reflect.get(target, key),
      }),
      channel,
      sessions: createAcpSessionHints(),
      turnTimeoutMs,
      delivery: inTheWay.onCard
        ? createAcpDelivery({
            delivery,
            gate: {
              checkEvidence: async ({
                items: [item],
              }: {
                items: unknown[];
              }) => ({
                ok: true,
                ref: item,
              }),
            } as never,
          })
        : {
            queued: async () => undefined,
            opening: async () => undefined,
            started: async () => undefined,
            reported: async () => undefined,
            ended: async () => void (await inTheWay.handIn?.()),
          },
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
      const held = ɵGLOBAL_STORE as unknown as {
        peek(threadId: string): HeldRun | undefined;
        removeThread(threadId: string, entry: HeldRun): void;
      };
      const lane = String(at().threadId);
      const entry = held.peek(lane);
      if (entry) {
        held.removeThread(lane, entry);
        ofGoneServers.push(entry);
      }
      const next = new PostgresAgentRunner(database, board);
      // The runs of the one before are nobody's: their heartbeat is old. Closed as index.ts closes them.
      await runAsTenant("platform", () =>
        database.execute(
          sql`update thread_run_liveness set heartbeat_at = now() - interval '1 hour' where status = 'running' and run_id in (select r.id from thread_runs r join threads t on t.id = r.thread_id where t.agent_id = ${codex.id})`,
        ),
      );
      await interruptStaleRuns({
        database,
        closeCard: closeInterruptedCard({ turns, board }),
        closed: (run) =>
          next.adoptClosedRun(run.tenantId, run.threadId, run.runId),
      });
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
    /** What it was told each time. */
    told: () => prompts.map(({ content }) => JSON.stringify(content)),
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
  const one = {
    id,
    codex,
    threadId,
    deviceId,
    computer,
    handsOver: async (envelope: HandoffEnvelope = { task: "整理旧项目" }) => {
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
          envelope,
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
          .set({ status, updatedAt: sql`now()` })
          .where(eq(acpTurns.tenantId, id)),
      ),
    /** That was a while ago, and whoever was to say it has not. */
    wasAWhileAgo: () =>
      runAsTenant(id, () =>
        database
          .update(acpTurns)
          .set({ updatedAt: sql`now() - interval '2 minutes'` })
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
    /** The card of the work, the last one where there are more, as the board and whoever follows it have it. */
    card: (which?: string) =>
      runAsTenant(id, async () => {
        const [card] = await database
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, id),
              eq(tasks.source, "handoff"),
              ...(which ? [eq(tasks.id, which)] : []),
            ),
          )
          .orderBy(desc(tasks.createdAt));
        if (!card) throw new Error("no card was filed");
        return card;
      }),
    /** Its person has the card followed up (跟进). */
    follows: async () => {
      const { id: card } = await one.card();
      const followed = await delivery.track(id, card, `user:${id}`);
      expect(followed.ok).toBe(true);
    },
    /** Another employee of this person's, in a conversation of its own. */
    another: () =>
      runAsTenant(id, async () => {
        const other = { agentId: `${id}-other`, threadId: randomUUID() };
        await database.insert(agents).values({
          id: other.agentId,
          name: "另一位",
          type: "built_in",
          configuration: {},
        });
        await database.insert(threads).values({
          id: other.threadId,
          agentId: other.agentId,
          messagesSnapshot: [],
        });
        await database.insert(threadRuns).values({
          id: `${other.threadId}-r1`,
          threadId: other.threadId,
          agentId: other.agentId,
        });
        return other;
      }),
    /** Its person gives the card to another employee, through what the page and the chat apps call. */
    reassigns: async (
      to: { agentId: string; threadId: string },
      which?: string,
    ) => {
      const { rounds } = one.board(to.threadId);
      const card = which ?? (await one.card()).id;
      await rounds.reassignTask(id, card, to.agentId, `user:${id}`, {});
    },
    /** Its person cancels the card on the board. */
    cancels: async (which?: string) => {
      const { rounds, cardTurns } = one.board();
      const signedIn = async (
        context: { set(key: string, value: unknown): void },
        next: () => Promise<void>,
      ) => {
        context.set("actor", { id, email: `${id}@example.test`, role: "user" });
        await next();
      };
      const routes = createTaskRoutes(database, signedIn as never, board, {
        turns: cardTurns,
        rounds,
      });
      const card = which ?? (await one.card()).id;
      const answer = await runAsTenant(id, () =>
        routes.request(`/${card}/cancel`, { method: "POST" }),
      );
      expect(answer.status).toBe(200);
    },
    /** What index.ts gives the board and the chat apps, with no model to begin a round of its own (`begins`: one). */
    board: (otherThreadId?: string, told: string[] = [], begins = false) => {
      const runTurn = async ({ instruction }: { instruction: string }) => {
        told.push(instruction);
        if (!begins) throw new Error("no model here");
        return { replyText: "" };
      };
      const deps = { database, runner: threadRunner, runTurn };
      const cardTurns = createCardTurns({
        ...deps,
        cancelExternalTurn: cancelExternalTurns({ turns, relay }),
      } as unknown as Parameters<typeof createCardTurns>[0]);
      const rounds = createNudgeRuns({
        ...deps,
        turns: cardTurns,
        delivery,
        coworkerThread: async () => otherThreadId ?? null,
      } as unknown as Parameters<typeof createNudgeRuns>[0]);
      return { rounds, cardTurns };
    },
    /** The hop, as the activity of the employee that does the work shows it. */
    hop: () =>
      runAsTenant(id, async () => {
        const hop = Object.values(await activity.forBot(id, codex.id))
          .flat()
          .find(({ kind }) => kind === "handoff");
        if (!hop) throw new Error("no hop is shown");
        return hop;
      }),
    /** Stop is pressed, from a page that may be old. What it answers. */
    isToldToStop: (key: string) =>
      runAsTenant(id, () => activity.stopHandoff(id, codex.id, key)),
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
          endWorkUnderWay(database, relay),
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
    /** A delivery has it, or is about to. */
    hopIsHeld: () =>
      runAsTenant(id, async () =>
        (
          await database
            .select({
              held: sql<boolean>`${workItems.claimedBy} is not null or ${workItems.runAt} <= now()`,
            })
            .from(workItems)
            .where(mine)
        ).some(({ held }) => held),
      ),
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
  return one;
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
  expect((await here.reads())[1]).toEndWith(
    "小码已经暂停，这件活停了。做没做完请先核对。",
  );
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
  expect(await here.reads()).toEqual([
    STILL,
    "小码已经暂停，这件活停了。做没做完请先核对。",
  ]);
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
  expect(await here.reads()).toEqual([
    STILL,
    "小码已经暂停，这件活停了。做没做完请先核对。",
  ]);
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
  expect(await here.reads()).toEqual([QUEUED, LEFT_WORK.gone]);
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
    // It may be said any moment by whoever was told.
    await until(async () => !(await here.hopIsHeld()));
    await settle(300);
    expect(await here.hopIsOver()).toBeFalse();
    expect(await here.reads()).toEqual([]);
    await here.wasAWhileAgo();
    await here.minuteLater();
    await until(here.hopIsOver);
    await until(async () => (await here.reads()).length > 0);
    await settle(300);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([endedUnfollowed({ status })]);
    expect(await here.cards()).toEqual([
      status === "done" ? "awaiting_review" : "failed",
    ]);
  }, 30_000);

const DONE = "旧项目整理好了";
/** Work the computer is at, and the hop still waits for it. */
async function atWork(name: string, turnTimeoutMs?: number) {
  const here = await scene(name, turnTimeoutMs);
  await here.computer.connects();
  await here.handsOver();
  await until(() => here.computer.begun() === 1);
  return here;
}

test("a first try went wrong, and the server goes as the second is at it: done and said, it is not given out a third time", async () => {
  const here = await atWork("third");
  here.computer.ends("", "error");
  await until(async () => (await here.cards())[0] === "failed");
  await until(async () => !(await here.hopIsHeld()));
  await here.minuteLater();
  await until(() => here.computer.begun() === 2);
  await here.hopIsLeft();
  await here.computer.serverRestarts();
  await here.computer.isBack("running");
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  await here.hopIsTakenUpAgain();
  await until(here.hopIsOver);
  await settle(300);
  expect(here.computer.begun()).toBe(2);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("the delivery fails once its work is in the computer's queue, and the work is done from there: not given out again", async () => {
  const here = await scene("read-fails");
  await here.computer.connects();
  inTheWay.turns = {
    nextForThread: async () => {
      delete inTheWay.turns;
      return lost();
    },
  };
  await here.handsOver();
  await until(async () => !inTheWay.turns && !(await here.hopIsHeld()));
  await here.computer.beats();
  await until(() => here.computer.begun() === 1);
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  await here.minuteLater();
  await until(here.hopIsOver);
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([DONE]);
}, 30_000);

test("the work is done in time, and that the hop is over cannot be written down: said, and not given out again", async () => {
  const here = await atWork("finish-fails");
  inTheWay.finish = () => {
    delete inTheWay.finish;
    lost();
  };
  here.computer.ends(DONE);
  await until(async () => !inTheWay.finish && !(await here.hopIsHeld()));
  await until(async () => (await here.reads()).length > 0);
  await here.minuteLater();
  await until(here.hopIsOver);
  await settle(300);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

test("the hop is over and the work is done, and the server goes before it brings that home: said, and its card says the same", async () => {
  const here = await longWork("owed");
  inTheWay.handIn = () => new Promise(() => undefined);
  here.computer.ends(DONE);
  await until(async () => (await here.turns())[0] === "done");
  await here.computer.serverRestarts();
  delete inTheWay.handIn;
  // Whoever was told it may be about to say it.
  await bringsOwed();
  await settle(300);
  expect(await here.reads()).toEqual([STILL]);
  await here.wasAWhileAgo();
  expect(await bringsOwed()).toBe(1);
  await until(async () => (await here.reads()).length > 1);
  expect(await bringsOwed()).toBe(0);
  await settle(300);
  expect(await here.reads()).toEqual([
    STILL,
    endedUnfollowed({ status: "done" }),
  ]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

for (const [how, times] of [
  ["for a moment", 1],
  ["until it gives up", Number.POSITIVE_INFINITY],
] as const)
  test(`the database is gone ${how} as what came of work that outlasted its hop is brought home: it comes`, async () => {
    const here = await longWork(`write-fails-${times}`);
    let left: number = times;
    inTheWay.transaction = async (run) => (left-- > 0 ? lost() : run());
    here.computer.ends(DONE);
    await until(async () => (await here.turns())[0] === "done");
    if (times === 1) await until(async () => (await here.reads()).length > 1);
    else {
      await settle(2_000);
      expect(await here.reads()).toEqual([STILL]);
      delete inTheWay.transaction;
      await here.wasAWhileAgo();
      await bringsOwed();
      await until(async () => (await here.reads()).length > 1);
    }
    await settle(300);
    expect(await here.reads()).toEqual([
      STILL,
      times === 1 ? DONE : endedUnfollowed({ status: "done" }),
    ]);
    expect(here.computer.begun()).toBe(1);
  }, 30_000);

test("the work is done just as it is put on its way that it still goes on: only the answer is said", async () => {
  const here = await atWork("crossing");
  inTheWay.transaction = async (run) => {
    delete inTheWay.transaction;
    here.computer.ends(DONE);
    await until(async () => (await here.onItsWay()).length > 0);
    return run();
  };
  await until(async () => (await here.reads()).length > 0);
  await until(here.hopIsOver);
  await settle(500);
  expect(await here.reads()).toEqual([DONE]);
}, 30_000);

test("the hop is taken up again as the work is done and not yet brought home: what is said is its answer", async () => {
  const here = await atWork("handing-in");
  await here.hopIsLeft();
  let handedIn: () => void = () => undefined;
  const handingIn = new Promise<void>((done) => {
    handedIn = done;
  });
  inTheWay.handIn = () => handingIn;
  here.computer.ends(DONE);
  await until(async () => (await here.turns())[0] === "done");
  await here.hopIsTakenUpAgain();
  await until(async () => !(await here.hopIsHeld()));
  await settle(300);
  expect(await here.reads()).toEqual([]);
  handedIn();
  await until(async () => (await here.reads()).length > 0);
  await here.minuteLater();
  await until(here.hopIsOver);
  await settle(300);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

test("the server starts again while the work goes on: neither its card nor the activity says that it failed", async () => {
  const here = await longWork("restart-at-it");
  await here.computer.serverRestarts();
  expect(await here.cards()).toEqual(["running"]);
  expect(await here.shown()).toEqual({ inProgress: ["running", "running"] });
  await here.computer.isBack("running");
  await settle(300);
  expect(await here.cards()).toEqual(["running"]);
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 1);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 30_000);

for (const state of ["ended", "running"] as const)
  test(`work that waited for the computer has its time while that is away again, and it comes back (${state}): said once, and as it is`, async () => {
    const here = await scene(`waited-limit-${state}`, LIMIT_MS);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await here.computer.connects();
    await until(() => here.computer.begun() === 1);
    here.computer.goesAway();
    await settle(LIMIT_MS + 500);
    expect(await here.reads()).toEqual([QUEUED]);
    await here.computer.isBack(state);
    if (state === "ended") here.computer.ends(DONE);
    else here.computer.says("还在整理");
    await until(async () => (await here.reads()).length > 1);
    await settle(300);
    expect(await here.reads()).toEqual([
      QUEUED,
      expect.stringContaining(state === "ended" ? DONE : "还在整理"),
    ]);
  }, 30_000);

/** The work is being given out, and is held up before it is in the computer's queue (`where`). */
async function beingGivenOut(name: string, where: "before" | "while") {
  const here = await scene(name);
  await here.computer.connects();
  let go: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    go = done;
  });
  let held = false;
  const wait = () => {
    held = true;
    return gate;
  };
  if (where === "before") inTheWay.history = wait;
  else
    inTheWay.turns = {
      enqueue: async (turn) => {
        await wait();
        return turns.enqueue(turn);
      },
    };
  await here.handsOver();
  await until(() => held);
  return { here, go };
}

for (const where of ["before", "while"] as const)
  test(`its person stops it ${where} it is put in the computer's queue: it is not begun, and nothing is said`, async () => {
    const { here, go } = await beingGivenOut(`stopped-${where}`, where);
    await here.stops();
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
    go();
    await settle(HOP_WAITS_MS + 300);
    await here.computer.beats();
    await settle(300);
    expect(here.computer.begun()).toBe(0);
    expect((await here.turns()).filter((at) => at !== "cancelled")).toEqual([]);
    expect(await here.reads()).toEqual([]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);

test("its person stops it while 「做完会告诉你」 waits for the conversation: that is not said any more", async () => {
  const here = await atWork("stopped-unsaid");
  busy.add(here.threadId);
  await until(async () => (await here.onItsWay()).length > 0);
  await here.stops();
  expect(await here.onItsWay()).toEqual([]);
  busy.delete(here.threadId);
  await settle(1_000);
  expect(await here.reads()).toEqual([]);
}, 30_000);

test("Stop comes from an old page once the work is done: it is not said to have been stopped", async () => {
  const here = await atWork("stopped-after");
  const { id: key } = await here.hop();
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  expect(await here.isToldToStop(key)).toBeNull();
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("the employee is paused while the hop still waits: it ends there, that is said, and it does not begin again by itself", async () => {
  const here = await atWork("paused-soon");
  here.computer.says("整理到一半");
  await here.pauses();
  await until(here.hopIsOver);
  await until(async () => (await here.reads()).length > 0);
  await runAsTenant(here.id, () =>
    createBotLifecycleStore(database).resume(here.id, here.codex.id),
  );
  await here.minuteLater();
  await settle(500);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([
    "小码已经暂停，这件活停了。做没做完请先核对。",
  ]);
  expect(await here.cards()).toEqual(["failed"]);
  expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
}, 30_000);

test("the employee is paused while the work waits for its computer: it stays in the queue, and begins once it is resumed", async () => {
  const here = await scene("paused-queued");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.pauses();
  await settle(300);
  expect(await here.turns()).toEqual(["queued"]);
  await runAsTenant(here.id, () =>
    createBotLifecycleStore(database).resume(here.id, here.codex.id),
  );
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([QUEUED, DONE]);
}, 30_000);

test("work that had waited for the computer is under way as the employee is paused: it stops there too", async () => {
  const here = await scene("paused-waited");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  await here.pauses();
  await until(() => here.computer.cancels.length > 0);
  await until(async () => (await here.reads()).length > 1);
  expect(await here.turns()).toEqual(["cancelled"]);
  expect(await here.reads()).toEqual([
    QUEUED,
    "小码已经暂停，这件活停了。做没做完请先核对。",
  ]);
}, 30_000);

for (const restarted of [false, true])
  test(`the 熊宝 account is cut after the hop is over (the server started again: ${restarted}): why it stopped is said where it was asked`, async () => {
    const here = await longWork(`cut-${restarted}`);
    if (restarted) await here.computer.serverRestarts();
    await runAsTenant(here.id, () =>
      takeBackAcpTurns(database, here.id, { keepOwn: false }),
    );
    if (restarted) await here.computer.isBack("running");
    else await threadRunner.stopTenant(here.id, { keepOwn: false });
    await until(async () => (await here.reads()).length > 1);
    await settle(300);
    expect(await here.reads()).toEqual([STILL, QUEUED_CUT_REASON]);
  }, 30_000);

for (const [how, stops] of [
  [
    "cut",
    async (here) => {
      await runAsTenant(here.id, () =>
        takeBackAcpTurns(database, here.id, { keepOwn: false }),
      );
      await threadRunner.stopTenant(here.id, { keepOwn: false });
    },
  ],
  ["paused", (here) => here.pauses()],
  ["removed", (here) => here.computer.removed()],
] satisfies [
  string,
  (here: Awaited<ReturnType<typeof scene>>) => Promise<unknown>,
][])
  for (const followed of [true, false])
    test(`the work is stopped (${how}), and its card was followed: ${followed}: the activity does not say that somebody cancelled it`, async () => {
      const here = await longWork(`not-cancelled-${how}-${followed}`);
      if (followed) await here.follows();
      await stops(here);
      await until(async () => (await here.reads()).length > 1);
      await until(async () => (await here.turns())[0] === "cancelled");
      await allSaid(here);
      expect(await here.cards()).toEqual([followed ? "running" : "failed"]);
      expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
    }, 30_000);

for (const [how, name] of [
  ["lost", "followed-lost"],
  ["removed", "followed-removed"],
] as const)
  for (const restarted of [false, true])
    test(`its card is followed, nobody follows the work any more (the server started again: ${restarted}), and it is ${how}: the card says what the conversation says`, async () => {
      const here = await longWork(`${name}-${restarted}`, LIMIT_MS);
      await here.follows();
      if (restarted) await here.computer.serverRestarts();
      else {
        here.computer.goesAway();
        await settle(LIMIT_MS + 500);
      }
      if (how === "lost") await here.computer.isBack("lost");
      else await here.computer.removed();
      await until(async () => (await here.reads()).length > 1);
      await settle(300);
      const said = expect.stringContaining("请先核对");
      expect(await here.reads()).toEqual([STILL, said]);
      expect(await here.card()).toMatchObject({
        tracked: true,
        activeRunRef: null,
        lastError: said,
      });
      // Over: there is nothing to stop, and it is not offered.
      const hop = await here.hop();
      expect(hop.stoppable).toBeFalse();
      expect(await here.isToldToStop(hop.id)).toBeNull();
    }, 30_000);

test("its card is followed and the work is over without a hand-in: Stop is not offered for what nothing can stop", async () => {
  const here = await longWork("followed-over");
  await here.follows();
  expect((await here.hop()).stoppable).toBeTrue();
  here.computer.ends("做了一半，先这样");
  await until(async () => (await here.reads()).length > 1);
  expect((await here.hop()).stoppable).toBeFalse();
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("its card is followed and the work goes wrong: the activity has it as failed, and not as under way", async () => {
  const here = await longWork("followed-wrong");
  await here.follows();
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.reads()).length > 1);
  expect((await here.card()).status).toBe("running");
  expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
}, 30_000);

test("its card is followed and given to another employee: the first one stops, and it is said of that one, where it was asked", async () => {
  const here = await longWork("reassigned");
  await here.follows();
  const other = await here.another();
  await here.reassigns(other);
  await until(() => here.computer.cancels.length > 0);
  expect(await here.turns()).toEqual(["cancelled"]);
  await until(async () => (await here.reads()).length > 1);
  await settle(300);
  expect(await here.reads()).toEqual([
    STILL,
    "这件活换人接手了，小码这边已经停下。做没做完请先核对。",
  ]);
  const [theirs] = await runAsTenant(here.id, () =>
    database
      .select({ messages: threads.messagesSnapshot })
      .from(threads)
      .where(eq(threads.id, other.threadId)),
  );
  expect(JSON.stringify(theirs?.messages)).not.toContain("这边已经停下");
  const stopped = { completed: ["cancelled", "cancelled"] };
  expect(await here.shown()).toEqual(stopped);
  // What the other one makes of it is not what this one did.
  await runAsTenant(here.id, () =>
    database
      .update(tasks)
      .set({ status: "awaiting_review" })
      .where(eq(tasks.tenantId, here.id)),
  );
  expect(await here.shown()).toEqual(stopped);
}, 30_000);

test("the card is another employee's by the time the work is done: the answer is said where it was asked, as the one that did it", async () => {
  const here = await longWork("moved-card");
  await here.follows();
  const other = await here.another();
  await delivery.reassign(here.id, (await here.card()).id, {
    agentId: other.agentId,
    threadRef: other.threadId,
    actor: `user:${here.id}`,
  });
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([STILL, DONE]);
  expect(toldGroups.at(-1)).toMatchObject({
    threadId: here.threadId,
    agentId: here.codex.id,
  });
}, 30_000);

test("another server has the hop before the first has put its work in the queue: given out once", async () => {
  const other = await anotherServer();
  try {
    const here = await scene("two-servers");
    await here.computer.connects();
    let go: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      go = done;
    });
    let asked = 0;
    inTheWay.history = async () => {
      asked += 1;
      if (asked === 1) await gate;
    };
    await here.handsOver();
    await until(() => asked === 1);
    await here.hopIsTakenUpAgain();
    await until(() => here.computer.begun() === 1);
    go();
    await settle(1_000);
    here.computer.ends(DONE);
    await until(async () => (await here.reads()).includes(DONE));
    await settle(500);
    expect(here.computer.begun()).toBe(1);
    expect((await here.reads()).filter((line) => line === DONE)).toEqual([
      DONE,
    ]);
  } finally {
    await other.ends();
  }
}, 30_000);

for (const [when, statement] of [
  ["is about to write down", "pg_advisory_xact_lock"],
  ["writes down", "insert into"],
] as const)
  test(`a server puts its work in the queue just as another, which found none, ${when} that it is not to come: one of them has it`, async () => {
    const other = await anotherServer();
    try {
      const here = await scene(`marks-${when.length}`);
      await here.computer.connects();
      let go: () => void = () => undefined;
      const gate = new Promise<void>((done) => {
        go = done;
      });
      let asked = 0;
      inTheWay.history = async () => {
        asked += 1;
        if (asked === 1) await gate;
      };
      await here.handsOver();
      await until(() => asked === 1);
      let crossed = false;
      inTheWay.statement = async (begins) => {
        if (crossed || !begins.includes(statement)) return;
        go();
        // Time enough for the first to put it there, if nothing keeps it.
        await settle(700);
        crossed = true;
      };
      await here.hopIsTakenUpAgain();
      await until(() => crossed && here.computer.begun() === 1);
      await settle(300);
      here.computer.ends(DONE);
      await until(async () => (await here.reads()).includes(DONE));
      await until(here.hopIsOver);
      await settle(300);
      expect(here.computer.begun()).toBe(1);
      expect((await here.reads()).filter((line) => line === DONE)).toEqual([
        DONE,
      ]);
    } finally {
      await other.ends();
    }
  }, 30_000);

/** The run the work was given out as, by the computer's queue. */
const runOf = (id: string) =>
  runAsTenant(id, async () => {
    const [turn] = await database
      .select({ runRef: sql<string>`${acpTurns.prompt}->>'runRef'` })
      .from(acpTurns)
      .where(eq(acpTurns.tenantId, id));
    return turn?.runRef;
  });

test("another server saw the work end, and brings that home while the hop still waits here: said once", async () => {
  const here = await atWork("ended-elsewhere");
  await handedWorkEnds(database)({
    tenantId: here.id,
    runRef: await runOf(here.id),
    status: "cancelled",
    why: "stopped",
  });
  here.computer.ends("整理到一半");
  await until(here.hopIsOver);
  await until(async () => (await here.onItsWay()).length === 0);
  await settle(300);
  expect(await here.reads()).toEqual([LEFT_WORK.stopped]);
}, 30_000);

for (const back of [true, false])
  test(`the server starts again while the hop waits, and the computer is removed before the hop is tried again (back by then: ${back}): said once`, async () => {
    const here = await atWork(`removed-left-${back}`);
    await here.hopIsLeft();
    await here.computer.serverRestarts();
    if (back) await here.computer.isBack("running");
    await here.computer.removed();
    await until(async () => (await here.reads()).length > 0);
    await here.hopIsTakenUpAgain();
    await until(here.hopIsOver);
    await until(async () => (await here.onItsWay()).length === 0);
    await settle(300);
    expect(await here.reads()).toEqual([
      expect.stringContaining("移除或换了账号"),
    ]);
    expect(await here.cards()).toEqual(["failed"]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);

test("its card is followed and given to another employee while the hop still waits: said as it is, and nobody is asked to go on with it", async () => {
  const here = await atWork("reassigned-soon");
  await here.follows();
  here.computer.says("整理到一半");
  await here.reassigns(await here.another());
  await until(() => here.computer.cancels.length > 0);
  await until(here.hopIsOver);
  await until(async () => (await here.reads()).length > 0);
  await settle(300);
  expect(await here.reads()).toEqual([
    "这件活换人接手了，小码这边已经停下。做没做完请先核对。",
  ]);
}, 30_000);

/** The hops of this person's were over a day ago, and the server drops what is as old. */
const aDayLater = async (id: string) => {
  await runAsTenant("platform", () =>
    database
      .update(workItems)
      .set({ finishedAt: sql`now() - interval '25 hours'` })
      .where(and(eq(workItems.tenantId, id), isNotNull(workItems.finishedAt))),
  );
  return createHandoffRunner({
    queue: workQueue,
    owner: "reaper",
    sign: () => "",
    auditStore: { insert: async () => undefined },
    delivery: { deliver: async () => lost() },
  }).reap();
};

for (const gone of [false, true])
  test(`the computer is off for longer than a hop is kept, and then does the work (the server goes as it is done: ${gone}): said, and nothing is owed any more`, async () => {
    const here = await scene(`weekend-${gone}`);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await until(async () => (await here.onItsWay()).length === 0);
    expect(await aDayLater(here.id)).toBeGreaterThan(0);
    await here.computer.connects();
    await until(() => here.computer.begun() === 1);
    if (gone) inTheWay.handIn = () => new Promise(() => undefined);
    here.computer.ends(DONE);
    await until(async () => (await here.turns())[0] === "done");
    if (gone) {
      await here.computer.serverRestarts();
      delete inTheWay.handIn;
      await here.wasAWhileAgo();
      await bringsOwed();
    }
    await until(async () => (await here.reads()).length > 1);
    expect(await here.reads()).toEqual([
      QUEUED,
      gone ? endedUnfollowed({ status: "done" }) : DONE,
    ]);
    expect(await here.cards()).toEqual(["awaiting_review"]);
    const owing = await runAsTenant(here.id, () =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(
            eq(workItems.tenantId, here.id),
            sql`${workItems.payload}->>'owes' is not null`,
          ),
        ),
    );
    expect(owing).toEqual([]);
  }, 30_000);

test("what is owed is brought home by the server's own round", async () => {
  const here = await longWork("owed-round");
  inTheWay.handIn = () => new Promise(() => undefined);
  here.computer.ends(DONE);
  await until(async () => (await here.turns())[0] === "done");
  await here.computer.serverRestarts();
  delete inTheWay.handIn;
  await here.wasAWhileAgo();
  const other = await anotherServer(50);
  try {
    await until(async () => (await here.reads()).length > 1);
  } finally {
    await other.ends();
  }
  expect(await here.reads()).toEqual([
    STILL,
    endedUnfollowed({ status: "done" }),
  ]);
}, 30_000);

/** The work ends (`ends`) while the database takes nothing, and the server gives up bringing it home. */
async function notBroughtHome(name: string, ends: [string, string?]) {
  const here = await longWork(name);
  inTheWay.transaction = async () => lost();
  here.computer.ends(...ends);
  await until(async () => (await here.turns())[0] === "done");
  await until(async () => (await here.cards())[0] !== "running");
  await settle(2_000);
  delete inTheWay.transaction;
  await here.wasAWhileAgo();
  expect(await here.reads()).toEqual([STILL]);
  return here;
}

test("it went wrong over there, and that is brought home later: not said to be done", async () => {
  const here = await notBroughtHome("owed-wrong", ["", "error"]);
  await bringsOwed();
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([
    STILL,
    endedUnfollowed({ status: "done", failed: true }),
  ]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("handed in with a file, and its answer never came home: the file stays on its card", async () => {
  const here = await notBroughtHome("owed-file", [DONE]);
  await runAsTenant(here.id, () =>
    database
      .update(tasks)
      .set({ deliverableRef: "file-1" })
      .where(eq(tasks.tenantId, here.id)),
  );
  await bringsOwed();
  await until(async () => (await here.reads()).length > 1);
  expect(await here.card()).toMatchObject({
    status: "awaiting_review",
    deliverableRef: "file-1",
  });
}, 30_000);

test("nobody followed it as it went wrong, and its card is open still: closed as not done", async () => {
  const here = await longWork("owed-wrong-open");
  await here.computer.serverRestarts();
  await runAsTenant(here.id, () =>
    database
      .update(acpTurns)
      .set({
        status: "done",
        prompt: sql`${acpTurns.prompt} || '{"failed": true}'::jsonb`,
      })
      .where(eq(acpTurns.tenantId, here.id)),
  );
  await here.wasAWhileAgo();
  expect(await here.cards()).toEqual(["running"]);
  await bringsOwed();
  await until(async () => (await here.reads()).length > 1);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("answered at the last try, and that the hop is over cannot be written down: not said to have failed as well", async () => {
  const here = await atWork("last-try");
  here.computer.ends("", "error");
  await until(async () => (await here.cards())[0] === "failed");
  await until(async () => !(await here.hopIsHeld()));
  await runAsTenant("platform", () =>
    database
      .update(workItems)
      .set({ attempts: 4 })
      .where(eq(workItems.tenantId, here.id)),
  );
  await here.minuteLater();
  await until(() => here.computer.begun() === 2);
  inTheWay.finish = () => {
    delete inTheWay.finish;
    lost();
  };
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  await until(async () => !inTheWay.finish && !(await here.hopIsHeld()));
  const offered = await runAsTenant(here.id, () =>
    database
      .select({ key: workItems.key })
      .from(workItems)
      .where(eq(workItems.tenantId, here.id)),
  );
  expect(offered.filter(({ key }) => key.startsWith("notice:"))).toEqual([]);
  expect(await here.reads()).toEqual([DONE]);
}, 30_000);

test("the database does not take it that the card is closed: it is closed a moment later", async () => {
  const here = await atWork("close-fails");
  inTheWay.close = () => {
    delete inTheWay.close;
    lost();
  };
  here.computer.ends(DONE);
  await until(async () => (await here.cards())[0] === "awaiting_review");
  expect(inTheWay.close).toBeUndefined();
  expect(await here.cards()).toEqual(["awaiting_review"]);
  // The wait may be over meanwhile, and that it still goes on said first.
  await until(async () => (await here.reads()).includes(DONE));
  expect((await here.reads()).filter((line) => line === DONE)).toEqual([DONE]);
}, 30_000);

/** The conversation is the employee's in a group, where others read what is said. */
const inAGroup = async (
  { id, threadId }: { id: string; threadId: string },
  /** Whose the group is: the team's, where others are in it. */
  tenantId = id,
) =>
  runAsTenant(tenantId === id ? id : "platform", async () => {
    const at = { channelId: `${id}-group`, agentId: `${id}-bot`, tenantId };
    await database
      .insert(channels)
      .values({ id: at.channelId, name: "群", description: "", tenantId });
    await database
      .insert(groupBotThreads)
      .values({ ...at, ownerUserId: id, threadId });
  });

for (const how of ["cut", "removed", "done"] as const)
  test(`asked in a group, and the work is over after the hop is (${how}): nobody reads of its hirer's account or computer, and its own words stay as they are`, async () => {
    const here = await longWork(`group-${how}`);
    await inAGroup(here);
    const told = () =>
      toldGroups.filter(({ threadId }) => threadId === here.threadId);
    await until(() => told().length > 0);
    const own = "这台电脑已经移除，这件活停了，我换了一台做完的。";
    if (how === "cut") {
      await runAsTenant(here.id, () =>
        takeBackAcpTurns(database, here.id, { keepOwn: false }),
      );
      await threadRunner.stopTenant(here.id, { keepOwn: false });
    } else if (how === "removed") await here.computer.removed();
    else here.computer.ends(own);
    await until(() => told().length > 1);
    await settle(300);
    expect(told()).toHaveLength(2);
    const said = told().at(-1);
    if (how === "done") {
      expect(said).toMatchObject({ text: own });
      expect(said).not.toHaveProperty("fixed");
    } else {
      expect(said?.text).not.toMatch(/熊宝账号|电脑/);
      expect(said?.text).toMatch(/没有做完|还没做完/);
      // Nobody is asked whether it may be shared: it is the server's own.
      expect(said?.fixed).toStartWith("handoff-fixed-");
    }
  }, 30_000);

test("asked in a group, and that it was told how the work ended cannot be written down: it is the same line there, and another work's is not", async () => {
  const lines: (string | undefined)[][] = [];
  for (const name of ["group-again-1", "group-again-2"]) {
    const here = await longWork(name);
    await inAGroup(here);
    const fixed = () =>
      toldGroups
        .filter(({ threadId }) => threadId === here.threadId)
        .flatMap((line) => line.fixed ?? []);
    inTheWay.finish = () => {
      delete inTheWay.finish;
      lost();
    };
    await here.computer.removed();
    await until(() => fixed().length > 0);
    await until(async () => !inTheWay.finish);
    await runAsTenant("platform", () =>
      database
        .update(workItems)
        .set({ runAt: sql`now()` })
        .where(eq(workItems.tenantId, here.id)),
    );
    await until(() => fixed().length > 1);
    lines.push(fixed());
  }
  const [first = [], second = []] = lines;
  expect(new Set(first).size).toBe(1);
  expect(new Set(second).size).toBe(1);
  expect(first[0]).not.toBe(second[0]);
}, 60_000);

/** What the version before wrote down of this person's work, and what it did not. */
const byTheVersionBefore = (id: string) =>
  runAsTenant(id, async () => {
    await database
      .update(acpTurns)
      .set({
        prompt: sql`${acpTurns.prompt} - 'failed' - 'askedIn' - 'claimedAt'`,
      })
      .where(eq(acpTurns.tenantId, id));
    await database
      .update(workItems)
      .set({ payload: sql`${workItems.payload} - 'failedTry' - 'owes'` })
      .where(eq(workItems.tenantId, id));
  });

test("a try went wrong under the version before, and this one has the hop: not said to be done", async () => {
  const here = await atWork("before-wrong");
  here.computer.ends("", "error");
  await until(async () => (await here.cards())[0] === "failed");
  await until(async () => !(await here.hopIsHeld()));
  await byTheVersionBefore(here.id);
  await here.minuteLater();
  await until(() => here.computer.begun() === 2);
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  expect(await here.reads()).toEqual([DONE]);
}, 30_000);

for (const back of [true, false])
  test(`begun under the version before, and its computer is removed under this one (back by then: ${back}): not said to be unbegun`, async () => {
    const here = await longWork(`before-removed-${back}`);
    here.computer.says("整理到一半");
    await settle(200);
    await byTheVersionBefore(here.id);
    await here.computer.serverRestarts();
    if (back) await here.computer.isBack("running");
    await here.computer.removed();
    await until(async () => (await here.reads()).length > 1);
    expect(await here.reads()).toEqual([
      STILL,
      expect.stringContaining("请先核对"),
    ]);
  }, 30_000);

for (const [what, then] of [
  ["nothing more", async () => undefined],
  [
    "followed by its person",
    (id: string, card: string) => delivery.track(id, card, `user:${id}`),
  ],
  [
    "cancelled by its person",
    (id: string, card: string) =>
      database
        .update(tasks)
        .set({ status: "cancelled" })
        .where(and(eq(tasks.tenantId, id), eq(tasks.id, card))),
  ],
] as const)
  test(`work an employee without a computer of its own answered, its card ${what}: the activity has it as delivered, as ever`, async () => {
    const id = `hopext-plain-${what.length}-${suite}`;
    const [asks, does, threadId] = [`${id}-asks`, `${id}-does`, randomUUID()];
    const key = `${threadId}-r1:${does}`;
    const runRef = handoffRunId(key, 1);
    await runAsTenant(id, async () => {
      await database
        .insert(users)
        .values({ id, email: `${id}@example.test`, name: "Owner" });
      for (const one of [asks, does])
        await database
          .insert(agents)
          .values({ id: one, name: one, type: "built_in", configuration: {} });
      await database
        .insert(threads)
        .values({ id: threadId, agentId: asks, messagesSnapshot: [] });
    });
    const card = await board.opened({
      tenantId: id,
      title: "查一下天气",
      executorAgentId: does,
      source: "handoff",
      channelRef: threadId,
      runRef,
    });
    await runAsTenant(id, async () => void (await then(id, card ?? "")));
    await board.finished({ tenantId: id, runRef, failed: false });
    await runAsTenant(id, () =>
      database.insert(workItems).values({
        kind: "bot.message",
        key,
        attempts: 1,
        finishedAt: new Date(),
        payload: {
          fromBotId: asks,
          toBotId: does,
          actorId: id,
          threadId,
          runId: `${threadId}-r1`,
          depth: 0,
          task: "查一下天气",
        },
      }),
    );
    const shown = await runAsTenant(id, () =>
      createActivityStore(database).forBot(id, does),
    );
    expect(
      Object.entries(shown).flatMap(([where, items]) =>
        items
          .filter(({ kind }) => kind === "handoff")
          .map(({ status }) => `${where}/${status}`),
      ),
    ).toEqual(["completed/delivered"]);
  });

const REMOVED = expect.stringContaining("移除或换了账号，停在这里");
const NEVER_BEGAN = (how: "removed" | "cut") =>
  expect.stringMatching(
    how === "removed"
      ? /还没开始，那台电脑就被移除/
      : /还没开始，熊宝账号就停用或注销了/,
  );

/** What had waited for the computer is dropped, as its computer is removed or the 熊宝 account is cut. */
const drops = async (
  here: Awaited<ReturnType<typeof scene>>,
  how: "removed" | "cut",
) => {
  if (how === "removed") return void (await here.computer.removed());
  await runAsTenant(here.id, () =>
    takeBackAcpTurns(database, here.id, { keepOwn: false }),
  );
  await notices(here.id);
};
/** The hop is over, and nothing of it is on its way any more. */
const allSaid = async (here: Awaited<ReturnType<typeof scene>>) => {
  expect(await until(here.hopIsOver, 20_000)).toBeTrue();
  expect(
    await until(async () => (await here.onItsWay()).length === 0, 20_000),
  ).toBeTrue();
  await settle(300);
};

for (const how of ["removed", "cut"] as const)
  test(`the computer is off for longer than a hop is kept, and then the work is dropped (${how}): said once, and why`, async () => {
    const here = await scene(`weekend-${how}`);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await until(async () => (await here.onItsWay()).length === 0);
    await aDayLater(here.id);
    await drops(here, how);
    await until(async () => (await here.reads()).length > 1);
    await here.wasAWhileAgo();
    await bringsOwed();
    await allSaid(here);
    expect(await here.reads()).toEqual([QUEUED, NEVER_BEGAN(how)]);
    expect(await here.cards()).toEqual(["failed"]);
  }, 30_000);

for (const how of ["removed", "cut"] as const)
  test(`the work waits for the computer, its server goes before the hop is over, and the work is dropped (${how}): said once, and why`, async () => {
    const here = await scene(`dropped-left-${how}`);
    let gone = false;
    inTheWay.transaction = async (run) => {
      if ((await here.turns()).length === 0) return run();
      gone = true;
      return lost();
    };
    await here.handsOver();
    await until(() => gone);
    await until(async () => !(await here.hopIsHeld()));
    delete inTheWay.transaction;
    expect(await here.turns()).toEqual(["queued"]);
    if (how === "cut")
      configureQueuedSignIn({ stoppedAtCut: async () => true });
    try {
      await drops(here, how);
      await until(async () => (await here.reads()).length > 0);
      await here.minuteLater();
      await allSaid(here);
    } finally {
      configureQueuedSignIn({});
    }
    expect(await here.reads()).toEqual([NEVER_BEGAN(how)]);
    expect(await here.cards()).toEqual(["failed"]);
  }, 30_000);

for (const [how, marked] of [
  ["removed", false],
  ["cut", false],
  ["removed", true],
] as const)
  test(`the work waits for the computer and is dropped (${how}), and the server goes before it says so (marked as told by then: ${marked}): the next round does, once`, async () => {
    const here = await scene(`untold-${how}-${marked}`);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await until(async () => (await here.onItsWay()).length === 0);
    inTheWay.noNotice = true;
    await drops(here, how);
    await settle(300);
    delete inTheWay.noNotice;
    if (marked)
      await runAsTenant(here.id, () =>
        database
          .update(acpTurns)
          .set({ prompt: promptMarked(CUT_MARKS.told) })
          .where(eq(acpTurns.tenantId, here.id)),
      );
    expect(await here.reads()).toEqual([QUEUED]);
    await here.wasAWhileAgo();
    await bringsOwed();
    await bringsOwed();
    await tellDropped(here.id);
    await allSaid(here);
    expect(await here.reads()).toEqual([QUEUED, NEVER_BEGAN(how)]);
    expect(await here.cards()).toEqual(["failed"]);
  }, 30_000);

test("the conversation is busy as what was dropped is to be said, and the server goes: said as soon as it is not, once", async () => {
  const here = await scene("untold-busy");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await until(async () => (await here.onItsWay()).length === 0);
  const then = post;
  let tries = 0;
  post = async () => {
    tries += 1;
    return "busy";
  };
  inTheWay.noNotice = true;
  await here.computer.removed();
  await here.wasAWhileAgo();
  await bringHomeWhatIsOwed({
    database,
    board,
    // The server goes after that one try.
    tellDropped: createDroppedTurnNotices({
      database,
      closeCard: async () => undefined,
      tell: sayWhereTurnWasAsked(database, sayAsBot),
      tellAgainMs: 1_000_000,
    }),
  })();
  expect(tries).toBe(1);
  expect(await here.reads()).toEqual([QUEUED]);
  post = then;
  await bringsOwed();
  await bringsOwed();
  await allSaid(here);
  expect(await here.reads()).toEqual([QUEUED, NEVER_BEGAN("removed")]);
}, 30_000);

for (const how of ["removed", "cut"] as const)
  test(`the work is dropped (${how}) before its hop is over, and the server goes before it says so: said as the hop is given up`, async () => {
    const here = await scene(`untold-left-${how}`);
    let gone = false;
    inTheWay.transaction = async (run) => {
      if ((await here.turns()).length === 0) return run();
      gone = true;
      return lost();
    };
    await here.handsOver();
    await until(() => gone);
    await until(async () => !(await here.hopIsHeld()));
    delete inTheWay.transaction;
    if (how === "cut")
      configureQueuedSignIn({ stoppedAtCut: async () => true });
    try {
      inTheWay.noNotice = true;
      await drops(here, how);
      await settle(300);
      expect(await here.reads()).toEqual([]);
      await here.minuteLater();
      await allSaid(here);
    } finally {
      configureQueuedSignIn({});
    }
    expect(await here.reads()).toEqual([NEVER_BEGAN(how)]);
    expect(await here.cards()).toEqual(["failed"]);
  }, 30_000);

for (const [how, told] of [
  ["removed", true],
  ["cut", true],
  ["removed", false],
] as const)
  test(`the work is queued, and dropped (${how}) before the hop is written down as over (said so by then: ${told}): not said to go on by itself`, async () => {
    const here = await scene(`dropped-first-${how}-${told}`);
    let go: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      go = done;
    });
    let held = false;
    inTheWay.transaction = async (run) => {
      if ((await here.turns()).length > 0) {
        held = true;
        await gate;
      }
      return run();
    };
    await here.handsOver();
    await until(() => held);
    if (!told) inTheWay.noNotice = true;
    await drops(here, how);
    if (told) await until(async () => (await here.reads()).length > 0);
    delete inTheWay.transaction;
    go();
    await allSaid(here);
    expect(await here.reads()).toEqual([NEVER_BEGAN(how)]);
    expect(await here.cards()).toEqual(["failed"]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);

for (const how of ["removed", "cut"] as const)
  test(`the work is dropped (${how}) just as the hop is written down as over: that it goes on by itself is not the last word`, async () => {
    const here = await scene(`dropped-as-${how}`);
    let dropped: Promise<void> | undefined;
    inTheWay.commit = async (transaction) => {
      const queued = await transaction
        .select({ turnId: acpTurns.turnId })
        .from(acpTurns)
        .where(eq(acpTurns.tenantId, here.id));
      if (dropped || queued.length === 0) return;
      dropped = drops(here, how);
      // Time enough to be told, if nothing keeps it.
      await settle(700);
    };
    await here.handsOver();
    await until(() => dropped !== undefined);
    await dropped;
    await until(async () => (await here.cards())[0] === "failed");
    await allSaid(here);
    const reads = await here.reads();
    expect(reads.at(-1)).toEqual(NEVER_BEGAN(how));
    expect(reads.filter((line) => line !== QUEUED)).toHaveLength(1);
  }, 30_000);

for (const [how, text, stop] of [
  ["without a word", "小码做完了这件活。"],
  ["in an error", "小码没能完成这件活。", "error"],
] as const)
  test(`its work is over ${how} after the hop is, and who asked is paused by then: that is said all the same`, async () => {
    const here = await longWork(`paused-${stop ?? "wordless"}`);
    await until(async () => (await here.reads()).length > 0);
    await runAsTenant(here.id, () =>
      createBotLifecycleStore(database).pause(here.id, `${here.id}-bot`),
    );
    here.computer.ends("", stop);
    await allSaid(here);
    expect(await here.reads()).toEqual([STILL, text]);
  }, 30_000);

for (const how of ["removed", "cut"] as const)
  test(`the server goes as the work went wrong over there, and then (${how}) before the hop is tried again: its card is closed`, async () => {
    const here = await atWork(`left-wrong-${how}`);
    await here.hopIsLeft();
    await here.computer.serverRestarts();
    await runAsTenant(here.id, () =>
      database
        .update(acpTurns)
        .set({
          status: "done",
          prompt: sql`${acpTurns.prompt} || '{"failed": true}'::jsonb`,
        })
        .where(eq(acpTurns.tenantId, here.id)),
    );
    await here.wasAWhileAgo();
    expect(await here.cards()).toEqual(["running"]);
    if (how === "cut")
      configureQueuedSignIn({ stoppedAtCut: async () => true });
    try {
      await drops(here, how);
      await here.hopIsTakenUpAgain();
      await allSaid(here);
    } finally {
      configureQueuedSignIn({});
    }
    expect(await here.reads()).toHaveLength(1);
    expect(await here.cards()).toEqual(["failed"]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);

test("the server goes as the work went wrong over there, and the hop is tried again: the first try's card is closed", async () => {
  const here = await atWork("wrong-again");
  await here.hopIsLeft();
  await here.computer.serverRestarts();
  await runAsTenant(here.id, () =>
    database
      .update(acpTurns)
      .set({
        status: "done",
        prompt: sql`${acpTurns.prompt} || '{"failed": true}'::jsonb`,
      })
      .where(eq(acpTurns.tenantId, here.id)),
  );
  await here.wasAWhileAgo();
  expect(await here.cards()).toEqual(["running"]);
  await here.computer.isBack("lost");
  await here.hopIsTakenUpAgain();
  await until(() => here.computer.begun() === 2);
  expect(await here.cards()).toEqual(["failed", "running"]);
  here.computer.ends(DONE);
  await allSaid(here);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.cards()).toEqual(["failed", "awaiting_review"]);
}, 30_000);

test("a try went wrong under the version before, and its computer is removed before the next one: not said to be done", async () => {
  const here = await atWork("before-wrong-removed");
  here.computer.ends("", "error");
  await until(async () => (await here.cards())[0] === "failed");
  await until(async () => !(await here.hopIsHeld()));
  await byTheVersionBefore(here.id);
  await here.computer.removed();
  await here.minuteLater();
  await allSaid(here);
  expect(await here.reads()).toEqual([REMOVED]);
  expect(await here.cards()).toEqual(["failed"]);
}, 30_000);

test("the computer is removed as the work is done, and the hop is taken up again before its answer is home: that is said, and it reads as delivered", async () => {
  const here = await atWork("done-removed");
  await here.hopIsLeft();
  let handedIn: () => void = () => undefined;
  const handingIn = new Promise<void>((done) => {
    handedIn = done;
  });
  inTheWay.handIn = () => handingIn;
  here.computer.ends(DONE);
  await until(async () => (await here.turns())[0] === "done");
  await here.computer.removed();
  await here.hopIsTakenUpAgain();
  await until(async () => !(await here.hopIsHeld()));
  handedIn();
  delete inTheWay.handIn;
  await until(async () => (await here.reads()).length > 0);
  await here.minuteLater();
  await allSaid(here);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("the work is done and said, that the hop is over cannot be written down, and then the computer is removed: it reads as delivered", async () => {
  const here = await atWork("said-removed");
  inTheWay.finish = () => {
    delete inTheWay.finish;
    lost();
  };
  here.computer.ends(DONE);
  await until(async () => !inTheWay.finish && !(await here.hopIsHeld()));
  await until(async () => (await here.reads()).length > 0);
  await here.computer.removed();
  await here.minuteLater();
  await allSaid(here);
  expect(await here.reads()).toEqual([DONE]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

for (const [status, said, card, shown] of [
  ["done", endedUnfollowed({ status: "done" }), "awaiting_review", "delivered"],
  ["cancelled", REMOVED, "failed", "stopped"],
] as const)
  test(`the server goes as the work is over (${status}), and the computer is removed before the hop is tried again: what is said, its card and the activity agree`, async () => {
    const here = await atWork(`left-removed-${status}`);
    await here.hopIsLeft();
    await here.computer.serverRestarts();
    await here.isOver(status);
    await here.wasAWhileAgo();
    await here.computer.removed();
    await here.hopIsTakenUpAgain();
    await allSaid(here);
    expect(await here.reads()).toEqual([said]);
    expect(await here.cards()).toEqual([card]);
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);

test("the one that asked is paused as the work is stopped with its computer: that is said all the same", async () => {
  const here = await atWork("asker-paused");
  here.computer.says("整理到一半");
  await runAsTenant(here.id, () =>
    createBotLifecycleStore(database).pause(here.id, `${here.id}-bot`),
  );
  await here.computer.removed();
  await allSaid(here);
  expect(await here.reads()).toEqual([REMOVED]);
}, 30_000);

test("its answer names the hop that waits for it, and none where that is over", async () => {
  const names: (string | null)[] = [];
  const hops: string[] = [];
  for (const begins of [() => atWork("in-time"), () => longWork("too-late")]) {
    const here = await begins();
    here.computer.ends(DONE);
    await until(async () => (await here.reads()).includes(DONE));
    const rows = await runAsTenant(here.id, () =>
      database
        .select({
          key: workItems.key,
          answer: sql<string>`${workItems.payload}->>'answer'`,
          hop: sql<string | null>`${workItems.payload}->>'hop'`,
        })
        .from(workItems)
        .where(eq(workItems.tenantId, here.id)),
    );
    names.push(...rows.filter((row) => row.answer === DONE).map((r) => r.hop));
    hops.push(rows.find(({ key }) => key.startsWith("hop:"))?.key ?? "");
  }
  expect(names).toEqual([hops[0] ?? "", null]);
}, 30_000);

test("its person cancels the card of work that is done: the activity has it as cancelled", async () => {
  const here = await atWork("card-cancelled");
  here.computer.ends(DONE);
  await until(async () => (await here.cards())[0] === "awaiting_review");
  await until(here.hopIsOver);
  await runAsTenant(here.id, () =>
    database
      .update(tasks)
      .set({ status: "cancelled" })
      .where(eq(tasks.tenantId, here.id)),
  );
  expect(await here.turns()).toEqual(["done"]);
  expect(await here.shown()).toEqual({ completed: ["cancelled", "cancelled"] });
}, 30_000);

/** An administrator disables the whole account, and what runs is stopped (index.ts). */
const disables = async (id: string) => {
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    voidedReasonOf: (userId, runRef) =>
      runAsTenant(userId, () =>
        reasonOfRun(database, userId, runRef, undefined),
      ),
  });
  await runAsTenant("platform", () =>
    database.transaction((transaction) => banPerson(transaction, id, "admin")),
  );
  await threadRunner.stopTenant(id, { keepOwn: false });
};
/** And lets its person back in: what waited is void, and who is to hear so is told. */
const letsBackIn = async (id: string) => {
  expect(await liftBan(database, id, "here")).toMatchObject({ heldBy: null });
  // What waits to be said may be looked for before what was dropped is told.
  await runAsTenant("platform", () =>
    database.execute(
      sql`select pg_notify(${WORK_OFFERED_TOPIC}, 'bot.message')`,
    ),
  );
  await settle(300);
  await notices(id);
};
/** All of it two minutes back, the time its person was out included: in the order it happened in. */
const allWasAWhileAgo = (id: string) =>
  runAsTenant("platform", async () => {
    const back = 2 * 60_000;
    await database
      .update(acpTurns)
      .set({
        createdAt: sql`${acpTurns.createdAt} - interval '2 minutes'`,
        updatedAt: sql`${acpTurns.updatedAt} - interval '2 minutes'`,
        prompt: sql`case when ${acpTurns.prompt} ? 'claimedAt' then jsonb_set(${acpTurns.prompt}, '{claimedAt}',
          to_jsonb((${acpTurns.prompt}->>'claimedAt')::float8 - ${back}::int)) else ${acpTurns.prompt} end`,
      })
      .where(eq(acpTurns.tenantId, id));
    const out = eq(verifications.id, `access-outages:${id}`);
    const [kept] = await database.select().from(verifications).where(out);
    const outages = JSON.parse(kept?.value ?? "[]") as [number, number][];
    expect(outages.length).toBeGreaterThan(0);
    await database
      .update(verifications)
      .set({
        value: JSON.stringify(
          outages.map((times) => times.map((at) => at - back)),
        ),
      })
      .where(out);
  });
const VOID = expect.stringMatching(/^账号停用过，停用前还没做完的活已经作废/);

for (const how of ["there", "away", "restarted"] as const)
  test(`the whole account is disabled while the work goes on, its hop over, and its person is let back in (its computer: ${how}): said once, and why`, async () => {
    const here = await longWork(`disabled-${how}`);
    here.computer.says("整理到一半");
    if (how === "away") here.computer.goesAway();
    if (how === "restarted") await here.computer.serverRestarts();
    await disables(here.id);
    await settle(500);
    // Nobody is there to read it.
    expect(await here.reads()).toEqual([STILL]);
    await letsBackIn(here.id);
    if (how !== "there") await here.computer.isBack("running");
    await until(async () => (await here.reads()).length > 1);
    // Nobody who looks for what is still owed says it again.
    await allWasAWhileAgo(here.id);
    await bringsOwed();
    await settle(300);
    await allSaid(here);
    expect(await here.reads()).toEqual([STILL, VOID]);
    expect(await here.cards()).toEqual(["failed"]);
    // As the rest of what was void, and not as if somebody had cancelled it.
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
    expect(here.computer.begun()).toBe(1);
  }, 60_000);

for (const how of ["at work", "done"] as const)
  test(`a group was told that it will hear of the work, and the whole account is disabled (${how}): it hears how that ended once its person is back, and of no account`, async () => {
    const here = await longWork(`disabled-group-${how.replace(" ", "-")}`);
    await inAGroup(here, TEAM_TENANT);
    const told = () =>
      toldGroups
        .filter(({ threadId }) => threadId === here.threadId)
        .map(({ text }) => text);
    await until(() => told().length > 0);
    if (how === "done") {
      // Its server is gone before what came of it could be said.
      await here.computer.serverRestarts();
      await here.isOver("done");
    }
    await disables(here.id);
    await settle(300);
    expect(told()).toHaveLength(1);
    await letsBackIn(here.id);
    await allWasAWhileAgo(here.id);
    await bringsOwed();
    await until(() => told().length > 1);
    await allSaid(here);
    expect(told()).toHaveLength(2);
    expect(told().at(-1)).toMatch(
      how === "done" ? /^这件活做完了/ : /^这件活停在这里/,
    );
    expect(told().at(-1)).not.toMatch(/账号|停用/);
  }, 60_000);

test("the whole account is disabled while the hop waits for the work: void with the rest, and it is not given out again", async () => {
  const here = await atWork("disabled-in-time");
  await disables(here.id);
  await until(here.hopIsOver);
  await letsBackIn(here.id);
  await allWasAWhileAgo(here.id);
  await bringsOwed();
  await settle(300);
  expect(await here.reads()).toEqual([]);
  expect(await here.cards()).toEqual(["failed"]);
  expect(here.computer.begun()).toBe(1);
}, 60_000);

test("the whole account is disabled while the work waits for its computer: void, which is said once its person is back, and it never begins", async () => {
  const here = await scene("disabled-queued");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await until(async () => (await here.onItsWay()).length === 0);
  await disables(here.id);
  await letsBackIn(here.id);
  await here.computer.connects();
  await allWasAWhileAgo(here.id);
  await bringsOwed();
  await until(async () => (await here.reads()).length > 1);
  await allSaid(here);
  expect(await here.reads()).toEqual([
    QUEUED,
    expect.stringMatching(/^账号停用过，交给小码的这件活还没开始就作废了/),
  ]);
  expect(await here.turns()).toEqual(["cancelled"]);
  expect(here.computer.begun()).toBe(0);
}, 60_000);

for (const how of ["at work", "restarted", "queued"] as const)
  test(`the whole account is disabled before the conversation could be told that the work goes on (${how}): that is not said once its person is back, only that it is void`, async () => {
    const here = await scene(`disabled-untold-${how.replace(" ", "-")}`);
    busy.add(here.threadId);
    if (how !== "queued") await here.computer.connects();
    await here.handsOver();
    await until(async () => (await here.onItsWay()).length > 0);
    await until(here.hopIsOver);
    if (how === "restarted") await here.computer.serverRestarts();
    await disables(here.id);
    busy.delete(here.threadId);
    await settle(300);
    expect(await here.reads()).toEqual([]);
    await letsBackIn(here.id);
    await allWasAWhileAgo(here.id);
    await bringsOwed();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(await here.reads()).toEqual([
      how === "queued"
        ? expect.stringMatching(/^账号停用过，交给小码的这件活还没开始就作废了/)
        : VOID,
    ]);
    expect(await here.cards()).toEqual(["failed"]);
  }, 60_000);

test("the work is done, and the whole account is disabled before its answer is read: it is there once its person is back", async () => {
  const here = await longWork("disabled-done");
  busy.add(here.threadId);
  here.computer.ends(DONE);
  await until(async () => (await here.onItsWay()).length > 0);
  await disables(here.id);
  busy.delete(here.threadId);
  await settle(300);
  expect(await here.reads()).toEqual([STILL]);
  await letsBackIn(here.id);
  await until(async () => (await here.reads()).length > 1);
  await allSaid(here);
  expect(await here.reads()).toEqual([STILL, DONE]);
  expect(await here.cards()).toEqual(["awaiting_review"]);
}, 60_000);
/** What its person does with the card they follow, and what is said of the work where it was asked. */
const OFF_CARD = {
  cancelled: {
    does: (here: Awaited<ReturnType<typeof scene>>, card?: string) =>
      here.cancels(card),
    says: "这件活已取消，小码这边已经停下。做没做完请先核对。",
    never: "这件活已取消。",
  },
  reassigned: {
    does: async (here: Awaited<ReturnType<typeof scene>>, card?: string) =>
      here.reassigns(await here.another(), card),
    says: "这件活换人接手了，小码这边已经停下。做没做完请先核对。",
    never: "这件活换人接手了，小码没有开始做。",
  },
} as const;
const OFF = Object.keys(OFF_CARD) as (keyof typeof OFF_CARD)[];

/** Handed over while the computer is off, which then comes back and is at it. */
const begunLater = async (name: string) => {
  const here = await scene(name);
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  return here;
};

for (const how of OFF) {
  const { does, says, never } = OFF_CARD[how];
  test(`its card is followed while the work waits for the computer, and ${how}: the computer never begins it`, async () => {
    const here = await scene(`off-card-queued-${how}`);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await here.follows();
    await does(here);
    await until(async () => (await here.reads()).length > 1);
    await here.computer.connects();
    await settle(500);
    expect(here.computer.begun()).toBe(0);
    expect(await here.turns()).toEqual(["cancelled"]);
    expect(await here.reads()).toEqual([QUEUED, never]);
  }, 30_000);

  for (const [when, begins] of [
    ["had waited for the computer", begunLater],
    [
      "outlived its server",
      async (name: string) => {
        const here = await longWork(name);
        await here.computer.serverRestarts();
        // The one that went runs in this process too, and would still be known here.
        endTurn((await here.card()).runRef ?? "");
        await here.computer.isBack("running");
        await settle(300);
        return here;
      },
    ],
    [
      "has another round on its card",
      async (name: string) => {
        const here = await longWork(name);
        await here.follows();
        const { id } = await here.card();
        expect(await delivery.attachRun(here.id, id, `${id}-nudge`)).toBe(true);
        return here;
      },
    ],
  ] as const)
    test(`its card is followed and ${how}, where the work ${when}: the computer stops, and what it says after that is not said`, async () => {
      const here = await begins(`off-card-${when.length}-${how}`);
      if (!(await here.card()).tracked) await here.follows();
      const before = await here.reads();
      await does(here);
      expect(await until(() => here.computer.cancels.length > 0)).toBeTrue();
      here.computer.ends(DONE);
      await until(async () => (await here.reads()).length > before.length);
      await allSaid(here);
      expect(here.computer.cancels).toHaveLength(1);
      expect(await here.turns()).toEqual(["cancelled"]);
      const reads = await here.reads();
      expect(reads.slice(0, -1)).toEqual(before);
      expect(reads.at(-1)).toEndWith(says);
      // Said once, also where the run that was stopped says so of itself.
      expect(reads.at(-1)?.split("请先核对")).toHaveLength(2);
      expect(await here.shown()).toEqual({
        completed: ["cancelled", "cancelled"],
      });
    }, 30_000);

  test(`the first try went wrong, and its card is ${how} before the next one: the computer does not get the work again`, async () => {
    const here = await atWork(`off-card-between-${how}`);
    await here.follows();
    here.computer.ends("整理到一半", "error");
    await until(async () => (await here.turns())[0] === "done");
    await until(async () => !(await here.hopIsHeld()));
    await does(here);
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([says]);
    // Of somebody else's card, the activity has how this one's try went.
    const shown = how === "cancelled" ? "cancelled" : "failed";
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);
}

test("one of two pieces of work of the same employee is cancelled on its card: the other goes on", async () => {
  const here = await scene("off-card-two");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.follows();
  const { runRef } = await here.card();
  await runAsTenant(here.id, async () => {
    const [turn] = await database
      .select()
      .from(acpTurns)
      .where(eq(acpTurns.tenantId, here.id));
    if (!turn) throw new Error("it was not handed over");
    await database.insert(acpTurns).values({
      ...turn,
      id: randomUUID(),
      turnId: randomUUID(),
      threadId: randomUUID(),
      prompt: { ...(turn.prompt as object), runRef: `${runRef}-other` },
    });
  });
  await here.cancels();
  await until(async () => (await here.turns()).includes("cancelled"));
  await settle(300);
  expect((await here.turns()).sort()).toEqual(["cancelled", "queued"]);
}, 30_000);

/** A first try that went wrong, its card followed, and the hop waits to be tried again. */
const betweenTries = async (name: string) => {
  inTheWay.onCard = true;
  const here = await atWork(name);
  await here.follows();
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.card()).lastError !== null);
  await until(async () => !(await here.hopIsHeld()));
  return here;
};

/** The same, and the second one at the work. */
const secondTry = async (name: string) => {
  const here = await betweenTries(name);
  await here.minuteLater();
  await until(() => here.computer.begun() === 2);
  await until(async () => (await here.card()).activeRunRef !== null);
  return here;
};

test("the first try went wrong and its card is followed: the card goes on with the second, and has what that one hands in", async () => {
  const here = await secondTry("carried");
  here.computer.ends(`${DONE}\n\n结论：${DONE}\n自查：看过一遍`);
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect(await here.cards()).toEqual(["awaiting_review"]);
  expect(await here.card()).toMatchObject({
    tracked: true,
    activeRunRef: null,
  });
  expect(await here.shown()).toEqual({ completed: ["delivered", "delivered"] });
}, 30_000);

test("the first try went wrong and its card is followed, and is cancelled as the second is at it: that one stops", async () => {
  const here = await secondTry("carried-off");
  await here.cancels();
  expect(await until(() => here.computer.cancels.length > 0)).toBeTrue();
  await until(async () => (await here.reads()).length > 0);
  await here.minuteLater();
  await allSaid(here);
  expect(here.computer.begun()).toBe(2);
  expect(await here.cards()).toEqual(["cancelled"]);
}, 30_000);

for (const how of OFF) {
  const { does, says } = OFF_CARD[how];
  // Of somebody else's card, the activity has how this one's try went.
  const shown = how === "cancelled" ? "cancelled" : "failed";
  const saidOnce = async (here: Awaited<ReturnType<typeof scene>>) => {
    await until(async () => !(await here.hopIsHeld()));
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([says]);
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  };

  for (const where of ["is made ready", "is about to be queued"] as const)
    test(`the first try went wrong, and its card is ${how} as the next one ${where}: the computer does not get the work again`, async () => {
      const here = await betweenTries(`off-card-${where.length}-${how}`);
      let did = false;
      const meanwhile = async () => {
        if (did) return;
        did = true;
        await does(here);
      };
      if (where === "is made ready") inTheWay.history = meanwhile;
      else
        inTheWay.turns = {
          enqueue: async (turn) => {
            await meanwhile();
            return turns.enqueue(turn);
          },
        };
      await here.minuteLater();
      await until(() => did);
      await saidOnce(here);
    }, 30_000);

  test(`the first try went wrong, and its card is ${how} just as the next one is written in the queue: that one is found there, and stops`, async () => {
    const here = await betweenTries(`off-card-writing-${how}`);
    here.computer.goesAway();
    let written = false;
    let off: Promise<unknown> | undefined;
    const slow = createAcpTurnStore(
      new Proxy(database, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (key !== "transaction")
            return typeof value === "function" ? value.bind(target) : value;
          return (work: Parameters<typeof database.transaction>[0]) =>
            target.transaction(async (transaction) => {
              const done = await work(transaction);
              off = does(here).then(() => {
                written = true;
              });
              await settle(300);
              expect(written).toBeFalse();
              return done;
            });
        },
      }),
    );
    inTheWay.turns = { enqueue: (turn) => slow.enqueue(turn) };
    await here.minuteLater();
    await until(() => written);
    await off;
    await until(async () => (await here.turns()).includes("cancelled"));
    expect((await here.turns()).sort()).toEqual(["cancelled", "done"]);
    await here.computer.connects();
    await settle(300);
    expect(here.computer.begun()).toBe(1);
  }, 30_000);

  test(`the first try went wrong, the next one failed before it got as far as the computer, and its card is ${how}: that is said`, async () => {
    const here = await betweenTries(`off-card-short-${how}`);
    let tried = false;
    inTheWay.history = async () => {
      tried = true;
      return lost();
    };
    await here.minuteLater();
    await until(() => tried);
    await until(async () => !(await here.hopIsHeld()));
    delete inTheWay.history;
    await does(here);
    await saidOnce(here);
  }, 30_000);
}

for (const how of OFF) {
  const { does, never } = OFF_CARD[how];
  test(`the first try failed before it got as far as the computer, and its card is ${how} before the next one: that is said where it was asked`, async () => {
    const here = await scene(`off-card-never-${how}`);
    await here.computer.connects();
    let tried = false;
    inTheWay.turns = {
      enqueue: async () => {
        // Its person follows it as it begins.
        await here.follows();
        tried = true;
        return lost();
      },
    };
    await here.handsOver();
    await until(() => tried);
    await until(async () => !(await here.hopIsHeld()));
    delete inTheWay.turns;
    await does(here);
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(0);
    expect(await here.reads()).toEqual([never]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);
}

/** The hop has its last try next. */
const lastTryNext = ({ id }: { id: string }) =>
  runAsTenant("platform", () =>
    database
      .update(workItems)
      .set({ attempts: DEFAULT_MAX_ATTEMPTS - 1 })
      .where(
        and(
          eq(workItems.tenantId, id),
          eq(workItems.kind, HANDOFF_KIND),
          isNull(workItems.finishedAt),
        ),
      ),
  );
/** What the asking employee is to be told of a hop nobody answered (`neverAnswered`). */
const neverAnswered = ({ id }: { id: string }) =>
  runAsTenant(id, () =>
    database
      .select({ key: workItems.key })
      .from(workItems)
      .where(
        and(
          eq(workItems.tenantId, id),
          sql`starts_with(${workItems.key}, 'notice:')`,
        ),
      ),
  );

for (const how of OFF) {
  const { does, says } = OFF_CARD[how];
  test(`its card is ${how} as the last try is about to be queued: that is said, and not that nobody answered`, async () => {
    const here = await betweenTries(`off-card-last-${how}`);
    await lastTryNext(here);
    inTheWay.turns = {
      enqueue: async (turn) => {
        await does(here);
        return turns.enqueue(turn);
      },
    };
    await here.minuteLater();
    await until(here.hopIsOver);
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([says]);
    expect(await neverAnswered(here)).toEqual([]);
    const shown = how === "cancelled" ? "cancelled" : "failed";
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);
}

test("the last try goes wrong on the computer, its card open still: nobody answered, and the one who asked is told", async () => {
  const here = await betweenTries("last-wrong");
  await lastTryNext(here);
  await here.minuteLater();
  await until(() => here.computer.begun() === 2);
  here.computer.ends("又整理到一半", "error");
  expect(
    await until(async () => (await neverAnswered(here)).length > 0),
  ).toBeTrue();
}, 30_000);

test("its card is given to another employee and back as the next try is made ready: the work is not done once more beside it", async () => {
  const here = await betweenTries("off-card-and-back");
  let did = false;
  inTheWay.history = async () => {
    if (did) return;
    did = true;
    await here.reassigns(await here.another());
    await here.reassigns({ agentId: here.codex.id, threadId: randomUUID() });
  };
  await here.minuteLater();
  await until(() => did);
  await until(async () => !(await here.hopIsHeld()));
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([ON_THE_CARD]);
}, 30_000);

test("the hop is stopped in the activity just as its card is looked at: nothing more is said of it", async () => {
  const here = await betweenTries("off-card-stopped");
  await OFF_CARD.reassigned.does(here);
  let stopped = false;
  inTheWay.transaction = async (run) => {
    const done = await run();
    if (!stopped && (done as { over?: string } | undefined)?.over) {
      stopped = true;
      await here.stops();
    }
    return done;
  };
  await here.minuteLater();
  expect(await until(() => stopped)).toBeTrue();
  await until(async () => !(await here.hopIsHeld()));
  await settle(300);
  await allSaid(here);
  expect(await here.reads()).toEqual([]);
  expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
}, 30_000);

test("the first try was at the work, the second waits for the computer, and the card is given to another employee: not said that it was never begun", async () => {
  const here = await betweenTries("off-card-half");
  here.computer.goesAway();
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  await OFF_CARD.reassigned.does(here);
  await until(async () => (await here.reads()).length > 1);
  await allSaid(here);
  expect(await here.reads()).toEqual([QUEUED, OFF_CARD.reassigned.says]);
}, 30_000);

const ON_THE_CARD =
  "转交给小码的这一次没有做成。这件活转到看板的卡上了，这里不会再自己重做一遍：有没有人在做请看那张卡，没有的话请在卡上再催一下。";
type Here = Awaited<ReturnType<typeof scene>>;
/** Its person has it go on from the card (催一下): what ends that round. */
const nudgeBegins = async (here: Here, card?: string) => {
  const { id, threadRef } = await here.card(card);
  const runId = `nudged-${randomUUID()}`;
  expect(await delivery.attachRun(here.id, id, runId)).toBe(true);
  await delivery.nudged(here.id, id, {
    actor: `user:${here.id}`,
    text: "催一下",
    at: new Date(),
    day: "2027-01-01",
  });
  const round = {
    runId,
    ends: (failed = false) => delivery.runEnded(here.id, id, { runId, failed }),
    /** The turn of it, in the conversation the card is followed in. */
    turn: async (
      status: "queued" | "running",
      deviceId = `${here.id}-away`,
    ) => {
      const turnId = randomUUID();
      await runAsTenant(here.id, () =>
        database.insert(acpTurns).values({
          tenantId: here.id,
          agentId: here.codex.id,
          threadId: threadRef ?? "",
          deviceId,
          turnId,
          status,
          prompt: { runRef: runId, content: [] },
        }),
      );
      return turnId;
    },
    /** Its computer is away: the round is over, and its work waits. */
    waits: async () => {
      await round.turn("queued");
      await round.ends();
    },
  };
  return round;
};
const nudges = async (here: Here, ends?: { failed: boolean }) => {
  const round = await nudgeBegins(here);
  if (ends) await round.ends(ends.failed);
};
/** What it was asked to do is handed in on its card. */
const handsInOnCard = async (here: Here, agentId = here.codex.id) => {
  const { id, threadRef } = await here.card();
  const actor = `agent:${agentId}` as const;
  const round = { runId: "nudged", actor };
  await delivery.attachRun(here.id, id, "nudged");
  await delivery.accept(here.id, id, {
    ...round,
    eventId: randomUUID(),
    at: new Date(),
    threadRef: threadRef ?? "",
    dueAt: null,
  });
  await delivery.delivered(here.id, id, {
    ...round,
    eventId: randomUUID(),
    agentId,
    deliverable: { kind: "deliverable", notes: [DONE] },
  });
  await delivery.runEnded(here.id, id, { runId: "nudged", failed: false });
};
const HANDED_IN = "这件活小码已经交了，结果在那张卡里。";
for (const [what, goesOn, says, card] of [
  [
    "has it go on from the card (催一下)",
    (here) => nudges(here),
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card (催一下), and that round is over",
    (here) => nudges(here, { failed: false }),
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card (催一下), which waits for the computer",
    async (here) => (await nudgeBegins(here)).waits(),
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card, and that round went wrong too, or was stopped",
    (here) => nudges(here, { failed: true }),
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card twice, the second time before the first was over",
    async (here) => {
      await nudges(here);
      await nudges(here, { failed: false });
    },
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card, and gave it to another employee and back meanwhile",
    async (here) => {
      await nudges(here);
      await here.reassigns(await here.another());
      await here.reassigns({ agentId: here.codex.id, threadId: randomUUID() });
    },
    ON_THE_CARD,
    "running",
  ],
  [
    "had it go on from the card, where it was handed in",
    handsInOnCard,
    HANDED_IN,
    "awaiting_review",
  ],
  [
    "gave it to another employee and back",
    async (here) => {
      await here.reassigns(await here.another());
      const back = { agentId: here.codex.id, threadId: randomUUID() };
      await here.reassigns(back);
    },
    ON_THE_CARD,
    "running",
  ],
] satisfies [
  string,
  (here: Awaited<ReturnType<typeof scene>>) => Promise<void>,
  string,
  "running" | "awaiting_review",
][])
  test(`the first try went wrong, and its person ${what}: the work is not done once more beside it`, async () => {
    const here = await betweenTries(`card-goes-on-${what.length}`);
    await goesOn(here);
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([says]);
    expect((await here.card()).status).toBe(card);
    expect(await here.cards()).toHaveLength(1);
  }, 30_000);

test("the first try went wrong, and the checker's nudge was refused: nothing went on from the card, and it is tried again", async () => {
  const here = await betweenTries("nudge-refused");
  await runDeliveryCheck(
    {
      database,
      workHours: async () => ({
        start: "00:00",
        end: "24:00",
        weekends: true,
        timeZone: "Asia/Shanghai",
      }),
      notify: async () => "sent",
      nudge: async () => {
        throw new Error("the employee is paused");
      },
      turnRunning: async () => false,
      onlyTenants: [here.id],
    },
    new Date(Date.now() + 6 * 60_000),
  );
  expect((await here.card()).lastNudgedAt).not.toBeNull();
  await here.minuteLater();
  expect(await until(() => here.computer.begun() === 2)).toBeTrue();
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect((await here.reads())[0]).toStartWith(DONE);
}, 30_000);

test("the work goes on from its card, in the conversation that asked, and its hop is over before that round is: what is said after it is true then too", async () => {
  const here = await betweenTries("card-said-later");
  const round = await nudgeBegins(here);
  busy.add(here.threadId);
  await here.minuteLater();
  await until(here.hopIsOver);
  await round.ends(true);
  busy.delete(here.threadId);
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect((await here.card()).activeRunRef).toBeNull();
  expect(await here.reads()).toEqual([ON_THE_CARD]);
}, 30_000);

test("the work went on from its card, and waits there as the whole account is disabled: void with the rest, and reads as that", async () => {
  const here = await betweenTries("card-goes-on-void");
  await (await nudgeBegins(here)).waits();
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
  await disables(here.id);
  await letsBackIn(here.id);
  await settle(300);
  await allSaid(here);
  expect((await here.card()).lastError).toMatch(/^账号停用过/);
  expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  expect(here.computer.begun()).toBe(1);
}, 30_000);

/** Its person has the work go on from the card (催一下) while the first try is at it, which then goes wrong. */
const nudgedBefore = async (name: string, over: boolean) => {
  inTheWay.onCard = true;
  const here = await atWork(name);
  await here.follows();
  const round = await nudgeBegins(here);
  if (over) await round.ends();
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.turns())[0] === "done");
  await until(async () => !(await here.hopIsHeld()));
  return { here, round };
};

for (const over of ["before", "after", "not"] as const)
  test(`its person had the work go on from the card (催一下) as the first try was at it, which went wrong (that round was over: ${over} then): not done once more beside it`, async () => {
    const { here, round } = await nudgedBefore(
      `nudged-before-${over}`,
      over === "before",
    );
    if (over === "after") await round.ends();
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([ON_THE_CARD]);
  }, 30_000);

for (const first of [true, false])
  for (const what of ["nudged", "given to another employee and back"] as const)
    test(`its card is ${what} as a try (the first one: ${first}) is about to be queued: the work is the card's, and not done beside it`, async () => {
      const name = `card-as-queued-${first}-${what.length}`;
      const here = first ? await scene(name) : await betweenTries(name);
      if (first) await here.computer.connects();
      let did = false;
      inTheWay.turns = {
        enqueue: async (turn) => {
          if (!did) {
            did = true;
            if (first) await here.follows();
            if (what === "nudged") await nudges(here);
            else {
              const own = { agentId: here.codex.id, threadId: randomUUID() };
              await here.reassigns(await here.another());
              await here.reassigns(own);
            }
          }
          return turns.enqueue(turn);
        },
      };
      if (first) await here.handsOver();
      else await here.minuteLater();
      await until(() => did);
      await until(async () => !(await here.hopIsHeld()));
      await here.minuteLater();
      await until(async () => (await here.reads()).length > 0);
      await allSaid(here);
      expect(here.computer.begun()).toBe(first ? 0 : 1);
      expect(await here.reads()).toEqual([ON_THE_CARD]);
    }, 30_000);

test("given to another employee and back, and the round of that went wrong: not begun again by itself, and said where it was asked", async () => {
  const here = await betweenTries("back-wrong");
  await here.reassigns(await here.another());
  const own = { agentId: here.codex.id, threadId: randomUUID() };
  await runAsTenant(here.id, () =>
    database
      .insert(threads)
      .values({ id: own.threadId, agentId: own.agentId, messagesSnapshot: [] }),
  );
  await here.reassigns(own);
  const { id, handoverPendingAt } = await here.card();
  await delivery.attachRun(here.id, id, "given-back");
  if (handoverPendingAt)
    await delivery.handedOver(here.id, id, handoverPendingAt);
  await delivery.runEnded(here.id, id, { runId: "given-back", failed: true });
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect(here.computer.begun()).toBe(1);
  expect(await here.reads()).toEqual([ON_THE_CARD]);
}, 30_000);

/** The first tries failed before they got as far as the computer, and its person follows the last one's card. */
const gotThereNever = async (name: string, tries: number) => {
  const here = await scene(name);
  await here.computer.connects();
  let tried = 0;
  inTheWay.turns = {
    enqueue: async () => {
      if (tried + 1 === tries) await here.follows();
      tried += 1;
      return lost();
    },
  };
  await here.handsOver();
  for (let nth = 1; nth <= tries; nth += 1) {
    await until(() => tried === nth);
    await until(async () => !(await here.hopIsHeld()));
    if (nth < tries) await here.minuteLater();
  }
  delete inTheWay.turns;
  return here;
};
const neverGotThere = (name: string) => gotThereNever(name, 1);
const neverGotThereTwice = (name: string) => gotThereNever(name, 2);

for (const begins of [neverGotThere, neverGotThereTwice, betweenTries])
  for (const then of ["stays", "is paused"] as const)
    for (const by of ["it", "another"] as const)
      test(`the work went on from its card, as its tries had come to nothing (${begins.name}), and its employee ${then}: what is handed in there by ${by} is in the activity as it is`, async () => {
        const here = await begins(`handed-in-${begins.name}-${then}-${by}`);
        const begun = here.computer.begun();
        await nudges(here, { failed: false });
        if (then === "is paused") await here.pauses();
        await here.minuteLater();
        await until(async () => (await here.reads()).length > 0);
        await allSaid(here);
        expect(await here.reads()).toEqual([ON_THE_CARD]);
        expect(await here.shown()).toEqual({ completed: ["failed", "failed"] });
        const other = by === "another" ? await here.another() : undefined;
        if (other) await here.reassigns(other);
        await handsInOnCard(here, other?.agentId);
        expect((await here.card()).status).toBe("awaiting_review");
        const shown = other ? "failed" : "delivered";
        expect(await here.shown()).toEqual({ completed: [shown, shown] });
        expect(here.computer.begun()).toBe(begun);
      }, 30_000);

for (const own of [true, false])
  test(`the first try never got as far as the computer, a round from its card did (its own: ${own}), and the card is another employee's: said whether it had begun`, async () => {
    const here = await neverGotThere(`never-moved-${own}`);
    if (!own) await here.reassigns(await here.another());
    const { executorAgentId } = await here.card();
    const round = await nudgeBegins(here);
    await round.waits();
    await runAsTenant(here.id, () =>
      database
        .update(acpTurns)
        .set({ status: "interrupted", agentId: executorAgentId ?? "" })
        .where(eq(acpTurns.tenantId, here.id)),
    );
    if (own) await here.reassigns(await here.another());
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    const { says, never } = OFF_CARD.reassigned;
    expect(await here.reads()).toEqual([own ? says : never]);
  }, 30_000);

for (const how of ["removed", "cut"] as const)
  for (const [what, does, says] of [
    [
      "its card is given to another employee",
      OFF_CARD.reassigned.does,
      OFF_CARD.reassigned.says,
    ],
    ["its card is cancelled", OFF_CARD.cancelled.does, OFF_CARD.cancelled.says],
    ["the work is handed in on its card", handsInOnCard, HANDED_IN],
    [
      "the work went on from its card",
      (here) => nudges(here, { failed: false }),
      ON_THE_CARD,
    ],
  ] satisfies [string, (here: Here) => Promise<unknown>, string][])
    test(`the first try went wrong, ${what}, and then its employee can do no more (${how}): said as it is`, async () => {
      const here = await betweenTries(`gone-${how}-${what.length}`);
      await does(here);
      if (how === "cut")
        configureQueuedSignIn({ stoppedAtCut: async () => true });
      try {
        await drops(here, how);
        await here.minuteLater();
        await until(async () => (await here.reads()).length > 0);
        await allSaid(here);
      } finally {
        configureQueuedSignIn({});
      }
      expect(here.computer.begun()).toBe(1);
      expect(await here.reads()).toEqual([says]);
    }, 30_000);

for (const [kept, asItBegins] of [
  [true, false],
  [true, true],
  [false, false],
] as const)
  test(`its card is followed (as the try begins: ${asItBegins}), the computer is gone just as it was to be given the work, and is removed then (its hop is still kept: ${kept}): not said that some of it may be done`, async () => {
    const here = await scene(`taken-and-back-${kept}-${asItBegins}`);
    // That the try is over, which waits for the computer, is in the history of the card then.
    if (asItBegins)
      inTheWay.turns = {
        enqueue: async (turn) => {
          await here.follows();
          return turns.enqueue(turn);
        },
      };
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    if (!asItBegins) await here.follows();
    const [turn] = await runAsTenant(here.id, () =>
      database.select().from(acpTurns).where(eq(acpTurns.tenantId, here.id)),
    );
    expect(await turns.claim(here.id, turn?.turnId ?? "")).not.toBeNull();
    await turns.unclaim(here.id, turn?.turnId ?? "");
    if (!kept) await aDayLater(here.id);
    await here.computer.removed();
    await until(async () => (await here.reads()).length > 1);
    await allSaid(here);
    expect(await here.reads()).toEqual([QUEUED, NEVER_BEGAN("removed")]);
    expect((await here.card()).lastError).toBe(TURN_OF_REMOVED_COMPUTER);
  }, 30_000);

for (const wasAtIt of [true, false])
  test(`the card was another employee's without a computer of its own (which was at it: ${wasAtIt}), and is given to one whose computer is away, which is removed: the card says whether it was begun`, async () => {
    const here = await scene(`after-another-${wasAtIt}`);
    await here.handsOver();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    await here.follows();
    const { id } = await here.card();
    const other = await here.another();
    const writes = (
      kind: "run_failed" | "reassigned",
      detail: Record<string, unknown>,
    ) =>
      runAsTenant(here.id, () =>
        database.insert(taskEvents).values({
          tenantId: here.id,
          taskId: id,
          actor: "system",
          kind,
          detail,
        }),
      );
    const [it, them] = [here.codex.id, other.agentId];
    // Of a try that never got as far as the computer, before the other one had it.
    await writes("run_failed", { runId: "never-got-there" });
    await writes("reassigned", { from: it, to: them });
    if (wasAtIt) await writes("run_failed", { runId: "the-others" });
    await writes("reassigned", { from: them, to: it });
    await here.computer.removed();
    await until(async () => (await here.card()).lastError !== null);
    expect((await here.card()).lastError).toBe(
      wasAtIt ? LEFT_WORK.removed : TURN_OF_REMOVED_COMPUTER,
    );
  }, 30_000);

for (const [what, does, says, shown] of [
  [
    "its card is given to another employee",
    OFF_CARD.reassigned.does,
    OFF_CARD.reassigned.says,
    "stopped",
  ],
  [
    "its card is cancelled",
    OFF_CARD.cancelled.does,
    OFF_CARD.cancelled.says,
    "stopped",
  ],
  ["the work is handed in on its card", handsInOnCard, HANDED_IN, "delivered"],
  [
    "the work goes on from its card, where it stops too",
    (here) => nudges(here),
    ON_THE_CARD,
    "failed",
  ],
  [
    "the work goes on from its card and was over there",
    (here) => nudges(here, { failed: false }),
    ON_THE_CARD,
    "failed",
  ],
  [
    "the work goes on from its card, where it waits for the computer",
    async (here) => (await nudgeBegins(here)).waits(),
    ON_THE_CARD,
    "failed",
  ],
] satisfies [string, (here: Here) => Promise<unknown>, string, string][])
  test(`the first try went wrong, ${what}, and then the employee is paused: said as it is`, async () => {
    const here = await betweenTries(`paused-card-${what.length}`);
    await does(here);
    await here.pauses();
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([says]);
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);

test("the first try went wrong, followed by a round of this server's own after a restart: that is no round of its person's, and it is tried again", async () => {
  const here = await betweenTries("card-own-round");
  const { id } = await here.card();
  const [turn] = await runAsTenant(here.id, () =>
    database.select().from(acpTurns).where(eq(acpTurns.tenantId, here.id)),
  );
  await delivery.attachRun(here.id, id, `acp-${turn?.turnId}-1`);
  await here.minuteLater();
  expect(await until(() => here.computer.begun() === 2)).toBeTrue();
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect(await here.cards()).toEqual(["running"]);
}, 30_000);

for (const away of [false, true])
  test(`the first two tries went wrong and its card is followed: the third is told how to hand in too (it waits for the computer first: ${away})`, async () => {
    const here = await secondTry(`carried-told-${away}`);
    here.computer.ends("又整理到一半", "error");
    await until(async () => (await here.card()).activeRunRef === null);
    await until(async () => !(await here.hopIsHeld()));
    if (away) here.computer.goesAway();
    await here.minuteLater();
    if (away) {
      await until(async () => (await here.reads()).length > 0);
      await here.computer.connects();
    }
    await until(() => here.computer.begun() === 3);
    const told = here.computer
      .told()
      .map((prompt) => prompt.includes("自查："));
    // Nobody followed the card yet as the first was asked.
    expect(told).toEqual([false, true, true]);
    here.computer.ends(`${DONE}\n\n结论：${DONE}\n自查：看过一遍`);
    await until(async () => (await here.cards())[0] === "awaiting_review");
    await allSaid(here);
    expect(await here.cards()).toEqual(["awaiting_review"]);
  }, 30_000);

for (const kept of [true, false])
  for (const half of [true, false])
    test(`its card is followed, the work waits for the computer, which is removed (an earlier try was at it: ${half}, its hop is still kept: ${kept}): card and conversation say the same of it`, async () => {
      const name = `card-removed-${half}-${kept}`;
      const here = half ? await betweenTries(name) : await scene(name);
      if (half) {
        here.computer.goesAway();
        await here.minuteLater();
      } else await here.handsOver();
      await until(async () => (await here.reads()).length > 0);
      await allSaid(here);
      if (!half) await here.follows();
      if (!kept) await aDayLater(here.id);
      await here.computer.removed();
      await until(async () => (await here.reads()).length > 1);
      await allSaid(here);
      const why = half
        ? "交给小码的这件活还没做完，它用的那台电脑就被移除或换了账号，停在这里，不会自己接着做。可能已经做了一部分，请先核对，需要的话再重新交代。"
        : NEVER_BEGAN("removed");
      expect(await here.reads()).toEqual([QUEUED, why]);
      const { lastError } = await here.card();
      if (half) expect(lastError).toBe(LEFT_WORK.removed);
      else expect(lastError).toBe(TURN_OF_REMOVED_COMPUTER);
    }, 30_000);

for (const followed of [true, false])
  test(`the first try went wrong, and the employee is paused before the next one (its card is followed: ${followed}): said that it goes no further`, async () => {
    const here = followed
      ? await betweenTries("paused-between")
      : await atWork("paused-between-plain");
    if (!followed) {
      here.computer.ends("整理到一半", "error");
      await until(async () => (await here.cards())[0] === "failed");
      await until(async () => !(await here.hopIsHeld()));
    }
    await here.pauses();
    await here.minuteLater();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(here.computer.begun()).toBe(1);
    expect(await here.reads()).toEqual([
      "小码已经暂停，这件活停了。做没做完请先核对。",
    ]);
    expect(await here.shown()).toEqual({ completed: ["stopped", "stopped"] });
  }, 30_000);

for (const [when, begins] of [
  ["the hop still waits", atWork],
  ["the hop is over", longWork],
] as const)
  test(`the employee is paused as what it has done is being handed in, and ${when}: it is done, and its answer is said`, async () => {
    const here = await begins(`paused-done-${when.length}`);
    const before = await here.reads();
    let handing = false;
    inTheWay.handIn = async () => {
      handing = true;
      // Over before the hop stops waiting: a pause does not cut off one that has said everything.
      await settle(HOP_WAITS_MS / 3);
    };
    here.computer.ends(DONE);
    await until(() => handing);
    await here.pauses();
    await until(async () => (await here.reads()).length > before.length);
    await allSaid(here);
    expect(await here.reads()).toEqual([...before, DONE]);
    expect(await here.cards()).toEqual(["awaiting_review"]);
    expect(await here.shown()).toEqual({
      completed: ["delivered", "delivered"],
    });
  }, 30_000);

for (const [status, said, card, shown] of [
  ["done", endedUnfollowed({ status: "done" }), "awaiting_review", "delivered"],
  [
    "interrupted",
    "小码已经暂停，这件活停了。做没做完请先核对。",
    "failed",
    "stopped",
  ],
] as const)
  test(`the server goes as the work is over (${status}), and the employee is paused before another has the hop: said as it is`, async () => {
    const here = await atWork(`paused-left-${status}`);
    await here.hopIsLeft();
    await here.computer.serverRestarts();
    await runAsTenant(here.id, () =>
      database
        .update(acpTurns)
        .set({ status })
        .where(eq(acpTurns.tenantId, here.id)),
    );
    await here.wasAWhileAgo();
    await here.pauses();
    await here.hopIsTakenUpAgain();
    await until(async () => (await here.reads()).length > 0);
    await allSaid(here);
    expect(await here.reads()).toEqual([said]);
    expect(await here.cards()).toEqual([card]);
    expect(await here.shown()).toEqual({ completed: [shown, shown] });
  }, 30_000);

test("the work waits for the computer, its server goes before the hop is over, and the employee is paused: not said to have stopped, and done once it is resumed", async () => {
  const here = await scene("paused-left-queued");
  let gone = false;
  inTheWay.transaction = async (run) => {
    if ((await here.turns()).length === 0) return run();
    gone = true;
    return lost();
  };
  await here.handsOver();
  await until(() => gone);
  await until(async () => !(await here.hopIsHeld()));
  delete inTheWay.transaction;
  await here.pauses();
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  expect(await here.reads()).toEqual([STILL]);
  await runAsTenant(here.id, () =>
    createBotLifecycleStore(database).resume(here.id, here.codex.id),
  );
  await here.computer.connects();
  await until(() => here.computer.begun() === 1);
  here.computer.ends(DONE);
  await until(async () => (await here.reads()).length > 1);
  expect(await here.reads()).toEqual([STILL, DONE]);
}, 30_000);

test("what is owed of one person's hop cannot be brought home: everybody else's is, and that one's in a later round", async () => {
  const owed = async (name: string) => {
    const here = await longWork(name);
    await here.computer.serverRestarts();
    await here.isOver("done");
    await here.wasAWhileAgo();
    return here;
  };
  const [one, other] = [await owed("owed-stuck"), await owed("owed-beside")];
  const stuck = bringHomeWhatIsOwed({
    database,
    board: {
      finished: async (card) =>
        card.tenantId === one.id ? lost() : board.finished(card),
    },
    tellDropped,
  });
  await stuck();
  await until(async () => (await other.reads()).length > 1);
  await allSaid(other);
  const answer = endedUnfollowed({ status: "done" });
  expect(await other.reads()).toEqual([STILL, answer]);
  expect(await one.reads()).toEqual([STILL]);
  await bringsOwed();
  await until(async () => (await one.reads()).length > 1);
  expect(await one.reads()).toEqual([STILL, answer]);
}, 30_000);

for (const how of OFF)
  for (const stands of ["waits for the computer", "is under way"] as const)
    test(`two pieces of work of the same employee go on from their cards in one conversation, and one is ${how}: that one stops, and the other, which ${stands}, does not`, async () => {
      const here = await scene(`card-beside-${how}-${stands.length}`);
      const goesOn = async (task: string) => {
        const { length } = await here.reads();
        await here.handsOver({ task });
        await until(async () => (await here.reads()).length > length);
        await here.follows();
        return { ...(await here.card()), round: await nudgeBegins(here) };
      };
      const kept = await goesOn("整理旧项目");
      if (stands === "is under way") await kept.round.turn("running");
      else await kept.round.waits();
      const gone = await goesOn("另一件活");
      await gone.round.waits();
      expect(gone.threadRef).toBe(kept.threadRef);
      await OFF_CARD[how].does(here);
      const now = async () =>
        Object.fromEntries(
          (
            await runAsTenant(here.id, () =>
              database
                .select({
                  runRef: sql<string>`${acpTurns.prompt}->>'runRef'`,
                  status: acpTurns.status,
                })
                .from(acpTurns)
                .where(eq(acpTurns.tenantId, here.id)),
            )
          ).map(({ runRef, status }) => [runRef, status]),
        );
      await until(async () => (await now())[gone.runRef ?? ""] === "cancelled");
      await settle(300);
      expect(await now()).toEqual({
        [kept.runRef ?? ""]: "queued",
        [kept.round.runId]: stands === "is under way" ? "running" : "queued",
        [gone.runRef ?? ""]: "cancelled",
        [gone.round.runId]: "cancelled",
      });
    }, 30_000);

/**
 * Two pieces of work of the same employee, followed in the one conversation: each was done for now, with nothing
 * handed in, and then the computer went. `goesOn`: the first one goes on from its card (催一下), once it is back.
 */
const twoPieces = async (name: string) => {
  inTheWay.onCard = true;
  const here = await scene(name);
  await here.computer.connects();
  const pieces: string[] = [];
  for (const task of ["整理旧项目", "另一件活"]) {
    const { length } = await here.reads();
    await here.handsOver({ task });
    await until(() => here.computer.begun() === pieces.length + 1);
    await here.follows();
    here.computer.ends("整理了一些。");
    await until(async () => (await here.reads()).length > length);
    await allSaid(here);
    pieces.push((await here.card()).id);
  }
  here.computer.goesAway();
  const [first = "", second = ""] = pieces;
  const cards = () =>
    runAsTenant(here.id, async () =>
      Object.fromEntries(
        (
          await database
            .select({
              id: tasks.id,
              status: tasks.status,
              round: tasks.activeRunRef,
              lastError: tasks.lastError,
            })
            .from(tasks)
            .where(inArray(tasks.id, pieces))
        ).map(({ id, ...card }) => [id === first ? "first" : "second", card]),
      ),
    );
  /** The first one's person has it go on. `ended`: the round that asks has its end written down. */
  const goesOn = async (ended = true) => {
    const round = await nudgeBegins(here, first);
    const turnId = await round.turn("queued", here.deviceId);
    if (ended) await round.ends();
    await here.computer.connects();
    await until(() => here.computer.begun() === 3);
    await until(async () =>
      Object.values(await cards()).some(({ round }) =>
        round?.startsWith(`acp-${turnId}-`),
      ),
    );
    return turnId;
  };
  return { here, first, second, cards, goesOn };
};

for (const ended of [true, false])
  for (const how of OFF)
    test(`the first of two pieces of work goes on from its card once the computer is back (the round that asked had its end: ${ended}), and its card is ${how}: that stops`, async () => {
      const { here, first, goesOn, cards } = await twoPieces(
        `card-waited-${how}-${ended}`,
      );
      const turnId = await goesOn(ended);
      expect(await cards()).toMatchObject({
        first: { round: expect.stringContaining(`acp-${turnId}-`) },
        second: { round: null },
      });
      await OFF_CARD[how].does(here, first);
      expect(
        await until(() => here.computer.cancels.includes(turnId)),
      ).toBeTrue();
    }, 30_000);

for (const how of OFF)
  test(`the first of two pieces of work goes on from its card once the computer is back, and the card of the second is ${how}: the first goes on, and is handed in on its own card`, async () => {
    const { here, second, goesOn, cards } = await twoPieces(
      `card-waited-other-${how}`,
    );
    await goesOn();
    await OFF_CARD[how].does(here, second);
    await settle(300);
    expect(here.computer.cancels).toEqual([]);
    here.computer.ends(`${DONE}\n\n结论：${DONE}\n自查：看过一遍`);
    await until(async () => (await cards()).first?.status !== "running");
    expect(await cards()).toMatchObject({
      first: { status: "awaiting_review" },
      second: { status: how === "cancelled" ? "cancelled" : "running" },
    });
  }, 30_000);

test("a server before this one hung a round that had waited on another card of the conversation: stopped with its own card all the same", async () => {
  const { here, first, second, goesOn, cards } =
    await twoPieces("card-waited-hung");
  const turnId = await goesOn();
  const round = Object.values(await cards()).find((card) => card.round)?.round;
  expect(round).toStartWith(`acp-${turnId}-`);
  await runAsTenant(here.id, async () => {
    await database
      .update(tasks)
      .set({ activeRunRef: null })
      .where(eq(tasks.id, first));
    await database
      .update(tasks)
      .set({ activeRunRef: round })
      .where(eq(tasks.id, second));
  });
  await here.cancels(first);
  expect(await until(() => here.computer.cancels.includes(turnId))).toBeTrue();
}, 30_000);

test("one round of a card cannot be stopped just then: the other one is all the same", async () => {
  const told: string[] = [];
  const stop = cancelExternalTurns({
    turns: {
      openInThread: async () => [{ turnId: "the nudge's" }] as never,
      openFor: async () => [{ turnId: "the hop's" }] as never,
    },
    relay: {
      cancelTurn: async (_, turnId) => {
        told.push(turnId);
        return turnId === "the hop's" ? "cancelled" : lost();
      },
    },
  });
  const round = { threadId: "t", agentId: "a", runId: null, runRef: "r" };
  await expect(stop("someone", round)).rejects.toThrow("was lost");
  expect(told.sort()).toEqual(["the hop's", "the nudge's"]);
});

const NOT_DONE_ON_CARD =
  "转交过去的这一次没有做完就停了，不会再自己重做。要接着做请再催一下";
for (const [what, goesOn, says] of [
  ["is over", (here) => nudges(here, { failed: false }), true],
  ["is under way", (here) => nudges(here), false],
  [
    "is under way, after one that is over",
    async (here) => {
      await nudges(here, { failed: false });
      await nudges(here);
    },
    false,
  ],
  ["went wrong too", (here) => nudges(here, { failed: true }), false],
  [
    "waits for the computer",
    async (here) => (await nudgeBegins(here)).waits(),
    false,
  ],
  [
    "is over, and another piece of work in that conversation is still at it",
    async (here) => {
      const { threadRef } = await here.card();
      await nudges(here, { failed: false });
      const runId = `another-${randomUUID()}`;
      await runAsTenant(here.id, async () => {
        await database.insert(tasks).values({
          tenantId: here.id,
          title: "另一件活",
          executorAgentId: here.codex.id,
          source: "chat",
          tracked: true,
          threadRef,
          activeRunRef: runId,
        });
        await database.insert(acpTurns).values({
          tenantId: here.id,
          agentId: here.codex.id,
          threadId: threadRef ?? "",
          deviceId: `${here.id}-away`,
          turnId: randomUUID(),
          status: "running",
          prompt: { runRef: runId, content: [] },
        });
      });
    },
    true,
  ],
  [
    "is over, and its person has written there since",
    async (here) => {
      const { threadRef } = await here.card();
      await nudges(here, { failed: false });
      await runAsTenant(here.id, () =>
        database.insert(acpTurns).values({
          tenantId: here.id,
          agentId: here.codex.id,
          threadId: threadRef ?? "",
          deviceId: `${here.id}-away`,
          turnId: randomUUID(),
          status: "running",
          prompt: { runRef: `said-${randomUUID()}`, content: [] },
        }),
      );
    },
    false,
  ],
  [
    "has yet to be told that the work is its again",
    async (here) => {
      await here.reassigns(await here.another());
      const own = { agentId: here.codex.id, threadId: randomUUID() };
      await runAsTenant(here.id, () =>
        database.insert(threads).values({
          id: own.threadId,
          agentId: own.agentId,
          messagesSnapshot: [],
        }),
      );
      await here.reassigns(own);
      expect((await here.card()).handoverPendingAt).not.toBeNull();
    },
    false,
  ],
] satisfies [string, (here: Here) => Promise<void>, boolean][])
  test(`the work went on from its card in a round that ${what}, and its hop is over: the card says that nobody is at it (${says}), and once`, async () => {
    const here = await betweenTries(`card-quiet-${what.length}`);
    await goesOn(here);
    const before = (await here.card()).lastError;
    await here.minuteLater();
    await allSaid(here);
    await here.hopIsTakenUpAgain();
    await allSaid(here);
    const { id, status, lastError } = await here.card();
    expect(status).toBe("running");
    expect(lastError).toBe(says ? NOT_DONE_ON_CARD : before);
    const written = await runAsTenant(here.id, () =>
      database
        .select({ kind: taskEvents.kind })
        .from(taskEvents)
        .where(
          and(
            eq(taskEvents.taskId, id),
            sql`${taskEvents.detail}->>'error' = ${NOT_DONE_ON_CARD}`,
          ),
        ),
    );
    expect(written).toEqual(says ? [{ kind: "run_failed" }] : []);
  }, 30_000);

/** The checker looks at the card some minutes later; `told`: what it says to its employee. */
const checksCard = (
  here: Here,
  told: string[],
  begins: "started" | "skipped_running" = "skipped_running",
) =>
  runDeliveryCheck(
    {
      database,
      workHours: async () => ({
        start: "00:00",
        end: "24:00",
        weekends: true,
        timeZone: "Asia/Shanghai",
      }),
      notify: async () => "sent",
      nudge: async (_, __, text) => {
        told.push(text);
        return begins;
      },
      turnRunning: async () => false,
      onlyTenants: [here.id],
    },
    new Date(Date.now() + 6 * 60_000),
  );

/** What whoever goes on from the card is told: by its person, by the checker, and as another employee's. */
const toldFromCard = async (here: Here) => {
  const told: string[] = [];
  const other = await here.another();
  const { rounds } = here.board(other.threadId, told);
  const { id } = await here.card();
  const checks = () => checksCard(here, told);
  const nudge = {
    actor: `user:${here.id}`,
    timeZone: "Asia/Shanghai",
  } as const;
  await rounds.nudgeNow(here.id, id, { ...nudge, now: new Date() });
  await checks();
  await rounds.reassignTask(here.id, id, other.agentId, nudge.actor, {});
  await checks();
  expect(told.map((text) => text.slice(0, 6))).toEqual([
    "【系统催办】",
    "【系统催办】",
    "【系统转交】",
    "【系统转交】",
  ]);
  return told;
};

test("the work was handed over in more words than its card's title has, and its hop is not kept any more: whoever goes on from the card is told them all", async () => {
  const here = await scene("told-in-full");
  const task = `整理旧项目。${"先看每个目录的说明，再核对最近一次改动的时间。".repeat(12)}最后写进清单。`;
  await here.handsOver({
    task,
    constraints: "不要删任何文件",
    expecting: "一份清单",
  });
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  await here.follows();
  await aDayLater(here.id);
  const asked = `交代的原话：${task}\n要求：不要删任何文件\n要交的结果：一份清单`;
  for (const text of await toldFromCard(here)) expect(text).toContain(asked);
}, 30_000);

test("the work was handed over in more words than its card's title has, and its employee is nudged by the checker and by its person: told them all each time, and the card's history has them once", async () => {
  const here = await scene("told-written");
  const task = `整理旧项目。${"先看每个目录的说明，再核对最近一次改动的时间。".repeat(12)}最后写进清单。`;
  await here.handsOver({ task });
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  await here.follows();
  const { id } = await here.card();
  const told: string[] = [];
  await checksCard(here, told, "started");
  const { rounds } = here.board(undefined, told, true);
  expect(
    await rounds.nudgeNow(here.id, id, {
      actor: `user:${here.id}`,
      timeZone: "Asia/Shanghai",
      now: new Date(Date.now() + 12 * 60_000),
    }),
  ).toMatchObject({ ok: true });
  expect(told).toHaveLength(2);
  for (const text of told) expect(text).toContain(`交代的原话：${task}`);
  const written = await runAsTenant(here.id, () =>
    database
      .select({ kind: taskEvents.kind, detail: taskEvents.detail })
      .from(taskEvents)
      .where(eq(taskEvents.taskId, id)),
  );
  expect(written.filter(({ kind }) => kind === "nudged")).toHaveLength(2);
  expect(
    written
      .filter(({ detail }) => JSON.stringify(detail).includes(task))
      .map(({ kind }) => kind),
  ).toEqual(["dispatched"]);
}, 30_000);

test("its card's title has all the words it was handed over in: they are not said twice", async () => {
  const here = await scene("told-once");
  await here.handsOver();
  await until(async () => (await here.reads()).length > 0);
  await here.follows();
  for (const text of await toldFromCard(here)) {
    expect(text.split("整理旧项目")).toHaveLength(2);
    expect(text).not.toContain("交代的原话");
  }
}, 30_000);

/** The first try went wrong before anybody followed its card, and the second, whose card is followed, waits. */
const followedSecond = async (name: string) => {
  const here = await atWork(name);
  here.computer.ends("整理到一半", "error");
  await until(async () => (await here.cards())[0] === "failed");
  await until(async () => !(await here.hopIsHeld()));
  here.computer.goesAway();
  await here.minuteLater();
  await until(async () => (await here.reads()).length > 0);
  await allSaid(here);
  await here.follows();
  return here;
};

for (const kept of [true, false]) {
  test(`the first try went wrong on a card of its own, the second waits for the computer, which is removed (its hop is still kept: ${kept}): its card does not say that it was never begun`, async () => {
    const here = await followedSecond(`own-card-removed-${kept}`);
    if (!kept) await aDayLater(here.id);
    await here.computer.removed();
    await until(async () => (await here.card()).lastError !== null);
    await until(async () => (await here.reads()).length > 1);
    await allSaid(here);
    expect((await here.card()).lastError).toBe(LEFT_WORK.removed);
    expect((await here.reads()).at(-1)).toContain("请先核对");
  }, 30_000);

  test(`the same, and the card is given to another employee (its hop is still kept: ${kept}): not said that it was never begun`, async () => {
    const here = await followedSecond(`own-card-moved-${kept}`);
    if (!kept) await aDayLater(here.id);
    await OFF_CARD.reassigned.does(here);
    await until(async () => (await here.reads()).length > 1);
    await allSaid(here);
    expect(await here.reads()).toEqual([QUEUED, OFF_CARD.reassigned.says]);
  }, 30_000);
}

test("the work had waited and was under way as its card was followed, is given to another external employee, and the computer of that one is removed before it begins: its card does not say that it was never begun", async () => {
  const here = await begunLater("moved-external");
  await here.follows();
  const own = { agentId: here.codex.id, threadId: randomUUID() };
  const other = await here.another();
  await here.reassigns(other);
  await until(() => here.computer.cancels.length > 0);
  const { id, runRef } = await here.card();
  // Of the one it is given to, on the same computer: its round waits there.
  const [turn] = await runAsTenant(here.id, () =>
    database.select().from(acpTurns).where(eq(acpTurns.tenantId, here.id)),
  );
  here.computer.goesAway();
  const runId = `taken-over-${randomUUID()}`;
  expect(await delivery.attachRun(here.id, id, runId)).toBe(true);
  await runAsTenant(here.id, () =>
    database.insert(acpTurns).values({
      tenantId: here.id,
      agentId: other.agentId,
      threadId: own.threadId,
      deviceId: turn?.deviceId ?? "",
      turnId: randomUUID(),
      status: "queued",
      prompt: { runRef: runId, content: [] },
    }),
  );
  await delivery.runEnded(here.id, id, { runId, failed: false });
  expect(runRef).not.toBe(runId);
  await here.computer.removed();
  await until(async () => (await here.card()).lastError !== null);
  expect((await here.card()).lastError).toBe(LEFT_WORK.removed);
}, 30_000);

/** Its person's nudge has the card, and is written down only once `meanwhile` waits for it. */
const nudgedAsItWaits = async (
  here: Here,
  meanwhile: () => Promise<unknown>,
) => {
  const { id } = await here.card();
  // The pool of these tests is as small as it can be.
  const own = createDatabase(testDatabaseUrl(), TEST_POOL);
  try {
    return await runAsTenant(here.id, () =>
      own.transaction(async (transaction) => {
        await transaction
          .update(tasks)
          .set({ lastNudgedAt: new Date() })
          .where(eq(tasks.id, id));
        await appendTaskEvent(transaction, {
          tenantId: here.id,
          taskId: id,
          kind: "nudged",
          actor: `user:${here.id}`,
          detail: {},
        });
        const done = Promise.allSettled([meanwhile()]);
        const waits = sql`select 1 from pg_locks where not granted`;
        expect(
          await until(
            async () => (await transaction.execute(waits)).length > 0,
          ),
        ).toBeTrue();
        return { done };
      }),
    );
  } finally {
    await own.$client.end({ timeout: 5 });
  }
};

test("the work goes on from its card just as a try of it is to be queued, or is to be made once more: either finds it there", async () => {
  const here = await betweenTries("nudged-in-between");
  const { runRef } = await here.card();
  const { done } = await nudgedAsItWaits(here, () =>
    turns.enqueue({
      tenantId: here.id,
      agentId: here.codex.id,
      threadId: randomUUID(),
      deviceId: `${here.id}-away`,
      turnId: randomUUID(),
      prompt: { runRef, content: [] },
    }),
  );
  expect((await done)[0].status).toBe("rejected");

  const other = await betweenTries("nudged-in-between-2");
  await nudgedAsItWaits(other, other.minuteLater);
  await until(async () => (await other.reads()).length > 0);
  await allSaid(other);
  expect(other.computer.begun()).toBe(1);
  expect(await other.reads()).toEqual([ON_THE_CARD]);
}, 30_000);

test("what is owed of one person's work can never be brought home, and is as much as one round looks at: somebody else's has its turn", async () => {
  const owed = async (name: string) => {
    const here = await longWork(name);
    await here.computer.serverRestarts();
    await here.isOver("done");
    await here.wasAWhileAgo();
    return here;
  };
  const one = await owed("owed-many");
  const copy = (n: string) => sql`'copy-' || ${one.id}::text || ${sql.raw(n)}`;
  await runAsTenant(one.id, async () => {
    await database.execute(sql`insert into acp_turns
      (tenant_id, agent_id, thread_id, device_id, turn_id, status, prompt, updated_at)
      select tenant_id, agent_id, thread_id, device_id, gen_random_uuid(), status,
        prompt || jsonb_build_object('runRef', ${copy("n")}), updated_at
      from acp_turns, generate_series(1, 50) n where tenant_id = ${one.id}`);
    await database.execute(sql`insert into work_items
      (kind, key, tenant_id, run_at, attempts, finished_at, payload)
      select kind, key || '-' || n, tenant_id, run_at, attempts, finished_at,
        payload || jsonb_build_object('owes', ${copy("n")})
      from work_items, generate_series(1, 50) n
      where tenant_id = ${one.id} and payload ? 'owes'`);
    // Its cards cannot be closed.
    await database.execute(sql`insert into tasks
      (tenant_id, title, status, source, executor_agent_id, channel_ref, run_ref)
      select tenant_id, title, 'running', source, executor_agent_id, channel_ref, ${copy("n")}
      from tasks, generate_series(1, 50) n where tenant_id = ${one.id}`);
  });
  const other = await owed("owed-one-more");
  const stuck = bringHomeWhatIsOwed({
    database,
    board: {
      finished: async (card) =>
        card.tenantId === one.id ? lost() : board.finished(card),
    },
    tellDropped,
  });
  const isHome = async () => (await other.reads()).length > 1;
  for (let round = 0; round < 5 && !(await isHome()); round += 1) {
    await stuck();
    await settle(200);
  }
  await runAsTenant(one.id, () =>
    database
      .update(workItems)
      .set({ payload: sql`${workItems.payload} - 'owes'` })
      .where(eq(workItems.tenantId, one.id)),
  );
  expect(await until(isHome)).toBeTrue();
}, 60_000);
