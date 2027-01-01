import { afterAll, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { RunAssertion } from "../src/agents/callback-token";
import { createHandoffDesk } from "../src/agents/handoff";
import { createCoordinationTools } from "../src/agents/handoff-tool";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { switchedOffBy } from "../src/agents/run-mode";
import { createApprovedActionExecutor } from "../src/approvals/execute";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { isApprovalRecheck } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { createServerApprovalService } from "../src/approvals/wiring";
import { type AuditInitiator, PERSON_INITIATOR } from "../src/audit";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
} from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  channels,
  intelligenceChannelMappings,
  registeredDevices,
  tasks,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import { createDeviceQueue, giveUpWaiting } from "../src/devices/queue";
import { createDeviceSelector } from "../src/devices/selection";
import { createDeviceStore } from "../src/devices/store";
import { createHostAccessBroker } from "../src/host-access/broker";
import { hostAccessTools } from "../src/host-access/tools";
import { createDelivery } from "../src/tasks/delivery";
import { runAsTenant } from "../src/tenant/context";
import {
  computerChangedSince,
  writeTakenBack,
} from "../src/threads/called-off";
import type { WorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * An action the person approved, and then took back before its turn came. The approval was on record as
 * theirs, so it was carried out all the same: with the employee paused, the task cancelled or given to
 * somebody else, and on a computer that only came online hours later. The real gate, the real sweep and
 * PostgreSQL; the computer only writes down what it was sent.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const delivery = createDelivery(database);
configureBotLifecycle({ database });
const suite = randomUUID().slice(0, 8);
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
const decided: string[] = [];
afterAll(async () => {
  resetBotLifecycleForTests();
  // The sweep here is handed its item, so the ones the approvals queued are still there.
  await runAsTenant("platform", () =>
    database
      .delete(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          inArray(workItems.key, decided),
        ),
      ),
  );
  await database.$client.end({ timeout: 5 });
});
const approvals = createServerApprovalService({
  storedApprovals: createApprovalStore(database),
  config: { keyEncryptionKey: Buffer.alloc(32, 7).toString("base64") },
  database,
  settlement: "database",
  sourceForCoordinationRun: async () => null,
} as unknown as Parameters<typeof createServerApprovalService>[0]);
const ROUTINE = { kind: "routine", id: "routine_nightly" } as const;
const COMMAND = "Remove-Item -Recurse -Force C:\\old-project";

/**
 * `queued`: false where employees do not work on their owner's computer: then nothing is left waiting for one.
 * `shared`: the employee is a colleague's, and works on that colleague's computer for whoever asks it.
 */
