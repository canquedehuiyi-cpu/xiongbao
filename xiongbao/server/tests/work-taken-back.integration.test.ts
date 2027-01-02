import { afterAll, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";
import { eq, like, type SQL, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import { createActivityStore } from "../src/activity/activity";
import { auditRoutineStore } from "../src/admin/controls";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import { signHandoffDeliveryRun } from "../src/agents/handoff-signing";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createBotReset } from "../src/agents/lifecycle-reset";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createSubagents } from "../src/agents/subagent";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { createApprovalQuestions } from "../src/approvals/questions";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import {
  carriedOnBy,
  createAuditStore,
  goesOn,
  handoffInitiator,
  PERSON_INITIATOR,
  recordAuditEvent,
} from "../src/audit";
import {
  automationFiringInitiator,
  firingOfInitiator,
} from "../src/automations/initiator";
import { createAutomationStore } from "../src/automations/store";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import {
  askedFrom,
  computerActionIdentity,
  noteCameBack,
} from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  automationFirings,
  automations,
  automationTriggers,
  groupTaskRuns,
  intelligenceChannelMappings,
  registeredDevices,
  responsibilities,
  routines as routineRows,
  tasks,
  threadRuns,
  threads,
  users,
  wakerGroups,
  workItems,
} from "../src/db/schema";
import { createChatStop } from "../src/delivery/chat-stop";
import { createInboundLine } from "../src/delivery/line";
import { createDeliveryRouter } from "../src/delivery/router";
import { createDeliveryStore } from "../src/delivery/store";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import {
  createDeviceQueue,
  deviceLock,
  giveUpTurns,
  giveUpWaiting,
  notDone,
  runnerQueueKind,
  type StoppedConversation,
  type StoppedTurns,
} from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
} from "../src/devices/queued-results";
import { createDeviceStore } from "../src/devices/store";
import { heartbeatInitiator } from "../src/heartbeat/runner";
import { createHeartbeatStore } from "../src/heartbeat/store";
import { GROUP_RUN_PREFIX } from "../src/pipeline/initiator";
import { createPipelineStore } from "../src/pipeline/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { callTool, useRoutineTools } from "../src/plugins/builtin-routines";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { responsibilityTools } from "../src/responsibilities/tools";
import { createRoutineStore } from "../src/routines/store";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import {
  CALLED_OFF,
  type CalledOff,
  calledOff,
  chosenFor,
  momentAgo,
  notGoneOn,
  toldIn,
} from "../src/threads/called-off";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import { oneAtATime } from "../src/threads/one-at-a-time";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { asPersonsMessage } from "../src/threads/unattended-card";
import {
  createWakerFlowStore,
  flowRunEventWriter,
} from "../src/wakerflows/store";
import { createWorkQueue } from "../src/work/queue";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Work that was asked for while the computer was away, and taken back before it came online. Every way a
 * person has of taking it back is tried against everything that would carry it on by itself: what waits
 * in the queue, a step still on its way there, a step waiting its turn on a busy computer, and what a
 * subagent or a colleague had asked for. The gateway, the queue, the runner and PostgreSQL are the real
 * ones; the computer only writes down what it was sent.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createDeviceQueue(database);
const runner = new PostgresAgentRunner(database);
const results = createQueuedResultNotices({
  queue,
  post: createThreadResultPoster({ database, runner }),
  toldIn: (tenantId, threadId) =>
    runAsTenant(tenantId, () => toldIn(database, tenantId, threadId)),
});
const tell = async (computers: DispatchTarget[]) => {
  for (const computer of computers) await results.announce(computer);
};
const delivery = createDelivery(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const conversations = createChannelStore(
  database,
  profiles,
  createThreadIdentity("test-deployment"),
);
const suite = randomUUID().slice(0, 8);
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function poll(check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await settle(20);
  }
  throw new Error("The condition was not met in time.");
}

afterAll(async () => {
  await database.$client.end({ timeout: 5 });
});

