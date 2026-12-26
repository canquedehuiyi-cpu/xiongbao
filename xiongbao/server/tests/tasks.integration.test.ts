import { describe, expect, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type BaseEvent,
  EventType,
  HttpAgent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { createTurnRunner, type RunnerLike } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { Observable } from "rxjs";
import { createActivityStore } from "../src/activity/activity";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { createBotLifecycleRoutes } from "../src/agents/lifecycle-routes";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import {
  createDecisionWaits,
  DECISION_KIND,
} from "../src/approvals/decision-waits";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { waitForReplyInTranscript } from "../src/approvals/reply-in-transcript";
import {
  CONTINUATION_FAILED,
  createApprovalResumeTick,
} from "../src/approvals/resume-sweep";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { currentApprovalContext } from "../src/approvals/types";
import { PERSON_INITIATOR } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  botTasks,
  channelAgents,
  channelMemberships,
  channels,
  proactiveSettings,
  proactiveSuggestions,
  taskEvents,
  users,
  workItems,
} from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import type { AttentionResponse } from "../src/proactive/contracts";
import { createProactiveStore } from "../src/proactive/store";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { createBotTaskRoutes } from "../src/tasks/bot-task-routes";
import { acceptedDelivery } from "../src/tasks/delivery-end";
import { appendTaskEvent } from "../src/tasks/events";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { createTaskTurn } from "../src/tasks/turn";
import { accessLost } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { afterAll, test } from "./support/platform-frame";

/**
 * Tasks through the paths a person's Start takes: the real stores, the real work queue, the real
 * turn runner and the real approval gate against PostgreSQL. The model is the only fake, a scripted
 * AG-UI agent that answers, calls a tool or errors as a real one would; the mail app it writes to is
 * a connector fake at the tool boundary, behind the same approval gate a granted app's call meets.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profileStore = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const channelStore = createChannelStore(
  database,
  profileStore,
  createThreadIdentity("test-deployment"),
);
const proactive = createProactiveStore(database);
const queue = createWorkQueue(database);
const approvalStore = createApprovalStore(database);
// As index.ts builds it: the server settles an approved action on the approval row itself.
const approvalService = createApprovalService(
  approvalStore,
  undefined,
  undefined,
  { settlement: "database" },
);
const taskStore = createTaskStore(database);
const prefix = `tasks-${randomUUID()}`;
const people: string[] = [];
const bots: string[] = [];

const actorFor = async (id: string): Promise<AgentActor> => ({
  id,
  role: "user",
});

/* ------------------------------------------------------------------------------------------------
 * The model: a scripted AG-UI agent, one script for the test running now.
 * ---------------------------------------------------------------------------------------------- */

const lifecycle = (input: RunAgentInput, body: BaseEvent[]) =>
  [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    },
    ...body,
    {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    },
  ] as BaseEvent[];
const reply = (input: RunAgentInput, text: string) =>
  lifecycle(input, [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "reply",
      role: "assistant",
    },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "reply", delta: text },
    { type: EventType.TEXT_MESSAGE_END, messageId: "reply" },
  ] as BaseEvent[]);
const callTool = (
  input: RunAgentInput,
  name: string,
  args: unknown,
  id = "call",
) =>
  lifecycle(input, [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: id,
      toolCallName: name,
      parentMessageId: `${id}-message`,
    },
    {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: id,
      delta: JSON.stringify(args),
    },
    { type: EventType.TOOL_CALL_END, toolCallId: id },
  ] as BaseEvent[]);
/** A provider that is down, as the runner hears it: the run starts and errors. */
const providerDown = (input: RunAgentInput) =>
  [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    },
    {
      type: EventType.RUN_ERROR,
      message: "The model provider is unavailable (503).",
    },
  ] as BaseEvent[];

let script: (input: RunAgentInput) => BaseEvent[] = (input) =>
  reply(input, "Done.");
const asked: RunAgentInput[] = [];
const persisted: Message[][] = [];
const initiators: unknown[] = [];

/**
 * What the platform keeps of a conversation, for the tests that read a thread back: each run's
 * persisted input, as Intelligence stores it. Off unless a test turns it on.
 */
const threads = new Map<string, Message[]>();
let keepThreads = false;

const runner: RunnerLike = {
  run: ({ agent, input, persistedInputMessages }) => {
    persisted.push(persistedInputMessages ?? []);
    if (keepThreads)
      threads.set(input.threadId, [
        ...(threads.get(input.threadId) ?? []),
        ...(persistedInputMessages ?? []),
      ]);
    return new Observable((subscriber) => {
      agent
        .runAgent(input, { onEvent: ({ event }) => subscriber.next(event) })
        .then(
          () => subscriber.complete(),
          (error) => subscriber.error(error),
        );
    });
  },
  stop: async () => true,
};

/* ------------------------------------------------------------------------------------------------
 * The mail app, at the tool boundary: every send meets the approval gate first.
 * ---------------------------------------------------------------------------------------------- */

const sent: unknown[] = [];
const read: unknown[] = [];
/**
 * A read meets the same gate, as every granted app's call does. The mail app is the person's own
 * connection and its server says this tool only reads, which the plugin store tells the gate as
 * `ownConnectionRead`: a read with that trust runs without asking, in a task as anywhere.
 */
async function readInbox(args: unknown, actorId: string, botId: string) {
  await approvalService.gate({
    actorId,
    botId,
    toolRef: "mail/list_messages",
    effect: "read",
    scope: "mail",
    args,
    continuation: currentApprovalContext(),
    ownConnectionRead: true,
  });
  read.push(args);
  return "Sam: can you send the spec by Friday?";
}
async function sendMessage(args: unknown, actorId: string, botId: string) {
  const approval = await approvalService.gate({
    actorId,
    botId,
    toolRef: "mail/send_message",
    effect: "write",
    scope: "mail",
    args,
    continuation: currentApprovalContext(),
    // As the plugin store marks every app call: the send floor reads app tools by this mark.
    subject: { connector: true },
  });
  if (approval && "replay" in approval) return approval.replay;
  sent.push(args);
  await approval?.complete("Sent.");
  return "Sent.";
}

/**
 * A card handed in, as `deliver_task` answers when it accepts one: a `delivered` line on the card's
 * history, and `delivered: true` back to the Bot. One card for the file; a test reads its lines.
 */
const handedInCard = randomUUID();
async function deliverTask(ownerUserId: string, botId: string) {
  await runAsTenant(ownerUserId, () =>
    appendTaskEvent(database, {
      tenantId: ownerUserId,
      taskId: handedInCard,
      kind: "delivered",
      actor: `agent:${botId}`,
    }),
  );
  return JSON.stringify({ delivered: true, taskId: handedInCard });
}