/** `waits`: what is sent to a computer may wait there for its turn, and otherwise goes straight to it. */
async function world(
  name: string,
  queued = true,
  shared = false,
  waits = true,
) {
  const tenant = `apback-${name}-${suite}`;
  const owner = shared ? `${tenant}-owner` : tenant;
  const botId = `${tenant}-bot`;
  const threadId = randomUUID();
  const channelId = `${tenant}-chat`;
  const as = <T>(run: () => Promise<T>) => runAsTenant(tenant, run);
  for (const person of new Set([owner, tenant]))
    await runAsTenant(person, async () => {
      await database
        .insert(users)
        .values({ id: person, email: `${person}@example.test`, name: "Owner" });
      if (person === owner)
        await database.insert(agents).values({
          id: botId,
          name: "员工",
          type: "built_in",
          configuration: {},
        });
      await database.insert(registeredDevices).values(
        ["old", "new"].map((deviceId) => ({
          deviceId: person === owner ? deviceId : `own-${deviceId}`,
          name: deviceId,
          pairedByUserId: person,
          tokenHash: `${person}-${deviceId}`,
        })),
      );
    });
  const taskId = await as(async () => {
    await database
      .insert(threads)
      .values({ id: threadId, agentId: botId, messagesSnapshot: [] });
    await database
      .insert(threadRuns)
      .values({ id: `${threadId}-r1`, threadId, agentId: botId });
    await database.insert(channels).values({
      id: channelId,
      name: "员工",
      description: "",
      kind: "direct",
    });
    await database
      .insert(intelligenceChannelMappings)
      .values({ channelId, userId: tenant, threadId });
    const [card] = await database
      .insert(tasks)
      .values({
        title: "清理旧项目",
        source: "chat",
        executorAgentId: botId,
        tracked: true,
        threadRef: threadId,
        channelRef: threadId,
      })
      .returning({ id: tasks.id });
    return card?.id ?? "";
  });
  const target: DispatchTarget = { tenantId: owner, deviceId: "old" };
  const channel = createDeviceChannel(queued ? { queue } : {});
  /** Where a step is carried out. */
  let worksOn = target.deviceId;
  const gateway = createComputerGateway({
    provider: {
      name: "unused",
      isolation: "per-person",
      locate: async () => {
        throw new Error("never located");
      },
      status: async (seat) => ({ botId: seat.botId, state: "ready" }),
      list: async () => [],
      stop: async () => ({ wasRunning: false }),
      reset: async () => ({ cleared: false }),
    },
    transport: createRunnerTransport(channel, { connectedOnly: !waits }),
    resolveDevice: async () => ({ ...target, deviceId: worksOn }),
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    approvalGate: approvals.gate,
  });
  const ran: string[] = [];
  const turns = { refuse: false, whileItRuns: () => {} } as {
    refuse: boolean;
    whileItRuns: () => void;
    /** What the employee does in the turn that goes on, which `by` began. */
    goesOn?: (by: AuditInitiator) => Promise<unknown>;
  };
  const comesOnline = (deviceId = target.deviceId) => {
    const attached = { ...target, deviceId };
    return channel.attach(attached, {
      send(raw) {
        const frame = JSON.parse(raw) as {
          type: string;
          id: string;
          payload: { command: string };
        };
        if (frame.type !== "action") return;
        const { command } = frame.payload;
        ran.push(command);
        turns.whileItRuns();
        queueMicrotask(
          () =>
            void channel.settle(attached, {
              id: frame.id,
              ok: true,
              output: { command, exitCode: 0, stdout: "ok", stderr: "" },
            }),
        );
      },
    });
  };
  const computerTools = async (
    actorId: string,
    agentId: string,
    initiator?: AuditInitiator,
  ) => [
    ...(await createHeadlessComputerTools({
      gateway,
      seat: personSeat(actorId, agentId),
      actor: { id: actorId, userId: actorId, initiator },
      machine: "device",
    } as Parameters<typeof createHeadlessComputerTools>[0])),
    // An app on the person's own computer: its approval names that, as `onMachine` in the gateway has it.
    {
      definition: { name: "computer_app_call" },
      execute: (args: unknown) =>
        send(args, "computer_app_call", false, { machine: worksOn }),
    } as unknown as Awaited<
      ReturnType<typeof createHeadlessComputerTools>
    >[number],
  ];

  const hostBroker = createHostAccessBroker(Date.now, {
    approvalGate: approvals.gate,
  });
  const hostGrantId = `grant-${name}-${suite}`;
  const hostRan: string[] = [];
  const hostToolsFor = (input: {
    actorId: string;
    botId: string;
    initiator: AuditInitiator;
  }) =>
    hostAccessTools({
      broker: hostBroker,
      botId: input.botId,
      actorId: input.actorId,
      initiator: input.initiator,
    });
  const drainHost = () => {
    for (;;) {
      const polled = hostBroker.nextDesktopOperation();
      const op = polled?.operations[0];
      if (!op) break;
      if (op.kind === "cancel" || op.kind === "stop") continue;
      hostRan.push(op.command ?? op.relativePath ?? op.kind);
      hostBroker.resolveDesktopOperation({
        operationId: op.operationId,
        ok: true,
        result: { ok: true },
      });
    }
  };
  const connectHost = () => {
    hostBroker.nextDesktopOperation();
    hostBroker.rememberGrant({
      id: hostGrantId,
      botId,
      actorId: tenant,
      displayName: "项目",
      revoked: false,
    });
  };
  const withHostPoller = async <T>(work: () => Promise<T>): Promise<T> => {
    const timer = setInterval(drainHost, 10);
    try {
      return await work();
    } finally {
      clearInterval(timer);
      drainHost();
    }
  };
  /** Work handed to one of these: an external employee on the person's computer, the same in the cloud, and one of ours. */
  const handedTo: string[] = [];
  const coordination = createCoordinationTools({
    desk: createHandoffDesk({
      queue: {
        offer: async ({ payload }: { payload: { toBotId: string } }) => {
          handedTo.push(payload.toBotId);
          return "queued";
        },
      },
      profiles: {
        list: async () =>
          [
            { id: "codex", externalRun: { deviceId: target.deviceId } },
            {
              id: "cloud-codex",
              externalRun: { deviceId: target.deviceId, runtime: "cloud" },
            },
            { id: "ours" },
          ].map((each) => ({
            name: each.id,
            hidden: false,
            deletedAt: null,
            ...each,
          })),
      },
      mayAddress: async () => true,
      actorFor: async (id: string) => ({ id, role: "user" }),
      computerChanged: (userId: string, deviceId: string, since: Date) =>
        runAsTenant(userId, () =>
          computerChangedSince(database, userId, deviceId, since),
        ),
      auditStore: { insert: async () => undefined },
      caps: { maxDepth: 2, maxPerRun: 3 },
    } as unknown as Parameters<typeof createHandoffDesk>[0]),
    caps: { maxDepth: 2, maxPerRun: 3 },
    botsReachableFrom: async () => ["codex", "cloud-codex", "ours"],
    route: {},
    auditStore: { insert: async () => undefined },
    authoriseRun: async () => true,
    approvalGate: approvals.gate,
  } as unknown as Parameters<typeof createCoordinationTools>[0]);
  /** The same with an app's tool, which needs no computer. */
  const sent: unknown[] = [];
  const send = async (
    args: unknown,
    toolRef = "mail/send",
    connector = false,
    target?: unknown,
  ) => {
    await approvals.gate({
      actorId: tenant,
      botId,
      toolRef,
      effect: "send",
      scope: "send",
      destructive: true,
      ...(connector ? { subject: { connector: true } } : {}),
      ...(target ? { target } : {}),
      args,
    });
    sent.push(args);
    return { text: "sent", isError: false };
  };
  /** The employee wants to run the command, is asked about it, and the person says yes, after `answer`; or no. */
  const approved = async (
    asker: AuditInitiator = PERSON_INITIATOR,
    byApp:
      | boolean
      | "host"
      | "host_write"
      | "connector_host"
      | "local_app"
      | { to: string } = false,
    answer: "deny" | (() => Promise<void>) = async () => undefined,
  ) => {
    const toolCallId = randomUUID();
    const handed = typeof byApp === "object" ? byApp : undefined;
    const isHost = byApp === "host" || byApp === "host_write";
    const isConnector = byApp === true || byApp === "connector_host";
    const args =
      byApp === "host"
        ? { grantId: hostGrantId, command: COMMAND }
        : byApp === "host_write"
          ? { grantId: hostGrantId, path: ".env", content: "TOKEN=1" }
          : isConnector
            ? { to: "a@example.test" }
            : handed
              ? { bot: handed.to, task: COMMAND }
              : { command: COMMAND };
    const toolName =
      byApp === "host"
        ? "host_run_command"
        : byApp === "host_write"
          ? "host_write_file"
          : byApp === "connector_host"
            ? "mcp__host__run_command"
            : byApp === "local_app"
              ? "computer_app_call"
              : byApp
                ? handed
                  ? "message_bot"
                  : "mail_send"
                : "computer_run_command";
    const context: ApprovalContinuation = {
      runId: randomUUID(),
      threadId,
      toolCallId,
      toolName,
      args,
      messages: [
        {
          id: "a1",
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: toolCallId,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify(args),
              },
            },
          ],
        },
      ],
      state: {},
      context: [],
      forwardedProps: {},
      initiator: asker,
    };
    const onHost = hostToolsFor({
      actorId: tenant,
      botId,
      initiator: asker,
    }).find((host) => host.name === toolName);
    const tool = (await computerTools(tenant, botId, asker)).find(
      ({ definition }) =>
        definition.name ===
        (byApp === "local_app" ? toolName : "computer_run_command"),
    );
    const id = await as(() =>
      withApprovalContext(context, async () => {
        try {
          if (byApp === "connector_host")
            await send(args, "host/run_command", true);
          else if (byApp === true) await send(args, "mail/send", true);
          else if (isHost) await onHost?.execute(args);
          else if (handed)
            await coordination.call({
              name: toolName,
              args,
              run: {
                actorId: tenant,
                botId,
                threadId,
                runId: context.runId,
                depth: 0,
                initiator: asker,
              } as RunAssertion,
            });
          else
            await tool?.execute(args, {
              toolCallId,
              signal: new AbortController().signal,
            } as Parameters<NonNullable<typeof tool>["execute"]>[1]);
        } catch (error) {
          if (error instanceof HeadlessToolSuspension)
            return (error.waiting as { approvalId?: string }).approvalId;
          throw error;
        }
        throw new Error("It was not asked about.");
      }),
    );
    if (!id) throw new Error("no approval");
    decided.push(id);
    if (answer !== "deny") await answer();
    await as(() =>
      approvals.decide(
        tenant,
        id,
        answer === "deny" ? "deny" : "allow_once",
        "web",
      ),
    );
    return id;
  };
  const said: string[] = [];
  const continued: string[] = [];
  /** The computer this employee uses, where each keeps to one of its own: in the server's memory. */
  const clock = { ahead: 0 };
  let reachable = target.deviceId;
  const started = () =>
    createDeviceSelector({
      ownerOf: async () => owner,
      devicesOf: (owner) => store.list(owner),
      isReachable: ({ deviceId }) => deviceId === reachable,
      now: () => Date.now() + clock.ahead,
    });
  let selector = started();
  const store = createDeviceStore(database, {
    usedBy: (agentId, owner) => selector.held(agentId, owner),
    onMoved: (agentIds, to) => {
      for (const agentId of agentIds) selector.use(agentId, to);
    },
  });
  expect((await selector.forBot(botId)).deviceId).toBe(target.deviceId);
  const executes = createApprovedActionExecutor({
    sourceFor: async () => ({}),
    gate: approvals.gate,
    computerTools,
    hostTools: hostToolsFor,
    callTool: ({ ref, args }: { ref: string; args: unknown }) =>
      send(args, ref, true),
    credentialActorFor: async (actor: string) => actor,
    coordinationCall: coordination.call,
    answer: () => "",
    privateShareToolRef: "unused",
    refusalMarker: "REFUSED",
    personInitiator: PERSON_INITIATOR,
  } as unknown as Parameters<typeof createApprovedActionExecutor>[0]);
  /** What happens once the check just before a step is through and the step itself is on its way. */
  const onItsWay: { happens?: () => Promise<void> } = {};
  const execute: typeof executes = async (action) => {
    if (!isApprovalRecheck()) await onItsWay.happens?.();
    return executes(action);
  };
  /** The employee looks into a folder on the computer, which nobody is asked about. */
  const looks = async (by: AuditInitiator) => {
    const name = "computer_list_files";
    const args = { path: "." };
    const toolCallId = randomUUID();
    const tool = (await computerTools(tenant, botId, by)).find(
      ({ definition }) => definition.name === name,
    );
    return as(() =>
      withApprovalContext(
        {
          runId: randomUUID(),
          threadId,
          toolCallId,
          toolName: name,
          args,
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          initiator: by,
        },
        async () =>
          tool?.execute(args, {
            toolCallId,
            signal: new AbortController().signal,
          } as Parameters<NonNullable<typeof tool>["execute"]>[1]),
      ),
    );
  };
  /** Its turn comes in the server's queue, with employees working on `machine`. */
  const turnComes = async (
    approvalId: string,
    machine?: "device" | "workspace",
  ) => {
    let left = true;
    await runAsTenant("platform", () =>
      createApprovalResumeTick({
        approvalQueue: {
          claim: async () => {
            if (!left) return [];
            left = false;
            return [
              {
                kind: "approval.resume",
                key: approvalId,
                tenantId: tenant,
                payload: { ownerUserId: tenant, approvalId, threadId },
                attempts: 1,
              },
            ];
          },
          finish: async () => true,
          release: async () => true,
          renew: async () => true,
        } as unknown as WorkQueue,
        approvalOwner: suite,
        machine,
        approvalService: approvals,
        executeApprovedAction: execute,
        database,
        responsibilityStore: {},
        groupConversations: {
          continueWaiting: (_id: string, run: () => Promise<unknown>) => run(),
        },
        approvalContinuationRunner: async (turn: {
          initiator: AuditInitiator;
          onStarted?: () => void;
          continuation?: { result: { content: string } };
        }) => {
          if (turns.refuse) throw new Error("no turn may start yet");
          turn.onStarted?.();
          continued.push(turn.continuation?.result.content ?? "");
          await turns.goesOn?.(turn.initiator);
          return { replyText: "" };
        },
        channelStore: { recordActivity: async () => undefined },
        actorFor: async (id: string) => ({ id, role: "user" }),
        notify: async () => undefined,
        say: async ({ text }: { text: string }) => {
          said.push(text);
          return true;
        },
      } as unknown as Parameters<typeof createApprovalResumeTick>[0])(),
    );
  };
  const by = `user:${tenant}` as const;
  const pairs = async (
    person: string,
    deviceId: string,
    openAccount?: string | null,
  ) => {
    const { code } = await store.mintPairCode(person, person);
    expect(
      await store.redeemPairCode({
        code,
        deviceId,
        name: deviceId,
        platform: "win32",
        ...(openAccount === undefined ? {} : { openAccount }),
      }),
    ).not.toBeNull();
  };
  const back = {
    stop: () =>
      as(() =>
        database.transaction((transaction) =>
          giveUpWaiting(transaction, tenant, { threadId }),
        ),
      ),
    /** 「暂不」 on the card that asked for the computer. */
    later: () =>
      as(() =>
        database.transaction((transaction) =>
          giveUpWaiting(transaction, tenant, { cardIn: [threadId] }),
        ),
      ),
    /** 「换电脑」 on the card that asked for the computer. */
    moved: () =>
      as(() =>
        database.transaction((transaction) =>
          giveUpWaiting(transaction, tenant, {
            cardIn: [threadId],
            deviceId: "new",
          }),
        ),
      ),
    /** 「继续」 on that card, on this computer; `choose`: with one computer per person, as in the cloud. */
    goesOn: async (deviceId: string, choose = false) => {
      worksOn = deviceId;
      expect(
        await store.goesOn(tenant, {
          card: randomUUID(),
          conversation: channelId,
          deviceId,
          choose,
          byItself: false,
        }),
      ).toBe("yes");
    },
    /** Said in the settings, not on a card. */
    choose: async (deviceId: string) => {
      worksOn = deviceId;
      await store.choose({ tenantId: tenant, deviceId });
    },
    removed: async (deviceId: string, whose = owner) => {
      const row = (await store.list(whose)).find(
        (each) => each.deviceId === deviceId,
      );
      expect(await store.remove(whose, row?.id ?? "")).toBe(true);
    },
    pairedAgain: (deviceId: string) => pairs(owner, deviceId),
    /**
     * Connected to somebody else's account, on this server or as it says on another, and back again; or set
     * up anew, when it cannot say whose it was.
     */
    wentToAnother: async (
      deviceId: string,
      where: "here" | "elsewhere" | "unknown",
      whose = owner,
    ) => {
      if (where !== "here")
        return pairs(
          whose,
          deviceId,
          where === "unknown" ? null : "an account of another server",
        );
      const other = `${tenant}-other`;
      await runAsTenant(other, () =>
        database.insert(users).values({
          id: other,
          email: `${other}@example.test`,
          name: "Somebody else",
        }),
      );
      await pairs(other, deviceId);
      await pairs(whose, deviceId);
    },
    restarted: async () => {
      selector = started();
    },
    /** As if what it works on had been picked half a day ago. */
    halfADayLater: async () => {
      clock.ahead = -13 * 60 * 60 * 1000;
      selector = started();
      await selector.forBot(botId);
      clock.ahead = 0;
    },
    /** Its next task, in another conversation, went to the computer that is there. `task`: one of before. */
    tookTaskOn: async (deviceId: string, task: string = randomUUID()) => {
      reachable = deviceId;
      expect((await selector.forTask(botId, task)).deviceId).toBe(deviceId);
    },
    /** As 「停止」 on 「动态」 does it, on a task handed on. */
    stopTurn: (turn: string) =>
      as(() =>
        writeTakenBack(database, tenant, `turn:${turn}`, { why: "stopped" }),
      ),
    switchOff: () =>
      as(() =>
        writeTakenBack(database, tenant, `routine:${ROUTINE.id}`, {
          why: "routine",
        }),
      ),
    pause: () =>
      as(async () => {
        const lifecycle = createBotLifecycleStore(database);
        await lifecycle.pause(tenant, botId);
        await lifecycle.resume(tenant, botId);
      }),
    cancel: async () =>
      expect(
        await as(() => delivery.cancelTask(tenant, taskId, by)),
      ).not.toBeNull(),
    handOver: async () =>
      expect(
        await as(() =>
          delivery.reassign(tenant, taskId, {
            agentId: `${botId}-2`,
            threadRef: randomUUID(),
            actor: by,
          }),
        ),
      ).toMatchObject({ ok: true }),
  };
  return {
    target,
    asker: tenant,
    approved,
    looks,
    turnComes,
    turns,
    onItsWay,
    comesOnline,
    connectHost,
    withHostPoller,
    hostRan,
    handedTo,
    ran,
    sent,
    said,
    continued,
    back,
  };
}