/** A person with an employee, a conversation with it, and a computer that is away. */
async function world(name: string) {
  const tenant = `back-${name}-${suite}`;
  const actor = { id: tenant, role: "user" as const };
  const as = <T>(run: () => Promise<T>) => runAsTenant(tenant, run);
  const chat = async (botId: string) => {
    const channel = await conversations.direct(actor, botId);
    const [mapped] = await database
      .select({ threadId: intelligenceChannelMappings.threadId })
      .from(intelligenceChannelMappings)
      .where(eq(intelligenceChannelMappings.channelId, channel.id));
    if (!mapped) throw new Error("no thread");
    const { threadId } = mapped;
    await database
      .insert(threads)
      .values({ id: threadId, agentId: botId, messagesSnapshot: [] })
      .onConflictDoNothing();
    return { channelId: channel.id, threadId };
  };
  const employee = (called: string) =>
    profiles.create(actor, {
      name: called,
      title: "助手",
      roleDescription: "做事",
      visibility: "private",
    });
  const made = await as(async () => {
    await database.insert(users).values({
      id: tenant,
      email: `${tenant}@example.test`,
      name: "Owner",
    });
    const mine = await employee("小白");
    const other = await employee("小黑");
    return {
      botId: mine.id,
      ...(await chat(mine.id)),
      beside: { botId: other.id, ...(await chat(other.id)) },
    };
  });
  const target: DispatchTarget = { tenantId: tenant, deviceId: "old" };
  const channel = createDeviceChannel({
    queue,
    afterFlush: (computer) => results.announce(computer),
  });
  const gate = { ms: 0, reached: () => {} };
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
    transport: createRunnerTransport(channel),
    resolveDevice: async () => target,
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    // Where a step is looked at before it goes out, which takes a while when a model does.
    approvalGate: async () => {
      gate.reached();
      if (gate.ms > 0) await settle(gate.ms);
      return undefined;
    },
  });
  const ran: string[] = [];
  /** Turned on, the old computer does what it is sent; `hold` keeps it busy with its first. */
  const comesOnline = (hold?: Promise<void>) =>
    channel.attach(target, {
      send(raw) {
        const frame = JSON.parse(raw) as {
          type: string;
          id: string;
          payload: { command: string };
        };
        if (frame.type !== "action") return;
        const answer = () =>
          void channel.settle(target, {
            id: frame.id,
            ok: true,
            output: {
              command: frame.payload.command,
              exitCode: 0,
              stdout: "",
              stderr: "",
            },
          });
        ran.push(frame.payload.command);
        if (hold && ran.length === 1) void hold.then(answer);
        else queueMicrotask(answer);
      },
    });
  type Asked = {
    in?: { botId: string; threadId: string };
    runId?: string;
    by?: AuditInitiator;
    person?: string;
  };
  /** The employee runs a command, from inside its turn in the conversation. */
  const asks = (command: string, asked: Asked = {}) => {
    const { botId, threadId } = asked.in ?? made;
    const person = asked.person ?? tenant;
    const toolCallId = randomUUID();
    const context: ApprovalContinuation = {
      runId: asked.runId ?? randomUUID(),
      threadId,
      toolCallId,
      toolName: "computer_run_command",
      args: { command },
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
    };
    return runAsTenant(person, () =>
      withApprovalContext(context, () =>
        computerActionIdentity.run(toolCallId, () =>
          gateway.runCommand(
            personSeat(person, botId),
            {
              id: person,
              userId: person,
              ...(asked.by ? { initiator: asked.by } : {}),
            },
            { command },
          ),
        ),
      ),
    );
  };
  const said = (threadId: string, person: string, opening: string) =>
    runAsTenant(person, async () => {
      await runner.hydrate();
      return runner
        .getThreadMessages(threadId)
        .filter(
          (message: Message) =>
            message.role === "assistant" &&
            String(message.content).startsWith(opening),
        )
        .map((message) => String(message.content));
    });
  /** What the conversation was told of the commands it had queued. */
  const told = (threadId = made.threadId, person = tenant) =>
    said(threadId, person, "之前排队的");
  /** What it was told of those a colleague had queued, whom it had handed something to. */
  const toldOfColleague = () =>
    said(made.threadId, tenant, "交给同事做的那件事里");
  /** A turn of this conversation that has begun, and the card it works on. */
  const turn = (threadId = made.threadId, agentId = made.botId) =>
    as(async () => {
      const runId = randomUUID();
      await database
        .insert(threadRuns)
        .values({ id: runId, threadId, agentId, eventCount: 0 });
      return runId;
    });
  const card = (activeRunRef?: string) =>
    as(async () => {
      const [row] = await database
        .insert(tasks)
        .values({
          title: "整理发票",
          source: "chat",
          executorAgentId: made.botId,
          tracked: true,
          threadRef: made.threadId,
          channelRef: made.channelId,
          activeRunRef,
        })
        .returning({ id: tasks.id });
      if (!row) throw new Error("no card");
      return row.id;
    });
  const by = `user:${tenant}` as const;
  const stopped = async (ago: number, runId?: string) =>
    tell(
      await as(() =>
        database.transaction((transaction) =>
          giveUpWaiting(transaction, tenant, {
            threadId: made.threadId,
            ago,
            ...(runId ? { runId } : {}),
          }),
        ),
      ),
    );
  const back = {
    stop: () => stopped(0),
    /** The press said once more, this many milliseconds late, and the turn it was on if the page knew. */
    stopAgo: stopped,
    later: () =>
      store.sayOnCard(tenant, {
        card: "card",
        conversation: made.channelId,
        said: "later",
      }),
    pause: () =>
      as(() => createBotLifecycleStore(database).pause(tenant, made.botId)),
    resume: () =>
      as(() => createBotLifecycleStore(database).resume(tenant, made.botId)),
    cancel: async (taskId: string) => {
      const cancelled = await as(() => delivery.cancelTask(tenant, taskId, by));
      expect(cancelled).not.toBeNull();
    },
    handOver: async (taskId: string) =>
      expect(
        await as(() =>
          delivery.reassign(tenant, taskId, {
            agentId: made.beside.botId,
            threadRef: made.beside.threadId,
            actor: by,
          }),
        ),
      ).toMatchObject({ ok: true }),
  };
  return {
    ...made,
    tenant,
    actor,
    as,
    target,
    channel,
    gateway,
    gate,
    ran,
    comesOnline,
    asks,
    told,
    toldOfColleague,
    turn,
    card,
    back,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const voided = (command: string, why: CalledOff) =>
  `之前排队的命令 \`${command}\`还没发给电脑，${CALLED_OFF[why]}，已经作废，没有执行。需要的话可以让我重新发起。`;

const store = createDeviceStore(database, {
  onGivenUp: (computers) => void tell(computers),
});

// As the server has it: the runner that switches one off goes through what writes the audit trail.
const routines = auditRoutineStore(createRoutineStore(database), {
  insert: async () => undefined,
});
const automated = createAutomationStore(database);
const goals = createResponsibilityStore(database, {
  // Whichever conversation it reports to: the steps here name their own.
  resolveTarget: async () => ({ threadId: randomUUID() }),
} as Parameters<typeof createResponsibilityStore>[1]);

const hearts = createHeartbeatStore(database, {
  queue: { offer: async () => "queued" },
});
const board = createTaskProjector(database);
const canUse = async () => true;
const pipeline = createPipelineStore({
  database,
  board,
  canUse,
  events: flowRunEventWriter,
  executeStep: async (input) => {
    await stepOf.get(input.tenantId)?.(input);
    return { status: "done", output: "好了" };
  },
} as Parameters<typeof createPipelineStore>[0]);
/** What a step of somebody's flow does, where it is driven. */
const stepOf = new Map<string, (input: FlowStep) => Promise<void>>();
type FlowStep = { agentId: string; stepRunRef: string; runId: string };
const flows = createWakerFlowStore({
  database,
  pipeline,
  board,
  canUse,
  drive: () => {},
} as unknown as Parameters<typeof createWakerFlowStore>[0]);

/** Each way of taking work back, the reason the conversation reads, and what had asked for it. */
const WAYS: Record<
  string,
  {
    why: CalledOff;
    /** What the person takes back, made before the command is queued. */
    given?: (here: World) => Promise<{ by?: AuditInitiator; id: string }>;
    back: (here: World, id: string) => Promise<unknown>;
  }
> = {
  "「停止」": { why: "stopped", back: (here) => here.back.stop() },
  "「暂不」 on the card": {
    why: "declined",
    back: (here) => here.back.later(),
  },
  "going on with another computer": {
    why: "moved",
    back: async (here) =>
      expect(
        await store.goesOn(here.tenant, {
          card: "card",
          conversation: here.channelId,
          deviceId: "new",
          choose: false,
          byItself: false,
        }),
      ).toBe("yes"),
  },
  "the employee paused, and resumed": {
    why: "paused",
    back: async (here) => {
      await here.back.pause();
      await here.back.resume();
    },
  },
  "the task cancelled": {
    why: "ended",
    given: async (here) => ({ id: await here.card() }),
    back: (here, id) => here.back.cancel(id),
  },
  "the task handed over": {
    why: "ended",
    given: async (here) => ({ id: await here.card() }),
    back: (here, id) => here.back.handOver(id),
  },
  "the goal paused, and resumed": {
    why: "goal",
    given: (here) => goal(here),
    back: (here, id) =>
      here.as(async () => {
        await goals.transition(here.tenant, id, "paused");
        await goals.transition(here.tenant, id, "active");
      }),
  },
  "the goal completed": {
    why: "goal",
    given: (here) => goal(here),
    back: (here, id) =>
      here.as(() => goals.transition(here.tenant, id, "completed")),
  },
  "the heartbeat switched off, and on again": {
    why: "heartbeat",
    given: (here) => heartbeat(here),
    back: async (here) => {
      await beats(here, false);
      await beats(here, true);
    },
  },
  "the routine switched off, and on again": {
    why: "routine",
    given: (here) => routine(here),
    back: (here, id) =>
      here.as(async () => {
        await routines.setEnabled(here.tenant, id, false);
        await routines.setEnabled(here.tenant, id, true);
      }),
  },
  "the routine deleted": {
    why: "routine",
    given: (here) => routine(here),
    back: (here, id) => here.as(() => routines.remove(here.tenant, id)),
  },
  "the automation switched off, and on again": {
    why: "automation",
    given: (here) => firing(here, {}),
    back: (here, id) =>
      here.as(async () => {
        await automated.setEnabled(id, false);
        await automated.setEnabled(id, true);
      }),
  },
  "the automation deleted": {
    why: "automation",
    given: (here) => firing(here, {}),
    back: (here, id) => here.as(() => automated.softDelete(id)),
  },
  "the automation of a flow switched off, and on again": {
    why: "automation",
    given: (here) => flowing(here),
    back: (here, id) =>
      here.as(async () => {
        await automated.setEnabled(id, false);
        await automated.setEnabled(id, true);
      }),
  },
  "the automation of a flow deleted": {
    why: "automation",
    given: (here) => flowing(here),
    back: (here, id) => here.as(() => automated.softDelete(id)),
  },
  "the crew's run aborted, from the run around it": {
    why: "run",
    given: async (here) =>
      here.as(async () => {
        const [group] = await database
          .insert(wakerGroups)
          .values({ name: "发布组" })
          .returning({ id: wakerGroups.id });
        const groupId = group?.id ?? "";
        const [outer] = await database
          .insert(groupTaskRuns)
          .values({ groupId, steps: [] })
          .returning({ id: groupTaskRuns.id });
        const id = outer?.id ?? "";
        const [inner] = await database
          .insert(groupTaskRuns)
          .values({
            groupId,
            steps: [],
            status: "done",
            parentRunId: id,
            parentStepId: "one",
          })
          .returning({ id: groupTaskRuns.id });
        return {
          id,
          by: { kind: "routine", id: `${GROUP_RUN_PREFIX}${inner?.id}` },
        };
      }),
    back: (here, id) =>
      here.as(() =>
        database
          .update(groupTaskRuns)
          .set({ status: "aborted" })
          .where(eq(groupTaskRuns.id, id)),
      ),
  },
  "the conversation deleted": {
    why: "gone",
    back: (here) =>
      here.as(() => conversations.softDelete(here.actor, here.channelId)),
  },
  "the employee deleted": {
    why: "gone",
    back: (here) => here.as(() => profiles.softDelete(here.actor, here.botId)),
  },
  "the employee reset": {
    why: "gone",
    back: (here) => here.as(() => reset(here)),
  },
};

const reset = (here: World) =>
  createBotReset({
    database,
    softDeleteChannel: (actor, channelId) =>
      conversations.softDelete(actor, channelId),
  }).execute(here.actor, here.botId);

type Arranged = { by: AuditInitiator; id: string };
/** Work the person arranged to be done by itself: a goal, a routine, and one firing of an automation. */
async function goal(here: World): Promise<Arranged> {
  const { id } = await here.as(() =>
    goals.create(here.tenant, {
      agentId: here.botId,
      channelId: here.channelId,
      title: "整理",
      instruction: "整理下载",
      successCriteria: "整理好",
      subscriptions: [],
    } as unknown as Parameters<typeof goals.create>[1]),
  );
  return { id, by: { kind: "responsibility", id } as AuditInitiator };
}
async function routine(here: World): Promise<Arranged> {
  const { id } = await here.as(() =>
    routines.create({
      ownerUserId: here.tenant,
      agentId: here.botId,
      channelId: here.channelId,
      instruction: "每天整理",
      cron: "0 9 * * *",
    } as Parameters<typeof routines.create>[0]),
  );
  return { id, by: { kind: "routine", id } };
}
async function firing(
  here: World,
  values: Partial<typeof automations.$inferInsert>,
): Promise<Arranged> {
  return here.as(async () => {
    const target = { kind: "waker", agentId: here.botId };
    const [automation] = await database
      .insert(automations)
      .values({ name: "每天整理", target, ...values })
      .returning({ id: automations.id });
    const id = automation?.id ?? "";
    return { id, by: await fire(id, here) };
  });
}
/** A flow: it works, asks its person whether to go on, and works again. */
async function saved(
  here: World,
  steps: object[] = [
    {
      id: "one",
      agentId: here.botId,
      instruction: "整理下载文件夹",
      inputKeys: [],
      outputKey: "done",
    },
    {
      id: "ask",
      kind: "confirm",
      question: "要继续吗？",
      inputKeys: ["done"],
      outputKey: "said",
    },
    worker(here, "said"),
  ],
) {
  const made = await flows.create(here.tenant, { idea: "整理" });
  return flows.save(here.tenant, here.tenant, made.id, {
    revision: made.revision,
    plan: {
      name: "整理下载",
      description: "整理",
      members: [{ agentId: here.botId, role: "整理" }],
      inputs: [],
      steps,
    } as unknown as Parameters<typeof flows.save>[3]["plan"],
  });
}
const worker = (here: World, after: string) => ({
  id: "last",
  agentId: here.botId,
  instruction: "发布",
  inputKeys: [after],
  outputKey: "published",
});
/** A firing of an automation that runs a flow: what asks for the step is a run of the crew. */
async function flowing(here: World, steps?: object[]) {
  return here.as(async () => {
    const { id: flowId, revision } = await saved(here, steps);
    const { id, by: fired } = await firing(here, {
      target: { kind: "wakerflow", flowId },
    });
    const { runId } = await flows.start(here.tenant, here.tenant, flowId, {
      requestId: firingOfInitiator(fired) ?? "",
      revision,
      inputs: {},
    });
    if (!runId) throw new Error("the flow did not start");
    return { id, by: crew(runId), flowId, runId };
  });
}
const crew = (runId: string): AuditInitiator => ({
  kind: "routine",
  id: `${GROUP_RUN_PREFIX}${runId}`,
});
/** The heartbeat of the employee, switched on, and one round of it that has begun. */
async function heartbeat(here: World): Promise<Arranged> {
  await beats(here, true);
  const id = randomUUID();
  await here.as(() =>
    hearts.beginRun({
      id,
      ownerUserId: here.tenant,
      agentId: here.botId,
      scheduledFor: new Date(),
      threadId: here.threadId,
      dailyLimit: null,
    }),
  );
  return { id: here.botId, by: heartbeatInitiator(id) };
}
const beats = async (here: World, enabled: boolean) =>
  expect(
    await here.as(() => hearts.apply(here.tenant, here.botId, { enabled })),
  ).toMatchObject({ ok: true });
/** One firing of it, going on now. */
async function fire(automationId: string, here: World) {
  const [trigger] = await database
    .insert(automationTriggers)
    .values({
      automationId,
      config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    })
    .returning({ id: automationTriggers.id });
  const [fired] = await database
    .insert(automationFirings)
    .values({
      automationId,
      triggerId: trigger?.id ?? "",
      externalId: randomUUID(),
      fingerprint: "seed",
      target: { kind: "waker", agentId: here.botId },
      status: "running",
    })
    .returning({ id: automationFirings.id });
  return automationFiringInitiator(fired?.id ?? "");
}

for (const [index, [way, { why, given, back }]] of Object.entries(
  WAYS,
).entries())
  test(`taken back by ${way}: nothing that waited runs when the computer comes online`, async () => {
    const here = await world(`way-${index}`);
    const asked = await given?.(here);
    expect(
      await here.asks("echo old", asked?.by ? { by: asked.by } : {}),
    ).toMatchObject({ queued: true });
    // Another employee's, in another conversation: nobody took that back.
    await here.asks("echo beside", { in: here.beside });
    await back(here, asked?.id ?? "");
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo beside"]);
    if (why !== "gone") {
      await poll(async () => (await here.told()).length === 1);
      expect(await here.told()).toEqual([voided("echo old", why)]);
    }
  });

test("an automation that ended by itself, with its last run or on its last day, still has that run done", async () => {
  const here = await world("spent");
  // Spent, and then allowed one more run, but not switched on yet.
  const last = await firing(here, { maxRuns: 2, runCount: 1, enabled: false });
  const over = await firing(here, {
    endDate: new Date(Date.now() - 1000),
    enabled: false,
  });
  await here.asks("echo last-run", { by: last.by });
  await here.asks("echo last-day", { by: over.by });
  here.comesOnline();
  await poll(() => here.ran.length === 2);
  expect(here.ran).toEqual(["echo last-run", "echo last-day"]);
});

/** What a person does while a turn is going on, and the reason its next step is refused with. */
const TAKEN = {
  stop: "stopped",
  later: "declined",
  pause: "paused",
  cancel: "ended",
  handOver: "ended",
} as const;
const IN_FLIGHT = Object.keys(TAKEN) as (keyof typeof TAKEN)[];

/** Ten failures in a row, or 熊宝 cut, and the server switches it off by itself: nobody took back what an earlier run asked. */
const FAILING: Record<
  string,
  {
    given: (here: World) => Promise<Arranged>;
    trips: (here: World, asked: Arranged) => Promise<unknown>;
  }
> = {
  goal: {
    given: goal,
    trips: async (_here, { id }) =>
      expect(await goals.pauseAfterFailures(id, 0)).toMatchObject({
        paused: true,
      }),
  },
  routine: {
    given: routine,
    trips: (here, { id }) =>
      routines.setEnabled(here.tenant, id, false, { byItself: true }),
  },
  automation: {
    given: (here) => firing(here, {}),
    trips: async (_here, { id }) => {
      const [failed] = await database
        .update(automationFirings)
        .set({ status: "failed", error: "模型没有回答" })
        .where(eq(automationFirings.automationId, id))
        .returning({ id: automationFirings.id });
      expect(await automated.tripBreaker(id, failed?.id ?? "", 1)).toBe(true);
    },
  },
  heartbeat: {
    given: heartbeat,
    // As `pauseAccountWork` does.
    trips: (_here, { id }) =>
      database
        .update(agents)
        .set({
          configuration: sql`jsonb_set(configuration, '{heartbeat,enabled}', 'false')`,
        })
        .where(eq(agents.id, id)),
  },
};
for (const [what, { given, trips }] of Object.entries(FAILING))
  test(`a ${what} the server switched off by itself: what an earlier run asked for is done`, async () => {
    const here = await world(`failing-${what}`);
    const asked = await given(here);
    await here.asks("echo good-run", { by: asked.by });
    await here.as(() => trips(here, asked));
    here.comesOnline();
    await poll(() => here.ran.length > 0);
    expect(here.ran).toEqual(["echo good-run"]);
  });

/** Switched on and off as its person does, and what the conversation reads then. */
const SWITCHED: Record<
  string,
  {
    why: CalledOff;
    given: (here: World) => Promise<Arranged>;
    turns: (here: World, id: string, on: boolean) => Promise<unknown>;
    /** On again as an older server does it, which writes nothing else down. */
    asBefore: (id: string) => Promise<unknown>;
  }
> = {
  goal: {
    why: "goal",
    given: goal,
    turns: (here, id, on) =>
      goals.transition(here.tenant, id, on ? "active" : "paused"),
    asBefore: (id) =>
      database
        .update(responsibilities)
        .set({ status: "active" })
        .where(eq(responsibilities.id, id)),
  },
  routine: {
    why: "routine",
    given: routine,
    turns: (here, id, on) => routines.setEnabled(here.tenant, id, on),
    asBefore: (id) =>
      database
        .update(routineRows)
        .set({ enabled: true })
        .where(eq(routineRows.id, id)),
  },
  automation: {
    why: "automation",
    given: (here) => firing(here, {}),
    turns: (_here, id, on) => automated.setEnabled(id, on),
    asBefore: (id) => automationOnAsBefore(id),
  },
  "flow's automation": {
    why: "automation",
    given: flowing,
    turns: (_here, id, on) => automated.setEnabled(id, on),
    asBefore: (id) => automationOnAsBefore(id),
  },
  heartbeat: {
    why: "heartbeat",
    given: heartbeat,
    turns: (here, _id, on) => beats(here, on),
    asBefore: (id) =>
      database
        .update(agents)
        .set({
          configuration: sql`jsonb_set(configuration, '{heartbeat,enabled}', 'true')`,
        })
        .where(eq(agents.id, id)),
  },
};
const automationOnAsBefore = (id: string) =>
  database
    .update(automations)
    .set({ enabled: true })
    .where(eq(automations.id, id));
/** What waits says of who asked only what a server before this one wrote down. */
const asOlder = (here: World) =>
  here.as(() =>
    database
      .update(workItems)
      .set({
        payload: sql`jsonb_set(payload, '{origin}', jsonb_build_object(
          'botId', payload->'origin'->'botId', 'actorId', payload->'origin'->'actorId',
          'threadId', payload->'origin'->'threadId', 'toolCallId', payload->'origin'->'toolCallId'))`,
      })
      .where(like(workItems.kind, "runner.action/%")),
  );
const outcome = (step: Promise<unknown>) =>
  step.then(
    () => "queued",
    (error: Error) => error.message,
  );
/** A turn an arrangement starts, and what a tool does that is called in it. */
const inTurnOf = <T>(initiator: AuditInitiator, run: () => Promise<T>) =>
  withApprovalContext(
    { initiator, messages: [] } as unknown as ApprovalContinuation,
    run,
  );
/** What an employee can switch off with its own tools. */
const TOOLS: Record<
  string,
  { given: (here: World) => Promise<Arranged>; off: OffByTool }
> = {
  "pause_goal, in the goal's own run": {
    given: goal,
    off: (here, id) =>
      goalTool(here, { responsibilityRunId: randomUUID() }).execute({ id }),
  },
  "pause_goal, in a turn": {
    given: goal,
    off: (here, id) => goalTool(here).execute({ id }),
  },
  complete_goal: {
    given: goal,
    off: (here, id) => goalTool(here, {}, "complete_goal").execute({ id }),
  },
  update_routine: {
    given: routine,
    off: (here, id) =>
      routineTool(here, "update_routine", { id, enabled: false }),
  },
  delete_routine: {
    given: routine,
    off: (here, id) => routineTool(here, "delete_routine", { id }),
  },
};
type OffByTool = (here: World, id: string) => Promise<unknown>;
function goalTool(
  here: World,
  run: { responsibilityRunId?: string } = {},
  called = "pause_goal",
) {
  const tool = responsibilityTools({
    store: goals,
    engine: {} as never,
    ownerUserId: here.tenant,
    agentId: here.botId,
    channelId: "",
    ...run,
  }).find(({ name }) => name === called);
  if (!tool) throw new Error("no such tool");
  return tool;
}
async function routineTool(here: World, name: string, args: object) {
  useRoutineTools(routines);
  const said = await callTool(
    { url: "", actorId: here.tenant, botId: here.botId },
    name,
    { ...args },
  ).finally(() => useRoutineTools(null));
  expect(said).not.toMatchObject({ isError: true });
  return said;
}
for (const [what, { given, off }] of Object.entries(TOOLS)) {
  test(`${what}: an employee that switches it off on its own takes nothing back`, async () => {
    const here = await world(`own-${Object.keys(TOOLS).indexOf(what)}`);
    const { id, by } = await given(here);
    await here.asks("echo own", { by });
    await here.as(() => inTurnOf(by, () => off(here, id)));
    await settle(5);
    const { botId, threadId } = here.beside;
    await here.asks("echo handed-off", {
      in: here.beside,
      by: handoffInitiator(here.botId, by),
      runId: await here.turn(threadId, botId),
    });
    here.comesOnline();
    await poll(() => here.ran.length > 1);
    expect(here.ran.toSorted()).toEqual(["echo handed-off", "echo own"]);
  });

  for (const [where, told] of Object.entries({
    "in the conversation": (): AuditInitiator => ({ kind: "person" }),
    "in answer to what its last turn had asked": (by: AuditInitiator) =>
      carriedOnBy(by, {
        said: true,
        at: new Date(Date.now() + 1).toISOString(),
      }),
    // As an earlier version saved it.
    "in an answer nobody noted the time of": (by: AuditInitiator) =>
      carriedOnBy(by, { said: true }),
  }))
    test(`${what}: done because its person says so ${where}, it takes back what waited`, async () => {
      const here = await world(
        `told-${where.length}-${Object.keys(TOOLS).indexOf(what)}`,
      );
      const { id, by } = await given(here);
      await here.asks("echo own", { by });
      await here.as(() => inTurnOf(told(by), () => off(here, id)));
      here.comesOnline();
      await poll(async () => (await queue.pending(here.target)) === 0);
      expect(here.ran).toEqual([]);
    });

  for (const [since, times] of Object.entries({
    "": 0,
    ", also after they have signed in for it": 1,
    ", also after they have signed in and approved a step": 2,
  }))
    test(`${what}: in the turn its person's answer began, it takes back what waited before the answer and not what the answer asked for${since}`, async () => {
      const here = await world(
        `word-${times}-${Object.keys(TOOLS).indexOf(what)}`,
      );
      const { id, by } = await given(here);
      const now = () => here.as(() => momentAgo(database, 0));
      await here.asks("echo earlier", { by });
      await settle(5);
      let answered = carriedOnBy(by, { said: true, at: await now() });
      let runId = await here.turn();
      await here.asks("echo as-answered", { by: answered, runId });
      for (let time = 0; time < times; time++) {
        await settle(5);
        const waited = { initiator: answered, runId };
        answered = carriedOnBy(by, goesOn(waited, { at: await now() }));
        runId = await here.turn();
      }
      await here.as(() => inTurnOf(answered, () => off(here, id)));
      await here.asks("echo rest-of-it", { by: answered, runId });
      here.comesOnline();
      await poll(async () => (await queue.pending(here.target)) === 0);
      expect(here.ran).toEqual(["echo as-answered", "echo rest-of-it"]);
    });
}

test("a routine its person switched off and on again since: a turn that switches it off on their earlier answer has it off", async () => {
  const here = await world("word-late");
  const { id, by } = await routine(here);
  const before = await here.as(() => momentAgo(database, 0));
  await settle(5);
  await here.as(() => routines.setEnabled(here.tenant, id, false));
  await here.as(() => routines.setEnabled(here.tenant, id, true));
  await here.as(() =>
    routines.update(here.tenant, id, { enabled: false }, { before }),
  );
  const { botId, threadId } = here.beside;
  expect(
    await outcome(
      here.asks("echo handed-off", {
        in: here.beside,
        by: handoffInitiator(here.botId, by),
        runId: await here.turn(threadId, botId),
      }),
    ),
  ).toBe(notDone("routine"));
});

const questions = createApprovalQuestions(database, async () => undefined);
/** A colleague asks the person something, they answer, and the turn that begins with it runs a command. */
async function afterAnswer(
  here: World,
  initiator: AuditInitiator,
  command: string,
  meanwhile: () => Promise<unknown> = async () => undefined,
) {
  const key = randomUUID();
  await here.as(() =>
    database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: {
        actorId: here.tenant,
        botId: here.beside.botId,
        sourceBotId: here.botId,
        channelId: here.channelId,
        threadId: here.threadId,
        runId: randomUUID(),
        question: "要不要现在整理？",
        mode: "completed_question",
        initiator,
      },
    }),
  );
  await here.as(() => questions.respond(here.tenant, key, "要，做吧。"));
  await settle(5);
  await meanwhile();
  let said: string | undefined;
  const tick = createPersonResponseTick({
    approvalQueue: createWorkQueue(database),
    personResponseOwner: `back-${suite}`,
    database,
    say: async ({ tenantId, text }: { tenantId: string; text: string }) => {
      if (tenantId === here.tenant) said = text;
    },
    authoriseQuestion: async () => undefined,
    approvalContinuationRunner: async (turn: {
      agentId: string;
      threadId: string;
      initiator?: AuditInitiator;
      ownerUserId: string;
    }) => {
      if (turn.ownerUserId !== here.tenant || !turn.initiator)
        return { replyText: "" };
      const at = { botId: turn.agentId, threadId: turn.threadId };
      said = await outcome(
        here.asks(command, {
          in: at,
          by: turn.initiator,
          runId: await here.turn(at.threadId, at.botId),
        }),
      );
      return { replyText: "好了" };
    },
    sourceForCoordinationRun: async () => null,
  } as unknown as Parameters<typeof createPersonResponseTick>[0]);
  // An answer another test left behind may come first.
  for (let pass = 0; pass < 50 && !said; pass++)
    await runAsTenant("platform", tick);
  return said;
}