/** The approval continuation runner, as index.ts builds it, with the model and the platform faked. */
const runTurn = createTurnRunner({
  admission: serverTurnAdmission,
  // As index.ts: a turn that ends on an accepted hand-in, saying nothing more, has answered.
  handedIn: acceptedDelivery,
  intelligence: {
    getOrCreateThread: async () => undefined,
    getThreadMessages: async ({ threadId }) => ({
      messages: (threads.get(threadId) ?? []) as never[],
    }),
    ɵacquireThreadLock: async () => undefined,
    ɵrenewThreadLock: async () => undefined,
    ɵcleanupThreadLock: async () => undefined,
  },
  runner,
  buildAgentFor: async ({ initiator }) => {
    initiators.push(initiator);
    return new HttpAgent({
      agentId: "bot",
      url: "https://agent.example/ag-ui",
      fetch: async (_url, init) => {
        const input = JSON.parse(String(init?.body)) as RunAgentInput;
        asked.push(input);
        return new Response(
          script(input)
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
  },
  toolsForTurn: async ({ ownerUserId, agentId }) => [
    {
      definition: {
        name: "send_message",
        description: "Send an email.",
        parameters: {
          type: "object",
          properties: { to: { type: "string" }, body: { type: "string" } },
          required: ["to", "body"],
        },
      },
      execute: (args) => sendMessage(args, ownerUserId, agentId),
    },
    {
      definition: {
        name: "read_inbox",
        description: "Search the inbox.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
      execute: (args) => readInbox(args, ownerUserId, agentId),
    },
    {
      definition: {
        name: "deliver_task",
        description: "Hand the card in.",
        parameters: { type: "object", properties: {} },
      },
      execute: () => deliverTask(ownerUserId, agentId),
    },
  ],
});

/** Where a turn runs, by the rule index.ts's `deliveryScopeFor` uses. */
const scopeFor = async (
  ownerUserId: string,
  channelId: string,
  agentId: string,
) => {
  const actor = await actorFor(ownerUserId);
  const [channel, bot] = await Promise.all([
    channelStore.get(actor, channelId),
    profileStore.get(actor, agentId),
  ]);
  return channel?.active && bot && channel.agentIds.includes(agentId)
    ? { ownerUserId, channelId, agentId, threadId: channel.threadId }
    : null;
};

const tasks = createTaskRunner({
  database,
  store: taskStore,
  channels: channelStore,
  actorFor,
  queue,
  owner: `${prefix}-worker`,
  scopeFor,
  runTask: createTaskTurn({ channels: channelStore, actorFor, runTurn }),
  retryMs: 0,
});

/** The approval resume loop, as index.ts builds it, with whatever a test adds or swaps in. */
const resumeTick = (
  extra: Partial<Parameters<typeof createApprovalResumeTick>[0]> = {},
) =>
  createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `${prefix}-approval`,
    approvalService,
    executeApprovedAction: (action) =>
      sendMessage(action.args, action.actorId, action.botId),
    database,
    // Read only for a responsibility's waiting run, which these turns never are.
    responsibilityStore: {} as ResponsibilityStore,
    // Not a group conversation: carried on as one Bot's, as the real one does for these.
    groupConversations: { continueWaiting: (_approvalId, run) => run() },
    approvalContinuationRunner: runTurn,
    channelStore,
    actorFor,
    notify: async () => undefined,
    ...extra,
  });
const resumeApproval = resumeTick();

const app = new Hono<{ Variables: AppVariables }>();
// M3: bot task routes are `createBotTaskRoutes` at /api/bot-tasks here; This product's /api/tasks
// is the task board.
app.route(
  "/api/bot-tasks",
  createBotTaskRoutes(taskStore, tasks, async (context, next) => {
    const id = context.req.header("x-test-user") ?? "";
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    // As requireUser does: a signed-in person's request runs in their own frame (G01).
    await runAsTenant(id, () => next());
  }),
);
const call = (user: string, path: string, method = "GET") =>
  app.request(`/api/bot-tasks${path}`, {
    method,
    headers: { "x-test-user": user },
  });
app.route(
  "/api/approvals",
  createApprovalRoutes(approvalService, async (context, next) => {
    const id = context.req.header("x-test-user") ?? "";
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    // As requireUser does: a signed-in person's request runs in their own frame (G01).
    await runAsTenant(id, () => next());
  }),
);
/** What the browser is told before it sends a Bot's look at a page straight to the computer. */
const asksEveryStep = async (user: string, threadId: string) =>
  (
    (await (
      await app.request(
        `/api/approvals/threads/${encodeURIComponent(threadId)}`,
        { headers: { "x-test-user": user } },
      )
    ).json()) as { asksEveryStep: boolean }
  ).asksEveryStep;

/* ------------------------------------------------------------------------------------------------
 * A person, their Bot, their own conversation with it, and an item a check-in raised.
 * ---------------------------------------------------------------------------------------------- */

async function person() {
  const id = `${prefix}-person-${randomUUID()}`;
  await database
    .insert(users)
    .values({ id, email: `${id}@example.test`, name: "Task Test Person" });
  people.push(id);
  return actorFor(id);
}

async function seed(
  item: { title?: string; detail?: string; sourceLink?: string } = {},
) {
  const owner = await person();
  // The person's own rows are written in their frame, as their requests write them (G01): a task
  // started from a row stamped as nobody's is refused.
  return runAsTenant(owner.id, () => seedFor(owner, item));
}

async function seedFor(
  owner: AgentActor,
  item: { title?: string; detail?: string; sourceLink?: string },
) {
  const bot = await profileStore.create(owner, {
    name: "Assistant",
    title: "Research",
    roleDescription: "Find things out.",
    visibility: "private",
  });
  bots.push(bot.id);
  const own = await channelStore.direct(owner, bot.id);
  const settingId = randomUUID();
  await database.insert(proactiveSettings).values({
    id: settingId,
    ownerUserId: owner.id,
    agentId: bot.id,
    channelId: own.id,
    threadId: `${prefix}-check-ins-${randomUUID()}`,
  });
  const [raised] = await database
    .insert(proactiveSuggestions)
    .values({
      id: randomUUID(),
      ownerUserId: owner.id,
      agentId: bot.id,
      settingId,
      runId: `${prefix}-run`,
      title: item.title ?? "Reply to Sam about the spec",
      detail:
        item.detail ??
        "Sam asked for the spec by Friday.\n\nA short reply with the date would do.",
      sourceApp: "Gmail",
      sourceRef: "gmail/search",
      sourceLink: item.sourceLink ?? "https://mail.example.test/m/1",
    })
    .returning();
  if (!raised) throw new Error("No item.");
  return { owner, botId: bot.id, own, item: raised };
}

/** Start, as `POST /api/proactive/suggestions/:id/start` does it: the item once, then its task. */
async function start(owner: AgentActor, itemId: string) {
  // In the person's frame, as the route runs it.
  return runAsTenant(owner.id, async () => {
    const item = await proactive.resolveSuggestion(owner.id, itemId, "started");
    return tasks.startFromItem({ ownerUserId: owner.id, item });
  });
}

/** What the person does themselves, in their own frame, as their request would (G01). */
const asOwner = <T>(owner: AgentActor, work: () => T): T =>
  runAsTenant(owner.id, work);

async function conversation(channelId: string) {
  const [row] = await database
    .select()
    .from(channels)
    .where(eq(channels.id, channelId));
  return row;
}

afterAll(async () => {
  await tasks.idle();
  const theirs = await database
    .select({ id: channelMemberships.channelId })
    .from(channelMemberships)
    .where(inArray(channelMemberships.userId, people));
  const approvals = await database
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(inArray(approvalRequests.ownerUserId, people));
  await database
    .delete(workItems)
    .where(
      sql`${workItems.payload}->>'ownerUserId' in ${people} or (${workItems.kind} = 'approval.resume' and ${workItems.key} in ${approvals.length ? approvals.map((row) => row.id) : [""]})`,
    );
  if (theirs.length)
    await database.delete(channels).where(
      inArray(
        channels.id,
        theirs.map((row) => row.id),
      ),
    );
  await database.delete(users).where(inArray(users.id, people));
  await database
    .delete(agentProfiles)
    .where(inArray(agentProfiles.agentId, bots));
  await database.delete(agents).where(inArray(agents.id, bots));
  await database.$client.close();
});

describe("Start on an item", () => {
  test("opens one task in a new conversation with the Bot, where the ask runs as the person's own turn", async () => {
    const { owner, botId, own, item } = await seed();
    script = (input) =>
      reply(
        input,
        "I read Sam's email. Here is a reply that gives Friday as the date.\n\nShall I send it?",
      );
    const from = asked.length;

    const task = await start(owner, item.id);
    await tasks.idle();

    // A conversation of its own, with this Bot alone, and not the one the person chats in.
    expect(task.channelId).not.toBe(own.id);
    const roster = await database
      .select({ agentId: channelAgents.agentId })
      .from(channelAgents)
      .where(eq(channelAgents.channelId, task.channelId));
    expect(roster).toEqual([{ agentId: botId }]);
    const [row] = await database
      .select()
      .from(botTasks)
      .where(eq(botTasks.id, task.id));
    expect(row).toMatchObject({
      ownerUserId: owner.id,
      agentId: botId,
      channelId: task.channelId,
      suggestionId: item.id,
      title: "Reply to Sam about the spec",
      why: "Sam asked for the spec by Friday.",
      sourceApp: "Gmail",
      origin: "check_in",
    });

    // The ask is the person's message in that conversation, run as their turn.
    const ask =
      "Reply to Sam about the spec\n\nSam asked for the spec by Friday.\n\nA short reply with the date would do.\n\nSource: https://mail.example.test/m/1";
    expect(asked.length - from).toBe(1);
    expect(asked.at(-1)?.messages.at(-1)).toMatchObject({
      role: "user",
      content: ask,
    });
    expect(persisted.at(-1)).toEqual([
      { id: `task-${task.id}`, role: "user", content: ask },
    ]);
    expect(initiators.at(-1)).toEqual({ kind: "person" });
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage:
        "Here is a reply that gives Friday as the date. Shall I send it?",
      lastMessageAgentId: botId,
    });

    const listed = await taskStore.get(owner.id, task.id);
    expect(listed).toMatchObject({
      status: "ready_for_review",
      next: "Here is a reply that gives Friday as the date. Shall I send it?",
      failure: null,
    });

    // A second Start is refused, and opens nothing.
    await expect(start(owner, item.id)).rejects.toThrow(
      "already started or dismissed",
    );
    expect(asked.length - from).toBe(1);
    expect(
      await database
        .select({ id: botTasks.id })
        .from(botTasks)
        .where(eq(botTasks.ownerUserId, owner.id)),
    ).toHaveLength(1);

    // The person's own conversation with the Bot is still the one anything else finds, though the
    // task's is newer.
    expect((await channelStore.direct(owner, botId)).id).toBe(own.id);
    // And their list says which is the task's, so choosing where check-ins reach them leaves it out.
    const { channels: listedChannels } = await channelStore.list(owner);
    expect(
      Object.fromEntries(
        listedChannels.map((channel) => [channel.id, channel.task]),
      ),
    ).toEqual({ [own.id]: false, [task.channelId]: true });
  });

  test("started twice at once, an item opens one task and one conversation, and runs its turn once", async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "The reply to Sam is drafted.");
    const from = asked.length;

    const [first, second] = await asOwner(owner, () =>
      Promise.all([
        tasks.startFromItem({ ownerUserId: owner.id, item }),
        tasks.startFromItem({ ownerUserId: owner.id, item }),
      ]),
    );
    await tasks.idle();

    expect(second).toEqual(first);
    const conversations = await database
      .select({ id: channelAgents.channelId })
      .from(channelAgents)
      .innerJoin(
        channelMemberships,
        eq(channelMemberships.channelId, channelAgents.channelId),
      )
      .where(
        and(
          eq(channelAgents.agentId, botId),
          eq(channelMemberships.userId, owner.id),
        ),
      );
    // Their own conversation and the task's: the losing Start's conversation was rolled back.
    expect(conversations).toHaveLength(2);
    expect(asked.length - from).toBe(1);
  });
});