const WHY = {
  stop: "你就按了停止",
  later: "你就选了先不连接电脑",
  moved: "你就改用了另一台电脑",
  unsure: "批准时用的不一定是现在这台电脑",
  pause: "这位员工就被暂停了",
  cancel: "这件活就取消或换人接手了",
  handOver: "这件活就取消或换人接手了",
};
const WAYS = ["stop", "later", "pause", "cancel", "handOver"] as const;

test("a routine's step, approved and then the routine switched off: not carried out. Approved afterwards: carried out, also when the computer is away", async () => {
  const before = await world("routine-before");
  before.comesOnline();
  const first = await before.approved(ROUTINE);
  await settle(5);
  await before.back.switchOff();
  await before.turnComes(first);
  expect(before.ran).toEqual([]);

  const after = await world("routine-after");
  await after.back.switchOff();
  await settle(5);
  // Asked in a turn that had gone on from an answer they gave before they switched it off.
  const answered = { at: new Date(Date.now() - 1000).toISOString() };
  await after.turnComes(
    await after.approved({ ...ROUTINE, resumed: answered }),
  );
  after.comesOnline();
  await settle(200);
  expect(after.ran).toEqual([COMMAND]);
});

test("what an approved step of a routine switches off is its person's doing, from when they approved it", async () => {
  const here = await world("switches-off");
  here.comesOnline();
  let by: unknown;
  here.turns.whileItRuns = () => {
    by = switchedOffBy();
  };
  const answered = { said: true, at: "2026-01-01T00:00:00.000Z" } as const;
  for (const asker of [ROUTINE, { ...ROUTINE, resumed: answered }]) {
    const id = await here.approved(asker);
    await settle(5);
    await here.turnComes(id);
    const [request] = await runAsTenant(here.target.tenantId, () =>
      database
        .select({ at: approvalRequests.decidedAt })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, id)),
    );
    expect(by).toEqual({ before: request?.at?.toISOString() ?? "" });
  }
  expect(here.ran).toHaveLength(2);
});