/*
 * A turn that had waited for its person goes on in one that begins later: after they came back to it, or
 * after the time they were given ran out, and then only once the conversation is free.
 */
for (const [what, { why, given, turns }] of Object.entries(SWITCHED))
  test(`a ${what} switched off while a turn of it waited for its person: what that goes on to do is done only if they came back to it afterwards`, async () => {
    const here = await world(`goes-on-${what}`);
    const { id, by } = await given(here);
    const now = () => here.as(() => momentAgo(database, 0));
    const goesOn = async (
      command: string,
      resumed?: AuditInitiator["resumed"],
    ) =>
      outcome(
        here.asks(command, {
          by: carriedOnBy(by, resumed),
          runId: await here.turn(),
        }),
      );
    const before = await now();
    await here.as(() => turns(here, id, false));
    const after = await now();
    expect(await goesOn("echo nobody-came")).toBe(notDone(why));
    expect(await goesOn("echo before", { at: before })).toBe(notDone(why));
    expect(await goesOn("echo after", { at: after })).toBe("queued");
    here.comesOnline();
    await poll(() => here.ran.length > 0);
    expect(here.ran).toEqual(["echo after"]);
  });

for (const way of ["stop", "later", "pause"] as const)
  test(`the person answers, and then says ${way} before the turn that goes on finds its conversation free: its step is not left waiting`, async () => {
    const here = await world(`then-${way}`);
    const at = await here.as(() => momentAgo(database, 0));
    await here.back[way]();
    const by = carriedOnBy({ kind: "person" }, { at, said: true });
    expect(
      await outcome(
        here.asks("echo answered", { by, runId: await here.turn() }),
      ),
    ).toBe(notDone(TAKEN[way]));
    here.comesOnline();
    await settle(50);
    expect(here.ran).toEqual([]);
  });

/** They cancelled 「请登录网站」, said no to a step, or never came: the turn goes on, and it is the one it was. */
for (const way of ["stop", "later", "pause"] as const)
  test(`a turn that waited says it goes on without its person, who had said ${way}: its step is not left waiting`, async () => {
    const here = await world(`alone-${way}`);
    const waited = {
      initiator: { kind: "person" as const },
      runId: await here.turn(),
    };
    await settle(5);
    await here.back[way]();
    if (way === "pause") await here.back.resume();
    // A second wait that nobody came to either: still the first turn.
    const once = carriedOnBy(waited.initiator, goesOn(waited, undefined));
    const twice = carriedOnBy(
      once,
      goesOn({ initiator: once, runId: await here.turn() }, undefined),
    );
    for (const by of [once, twice])
      expect(
        await outcome(
          here.asks("echo without-them", { by, runId: await here.turn() }),
        ),
      ).toBe(notDone(TAKEN[way]));
    // What they had said before that turn began is not about it.
    const next = { initiator: waited.initiator, runId: await here.turn() };
    expect(
      await outcome(
        here.asks("echo the-next", {
          by: carriedOnBy(next.initiator, goesOn(next, undefined)),
          runId: await here.turn(),
        }),
      ),
    ).toBe("queued");
  });