describe("where a task stands", () => {
  test("a turn that stops on an approval needs input, and deciding it carries the conversation on to ready for review", async () => {
    const { owner, item } = await seed();
    await approvalStore.setEnabled(owner.id, true);
    script = (input) =>
      input.messages.at(-1)?.role === "tool"
        ? reply(input, "I sent your reply to Sam.")
        : callTool(input, "send_message", {
            to: "sam@example.test",
            body: "Friday works for the spec.",
          });
    const before = sent.length;

    const task = await start(owner, item.id);
    await tasks.idle();

    const waiting = await taskStore.get(owner.id, task.id);
    expect(waiting.status).toBe("needs_input");
    expect(sent.length).toBe(before);
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage: "This action is waiting for your approval.",
    });
    // Stopping for the person is not failing: the turn is done, and is not run again.
    const [turn] = await database
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, PROACTIVE_TASK_KIND),
          eq(workItems.key, item.id),
        ),
      );
    expect(turn?.finishedAt).not.toBeNull();
    const [request] = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    if (!request) throw new Error("No approval was asked for.");
    expect(request.action.threadId).toBe(waiting.threadId ?? "");
    // Its next step is what it waits for, in the words of the approval card in its conversation.
    expect(waiting.next).toBe("等你批准：send message（Mail）");
    // Still that, once the person has said something there, never their own words back to them.
    await channelStore.recordActivity(owner, task.channelId, {
      text: "Also copy Ana on it.",
      agentId: null,
      at: new Date(),
    });
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "needs_input",
      next: "等你批准：send message（Mail）",
    });

    await asOwner(owner, () =>
      approvalService.decide(owner.id, request.id, "allow_once", "web"),
    );
    // Decided, and being carried out: nothing waits on the person now.
    expect((await taskStore.get(owner.id, task.id)).status).toBe("working");

    for (let tick = 0; tick < 10; tick += 1) {
      await resumeApproval();
      if (
        (await approvalStore.get(owner.id, request.id)).status === "completed"
      )
        break;
    }
    expect(sent.length).toBe(before + 1);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      next: "I sent your reply to Sam.",
    });
  });

  test("a task asks before every change though Ask before making changes is off, its reads of the person's own app run freely, and in the person's own conversation the send asks as every send does", async () => {
    const { owner, botId, own, item } = await seed();
    // The deployment's default: off, and the person never turned it on.
    expect(await approvalStore.enabled(owner.id)).toBe(false);
    const toSam = {
      to: "sam@example.test",
      body: "Friday works for the spec.",
    };
    script = (input) => {
      const answered = input.messages.filter(
        (message) => message.role === "tool",
      ).length;
      return answered === 0
        ? callTool(input, "read_inbox", { query: "from:sam" }, "read")
        : answered === 1
          ? callTool(input, "send_message", toSam, "send")
          : reply(input, "I sent your reply to Sam.");
    };
    const [readBefore, sentBefore] = [read.length, sent.length];

    const task = await start(owner, item.id);
    await tasks.idle();
    // The read ran without asking; the send did not run, and waits for the person.
    expect(read.length).toBe(readBefore + 1);
    expect(sent.length).toBe(sentBefore);
    const waiting = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    expect(waiting.map((request) => request.action.policy)).toEqual([
      {
        behaviour: "ask",
        source: "task",
        reason: "Tasks started from a check-in ask before every change.",
      },
    ]);
    expect(waiting[0]?.action).toMatchObject({
      toolRef: "mail/send_message",
      args: toSam,
    });
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "needs_input",
      next: "等你批准：send message（Mail）",
    });
    // A standing rule would be ignored by the next task, so none is saved from one: once, or no.
    await expect(
      asOwner(owner, () =>
        approvalService.decide(
          owner.id,
          waiting[0]?.id ?? "",
          "allow_always",
          "web",
        ),
      ),
    ).rejects.toThrow(
      "Tasks started from a check-in ask before every change. Allow this once, or deny it.",
    );
    expect(await approvalStore.rules(owner.id)).toEqual([]);
    expect(
      (await approvalStore.get(owner.id, waiting[0]?.id ?? "")).status,
    ).toBe("pending");

    // The same send in the person's own conversation with the Bot asks too, as every send to other
    // people does whatever the switch says: on the send floor (M3: This product's `outbound_send`, where
    // the policy says `safety`), not as the task's.
    const asked = await runTurn({
      ownerUserId: owner.id,
      routineId: `${prefix}-own-${randomUUID()}`,
      agentId: botId,
      threadId: own.threadId,
      instruction: "Reply to Sam.",
      userMessage: { id: randomUUID(), role: "user", content: "Reply to Sam." },
      initiator: PERSON_INITIATOR,
    }).catch((error: unknown) => error);
    expect(asked).toBeInstanceOf(HeadlessToolSuspension);
    expect(sent.length).toBe(sentBefore);
    const pending = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    expect(
      pending.map((request) => request.action.policy?.source).sort(),
    ).toEqual(["outbound_send", "task"]);
  });

  test("with Ask before making changes on, a task's send still waits as the task's: no Always allow, and switching it off or saving an allow rule leaves it waiting", async () => {
    const { owner, item } = await seed();
    // The deployment's default for a person who turned it on: their own switch already asks.
    await approvalService.setPreferences(owner.id, { enabled: true });
    const toSam = { to: "sam@example.test", body: "Friday works." };
    script = (input) =>
      input.messages.some((message) => message.role === "tool")
        ? reply(input, "I sent your reply to Sam.")
        : callTool(input, "send_message", toSam, "send");
    const sentBefore = sent.length;

    await start(owner, item.id);
    await tasks.idle();
    expect(sent.length).toBe(sentBefore);
    const waiting = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    // The task's own reason, not the person's switch, so nothing that answers the switch reaches it.
    expect(waiting.map((request) => request.action.policy)).toEqual([
      {
        behaviour: "ask",
        source: "task",
        reason: "Tasks started from a check-in ask before every change.",
      },
    ]);
    const id = waiting[0]?.id ?? "";
    await expect(
      asOwner(owner, () =>
        approvalService.decide(owner.id, id, "allow_always", "web"),
      ),
    ).rejects.toThrow(
      "Tasks started from a check-in ask before every change. Allow this once, or deny it.",
    );
    expect(await approvalStore.rules(owner.id)).toEqual([]);

    // Turning the switch off withdraws what only the switch asked about; the task's send stays.
    await approvalService.setPreferences(owner.id, { enabled: false });
    expect((await approvalStore.get(owner.id, id)).status).toBe("pending");
    // So does a rule of their own that would allow the send anywhere else.
    await approvalService.createRule(owner.id, {
      botId: "*",
      toolRef: "mail/send_message",
      effect: "*",
      scope: "*",
      behaviour: "allow",
    });
    expect((await approvalStore.get(owner.id, id)).status).toBe("pending");
    expect(sent.length).toBe(sentBefore);
  });

  test("the browser is told a task's conversation asks before every step, and nobody else's does", async () => {
    const { owner, own, item } = await seed();
    script = (input) => reply(input, "Looked.");
    const task = await start(owner, item.id);
    await tasks.idle();
    const { threadId } = await taskStore.get(owner.id, task.id);
    if (!threadId) throw new Error("The task has no conversation.");

    expect(await asksEveryStep(owner.id, threadId)).toBe(true);
    // Their own conversation with the Bot asks as their switch says, not before every step.
    expect(await asksEveryStep(owner.id, own.threadId)).toBe(false);
    // Somebody else asking about this person's task learns nothing about it.
    const stranger = await person();
    expect(await asksEveryStep(stranger.id, threadId)).toBe(false);
  });

  test("a turn retried after a failure asks once: its conversation holds the ask once, and the model is sent it once", async () => {
    const { owner, item } = await seed();
    keepThreads = true;
    try {
      let down = 1;
      script = (input) =>
        down-- > 0
          ? providerDown(input)
          : reply(input, "The reply is drafted.");
      const from = asked.length;

      const task = await start(owner, item.id);
      await tasks.idle();

      // Run once, then once more after the provider failed, and that one finished.
      expect(asked.length - from).toBe(2);
      expect(await taskStore.get(owner.id, task.id)).toMatchObject({
        status: "ready_for_review",
      });
      const { threadId } = await taskStore.get(owner.id, task.id);
      const asks = (messages: Message[]) =>
        messages.filter((message) => message.role === "user");
      expect(asks(threads.get(threadId ?? "") ?? [])).toHaveLength(1);
      expect(asks(asked.at(-1)?.messages ?? [])).toHaveLength(1);
    } finally {
      keepThreads = false;
    }
  });

  test("a turn that fails twice reads failed, says so in its conversation, and Try again runs once however often it is pressed", async () => {
    const { owner, item } = await seed();
    script = providerDown;
    const from = asked.length;

    const task = await start(owner, item.id);
    await tasks.idle();

    // Run once, and once more after the throw: then it has failed.
    expect(asked.length - from).toBe(2);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "failed",
      failure: "a service didn't answer",
    });
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage: "I couldn't finish this: a service didn't answer.",
    });
    expect(await (await call(owner.id, "")).json()).toMatchObject({
      tasks: [{ id: task.id, status: "failed" }],
    });

    script = (input) => reply(input, "The reply to Sam is drafted.");
    const pressed = await Promise.all([
      call(owner.id, `/${task.id}/again`, "POST"),
      call(owner.id, `/${task.id}/again`, "POST"),
    ]);
    await tasks.idle();
    expect(pressed.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    expect(asked.length - from).toBe(3);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      failure: null,
      next: "The reply to Sam is drafted.",
    });
    // Pressed again once it no longer failed, it is refused too.
    expect((await call(owner.id, `/${task.id}/again`, "POST")).status).toBe(
      409,
    );
  });

  test("a turn its person stopped half-way is not run again and reads failed, not ready for review; Try again runs it", async () => {
    const { owner, item } = await seed();
    let runs = 0;
    /** What the server's clock is ahead of the database's by, and whether what the turn said can be saved. */
    let ahead = 0;
    let unsaved = false;
    const channels = {
      signalBusy: channelStore.signalBusy,
      recordActivity: async (
        ...[actor, id, activity, source]: Parameters<
          typeof channelStore.recordActivity
        >
      ) => {
        if (unsaved && activity.text.startsWith("Let me look"))
          throw new Error("connection reset");
        await channelStore.recordActivity(
          actor,
          id,
          { ...activity, at: new Date(activity.at.getTime() + ahead) },
          source,
        );
      },
    };
    const stopped = createTaskRunner({
      database,
      store: taskStore,
      channels: channelStore,
      actorFor,
      queue,
      owner: `${prefix}-stopped`,
      scopeFor,
      runTask: createTaskTurn({
        channels,
        actorFor,
        runTurn: async () => {
          runs += 1;
          return { replyText: "Let me look first.", stopped: true };
        },
      }),
      retryMs: 0,
    });
    const task = await runAsTenant(owner.id, async () =>
      stopped.startFromItem({
        ownerUserId: owner.id,
        item: await proactive.resolveSuggestion(owner.id, item.id, "started"),
      }),
    );
    await stopped.idle();
    await stopped.sweep();
    await stopped.idle();
    expect(runs).toBe(1);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "failed",
      failure: "the run was stopped",
    });

    script = (input) => reply(input, "The reply to Sam is drafted.");
    expect((await call(owner.id, `/${task.id}/again`, "POST")).status).toBe(
      200,
    );
    await tasks.idle();
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      failure: null,
    });

    // Its own last words are not something said after it, whatever the two clocks say; and words that
    // could not be saved do not have it run again.
    for (const odd of ["ahead", "unsaved"] as const) {
      ahead = odd === "ahead" ? 5_000 : 0;
      unsaved = odd === "unsaved";
      runs = 0;
      const next = await seed();
      const again = await runAsTenant(next.owner.id, async () =>
        stopped.startFromItem({
          ownerUserId: next.owner.id,
          item: await proactive.resolveSuggestion(
            next.owner.id,
            next.item.id,
            "started",
          ),
        }),
      );
      await stopped.idle();
      await stopped.sweep();
      await stopped.idle();
      expect(runs).toBe(1);
      expect((await taskStore.get(next.owner.id, again.id)).status).toBe(
        "failed",
      );
    }
  });

  test("marked done reads resolved, and a turn accepted after it reopens it", async () => {
    const { owner, item } = await seed();
    script = providerDown;
    const task = await start(owner, item.id);
    await tasks.idle();
    expect((await taskStore.get(owner.id, task.id)).status).toBe("failed");

    // Done with it as it is: resolved, keeping why it failed for Reopen.
    const done = await (
      await call(owner.id, `/${task.id}/resolve`, "POST")
    ).json();
    expect(done.task).toMatchObject({
      status: "resolved",
      failure: "a service didn't answer",
    });
    expect(done.task.resolvedAt).not.toBeNull();
    expect((await taskStore.list(owner.id)).map((row) => row.id)).toEqual([
      task.id,
    ]);

    // Try again after it: a turn accepted after the "done" supersedes it.
    script = (input) => reply(input, "The reply to Sam is drafted.");
    await asOwner(owner, () => tasks.again(owner.id, task.id));
    await tasks.idle();
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      resolvedAt: null,
    });
  });

  test("marked done while its Bot waits on a question reads done, and puts the question down", async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "Which launch date should I use?");
    const task = await start(owner, item.id);
    await tasks.idle();
    const questionKey = `${prefix}-question-${randomUUID()}`;
    const { threadId } = await taskStore.get(owner.id, task.id);
    await asOwner(owner, () =>
      queue.offer({
        kind: "person.question",
        key: questionKey,
        payload: {
          actorId: owner.id,
          botId,
          channelId: task.channelId,
          threadId,
          question: "Which launch date should I use?",
        },
      }),
    );
    expect((await taskStore.get(owner.id, task.id)).status).toBe("needs_input");

    const done = await (
      await call(owner.id, `/${task.id}/resolve`, "POST")
    ).json();
    expect(done.task.status).toBe("resolved");
    const [question] = await database
      .select({ finishedAt: workItems.finishedAt })
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "person.question"),
          eq(workItems.key, questionKey),
        ),
      );
    expect(question?.finishedAt).not.toBeNull();
  });

  test("marked done stays done when earlier work is said after it, and reopens when the person speaks there", async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "The reply to Sam is drafted.");
    const task = await start(owner, item.id);
    await tasks.idle();

    expect((await taskStore.resolve(owner.id, task.id)).status).toBe(
      "resolved",
    );
    // The Bot carrying on work the person accepted before: its lines name their run.
    await Bun.sleep(5);
    await channelStore.recordActivity(
      owner,
      task.channelId,
      { text: "I also saved the draft.", agentId: botId, at: new Date() },
      { id: `approval:${randomUUID()}` },
    );
    expect((await taskStore.get(owner.id, task.id)).status).toBe("resolved");

    // The person speaking in it, from the browser, which names no run.
    await Bun.sleep(5);
    await channelStore.recordActivity(owner, task.channelId, {
      text: "Also copy Ana on it.",
      agentId: null,
      at: new Date(),
    });
    // Reopened, and never their own words read back to them as where the task stands.
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      resolvedAt: null,
      next: null,
    });

    // Reopen undoes a "done" by hand.
    await taskStore.resolve(owner.id, task.id);
    expect((await taskStore.reopen(owner.id, task.id)).status).toBe(
      "ready_for_review",
    );
  });

  test("ready for review shows the Bot's own outcome, not the source it cites under it", async () => {
    const { owner, item } = await seed();
    script = (input) =>
      reply(
        input,
        "I verified the request from Alex: Tuesday's 1:1 moved to 3pm.\n\nI couldn't send the confirmation because the reply was blocked.\nSource: Requests connector, request r-oneone.\n\n**Source:** Alex's request `r-oneone`, received 31 Oct.",
      );
    const task = await start(owner, item.id);
    await tasks.idle();

    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      next: "I couldn't send the confirmation because the reply was blocked.",
    });
  });

  test("another person's task is answered like no task", async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "The reply to Sam is drafted.");
    const task = await start(owner, item.id);
    await tasks.idle();
    const stranger = await person();

    for (const [path, method] of [
      [`/${task.id}`, "GET"],
      [`/${task.id}/resolve`, "POST"],
      [`/${task.id}/reopen`, "POST"],
      [`/${task.id}/again`, "POST"],
      [`/${randomUUID()}`, "GET"],
    ] as const) {
      const response = await call(stranger.id, path, method);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: "Couldn't find that task.",
      });
    }
    expect(await (await call(stranger.id, "")).json()).toEqual({
      tasks: [],
    });
    expect(await tasks.counts(stranger.id)).toEqual([]);
    // Untouched for its owner.
    expect(await tasks.counts(owner.id)).toEqual([
      { agentId: botId, needsInput: 0, ready: 1, failed: 0 },
    ]);
    expect((await taskStore.get(owner.id, task.id)).status).toBe(
      "ready_for_review",
    );
  });

  test("a task whose turn never reached the queue reads failed after a minute, and Try again runs its ask", async () => {
    const { owner, botId, item } = await seed();
    await asOwner(owner, () =>
      proactive.resolveSuggestion(owner.id, item.id, "started"),
    );
    // The task committed, and the process stopped before its turn was queued.
    const opened = await asOwner(owner, () =>
      channelStore.create(owner, [botId]),
    );
    const id = randomUUID();
    await asOwner(owner, () =>
      database.insert(botTasks).values({
        id,
        ownerUserId: owner.id,
        agentId: botId,
        channelId: opened.id,
        suggestionId: item.id,
        title: item.title,
        why: "Sam asked for the spec by Friday.",
        sourceApp: "Gmail",
        sourceLink: item.sourceLink,
        origin: "check_in",
        createdAt: new Date(Date.now() - 2 * 60_000),
      }),
    );
    expect(await taskStore.get(owner.id, id)).toMatchObject({
      status: "failed",
      failure: "it never started",
    });

    script = (input) => reply(input, "The reply to Sam is drafted.");
    const from = asked.length;
    await asOwner(owner, () => tasks.again(owner.id, id));
    await tasks.idle();
    expect(asked.length - from).toBe(1);
    expect(asked.at(-1)?.messages.at(-1)).toMatchObject({
      role: "user",
      content:
        "Reply to Sam about the spec\n\nSam asked for the spec by Friday.\n\nSource: https://mail.example.test/m/1",
    });
    expect((await taskStore.get(owner.id, id)).status).toBe("ready_for_review");
  });
});

