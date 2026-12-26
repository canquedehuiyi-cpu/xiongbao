import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { auditRoutineStore } from "../src/admin/controls";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createBotReset } from "../src/agents/lifecycle-reset";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createSubagents } from "../src/agents/subagent";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import {
  type ApprovalContinuation,
  withApprovalContext,
} from "../src/approvals/types";
import { carriedOnBy, goesOn, handoffInitiator } from "../src/audit";
import { automationFiringInitiator } from "../src/automations/initiator";
import { createAutomationStore } from "../src/automations/store";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { computerActionIdentity } from "../src/computer/action-identity";
import { personSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  automationFirings,
  automations,
  automationTriggers,
  groupTaskRuns,
  intelligenceChannelMappings,
  tasks,
  threadRuns,
  threads,
  users,
  wakerGroups,
} from "../src/db/schema";
import {
  createDeviceChannel,
  type DispatchTarget,
} from "../src/devices/channel";
import {
  createDeviceQueue,
  giveUpWaiting,
  notDone,
} from "../src/devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
} from "../src/devices/queued-results";
import { createDeviceStore } from "../src/devices/store";
import { GROUP_RUN_PREFIX } from "../src/pipeline/initiator";
import { callTool, useRoutineTools } from "../src/plugins/builtin-routines";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { responsibilityTools } from "../src/responsibilities/tools";
import { createRoutineStore } from "../src/routines/store";
import { createDelivery } from "../src/tasks/delivery";
import { runAsTenant } from "../src/tenant/context";
import {
  CALLED_OFF,
  type CalledOff,
  momentAgo,
} from "../src/threads/called-off";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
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
            output: { exitCode: 0, stdout: "", stderr: "" },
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
  /** What the conversation was told of the commands it had queued. */
  const told = (threadId = made.threadId, person = tenant) =>
    runAsTenant(person, async () => {
      await runner.hydrate();
      return runner
        .getThreadMessages(threadId)
        .filter(
          (message: Message) =>
            message.role === "assistant" &&
            String(message.content).startsWith("之前排队的"),
        )
        .map((message) => String(message.content));
    });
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
  const stopped = async (ago: number) =>
    tell(
      await as(() =>
        database.transaction((transaction) =>
          giveUpWaiting(transaction, tenant, {
            threadId: made.threadId,
            ago,
          }),
        ),
      ),
    );
  const back = {
    stop: () => stopped(0),
    /** The press said once more, this many milliseconds late. */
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

/** Ten failures in a row and the server switches it off by itself: nobody took back what an earlier run asked. */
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
};
for (const [what, { given, trips }] of Object.entries(FAILING))
  test(`a ${what} the server switched off after too many failures: what an earlier run asked for is done`, async () => {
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
  }
> = {
  goal: {
    why: "goal",
    given: goal,
    turns: (here, id, on) =>
      goals.transition(here.tenant, id, on ? "active" : "paused"),
  },
  routine: {
    why: "routine",
    given: routine,
    turns: (here, id, on) => routines.setEnabled(here.tenant, id, on),
  },
  automation: {
    why: "automation",
    given: (here) => firing(here, {}),
    turns: (_here, id, on) => automated.setEnabled(id, on),
  },
};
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
function goalTool(here: World, run: { responsibilityRunId?: string } = {}) {
  const tool = responsibilityTools({
    store: goals,
    engine: {} as never,
    ownerUserId: here.tenant,
    agentId: here.botId,
    channelId: "",
    ...run,
  }).find(({ name }) => name === "pause_goal");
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

  test(`${what}: in the turn its person's answer began, it takes back what waited before the answer and not what the answer asked for`, async () => {
    const here = await world(`word-${Object.keys(TOOLS).indexOf(what)}`);
    const { id, by } = await given(here);
    await here.asks("echo earlier", { by });
    await settle(5);
    const at = await here.as(() => momentAgo(database, 0));
    const answered = carriedOnBy(by, { said: true, at });
    const runId = await here.turn();
    await here.asks("echo as-answered", { by: answered, runId });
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

for (const [what, { why, given, turns }] of Object.entries(SWITCHED)) {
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