for (const [what, { why, given, turns, asBefore }] of Object.entries(
  SWITCHED,
)) {
  test(`a ${what} switched off, and a colleague it had handed work to begins only then: not left waiting. Switched on again: done`, async () => {
    const here = await world(`handed-${what}`);
    const { id, by } = await given(here);
    const { botId, threadId } = here.beside;
    const colleague = async (command: string) =>
      outcome(
        here.asks(command, {
          in: here.beside,
          by: handoffInitiator(here.botId, by),
          runId: await here.turn(threadId, botId),
        }),
      );
    expect(await colleague("echo before")).toBe("queued");
    await here.as(() => turns(here, id, false));
    await settle(5);
    expect(await colleague("echo handed-off")).toBe(notDone(why));
    await here.as(() => turns(here, id, true));
    expect(await colleague("echo again")).toBe("queued");
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo again"]);
  });

  test(`a ${what} switched off: what it had asked to hand over is done by the colleague only if they allowed it afterwards`, async () => {
    const here = await world(`allowed-${what.replace(/\W/g, "")}`);
    const { id, by } = await given(here);
    const runId = await here.turn();
    const allows = async () => {
      await settle(2);
      const at = await here.as(() => momentAgo(database, 0));
      await settle(2);
      return new Date(at).toISOString();
    };
    const colleague = async (command: string, allowedAt: string) => {
      const { runId: turn, ...scratch } = await handedOver(
        here,
        here.beside.botId,
        { runId, allowedAt, sentAt: new Date() },
      );
      return outcome(
        here.asks(command, {
          in: scratch,
          by: handoffInitiator(here.botId, by),
          runId: turn,
        }),
      );
    };
    const before = await allows();
    await here.as(() => turns(here, id, false));
    expect(await colleague("echo too-late", before)).toBe(notDone(why));
    expect(await colleague("echo after-all", await allows())).toBe("queued");
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo after-all"]);
  });

  test(`a ${what} switched off here and on again by an older server: what it asks for since is done`, async () => {
    const here = await world(`before-${what.replace(/\W/g, "")}`);
    const { id, by } = await given(here);
    await here.as(() => turns(here, id, false));
    await here.as(() => asBefore(id));
    await settle(5);
    const { botId, threadId } = here.beside;
    const next = {
      in: here.beside,
      by: handoffInitiator(here.botId, by),
      runId: await here.turn(threadId, botId),
    };
    await here.asks("echo while-away", next);
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    await here.asks("echo there", next);
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo while-away", "echo there"]);
  });

  test(`a ${what} switched off: what a colleague does after its person answered what it had asked them is done only if they answered afterwards`, async () => {
    const here = await world(`question-${what.replace(/\W/g, "")}`);
    const { id, by } = await given(here);
    const off = () => here.as(() => turns(here, id, false));
    const colleague = handoffInitiator(here.botId, by);
    expect(await afterAnswer(here, colleague, "echo answered")).toBe("queued");
    await settle(5);
    // Answered, and switched off before the turn the answer begins has got to its step.
    expect(await afterAnswer(here, colleague, "echo too-late", off)).toBe(
      `${notGoneOn(why)}\n\n问题：要不要现在整理？\n\n你的回答：要，做吧。`,
    );
    await settle(5);
    expect(await afterAnswer(here, colleague, "echo after-all")).toBe("queued");
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo after-all"]);
  });

  test(`a step an older server queued, and a ${what} switched off since: not done, for it does not say what had wanted it`, async () => {
    const here = await world(`older-${what.replace(/\W/g, "")}`);
    const asked = await given(here);
    await here.asks("echo older", { by: asked.by });
    // Of another employee, whose work it is not. A flow is done by several.
    const flow = asked.by.kind === "routine" && what.startsWith("flow");
    if (!flow) await here.asks("echo beside", { in: here.beside });
    await asOlder(here);
    await here.as(() => turns(here, asked.id, false));
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(flow ? [] : ["echo beside"]);
    await poll(async () => (await here.told()).length === 1);
    expect(await here.told()).toEqual([voided("echo older", "unsaid")]);
  });

  // Switched off as any other automation is.
  if (!FAILING[what]) continue;

  test(`a ${what} the server had switched off already, and then its person does: what waited is called off`, async () => {
    const here = await world(`twice-${what}`);
    const asked = await given(here);
    await here.asks("echo earlier", { by: asked.by });
    await here.as(() => FAILING[what]?.trips(here, asked) as Promise<unknown>);
    await here.as(() => turns(here, asked.id, false));
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual([]);
  });

  test(`a ${what} its person switched off and on, and the server off since: what was asked for in between is done`, async () => {
    const here = await world(`then-${what}`);
    const asked = await given(here);
    await here.as(() => turns(here, asked.id, false));
    await here.as(() => turns(here, asked.id, true));
    await settle(5);
    const { botId, threadId } = here.beside;
    await here.asks("echo good-run", {
      in: here.beside,
      by: handoffInitiator(here.botId, asked.by),
      runId: await here.turn(threadId, botId),
    });
    await here.as(() => FAILING[what]?.trips(here, asked) as Promise<unknown>);
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo good-run"]);
  });
}

test("an automation run by hand after it was switched off: that is done, also what a colleague does for it", async () => {
  const here = await world("by-hand");
  const { id, by } = await firing(here, {});
  await here.as(() => automated.setEnabled(id, false));
  await settle(5);
  const byHand = await here.as(() => fire(id, here));
  expect(byHand).not.toEqual(by);
  await here.asks("echo by-hand", { by: byHand, runId: await here.turn() });
  const { botId, threadId } = here.beside;
  await here.asks("echo handed-off", {
    in: here.beside,
    by: handoffInitiator(here.botId, byHand),
    runId: await here.turn(threadId, botId),
  });
  here.comesOnline();
  await poll(() => here.ran.length > 1);
  expect(here.ran.toSorted()).toEqual(["echo by-hand", "echo handed-off"]);
});

for (const [what, given] of Object.entries({ goal, routine }))
  test(`a ${what} deleted with its employee's reset: what a colleague still had waiting for it is called off`, async () => {
    const here = await world(`reset-${what}`);
    const { by } = await given(here);
    await here.asks("echo of-deleted", {
      in: here.beside,
      by: handoffInitiator(here.botId, by),
    });
    await here.asks("echo of-colleague", { in: here.beside });
    await here.as(() => reset(here));
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo of-colleague"]);
  });

test("a routine switched off and deleted at the same moment: neither fails because of the other", async () => {
  const here = await world("at-once");
  for (let round = 0; round < 15; round++) {
    const { id } = await routine(here);
    const said = await here.as(() =>
      Promise.allSettled([
        routines.setEnabled(here.tenant, id, false),
        routines.remove(here.tenant, id),
      ]),
    );
    expect(said[1]).toMatchObject({ status: "fulfilled" });
    if (said[0]?.status === "rejected")
      expect(String(said[0].reason)).toContain("does not exist");
  }
}, 20_000);

for (const how of IN_FLIGHT)
  test(`a step still looked at when the person says ${how} is neither queued nor sent`, async () => {
    const here = await world(`on-its-way-${how}`);
    const runId = await here.turn();
    const taskId = await here.card(runId);
    here.gate.ms = 150;
    const reached = Promise.withResolvers<void>();
    here.gate.reached = reached.resolve;
    const step = here.asks("echo late", { runId }).then(
      () => "queued",
      (error: Error) => error.message,
    );
    await reached.promise;
    await here.back[how](taskId);
    if (how === "pause") await here.back.resume();
    expect(await step).toBe(notDone(TAKEN[how]));
    here.comesOnline();
    // Asked for after that, in the next turn: theirs again.
    here.gate.ms = 0;
    await here.asks("echo next", { runId: await here.turn() });
    await poll(() => here.ran.length > 0);
    expect(here.ran).toEqual(["echo next"]);
  });

for (const how of IN_FLIGHT)
  test(`a step waiting its turn on a busy computer is not sent once the person says ${how}`, async () => {
    const here = await world(`busy-${how}`);
    const free = Promise.withResolvers<void>();
    here.comesOnline(free.promise);
    const first = here.asks("echo first", { in: here.beside });
    await poll(() => here.ran.length === 1);
    const runId = await here.turn();
    const taskId = await here.card(runId);
    const step = here.asks("echo second", { runId }).then(
      () => "sent",
      (error: Error) => error.message,
    );
    await settle(200);
    await here.back[how](taskId);
    if (how === "pause") await here.back.resume();
    free.resolve();
    await first;
    expect(await step).toBe(notDone(TAKEN[how]));
    expect(here.ran).toEqual(["echo first"]);
  });

test("another task of the same conversation cancelled does not end the step of the turn that is going on", async () => {
  const here = await world("other-task");
  const free = Promise.withResolvers<void>();
  here.comesOnline(free.promise);
  const first = here.asks("echo first", { in: here.beside });
  await poll(() => here.ran.length === 1);
  const runId = await here.turn();
  await here.card(runId);
  const other = await here.card();
  const step = here.asks("echo second", { runId });
  await settle(100);
  await here.back.cancel(other);
  free.resolve();
  await first;
  await step;
  expect(here.ran).toEqual(["echo first", "echo second"]);
});

for (const [who, ran] of [
  ["the server", ["echo report"]],
  ["its person", []],
] as const)
  test(`a task another employee had in the same conversation, ended by ${who}: what the assistant there still waits for is ${ran.length ? "done" : "not done"}`, async () => {
    const here = await world(`anothers-task-${ran.length}`);
    await here.asks("echo report");
    const taskId = await here.card();
    await here.as(() =>
      database
        .update(tasks)
        .set({ executorAgentId: here.beside.botId })
        .where(eq(tasks.id, taskId)),
    );
    if (ran.length)
      await here.as(() => delivery.cancelTask(here.tenant, taskId, "system"));
    else await here.back.cancel(taskId);
    here.comesOnline();
    await settle(300);
    expect(here.ran).toEqual([...ran]);
  });

test("a turn going on when its routine is switched off is let finish on a computer that is there", async () => {
  const here = await world("let-finish");
  here.comesOnline();
  const { id, by } = await routine(here);
  const runId = await here.turn();
  await here.asks("echo one", { by, runId });
  await here.as(() => routines.setEnabled(here.tenant, id, false));
  await here.asks("echo two", { by, runId });
  expect(here.ran).toEqual(["echo one", "echo two"]);
});

test("another computer picked while a turn is going on: its next step goes to the one picked, not to the one before", async () => {
  const here = await world("picked");
  const runId = await here.turn();
  const pick = (deviceId: string) =>
    store.goesOn(here.tenant, {
      card: `card-${deviceId}`,
      conversation: here.channelId,
      deviceId,
      choose: false,
      byItself: false,
    });
  await pick("new");
  expect(await outcome(here.asks("echo before", { runId }))).toBe(
    notDone("moved"),
  );
  await pick(here.target.deviceId);
  expect(await outcome(here.asks("echo picked", { runId }))).toBe("queued");
});

for (const waited of [false, true])
  test(`a task handed to a colleague and stopped on 「动态」${waited ? " while its turn waited for the person on the spot" : ""}: what its turn had queued and what it still asks for is not done`, async () => {
    const here = await world(`hop-${waited}`);
    const hops = createWorkQueue(database);
    const key = `hop-${waited}-${suite}`;
    await here.as(() =>
      hops.offer({
        kind: HANDOFF_KIND,
        key,
        payload: {
          actorId: here.tenant,
          fromBotId: here.botId,
          toBotId: here.beside.botId,
          threadId: here.threadId,
          runId: randomUUID(),
          depth: 1,
          task: "整理",
          initiator: { kind: "person" },
        },
      }),
    );
    const next: string[] = [];
    await runAsTenant("platform", () =>
      createHandoffRunner({
        queue: hops,
        owner: `back-${suite}`,
        limit: 50,
        sign: (work: never, claim: never) =>
          signHandoffDeliveryRun(work, "k".repeat(44), undefined, claim),
        auditStore: { insert: async () => undefined },
        delivery: {
          deliver: async ({
            work,
            runId,
          }: {
            work: {
              actorId: string;
              fromBotId: string;
              initiator?: AuditInitiator;
            };
            runId: string;
          }) => {
            if (work.actorId !== here.tenant) return { answer: null };
            const { botId: agentId, threadId } = here.beside;
            await here.as(() =>
              database
                .insert(threadRuns)
                .values({ id: runId, threadId, agentId, eventCount: 0 }),
            );
            const asked = {
              in: here.beside,
              by: handoffInitiator(work.fromBotId, work.initiator),
              runId,
            };
            await here.asks("echo delegated", asked);
            await here.asks("echo beside", { in: here.beside });
            const spot = waited ? await onTheSpot(here, asked) : undefined;
            expect(
              await here.as(() =>
                createActivityStore(database).stopHandoff(
                  here.tenant,
                  here.botId,
                  key,
                ),
              ),
            ).not.toBeNull();
            await spot?.handBack();
            next.push(
              spot
                ? await spot.runs("echo next-step")
                : await outcome(here.asks("echo next-step", asked)),
            );
            // Nobody came to what it asked then, and it goes on.
            const alone = goesOn({ initiator: asked.by, runId }, undefined);
            next.push(
              await outcome(
                here.asks("echo goes-on", {
                  in: here.beside,
                  by: carriedOnBy(asked.by, alone),
                  runId: await here.turn(threadId, agentId),
                }),
              ),
            );
            return { answer: "好了" };
          },
        },
      } as unknown as Parameters<typeof createHandoffRunner>[0]).sweep(),
    );
    expect(next).toEqual([notDone("stopped"), notDone("stopped")]);
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo beside"]);
    // Next to how the other one went.
    const told = () => here.told(here.beside.threadId);
    await poll(async () => (await told()).length === 2);
    expect(await told()).toContain(voided("echo delegated", "stopped"));
  });

/** A turn whose tool waits on the spot for its person, how they give the browser back, and what it runs then. */
async function onTheSpot(
  here: World,
  asked: {
    runId: string;
    by?: AuditInitiator;
    in?: { botId: string; threadId: string };
    person?: string;
  },
) {
  const { runId, by = { kind: "person" }, person = here.tenant } = asked;
  const { botId, threadId } = asked.in ?? here;
  let request = { id: "", status: "waiting", finishedAt: "" };
  const tools = createHeadlessComputerTools({
    gateway: {
      ...here.gateway,
      requestHelp: async () => {
        request = { ...request, id: "request" };
        return { request };
      },
      control: async () => ({ request }),
      snapshot: async () => ({ snapshotId: "one", elements: [] }),
    } as unknown as typeof here.gateway,
    seat: personSeat(person, botId),
    actor: { id: person, userId: person, initiator: by },
    machine: "device",
    waits: { store: {}, maxMs: 5000, pollMs: 10 },
  } as unknown as Parameters<typeof createHeadlessComputerTools>[0]);
  const call = (name: string, args: object) =>
    runAsTenant(person, () => {
      const toolCallId = randomUUID();
      const context = {
        runId,
        threadId,
        toolCallId,
        toolName: name,
        args,
        messages: [],
      } as unknown as ApprovalContinuation;
      const tool = tools.find(({ definition }) => definition.name === name);
      return withApprovalContext(context, () =>
        (tool as NonNullable<typeof tool>).execute(args, {
          toolCallId,
          signal: new AbortController().signal,
        }),
      );
    });
  const helped = call("computer_request_help", { reason: "请过一下验证" });
  await poll(() => request.id !== "");
  return {
    handBack: async () => {
      await settle(5);
      request = {
        ...request,
        status: "completed",
        finishedAt: new Date().toISOString(),
      };
      expect(await helped).toMatchObject({ handoffStatus: "completed" });
      await settle(5);
    },
    runs: (command: string) =>
      outcome(call("computer_run_command", { command })),
  };
}

