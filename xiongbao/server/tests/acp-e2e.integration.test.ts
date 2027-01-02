import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { RunBuiltAgent } from "@xiongbao/toolkit/runtime/agents";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { Observable } from "rxjs";
import { createAcpClient } from "../../runner/src/acp/client";
import { type AcpHost, createAcpHost } from "../../runner/src/acp/host";
import type {
  FakeAcpScript,
  FakeStep,
} from "../../runner/tests/fixtures/fake-acp-agent";
import { TURN_LIMIT_EVENT } from "../../shared/turn-notices";
import {
  createDroppedTurnNotices,
  TURN_OF_REMOVED_COMPUTER,
  takeBackAcpTurns,
} from "../src/agents/acp/account-cut";
import {
  type AcpTurnStarter,
  acpPermissionRequestOf,
  createAcpGroupTurn,
  createAcpSessionHints,
  createAcpTurnStarter,
  deviceAcpAgentFor,
  deviceAcpRuntime,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import { createAcpContextLoader } from "../src/agents/acp/context";
import { createAcpDelivery } from "../src/agents/acp/delivery";
import {
  closesAbandoned,
  closesTurns,
  createLeftWork,
  endOnCard,
  LEFT_WORK,
} from "../src/agents/acp/left-work";
import {
  type AcpPermissionBridge,
  createAcpApprovalHirer,
  createAcpEmployeeLoader,
  createAcpPermissionBridge,
} from "../src/agents/acp/permissions";
import { type AcpRelay, createAcpRelay } from "../src/agents/acp/relay";
import { createExternalAgentRoutes } from "../src/agents/acp/routes";
import {
  type AcpTurnRow,
  acpPromptOf,
  createAcpTurnStore,
} from "../src/agents/acp/turns";
import {
  endWorkUnderWay,
  sayWhereHopWasAsked,
  sayWhereTurnWasAsked,
} from "../src/agents/handoff-wiring";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import {
  type AgentPresence,
  type PresenceDeviceReachable,
  readAgentPresence,
} from "../src/agents/presence";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { loadDeviceAcpEmployee } from "../src/agents/runtime-agents";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import type { AppVariables } from "../src/auth/guards";
import { createChannelDispatch } from "../src/channels/dispatch";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  approvalRequests,
  channels,
  intelligenceChannelMappings,
  OFFLINE_AFTER_MS,
  registeredDevices,
  revokedAccess,
  subscriptions,
  tasks,
  threadRunEvents,
  threadRunLiveness,
  threadRuns,
  threads,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { approvalConversationGrants } from "../src/db/schema/approval-conversation-grants";
import { createDeviceChannel } from "../src/devices/channel";
import { createThreadResultPoster } from "../src/devices/queued-results";
import {
  type RunnerSocketLike,
  runnerClose,
  runnerMessage,
  runnerOpen,
} from "../src/devices/socket";
import { createDeviceStore } from "../src/devices/store";
import { createQuotaService } from "../src/quota/limits";
import { createTurnRunner } from "../src/routines/run-turn";
import { CARD_CUT_REASON, holdCards } from "../src/tasks/account-cut";
import { createDelivery } from "../src/tasks/delivery";
import { type DiffFile, diffSummary } from "../src/tasks/diff-summary";
import { listTaskEvents } from "../src/tasks/events";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { createTaskProjector } from "../src/tasks/projector";
import { isAccessRevoked } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { provisionTenant } from "../src/tenant/provisioning";
import { withWorkSignIn } from "../src/tenant/sign-in-frame";
import { createChatServerTools } from "../src/threads/chat-server-tools";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { saidAll } from "../src/threads/stopped-runs";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 外部员工期二端到端：服务器这一侧全是真的——招聘接口、设备通道和 runner socket 处理（devices/socket.ts）、
 * relay、轮次存储（数据库）、DeviceAcpAgent 与 PostgresAgentRunner、许可桥、审批存储 / 服务 / 路由、看板、
 * presence；电脑那一侧是真的 runner ACP 宿主（runner/src/acp/host.ts）带着 Task 3 的假 ACP 智能体（子进程，
 * 按剧本发更新和许可请求）。两边之间不是 WebSocket，而是一个假 socket：服务器写下去的帧交给宿主
 * `handle`，宿主发上来的帧原样交给 `runnerMessage`，和 runner/src/index.ts 的接法一样（`ack` → `acked`）。
 *
 * 招聘 → 发一轮 → 请求推送 → 招聘人批准 → 电脑收到 allow_once → 轮次结束、看板卡关闭带改动交付物；
 * 电脑断开 → 新的一轮排队（presence 离线、排队 1）→ 重连 → 自动继续并完成。
 */

type Frame = Record<string, unknown>;

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const deviceStore = createDeviceStore(database);
const quota = createQuotaService(database);
const prefix = `acp-e2e-${randomUUID()}`;
const tenants: string[] = [];
const hosts: AcpHost[] = [];
const cleanups: (() => void)[] = [];

const fixture = join(
  import.meta.dir,
  "..",
  "..",
  "runner",
  "tests",
  "fixtures",
  "fake-acp-agent.ts",
);
const scratch = mkdtempSync(join(tmpdir(), "xiongbao-acp-e2e-"));
const work = join(scratch, "work");
mkdirSync(work, { recursive: true });

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.closeAll();
  for (const cleanup of cleanups.splice(0)) cleanup();
  useDeviceAcp(null);
  await runAsTenant("platform", async () => {
    for (const tenant of tenants.splice(0)) {
      const requests = await database
        .select({ id: approvalRequests.id })
        .from(approvalRequests)
        .where(eq(approvalRequests.ownerUserId, tenant));
      if (requests.length)
        await database.delete(workItems).where(
          inArray(
            workItems.key,
            requests.map((request) => request.id),
          ),
        );
      await database
        .delete(approvalConversationGrants)
        .where(eq(approvalConversationGrants.ownerUserId, tenant));
      await database
        .delete(approvalRequests)
        .where(eq(approvalRequests.ownerUserId, tenant));
      await runAsTenant(tenant, async () => {
        await database.delete(acpTurns).where(eq(acpTurns.tenantId, tenant));
        await database.delete(tasks).where(eq(tasks.tenantId, tenant));
        await database
          .delete(threadRunEvents)
          .where(eq(threadRunEvents.tenantId, tenant));
        await database
          .delete(threadRuns)
          .where(eq(threadRuns.tenantId, tenant));
        await database.delete(threads).where(eq(threads.tenantId, tenant));
        await database
          .delete(usageCounters)
          .where(eq(usageCounters.tenantId, tenant));
      });
      const owned = await database
        .select({ id: channels.id })
        .from(channels)
        .where(eq(channels.tenantId, tenant));
      for (const { id } of owned) {
        await database
          .delete(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.channelId, id));
        await database.delete(channels).where(eq(channels.id, id));
      }
      const ownedAgents = await database
        .select({ id: agentProfiles.agentId })
        .from(agentProfiles)
        .where(eq(agentProfiles.ownerUserId, tenant));
      const ids = ownedAgents.map((row) => row.id);
      if (ids.length) {
        await database
          .delete(agentProfiles)
          .where(inArray(agentProfiles.agentId, ids));
        await database.delete(agents).where(inArray(agents.id, ids));
      }
      await database
        .delete(registeredDevices)
        .where(eq(registeredDevices.tenantId, tenant));
      await database
        .delete(subscriptions)
        .where(eq(subscriptions.tenantId, tenant));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${tenant}@example.test`));
      await database.delete(users).where(eq(users.id, tenant));
    }
  });
});
afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await database.$client.close();
});

/** A signed-up person: a Free subscription and their 分身, as sign-up leaves them. */
async function person(): Promise<AgentActor> {
  const id = `${prefix}-user-${randomUUID()}`;
  const email = `${id}@example.test`;
  tenants.push(id);
  await runAsTenant(id, () =>
    database.insert(users).values({ id, email, name: "E2E Test" }),
  );
  await provisionTenant(database, { id, email });
  return { id, role: "user" };
}

/** The person's computer, paired by them, offering one shared folder (its latest heartbeat). */
async function computer(owner: AgentActor) {
  const deviceId = `${prefix}-laptop-${randomUUID()}`;
  const id = randomUUID();
  const workdirRef = `fld_${randomBytes(16).toString("base64url")}`;
  const credentialVersion = randomUUID();
  await runAsTenant(owner.id, () =>
    database.insert(registeredDevices).values({
      id,
      tenantId: owner.id,
      deviceId,
      name: "何总的 MacBook Pro",
      tokenHash: credentialVersion,
      lastSeenAt: new Date(),
      roots: [{ ref: workdirRef, name: "web" }],
      apps: [],
      pairedByUserId: owner.id,
    }),
  );
  return { id, deviceId, workdirRef, credentialVersion };
}

/** The routes a signed-in person reaches, framed as production frames them. */
function signedIn(actor: AgentActor) {
  const guard: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actor.id,
      email: `${actor.id}@example.test`,
      role: actor.role,
    });
    await runAsTenant(actor.id, next);
  };
  return guard;
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  ms = 20_000,
) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const chunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const edit = (id: string, path: string, oldText: string, newText: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  kind: "edit",
  title: `Edit ${path}`,
  status: "completed",
  content: [{ type: "diff", path, oldText, newText }],
});

/** What the agent on the computer does: Codex's ask mode, then one scripted turn per prompt. */
const SCRIPT: FakeAcpScript = {
  sessionId: "sess_e2e",
  modes: {
    currentModeId: "auto",
    availableModes: [
      { id: "read-only", name: "Read only" },
      { id: "auto", name: "Auto" },
    ],
  },
  setMode: "ok",
  turns: [
    {
      steps: [
        { update: chunk("我先修登录页。") },
        { update: edit("edit-1", "src/login.ts", "a\n", "b\nc\n") },
        {
          permission: {
            toolCall: {
              toolCallId: "push-1",
              kind: "execute",
              title: "git push origin main",
              rawInput: { command: "git push origin main" },
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "always", name: "Always", kind: "allow_always" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          },
        },
        { update: chunk("已推送。") },
      ],
    },
    {
      steps: [
        { update: edit("edit-2", "package.json", "x\ny\n", "x\nz\n") },
        { update: chunk("依赖已升级。") },
      ],
    },
  ],
};

/** The person's computer: the runner's ACP host, with the fake agent wherever Codex would start. */
function newComputer(script: FakeAcpScript): DeviceSide {
  const log = join(scratch, `agent-${randomUUID()}.jsonl`);
  const scriptFile = join(scratch, `script-${randomUUID()}.json`);
  writeFileSync(scriptFile, JSON.stringify({ ...script, log }));
  const spawns: string[] = [];
  const host = createAcpHost({
    roots: () => work,
    apps: () => null,
    adapterDir: join(scratch, "adapters"),
    processEnv: async () => ({ ...process.env }),
    idleMs: 120_000,
    spawn: (spec, handlers, options) => {
      spawns.push(spec.sessionMode ?? "");
      return createAcpClient(
        {
          ...spec,
          command: process.execPath,
          args: [fixture],
          env: { FAKE_ACP_SCRIPT_FILE: scriptFile },
          cwd: work,
        },
        handlers,
        options,
      );
    },
  });
  hosts.push(host);
  const received = (): Frame[] => {
    try {
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Frame);
    } catch {
      return [];
    }
  };
  return { host, received, spawns };
}

/** The computer's side of a deployment: kept across a server restart. */
type DeviceSide = {
  host: AcpHost;
  received: () => Frame[];
  spawns: string[];
};

/**
 * Everything production wires for external employees (index.ts), on this database, and the
 * computer: the runner's ACP host with the fake agent standing in for Codex (`computer`: a computer
 * that outlives a previous server).
 */
async function deployment(
  hirer: AgentActor,
  device: { id: string; deviceId: string; credentialVersion: string },
  options: {
    script?: FakeAcpScript;
    computer?: DeviceSide;
    turnTimeoutMs?: number;
    /** Work handed to it from another conversation (派活): its card is followed. */
    dispatched?: boolean;
    /** How long the hand-in takes to settle, on top of its questions to the database. */
    handInMs?: number;
    /** Comes before a piece of work is written down as done. */
    beforeDone?: () => Promise<void>;
    /** Counts from now on as a server that has been up for a while. */
    upForAWhile?: boolean;
  } = {},
) {
  const target = { tenantId: hirer.id, deviceId: device.deviceId };
  const { turnTimeoutMs } = options;
  const announced: { threadId: string; text: string; failed: boolean }[] = [];
  const channel = createDeviceChannel({
    authorize: (where, version) => deviceStore.isRegistered(where, version),
    leaving: (where) => relay.leave(where),
  });
  const store = createAcpTurnStore(database);
  const turns: typeof store = {
    ...store,
    setStatus: async (...args) => {
      if (args[2] === "done") await options.beforeDone?.();
      return store.setStatus(...args);
    },
  };
  const projector = createTaskProjector(database, undefined, quota);
  const runner = new PostgresAgentRunner(database, projector);
  // As copilot.ts wires it: a message sent from the page is run with the server's tools around it.
  const notices: unknown[] = [];
  const chatTools = createChatServerTools({
    toolsForTurn: async () => [],
    holds: () => true,
    turnTimeoutMs,
    turnEnded: ({ end }) => {
      notices.push(end);
    },
  });
  chatTools.watch(runner);
  let startAcpTurn: AcpTurnStarter | undefined;
  let bridgeLate: AcpPermissionBridge | undefined;
  const post = createThreadResultPoster({ database, runner });
  /** In whosever conversation it was asked: with `@` that is another employee's. */
  const sayWhereAsked = async (line: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }) =>
    (await post({
      tenantId: line.tenantId,
      origin: {
        botId: line.agentId,
        actorId: line.tenantId,
        threadId: line.threadId,
      },
      runId: line.id,
      text: line.text,
    })) !== "busy";
  const leftWork = createLeftWork({
    database,
    delivery: createDelivery(database),
    say: (line) =>
      sayWhereHopWasAsked(
        database,
        sayWhereAsked,
      )({ ...line, handedTo: line.agentId }),
    sayAgainMs: 50,
  });
  // As index.ts wires them.
  const turnClosed = closesTurns({
    board: projector,
    expire: (turn) => bridgeLate?.expireTurn(turn),
    leftWork,
  });
  const relay: AcpRelay = createAcpRelay({
    channel,
    turns,
    startQueuedTurn: async (row) => {
      if (!startAcpTurn) throw new Error("not yet");
      await startAcpTurn(row);
    },
    adoptTurn: async (row) => {
      if (!startAcpTurn) throw new Error("not yet");
      return startAcpTurn.adopt(row);
    },
    suspended: (tenantId) => isAccessRevoked(database, tenantId),
    removed: async (where) => !(await deviceStore.isRegistered(where)),
    permission: (row, frame, say) => {
      void bridgeLate?.onRequest({
        ...acpPermissionRequestOf(row, frame),
        ...(say ? { say } : {}),
      });
    },
    closed: turnClosed,
    ...(options.upForAWhile ? { runStaleMs: -1 } : {}),
    log: () => undefined,
  });
  // index.ts `deviceOnlineElsewhere` and `deviceReachableAnywhere`.
  const onlineElsewhere = async (where: {
    tenantId: string;
    deviceId: string;
  }) =>
    (await deviceStore.list(where.tenantId)).some(
      (entry) => entry.deviceId === where.deviceId && entry.online,
    );
  const reachableAnywhere: PresenceDeviceReachable = async (where) =>
    channel.isReachable(where) || (await onlineElsewhere(where));
  const delivery = createAcpDelivery({
    delivery: createDelivery(database),
    gate: createEvidenceGate(database),
    dispatched: async () => options.dispatched === true,
  });
  useDeviceAcp({
    relay,
    turns,
    channel,
    sessions: createAcpSessionHints(),
    context: createAcpContextLoader(database),
    onlineElsewhere,
    turnTimeoutMs,
    delivery: {
      ...delivery,
      ended: async (...args) => {
        if (options.handInMs) await Bun.sleep(options.handInMs);
        return delivery.ended(...args);
      },
    },
  });
  const approvals = createApprovalService(
    createApprovalStore(database, projector),
    undefined,
    undefined,
    { externalAgentHirer: createAcpApprovalHirer(database) },
  );
  const bridge = createAcpPermissionBridge({
    relay,
    turns,
    approvals: approvals.store,
    onDecided: (listener) => approvals.onDecided(listener),
    policy: (candidate) => approvals.policyOutcome(candidate),
    board: projector,
    employee: createAcpEmployeeLoader(database, deviceStore),
    log: () => undefined,
  });
  bridgeLate = bridge;
  cleanups.push(() => bridge.dispose());
  const runtime = deviceAcpRuntime();
  if (!runtime) throw new Error("no runtime");
  runtime.onPermission = (request) => {
    void bridge.onRequest(request);
  };
  startAcpTurn = createAcpTurnStarter({
    database,
    turns,
    runner,
    employeeFor: (row) => loadDeviceAcpEmployee(database, row.agentId),
    announce: async ({ threadId, text, failed }) => {
      announced.push({ threadId, text, failed });
    },
    abandoned: closesAbandoned(turnClosed),
    log: () => undefined,
  });
  const routes = new Hono();
  routes.route(
    "/agents/external",
    createExternalAgentRoutes({
      database,
      profiles,
      devices: deviceStore,
      requireUser: signedIn(hirer),
      quota,
      turns,
      cancelTurn: (tenantId, turnId) => relay.cancelTurn(tenantId, turnId),
    }),
  );
  routes.route("/approvals", createApprovalRoutes(approvals, signedIn(hirer)));
  const call = (method: string, path: string, body?: unknown) =>
    routes.request(
      new Request(`http://e2e.test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }),
      }),
    );

  // The computer: the runner's ACP host, starting the fake agent wherever it would start Codex.
  const computerSide =
    options.computer ?? newComputer(options.script ?? SCRIPT);
  const { host, received, spawns } = computerSide;

  // One runner connection: its heartbeat writes the real `last_seen_at` every replica reads.
  const down: Frame[] = [];
  let socket: RunnerSocketLike | null = null;
  const socketOptions = { acp: relay };
  /** Why the server closed the connection, each time it did. */
  const closed: (string | undefined)[] = [];
  /** `restarted`: the computer, which then knows nothing of what it was at. */
  const connect = async ({ restarted = false } = {}) => {
    const ws: RunnerSocketLike = {
      data: {
        runner: {
          id: device.id,
          tenantId: hirer.id,
          deviceId: device.deviceId,
          account: null,
          credentialVersion: device.credentialVersion,
        },
      },
      send: (value) => {
        const frame = JSON.parse(value) as Frame;
        if (frame.type === "ack") host.acked();
        else if (String(frame.type).startsWith("acp.")) {
          down.push(frame);
          void host.handle(frame);
        }
      },
      // What is written before it still arrives; then the computer goes on without a server.
      close: (_code, reason) => {
        closed.push(reason);
        if (socket === ws) disconnect();
      },
    };
    await runnerOpen(ws, deviceStore, channel, undefined, relay);
    socket = ws;
    host.attach((frame) => {
      if (socket !== ws) throw new Error("The runner socket is not open.");
      if (restarted && frame.type !== "acp.inventory") return;
      void runnerMessage(
        ws,
        deviceStore,
        channel,
        JSON.stringify(restarted ? { ...frame, turns: [] } : frame),
        undefined,
        socketOptions,
      );
    });
  };
  const beat = async () => {
    const ws = socket;
    if (!ws) throw new Error("not connected");
    host.heartbeatSent();
    await runnerMessage(
      ws,
      deviceStore,
      channel,
      JSON.stringify({ type: "heartbeat" }),
      undefined,
      socketOptions,
    );
  };
  const disconnect = () => {
    const ws = socket;
    socket = null;
    host.detach();
    if (ws) runnerClose(ws, channel);
  };

  /** A person's turn in their 1:1 conversation with the employee, as the runtime runs it. */
  const say = async (
    agentId: string,
    threadId: string,
    text: string,
    { fromPage = false, takesMs = 0 } = {},
  ) => {
    const employee = await runAsTenant(hirer.id, () =>
      loadDeviceAcpEmployee(database, agentId),
    );
    if (!employee) throw new Error("no employee");
    const device = deviceAcpAgentFor(employee, { tenantId: hirer.id });
    if (!device) throw new Error("no external employee runtime");
    // As copilot.ts hands it to the runner: built anew for every run.
    const agent = new RunBuiltAgent(
      { agentId, description: employee.name },
      device,
      async () => {
        await Bun.sleep(takesMs);
        return device.clone();
      },
    );
    const input: RunAgentInput = {
      threadId,
      runId: `${prefix}-run-${randomUUID().slice(0, 8)}`,
      messages: [{ id: `user-${randomUUID()}`, role: "user", content: text }],
      tools: [],
      context: [],
      state: {},
      forwardedProps: fromPage ? { computerTools: "server" } : {},
    };
    if (fromPage) chatTools.attach({ [agentId]: agent }, hirer);
    agent.threadId = threadId;
    agent.setMessages(input.messages);
    const events: BaseEvent[] = [];
    const state = { done: false };
    let subscription: { unsubscribe(): void } | undefined;
    await runAsTenant(hirer.id, async () => {
      subscription = runner
        .run({ threadId, agent: agent as never, input })
        .subscribe({
          next: (event) => events.push(event),
          complete: () => {
            state.done = true;
          },
          error: () => {
            state.done = true;
          },
        });
    });
    /** The browser that sent it goes away: closed, reloaded, a laptop lid shut. */
    const leave = () => subscription?.unsubscribe();
    return { runId: input.runId, events, state, leave };
  };

  /** Work handed to the employee with `@` in another conversation, as index.ts wires it: nobody's page. */
  const dispatch = async (agentId: string, threadId: string, text: string) => {
    /** What the roster says of it. */
    const roster: string[] = [];
    const service = createChannelDispatch({
      queue: createWorkQueue(database),
      owner: `${prefix}-dispatch-${randomUUID()}`,
      board: projector,
      channel: async (_actor, id) => ({ id, threadId, agentIds: [agentId] }),
      bot: async (_actor, id) => ({ id, name: "小码" }),
      actorFor: async () => hirer,
      runTurn: createTurnRunner({
        ...(turnTimeoutMs ? { turnTimeoutMs } : {}),
        intelligence: {
          getOrCreateThread: async (params: { threadId: string }) => ({
            thread: { id: params.threadId },
            created: false,
          }),
          getThreadMessages: async () => ({ messages: [] }),
          ɵacquireThreadLock: async (params: {
            threadId: string;
            runId: string;
          }) => ({ ...params, joinToken: "test" }),
          ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
          ɵcleanupThreadLock: async () => undefined,
        } as never,
        runner: runner as never,
        buildAgentFor: async () => {
          const employee = await runAsTenant(hirer.id, () =>
            loadDeviceAcpEmployee(database, agentId),
          );
          const own =
            employee && deviceAcpAgentFor(employee, { tenantId: hirer.id });
          if (!own) throw new Error("no external employee runtime");
          return new RunBuiltAgent(
            { agentId, description: employee.name },
            own,
            async () => own.clone(),
          );
        },
      }),
      activity: async ({ text: line }) => {
        roster.push(line);
      },
    });
    const { runId } = await runAsTenant(hirer.id, () =>
      service.submit(hirer, `${prefix}-channel-${randomUUID()}`, {
        id: `msg-${randomUUID()}`,
        agentId,
        text,
      }),
    );
    return { runId, roster, ran: service.sweep() };
  };

  const presence = (agentId: string): Promise<AgentPresence[]> =>
    runAsTenant(hirer.id, () =>
      readAgentPresence(database, hirer, [agentId], {
        deviceReachable: reachableAnywhere,
      }),
    );
  const card = async (runRef: string) => {
    const rows = await runAsTenant(hirer.id, () =>
      database
        .select({
          status: tasks.status,
          title: tasks.title,
          pendingApprovalId: tasks.pendingApprovalId,
          deliverableRef: tasks.deliverableRef,
        })
        .from(tasks)
        .where(eq(tasks.runRef, runRef)),
    );
    return rows;
  };
  const approvalRows = () =>
    runAsTenant(hirer.id, () =>
      database
        .select()
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.ownerUserId, hirer.id),
            like(approvalRequests.toolCallId, "acp:%"),
          ),
        ),
    );
  const turnRows = (agentId: string) =>
    runAsTenant(hirer.id, () =>
      database
        .select({ turnId: acpTurns.turnId, status: acpTurns.status })
        .from(acpTurns)
        .where(eq(acpTurns.agentId, agentId)),
    );

  /** A run of this server driven directly (no thread runner), its card opened as a run's would be. */
  const sayDirect = async (agentId: string, threadId: string, text: string) => {
    const employee = await runAsTenant(hirer.id, () =>
      loadDeviceAcpEmployee(database, agentId),
    );
    if (!employee) throw new Error("no employee");
    const agent = deviceAcpAgentFor(employee, { tenantId: hirer.id });
    if (!agent) throw new Error("no external employee runtime");
    const runId = `${prefix}-run-${randomUUID().slice(0, 8)}`;
    await projector.opened({
      tenantId: hirer.id,
      title: text,
      executorAgentId: agentId,
      source: "chat",
      channelRef: threadId,
      runRef: runId,
    });
    const events: BaseEvent[] = [];
    const subscription = runAsTenant(hirer.id, () =>
      agent
        .run({
          threadId,
          runId,
          messages: [
            { id: `user-${randomUUID()}`, role: "user", content: text },
          ],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        })
        .subscribe({ next: (event) => events.push(event) }),
    );
    return { runId, events, subscription };
  };
  const threadEvents = (threadId: string) =>
    runAsTenant(hirer.id, () =>
      database
        .select({ events: threadRunEvents.event })
        .from(threadRunEvents)
        .where(eq(threadRunEvents.threadId, threadId))
        // As they were said: the table itself promises no order.
        .orderBy(asc(threadRunEvents.createdAt), asc(threadRunEvents.seq)),
    );
  const stop = (threadId: string) =>
    runAsTenant(hirer.id, () => runner.stop({ threadId }));

  /** The employee this conversation is with answers its person there, until it is told that it is done. */
  const answersThere = (threadId: string) => {
    const agentId = `${prefix}-another`;
    const runId = `${prefix}-run-${randomUUID().slice(0, 8)}`;
    const answer = Promise.withResolvers<void>();
    const over = Promise.withResolvers<void>();
    class Answering extends AbstractAgent {
      run() {
        return new Observable<BaseEvent>((to) => {
          to.next({
            type: EventType.RUN_STARTED,
            threadId,
            runId,
          } as BaseEvent);
          void answer.promise.then(() => {
            to.next({
              type: EventType.RUN_FINISHED,
              threadId,
              runId,
            } as BaseEvent);
            to.complete();
          });
        });
      }
      override clone() {
        return new Answering({ agentId }) as this;
      }
    }
    const agent = new Answering({ agentId });
    agent.threadId = threadId;
    const messages = [
      { id: `user-${randomUUID()}`, role: "user" as const, content: "你好" },
    ];
    agent.setMessages(messages);
    runAsTenant(hirer.id, async () => {
      runner
        .run({
          threadId,
          agent,
          input: {
            threadId,
            runId,
            messages,
            tools: [],
            context: [],
            state: {},
            forwardedProps: {},
          },
        } as Parameters<typeof runner.run>[0])
        .subscribe({ complete: over.resolve, error: over.reject });
    }).catch(over.reject);
    return async () => {
      answer.resolve();
      await over.promise;
    };
  };

  /** The person's 熊宝 account is cut: what they had running stops. */
  const stopTenant = ({ keepOwn = true } = {}) =>
    runner.stopTenant(hirer.id, { keepOwn });

  /** The person takes the computer away on the settings page (index.ts `deviceStore`). */
  const remove = () =>
    createDeviceStore(database, {
      onRemoved: async (where) => {
        const gone = channel.letGo(where);
        await createDroppedTurnNotices({
          database,
          closeCard,
          endOnCard: (turn, error) =>
            endOnCard(
              { database, delivery: createDelivery(database) },
              turn,
              error,
              { begun: false },
            ),
          tell: sayWhereTurnWasAsked(database, sayWhereAsked),
          tellAgainMs: 50,
        })(where.tenantId);
        await gone;
      },
    }).remove(hirer.id, device.id);

  const closeCard = (tenantId: string, runRef: string) =>
    projector.finished({
      tenantId,
      runRef,
      failed: true,
      onlyUnsettled: true,
    });

  return {
    target,
    call,
    closeCard,
    turns,
    startTurn: async (row: AcpTurnRow) => startAcpTurn?.(row),
    connect,
    beat,
    disconnect,
    say,
    sayDirect,
    dispatch,
    answersThere,
    stop,
    stopTenant,
    remove,
    threadEvents,
    announced,
    notices,
    computer: computerSide,
    relay,
    bridge,
    presence,
    card,
    approvalRows,
    turnRows,
    down,
    closed,
    received,
    spawns,
  };
}