test("approved and not taken back, it is carried out and the turn goes on", async () => {
  const here = await world("kept");
  const id = await here.approved();
  here.comesOnline();
  await here.turnComes(id);
  expect(here.ran).toEqual([COMMAND]);
  expect(here.continued).toHaveLength(1);
  expect(here.said).toEqual([]);
});

test("taken back before they approved it: what they approved afterwards is carried out", async () => {
  const here = await world("before");
  await here.back.stop();
  await here.back.pause();
  const id = await here.approved();
  here.comesOnline();
  await here.turnComes(id);
  expect(here.ran).toEqual([COMMAND]);
});

for (const how of WAYS)
  test(`approved, then ${how} before its turn came: not carried out, on a computer that is there or one that comes back`, async () => {
    for (const online of [true, false]) {
      const here = await world(`${how}-${online}`);
      if (online) here.comesOnline();
      const id = await here.approved();
      await settle(5);
      await here.back[how]();
      await here.turnComes(id);
      expect(await queue.pending(here.target)).toBe(0);
      if (!online) here.comesOnline();
      await settle(100);
      expect(here.ran).toEqual([]);
      expect(here.continued).toEqual([]);
      expect(here.said).toEqual([
        `还没轮到这一步，${WHY[how]}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`,
      ]);
    }
  });