/** What the person does while the tool waits, and why nothing more is done although they hand back. */
const MEANWHILE: Record<
  string,
  { does: (here: World, taskId: string) => Promise<unknown>; why?: CalledOff }
> = {
  "paused and resumed": {
    does: async (here) => {
      await here.back.pause();
      await here.back.resume();
    },
  },
  "paused, and not resumed": {
    does: (here) => here.back.pause(),
    why: "paused",
  },
  "paused and resumed, the task cancelled": {
    does: async (here, taskId) => {
      await here.back.pause();
      await here.back.resume();
      await here.back.cancel(taskId);
    },
    why: "ended",
  },
  "「停止」": { does: (here) => here.back.stop(), why: "stopped" },
  "「暂不」": { does: (here) => here.back.later(), why: "declined" },
};
for (const [what, { does, why }] of Object.entries(MEANWHILE))
  for (const there of [false, true])
    test(`${what} while a tool waited for its person on the spot, who hands back then: what follows on a computer that is ${there ? "there" : "away"} is ${why ? "not " : ""}done`, async () => {
      const here = await world(
        `spot-${Object.keys(MEANWHILE).indexOf(what)}-${there}`,
      );
      if (there) here.comesOnline();
      const runId = await here.turn();
      const taskId = await here.card(runId);
      await here.asks("echo before", { runId });
      const spot = await onTheSpot(here, { runId });
      await does(here, taskId);
      await spot.handBack();
      expect(await spot.runs("echo after")).toBe(why ? notDone(why) : "queued");
      if (!there) here.comesOnline();
      await poll(async () => (await queue.pending(here.target)) === 0);
      expect(here.ran).toEqual([
        ...(there ? ["echo before"] : []),
        ...(why ? [] : ["echo after"]),
      ]);
    });

test("a turn its person came back to on the spot after a pause goes on as another one: it is let do what they came back for", async () => {
  const here = await world("spot-goes-on");
  const runId = await here.turn();
  const spot = await onTheSpot(here, { runId });
  await here.back.pause();
  await here.back.resume();
  await spot.handBack();
  const waited = { initiator: { kind: "person" as const }, runId };
  const by = carriedOnBy(waited.initiator, goesOn(waited, undefined));
  const next = await here.turn();
  expect(await outcome(here.asks("echo goes-on", { by, runId: next }))).toBe(
    "queued",
  );
  // Which waits for them on the spot as well.
  const again = await onTheSpot(here, { runId: next, by });
  await here.back.pause();
  await here.back.resume();
  await again.handBack();
  expect(await again.runs("echo again")).toBe("queued");
  // And it goes on once more without them.
  const third = carriedOnBy(
    waited.initiator,
    goesOn({ initiator: by, runId: next }, undefined),
  );
  expect(
    await outcome(
      here.asks("echo third", { by: third, runId: await here.turn() }),
    ),
  ).toBe("queued");
});

test("a subagent waited for the person on the spot, who paused and resumed the employee and hands back then: it goes on, and so does the turn that sent it out", async () => {
  const here = await world("spot-subagent");
  const runId = await here.turn();
  await askedFrom.run({ threadId: here.threadId, runId }, async () => {
    const spot = await onTheSpot(here, {
      runId: randomUUID(),
      in: { botId: here.botId, threadId: randomUUID() },
    });
    await here.back.pause();
    await here.back.resume();
    await spot.handBack();
    expect(await spot.runs("echo subagent")).toBe("queued");
  });
  expect(await outcome(here.asks("echo sent-it-out", { runId }))).toBe(
    "queued",
  );
});

test("two subagents waited for the person on the spot, and the earlier hand-back is heard of last: the turn that sent them out goes on", async () => {
  const here = await world("spot-two-subagents");
  const runId = await here.turn();
  const earlier = new Date().toISOString();
  await settle(5);
  await here.back.pause();
  await here.back.resume();
  await settle(5);
  noteCameBack(runId, new Date().toISOString());
  noteCameBack(runId, earlier);
  expect(await outcome(here.asks("echo sent-them-out", { runId }))).toBe(
    "queued",
  );
  await here.back.pause();
  expect(await outcome(here.asks("echo paused", { runId }))).not.toBe("queued");
});

for (const way of ["stop", "later", "pause"] as const)
  test(`a step approved after they had handed back on the spot and then said ${way}: it is done`, async () => {
    const here = await world(`spot-approved-${way}`);
    const runId = await here.turn();
    await (await onTheSpot(here, { runId })).handBack();
    await here.back[way]();
    if (way === "pause") await here.back.resume();
    expect(await outcome(here.asks("echo refused", { runId }))).toBe(
      notDone(TAKEN[way]),
    );
    await settle(5);
    const at = await here.as(() => momentAgo(database, 0));
    const by = carriedOnBy({ kind: "person" }, { at });
    expect(await outcome(here.asks("echo approved", { by, runId }))).toBe(
      "queued",
    );
  });

for (const [what, { why, given, turns }] of Object.entries(SWITCHED))
  test(`a ${what} switched off while a tool of it waited for its person on the spot: what follows is done once they have handed back, until it is switched off again`, async () => {
    const here = await world(`spot-off-${what.replace(/\W/g, "")}`);
    const { id, by } = await given(here);
    const spot = await onTheSpot(here, { runId: await here.turn(), by });
    await here.as(() => turns(here, id, false));
    await spot.handBack();
    expect(await spot.runs("echo after")).toBe("queued");
    await here.as(() => turns(here, id, true));
    await here.as(() => turns(here, id, false));
    expect(await spot.runs("echo later")).toBe(notDone(why));
  });

/** The steps of the person's flows, driven: each runs a command on the computer, in a conversation of its own. */
function drives(here: World) {
  const said: string[] = [];
  stepOf.set(here.tenant, async ({ agentId, stepRunRef, runId }) => {
    const threadId = `group-run-${stepRunRef}`;
    await here.as(() =>
      database
        .insert(threads)
        .values({ id: threadId, agentId, messagesSnapshot: [] })
        .onConflictDoNothing(),
    );
    said.push(
      await outcome(
        here.asks(`echo step-${said.length + 1}`, {
          in: { botId: agentId, threadId },
          by: crew(runId),
          runId: await here.turn(threadId, agentId),
        }),
      ),
    );
  });
  const settles = async (
    how: "answered" | "skipped",
    flowId: string,
    runId: string,
  ) => {
    const [asked] = await flows.confirmations(here.tenant, flowId, runId);
    const of = [here.tenant, flowId, runId, asked?.id ?? ""] as const;
    const requestId = randomUUID();
    if (how === "answered")
      await flows.answer(...of, { requestId, answer: "继续" });
    else await flows.skipConfirmation(...of, { requestId });
  };
  return {
    said,
    settles,
    on: (runId: string) => pipeline.advance({ tenantId: here.tenant, runId }),
  };
}
/** A flow that runs another one inside, and what of it has begun. */
async function nested(here: World) {
  const inner = await here.as(() => saved(here));
  const outer = await flowing(here, [
    {
      id: "nest",
      kind: "flow",
      targetFlowId: inner.id,
      targetRevision: inner.revision,
      inputMap: {},
      outputKey: "nested",
    },
    worker(here, "nested"),
  ]);
  const driven = drives(here);
  await driven.on(outer.runId);
  const [run] = await here.as(() =>
    database
      .select({ id: groupTaskRuns.id })
      .from(groupTaskRuns)
      .where(eq(groupTaskRuns.parentRunId, outer.runId)),
  );
  if (!run) throw new Error("the flow inside did not start");
  await driven.on(run.id);
  return { ...driven, outer, flowId: inner.id, runId: run.id };
}

for (const settled of ["answered", "skipped"] as const)
  for (const first of [true, false])
    test(`a flow asks its person whether to go on, and its automation is switched off ${first ? "before" : "after"} it is ${settled}: the rest of that run is ${first ? "" : "not "}done`, async () => {
      const here = await world(`flow-${settled}-${first}`);
      const flow = await flowing(here);
      const { said, on, settles } = drives(here);
      await on(flow.runId);
      const off = () => here.as(() => automated.setEnabled(flow.id, false));
      if (first) await off();
      await settle(5);
      // The server's own clock says otherwise.
      setSystemTime(new Date(Date.now() + (first ? -3000 : 3000)));
      await settles(settled, flow.flowId, flow.runId).finally(() =>
        setSystemTime(),
      );
      await settle(5);
      if (!first) await off();
      await settle(5);
      await on(flow.runId);
      expect(said).toEqual([
        "queued",
        first ? "queued" : notDone("automation"),
      ]);
      here.comesOnline();
      await poll(async () => (await queue.pending(here.target)) === 0);
      expect(here.ran).toEqual(first ? ["echo step-2"] : []);
    });

test("a flow inside another asks its person, who answers after the automation was switched off: the rest of both is done", async () => {
  const here = await world("flow-nested");
  const { said, on, settles, outer, flowId, runId } = await nested(here);
  await here.as(() => automated.setEnabled(outer.id, false));
  await settle(5);
  await settles("answered", flowId, runId);
  await settle(5);
  await on(runId);
  await on(outer.runId);
  expect(said).toEqual(["queued", "queued", "queued"]);
});

for (const late of [false, true])
  test(`a step of a flow an older server queued ${late ? "just after" : "before"} the flow was aborted: not done. Of another flow: done`, async () => {
    const here = await world(`older-flow-${late}`);
    const [kept, aborted] = [await flowing(here), await flowing(here)];
    const { on } = drives(here);
    await on(kept.runId);
    await on(aborted.runId);
    await asOlder(here);
    await pipeline.abort({ tenantId: here.tenant, runId: aborted.runId });
    if (late)
      await here.as(() =>
        database
          .update(workItems)
          .set({ createdAt: sql`clock_timestamp()` })
          .where(like(workItems.kind, "runner.action/%")),
      );
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    expect(here.ran).toEqual(["echo step-1"]);
  });

test("a step an older server queued for a flow that is over, and the flow around it aborted since: not done", async () => {
  const here = await world("older-nested");
  const { said, on, settles, outer, flowId, runId } = await nested(here);
  await settles("answered", flowId, runId);
  await on(runId);
  expect(said).toEqual(["queued", "queued"]);
  await asOlder(here);
  await pipeline.abort({ tenantId: here.tenant, runId: outer.runId });
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual([]);
});

test("「停止」 that gets here only once the next turn has begun takes back the turn it was pressed on, and nothing of that one", async () => {
  const here = await world("overtaken");
  const stopped = await here.turn();
  await here.asks("echo stopped", { runId: stopped });
  await settle(5);
  const next = await here.turn();
  await here.asks("echo next", { runId: next });
  await here.back.stopAgo(0, stopped);
  expect(await outcome(here.asks("echo stopped-too", { runId: stopped }))).toBe(
    notDone("stopped"),
  );
  await here.asks("echo next-too", { runId: next });
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  await here.asks("echo next-there", { runId: next });
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual(["echo next", "echo next-too", "echo next-there"]);
});

test("「停止」 written down in the very moment the next turn begins is about the turn it was pressed on, and what they approved until then", async () => {
  const here = await world("same-moment");
  const stopped = await here.turn();
  await settle(10);
  const at = await here.as(() => momentAgo(database, 0));
  // Found no later turn, whose row was being written.
  await here.back.stopAgo(0, stopped);
  const next = await here.turn();
  await here.as(() =>
    database
      .update(threadRuns)
      .set({
        createdAt: sql`(select finished_at from ${workItems}
          where key = ${`${here.tenant}/thread:${here.threadId}`}) - interval '3 milliseconds'`,
      })
      .where(eq(threadRuns.id, next)),
  );
  expect(await outcome(here.asks("echo next", { runId: next }))).toBe("queued");
  const approved = carriedOnBy({ kind: "person" }, { at });
  for (const asked of [
    { runId: stopped },
    { runId: await here.turn(), by: approved },
  ])
    expect(await outcome(here.asks("echo stopped", asked))).toBe(
      notDone("stopped"),
    );
});

test("「停止」 said to have been pressed before its turn began is about that turn all the same", async () => {
  const here = await world("slow-clock");
  const runId = await here.turn();
  await here.asks("echo stopped", { runId });
  await here.back.stopAgo(60_000, runId);
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual([]);
});

test("an earlier 「停止」 that gets through only after a later one changes nothing about the later one", async () => {
  const here = await world("late");
  const runId = await here.turn();
  await here.back.stop();
  await here.back.stopAgo(60_000);
  expect(await outcome(here.asks("echo stopped", { runId }))).toBe(
    notDone("stopped"),
  );
});

test("an employee reset: what it had waiting in a conversation the reset leaves alone is called off too", async () => {
  const here = await world("reset-elsewhere");
  await here.asks("echo elsewhere", {
    in: { botId: here.botId, threadId: here.beside.threadId },
  });
  await here.as(() => reset(here));
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual([]);
});