/* ------------------------------------------------------------------------------------------------
 * The turn the server carries a conversation on in, once the person has decided its approval.
 * ---------------------------------------------------------------------------------------------- */

/** A task whose turn asked to send a reply and stopped for Allow once. */
async function waitingOnApproval(replyText: string) {
  const { owner, item } = await seed();
  await approvalStore.setEnabled(owner.id, true);
  script = (input) =>
    input.messages.at(-1)?.role === "tool"
      ? reply(input, replyText)
      : callTool(input, "send_message", {
          to: "sam@example.test",
          body: "Friday works for the spec.",
        });
  const task = await start(owner, item.id);
  await tasks.idle();
  const [request] = await database
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.ownerUserId, owner.id),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (!request) throw new Error("No approval was asked for.");
  return { owner, task, request, threadId: request.action.threadId };
}

describe("carried on after the person decides", () => {
  /*
   * Found on the Mac: after Allow once, the turn that carried the conversation on reached a second
   * action that needed the person. Its request was opened and left pending, the conversation never
   * showed it, and the Bot answered anyway. The suspension was thrown out of the resume loop as a
   * failure, so the first decision was released and carried on again from the same place.
   */
  test("a carried-on turn that reaches another action needing the person stops there and asks, and the first decision is finished, not tried again", async () => {
    const { owner, task, request, threadId } = await waitingOnApproval(
      "I sent your reply to Sam.",
    );
    // Once the first send is answered, the Bot goes on to a second, which needs its own approval.
    script = (input) =>
      input.messages.filter((message) => message.role === "tool").length === 1
        ? callTool(
            input,
            "send_message",
            { to: "ana@example.test", body: "The spec is attached." },
            "call-second",
          )
        : reply(input, "I sent both replies.");
    const before = sent.length;

    await asOwner(owner, () =>
      approvalService.decide(owner.id, request.id, "allow_once", "web"),
    );
    await resumeApproval();

    // The first send happened; the second did not, and the Bot did not go on past it.
    expect(sent.length).toBe(before + 1);
    expect((await approvalStore.get(owner.id, request.id)).status).toBe(
      "completed",
    );
    const [resume] = await database
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          eq(workItems.key, request.id),
        ),
      );
    expect(resume?.finishedAt).not.toBeNull();
    // The second action waits on the person, in this conversation, where its card is drawn.
    const waiting = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.action.threadId).toBe(threadId);
    expect(waiting[0]?.action.toolCallId).toBe("call-second");
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage: "This action is waiting for your approval.",
    });
    // The Bot was never run past the second send: no run of it was handed an answer to it.
    expect(
      asked.some(
        (input) =>
          input.threadId === threadId &&
          input.messages.some(
            (message) =>
              message.role === "tool" && message.toolCallId === "call-second",
          ),
      ),
    ).toBe(false);
  });

  /*
   * One loop carried everybody's decisions on, one after another: a turn can take 25 minutes, and the
   * next person's Allow once waited behind it until the desktop action it allowed was too old to run.
   */
  test("one person's long carried-on turn holds up nobody else's decision, and one conversation still gets one at a time", async () => {
    const slow = await waitingOnApproval("I sent your reply.");
    const quick = await waitingOnApproval("I sent your reply.");
    for (const { owner, request } of [slow, quick])
      await asOwner(owner, () =>
        approvalService.decide(owner.id, request.id, "allow_once", "web"),
      );
    // A second decision of the slow conversation, made while its first is being carried out.
    const secondKey = `${slow.request.id}-second`;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    // Shorter than the turn is held for, so the item stays held only if the claim is renewed.
    const worker = resumeTick({
      leaseMs: 600,
      approvalContinuationRunner: async (input) => {
        if (input.threadId === slow.threadId) {
          entered.resolve();
          await gate.promise;
        }
        return runTurn(input);
      },
    });
    const item = async (key: string) =>
      (
        await database
          .select()
          .from(workItems)
          .where(
            and(eq(workItems.kind, "approval.resume"), eq(workItems.key, key)),
          )
      )[0];

    const first = worker();
    await entered.promise;
    await runAsTenant(slow.owner.id, () =>
      database.insert(workItems).values({
        kind: "approval.resume",
        key: secondKey,
        payload: {
          ownerUserId: slow.owner.id,
          approvalId: secondKey,
          threadId: slow.threadId,
        },
      }),
    );
    try {
      await worker();
      expect((await item(quick.request.id))?.finishedAt).not.toBeNull();
      expect(
        (await approvalStore.get(quick.owner.id, quick.request.id)).status,
      ).toBe("completed");

      await Bun.sleep(900);
      await worker();
      // Still the first worker's, on its first try; the second decision waits for it, untried.
      expect((await item(slow.request.id))?.attempts).toBe(1);
      expect((await item(slow.request.id))?.finishedAt).toBeNull();
      expect((await item(secondKey))?.attempts).toBe(0);
    } finally {
      gate.resolve();
      await first;
    }
    expect((await item(slow.request.id))?.finishedAt).not.toBeNull();
    // The conversation is free again, so its next decision is picked up.
    await worker();
    expect((await item(secondKey))?.attempts).toBe(1);
  });

  /*
   * 线上（prod-anomalies 2.3 ①）：批准之后续跑的这一段以被接受的 `deliver_task` 结束，「交付即收尾」不再让它说话。
   * 续跑循环把没有文字的一轮当成失败：每 10 秒把同一个续跑从同一处再跑一遍，同一张卡交付 5～6 次，审批停在
   * `consumed`，聊天里那个动作一直「正在运行」。
   */
  test("a carried-on turn that ends by handing its card in, saying nothing more, finishes the decision once and hands the card in once", async () => {
    const { owner, request } = await waitingOnApproval("I sent your reply.");
    // Once the send is answered, the Bot hands the card in, and the turn ends there with nothing said.
    script = (input) =>
      input.messages.filter((message) => message.role === "tool").length === 1
        ? callTool(input, "deliver_task", {}, "call-deliver")
        : lifecycle(input, []);
    const before = sent.length;

    await asOwner(owner, () =>
      approvalService.decide(owner.id, request.id, "allow_once", "web"),
    );
    for (let tick = 0; tick < 6; tick += 1) {
      await resumeApproval();
      // As if the queue's ten seconds had passed: a released decision would be handed out again now.
      await database
        .update(workItems)
        .set({ runAt: sql`now() - interval '1 second'` })
        .where(
          and(
            eq(workItems.kind, "approval.resume"),
            eq(workItems.key, request.id),
          ),
        );
    }

    const delivered = await database
      .select()
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.tenantId, owner.id),
          eq(taskEvents.taskId, handedInCard),
          eq(taskEvents.kind, "delivered"),
        ),
      );
    expect(delivered).toHaveLength(1);
    expect(sent.length).toBe(before + 1);
    expect((await approvalStore.get(owner.id, request.id)).status).toBe(
      "completed",
    );
    const [resume] = await database
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          eq(workItems.key, request.id),
        ),
      );
    expect(resume?.finishedAt).not.toBeNull();
  });

  /*
   * 交付即收尾按整轮算（toolkit `last-step.ts` 的 `stepsSinceHandIn`，从人最后一条消息算起）：员工先交付，
   * 被放行的那一步里又要跑一个需要批准的动作，停下来等人。批准之后续跑，这一段一句话都没加就结束了，交付在续跑
   * 带进来的那段里。它照样是交付收尾的完成，不是「开始之后失败」：会话里不写失败说明。
   */
  test("a turn that handed its card in before it stopped for the approval completes when carried on, though the carried-on run adds nothing", async () => {
    const { owner, item } = await seed();
    await approvalStore.setEnabled(owner.id, true);
    script = (input) => {
      const answered = input.messages.filter(
        (message) => message.role === "tool",
      ).length;
      if (answered === 0)
        return callTool(input, "deliver_task", {}, "call-deliver-first");
      if (answered === 1)
        return callTool(
          input,
          "send_message",
          { to: "sam@example.test", body: "Checked: the spec is attached." },
          "call-after-deliver",
        );
      return lifecycle(input, []);
    };
    const task = await start(owner, item.id);
    await tasks.idle();
    const [request] = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    if (!request) throw new Error("No approval was asked for.");
    const logged = spyOn(console, "error");
    try {
      await asOwner(owner, () =>
        approvalService.decide(owner.id, request.id, "allow_once", "web"),
      );
      await resumeApproval();
      const types = logged.mock.calls.flatMap(([line]) => {
        try {
          return [(JSON.parse(String(line)) as { type?: string }).type];
        } catch {
          return [];
        }
      });
      expect(types).not.toContain("approval-continuation-ended");
    } finally {
      logged.mockRestore();
    }

    expect((await approvalStore.get(owner.id, request.id)).status).toBe(
      "completed",
    );
    expect((await conversation(task.channelId))?.lastMessage).not.toBe(
      CONTINUATION_FAILED,
    );
    const delivered = await database
      .select()
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.tenantId, owner.id),
          eq(taskEvents.taskId, handedInCard),
          eq(taskEvents.kind, "delivered"),
        ),
      );
    expect(delivered).toHaveLength(1);
  });

  /*
   * 单聊里，续跑开始之后失败：不重跑（它的工具已经执行过了），会话里写一条失败说明，人知道这一轮没做完。
   */
  test("a carried-on turn that starts and then fails is not run again, and the conversation is told it did not finish", async () => {
    const { owner, task, request } = await waitingOnApproval("unused");
    script = (input) =>
      input.messages.filter((message) => message.role === "tool").length === 1
        ? providerDown(input)
        : reply(input, "unused");
    const before = asked.length;

    await asOwner(owner, () =>
      approvalService.decide(owner.id, request.id, "allow_once", "web"),
    );
    for (let tick = 0; tick < 3; tick += 1) {
      await resumeApproval();
      await database
        .update(workItems)
        .set({ runAt: sql`now() - interval '1 second'` })
        .where(
          and(
            eq(workItems.kind, "approval.resume"),
            eq(workItems.key, request.id),
          ),
        );
    }

    expect(asked.length - before).toBe(1);
    expect((await approvalStore.get(owner.id, request.id)).status).toBe(
      "completed",
    );
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage: CONTINUATION_FAILED,
    });
  });

  /*
   * Found on the Mac: in a folder conversation the reply after Allow once read "...shared with" until
   * the conversation was opened again. The conversation reads its history when the channel says the
   * Bot replied, the platform's read of a thread can trail the run that wrote it, and a message the
   * browser already holds is never read twice. So the channel is told only once the stored history
   * holds the reply to its end.
   */
  test("the conversation is told the Bot replied only once its stored history holds the whole reply", async () => {
    const whole =
      "I saved the notes to your folder and shared them with Ana and the design team.";
    const { owner, task, request, threadId } = await waitingOnApproval(whole);
    // The platform's read, a beat behind the run: half the reply twice, then all of it.
    let reads = 0;
    let holdsWhole = false;
    const transcript = async (input: { threadId: string }) => {
      expect(input.threadId).toBe(threadId);
      reads += 1;
      const said =
        reads < 3 ? whole.slice(0, whole.indexOf("with") + 4) : whole;
      holdsWhole = said === whole;
      return [{ role: "assistant", content: said }];
    };
    const told: boolean[] = [];
    const resume = resumeTick({
      channelStore: {
        ...channelStore,
        recordActivity: (
          ...args: Parameters<typeof channelStore.recordActivity>
        ) => {
          told.push(holdsWhole);
          return channelStore.recordActivity(...args);
        },
      },
      transcriptHolds: waitForReplyInTranscript({
        read: transcript,
        everyMs: 5,
      }),
    });

    await asOwner(owner, () =>
      approvalService.decide(owner.id, request.id, "allow_once", "web"),
    );
    for (let tick = 0; tick < 10; tick += 1) {
      await resume();
      if (
        (await approvalStore.get(owner.id, request.id)).status === "completed"
      )
        break;
    }

    // Told once, and only after the read that a refreshing conversation makes holds all of it.
    expect(told).toEqual([true]);
    expect(await conversation(task.channelId)).toMatchObject({
      lastMessage: whole,
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * What a task was waiting on when its person's account was disabled is void once they are back.
 * ---------------------------------------------------------------------------------------------- */

describe("a task left waiting when its person's account was disabled", () => {
  /** `meanwhile`: the loops go on asking for work while the person is out. */
  const disabledAndBack = async (
    owner: AgentActor,
    meanwhile?: () => Promise<unknown>,
  ) => {
    await suspendTenant(database, owner.id, { id: "admin" });
    await meanwhile?.();
    expect(await restoreTenant(database, owner.id)).toMatchObject({
      lifted: true,
      heldBy: null,
    });
  };
  /** A task whose Bot asked something in words, and is waiting on nothing the server knows of yet. */
  const spoken = async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "Which launch date should I use?");
    const task = await start(owner, item.id);
    await tasks.idle();
    const { threadId } = await taskStore.get(owner.id, task.id);
    if (!threadId) throw new Error("The task has no thread.");
    return { owner, botId, task, threadId };
  };
  type Spoken = Awaited<ReturnType<typeof spoken>>;
  const question = ({ owner, botId, task, threadId }: Spoken) => ({
    actorId: owner.id,
    botId,
    channelId: task.channelId,
    threadId,
    runId: `task-${task.id}`,
    question: "Which launch date should I use?",
    mode: "completed_question",
  });
  /** The person's answer, queued to be given to the Bot, as answering the question leaves it. */
  const answered = async (asked: Spoken) => {
    const key = `${prefix}-answer-${randomUUID()}`;
    await asOwner(asked.owner, () =>
      queue.offer({
        kind: "person.response",
        key,
        payload: {
          ownerUserId: asked.owner.id,
          question: question(asked),
          response: "Friday.",
          threadId: asked.threadId,
        },
      }),
    );
    const row = and(
      eq(workItems.kind, "person.response"),
      eq(workItems.key, key),
    );
    // The queue is shared: before whatever another test file left due in it.
    await asOwner(asked.owner, () =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(row),
    );
    return row;
  };

  /** The loop that gives answers to the Bot, as index.ts builds it. `run`: what the answer's turn does. */
  const giveAnswers = (
    run: () => Promise<{ replyText: string }> = async () => {
      throw new Error("Nothing may run for somebody who is out.");
    },
  ) =>
    createPersonResponseTick({
      approvalQueue: queue,
      personResponseOwner: `${prefix}-answers`,
      database,
      authoriseQuestion: async () => undefined,
      approvalContinuationRunner: run,
      responsibilityStore: {} as ResponsibilityStore,
      responsibilityAnswerTurn: () => {
        throw new Error("No responsibility asked these.");
      },
      sourceForCoordinationRun: async () => null,
      channelStore,
      actorFor,
      notify: async () => undefined,
      accessLost: (userId) => accessLost(database, userId),
    });
  const decided = async (decision: "allow_once" | "deny") => {
    const waiting = await waitingOnApproval("I sent your reply to Sam.");
    await asOwner(waiting.owner, () =>
      approvalService.decide(
        waiting.owner.id,
        waiting.request.id,
        decision,
        "web",
      ),
    );
    return { ...waiting, meanwhile: resumeApproval };
  };

  const LEFT: Record<
    string,
    () => Promise<{
      owner: AgentActor;
      task: { id: string };
      meanwhile?: () => Promise<unknown>;
    }>
  > = {
    "an action allowed, met by the loop while they were out": () =>
      decided("allow_once"),
    "an action declined, met by the loop while they were out": () =>
      decided("deny"),
    "an answer met by the loop while they were out": async () => {
      const asked = await spoken();
      await answered(asked);
      return { ...asked, meanwhile: giveAnswers() };
    },
    "an action to allow": () => waitingOnApproval("I sent your reply to Sam."),
    "an action allowed and not carried out": async () => {
      const waiting = await waitingOnApproval("I sent your reply to Sam.");
      await asOwner(waiting.owner, () =>
        approvalService.decide(
          waiting.owner.id,
          waiting.request.id,
          "allow_once",
          "web",
        ),
      );
      return waiting;
    },
    "a question": async () => {
      const asked = await spoken();
      await asOwner(asked.owner, () =>
        queue.offer({
          kind: "person.question",
          key: `${prefix}-question-${randomUUID()}`,
          payload: question(asked),
        }),
      );
      return asked;
    },
    "a card to fill in": async () => {
      const asked = await spoken();
      await asOwner(asked.owner, () =>
        createDecisionWaits(database).opened({
          threadId: asked.threadId,
          runId: randomUUID(),
          botId: asked.botId,
          calls: [
            {
              toolCallId: `${prefix}-form-${randomUUID()}`,
              toolName: "askForm",
              title: "Plan your next project",
            },
          ],
        }),
      );
      return asked;
    },
    "an answer not given to the Bot yet": async () => {
      const asked = await spoken();
      await answered(asked);
      return asked;
    },
    "an answer the Bot was being given": async () => {
      const asked = await spoken();
      await database
        .update(workItems)
        .set({
          attempts: 1,
          claimedBy: "a-worker",
          leaseUntil: sql`now() + interval '1 minute'`,
        })
        .where(await answered(asked));
      return asked;
    },
  };

  test.each(Object.keys(LEFT))(
    "%s: reads failed with the reason, and Try again starts it over",
    async (left) => {
      const { owner, task, meanwhile } = await (
        LEFT[left] as (typeof LEFT)[string]
      )();
      expect(["needs_input", "working"]).toContain(
        (await taskStore.get(owner.id, task.id)).status,
      );

      const unsent = sent.length;
      await disabledAndBack(owner, meanwhile);
      expect(sent.length).toBe(unsent);

      expect(await taskStore.get(owner.id, task.id)).toMatchObject({
        status: "failed",
        failure: VOIDED_REASON,
        failedAt: expect.any(String),
        // What it asked for is not there to be answered any more.
        next: null,
      });
      expect(await tasks.counts(owner.id)).toMatchObject([
        { needsInput: 0, ready: 0, failed: 1 },
      ]);

      const before = sent.length;
      const from = asked.length;
      script = (input) => reply(input, "The reply to Sam is drafted.");
      expect((await call(owner.id, `/${task.id}/again`, "POST")).status).toBe(
        200,
      );
      await tasks.idle();
      expect(asked.length - from).toBe(1);
      expect(sent.length).toBe(before);
      expect(await taskStore.get(owner.id, task.id)).toMatchObject({
        status: "ready_for_review",
        failure: null,
        next: "The reply to Sam is drafted.",
      });
    },
  );

  test("goes on once the person speaks there, and can be marked done with its reason kept", async () => {
    const { owner, task } = await waitingOnApproval("I sent it.");
    await disabledAndBack(owner);

    expect(await taskStore.resolve(owner.id, task.id)).toMatchObject({
      status: "resolved",
      failure: VOIDED_REASON,
    });
    expect(await taskStore.reopen(owner.id, task.id)).toMatchObject({
      status: "failed",
      failure: VOIDED_REASON,
    });

    await Bun.sleep(5);
    await channelStore.recordActivity(owner, task.channelId, {
      text: "Send it after all.",
      agentId: null,
      at: new Date(),
    });
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      failure: null,
    });
  });

  test("the person was done with it before: it stays done, with nothing to say about it", async () => {
    const { owner, task } = await waitingOnApproval("I sent it.");
    expect((await taskStore.resolve(owner.id, task.id)).status).toBe(
      "resolved",
    );
    await disabledAndBack(owner);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "resolved",
      failure: null,
    });
  });

  test("an answer whose turn the disable stopped partway reads the same", async () => {
    const left = await spoken();
    const row = await answered(left);
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    await giveAnswers(async () => {
      await suspendTenant(database, left.owner.id, { id: "admin" });
      throw new Error("The Bot is paused, so it did not run.");
    })().finally(() => logged.mockRestore());
    expect(
      await database
        .select({ why: workItems.lastError, over: workItems.finishedAt })
        .from(workItems)
        .where(row),
    ).toEqual([{ why: VOIDED_REASON, over: expect.any(Date) }]);
    await restoreTenant(database, left.owner.id);
    expect(await taskStore.get(left.owner.id, left.task.id)).toMatchObject({
      status: "failed",
      failure: VOIDED_REASON,
    });
  });

  test("an answer being carried on, with something said in the conversation since, takes nothing from it", async () => {
    const left = await spoken();
    const row = await answered(left);
    await database
      .update(workItems)
      .set({
        attempts: 1,
        claimedBy: "a-worker",
        leaseUntil: sql`now() + interval '1 minute'`,
      })
      .where(row);
    await Bun.sleep(5);
    await channelStore.recordActivity(
      left.owner,
      left.task.channelId,
      {
        text: "The launch plan is ready.",
        agentId: left.botId,
        at: new Date(),
      },
      { id: `run-${randomUUID()}` },
    );
    await disabledAndBack(left.owner);
    expect(
      await database
        .select({ why: workItems.lastError })
        .from(workItems)
        .where(row),
    ).toEqual([{ why: VOIDED_REASON }]);
    expect(await taskStore.get(left.owner.id, left.task.id)).toMatchObject({
      status: "ready_for_review",
      failure: null,
      next: "The launch plan is ready.",
    });
  });

  test("work that had ended is left as it was, whatever else of theirs was void", async () => {
    const { owner, task } = await spoken();
    await disabledAndBack(owner);
    expect(await taskStore.get(owner.id, task.id)).toMatchObject({
      status: "ready_for_review",
      failure: null,
      next: "Which launch date should I use?",
    });
  });
});