test("a step of an app, approved and then 「暂不」 to connecting a computer: carried out, for it needs none. Stopped, it is not", async () => {
  for (const how of ["later", "stop"] as const) {
    const here = await world(`app-${how}`);
    const id = await here.approved(PERSON_INITIATOR, true);
    await settle(5);
    await here.back[how]();
    await here.turnComes(id);
    expect(here.sent).toHaveLength(how === "later" ? 1 : 0);
    expect(here.continued).toHaveLength(how === "later" ? 1 : 0);
  }
});

test("a turn nobody came back to goes on, and has a step approved: it goes with a hand-over stopped since", async () => {
  const here = await world("still-that-turn");
  here.comesOnline();
  const turn = randomUUID();
  const id = await here.approved({ ...PERSON_INITIATOR, resumed: { turn } });
  await settle(5);
  await here.back.stopTurn(turn);
  await here.turnComes(id);
  expect(here.ran).toEqual([]);
  expect(here.continued).toEqual([]);
});

for (const how of WAYS)
  test(`approved and carried out, then ${how} before the employee went on: said as done, and nothing follows`, async () => {
    const here = await world(`done-${how}`);
    here.comesOnline();
    const id = await here.approved();
    here.turns.refuse = true;
    const log = spyOn(console, "error").mockImplementation(() => undefined);
    await here.turnComes(id).finally(() => log.mockRestore());
    expect(here.ran).toEqual([COMMAND]);
    here.turns.refuse = false;
    await here.back[how]();
    await here.turnComes(id);
    expect(here.ran).toEqual([COMMAND]);
    expect(here.continued).toEqual([]);
    expect(here.said).toEqual([
      `这一步已经执行了，之后${WHY[how]}，所以没有接着做后面的。`,
    ]);
  });

for (const kind of ["host", "host_write"] as const)
  for (const how of ["later", "moved"] as const)
    test(`a ${kind} action, approved and then ${how} before its turn came: not carried out`, async () => {
      const here = await world(`${kind}-${how}`);
      here.connectHost();
      const id = await here.approved(PERSON_INITIATOR, kind);
      await settle(5);
      await here.back[how]();
      await here.withHostPoller(() => here.turnComes(id));
      expect(here.hostRan).toEqual([]);
      expect(here.continued).toEqual([]);
      expect(here.said).toEqual([
        `还没轮到这一步，${WHY[how]}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`,
      ]);
    });

test("a computer command, approved and then moved to another computer before its turn came: not carried out", async () => {
  const here = await world("computer-moved");
  here.comesOnline();
  const id = await here.approved();
  await settle(5);
  await here.back.moved();
  await here.turnComes(id);
  expect(here.ran).toEqual([]);
  expect(here.continued).toEqual([]);
  expect(here.said).toEqual([
    `还没轮到这一步，${WHY.moved}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`,
  ]);
});

test("a host action, approved and not taken back: carried out and the turn goes on", async () => {
  const here = await world("host-kept");
  here.connectHost();
  const id = await here.approved(PERSON_INITIATOR, "host");
  await here.withHostPoller(() => here.turnComes(id));
  expect(here.hostRan).toEqual([COMMAND]);
  expect(here.continued).toHaveLength(1);
  expect(here.said).toEqual([]);
});

test("a connector tool whose server is named host, approved and then later or moved: carried out, for it needs no computer", async () => {
  for (const how of ["later", "moved"] as const) {
    const here = await world(`connector-host-${how}`);
    const id = await here.approved(PERSON_INITIATOR, "connector_host");
    await settle(5);
    await here.back[how]();
    await here.turnComes(id);
    expect(here.sent).toHaveLength(1);
    expect(here.continued).toHaveLength(1);
    expect(here.said).toEqual([]);
  }
});

test("a non-computer app step, approved and then moved to another computer: carried out", async () => {
  const here = await world("app-moved");
  const id = await here.approved(PERSON_INITIATOR, true);
  await settle(5);
  await here.back.moved();
  await here.turnComes(id);
  expect(here.sent).toHaveLength(1);
  expect(here.continued).toHaveLength(1);
  expect(here.said).toEqual([]);
});

/** One computer per person, or each employee with its own; and a step there on the computer in use. */
const MODES = [
  [false, false, "device"],
  [false, "host", "device"],
  [true, "local_app", "workspace"],
] as const;
/** With one computer per person, a folder on their machine: its approval does not say which computer it is for. */
const FOLDER = [true, "host", "workspace"] as const;
const notDone = (why: string) =>
  `还没轮到这一步，${why}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`;