test("「停止」 sent again takes back the turn it was pressed for, not the one after it", async () => {
  const here = await world("again");
  const stopped = await here.turn();
  await here.asks("echo stopped", { runId: stopped });
  await here.back.stop();
  const pressed = Date.now();
  await settle(50);
  const next = await here.turn();
  await here.asks("echo next", { runId: next });
  await here.back.stopAgo(Date.now() - pressed);
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual(["echo next"]);
});

test("「暂不」 and another computer picked leave alone what is asked for afterwards, and what waits for that one", async () => {
  const here = await world("card");
  const onNew = { tenantId: here.tenant, deviceId: "new" };
  await queue.enqueue(onNew, {
    key: "new",
    action: "exec",
    payload: { command: "echo on-new" },
    origin: {
      botId: here.botId,
      actorId: here.tenant,
      threadId: here.threadId,
    },
  });
  await here.asks("echo on-old");
  await store.goesOn(here.tenant, {
    card: "card",
    conversation: here.channelId,
    deviceId: "new",
    choose: false,
    byItself: false,
  });
  expect(await queue.pending(here.target)).toBe(0);
  expect(await queue.pending(onNew)).toBe(1);
  await store.sayOnCard(here.tenant, {
    card: "card-2",
    conversation: here.channelId,
    said: "later",
  });
  expect(await queue.pending(onNew)).toBe(0);
  await here.asks("echo later", { runId: await here.turn() });
  here.comesOnline();
  await poll(() => here.ran.length > 0);
  expect(here.ran).toEqual(["echo later"]);
});

test("another computer picked in one conversation: what waited there for the old one is not done, and what the others of the same employee wait for is", async () => {
  const here = await world("moved-here");
  const second = { botId: here.botId, threadId: randomUUID() };
  await here.as(() =>
    database.insert(threads).values({
      id: second.threadId,
      agentId: here.botId,
      messagesSnapshot: [],
    }),
  );
  const pick = (deviceId: string) =>
    store.goesOn(here.tenant, {
      card: `card-${deviceId}`,
      conversation: here.channelId,
      deviceId,
      choose: false,
      byItself: false,
    });
  const runId = await here.turn();
  const theirs = {
    in: second,
    runId: await here.turn(second.threadId),
  };
  await here.asks("echo asked-here", { runId });
  await here.asks("echo elsewhere", theirs);
  await here.asks("echo beside", { in: here.beside });
  await pick("new");
  // Told at once, not when the old one comes back, which may be never.
  await poll(async () => (await here.told()).length === 1);
  expect(await here.told()).toEqual([voided("echo asked-here", "moved")]);
  // Asked for before, and only now on its way to the old one.
  expect(await outcome(here.asks("echo on-its-way", { runId }))).toBe(
    notDone("moved"),
  );
  expect(await outcome(here.asks("echo elsewhere-too", theirs))).toBe("queued");
  // Picked again, that turn goes on there.
  await pick(here.target.deviceId);
  expect(await outcome(here.asks("echo back", { runId }))).toBe("queued");
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual([
    "echo elsewhere",
    "echo beside",
    "echo elsewhere-too",
    "echo back",
  ]);
  expect(
    (await here.told(second.threadId)).filter((line) => line.includes("作废")),
  ).toEqual([]);
});

/**
 * Something this conversation handed to a colleague, who works on it in a thread nobody is shown. `to`: an
 * employee somebody else shares.
 */
async function handedOver(
  { as, beside, tenant, threadId, turn }: World,
  to = beside.botId,
  by?: Parameters<typeof board.opened>[0]["handedOnBy"],
) {
  const scratch = { botId: to, threadId: randomUUID() };
  await as(() =>
    database.insert(threads).values({
      id: scratch.threadId,
      agentId: scratch.botId,
      messagesSnapshot: [],
    }),
  );
  const runId = await turn(scratch.threadId, scratch.botId);
  await as(() =>
    board.opened({
      tenantId: tenant,
      title: "交给同事的活",
      executorAgentId: scratch.botId,
      source: "handoff",
      channelRef: threadId,
      runRef: runId,
      ...(by ? { handedOnBy: by } : {}),
    }),
  );
  return { ...scratch, runId };
}

test("another computer picked where something was handed to a colleague: what the colleague waits for goes along, and is told where it was asked for", async () => {
  const here = await world("moved-handed-over");
  const { runId, ...scratch } = await handedOver(here);
  const pick = (deviceId: string) =>
    store.goesOn(here.tenant, {
      card: `card-${deviceId}`,
      conversation: here.channelId,
      deviceId,
      choose: false,
      byItself: false,
    });
  const before = { in: scratch, runId };
  await here.asks("echo handed-over", before);
  await here.asks("echo beside", { in: here.beside });
  await pick("new");
  await poll(async () => (await here.told(scratch.threadId)).length === 1);
  await poll(async () => (await here.toldOfColleague()).length === 1);
  expect(await here.toldOfColleague()).toEqual([
    `交给同事做的那件事里，${voided("echo handed-over", "moved")}`,
  ]);
  expect(await outcome(here.asks("echo on-its-way", before))).toBe(
    notDone("moved"),
  );
  await pick(here.target.deviceId);
  expect(await outcome(here.asks("echo back", before))).toBe("queued");
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual(["echo beside", "echo back"]);
});

test("「暂不」 where something was handed to a colleague: what they wait for and their next step are not done, and what is handed over afterwards is", async () => {
  const here = await world("later-handed-over");
  const { runId, ...scratch } = await handedOver(here);
  const before = { in: scratch, runId };
  await here.asks("echo handed-over", before);
  await here.asks("echo beside", { in: here.beside });
  await here.back.later();
  await poll(async () => (await here.toldOfColleague()).length === 1);
  expect(await here.toldOfColleague()).toEqual([
    `交给同事做的那件事里，${voided("echo handed-over", "declined")}`,
  ]);
  expect(await outcome(here.asks("echo on-its-way", before))).toBe(
    notDone("declined"),
  );
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(await outcome(here.asks("echo next", before))).toBe(
    notDone("declined"),
  );
  const { runId: afterwards, ...again } = await handedOver(here);
  await here.asks("echo afterwards", { in: again, runId: afterwards });
  expect(here.ran).toEqual(["echo beside", "echo afterwards"]);
});

for (const how of ["「暂不」", "a pause, over by then,"])
  test(`${how} after something was handed over and before the colleague begins: nothing of it is done on the computer`, async () => {
    const why = how === "「暂不」" ? "declined" : "paused";
    const here = await world(`before-begun-${why}`);
    const { beside } = here;
    const by = { runId: await here.turn() };
    if (why === "declined") await here.back.later();
    else {
      const lifecycle = createBotLifecycleStore(database);
      await here.as(() => lifecycle.pause(here.tenant, beside.botId));
      await here.as(() => lifecycle.resume(here.tenant, beside.botId));
    }
    const { runId, ...colleague } = await handedOver(here, beside.botId, by);
    const asked = { in: colleague, runId };
    expect(await outcome(here.asks("echo away", asked))).toBe(notDone(why));
    here.comesOnline();
    expect(await outcome(here.asks("echo there", asked))).toBe(notDone(why));
    // Nor by whoever that colleague asks in turn.
    const nested = { ...here, threadId: colleague.threadId };
    const third = await handedOver(nested, beside.botId, {
      runId,
    });
    expect(
      await outcome(here.asks("echo third", { in: third, runId: third.runId })),
    ).toBe(notDone(why));
    expect(here.ran).toEqual([]);
    // They allow a step of it now: that, and what its turn goes on with, they want.
    const at = await here.as(() => momentAgo(database, 0));
    await here.asks("echo allowed", {
      ...asked,
      by: carriedOnBy({ kind: "person" }, { at }),
    });
    const next = await handedOver(nested, beside.botId, {
      runId,
      resumed: { at },
    });
    await here.asks("echo handed on", { in: next, runId: next.runId });
    // And so they do what they ask for from now on.
    const again = await handedOver(here, beside.botId, {
      runId: await here.turn(),
    });
    await here.asks("echo afterwards", { in: again, runId: again.runId });
    expect(here.ran).toEqual([
      "echo allowed",
      "echo handed on",
      "echo afterwards",
    ]);
  });

for (const whose of ["their own", "somebody else's, who did that"])
  test(`a colleague, ${whose}, paused and back at work before they are sent something, in the middle of the turn that sends it: it is done`, async () => {
    const shared = whose !== "their own";
    const here = await world(`paused-before-${shared}`);
    const theirs = shared ? await world("pauses-before") : here;
    if (shared)
      await theirs.as(() =>
        database
          .update(agentProfiles)
          .set({ visibility: "public" })
          .where(eq(agentProfiles.agentId, theirs.beside.botId)),
      );
    const { botId } = theirs.beside;
    const turn = await here.turn();
    const pauses = async () => {
      const lifecycle = createBotLifecycleStore(database);
      await theirs.as(() => lifecycle.pause(theirs.tenant, botId));
      await theirs.as(() => lifecycle.resume(theirs.tenant, botId));
    };
    const sent = async () =>
      new Date(await here.as(() => momentAgo(database, 0)));
    const begins = async (sentAt: Date) => {
      const { runId, ...colleague } = await handedOver(here, botId, {
        runId: turn,
        sentAt,
      });
      return { in: colleague, runId, person: here.tenant };
    };
    theirs.comesOnline();
    await pauses();
    await settle(2);
    const asked = await begins(await sent());
    await theirs.asks("echo sent after", asked);
    // And one from after they were sent it is about it, also where it is over when they begin.
    const before = await sent();
    await settle(2);
    await pauses();
    expect(
      await outcome(theirs.asks("echo sent before", await begins(before))),
    ).toBe(notDone(shared ? "withdrawn" : "paused"));
    expect(theirs.ran).toEqual(["echo sent after"]);
  });

/*
 * Allowed, it may have to wait its turn: another approval of the same conversation is still gone on with. A
 * pause in between is about what they allowed, as the one right after it is. Whose employee it is never said
 * anything about it, and had them back at work before they were sent it.
 */
for (const pauses of ["the one who allowed it", "the employee's owner"])
  test(`a hand-over they allowed waits before it is sent, and ${pauses} pauses the colleague meanwhile, over by then`, async () => {
    const own = pauses === "the one who allowed it";
    const here = await world(`allowed-waits-${own}`);
    const theirs = await world(`allowed-waits-for-${own}`);
    await theirs.as(() =>
      database
        .update(agentProfiles)
        .set({ visibility: "public" })
        .where(eq(agentProfiles.agentId, theirs.beside.botId)),
    );
    const now = async () =>
      new Date(await here.as(() => momentAgo(database, 0)));
    const turn = await here.turn();
    const allowed = await now();
    await settle(2);
    const lifecycle = createBotLifecycleStore(database);
    const by = own ? here : theirs;
    const colleagues = [
      theirs.beside.botId,
      ...(own ? [here.beside.botId] : []),
    ];
    for (const botId of colleagues) {
      await by.as(() => lifecycle.pause(by.tenant, botId));
      await by.as(() => lifecycle.resume(by.tenant, botId));
    }
    await settle(2);
    const sentAt = await now();
    theirs.comesOnline();
    here.comesOnline();
    for (const botId of colleagues) {
      const does = async (what: string, allowedAt?: Date) => {
        const { runId, ...colleague } = await handedOver(here, botId, {
          runId: turn,
          sentAt,
          ...(allowedAt ? { allowedAt: allowedAt.toISOString() } : {}),
        });
        const where = botId === here.beside.botId ? here : theirs;
        return outcome(
          where.asks(what, { in: colleague, runId, person: here.tenant }),
        );
      };
      const said = await does("echo allowed", allowed);
      if (own) expect(said).toBe(notDone("paused"));
      // Nobody was asked about this one: they were back at work before they were sent it.
      await does("echo not asked");
    }
    const ran = own ? ["echo not asked"] : ["echo allowed", "echo not asked"];
    expect(theirs.ran).toEqual(ran);
    expect(here.ran).toEqual(own ? ran : []);
  });

for (const how of ["answered before it", "nobody came back to"])
  test(`「暂不」, and a turn that goes on later, ${how}, hands something over: not done on the computer`, async () => {
    const here = await world(`later-goes-on-${how.slice(0, 3)}`);
    const first = await here.turn();
    const at = await here.as(() => momentAgo(database, 0));
    await here.back.later();
    here.comesOnline();
    const { runId, ...colleague } = await handedOver(here, here.beside.botId, {
      runId: await here.turn(),
      resumed: how.startsWith("answered") ? { at } : { turn: first },
    });
    expect(
      await outcome(here.asks("echo next", { in: colleague, runId })),
    ).toBe(notDone("declined"));
    expect(here.ran).toEqual([]);
  });

test("「暂不」, and then going on with the same computer, before the colleague begins: it is done", async () => {
  const here = await world("later-and-on");
  const by = { runId: await here.turn() };
  await here.back.later();
  await store.goesOn(here.tenant, {
    card: "card-again",
    conversation: here.channelId,
    deviceId: here.target.deviceId,
    choose: false,
    byItself: false,
  });
  here.comesOnline();
  const { runId, ...colleague } = await handedOver(here, here.beside.botId, by);
  await here.asks("echo goes-on", { in: colleague, runId });
  expect(here.ran).toEqual(["echo goes-on"]);
});