describe("a turn queued by a Start from before tasks", () => {
  test("gets its task when it runs, and runs there, never in the person's own conversation", async () => {
    const { owner, own, item } = await seed();
    await asOwner(owner, () =>
      proactive.resolveSuggestion(owner.id, item.id, "started"),
    );
    // As the Start before tasks queued it: the item's id, and nothing else.
    await asOwner(owner, () =>
      queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: item.id,
        payload: { ownerUserId: owner.id, suggestionId: item.id },
      }),
    );
    script = (input) => reply(input, "The reply to Sam is drafted.");
    const from = asked.length;

    await tasks.sweep();
    await tasks.idle();

    const task = await taskStore.byItem(owner.id, item.id);
    if (!task) throw new Error("No task was opened.");
    expect(task.channelId).not.toBe(own.id);
    expect(asked.length - from).toBe(1);
    expect((await conversation(own.id))?.lastMessage).toBeNull();
    expect((await taskStore.get(owner.id, task.id)).status).toBe(
      "ready_for_review",
    );
  });

  test("waits while its person has new terms to agree to, and runs once they have", async () => {
    const { owner, item } = await seed();
    await asOwner(owner, () =>
      proactive.resolveSuggestion(owner.id, item.id, "started"),
    );
    await asOwner(owner, () =>
      queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: item.id,
        payload: { ownerUserId: owner.id, suggestionId: item.id },
      }),
    );
    script = (input) => reply(input, "The reply to Sam is drafted.");
    const from = asked.length;
    const legal = createLegalConsent(database, {
      version: `tasks-${randomUUID()}`,
      contentDigest: "digest",
    });
    configureConsentGate(legal);
    try {
      await tasks.sweep();
      await tasks.idle();
      expect(asked.length - from).toBe(0);
      const [held] = await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, PROACTIVE_TASK_KIND),
            eq(workItems.key, item.id),
          ),
        );
      expect(held).toMatchObject({ attempts: 0, finishedAt: null });

      await legal.accept(owner.id);
      await tasks.sweep();
      await tasks.idle();
      expect(asked.length - from).toBe(1);
    } finally {
      configureConsentGate(undefined);
    }
  });

  test("that already failed once under the old one-try rule is not run again", async () => {
    const { owner, item } = await seed();
    await asOwner(owner, () =>
      proactive.resolveSuggestion(owner.id, item.id, "started"),
    );
    await asOwner(owner, () =>
      database.insert(workItems).values({
        kind: PROACTIVE_TASK_KIND,
        key: item.id,
        payload: { ownerUserId: owner.id, suggestionId: item.id },
        attempts: 1,
        lastError: "The model provider is unavailable (503).",
      }),
    );
    const from = asked.length;

    await tasks.sweep().catch(() => undefined);
    await tasks.idle();

    expect(asked.length - from).toBe(0);
    expect(await taskStore.byItem(owner.id, item.id)).toBeNull();
    const [left] = await database
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, PROACTIVE_TASK_KIND),
          eq(workItems.key, item.id),
        ),
      );
    expect(left).toMatchObject({
      attempts: 2,
      finishedAt: null,
      lastError: "This turn failed before it could be tried again.",
    });
  });
});