for (const [choose, kind, machine] of [...MODES, FOLDER])
  test(`${kind || "a command"}, approved, and then they go on with the computer it is for anyway${choose ? ", one computer per person" : ""}: carried out, and the turn goes on`, async () => {
    const here = await world(`stays-${kind}-${machine}`);
    here.connectHost();
    here.comesOnline();
    if (choose) await here.back.choose("old");
    const id = await here.approved(PERSON_INITIATOR, kind);
    await settle(5);
    // Connected once more, as the card says to where it does not come online.
    if (choose) await here.back.pairedAgain("old");
    await here.back.goesOn("old", choose);
    await here.back.goesOn("old", choose);
    await here.withHostPoller(() => here.turnComes(id, machine));
    expect([...here.ran, ...here.hostRan, ...here.sent]).toEqual([
      kind === "local_app" ? { command: COMMAND } : COMMAND,
    ]);
    expect(here.continued).toHaveLength(1);
    expect(here.said).toEqual([]);
  });

for (const [choose, kind, machine] of [...MODES, FOLDER])
  for (const [after, then] of [
    ["new", "new"],
    ["new", "old"],
    ["later", "old"],
  ] as const)
    test(`${kind || "a command"}, approved, and then ${after === "new" ? "they go on with another computer" : "「暂不」"}, and on with ${then === after ? "that one again" : "the first"}${choose ? ", one computer per person" : ""}: not carried out`, async () => {
      const here = await world(`leaves-${kind}-${machine}-${after}-${then}`);
      here.connectHost();
      here.comesOnline();
      if (choose) await here.back.choose("old");
      const id = await here.approved(PERSON_INITIATOR, kind);
      await settle(5);
      if (after === "later") await here.back.later();
      else await here.back.goesOn("new", choose);
      await settle(5);
      await here.back.goesOn(then, choose);
      await here.withHostPoller(() => here.turnComes(id, machine));
      expect([...here.ran, ...here.hostRan, ...here.sent]).toEqual([]);
      expect(here.continued).toEqual([]);
      expect(here.said).toEqual([
        notDone(WHY[after === "later" ? "later" : "moved"]),
      ]);
    });

/*
 * Each employee with a computer of its own, and an approval that does not say which it was for. It is left in
 * other ways than on the card as well, and nobody says so then.
 */
type Back = Awaited<ReturnType<typeof world>>["back"];
for (const [how, leave, why = WHY.unsure] of [
  // They left the one it was working on, there or not.
  ["the old one is removed", (back) => back.removed("old"), WHY.moved],
  ["the server starts anew", (back) => back.restarted()],
  ["half a day goes by", (back) => back.halfADayLater()],
  ["its next task goes to the new one", (back) => back.tookTaskOn("new")],
  [
    "a goal it had begun on the new one goes on",
    (back) => back.tookTaskOn("new", "goal"),
  ],
] as [string, (back: Back) => Promise<void>, string?][])
  test(`approved for one computer, then ${how}, and they go on with the new one: not carried out there`, async () => {
    const here = await world(
      `elsewhere-${createHash("md5").update(how).digest("hex").slice(0, 6)}`,
    );
    here.connectHost();
    here.comesOnline();
    here.comesOnline("new");
    if (how.startsWith("a goal")) {
      await here.back.tookTaskOn("new", "goal");
      await here.back.tookTaskOn("old");
    }
    const ids = [
      await here.approved(),
      await here.approved(PERSON_INITIATOR, "host"),
    ];
    await settle(5);
    await leave(here.back);
    await settle(5);
    await here.back.goesOn("new");
    for (const id of ids) await here.withHostPoller(() => here.turnComes(id));
    expect([...here.ran, ...here.hostRan]).toEqual([]);
    expect(here.continued).toEqual([]);
    expect(here.said).toEqual(ids.map(() => notDone(why)));
    // Approved since, it is for this one.
    const again = await here.approved();
    await settle(5);
    await here.back.goesOn("new");
    await here.turnComes(again);
    expect(here.ran).toEqual([COMMAND]);
    expect(here.continued).toHaveLength(1);
  });

/*
 * One computer per person: the approval names the one it is for, so it does not matter which was in use when
 * they went on with one on this card, chosen before in the settings or none at all.
 */
for (const before of ["none", "new"] as const)
  for (const [on, then] of [
    ["old", "old"],
    ["new", "new"],
    ["new", "old"],
  ] as const)
    test(`approved for an app on one computer, ${before === "none" ? "several there and none said" : "another chosen in the settings since"}, and they go on with ${on === "old" ? "that one: carried out" : "another: not carried out"}${then === on ? "" : ", nor with the first chosen again"}`, async () => {
      const here = await world(`named-${before}-${on}-${then}`);
      if (before !== "none") await here.back.choose("old");
      const id = await here.approved(PERSON_INITIATOR, "local_app");
      await settle(5);
      if (before !== "none") await here.back.choose(before);
      await here.back.goesOn(on, true);
      if (then !== on) await here.back.choose(then);
      await here.turnComes(id, "workspace");
      expect(here.sent).toEqual(on === "old" ? [{ command: COMMAND }] : []);
      expect(here.continued).toHaveLength(on === "old" ? 1 : 0);
      expect(here.said).toEqual(on === "old" ? [] : [notDone(WHY.moved)]);
    });

test("approved for an app on one computer, and another chosen in the settings: not done on that one, and the turn goes on", async () => {
  const here = await world("settings");
  await here.back.choose("old");
  const id = await here.approved(PERSON_INITIATOR, "local_app");
  await settle(5);
  await here.back.choose("new");
  await here.turnComes(id, "workspace");
  expect(here.sent).toEqual([]);
  expect(here.continued).toHaveLength(1);
});

for (const how of ["later", "new"] as const)
  test(`approved for an app on a computer removed since it was asked about, then ${how === "later" ? "「暂不」" : "they go on with another"}, and the first is paired again: not carried out`, async () => {
    const here = await world(`removed-first-${how}`);
    await here.back.choose("old");
    const id = await here.approved(PERSON_INITIATOR, "local_app", () =>
      here.back.removed("old"),
    );
    await settle(5);
    if (how === "later") await here.back.later();
    else await here.back.goesOn("new", true);
    await here.back.pairedAgain("old");
    await here.back.choose("old");
    await here.turnComes(id, "workspace");
    expect(here.sent).toEqual([]);
    expect(here.said).toEqual([
      notDone(WHY[how === "later" ? "later" : "moved"]),
    ]);
  });