const texts = (events: BaseEvent[]) =>
  events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => String((event as { delta?: unknown }).delta))
    .join("");

describe("an external employee, end to end", () => {
  test("hired, asks before pushing, is allowed once, delivers; queues while its computer is away and carries on when it is back", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device);

    // Hire: the hirer's own computer, its shared folder, Codex, pushes asked first.
    const hired = await d.call("POST", "/agents/external", {
      deviceId: device.deviceId,
      harness: "codex",
      name: "小码",
      workdirRef: device.workdirRef,
      rules: {
        editInside: "direct",
        touchOutside: "ask",
        runCommand: "dangerous",
        network: "ask",
        push: "ask",
      },
    });
    expect(hired.status).toBe(201);
    const agentId = ((await hired.json()) as { agent: { id: string } }).agent
      .id;

    // The computer connects and beats.
    await d.connect();
    await d.beat();
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "resting", doing: null },
    ]);

    // A turn: it reaches the computer, the agent edits a file and asks to push.
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await d.say(agentId, threadId, "修好登录页再推送");
    await until(
      async () => (await d.approvalRows()).length === 1,
      "the approval",
    );
    const [approval] = await d.approvalRows();
    if (!approval) throw new Error("no approval");
    expect(approval.status).toBe("pending");
    expect(approval.action.args).toEqual({ command: "git push origin main" });
    expect((approval.action.target as { acp: Frame }).acp).toMatchObject({
      employee: "小码",
      computer: "何总的 MacBook Pro",
      action: "小码想要运行命令：git push origin main",
      files: ["src/login.ts"],
    });
    // Its one card waits on the hirer.
    await until(
      async () => (await d.card(first.runId))[0]?.status === "needs_action",
      "the card to wait",
    );
    expect((await d.card(first.runId))[0]?.pendingApprovalId).toBe(approval.id);
    // Nothing is answered on the computer yet: the agent is still waiting.
    expect(
      d.down.filter((frame) => frame.type === "acp.permission.answer"),
    ).toEqual([]);

    // The hirer allows it once; the computer receives allow_once and the agent goes on.
    const decided = await d.call("POST", `/approvals/${approval.id}/decision`, {
      decision: "allow_once",
    });
    expect(decided.status).toBe(200);
    await until(() => first.state.done, "the first run to finish");
    const answers = d.down.filter(
      (frame) => frame.type === "acp.permission.answer",
    );
    expect(answers).toHaveLength(1);
    // The request the computer reported, answered with the agent's own allow_once option.
    expect(answers[0]).toMatchObject({
      agentId,
      requestId: (approval.action.target as { acp: Frame }).acp.requestId,
      optionId: "allow",
    });
    const answered = d
      .received()
      .find(
        (message) =>
          message.result !== undefined &&
          String(message.id).startsWith("fake-"),
      );
    expect(answered?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    expect(first.events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(texts(first.events)).toContain("我先修登录页。");
    expect(texts(first.events)).toContain("已推送。");
    // The card closes for review, the changed file as its deliverable.
    await until(
      async () => (await d.card(first.runId))[0]?.status === "awaiting_review",
      "the first card to close",
    );
    expect((await d.card(first.runId))[0]?.deliverableRef).toEqual({
      kind: "deliverable",
      components: [
        {
          name: "acp.diff",
          args: { files: [{ path: "src/login.ts", added: 2, removed: 1 }] },
        },
      ],
      attachments: [],
    });
    expect((await d.approvalRows())[0]?.status).toBe("approved");
    await d.beat();
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "resting", doing: null },
    ]);

    // The computer goes away, long enough that no server of the deployment still hears it.
    d.disconnect();
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.id, device.id)),
    );
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "offline", doing: null, queued: 0 },
    ]);

    // A new turn is queued, and said to be.
    const second = await d.say(agentId, threadId, "把依赖升级一下");
    await until(() => second.state.done, "the queued answer");
    expect(texts(second.events)).toBe(
      "小码的电脑现在离线，这件活已排队，电脑回来后自动继续。",
    );
    expect((await d.turnRows(agentId)).map((row) => row.status).sort()).toEqual(
      ["done", "queued"],
    );
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "offline", doing: null, queued: 1 },
    ]);
    // Its card stays open for the run that will do the work.
    expect((await d.card(second.runId))[0]?.status).toBe("running");

    // The computer comes back: its heartbeat resumes the queue, and the turn runs to the end.
    await d.connect();
    await d.beat();
    await until(
      async () => (await d.card(second.runId))[0]?.status === "awaiting_review",
      "the queued turn's card to close",
    );
    expect((await d.turnRows(agentId)).map((row) => row.status)).toEqual([
      "done",
      "done",
    ]);
    const prompts = d.down.filter((frame) => frame.type === "acp.prompt");
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]?.content)).toContain("把依赖升级一下");
    // One card for the queued work, closed with what it changed.
    const cards = await d.card(second.runId);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.deliverableRef).toEqual({
      kind: "deliverable",
      components: [
        {
          name: "acp.diff",
          args: { files: [{ path: "package.json", added: 1, removed: 1 }] },
        },
      ],
      attachments: [],
    });
    // The same adapter process, in Codex's ask mode, did both turns: it lived through the outage.
    expect(d.spawns).toEqual(["read-only"]);
    expect(
      d.received().filter((message) => message.method === "session/prompt"),
    ).toHaveLength(2);
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "resting", doing: null },
    ]);
  }, 60_000);

  test("paused while its work waits for the computer: the computer comes back and nothing starts, until it is resumed", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device);
    const agentId = await hire(d, device);
    const lifecycle = createBotLifecycleStore(database);
    const as = <T>(run: () => Promise<T>) => runAsTenant(hirer.id, run);
    configureBotLifecycle({ database });
    try {
      const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
      const queued = await d.say(agentId, threadId, "把依赖升级一下");
      await until(() => queued.state.done, "the queued answer");
      await as(() => lifecycle.pause(hirer.id, agentId));
      // Said while it is paused and away: queued as well, and the reason is the pause.
      const second = await d.say(agentId, `${threadId}-2`, "再跑一遍测试");
      await until(() => second.state.done, "the answer of a paused employee");
      expect(texts(second.events)).toBe(
        "小码已暂停，这件活已排队，恢复以后才会开始。",
      );

      await d.connect();
      await d.beat();
      await Bun.sleep(200);
      await d.beat();
      const prompts = () =>
        d.down.filter((frame) => frame.type === "acp.prompt").length;
      expect(prompts()).toBe(0);
      expect((await d.turnRows(agentId)).map((row) => row.status)).toEqual([
        "queued",
        "queued",
      ]);

      await as(() => lifecycle.resume(hirer.id, agentId));
      await d.beat();
      await until(() => prompts() === 2, "both to start after the resume");
      // Both simulated employees can still be waiting for the fixture's permission.
      await until(async () => {
        for (const request of await d.approvalRows()) {
          if (request.status !== "pending") continue;
          const response = await d.call(
            "POST",
            `/approvals/${request.id}/decision`,
            { decision: "allow_once" },
          );
          expect(response.status).toBe(200);
        }
        await d.beat();
        const rows = await d.turnRows(agentId);
        return rows.length === 2 && rows.every((row) => row.status === "done");
      }, "both resumed turns to finish before teardown");
    } finally {
      resetBotLifecycleForTests();
    }
  }, 60_000);

  test("the person who asked leaves while it waits for permission: the server still ends the turn, writes the history, closes the card", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device);
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();

    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await d.say(agentId, threadId, "修好登录页再推送");
    await until(
      async () => (await d.approvalRows()).length === 1,
      "the approval",
    );
    // The browser that asked is gone before anybody answers.
    first.leave();
    const [approval] = await d.approvalRows();
    if (!approval) throw new Error("no approval");
    const decided = await d.call("POST", `/approvals/${approval.id}/decision`, {
      decision: "allow_once",
    });
    expect(decided.status).toBe(200);

    // Nobody is listening, and still: the card closes for review, the coworker is resting again...
    await until(
      async () => (await d.card(first.runId))[0]?.status === "awaiting_review",
      "the card to close with nobody watching",
    );
    await d.beat();
    expect(await d.presence(agentId)).toEqual([
      { agentId, status: "resting", doing: null },
    ]);
    // ...and the answer is in the thread's stored history and snapshot, which is what a restarted
    // server reads back (`PostgresAgentRunner.hydrate`).
    await until(
      async () =>
        eventTexts(await d.threadEvents(threadId)).includes("已推送。"),
      "the answer in the stored history",
    );
    const stored = eventTexts(await d.threadEvents(threadId));
    expect(stored).toContain("我先修登录页。");
    expect(stored).toContain("RUN_FINISHED");
    const [row] = await runAsTenant(hirer.id, () =>
      database
        .select({ snapshot: threads.messagesSnapshot })
        .from(threads)
        .where(eq(threads.id, threadId)),
    );
    expect(JSON.stringify(row?.snapshot)).toContain("已推送。");
    // The browser heard none of the end, and did not need to.
    expect(texts(first.events)).not.toContain("已推送。");
  }, 60_000);

  /** Hires Codex on the computer, the way the hire page does. */
  const hire = async (
    d: Awaited<ReturnType<typeof deployment>>,
    device: {
      deviceId: string;
      workdirRef: string;
    },
  ) => {
    const hired = await d.call("POST", "/agents/external", {
      deviceId: device.deviceId,
      harness: "codex",
      name: "小码",
      workdirRef: device.workdirRef,
      rules: {
        editInside: "direct",
        touchOutside: "ask",
        runCommand: "dangerous",
        network: "ask",
        push: "ask",
      },
    });
    expect(hired.status).toBe(201);
    return ((await hired.json()) as { agent: { id: string } }).agent.id;
  };
  const push = {
    permission: {
      toolCall: {
        toolCallId: "push-1",
        kind: "execute",
        title: "git push origin main",
        rawInput: { command: "git push origin main" },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  };
  const eventTexts = (rows: { events: unknown }[]) => JSON.stringify(rows);

  test("the server restarts mid-turn: the computer replays, a run adopts the turn, the answer lands and the card closes", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const script: FakeAcpScript = {
      ...SCRIPT,
      turns: [
        {
          steps: [
            { update: chunk("我先看看代码。") },
            { sleepMs: 800 },
            { update: chunk("改好了，测试也过了。") },
          ],
        },
      ],
    };
    const before = await deployment(hirer, device, { script });
    const agentId = await hire(before, device);
    await before.connect();
    await before.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await before.sayDirect(agentId, threadId, "修一下登录页");
    await until(
      () => texts(first.events).includes("我先看看代码。"),
      "the first words",
    );

    // The server goes away: its socket, its run and its bridge with it. The computer keeps working.
    before.disconnect();
    first.subscription.unsubscribe();
    before.bridge.dispose();

    // A new server process, nothing in memory; the computer reconnects and replays.
    const after = await deployment(hirer, device, {
      computer: before.computer,
    });
    await after.connect();
    await after.beat();
    await until(
      async () =>
        (await after.card(first.runId))[0]?.status === "awaiting_review",
      "the card to close",
    );
    // One card for the piece of work, closed by the run that adopted the turn.
    expect(await after.card(first.runId)).toHaveLength(1);
    expect((await after.turnRows(agentId)).map((row) => row.status)).toEqual([
      "done",
    ]);
    // The whole answer reached the conversation, what was said before the restart included:
    // announced, and in the thread's stored run.
    await until(() => after.announced.length > 0, "the answer to be announced");
    expect(after.announced).toHaveLength(1);
    expect(after.announced[0]?.text).toBe("我先看看代码。改好了，测试也过了。");
    expect(after.announced[0]?.failed).toBe(false);
    await until(
      async () =>
        eventTexts(await after.threadEvents(threadId)).includes(
          "改好了，测试也过了。",
        ),
      "the run to be stored",
    );
    const stored = eventTexts(await after.threadEvents(threadId));
    expect(stored).toContain("我先看看代码。");
    expect(stored).toContain("改好了，测试也过了。");
    // Nothing was cancelled, and the turn was prompted once, by the server before the restart.
    expect(after.down.filter((frame) => frame.type === "acp.cancel")).toEqual(
      [],
    );
    expect(
      before.down.filter((frame) => frame.type === "acp.prompt"),
    ).toHaveLength(1);
    expect(after.down.filter((frame) => frame.type === "acp.prompt")).toEqual(
      [],
    );
  }, 60_000);

  test("the server restarts mid-turn and the 熊宝 account is cut before the computer is back: not gone on with, cancelled there", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const before = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [
          {
            steps: [
              { update: chunk("我先看看代码。") },
              { sleepMs: 1_500 },
              { update: chunk("不该出现。") },
            ],
          },
        ],
      },
    });
    const agentId = await hire(before, device);
    await before.connect();
    await before.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await withWorkSignIn(hirer.id, "xiongbao", () =>
      before.sayDirect(agentId, threadId, "修一下登录页"),
    );
    await until(
      () => texts(first.events).includes("我先看看代码。"),
      "the first words",
    );
    before.disconnect();
    first.subscription.unsubscribe();
    before.bridge.dispose();
    await runAsTenant(hirer.id, () =>
      database.transaction((tx) =>
        takeBackAcpTurns(tx, hirer.id, { keepOwn: true }),
      ),
    );

    const after = await deployment(hirer, device, {
      computer: before.computer,
    });
    await after.connect();
    await after.beat();
    await until(
      async () => (await after.turnRows(agentId))[0]?.status === "interrupted",
      "the turn to be ended here",
    );
    expect(after.down.some((frame) => frame.type === "acp.cancel")).toBe(true);
    expect(after.announced).toEqual([]);
  }, 60_000);

  test("taken off the queue at the moment the 熊宝 account is cut: not started, and not queued again", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, { script: SCRIPT });
    const agentId = await hire(d, device);
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.id, device.id)),
    );
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const said = await withWorkSignIn(hirer.id, "xiongbao", () =>
      d.say(agentId, threadId, "熊宝登录派的活"),
    );
    await until(() => said.state.done, "the queued answer");
    const [queued] = await d.turnRows(agentId);
    const claimed = queued && (await d.turns.claim(hirer.id, queued.turnId));
    if (!claimed) throw new Error("nothing queued");
    await runAsTenant(hirer.id, () =>
      database.transaction((tx) =>
        takeBackAcpTurns(tx, hirer.id, { keepOwn: true }),
      ),
    );
    await expect(d.startTurn(claimed)).rejects.toThrow("熊宝账号停用或注销了");
    await d.turns.unclaim(hirer.id, claimed.turnId);
    expect((await d.turnRows(agentId))[0]?.status).toBe("cancelled");
    expect(d.down.filter((frame) => frame.type === "acp.prompt")).toEqual([]);
  }, 60_000);

  test("a permission asked while the server restarts reaches its hirer, is answered, and the turn completes", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const script: FakeAcpScript = {
      ...SCRIPT,
      turns: [
        {
          steps: [
            { update: chunk("我先修登录页。") },
            { sleepMs: 500 },
            push,
            { update: chunk("已推送。") },
          ],
        },
      ],
    };
    const before = await deployment(hirer, device, { script });
    const agentId = await hire(before, device);
    await before.connect();
    await before.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await before.sayDirect(agentId, threadId, "修好登录页再推送");
    await until(
      () => texts(first.events).includes("我先修登录页。"),
      "the first words",
    );
    // Restart before the agent asks: the old server never sees the request.
    before.disconnect();
    first.subscription.unsubscribe();
    before.bridge.dispose();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await before.approvalRows()).toEqual([]);

    const after = await deployment(hirer, device, {
      computer: before.computer,
    });
    await after.connect();
    await after.beat();
    // The hirer gets the card, and the turn's one board card waits on it.
    await until(
      async () => (await after.approvalRows()).length === 1,
      "the approval",
    );
    const [approval] = await after.approvalRows();
    if (!approval) throw new Error("no approval");
    expect(approval.status).toBe("pending");
    expect(approval.action.args).toEqual({ command: "git push origin main" });
    await until(
      async () => (await after.card(first.runId))[0]?.status === "needs_action",
      "the card to wait",
    );
    expect((await after.card(first.runId))[0]?.pendingApprovalId).toBe(
      approval.id,
    );

    const decided = await after.call(
      "POST",
      `/approvals/${approval.id}/decision`,
      { decision: "allow_once" },
    );
    expect(decided.status).toBe(200);
    await until(
      async () =>
        (await after.card(first.runId))[0]?.status === "awaiting_review",
      "the card to close",
    );
    const answers = after.down.filter(
      (frame) => frame.type === "acp.permission.answer",
    );
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ agentId, optionId: "allow" });
    await until(() => after.announced.length > 0, "the answer");
    expect(after.announced[0]?.text).toContain("已推送。");
    expect((await after.turnRows(agentId)).map((row) => row.status)).toEqual([
      "done",
    ]);
    expect((await after.approvalRows())[0]?.status).toBe("approved");
  }, 60_000);

  test("stopped while its computer was away: when the computer is back the turn is cancelled there, and the lane's next turn runs", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const script: FakeAcpScript = {
      ...SCRIPT,
      turns: [
        {
          steps: [
            { update: chunk("开始推送。") },
            push,
            { update: chunk("不该出现。") },
          ],
        },
        { steps: [{ update: chunk("第二件做完了。") }] },
      ],
    };
    const d = await deployment(hirer, device, { script });
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await d.say(agentId, threadId, "推送一下");
    await until(
      async () => (await d.approvalRows()).length === 1,
      "the approval",
    );

    // The computer goes away for good (no server hears it), and the hirer presses stop.
    d.disconnect();
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.id, device.id)),
    );
    await d.stop(threadId);
    await until(() => first.state.done, "the stopped run to end");
    await until(
      async () => (await d.turnRows(agentId))[0]?.status === "cancelled",
      "the turn to be cancelled here",
    );
    // The next message in the same conversation waits for the computer.
    const second = await d.say(agentId, threadId, "再做第二件");
    await until(() => second.state.done, "the queued answer");
    expect(texts(second.events)).toContain("这件活已排队");

    // The computer is back: its inventory still has the stopped turn waiting; it is cancelled there,
    // and the lane is not held behind it.
    await d.connect();
    await d.beat();
    await until(
      async () => (await d.card(second.runId))[0]?.status === "awaiting_review",
      "the second turn's card to close",
    );
    const firstTurn = (await d.turnRows(agentId)).find(
      (row) => row.status === "cancelled",
    );
    if (!firstTurn) throw new Error("no cancelled turn");
    const cancelAt = d.down.findIndex(
      (frame) =>
        frame.type === "acp.cancel" && frame.turnId === firstTurn.turnId,
    );
    const promptAt = d.down.findIndex(
      (frame) =>
        frame.type === "acp.prompt" && frame.turnId !== firstTurn.turnId,
    );
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(promptAt).toBeGreaterThan(cancelAt);
    // The agent got session/cancel, never said what came after the permission, and did the second.
    const received = d.computer.received();
    expect(
      received.some((message) => message.method === "session/cancel"),
    ).toBe(true);
    expect(JSON.stringify(received)).not.toContain("不该出现。");
    expect((await d.turnRows(agentId)).map((row) => row.status).sort()).toEqual(
      ["cancelled", "done"],
    );
    // Its approval did not stay open.
    await d.bridge.poll();
    await until(
      async () => (await d.approvalRows())[0]?.status === "denied",
      "the approval to expire",
    );
    // Nothing was answered on the computer for it.
    expect(
      d.down.filter((frame) => frame.type === "acp.permission.answer"),
    ).toEqual([]);
  }, 60_000);

  /** A turn that has asked for permission and waits, on a computer that is there. */
  const waitingForPermission = async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device);
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await d.say(agentId, threadId, "修好登录页再推送");
    await until(
      async () => (await d.card(first.runId))[0]?.status === "needs_action",
      "the card to wait for the approval",
    );
    /** The bridge has seen that the turn is over: its permission can be answered no more. */
    const expired = async () => {
      await until(() => first.state.done, "the stopped run to end");
      await d.bridge.poll();
      await until(
        async () => (await d.approvalRows())[0]?.status === "denied",
        "the approval to expire",
      );
    };
    const card = async () => {
      const [row] = await runAsTenant(hirer.id, () =>
        database
          .select({ status: tasks.status, lastError: tasks.lastError })
          .from(tasks)
          .where(eq(tasks.runRef, first.runId)),
      );
      return row;
    };
    return { hirer, d, threadId, runId: first.runId, expired, card };
  };

  test("stopped by its person while it waits for permission: the card ends as not done, and stays so", async () => {
    const { d, threadId, expired, card } = await waitingForPermission();
    await d.stop(threadId);
    await expired();
    expect(await card()).toMatchObject({ status: "failed" });
  }, 60_000);

  test("the 熊宝 account is cut while a followed card waits for permission: the card says why nobody is on it", async () => {
    const { hirer, runId, expired, card, d } = await waitingForPermission();
    await runAsTenant(hirer.id, () =>
      database
        .update(tasks)
        .set({ tracked: true, activeRunRef: runId, acceptedAt: new Date() })
        .where(eq(tasks.runRef, runId)),
    );
    await runAsTenant(hirer.id, () =>
      database.transaction((transaction) => holdCards(transaction, hirer.id)),
    );
    await d.stopTenant();
    await expired();
    // The board lets go of the request after it has expired, not with it.
    await until(
      async () => (await card())?.status === "running",
      "the card to stop waiting",
    );
    expect((await card())?.lastError).toBe(CARD_CUT_REASON);
  }, 60_000);

  test("the hirer cancels a queued turn: it never runs, its card closes; a running one is cancelled on the computer", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const script: FakeAcpScript = {
      ...SCRIPT,
      turns: [
        { steps: [{ update: chunk("在做。") }, { waitForCancel: true }] },
      ],
    };
    const d = await deployment(hirer, device, { script });
    const agentId = await hire(d, device);
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;

    // Queued while the computer is away.
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.id, device.id)),
    );
    const queued = await d.say(agentId, threadId, "排着的活");
    await until(() => queued.state.done, "the queued answer");
    const [row] = await d.turnRows(agentId);
    if (!row) throw new Error("no turn");
    expect(row.status).toBe("queued");
    // A turn that is not this employee's: 404.
    expect(
      (
        await d.call(
          "POST",
          `/agents/external/${agentId}/turns/no-such-turn/cancel`,
        )
      ).status,
    ).toBe(404);
    const cancelled = await d.call(
      "POST",
      `/agents/external/${agentId}/turns/${row.turnId}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({
      turnId: row.turnId,
      status: "cancelled",
    });
    expect((await d.turnRows(agentId))[0]?.status).toBe("cancelled");
    expect((await d.card(queued.runId))[0]?.status).toBe("failed");
    // Again: already over.
    expect(
      (
        await d.call(
          "POST",
          `/agents/external/${agentId}/turns/${row.turnId}/cancel`,
        )
      ).status,
    ).toBe(409);
    // The computer comes back: nothing of it runs.
    await d.connect();
    await d.beat();
    await d.beat();
    expect(d.down.filter((frame) => frame.type === "acp.prompt")).toEqual([]);

    // A running one: cancelled on the computer, the run says so, the card closes.
    const running = await d.say(agentId, threadId, "正在做的活");
    await until(() => texts(running.events).includes("在做。"), "the work");
    const live = (await d.turnRows(agentId)).find(
      (turn) => turn.status === "running",
    );
    if (!live) throw new Error("no running turn");
    const stopped = await d.call(
      "POST",
      `/agents/external/${agentId}/turns/${live.turnId}/cancel`,
    );
    expect(stopped.status).toBe(200);
    await until(() => running.state.done, "the run to end");
    expect(texts(running.events)).toContain("这件活已取消。");
    expect(
      d.down.some(
        (frame) => frame.type === "acp.cancel" && frame.turnId === live.turnId,
      ),
    ).toBe(true);
    await until(
      () =>
        d.computer
          .received()
          .some((message) => message.method === "session/cancel"),
      "the agent to be told",
    );
    await until(
      async () =>
        (await d.card(running.runId))[0]?.status !== "running" &&
        (await d.card(running.runId))[0]?.status !== undefined,
      "the card to close",
    );
  }, 60_000);

  test("queued while its computer was away, then the 熊宝 account was cut: that one never starts, the one asked by the original sign-in does", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [{ steps: [{ update: chunk("做完了。") }] }],
      },
    });
    const agentId = await hire(d, device);
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.id, device.id)),
    );
    const ask = async (via: "own" | "xiongbao", text: string) => {
      const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
      const said = await withWorkSignIn(hirer.id, via, () =>
        d.say(agentId, threadId, text),
      );
      await until(() => said.state.done, "the queued answer");
      return { ...said, threadId };
    };
    const bear = await ask("xiongbao", "熊宝登录派的活");
    const mail = await ask("own", "邮箱登录派的活");
    await runAsTenant(hirer.id, () =>
      database.transaction((tx) =>
        takeBackAcpTurns(tx, hirer.id, { keepOwn: true }),
      ),
    );
    const told: string[] = [];
    await createDroppedTurnNotices({
      database,
      closeCard: d.closeCard,
      tell: async ({ threadId }) => told.push(threadId) > 0,
    })(hirer.id);
    expect(told).toEqual([bear.threadId]);
    expect((await d.card(bear.runId))[0]?.status).toBe("failed");

    await d.connect();
    await d.beat();
    await until(
      async () => (await d.card(mail.runId))[0]?.status === "awaiting_review",
      "the other turn's card to close",
    );
    await d.beat();
    const prompts = d.down.filter((frame) => frame.type === "acp.prompt");
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts)).toContain("邮箱登录派的活");
    expect((await d.turnRows(agentId)).map((row) => row.status).sort()).toEqual(
      ["cancelled", "done"],
    );
  }, 60_000);

  /** A turn of this script at work on the computer, asked for with a 熊宝 sign-in. */
  const atWork = async (
    steps: FakeStep[],
    {
      fromPage,
      away = false,
      ...options
    }: {
      fromPage: boolean;
      away?: boolean;
      turnTimeoutMs?: number;
      dispatched?: boolean;
      handInMs?: number;
      beforeDone?: () => Promise<void>;
    },
  ) => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [{ steps }, { steps: [{ update: chunk("第二件做完了。") }] }],
      },
      ...options,
    });
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    // `away`: it waits in its lane, and is started once the computer is back.
    if (away) d.disconnect();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const run = await withWorkSignIn(hirer.id, "xiongbao", () =>
      d.say(agentId, threadId, "推送一下", { fromPage }),
    );
    if (away) {
      await until(() => run.state.done, "it to be queued");
      await d.connect();
      await d.beat();
      await until(
        async () =>
          ["running", "awaiting"].includes(
            (await d.turnRows(agentId))[0]?.status ?? "",
          ),
        "the queued work to start",
      );
    } else await until(() => texts(run.events).includes("在做。"), "the work");
    return { hirer, device, d, agentId, threadId, run };
  };
  /** Says nothing more until it is told to stop: only the cancel itself can end it. */
  const quiet: FakeStep[] = [
    { update: chunk("在做。") },
    { waitForCancel: true },
  ];
  /** Goes on to its end unless it is told to stop. */
  const talkingFor = (sleepMs: number): FakeStep[] => [
    { update: chunk("在做。") },
    { sleepMs },
    { update: chunk("还在做。") },
    { sleepMs },
    { update: chunk("已推送，做完了。") },
  ];
  const talking = talkingFor(400);
  /** How long the work may take, where a test waits for that. */
  const LIMIT_MS = 3_000;
  /** Still at work when the check of every second (devices/channel.ts) finds the person disabled. */
  const talkingLong = talkingFor(1_500);
  type AtWork = Awaited<ReturnType<typeof atWork>>;
  /** Every way a running turn is stopped, as index.ts carries it out. */
  const ways = {
    "its person's Stop": ({ d, threadId }: AtWork) => d.stop(threadId),
    "the 熊宝 account is cut": async ({ d, hirer }: AtWork) => {
      await runAsTenant(hirer.id, () =>
        database.transaction((tx) =>
          takeBackAcpTurns(tx, hirer.id, { keepOwn: true }),
        ),
      );
      return d.stopTenant();
    },
    "the whole account is disabled": async ({ d, hirer }: AtWork) => {
      await runAsTenant(hirer.id, () =>
        database.transaction((tx) =>
          takeBackAcpTurns(tx, hirer.id, { keepOwn: false }),
        ),
      );
      return d.stopTenant({ keepOwn: false });
    },
  };
  /** An administrator disables the person: all it does is write this, and every process finds out by itself. */
  const disable = ({ hirer }: { hirer: AgentActor }) =>
    runAsTenant("platform", () =>
      database.insert(revokedAccess).values({
        email: `${hirer.id}@example.test`,
        revokedBy: "an administrator",
      }),
    );
  const enable = ({ hirer }: { hirer: AgentActor }) =>
    runAsTenant("platform", () =>
      database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${hirer.id}@example.test`)),
    );
  /** The computer was told, once, and nothing of the turn went on or was said after it. */
  const isOver = async (
    { d, agentId, threadId, run, hirer }: AtWork,
    row: AcpTurnRow["status"] = "cancelled",
    /** Once per connection: one that comes back repeats what it had said, and is told again. */
    told = 1,
  ) => {
    await until(() => run.state.done, "the stopped run to end");
    await until(
      () => d.received().some((message) => message.method === "session/cancel"),
      "the agent to be told",
    );
    // Past the point where the script would have been done.
    await Bun.sleep(1_200);
    expect(d.down.filter((frame) => frame.type === "acp.cancel")).toHaveLength(
      told,
    );
    expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual([
      row,
    ]);
    const runs = await runAsTenant(hirer.id, () =>
      database
        .select({ id: threadRuns.id })
        .from(threadRuns)
        .where(eq(threadRuns.threadId, threadId)),
    );
    expect(runs).toEqual([{ id: run.runId }]);
    const said = JSON.stringify(await d.threadEvents(threadId));
    expect(said).toContain("在做。");
    expect(said).not.toContain("做完了");
    expect(d.announced).toEqual([]);
    expect(d.notices).toEqual([]);
    expect((await d.card(run.runId))[0]?.status).toBe("failed");
  };

  for (const [way, stop] of Object.entries(ways))
    for (const [kind, steps] of Object.entries({ quiet, talking }))
      for (const fromPage of [true, false])
        test(`${way} while the employee is at work (${kind}, ${fromPage ? "asked from the page" : "asked elsewhere"}): the computer is told, and nothing of it goes on`, async () => {
          const turn = await atWork(steps, { fromPage });
          expect(await stop(turn)).toBeTruthy();
          await isOver(turn);
        }, 60_000);

  for (const [kind, steps] of Object.entries({ quiet, talking: talkingLong }))
    for (const fromPage of [true, false])
      test(`an administrator disables the person while the employee is at work (${kind}, ${fromPage ? "asked from the page" : "asked elsewhere"}): the computer is told before its connection is closed`, async () => {
        const turn = await atWork(steps, { fromPage });
        await disable(turn);
        await isOver(turn);
        expect(turn.d.closed).toEqual(["Device access was revoked."]);
        // Whoever set it to work is told it stopped for its person, not that somebody pressed Stop.
        await expect(
          saidAll({
            runId: turn.run.runId,
            ownerUserId: turn.hirer.id,
            agentId: turn.agentId,
          }),
        ).rejects.toThrow("The headless turn was cancelled.");
      }, 60_000);

  test("a person disabled while the employee works, and restored: the computer comes back, nothing of it goes on, and the next message is done", async () => {
    const turn = await atWork(talkingLong, { fromPage: true });
    const { d, threadId, agentId } = turn;
    await disable(turn);
    await isOver(turn);
    await enable(turn);
    await d.connect();
    await d.beat();
    await d.beat();
    await isOver(turn, "cancelled", 2);
    expect(
      d.received().filter((message) => message.method === "session/cancel"),
    ).toHaveLength(1);
    const next = await d.say(agentId, threadId, "再做第二件", {
      fromPage: true,
    });
    await until(() => next.state.done, "the next answer");
    expect(texts(next.events)).toBe("第二件做完了。");
  }, 60_000);

  test("a person disabled while the employee waits for permission: the computer is told, and the approval expires once it is back", async () => {
    const turn = await atWork([{ update: chunk("在做。") }, push], {
      fromPage: true,
    });
    const { d } = turn;
    await until(
      async () => (await d.approvalRows())[0]?.status === "pending",
      "the approval",
    );
    await disable(turn);
    await isOver(turn);
    await enable(turn);
    await d.connect();
    await d.beat();
    await until(
      async () => (await d.approvalRows())[0]?.status === "denied",
      "the approval to expire",
    );
  }, 60_000);

  for (const [how, asked] of Object.entries({
    "asked from the page": { fromPage: true },
    "asked elsewhere": { fromPage: false },
    "started once its computer was back": { fromPage: true, away: true },
  }))
    test(`a second message comes in while the employee waits for permission (${how}): nothing is stopped, and both are done`, async () => {
      const { d, threadId, agentId, run } = await atWork(
        [
          { update: chunk("在做。") },
          push,
          { update: chunk("第一件做完了。") },
        ],
        asked,
      );
      await until(
        async () => (await d.approvalRows())[0]?.status === "pending",
        "the approval",
      );
      const { fromPage } = asked;
      const next = await d.say(agentId, threadId, "再做第二件", { fromPage });
      await until(() => next.state.done, "the second message to be queued");
      await Bun.sleep(300);
      const [approval] = await d.approvalRows();
      // The board says so too: it goes on, and waits for its person.
      expect((await d.card(run.runId))[0]).toMatchObject({
        status: "needs_action",
        pendingApprovalId: approval?.id,
      });
      const decided = await d.call(
        "POST",
        `/approvals/${approval?.id}/decision`,
        { decision: "allow_once" },
      );
      expect(decided.status).toBe(200);
      let said = "";
      await until(async () => {
        await d.beat();
        said = JSON.stringify(await d.threadEvents(threadId));
        return said.includes("第二件做完了。");
      }, "the second to be done");
      expect(said).toContain("第一件做完了。");
      expect(said).not.toContain("这件活已停止。");
      expect(d.down.filter(({ type }) => type === "acp.cancel")).toEqual([]);
      // What it had said when the message came in is half an answer: not told as one.
      expect(d.announced.map(({ text }) => text)).not.toContain("在做。");
      for (const { runId } of [run, next])
        await until(
          async () => (await d.card(runId))[0]?.status === "awaiting_review",
          "its card to wait for the review",
        );
    }, 60_000);

  test("messages that come in while the employee talks: not a word is lost or said twice, and its connection stays", async () => {
    const words = Array.from({ length: 120 }, (_, at) => `<${at}>`);
    const { d, threadId, agentId, run } = await atWork(
      [
        { update: chunk("在做。") },
        ...words.flatMap((word) => [{ update: chunk(word) }, { sleepMs: 5 }]),
      ],
      { fromPage: true },
    );
    for (const text of ["再做第二件", "再做第三件"]) {
      await Bun.sleep(150);
      await d.say(agentId, threadId, text, { fromPage: true, takesMs: 60 });
    }
    await until(async () => {
      await d.beat();
      const rows = await d.turnRows(agentId);
      return rows.length === 3 && rows.every(({ status }) => status === "done");
    }, "all three to be done");
    let said = "";
    await until(async () => {
      said = JSON.stringify(await d.threadEvents(threadId));
      return said.includes(words.at(-1) as string);
    }, "its last word");
    expect(
      words.map((word) => [word, said.split(word).length - 1] as const),
    ).toEqual(words.map((word) => [word, 1] as const));
    expect(d.closed).toEqual([]);
    expect((await d.card(run.runId))[0]?.status).toBe("awaiting_review");
  }, 60_000);

  for (const [how, asked] of Object.entries({
    "asked from the page": { fromPage: true },
    "started once its computer was back": { fromPage: true, away: true },
  }))
    test(`what the employee changed before a second message came in is on its card (${how})`, async () => {
      const { d, threadId, agentId, run } = await atWork(
        [
          { update: chunk("在做。") },
          { update: edit("edit-1", "src/login.ts", "a\n", "b\nc\n") },
          { sleepMs: 1_500 },
          { update: edit("edit-2", "package.json", "x\n", "z\n") },
          { update: chunk("第一件做完了。") },
        ],
        asked,
      );
      await Bun.sleep(300);
      await d.say(agentId, threadId, "再做第二件", { fromPage: true });
      expect((await d.card(run.runId))[0]?.status).toBe("running");
      await until(async () => {
        await d.beat();
        return (await d.card(run.runId))[0]?.status === "awaiting_review";
      }, "its card to wait for the review");
      expect((await d.card(run.runId))[0]?.deliverableRef).toMatchObject({
        components: [
          {
            args: {
              files: [
                { path: "src/login.ts", added: 2, removed: 1 },
                { path: "package.json", added: 1, removed: 1 },
              ],
            },
          },
        ],
      });
    }, 60_000);

  const cuts = Object.keys(ways).filter((way) => way !== "its person's Stop");
  for (const [way, stop] of Object.entries({
    ...ways,
    "it has had its time": undefined,
  }))
    for (const [how, asked] of Object.entries({
      "asked from the page": { fromPage: true },
      "started once its computer was back": { fromPage: true, away: true },
    }))
      test(`a second message came in while the employee said nothing, then ${way} (${how}): the first is stopped on the computer`, async () => {
        const turn = await atWork(quiet, {
          ...asked,
          ...(stop ? {} : { turnTimeoutMs: LIMIT_MS }),
        });
        const { d, threadId, agentId, hirer, run } = turn;
        const [first] = await d.turnRows(agentId);
        const next = await withWorkSignIn(hirer.id, "xiongbao", () =>
          d.say(agentId, threadId, "再做第二件", { fromPage: true }),
        );
        await until(() => next.state.done, "the second message to be queued");
        // A Stop needs a run to stop: the first is followed again without a word of it. A cut says so on
        // the turn itself, also in the moment before.
        const cut = cuts.includes(way);
        await until(
          async () => !stop || Boolean(await stop(turn)) || cut,
          "the first to be followed again",
          5_000,
        );
        await until(
          () => d.received().some(({ method }) => method === "session/cancel"),
          "the agent to be told",
          5_000,
        );
        await until(
          async () => (await d.card(run.runId))[0]?.status === "failed",
          "its card to close",
        );
        const second = cut ? "cancelled" : "done";
        await until(async () => {
          await d.beat();
          return (await d.turnRows(agentId)).some(
            ({ turnId, status }) =>
              turnId !== first?.turnId && status === second,
          );
        }, "the second to be over");
        expect(d.down.filter(({ type }) => type === "acp.cancel")).toHaveLength(
          1,
        );
        expect(JSON.stringify(await d.threadEvents(threadId))).toContain(
          "在做。",
        );
        expect(
          (await d.turnRows(agentId)).find(
            ({ turnId }) => turnId === first?.turnId,
          )?.status,
        ).toBeOneOf(["cancelled", "interrupted"]);
      }, 60_000);

  test("a second message comes in while the employee says nothing, and the line drops for a moment: the first goes on to its end, and says nothing twice", async () => {
    const turn = await atWork(
      [
        { update: chunk("在做。") },
        { sleepMs: 2_500 },
        { update: chunk("第一件做完了。") },
      ],
      { fromPage: true },
    );
    const { d, threadId, agentId, run } = turn;
    const next = await d.say(agentId, threadId, "再做第二件", {
      fromPage: true,
    });
    await until(() => next.state.done, "the second message to be queued");
    await Bun.sleep(600);
    d.disconnect();
    await d.connect();
    await d.beat();
    let said = "";
    await until(async () => {
      await d.beat();
      said = JSON.stringify(await d.threadEvents(threadId));
      return said.includes("第二件做完了。");
    }, "the second to be done");
    expect(said.split("在做。")).toHaveLength(2);
    expect(said.split("第一件做完了。")).toHaveLength(2);
    expect(d.down.filter(({ type }) => type === "acp.cancel")).toEqual([]);
    for (const { runId } of [run, next])
      await until(
        async () => (await d.card(runId))[0]?.status === "awaiting_review",
        "its card to wait for the review",
      );
  }, 60_000);

  test("the computer is paired again while the employee works: nothing is stopped, and the work is done once it is back", async () => {
    const turn = await atWork(
      [
        { update: chunk("在做。") },
        { sleepMs: 2_500 },
        { update: chunk("已推送，做完了。") },
      ],
      { fromPage: true },
    );
    const { d, device, hirer, run } = turn;
    device.credentialVersion = randomUUID();
    await runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ tokenHash: device.credentialVersion })
        .where(eq(registeredDevices.id, device.id)),
    );
    await until(() => d.closed.length === 1, "the old connection to close");
    await d.connect();
    await d.beat();
    await until(() => run.state.done, "the work to be done");
    expect(d.down.filter(({ type }) => type === "acp.cancel")).toEqual([]);
    expect(texts(run.events)).toBe("在做。已推送，做完了。");
  }, 60_000);

  test("stopped from the page, the conversation goes on with the next message", async () => {
    const turn = await atWork(quiet, { fromPage: true });
    const { d, threadId, agentId } = turn;
    await d.stop(threadId);
    await isOver(turn);
    const next = await d.say(agentId, threadId, "再做第二件", {
      fromPage: true,
    });
    await until(() => next.state.done, "the next answer");
    expect(texts(next.events)).toBe("第二件做完了。");
  }, 60_000);

  for (const [kind, steps] of Object.entries({ quiet, talking: talkingLong }))
    for (const [where, moved] of [
      ["the same server", false],
      ["one that was restarted meanwhile, or another one", true],
    ] as const)
      test(`stopped while the computer's line had just dropped (${kind}): told as it is back on ${where}, and nothing of it goes on`, async () => {
        const turn = await atWork(steps, { fromPage: true });
        const { d, hirer, device, threadId } = turn;
        d.disconnect();
        await d.stop(threadId);
        await until(() => turn.run.state.done, "the stopped run to end");
        const back = moved
          ? await deployment(hirer, device, { computer: d.computer })
          : d;
        await back.connect();
        await back.beat();
        await isOver({ ...turn, d: back });
      }, 60_000);

  test("stopped while the employee waits for permission and the line had just dropped: the request is over, not to be approved any more", async () => {
    const turn = await atWork([{ update: chunk("在做。") }, push], {
      fromPage: true,
    });
    const { d, threadId } = turn;
    await until(
      async () => (await d.approvalRows())[0]?.status === "pending",
      "the approval",
    );
    d.disconnect();
    await d.stop(threadId);
    await until(async () => {
      await d.bridge.poll();
      return (await d.approvalRows())[0]?.status === "denied";
    }, "the approval to expire");
  }, 60_000);

  test("stopped from the page while it waits for permission: its approval expires at once, and the computer is told", async () => {
    const turn = await atWork([{ update: chunk("在做。") }, push], {
      fromPage: true,
    });
    const { d, threadId } = turn;
    await until(
      async () => (await d.approvalRows())[0]?.status === "pending",
      "the approval",
    );
    await d.stop(threadId);
    await isOver(turn);
    expect((await d.approvalRows())[0]?.status).toBe("denied");
  }, 60_000);

  for (const [kind, steps] of Object.entries({ quiet, talking: talkingLong }))
    for (const fromPage of [true, false])
      test(`its person takes the computer away while the employee is at work (${kind}, ${fromPage ? "asked from the page" : "asked elsewhere"}): the computer is told before its connection is closed, and nothing of it goes on`, async () => {
        const { d, agentId, threadId, run } = await atWork(steps, { fromPage });
        const next = await d.say(agentId, threadId, "再做第二件", { fromPage });
        await until(() => next.state.done, "the second message to be queued");
        expect(await d.remove()).toBeTrue();
        expect(d.closed).toEqual(["Device access was revoked."]);
        await until(
          () => d.received().some(({ method }) => method === "session/cancel"),
          "the agent to be told",
          5_000,
        );
        // Past the point where the script would have been done.
        await Bun.sleep(3_500);
        expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual(
          ["cancelled", "cancelled"],
        );
        expect(d.down.filter(({ type }) => type === "acp.prompt")).toHaveLength(
          1,
        );
        const said = JSON.stringify(await d.threadEvents(threadId));
        expect(said).toContain("在做。");
        expect(said).not.toContain("做完了");
        for (const { runId } of [run, next])
          expect((await d.card(runId))[0]?.status).toBe("failed");
      }, 60_000);

  test("its person takes the computer away while the employee waits for permission: the request is over", async () => {
    const { d, run } = await atWork([{ update: chunk("在做。") }, push], {
      fromPage: true,
    });
    await until(
      async () => (await d.approvalRows())[0]?.status === "pending",
      "the approval",
    );
    await d.remove();
    await until(() => run.state.done, "the run to end");
    expect(texts(run.events)).toBe("在做。这件活已取消。");
    await until(
      async () => (await d.approvalRows())[0]?.status === "denied",
      "the request to be over",
      5_000,
    );
    await until(
      () => d.received().some(({ method }) => method === "session/cancel"),
      "the agent to be told",
      5_000,
    );
    // Written after the run has ended for whoever follows it.
    await until(
      async () => (await d.card(run.runId))[0]?.status === "failed",
      "its card to say so",
    );
  }, 60_000);

  test("its person takes the computer away while it is offline, and pairs it again: what it was at is not gone on with", async () => {
    const { d, device, hirer, agentId, threadId, run } = await atWork(
      talkingLong,
      { fromPage: true },
    );
    d.disconnect();
    expect(await d.remove()).toBeTrue();
    await until(() => run.state.done, "the run to end");
    device.credentialVersion = randomUUID();
    await runAsTenant(hirer.id, () =>
      database.insert(registeredDevices).values({
        id: device.id,
        tenantId: hirer.id,
        deviceId: device.deviceId,
        name: "电脑",
        pairedByUserId: hirer.id,
        tokenHash: device.credentialVersion,
        lastSeenAt: new Date(),
      }),
    );
    await d.connect();
    await d.beat();
    await until(
      () => d.received().some(({ method }) => method === "session/cancel"),
      "the agent to be told",
      5_000,
    );
    await d.beat();
    expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual([
      "cancelled",
    ]);
    expect(JSON.stringify(await d.threadEvents(threadId))).not.toContain(
      "做完了",
    );
    expect((await d.card(run.runId))[0]?.status).toBe("failed");
  }, 60_000);

  /** Beats until the card of this run says so: one that never does is what these tests are for. */
  const cardSays = async ({ d }: AtWork, runId: string, status: string) => {
    await until(async () => {
      await d.beat();
      return (await d.card(runId))[0]?.status === status;
    }, `the card of ${runId} to say ${status}`);
    // What it shows as changed: a plain one file by file, a followed one added up.
    const { components, diffs } = ((await d.card(runId))[0]?.deliverableRef ??
      {}) as {
      components?: { args: { files: DiffFile[] } }[];
      diffs?: { files: number; added: number; removed: number }[];
    };
    return diffs?.[0]
      ? { ...diffs[0], ref: undefined }
      : diffSummary(components?.flatMap(({ args }) => args.files) ?? []);
  };
  const changed = (path: string, id: string) => edit(id, path, "a\n", "b\nc\n");

  // The first card can settle while the second turn still writes into this thread.
  const finishBoth = async (
    { d, agentId, run }: AtWork,
    next: { state: { done: boolean } },
  ) => {
    await until(async () => {
      await d.beat();
      const rows = await d.turnRows(agentId);
      return rows.length === 2 && rows.every((row) => row.status === "done");
    }, "both turns to finish before teardown");
    await until(() => run.state.done && next.state.done, "both streams to end");
  };

  for (const dispatched of [false, true]) {
    const card = dispatched ? "a followed card" : "a plain card";
    test(`a file changed before a second message comes in is on the card (${card})`, async () => {
      const turn = await atWork(
        [
          { update: chunk("在做。") },
          { update: changed("src/login.ts", "edit-1") },
          { update: chunk("改好了，再看一遍。") },
          { sleepMs: 900 },
          { update: chunk("第一件做完了。") },
        ],
        { fromPage: true, dispatched },
      );
      const { d, agentId, threadId, run } = turn;
      await until(() => texts(run.events).includes("再看一遍"), "the edit");
      const next = await d.say(agentId, threadId, "顺便看看今天星期几", {
        fromPage: true,
      });
      const done = await cardSays(turn, run.runId, "awaiting_review");
      expect(done).toEqual({ files: 1, added: 2, removed: 1 });
      await finishBoth(turn, next);
    }, 60_000);

    test(`a change that waits for permission while a second message comes in is on the card (${card})`, async () => {
      const waiting = {
        toolCallId: "edit-1",
        kind: "edit",
        title: "Edit /etc/login.conf",
        locations: [{ path: "/etc/login.conf" }],
      };
      const turn = await atWork(
        [
          { update: chunk("在做。") },
          {
            update: {
              ...changed("/etc/login.conf", "edit-1"),
              ...waiting,
              status: "pending",
            },
          },
          { permission: { ...push.permission, toolCall: waiting } },
          {
            // What was changed was said before the question, and is not said again.
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-1",
              status: "completed",
            },
          },
          { update: chunk("第一件做完了。") },
        ],
        { fromPage: true, dispatched },
      );
      const { d, agentId, threadId, run } = turn;
      const asked = async () => (await d.approvalRows())[0];
      await until(
        async () => (await asked())?.status === "pending",
        "the approval",
      );
      const next = await d.say(agentId, threadId, "再做第二件", {
        fromPage: true,
      });
      await until(
        async () => (await d.turnRows(agentId)).length === 2,
        "the second to wait in its lane",
      );
      await d.call("POST", `/approvals/${(await asked())?.id}/decision`, {
        decision: "allow_once",
      });
      const done = await cardSays(turn, run.runId, "awaiting_review");
      expect(done).toEqual({ files: 1, added: 2, removed: 1 });
      await finishBoth(turn, next);
    }, 60_000);
  }

  for (const [how, { fromPage, dispatched }] of [
    ["from the page", { fromPage: true, dispatched: false }],
    ["elsewhere", { fromPage: false, dispatched: false }],
    ["a followed card", { fromPage: true, dispatched: true }],
  ] as const) {
    test(`a second message while the first is done and its hand-in is being settled (${how}): the first is done, with its files`, async () => {
      const turn = await atWork(
        [
          { update: chunk("在做。") },
          { update: changed("src/login.ts", "edit-1") },
          { update: chunk("第一件做完了。") },
        ],
        { fromPage, dispatched, handInMs: 400 },
      );
      const { d, agentId, threadId, run } = turn;
      await until(
        async () => (await d.turnRows(agentId))[0]?.status === "done",
        "the first to be done on the computer",
      );
      const next = await d.say(agentId, threadId, "再做第二件", { fromPage });
      // A followed card is the conversation's: the second message has none of its own.
      if (!dispatched) await cardSays(turn, next.runId, "awaiting_review");
      const done = await cardSays(turn, run.runId, "awaiting_review");
      expect(done).toEqual({ files: 1, added: 2, removed: 1 });
      await finishBoth(turn, next);
      expect(JSON.stringify(await d.threadEvents(threadId))).not.toContain(
        "已停止",
      );
    }, 60_000);

    test(`a second message in the very moment the first is written down as done (${how}): the first is done, with its files`, async () => {
      let second = async () => {};
      const turn = await atWork(
        [
          { update: chunk("在做。") },
          { update: changed("src/login.ts", "edit-1") },
          { sleepMs: 300 },
          { update: chunk("第一件做完了。") },
        ],
        { fromPage, dispatched, beforeDone: () => second() },
      );
      const { d, agentId, threadId, run } = turn;
      let runs = 0;
      let next: Awaited<ReturnType<typeof d.say>> | undefined;
      second = async () => {
        second = async () => {};
        next = await d.say(agentId, threadId, "再做第二件", { fromPage });
        runs += 1;
      };
      const done = await cardSays(turn, run.runId, "awaiting_review");
      expect(runs).toBe(1);
      expect(done).toEqual({ files: 1, added: 2, removed: 1 });
      if (!next) throw new Error("second turn did not start");
      await finishBoth(turn, next);
      expect((await d.card(run.runId))[0]?.status).toBe("awaiting_review");
      expect(d.down.some(({ type }) => type === "acp.cancel")).toBeFalse();
      const said = await stored(turn, "第一件做完了。");
      expect(said.split("第一件做完了。")).toHaveLength(2);
      expect(said).not.toContain("已停止");
    }, 60_000);
  }

  /** The conversation as it is stored, which is a moment after the run said it: once `words` are in it. */
  const stored = async ({ d, threadId }: Where, words: string) => {
    let said = "";
    await until(async () => {
      said = JSON.stringify(await d.threadEvents(threadId));
      return said.includes(words);
    }, `the conversation to say ${words}`);
    return said;
  };
  type Where = Pick<AtWork, "d" | "threadId">;

  const AWAY = "电脑现在不在线，还不知道做完没有";
  for (const [how, asked] of [
    ["asked from the page", { fromPage: true }],
    ["asked elsewhere", { fromPage: false }],
    ["a followed card", { fromPage: true, dispatched: true }],
  ] as const)
    test(`the work was done in its time, on a computer that was away and is back only after it (${how}): it counts as done`, async () => {
      const turn = await atWork(
        [
          { update: chunk("在做。") },
          { update: changed("src/login.ts", "edit-1") },
          { update: chunk("改了一处。") },
          { sleepMs: 700 },
          { update: changed("src/form.ts", "edit-2") },
          { update: chunk("第一件做完了。") },
        ],
        { ...asked, turnTimeoutMs: LIMIT_MS },
      );
      const { d, agentId, run } = turn;
      await until(() => texts(run.events).includes("改了一处"), "the edit");
      d.disconnect();
      await until(() => run.state.done, "its time to be up");
      // Not known yet, so nobody is asked to have it done again.
      expect(texts(run.events)).toContain(AWAY);
      expect(texts(run.events)).not.toContain("继续");
      expect(run.events.map(({ name }) => name)).not.toContain(
        TURN_LIMIT_EVENT,
      );
      expect((await d.turnRows(agentId))[0]?.status).toBe("running");
      // Nor does its card say that it failed.
      await Bun.sleep(300);
      expect((await d.card(run.runId))[0]?.status).toBe("running");
      await d.connect();
      const done = await cardSays(turn, run.runId, "awaiting_review");
      expect(done).toEqual({ files: 2, added: 4, removed: 2 });
      expect((await d.turnRows(agentId))[0]?.status).toBe("done");
      expect(d.down.some(({ type }) => type === "acp.cancel")).toBeFalse();
      const said = await stored(turn, "第一件做完了。");
      expect(said.split("第一件做完了。")).toHaveLength(2);
      expect(said.split("改了一处。")).toHaveLength(2);
    }, 60_000);

  /** Long enough ago that what is asked of it now waits for it. */
  const lastSeenLongAgo = (hirer: AgentActor) =>
    runAsTenant(hirer.id, () =>
      database
        .update(registeredDevices)
        .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
        .where(eq(registeredDevices.tenantId, hirer.id)),
    );

  const cardOf = (hirer: AgentActor, runId: string) =>
    runAsTenant(hirer.id, async () => {
      const [card] = await database
        .select()
        .from(tasks)
        .where(eq(tasks.runRef, runId));
      return card;
    });

  /** What became of its work, as said in another employee's conversation: it is named there. */
  const there = (why: keyof typeof LEFT_WORK) =>
    LEFT_WORK[why].replace("这件活", "交给小码的这件活");

  /** A conversation the person has with another employee: that is where work is handed over with `@`. */
  const anothers = async (hirer: AgentActor) => {
    const id = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    await runAsTenant(hirer.id, () =>
      database.insert(threads).values({ id, agentId: `${prefix}-another` }),
    );
    return id;
  };

  /** The first of its messages, handed over with `@` in another conversation, at work on the computer. */
  const handedOver = async (
    steps: FakeStep[],
    second: FakeStep[] = [{ update: chunk("第二件做完了。") }],
  ) => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [{ steps }, { steps: second }],
      },
      turnTimeoutMs: LIMIT_MS,
      dispatched: true,
    });
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    const threadId = await anothers(hirer);
    const job = await d.dispatch(agentId, threadId, "修一下登录页");
    const said = (words: string) => stored({ d, threadId }, words);
    await until(
      async () => (await d.turnRows(agentId))[0]?.status === "running",
      "the work",
    );
    const events = () =>
      runAsTenant(hirer.id, async () => {
        const [card] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.runRef, job.runId));
        const lines = await listTaskEvents(database, {
          tenantId: hirer.id,
          taskId: card?.id ?? "",
        });
        return lines.map(({ kind }) => kind);
      });
    return { hirer, device, d, agentId, threadId, ...job, said, events };
  };

  test("handed over with @, done in its time on a computer that was away and is back only after it: it counts as done", async () => {
    const job = await handedOver([
      { update: chunk("在做。") },
      { sleepMs: 700 },
      { update: changed("src/login.ts", "edit-1") },
      { update: chunk("第一件做完了。") },
    ]);
    const { d, agentId } = job;
    await Bun.sleep(300);
    d.disconnect();
    await job.ran;
    await job.said(AWAY);
    expect((await d.turnRows(agentId))[0]?.status).toBe("running");
    // Not known yet: nobody is told that it failed, on the roster or on the card.
    expect(job.roster).toEqual([]);
    expect(await job.events()).not.toContain("run_failed");
    await d.connect();
    const done = await cardSays({ d } as AtWork, job.runId, "awaiting_review");
    expect(done).toEqual({ files: 1, added: 2, removed: 1 });
    expect((await d.turnRows(agentId))[0]?.status).toBe("done");
    expect(d.down.some(({ type }) => type === "acp.cancel")).toBeFalse();
    const said = await job.said("第一件做完了。");
    expect(said.split("第一件做完了。")).toHaveLength(2);
    expect(d.announced.map(({ text }) => text).join()).toContain("做完了");
  }, 60_000);

  for (const why of ["removed", "lost"] as const) {
    const how =
      why === "removed"
        ? "the computer is then taken away"
        : "the computer is back after a restart, without it";
    test(`handed over with @, its time up while its computer is away, and ${how}: the card and the conversation say that it stopped`, async () => {
      const job = await handedOver(talkingFor(6_000));
      const { d, agentId } = job;
      d.disconnect();
      await job.ran;
      await job.said(AWAY);
      expect(await job.events()).not.toContain("run_failed");
      if (why === "removed") expect(await d.remove()).toBeTrue();
      else await d.connect({ restarted: true });
      const said = await job.said(there(why));
      expect(said.split(there(why))).toHaveLength(2);
      await until(
        async () => (await job.events()).includes("run_failed"),
        "the card to say so",
      );
      expect(await cardOf(job.hirer, job.runId)).toMatchObject({
        lastError: LEFT_WORK[why],
        activeRunRef: null,
      });
      expect((await d.card(job.runId))[0]?.status).not.toBe("awaiting_review");
      expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual([
        why === "removed" ? "cancelled" : "interrupted",
      ]);
    }, 60_000);

    test(`asked in its own conversation, its time up while its computer is away, and ${how}: said there, and its card is closed`, async () => {
      const { d, run, threadId } = await atWork(talkingFor(6_000), {
        fromPage: true,
        turnTimeoutMs: LIMIT_MS,
      });
      d.disconnect();
      await until(() => run.state.done, "its time to be up");
      expect((await d.card(run.runId))[0]?.status).toBe("running");
      if (why === "removed") await d.remove();
      else await d.connect({ restarted: true });
      await stored({ d, threadId }, LEFT_WORK[why]);
      await until(
        async () => (await d.card(run.runId))[0]?.status === "failed",
        "its card to close",
      );
    }, 60_000);
  }

  test("handed over with @ while its computer is away, which is then taken away: the card and the conversation say that it never began", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, { dispatched: true });
    const agentId = await hire(d, device);
    await lastSeenLongAgo(hirer);
    const threadId = await anothers(hirer);
    const job = await d.dispatch(agentId, threadId, "修一下登录页");
    await job.ran;
    await d.remove();
    await stored({ d, threadId }, NOT_BEGUN);
    expect((await d.turnRows(agentId))[0]?.status).toBe("cancelled");
    expect(await cardOf(hirer, job.runId)).toMatchObject({
      tracked: true,
      lastError: TURN_OF_REMOVED_COMPUTER,
    });
  }, 60_000);

  test("the employee the conversation is with answers there for a while, and the work given to another with @ goes on: its computer stays connected, and not a word of it is lost", async () => {
    const words = Array.from({ length: 40 }, (_, at) => `<${at}>`);
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [
          {
            steps: [
              { update: chunk("在做。") },
              ...words.flatMap((word) => [
                { update: chunk(word) },
                { sleepMs: 50 },
              ]),
            ],
          },
        ],
      },
      dispatched: true,
    });
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    const threadId = await anothers(hirer);
    await d.dispatch(agentId, threadId, "修一下登录页");
    await until(
      async () => (await d.turnRows(agentId))[0]?.status === "running",
      "the work",
    );
    const isDone = d.answersThere(threadId);
    // Longer than a frame waits for the conversation, and than the work takes.
    await Bun.sleep(3_500);
    await d.beat();
    expect(d.closed).toEqual([]);
    await isDone();
    await until(async () => {
      await d.beat();
      return (await d.turnRows(agentId))[0]?.status === "done";
    }, "the work to be over");
    const said = await stored({ d, threadId }, words.at(-1) as string);
    expect(
      words.map((word) => [word, said.split(word).length - 1] as const),
    ).toEqual(words.map((word) => [word, 1] as const));
    expect(words.map((word) => said.indexOf(word))).toEqual(
      words.map((word) => said.indexOf(word)).sort((a, b) => a - b),
    );
    expect(d.closed).toEqual([]);
    expect(d.down.filter(({ type }) => type === "acp.prompt")).toHaveLength(1);
    expect(d.down.some(({ type }) => type === "acp.cancel")).toBeFalse();
  }, 60_000);

  const FIXED = "登录页修好了。";
  const LEAVES_ASK_MODE: FakeStep = {
    permission: {
      toolCall: {
        toolCallId: "mode-1",
        kind: "switch_mode",
        title: "全自动模式",
        rawInput: {},
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  };
  const whileAnotherAnswers: [
    what: string,
    steps: FakeStep[],
    then: "pause" | "dismiss" | undefined,
    said: string,
    card: object,
  ][] = [
    [
      "done, and paused before that one is finished: its answer comes",
      [
        { update: edit("edit-1", "src/login.ts", "a\n", "b\nc\n") },
        { update: chunk(FIXED) },
      ],
      "pause",
      FIXED,
      { status: "awaiting_review", lastError: null },
    ],
    [
      "paused while it is at it: it says that it is not done, and why",
      talkingFor(4_000),
      "pause",
      there("paused"),
      { lastError: LEFT_WORK.paused },
    ],
    [
      "dismissed while it is at it: it says that it stopped, and why",
      talkingFor(4_000),
      "dismiss",
      there("left"),
      { lastError: LEFT_WORK.left },
    ],
    [
      "it wants what the rules refuse: what was refused is said",
      [LEAVES_ASK_MODE, { update: chunk("换好了。") }],
      undefined,
      "已拒绝。",
      { lastError: null },
    ],
  ];
  for (const [what, steps, then, said, card] of whileAnotherAnswers)
    test(`given with @ where another employee is answering just then: ${what}`, async () => {
      const hirer = await person();
      const device = await computer(hirer);
      const d = await deployment(hirer, device, {
        script: {
          ...SCRIPT,
          turns: [
            {
              steps: [{ update: chunk("在做。") }, { sleepMs: 500 }, ...steps],
            },
          ],
        },
        dispatched: true,
      });
      const agentId = await hire(d, device);
      await d.connect();
      await d.beat();
      const threadId = await anothers(hirer);
      const job = await d.dispatch(agentId, threadId, "修一下登录页");
      await until(
        async () => (await d.turnRows(agentId))[0]?.status === "running",
        "the work",
      );
      const isDone = d.answersThere(threadId);
      // Longer than a frame waits for the conversation.
      await Bun.sleep(2_500);
      await d.beat();
      if (then === "pause")
        await runAsTenant(hirer.id, () =>
          createBotLifecycleStore(
            database,
            undefined,
            endWorkUnderWay(database, d.relay),
          ).pause(hirer.id, agentId),
        );
      if (then === "dismiss")
        await runAsTenant(hirer.id, () => profiles.softDelete(hirer, agentId));
      expect(JSON.stringify(await d.threadEvents(threadId))).not.toContain(
        said,
      );
      await isDone();
      expect(
        (await stored({ d, threadId }, said)).split(said).length,
      ).toBeGreaterThan(1);
      await until(
        async () => (await cardOf(hirer, job.runId))?.activeRunRef === null,
        "its round to be over",
      );
      expect(await cardOf(hirer, job.runId)).toMatchObject(card);
      expect(d.closed).toEqual([]);
    }, 60_000);

  test("given with @, it ends in an error, and the other employee is written to in that very moment: said there, and its card says so", async () => {
    let second = async () => {};
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [{ steps: [{ update: chunk("在做。") }, { sleepMs: 60_000 }] }],
      },
      dispatched: true,
      beforeDone: () => second(),
    });
    const agentId = await hire(d, device);
    await d.connect();
    await d.beat();
    const threadId = await anothers(hirer);
    const job = await d.dispatch(agentId, threadId, "修一下登录页");
    await until(
      async () => (await d.turnRows(agentId))[0]?.status === "running",
      "the work",
    );
    let isDone: (() => Promise<void>) | undefined;
    second = async () => {
      second = async () => {};
      isDone = d.answersThere(threadId);
      await Bun.sleep(300);
    };
    const [turn] = await d.turnRows(agentId);
    d.relay.fromRunner(d.target, {
      type: "acp.turn.end",
      agentId,
      threadId,
      turnId: turn?.turnId,
      stopReason: "error",
      interrupted: false,
    });
    await until(() => isDone !== undefined, "the second message");
    await isDone?.();
    await stored({ d, threadId }, there("failed"));
    expect(await cardOf(hirer, job.runId)).toMatchObject({
      activeRunRef: null,
      lastError: LEFT_WORK.failed,
    });
  }, 60_000);

  test("the line drops, and the computer reaches another server while the first one's run goes on: it is sent back there, and every word comes once", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const first = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [
          {
            steps: [
              { update: chunk("在做。") },
              { sleepMs: 1_000 },
              { update: chunk("登录页修好了。") },
            ],
          },
        ],
      },
    });
    const agentId = await hire(first, device);
    await first.connect();
    await first.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const run = await first.say(agentId, threadId, "修一下登录页", {
      fromPage: true,
    });
    await until(() => texts(run.events).includes("在做。"), "the work");
    first.disconnect();
    const second = await deployment(hirer, device, {
      computer: first.computer,
      upForAWhile: true,
    });
    await second.connect();
    await second.beat();
    expect(second.closed).toHaveLength(1);
    await first.connect();
    await until(async () => {
      await first.beat();
      return (await first.turnRows(agentId))[0]?.status === "done";
    }, "the work to be over");
    await until(() => run.state.done, "its run to be over");
    for (const word of ["在做。", "登录页修好了。"])
      expect(texts(run.events).split(word)).toHaveLength(2);
    expect(first.closed).toEqual([]);
  }, 60_000);

  const NEVER = there("gone");
  for (const busy of [false, true])
    test(`given with @ to an employee that is dismissed before its computer is back (the conversation in use then: ${busy}): said there once, and its card says so`, async () => {
      const hirer = await person();
      const device = await computer(hirer);
      const d = await deployment(hirer, device, { dispatched: true });
      const agentId = await hire(d, device);
      await lastSeenLongAgo(hirer);
      const threadId = await anothers(hirer);
      const job = await d.dispatch(agentId, threadId, "修一下登录页");
      await job.ran;
      await runAsTenant(hirer.id, () => profiles.softDelete(hirer, agentId));
      const isDone = busy ? d.answersThere(threadId) : undefined;
      await d.connect();
      await d.beat();
      await until(
        async () => (await d.turnRows(agentId))[0]?.status === "cancelled",
        "it to be dropped",
      );
      if (isDone) {
        await Bun.sleep(300);
        expect(JSON.stringify(await d.threadEvents(threadId))).not.toContain(
          NEVER,
        );
        await isDone();
      }
      const said = await stored({ d, threadId }, NEVER);
      expect(said.split(NEVER)).toHaveLength(2);
      await until(
        async () => Boolean((await cardOf(hirer, job.runId))?.lastError),
        "its card to be told",
      );
      expect(await cardOf(hirer, job.runId)).toMatchObject({
        tracked: true,
        activeRunRef: null,
        lastError: LEFT_WORK.gone,
      });
      expect(d.down.filter(({ type }) => type === "acp.prompt")).toEqual([]);
    }, 60_000);

  for (const away of [false, true])
    test(`paused while it is at the work its person asked for in its own conversation (that had waited for the computer: ${away}): stopped on the computer, and not handed in`, async () => {
      const { d, hirer, agentId, run } = await atWork(talkingFor(6_000), {
        fromPage: true,
        away,
      });
      await runAsTenant(hirer.id, () =>
        createBotLifecycleStore(
          database,
          undefined,
          endWorkUnderWay(database, d.relay),
        ).pause(hirer.id, agentId),
      );
      await until(
        () => d.received().some(({ method }) => method === "session/cancel"),
        "the agent to be told",
      );
      expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual([
        "cancelled",
      ]);
      await until(
        async () => (await d.card(run.runId))[0]?.status !== "running",
        "its card to be over",
      );
      expect((await d.card(run.runId))[0]?.status).not.toBe("awaiting_review");
      // Nor is it handed to the computer again.
      await d.beat();
      expect(d.down.filter(({ type }) => type === "acp.prompt")).toHaveLength(
        1,
      );
    }, 60_000);

  for (const how of ["with @", "in its own conversation"] as const)
    test(`asked ${how}, and the conversation is deleted before its computer is back: it is not begun, and its card says so`, async () => {
      const hirer = await person();
      const device = await computer(hirer);
      const given = how === "with @";
      const d = await deployment(hirer, device, { dispatched: given });
      const agentId = await hire(d, device);
      await lastSeenLongAgo(hirer);
      const threadId = given
        ? await anothers(hirer)
        : `${prefix}-thread-${randomUUID().slice(0, 8)}`;
      const job = given
        ? await d.dispatch(agentId, threadId, "修一下登录页")
        : await d.say(agentId, threadId, "修一下登录页");
      if ("ran" in job) await job.ran;
      else await until(() => job.state.done, "it to wait");
      await runAsTenant(hirer.id, async () => {
        const channelId = `${threadId}-channel`;
        await database.insert(channels).values({
          id: channelId,
          name: "删掉的对话",
          description: "",
          deletedAt: new Date(),
        });
        await database
          .insert(intelligenceChannelMappings)
          .values({ userId: hirer.id, channelId, threadId });
      });
      await d.connect();
      await d.beat();
      await until(
        async () => (await d.turnRows(agentId))[0]?.status === "cancelled",
        "it to be dropped",
      );
      await until(async () => {
        const card = await cardOf(hirer, job.runId);
        return given ? Boolean(card?.lastError) : card?.status === "failed";
      }, "its card to be told");
      expect(await cardOf(hirer, job.runId)).toMatchObject(
        given
          ? { lastError: LEFT_WORK.gone, activeRunRef: null }
          : { status: "failed" },
      );
      expect(d.down.filter(({ type }) => type === "acp.prompt")).toEqual([]);
    }, 60_000);

  for (const why of ["removed", "lost"] as const)
    test(`asked for more in the group, on the same card, its time up while its computer is away, and it is ${why}: the card says that it stopped`, async () => {
      const job = await handedOver(
        [
          { update: chunk("在做。") },
          { sleepMs: 400 },
          { update: chunk("第一件先到这里。") },
        ],
        talkingFor(6_000),
      );
      const { d, hirer, agentId, threadId, runId } = job;
      await job.ran;
      await until(
        async () => (await cardOf(hirer, runId))?.activeRunRef === null,
        "its first round to be over",
      );
      await createAcpGroupTurn({
        turns: d.turns,
        relay: d.relay,
        channel: { isReachable: () => true },
        employeeFor: (id) =>
          runAsTenant(hirer.id, () => loadDeviceAcpEmployee(database, id)),
      })({
        agentId,
        threadId,
        instruction: "再改一下",
        runId: `${prefix}-group-${randomUUID().slice(0, 8)}`,
      });
      await until(
        async () => (await cardOf(hirer, runId))?.activeRunRef !== null,
        "its second round",
      );
      await until(
        async () =>
          (await d.turnRows(agentId)).some(
            ({ status }) => status === "running",
          ),
        "the work",
      );
      d.disconnect();
      await job.said(AWAY);
      if (why === "removed") await d.remove();
      else await d.connect({ restarted: true });
      await job.said(there(why));
      await until(
        async () => (await cardOf(hirer, runId))?.lastError === LEFT_WORK[why],
        "the card to say so",
      );
      expect((await cardOf(hirer, runId))?.activeRunRef).toBeNull();
    }, 60_000);

  test("its computer is back after a restart, without it, and so is the server: the round the gone server left on its card is over too", async () => {
    const { d, hirer, device, agentId, runId, events } = await handedOver(
      talkingFor(6_000),
    );
    d.disconnect();
    const after = await deployment(hirer, device, {
      computer: d.computer,
      dispatched: true,
    });
    await after.connect({ restarted: true });
    await until(
      async () => (await events()).includes("run_failed"),
      "the card to say so",
    );
    expect((await after.turnRows(agentId))[0]?.status).toBe("interrupted");
    expect(await cardOf(hirer, runId)).toMatchObject({
      lastError: LEFT_WORK.lost,
      activeRunRef: null,
    });
  }, 60_000);

  test("its time is up while its computer is away, and its person cancels it: its card has no round on any more, and nothing is said to have failed", async () => {
    const job = await handedOver(talkingFor(6_000));
    const { d, hirer, agentId, threadId, runId } = job;
    d.disconnect();
    await job.ran;
    await job.said(AWAY);
    expect((await cardOf(hirer, runId))?.activeRunRef).not.toBeNull();
    const [turn] = await d.turnRows(agentId);
    const cancelled = await d.call(
      "POST",
      `/agents/external/${agentId}/turns/${turn?.turnId}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    await until(
      async () => (await cardOf(hirer, runId))?.activeRunRef === null,
      "its round to be over",
    );
    expect(await cardOf(hirer, runId)).toMatchObject({ lastError: null });
    expect(await job.events()).not.toContain("run_failed");
    // Taken away after that, it is no longer at anything.
    await d.remove();
    await Bun.sleep(200);
    expect(await cardOf(hirer, runId)).toMatchObject({ lastError: null });
    const shown = JSON.stringify(await d.threadEvents(threadId));
    for (const said of [LEFT_WORK.removed, there("removed")])
      expect(shown).not.toContain(said);
  }, 60_000);

  test("handed in, and something more asked while its computer is away, which is then taken away: said there, and not on the card that waits for its person", async () => {
    const job = await handedOver([
      { update: chunk("在做。") },
      { sleepMs: 400 },
      { update: changed("src/login.ts", "edit-1") },
      { update: chunk("第一件做完了。") },
    ]);
    const { d, hirer, agentId, threadId, runId } = job;
    await job.ran;
    await until(
      async () => (await cardOf(hirer, runId))?.status === "awaiting_review",
      "it to be handed in",
    );
    d.disconnect();
    await lastSeenLongAgo(hirer);
    const more = await d.say(agentId, threadId, "谢谢，顺便改一下说明", {
      fromPage: true,
    });
    await until(() => more.state.done, "it to wait");
    await d.remove();
    await job.said(NOT_BEGUN);
    await Bun.sleep(200);
    expect(await cardOf(hirer, runId)).toMatchObject({
      status: "awaiting_review",
      lastError: null,
    });
    expect(await job.events()).not.toContain("run_failed");
  }, 60_000);

  /** Each waits behind what the computer was given before. */
  const askedForMore = async (
    { d, agentId, threadId }: Awaited<ReturnType<typeof handedOver>>,
    ...words: string[]
  ) => {
    for (const text of words) {
      const more = await d.say(agentId, threadId, text, { fromPage: true });
      await until(() => more.state.done, `${text} to wait`);
    }
    expect(
      (await d.turnRows(agentId)).filter(({ status }) => status === "queued"),
    ).toHaveLength(words.length);
  };
  const NOT_BEGUN = "还没开始";
  /** Something was done on it: only what was asked later never began, not the work on the card. */
  const toBeChecked = async ({
    hirer,
    runId,
    said,
  }: Awaited<ReturnType<typeof handedOver>>) => {
    // Of what was asked later, in the conversation.
    await said(NOT_BEGUN);
    const card = await cardOf(hirer, runId);
    expect(card).toMatchObject({ status: "running", activeRunRef: null });
    expect(card?.lastError).toContain("请先核对");
    expect(card?.lastError).not.toContain(NOT_BEGUN);
  };

  test("left half done by a computer that is away, more asked twice, and the computer taken away: the card says to check, not that it never began", async () => {
    const job = await handedOver([
      { update: chunk("在做。") },
      { update: changed("src/login.ts", "edit-1") },
      { update: chunk("改了一处。") },
      { sleepMs: 6_000 },
      { update: chunk("做完了。") },
    ]);
    job.d.disconnect();
    await job.ran;
    await job.said(AWAY);
    await lastSeenLongAgo(job.hirer);
    await askedForMore(job, "顺便把按钮改成蓝色", "再把标题加粗");
    await job.d.remove();
    await toBeChecked(job);
  }, 60_000);

  test("at work, more asked three times, and its computer taken away: the card says to check, not that it never began", async () => {
    const job = await handedOver(talkingFor(6_000));
    await askedForMore(job, "把按钮改成蓝色", "再把标题加粗", "页脚也改一下");
    await job.d.remove();
    await until(
      async () => (await cardOf(job.hirer, job.runId))?.activeRunRef === null,
      "its round to be over",
    );
    await toBeChecked(job);
  }, 60_000);

  for (const [how, steps] of [
    ["answered without handing anything in", [chunk("等你说颜色再继续。")]],
    [
      "handed in and sent back",
      [changed("src/login.ts", "edit-1"), chunk("第一件做完了。")],
    ],
  ] as const)
    test(`${how}, more asked while its computer is away, which is then taken away: the card says to check, not that it never began`, async () => {
      const job = await handedOver([
        { update: chunk("在做。") },
        { sleepMs: 400 },
        ...steps.map((update) => ({ update })),
      ]);
      const { d, hirer, runId } = job;
      await job.ran;
      await until(
        async () => (await cardOf(hirer, runId))?.activeRunRef === null,
        "its first round to be over",
      );
      const card = await cardOf(hirer, runId);
      const handedIn = how === "handed in and sent back";
      expect(card?.status).toBe(handedIn ? "awaiting_review" : "running");
      if (handedIn)
        await createDelivery(database).returnTask(hirer.id, card?.id ?? "", {
          actor: `user:${hirer.id}`,
          reason: "颜色不对",
        });
      d.disconnect();
      await lastSeenLongAgo(hirer);
      await askedForMore(job, "用蓝色，继续");
      await d.remove();
      await toBeChecked(job);
    }, 60_000);

  test("never begun, however much was asked for, and its computer taken away: the card says so", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const d = await deployment(hirer, device, { dispatched: true });
    const agentId = await hire(d, device);
    await lastSeenLongAgo(hirer);
    const threadId = await anothers(hirer);
    const job = await d.dispatch(agentId, threadId, "修一下登录页");
    await job.ran;
    for (const text of ["顺便把按钮改成蓝色", "再把标题加粗"]) {
      const more = await d.say(agentId, threadId, text, { fromPage: true });
      await until(() => more.state.done, `${text} to wait`);
    }
    await d.remove();
    const card = await cardOf(hirer, job.runId);
    expect(card?.lastError).toContain(NOT_BEGUN);
    expect(card?.lastError).toContain("重新交代");
  }, 60_000);

  for (const now of ["another round is on", "somebody else has"] as const)
    test(`work whose card ${now} by the time its computer is taken away: that one is left alone`, async () => {
      const job = await handedOver(talkingFor(6_000));
      const { d, hirer, threadId } = job;
      d.disconnect();
      await job.ran;
      await job.said(AWAY);
      const round = `${prefix}-run-${randomUUID().slice(0, 8)}`;
      await runAsTenant(hirer.id, async () => {
        await database
          .insert(threadRuns)
          .values({ id: round, threadId, agentId: "x", eventCount: 1 });
        await database
          .insert(threadRunLiveness)
          .values({ runId: round, status: "running" });
        await database
          .update(tasks)
          .set({
            activeRunRef: round,
            ...(now === "somebody else has" ? { executorAgentId: "x" } : {}),
          })
          .where(eq(tasks.runRef, job.runId));
      });
      await d.remove();
      expect(await cardOf(hirer, job.runId)).toMatchObject({
        activeRunRef: round,
        lastError: now === "somebody else has" ? null : LEFT_WORK.removed,
      });
      // Said once the conversation is free.
      await Bun.sleep(200);
      const shown = JSON.stringify(await d.threadEvents(threadId));
      for (const said of [LEFT_WORK.removed, there("removed")])
        expect(shown).not.toContain(said);
      await runAsTenant(hirer.id, () =>
        database
          .update(threadRunLiveness)
          .set({ status: "finished" })
          .where(eq(threadRunLiveness.runId, round)),
      );
      await job.said(there("removed"));
    }, 60_000);

  test("handed over with @, and it has had its time: stopped on the computer too, and said why", async () => {
    const job = await handedOver(talkingFor(6_000));
    const { d, agentId } = job;
    await job.ran;
    await until(
      () => d.received().some(({ method }) => method === "session/cancel"),
      "the agent to be told",
    );
    expect(await job.said("我先停在这里")).not.toContain("已停止");
    expect(job.roster.join()).toContain("没有完成这次任务");
    expect((await d.turnRows(agentId))[0]?.status).toBe("cancelled");
    expect(await job.events()).toContain("run_failed");
  }, 60_000);

  test("handed over with @, and the person writes while it is at work: it is not said to have failed, and its answer comes", async () => {
    const job = await handedOver([
      { update: chunk("在做。") },
      { sleepMs: 900 },
      { update: changed("src/login.ts", "edit-1") },
      { update: chunk("第一件做完了。") },
    ]);
    const { d, agentId, threadId } = job;
    await d.say(agentId, threadId, "今天星期几", { fromPage: true });
    await job.ran;
    const done = await cardSays({ d } as AtWork, job.runId, "awaiting_review");
    expect(done).toEqual({ files: 1, added: 2, removed: 1 });
    expect(job.roster).toEqual([]);
    expect(d.announced.map(({ text }) => text).join()).toContain(
      "第一件做完了",
    );
  }, 60_000);

  test("its time is up while its computer is away, and it is still at it when the computer is back: stopped there", async () => {
    const { d, run, ...where } = await atWork(talkingFor(5_000), {
      fromPage: true,
      turnTimeoutMs: LIMIT_MS,
    });
    d.disconnect();
    await until(() => run.state.done, "its time to be up");
    expect(texts(run.events)).toContain(AWAY);
    await d.connect();
    await d.beat();
    await hadItsTime(d, { ...where, runId: run.runId });
  }, 60_000);

  test("messages that come in as its time is nearly up do not put it off", async () => {
    const turn = await atWork(quiet, {
      fromPage: true,
      turnTimeoutMs: LIMIT_MS,
    });
    const { d, hirer, agentId, threadId } = turn;
    const [row] = await runAsTenant(hirer.id, () =>
      database
        .select({ prompt: acpTurns.prompt })
        .from(acpTurns)
        .where(eq(acpTurns.agentId, agentId)),
    );
    const since = row ? (acpPromptOf(row).claimedAt ?? 0) : 0;
    expect(since).toBeGreaterThan(0);
    await Bun.sleep(since + LIMIT_MS - 500 - Date.now());
    await d.say(agentId, threadId, "再做第二件", { fromPage: true });
    await until(
      () => d.received().some(({ method }) => method === "session/cancel"),
      "the agent to be told",
    );
    // Another `LIMIT_MS` from the message on, it would be.
    expect(Date.now() - since).toBeLessThan(LIMIT_MS + 1_500);
  }, 60_000);

  /** It is at work well before `LIMIT_MS`, and would be done well after it. */
  const tooLong = talkingFor(2_500);
  /** Stopped on the computer too, said so in the conversation, and the next message goes on. */
  const hadItsTime = async (
    d: AtWork["d"],
    {
      agentId,
      threadId,
      runId,
    }: { agentId: string; threadId: string; runId: string },
  ) => {
    await until(
      () => d.received().some(({ method }) => method === "session/cancel"),
      "the agent to be told",
    );
    await until(
      async () => (await d.card(runId))[0]?.status === "failed",
      "its card to close",
    );
    // Past the point where the script would have been done.
    await Bun.sleep(3_000);
    expect((await d.turnRows(agentId)).map(({ status }) => status)).toEqual([
      "cancelled",
    ]);
    const said = JSON.stringify(await d.threadEvents(threadId));
    expect(said).toContain("我先停在这里");
    expect(said).toContain(TURN_LIMIT_EVENT);
    expect(said).not.toContain("做完了");
    const next = await d.say(agentId, threadId, "继续");
    await until(() => next.state.done, "the next answer");
    expect(texts(next.events)).toBe("第二件做完了。");
  };

  const timeUp = { kind: "limit", reason: "time" };
  for (const [how, steps, asked, notices, approvals] of [
    ["asked from the page", tooLong, { fromPage: true }, [timeUp], []],
    ["asked elsewhere", tooLong, { fromPage: false }, [], []],
    ["started late", tooLong, { fromPage: true, away: true }, [], []],
    [
      "waiting for permission",
      [{ update: chunk("在做。") }, push],
      { fromPage: true },
      [timeUp],
      ["denied"],
    ],
  ] as const)
    test(`the work has had its time (${how}): it is stopped on the computer too, and the next message goes on`, async () => {
      const { d, run, ...where } = await atWork([...steps], {
        ...asked,
        turnTimeoutMs: LIMIT_MS,
      });
      await hadItsTime(d, { ...where, runId: run.runId });
      expect((await d.approvalRows()).map(({ status }) => status)).toEqual([
        ...approvals,
      ]);
      // The next message, done in its time, may have one of its own.
      expect(d.notices.slice(0, notices.length)).toMatchObject([...notices]);
      expect(
        d.notices.filter((end) => (end as { kind: string }).kind === "limit"),
      ).toHaveLength(notices.length);
    }, 60_000);

  test("the server restarts while the work goes on: whoever follows it again stops it when it has had its time", async () => {
    const hirer = await person();
    const device = await computer(hirer);
    const before = await deployment(hirer, device, {
      script: {
        ...SCRIPT,
        turns: [
          { steps: tooLong },
          { steps: [{ update: chunk("第二件做完了。") }] },
        ],
      },
    });
    const agentId = await hire(before, device);
    await before.connect();
    await before.beat();
    const threadId = `${prefix}-thread-${randomUUID().slice(0, 8)}`;
    const first = await before.sayDirect(agentId, threadId, "推送一下");
    await until(() => texts(first.events).includes("在做。"), "the work");
    before.disconnect();
    first.subscription.unsubscribe();
    before.bridge.dispose();
    const after = await deployment(hirer, device, {
      computer: before.computer,
      turnTimeoutMs: LIMIT_MS,
    });
    await after.connect();
    await after.beat();
    await hadItsTime(after, { agentId, threadId, runId: first.runId });
    expect(after.announced[0]?.text).toContain("我先停在这里");
  }, 60_000);
});