describe("what needs the person", () => {
  test("a task waiting on an approval and a question is counted once, as the task, never again as an approval or a question", async () => {
    const { owner, botId, own, item } = await seed();
    await approvalStore.setEnabled(owner.id, true);
    script = (input) =>
      input.messages.at(-1)?.role === "tool"
        ? reply(input, "I sent your reply to Sam.")
        : callTool(input, "send_message", {
            to: "sam@example.test",
            body: "Friday works for the spec.",
          });
    const task = await start(owner, item.id);
    await tasks.idle();
    const waiting = await taskStore.get(owner.id, task.id);
    expect(waiting.status).toBe("needs_input");
    const [request] = await database
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, owner.id),
          eq(approvalRequests.status, "pending"),
        ),
      );
    if (!request) throw new Error("No approval was asked for.");
    // The Bot also asked a question in the task's conversation...
    const questionKey = `${prefix}-question-${randomUUID()}`;
    await asOwner(owner, () =>
      queue.offer({
        kind: "person.question",
        key: questionKey,
        payload: {
          actorId: owner.id,
          botId,
          channelId: task.channelId,
          threadId: waiting.threadId,
          question: "Which date works?",
        },
      }),
    );
    // Asked after the approval, the question is what it now waits for.
    expect((await taskStore.get(owner.id, task.id)).next).toBe(
      "等你回答：Which date works?",
    );
    // ...and an approval waits in the person's own conversation with it, which is no task's.
    await asOwner(owner, () =>
      database.insert(approvalRequests).values({
        ...request,
        id: randomUUID(),
        runId: randomUUID(),
        action: { ...request.action, threadId: own.threadId },
      }),
    );

    const lifecycleRoutes = new Hono<{ Variables: AppVariables }>();
    lifecycleRoutes.route(
      "/api/bots",
      createBotLifecycleRoutes(
        {
          lifecycle: createBotLifecycleStore(database),
          reset: {} as never,
          activity: createActivityStore(database),
          wakeUps: {} as never,
          profiles: profileStore,
          tasks,
        },
        async (context, next) => {
          context.set("actor", {
            id: owner.id,
            email: `${owner.id}@example.test`,
            role: "user",
          });
          await next();
        },
      ),
    );
    try {
      const response = await lifecycleRoutes.request("/api/bots/attention");
      const { bots: rows } = (await response.json()) as AttentionResponse;
      const bot = rows.find((row) => row.agentId === botId);
      expect(bot).toMatchObject({
        approvals: 1,
        questions: 0,
        tasks: { needsInput: 1, ready: 0, failed: 0 },
      });
      // What a badge adds up: the task, and the approval in their own conversation.
      expect(
        (bot?.approvals ?? 0) +
          (bot?.questions ?? 0) +
          (bot?.tasks.needsInput ?? 0),
      ).toBe(2);
    } finally {
      await database
        .delete(workItems)
        .where(
          and(
            eq(workItems.kind, "person.question"),
            eq(workItems.key, questionKey),
          ),
        );
    }
  });

  test("a card its Bot asks with in a task's conversation is the task needing input, never a question too, and its notice opens there", async () => {
    const { owner, botId, item } = await seed();
    script = (input) => reply(input, "Here is a first draft.");
    const task = await start(owner, item.id);
    await tasks.idle();
    const before = await taskStore.get(owner.id, task.id);
    expect(before.status).not.toBe("needs_input");
    if (!before.threadId) throw new Error("The task has no thread.");
    // The run ended on a form the person has not filled in yet (approvals/decision-waits.ts).
    const toolCallId = `${prefix}-form-${randomUUID()}`;
    await createDecisionWaits(database).opened({
      threadId: before.threadId,
      runId: randomUUID(),
      botId,
      calls: [
        { toolCallId, toolName: "askForm", title: "Plan your next project" },
      ],
    });
    const waiting = await taskStore.get(owner.id, task.id);
    expect(waiting.status).toBe("needs_input");
    expect(waiting.next).toBe("等你回答：Plan your next project");

    const lifecycleRoutes = new Hono<{ Variables: AppVariables }>();
    lifecycleRoutes.route(
      "/api/bots",
      createBotLifecycleRoutes(
        {
          lifecycle: createBotLifecycleStore(database),
          reset: {} as never,
          activity: createActivityStore(database),
          wakeUps: {} as never,
          profiles: profileStore,
          tasks,
        },
        async (context, next) => {
          context.set("actor", {
            id: owner.id,
            email: `${owner.id}@example.test`,
            role: "user",
          });
          await next();
        },
      ),
    );
    try {
      const response = await lifecycleRoutes.request("/api/bots/attention");
      const { bots: rows } = (await response.json()) as AttentionResponse;
      expect(rows.find((row) => row.agentId === botId)).toMatchObject({
        questions: 0,
        approvals: 0,
        tasks: { needsInput: 1 },
        waitingIn: task.channelId,
      });
    } finally {
      await database
        .delete(workItems)
        .where(
          and(
            eq(workItems.kind, DECISION_KIND),
            eq(workItems.key, `${before.threadId}:${toolCallId}`),
          ),
        );
    }
  });
});