test("one computer per person, refused or already done when the computer is removed: the turn goes on with what became of the step", async () => {
  const no = await world("removed-refused");
  await no.back.choose("old");
  const refused = await no.approved(PERSON_INITIATOR, "local_app", "deny");
  const done = await world("removed-done");
  await done.back.choose("old");
  const id = await done.approved(PERSON_INITIATOR, "local_app");
  done.turns.refuse = true;
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  await done.turnComes(id, "workspace").finally(() => log.mockRestore());
  done.turns.refuse = false;
  await settle(5);
  for (const [here, one] of [
    [no, refused],
    [done, id],
  ] as const) {
    await here.back.removed("old");
    await here.turnComes(one, "workspace");
    expect(here.said).toEqual([]);
    expect(here.continued).toHaveLength(1);
    expect(here.continued[0]).not.toContain("移除");
  }
  expect(no.sent).toEqual([]);
  expect(done.sent).toEqual([{ command: COMMAND }]);
});

for (const [choose, kind, machine] of MODES)
  test(`${kind || "a command"}, approved for a computer that is removed and then paired again${choose ? ", one computer per person" : ""}: not carried out when they go on with it, as nothing is that waited for it`, async () => {
    const here = await world(`paired-again-${kind}`);
    here.connectHost();
    here.comesOnline();
    if (choose) await here.back.choose("old");
    const id = await here.approved(PERSON_INITIATOR, kind);
    await settle(5);
    await here.back.removed("old");
    await here.back.pairedAgain("old");
    await settle(5);
    const since = await here.approved(PERSON_INITIATOR, kind);
    await settle(5);
    await here.back.goesOn("old", choose);
    await here.withHostPoller(() => here.turnComes(id, machine));
    expect([...here.ran, ...here.hostRan, ...here.sent]).toEqual([]);
    // Where it was approved for that computer by name, the turn goes on, and is told.
    expect(here.said).toEqual(choose ? [] : [notDone(WHY.unsure)]);
    expect(here.continued).toEqual(
      choose ? [expect.stringContaining("本人移除了批准时用的那台电脑")] : [],
    );
    await here.withHostPoller(() => here.turnComes(since, machine));
    expect([...here.ran, ...here.hostRan, ...here.sent]).toHaveLength(1);
  });

for (const [choose, kind, machine] of [...MODES, FOLDER])
  for (const where of ["here", "elsewhere", "unknown"] as const)
    test(`${kind || "a command"}, approved for a computer that ${where === "unknown" ? "was set up anew since and cannot say whose it was" : `somebody else's account had since${where === "here" ? "" : ", on another server"}`}${choose ? ", one computer per person" : ""}: not carried out now that it is back, and the turn goes on`, async () => {
      const here = await world(`handed-${kind}-${machine}-${where}`);
      here.connectHost();
      here.comesOnline();
      if (choose) await here.back.choose("old");
      const id = await here.approved(PERSON_INITIATOR, kind);
      await settle(5);
      await here.back.wentToAnother("old", where);
      await settle(5);
      const since = await here.approved(PERSON_INITIATOR, kind);
      await here.withHostPoller(() => here.turnComes(id, machine));
      expect([...here.ran, ...here.hostRan, ...here.sent]).toEqual([]);
      expect(here.continued).toEqual([expect.stringContaining("重新配对过")]);
      // Approved since it is back: for this account, and so carried out.
      await here.withHostPoller(() => here.turnComes(since, machine));
      expect([...here.ran, ...here.hostRan, ...here.sent]).toHaveLength(1);
    });

for (const [choose, kind, machine] of [...MODES, FOLDER])
  for (const through of ["somebody else's account", "nobody's"] as const)
    test(`${kind || "a command"}, approved for a computer that they remove, and that is theirs again through ${through}${choose ? ", one computer per person" : ""}: not carried out, also where they say nothing on the card, and the turn goes on`, async () => {
      const here = await world(
        `removed-back-${kind}-${machine}-${through.length}`,
      );
      here.connectHost();
      here.comesOnline();
      if (choose) await here.back.choose("old");
      const id = await here.approved(PERSON_INITIATOR, kind);
      await settle(5);
      await here.back.removed("old");
      if (through === "nobody's") await here.back.pairedAgain("old");
      else await here.back.wentToAnother("old", "here");
      if (choose) await here.back.choose("old");
      await settle(5);
      const since = await here.approved(PERSON_INITIATOR, kind);
      await here.withHostPoller(() => here.turnComes(id, machine));
      expect([...here.ran, ...here.hostRan, ...here.sent]).toEqual([]);
      expect(here.continued).toEqual([expect.stringContaining("移除")]);
      await here.withHostPoller(() => here.turnComes(since, machine));
      expect([...here.ran, ...here.hostRan, ...here.sent]).toHaveLength(1);
    });

/** What becomes of the computer a step was approved for, and brings it back where it was. */
const CHANGES = [
  ["another account had it", (back) => back.wentToAnother("old", "here")],
  [
    "it was removed",
    async (back) => {
      await back.removed("old");
      await back.pairedAgain("old");
    },
  ],
] as [string, (back: Back) => Promise<void>][];

for (const [what, change] of CHANGES)
  for (const [choose, kind, machine] of [MODES[0], MODES[2]])
    test(`${kind || "a command"} of a colleague's employee, on that colleague's computer, approved and then ${what}, and it is back: not carried out, and nothing is said of what its owner did`, async () => {
      const here = await world(`lent-${kind}-${what.length}`, true, true);
      here.comesOnline();
      const id = await here.approved(PERSON_INITIATOR, kind);
      await settle(5);
      await change(here.back);
      await settle(5);
      const since = await here.approved(PERSON_INITIATOR, kind);
      await here.turnComes(id, machine);
      expect([...here.ran, ...here.sent]).toEqual([]);
      expect(here.continued).toEqual([
        expect.stringContaining(
          kind
            ? "这位员工用的电脑变过，这个批准"
            : "这位员工能用的电脑变过，不能确定是不是批准时用的那台",
        ),
      ]);
      expect(here.continued[0]).not.toMatch(/本人|账号/);
      await here.turnComes(since, machine);
      expect([...here.ran, ...here.sent]).toHaveLength(1);
      expect(choose).toBe(kind === "local_app");
    });