for (const how of ["another of their own computers", "「暂不」"])
  test(`handed to an employee somebody else shares, and then ${how} in the conversation: what is done on the other person's computer goes on`, async () => {
    const name = how === "「暂不」" ? "later" : "moved";
    const here = await world(`shared-${name}`);
    const theirs = await world(`shares-${name}`);
    await theirs.as(() =>
      database
        .update(agentProfiles)
        .set({ visibility: "public" })
        .where(eq(agentProfiles.agentId, theirs.botId)),
    );
    const { runId, ...scratch } = await handedOver(here, theirs.botId);
    const asked = { in: scratch, runId, person: here.tenant };
    await theirs.asks("echo waits", asked);
    if (name === "later") await here.back.later();
    else
      await store.goesOn(here.tenant, {
        card: "card-new",
        conversation: here.channelId,
        deviceId: "new",
        choose: false,
        byItself: false,
      });
    expect(await queue.pending(theirs.target)).toBe(1);
    theirs.comesOnline();
    await poll(async () => (await queue.pending(theirs.target)) === 0);
    await theirs.asks("echo next", asked);
    expect(theirs.ran).toEqual(["echo waits", "echo next"]);
  });

test("handed to an employee somebody else shares, whose account is disabled and enabled again: whoever handed it over reads that it was not done, and nothing of that account", async () => {
  const here = await world("shared-out");
  const theirs = await world("shares-out");
  await theirs.as(() =>
    database
      .update(agentProfiles)
      .set({ visibility: "public" })
      .where(eq(agentProfiles.agentId, theirs.botId)),
  );
  const { runId, ...scratch } = await handedOver(here, theirs.botId);
  await theirs.asks("echo waits", {
    in: scratch,
    runId,
    person: here.tenant,
  });
  await suspendTenant(database, theirs.tenant, { id: "boss" });
  await runAsTenant("platform", () =>
    recordAuditEvent(createAuditStore(database), {
      eventType: "platform.tenant_suspended",
      targetType: "person",
      targetId: theirs.tenant,
      initiator: PERSON_INITIATOR,
      payload: {},
    }),
  );
  await restoreTenant(database, theirs.tenant);
  theirs.comesOnline();
  await poll(async () => (await here.toldOfColleague()).length === 1);
  const line = voided("echo waits", "withdrawn");
  expect(await here.told(scratch.threadId)).toEqual([line]);
  expect(await here.toldOfColleague()).toEqual([
    `交给同事做的那件事里，${line}`,
  ]);
  expect(theirs.ran).toEqual([]);
});

test("a conversation says which computer it uses and how many steps going on with another one gives up, to its own person only", async () => {
  const here = await world("moved-counted");
  const { runId, ...scratch } = await handedOver(here);
  const [oldRow, newRow] = await here.as(() =>
    database
      .insert(registeredDevices)
      .values(
        ["old", "new"].map((deviceId) => ({
          deviceId,
          name: deviceId,
          tokenHash: `${deviceId}-${here.tenant}`,
          lastSeenAt: new Date(),
        })),
      )
      .returning({ id: registeredDevices.id }),
  );
  const asked = (tenant = here.tenant) =>
    store.inConversation(tenant, here.channelId);
  expect(await asked()).toEqual({ uses: null, waiting: {} });
  await here.asks("echo asked-here");
  await here.asks("echo handed-over", { in: scratch, runId });
  await here.asks("echo beside", { in: here.beside });
  // Nobody said which one yet.
  expect(await asked()).toEqual({
    uses: null,
    waiting: { [String(oldRow?.id)]: 2 },
  });
  expect(await asked((await world("moved-nosy")).tenant)).toEqual({
    uses: null,
    waiting: {},
  });
  await store.goesOn(here.tenant, {
    card: "card-new",
    conversation: here.channelId,
    deviceId: "new",
    choose: false,
    byItself: false,
  });
  expect(await asked()).toEqual({ uses: String(newRow?.id), waiting: {} });
  expect(
    await store.inConversation(here.tenant, here.beside.channelId),
  ).toEqual({ uses: null, waiting: { [String(oldRow?.id)]: 1 } });
  // What the sidebar shows is the same: with nothing said there, where the conversation's latest task is done.
  const shown = ({ threadId } = here as { threadId: string }) =>
    store.usedInThread(here.tenant, threadId);
  expect([await shown(), await shown(here.beside)]).toEqual(["new", undefined]);
  await here.as(() =>
    board.opened({
      tenantId: here.tenant,
      title: "对话里的活",
      executorAgentId: here.beside.botId,
      source: "chat",
      channelRef: here.beside.channelId,
      runRef: randomUUID(),
      deviceId: "old",
    }),
  );
  expect([await shown(), await shown(here.beside)]).toEqual(["new", "old"]);
});

test("a question answered long after the switch: the turn that goes on does nothing on the old computer", async () => {
  const here = await world("moved-long-ago");
  const asking = await here.turn();
  await store.goesOn(here.tenant, {
    card: "card-new",
    conversation: here.channelId,
    deviceId: "new",
    choose: false,
    byItself: false,
  });
  await here.as(() =>
    database.execute(sql`update ${workItems} set finished_at = finished_at - interval '3 days'
      where tenant_id = ${here.tenant} and kind = 'work.taken-back'`),
  );
  await here.as(() =>
    database
      .update(threadRuns)
      .set({ createdAt: sql`now() - interval '4 days'` })
      .where(eq(threadRuns.id, asking)),
  );
  // The choice was made days ago and still stands: whoever picks a computer for that turn reads it.
  expect(
    await here.as(() => chosenFor(database, here.tenant, here.threadId)),
  ).toMatchObject({ deviceId: "new", removed: false });
  expect(await outcome(here.asks("echo old", { runId: asking }))).toBe(
    notDone("moved"),
  );
});

test("the owner picks another computer in their own conversation: what a colleague has waiting for the old one stays as it was", async () => {
  const here = await world("moved-owner");
  const colleague = await world("moved-colleague");
  await colleague.as(() =>
    database
      .update(threads)
      .set({ agentId: here.botId })
      .where(eq(threads.id, colleague.threadId)),
  );
  const theirs = {
    runId: await colleague.turn(colleague.threadId, here.botId),
    in: { botId: here.botId, threadId: colleague.threadId },
    person: colleague.tenant,
  };
  await here.asks("echo asked", theirs);
  await store.goesOn(here.tenant, {
    card: "card-new",
    conversation: here.channelId,
    deviceId: "new",
    choose: false,
    byItself: false,
  });
  expect(await outcome(here.asks("echo after", theirs))).toBe("queued");
  here.comesOnline();
  await poll(async () => (await queue.pending(here.target)) === 0);
  expect(here.ran).toEqual(["echo asked", "echo after"]);
});

/** A subagent's model: its first step runs a command, its second says so. */
class Scripted extends AbstractAgent {
  constructor(private readonly command: string) {
    super({ agentId: "scripted" });
  }
  override clone() {
    return this;
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    const { threadId, runId } = input;
    const id = randomUUID();
    const step = input.messages.some((message) => message.role === "tool")
      ? [
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: id,
            role: "assistant",
          },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: id,
            delta: "已经排队。",
          },
          { type: EventType.TEXT_MESSAGE_END, messageId: id },
        ]
      : [
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: id,
            toolCallName: "computer_run_command",
          },
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: id,
            delta: JSON.stringify({ command: this.command }),
          },
          { type: EventType.TOOL_CALL_END, toolCallId: id },
        ];
    return new Observable((out) => {
      for (const event of [
        { type: EventType.RUN_STARTED, threadId, runId },
        ...step,
        { type: EventType.RUN_FINISHED, threadId, runId },
      ])
        out.next(event as BaseEvent);
      out.complete();
    });
  }
}