for (const [what, change] of CHANGES)
  test(`a step approved and then ${what}, and it is back: what the turn that goes on does there itself, with nobody to ask, is done`, async () => {
    for (const byApp of [false, true]) {
      const here = await world(`goes-on-${byApp}-${what.length}`);
      here.comesOnline();
      const id = await here.approved(ROUTINE, byApp);
      await settle(5);
      if (!byApp) await change(here.back);
      // Carried out where it was for an app, and the computer changes only then.
      here.turns.goesOn = async (by) => {
        if (byApp) await change(here.back);
        await here.looks(by);
      };
      await here.turnComes(id, "device");
      expect(here.ran).not.toContain(COMMAND);
      expect(here.ran).toHaveLength(1);
      expect(here.sent).toHaveLength(byApp ? 1 : 0);
      expect(here.continued).toHaveLength(1);
    }
  });

for (const [what, change] of [
  ...CHANGES,
  [
    "they connected it once more",
    (back: Back) => back.pairedAgain("old"),
  ] as const,
])
  test(`work handed to others, approved and then ${what}, and it is back: ${what.startsWith("they") ? "all of it is handed over" : "not to an external employee who works there, and to the others it is"}`, async () => {
    const here = await world(`handed-${what.length}`);
    here.comesOnline();
    const ids: string[] = [];
    for (const to of ["codex", "cloud-codex", "ours"])
      ids.push(await here.approved(ROUTINE, { to }));
    await settle(5);
    await change(here.back);
    for (const id of ids) await here.turnComes(id, "device");
    const same = what.startsWith("they");
    expect(here.handedTo).toEqual([
      ...(same ? ["codex"] : []),
      "cloud-codex",
      "ours",
    ]);
    expect(here.continued).toHaveLength(3);
    if (!same) expect(here.continued[0]).toContain("so nothing was sent");
  });

for (const [choose, kind, machine] of [...MODES, FOLDER])
  for (const where of ["here", "elsewhere"] as const)
    test(`${kind || "a command"}, approved for a computer they had just removed, which then is somebody else's account's${where === "here" ? "" : ", on another server"}, and theirs again${choose ? ", one computer per person" : ""}: not carried out. Theirs again without that: carried out`, async () => {
      for (const handed of [true, false]) {
        const here = await world(
          `removed-then-${kind}-${machine}-${where}-${handed}`,
        );
        here.connectHost();
        here.comesOnline();
        if (choose) await here.back.choose("old");
        const id = await here.approved(PERSON_INITIATOR, kind, async () => {
          await here.back.removed("old");
          await settle(5);
        });
        await settle(5);
        if (handed) await here.back.wentToAnother("old", where);
        else await here.back.pairedAgain("old");
        if (choose) await here.back.goesOn("old", choose);
        await here.withHostPoller(() => here.turnComes(id, machine));
        expect([...here.ran, ...here.hostRan, ...here.sent]).toHaveLength(
          handed ? 0 : 1,
        );
        expect(here.continued).toHaveLength(1);
      }
    });

test("a colleague's employee, a step on that colleague's computer approved, and what changed was a computer of the one who asked: carried out", async () => {
  const here = await world("lent-own", true, true);
  here.comesOnline();
  const id = await here.approved();
  await settle(5);
  await here.back.wentToAnother("own-old", "elsewhere", here.asker);
  await here.back.removed("own-new", here.asker);
  await here.turnComes(id, "device");
  expect(here.ran).toEqual([COMMAND]);
});

test("a colleague's employee, a step in a folder on the computer of the one who asked, approved: what becomes of the colleague's computer is nothing to it, and what becomes of their own is", async () => {
  for (const own of [false, true]) {
    const here = await world(`lent-folder-${own}`, true, true);
    here.connectHost();
    const id = await here.approved(PERSON_INITIATOR, "host");
    await settle(5);
    if (own) await here.back.wentToAnother("own-old", "elsewhere", here.asker);
    else {
      await here.back.wentToAnother("old", "elsewhere");
      await here.back.removed("new");
    }
    await here.withHostPoller(() => here.turnComes(id, "device"));
    expect(here.hostRan).toHaveLength(own ? 0 : 1);
    expect(here.continued).toHaveLength(1);
  }
});

for (const [shared, waits] of [
  [false, true],
  [true, true],
  [false, false],
] as const)
  for (const [what, change] of CHANGES)
    test(`a command${shared ? " of a colleague's employee" : ""} on its way ${waits ? "" : "straight "}to the computer, past the check before it, when ${what}, and it is back: not carried out`, async () => {
      const here = await world(
        `on-its-way-${shared}-${waits}-${what.length}`,
        true,
        shared,
        waits,
      );
      here.comesOnline();
      const id = await here.approved();
      await settle(5);
      here.onItsWay.happens = async () => {
        await change(here.back);
        here.comesOnline();
      };
      await here.turnComes(id, "device");
      expect(here.ran).toEqual([]);
      expect(here.continued).toEqual([expect.stringContaining(WHY.unsure)]);
    });

for (const how of ["later", "moved"] as const)
  test(`with employees on the deployment's computer, approved and then ${how} about their own: a command there is carried out, a step of an app on their own is not`, async () => {
    const here = await world(`cloud-${how}`, false);
    here.comesOnline();
    const command = await here.approved();
    const app = await here.approved(PERSON_INITIATOR, "local_app");
    await settle(5);
    await here.back[how]();
    await here.turnComes(command, "workspace");
    expect(here.ran).toEqual([COMMAND]);
    expect(here.continued).toHaveLength(1);
    expect(here.said).toEqual([]);
    await here.turnComes(app, "workspace");
    expect(here.sent).toEqual([]);
    expect(here.continued).toHaveLength(1);
    expect(here.said).toEqual([
      `还没轮到这一步，${WHY[how]}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`,
    ]);
  });