for (const how of ["stop", "cancel"] as const)
  test(`what a subagent queued goes with the conversation that sent it out: ${how}`, async () => {
    const here = await world(`subagent-${how}`);
    const runId = await here.turn();
    const taskId = await here.card(runId);
    const subagents = createSubagents({
      turn: {
        admission: serverTurnAdmission,
        intelligence: createLocalThreadPlatform(runner),
        runner,
        toolsForTurn: async ({
          ownerUserId,
          agentId,
          initiator,
        }: {
          ownerUserId: string;
          agentId: string;
          initiator?: AuditInitiator;
        }) =>
          createHeadlessComputerTools({
            gateway: here.gateway,
            seat: personSeat(ownerUserId, agentId),
            actor: { id: ownerUserId, userId: ownerUserId, initiator },
            machine: "device",
          }),
      },
      buildAgentFor: async () => new Scripted("echo by-subagent"),
      withdrawApprovals: async () => undefined,
    } as unknown as Parameters<typeof createSubagents>[0]);
    const tool = subagents.toolForRun({
      actorId: here.tenant,
      botId: here.botId,
      threadId: here.threadId,
      runId,
      initiator: { kind: "person" },
    } as Parameters<typeof subagents.toolForRun>[0]);
    await here.as(() =>
      tool.execute({ task: "部署", answer: "一句话" }, {
        toolCallId: randomUUID(),
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof tool.execute>[1]),
    );
    expect(await queue.pending(here.target)).toBe(1);
    await here.back[how](taskId);
    here.comesOnline();
    await poll(async () => (await here.told()).length === 1);
    expect(await here.told()).toEqual([
      voided("echo by-subagent", how === "stop" ? "stopped" : "ended"),
    ]);
    expect(here.ran).toEqual([]);
  });

for (const who of ["colleague", "owner"] as const)
  test(`what a colleague asked of somebody's employee, taken back by the ${who}: they hear of it in their own conversation`, async () => {
    const here = await world(`colleague-${who}`);
    const colleague = await world(`colleague-${who}-theirs`);
    const inTheirs = { botId: here.botId, threadId: colleague.threadId };
    await colleague.as(() =>
      database
        .update(threads)
        .set({ agentId: here.botId })
        .where(eq(threads.id, colleague.threadId)),
    );
    const told = () => here.told(colleague.threadId, colleague.tenant);
    await here.asks("echo asked", { in: inTheirs, person: colleague.tenant });
    await here.asks("echo own");
    if (who === "colleague") await colleague.back.stop();
    else {
      await here.back.pause();
      await here.back.resume();
    }
    here.comesOnline();
    await poll(async () => (await queue.pending(here.target)) === 0);
    await poll(async () => (await told()).length === 1);
    // Why the owner stopped it is not the colleague's to read.
    expect(await told()).toEqual([
      voided("echo asked", who === "colleague" ? "stopped" : "withdrawn"),
    ]);
    expect(here.ran).toEqual(who === "colleague" ? ["echo own"] : []);
  });

test("a colleague waits on the spot with somebody's employee, whose owner pauses and resumes it meanwhile: it goes on once they hand back", async () => {
  const here = await world("spot-owner");
  const colleague = await world("spot-colleague");
  const runId = await colleague.turn(colleague.threadId, here.botId);
  const theirs = {
    runId,
    in: { botId: here.botId, threadId: colleague.threadId },
    person: colleague.tenant,
  };
  const spot = await onTheSpot(here, theirs);
  await here.back.pause();
  await here.back.resume();
  expect(await outcome(here.asks("echo before", theirs))).toBe(
    notDone("withdrawn"),
  );
  await spot.handBack();
  expect(await spot.runs("echo after")).toBe("queued");
});

test("whether work was taken back is looked up by its own keys, however many others have taken theirs back", async () => {
  const here = await world("by-key");
  const many = sql`${workItems.tenantId} = ${here.tenant} and ${workItems.key} like 'many-%'`;
  await here.as(() =>
    database.execute(sql`
      insert into ${workItems} (tenant_id, kind, key, finished_at)
      select ${here.tenant}, 'work.taken-back', 'many-' || ${suite}::text || n, clock_timestamp()
      from generate_series(1, 5000) n`),
  );
  // As autovacuum does on a running system. While the statistics know of no mark at all, both indexes look
  // as good, and which one is taken is chance.
  const ownerUrl = new URL(process.env.TEST_DATABASE_ADMIN_URL ?? "");
  ownerUrl.pathname = new URL(testDatabaseUrl()).pathname;
  const owner = createDatabase(ownerUrl.toString(), { max: 1 });
  await owner.$client.unsafe("analyze work_items");
  await owner.$client.end();
  type Node = { "Relation Name"?: string; "Index Cond"?: string } & {
    Plans?: Node[];
  };
  /** A bitmap scan reads the table in one node, and its index in those below. */
  const indexed = (node: Node): string[] => [
    ...(node["Index Cond"] ? [node["Index Cond"]] : []),
    ...(node.Plans ?? []).flatMap(indexed),
  ];
  const marksRead: string[] = [];
  const walk = (node: Node) => {
    if (node["Relation Name"] === "work_items")
      marksRead.push(indexed(node).join(" ") || JSON.stringify(node));
    else node.Plans?.forEach(walk);
  };
  const explained = {
    execute: async (query: SQL) => {
      const [row] = await database.execute<{ "QUERY PLAN": [{ Plan: Node }] }>(
        sql`explain (format json) ${query}`,
      );
      walk((row as { "QUERY PLAN": [{ Plan: Node }] })["QUERY PLAN"][0].Plan);
      return [{ why: null }];
    },
  } as unknown as Parameters<typeof calledOff>[0];
  const wanted = [
    undefined,
    "goal:g",
    "routine:r",
    `firing:${randomUUID()}`,
    `run:${randomUUID()}`,
    `heartbeat:${randomUUID()}`,
  ];
  try {
    for (const by of wanted)
      await here.as(() =>
        calledOff(
          explained,
          here.tenant,
          {
            agentId: here.botId,
            threadId: here.threadId,
            runId: randomUUID(),
            by,
          },
          new Date(),
          "waiting",
        ),
      );
  } finally {
    await here.as(() => database.delete(workItems).where(many));
  }
  expect(marksRead).toHaveLength(wanted.length);
  for (const by of marksRead) expect(by).toContain("(key = ANY");
});

/** Their chat app: the delivery router and the runner as `index.ts` joins them, and the employee's turns held. */
async function inChatApp(here: World) {
  const place: Workplace = { told: [], said: [], doneAfterMs: null };
  const { runner: turns, runTurn } = conversationServer({
    database,
    name: `back-${randomUUID()}`,
    place,
  });
  const messages = createDeliveryStore(database);
  /** What a message from there does first: join the conversation the two of them used last. */
  const joins = () =>
    here.as(async () => {
      const channel = await conversations.direct(here.actor, here.botId);
      const [mapped] = await database
        .select({ threadId: intelligenceChannelMappings.threadId })
        .from(intelligenceChannelMappings)
        .where(eq(intelligenceChannelMappings.channelId, channel.id));
      if (!mapped) throw new Error("no thread");
      await messages.bind({
        ownerUserId: here.tenant,
        agentId: here.botId,
        channelId: channel.id,
        threadId: mapped.threadId,
        transport: "wecom",
        realm: suite,
        identity: here.tenant,
        address: here.tenant,
      });
    });
  const giveUp = async (
    tenantId: string,
    stopped: StoppedConversation | StoppedTurns,
  ) => {
    const computers = await runAsTenant(tenantId, () =>
      database.transaction((transaction) =>
        "threadId" in stopped
          ? giveUpWaiting(transaction, tenantId, stopped)
          : giveUpTurns(transaction, tenantId, stopped),
      ),
    );
    void tell(computers);
    return computers;
  };
  const router = createDeliveryRouter({
    store: messages,
    queue: createWorkQueue(database),
    owner: `back-${randomUUID()}`,
    authoriseScope: async () => true,
    scopeFor: async () => null,
    waiting: {
      line: createInboundLine(database),
      goingOn: async ({ threadId }, id) =>
        (await turns.waitsBehind(threadId, id)) !== undefined,
      stop: createChatStop(turns, giveUp),
      giveUpSaid: ({ ownerUserId, agentId }, bindingId) =>
        giveUp(ownerUserId, { bindingId, agentId }),
    },
    runTurn: async (input) => {
      if (input.text === NEEDS_APPROVAL)
        throw Object.assign(new Error("waiting for approval"), {
          name: "HeadlessToolSuspension",
          waiting: { kind: "approval", approvalId: randomUUID() },
        });
      return asPersonsMessage(input.runId, () =>
        runTurn({
          ownerUserId: input.ownerUserId,
          tenantId: input.tenantId,
          routineId: `delivery:${input.runId}`,
          runId: input.runId,
          agentId: input.agentId,
          threadId: input.threadId,
          instruction: input.text,
          userMessage: {
            id: `im-${input.runId}`,
            role: "user",
            content: input.text,
          },
          initiator: PERSON_INITIATOR,
          signal: input.signal,
          ...(input.onStarted ? { onStarted: input.onStarted } : {}),
        }),
      );
    },
    providers: {},
  });
  const say = async (text: string) => {
    await joins();
    const answer = await router.converse({
      transport: "wecom",
      realm: suite,
      identity: here.tenant,
      externalId: randomUUID(),
      text,
      signal: new AbortController().signal,
    });
    return JSON.stringify(answer);
  };
  /** They ask for something, and the employee has a command queued for the computer that is away. */
  const asksFor = async (text: string) => {
    const nth = place.told.length;
    const over = say(text);
    await poll(() => place.told.length > nth);
    const turn = place.told[nth];
    if (!turn) throw new Error("no turn");
    await here.asks(`echo ${text}`, { runId: turn.runId });
    return { over, turn };
  };
  /**
   * They asked for something that had to be approved, and did approve it: it goes on in a turn of its own, as
   * `approvals/resume-sweep.ts` has it go on.
   */
  const goesOnApproved = async () => {
    const { kind, inboxId } = JSON.parse(await say(NEEDS_APPROVAL));
    expect(kind).toBe("waiting");
    const nth = place.told.length;
    const toolCallId = randomUUID();
    const by = carriedOnBy(PERSON_INITIATOR, { at: new Date().toISOString() });
    const over = here
      .as(() =>
        oneAtATime(
          (turn) => turns.hold(turn),
          runTurn,
        )({
          ownerUserId: here.tenant,
          tenantId: here.tenant,
          agentId: here.botId,
          threadId: here.threadId,
          routineId: "approval",
          instruction: "",
          initiator: by,
          continuation: {
            snapshot: {
              runId: inboxId,
              threadId: here.threadId,
              toolCallId,
              toolName: "pay",
              args: {},
              messages: [
                { id: randomUUID(), role: "user", content: NEEDS_APPROVAL },
                {
                  id: randomUUID(),
                  role: "assistant",
                  content: "",
                  toolCalls: [
                    {
                      id: toolCallId,
                      type: "function",
                      function: { name: "pay", arguments: "{}" },
                    },
                  ],
                },
              ],
              state: {},
              context: [],
              forwardedProps: {},
            },
            result: { content: "付好了，接着通知老王" },
            messageId: randomUUID(),
          },
        } as Parameters<typeof runTurn>[0]),
      )
      .catch(() => undefined);
    await poll(() => place.told.length > nth);
    const turn = place.told[nth];
    if (!turn) throw new Error("no turn");
    return {
      over,
      turn,
      asks: (command: string) => here.asks(command, { runId: turn.runId, by }),
    };
  };
  return { place, say, asksFor, goesOnApproved };
}
const NEEDS_APPROVAL = "付这笔款";

test("「停下」 said in a chat app while the employee works: what it queued for the computer is not done either", async () => {
  const here = await world("chat-stop");
  const { say, asksFor } = await inChatApp(here);
  const { over } = await asksFor("contract");
  expect(await say("停下")).toContain("停下了");
  await over;
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual([]);
  expect((await here.told()).join()).toContain("停止");
  // Asked for again, it is done.
  const again = await asksFor("again");
  again.turn.finish();
  await again.over;
  await poll(() => here.ran.length > 0);
  expect(here.ran).toEqual(["echo again"]);
}, 20_000);

test("「停下」 said in a chat app when only the queued step is left: taken back and said so, not passed on to the employee", async () => {
  const here = await world("chat-stop-late");
  const { place, say, asksFor } = await inChatApp(here);
  const { over, turn } = await asksFor("contract");
  turn.finish();
  await over;
  expect(await say("停下")).toContain("停下了");
  expect(place.told).toHaveLength(1);
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual([]);
}, 20_000);

/** They open another conversation with the same employee on the page, and say something there. */
const talksElsewhere = (here: World) =>
  here.as(async () => {
    const channel = await conversations.create(here.actor, [here.botId]);
    const [mapped] = await database
      .select({ id: intelligenceChannelMappings.threadId })
      .from(intelligenceChannelMappings)
      .where(eq(intelligenceChannelMappings.channelId, channel.id));
    if (!mapped) throw new Error("no thread");
    await database
      .insert(threads)
      .values({ ...mapped, agentId: here.botId, messagesSnapshot: [] })
      .onConflictDoNothing();
    await conversations.recordActivity(
      here.actor,
      channel.id,
      { text: "something else", agentId: null, at: new Date() },
      { id: randomUUID() },
    );
  });

test("「停下」 said in a chat app that has since joined another conversation: the step it left in the first is taken back, and only that", async () => {
  const here = await world("chat-stop-moved");
  const { place, say, asksFor } = await inChatApp(here);
  await here.asks("echo page", { runId: await here.turn() });
  await here.asks("echo beside", {
    in: here.beside,
    runId: await here.turn(here.beside.threadId, here.beside.botId),
  });
  const { over, turn } = await asksFor("contract");
  turn.finish();
  await over;
  await talksElsewhere(here);
  expect(await say("停下")).toContain("停下了");
  expect(place.told).toHaveLength(1);
  const again = await asksFor("again");
  again.turn.finish();
  await again.over;
  here.comesOnline();
  await settle(500);
  expect(here.ran.toSorted()).toEqual([
    "echo again",
    "echo beside",
    "echo page",
  ]);
  const givenUp = (await here.told()).filter((line) => line.includes("作废"));
  expect(givenUp).toHaveLength(1);
  expect(givenUp[0]).toContain("echo contract");
}, 20_000);

test("「停下」 said in a chat app that has since joined another conversation: what it asked for in the first stops, what the page asked for there stays", async () => {
  const here = await world("chat-stop-beside");
  const { say, asksFor } = await inChatApp(here);
  await here.asks("echo page", { runId: await here.turn() });
  const { over, turn } = await asksFor("weekly");
  await talksElsewhere(here);
  expect(await say("停下")).toContain("「weekly」停下了");
  await over;
  expect(turn.state).toBe("aborted");
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual(["echo page"]);
}, 20_000);

test("「停下」 said in a chat app that has since joined another conversation: what it still had in line there is dropped, what the page asked for earlier stays", async () => {
  const here = await world("chat-stop-in-line");
  const { say, asksFor } = await inChatApp(here);
  await here.asks("echo page", { runId: await here.turn() });
  const { over, turn } = await asksFor("weekly");
  const next = say("tell them too");
  await settle(400);
  await talksElsewhere(here);
  const answer = await say("停下");
  expect(answer).toContain("「weekly」停下了");
  expect(answer).toContain("tell them too");
  await Promise.all([over, next]);
  expect(turn.state).toBe("aborted");
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual(["echo page"]);
}, 20_000);

test("「停下」 said in a chat app that has since joined another conversation: a step of what went on after an approval there is taken back", async () => {
  const here = await world("chat-stop-approved");
  const { say, goesOnApproved } = await inChatApp(here);
  const { over, turn, asks } = await goesOnApproved();
  await asks("echo queued");
  await talksElsewhere(here);
  // One more is on its way to the queue while they say it.
  const looked = Promise.withResolvers<void>();
  Object.assign(here.gate, { ms: 800, reached: looked.resolve });
  const onItsWay = asks("echo on its way").catch(() => undefined);
  await looked.promise;
  expect(await say("停下")).toContain(`「${NEEDS_APPROVAL}」停下了`);
  await over;
  expect(turn.state).toBe("aborted");
  await onItsWay;
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual([]);
}, 20_000);

test("「停下」 said in a chat app that has since joined another conversation: also once that has ended, with what it asked for besides", async () => {
  const here = await world("chat-stop-approved-over");
  const { say, asksFor, goesOnApproved } = await inChatApp(here);
  const approved = await goesOnApproved();
  await approved.asks("echo queued");
  approved.turn.finish();
  await approved.over;
  const { over, turn } = await asksFor("weekly");
  turn.finish();
  await over;
  await talksElsewhere(here);
  expect(await say("停下")).toContain("停下了");
  here.comesOnline();
  await settle(500);
  expect(here.ran).toEqual([]);
}, 20_000);

test("「停下」 said in a chat app just as the computer takes the step: it is not said to have stopped", async () => {
  const here = await world("chat-stop-taken");
  const { place, say, asksFor } = await inChatApp(here);
  const { over, turn } = await asksFor("contract");
  turn.finish();
  await over;
  const kind = runnerQueueKind(here.target);
  const taken = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const taking = here.as(() =>
    database.transaction(async (transaction) => {
      await transaction.execute(deviceLock(kind));
      await transaction
        .update(workItems)
        .set({ attempts: 1, claimedBy: "computer" })
        .where(eq(workItems.kind, kind));
      taken.resolve();
      await sent.promise;
    }),
  );
  await taken.promise;
  const passedOn = say("停下");
  await settle(300);
  sent.resolve();
  await taking;
  await poll(() => place.told.length === 2);
  const next = place.told[1];
  next?.finish();
  expect(await passedOn).not.toContain("停下了");
  if (next) await whenRunPersisted(next.runId);
}, 20_000);

test("「停下」 said in a chat app with nothing left to stop goes to the employee as before", async () => {
  const here = await world("chat-stop-none");
  const { place, say, asksFor } = await inChatApp(here);
  here.comesOnline();
  const { over, turn } = await asksFor("contract");
  await poll(() => here.ran.length === 1);
  turn.finish();
  await over;
  const passedOn = say("停下");
  await poll(() => place.told.length === 2);
  const next = place.told[1];
  expect(next?.text).toBe("停下");
  next?.finish();
  await passedOn;
  if (next) await whenRunPersisted(next.runId);
}, 20_000);
