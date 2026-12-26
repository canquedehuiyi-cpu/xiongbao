import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HttpAgent } from "@ag-ui/client";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createApprovedActionExecutor } from "../src/approvals/execute";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { type ApprovalDecision, approvalAction } from "../src/approvals/types";
import { PERSON_INITIATOR } from "../src/audit";
import type { ChannelStore } from "../src/channels/routes";
import { createComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import { createRunnerTransport } from "../src/computer/runner-transport";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  groupTaskRuns,
  tasks,
  users,
  wakerGroupMembers,
  wakerGroups,
  workItems,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import {
  createDeviceComputerProvider,
  createDeviceSelector,
} from "../src/devices/selection";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { createTurnRunner } from "../src/routines/run-turn";
import { createTaskProjector } from "../src/tasks/projector";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A crew's step whose turn asks the person more than once, on the person's own computers.
 *
 * The step waits on one request by its id. Once that is answered the coworker's turn goes on, and may
 * stop on another: it has a second command to run, or the first request no longer stood -- it was opened
 * by a server that did not write down which computer it was for, or the computer in use has changed since
 * -- and is asked for again. The step has to wait on the new request then. Left on the old one, which
 * nobody will answer a second time, the crew's run stood still for good and the steps after it never ran.
 *
 * Everything between the person and the computer is the real thing, on the real database: choosing the
 * computer, the approval gate, the resume loop, the turn runner and the pipeline. Only the model and the
 * computers are stand-ins.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const owners: string[] = [];

afterAll(async () => {
  await asPlatform(async () => {
    for (const owner of owners) {
      await database.delete(workItems).where(eq(workItems.tenantId, owner));
      await database.delete(tasks).where(eq(tasks.tenantId, owner));
      await database
        .delete(groupTaskRuns)
        .where(eq(groupTaskRuns.tenantId, owner));
      await database.delete(users).where(eq(users.id, owner));
    }
  });
  await database.$client.close();
});

type ModelMessage = { role: string; content?: unknown };

/** The commands an instruction asks for, each written 〔so〕. */
const commandsIn = (messages: ModelMessage[]) =>
  messages
    .filter((message) => message.role === "user")
    .flatMap((message) => [...String(message.content).matchAll(/〔(.+?)〕/g)])
    .map((match) => String(match[1]));

/**
 * The model: runs the commands it was given one by one, asks again for one it is told was not done, and
 * then says how it went. Told that the person declined, it leaves the rest.
 */
function answerOf(messages: ModelMessage[]): { run: string } | { say: string } {
  const commands = commandsIn(messages);
  const results = messages
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content));
  if (results.some((result) => /declined/i.test(result)))
    return { say: "本人不同意，没有做。" };
  const carriedOut = results.filter((result) => !/^Not done:/.test(result));
  const next = commands[carriedOut.length];
  return next ? { run: next } : { say: `做完了 ${commands.length} 条命令。` };
}

const model: typeof fetch = Object.assign(
  async (_url: unknown, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)) as {
      threadId: string;
      runId: string;
      messages: ModelMessage[];
    };
    const { threadId, runId } = input;
    const answer = answerOf(input.messages);
    const id = randomUUID();
    const body =
      "say" in answer
        ? [
            { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
            {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: id,
              delta: answer.say,
            },
            { type: "TEXT_MESSAGE_END", messageId: id },
          ]
        : [
            {
              type: "TOOL_CALL_START",
              toolCallId: id,
              toolCallName: "computer_run_command",
              parentMessageId: `${id}-message`,
            },
            {
              type: "TOOL_CALL_ARGS",
              toolCallId: id,
              delta: JSON.stringify({ command: answer.run }),
            },
            { type: "TOOL_CALL_END", toolCallId: id },
          ];
    return new Response(
      [
        { type: "RUN_STARTED", threadId, runId },
        ...body,
        { type: "RUN_FINISHED", threadId, runId },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
  { preconnect: () => undefined },
);

/** One person with these computers connected, and a server beside them. */
async function world(machines: string[]) {
  const owner = `asked-again-${randomUUID()}`;
  const bot = `${owner}-bot`;
  owners.push(owner);
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` }),
  );
  await runAsTenant(owner, () =>
    database
      .insert(agents)
      .values({ id: bot, name: "员工", type: "built_in", configuration: {} }),
  );

  const devices = machines.map((deviceId) => ({ deviceId, online: true }));
  const channel = createDeviceChannel();
  /** What was carried out, and on which computer. */
  const ran: string[] = [];
  for (const deviceId of machines) {
    const target = { tenantId: owner, deviceId };
    channel.attach(target, {
      send(raw: string) {
        const frame = JSON.parse(raw) as {
          type: string;
          id: string;
          payload?: { command?: string };
        };
        if (frame.type !== "action") return;
        const command = frame.payload?.command ?? "";
        ran.push(`${deviceId}: ${command}`);
        queueMicrotask(() =>
          channel.settle(target, {
            type: "result",
            id: frame.id,
            ok: true,
            output: { command, stdout: "ok", stderr: "", exitCode: 0 },
          }),
        );
      },
    });
  }
  const chooseAfresh = () =>
    createDeviceSelector({
      ownerOf: async () => owner,
      devicesOf: async () => devices,
      isReachable: (target) => channel.isReachable(target),
    });
  let selector = chooseAfresh();

  const board = createTaskProjector(database);
  const store = createApprovalStore(database, board);
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  await runAsTenant(owner, () => store.setEnabled(owner, true));
  const gateway = createComputerGateway({
    provider: createDeviceComputerProvider(),
    auditStore: { insert: async () => undefined },
    policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
    transport: createRunnerTransport(channel),
    resolveDevice: (botId) => selector.forBot(botId),
    approvalGate: service.gate,
    approvalRefusal: service.refusal,
  });
  const computerTools = async (initiator = PERSON_INITIATOR) =>
    createHeadlessComputerTools({
      gateway,
      seat: await gateway.seatFor(bot, owner),
      actor: { id: owner, userId: owner, initiator },
      machine: "device",
      apps: false,
    });
  const runner = new PostgresAgentRunner(
    database,
    board,
    undefined,
    async (agentId, taskRef) =>
      (
        await (taskRef
          ? selector.forTask(agentId, taskRef)
          : selector.forBot(agentId))
      ).deviceId,
  );
  const runTurn = createTurnRunner({
    intelligence: createLocalThreadPlatform(runner),
    runner,
    toolsForTurn: ({ initiator }) => computerTools(initiator),
    buildAgentFor: async ({ agentId }) =>
      new HttpAgent({
        agentId,
        url: "https://agent.example/ag-ui",
        fetch: model,
      }),
  });
  const pipeline = createPipelineStore({
    database,
    board,
    canUse: async () => true,
    executeStep: createPipelineStepRunner({ runTurn }),
  });
  const tick = createApprovalResumeTick({
    approvalQueue: createWorkQueue(database),
    approvalOwner: `sweep-${owner}`,
    approvalService: service,
    executeApprovedAction: createApprovedActionExecutor({
      sourceFor: async () => ({}),
      gate: service.gate,
      computerTools: (_actor, _bot, initiator) => computerTools(initiator),
      hostTools: () => [],
      callTool: async () => {
        throw new Error("No app is used here.");
      },
      credentialActorFor: async (actor) => actor,
      coordinationCall: async () => null,
      answer: (result) => result.text,
      privateShareToolRef: "share/none",
      refusalMarker: "!!",
      personInitiator: PERSON_INITIATOR,
    }),
    database,
    responsibilityStore: {} as ResponsibilityStore,
    groupConversations: { continueWaiting: (_approvalId, run) => run() },
    approvalContinuationRunner: runTurn,
    channelStore: {
      recordActivity: async () => undefined,
    } as unknown as ChannelStore,
    actorFor: async (id) => ({ id, role: "user" }),
    notify: async () => undefined,
    pipeline,
  });

  const mine = <T>(work: () => T) => runAsTenant(owner, work);
  /** The requests the person is being asked, oldest first. */
  const asked = () =>
    mine(async () =>
      database
        .select()
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.ownerUserId, owner),
            eq(approvalRequests.status, "pending"),
          ),
        )
        .orderBy(asc(approvalRequests.createdAt)),
    );
  const unfinished = and(
    eq(workItems.tenantId, owner),
    eq(workItems.kind, "approval.resume"),
    isNull(workItems.finishedAt),
  );
  return {
    ran,
    asked,
    /** The one request the person is being asked. */
    async onlyAsked() {
      const [request, ...more] = await asked();
      if (!request || more.length > 0)
        throw new Error("The person is not being asked exactly one thing.");
      return request;
    },
    /** The person answers, and the server carries the answer all the way on. */
    async answer(id: string, decision: ApprovalDecision = "allow_once") {
      await mine(() => service.decide(owner, id, decision, "web"));
      for (let tries = 0; tries < 20; tries += 1) {
        // Due first, whatever else this database's queue still holds.
        const left = await mine(async () =>
          database
            .update(workItems)
            .set({ runAt: sql`now() - interval '1 year'` })
            .where(unfinished)
            .returning({ key: workItems.key }),
        );
        if (left.length === 0) return;
        await asPlatform(tick);
      }
      throw new Error("The answer was never carried on.");
    },
    /** The server is started again, and the computers now come in the other order. */
    restartWithTheOtherComputerFirst() {
      devices.reverse();
      selector = chooseAfresh();
    },
    /** This request, as a server before the upgrade wrote it: nothing says which computer it is for. */
    async asWrittenBeforeTheUpgrade(id: string) {
      await mine(async () => {
        const [row] = await database
          .select({ action: approvalRequests.action })
          .from(approvalRequests)
          .where(eq(approvalRequests.id, id));
        const { machine, ...before } = row?.action ?? {};
        expect(machine).toBe(machines[0]);
        const action = approvalAction(
          before as Parameters<typeof approvalAction>[0],
        );
        await database
          .update(approvalRequests)
          .set({ action, actionDigest: action.actionDigest })
          .where(eq(approvalRequests.id, id));
      });
    },
    /** The run as a server before the upgrade left it: its step still names the first request. */
    async leftOnTheFirst(runId: string, approvalId: string) {
      const moved = await mine(async () =>
        database
          .update(groupTaskRuns)
          .set({
            steps: sql`jsonb_set(${groupTaskRuns.steps}, '{0,approvalId}', to_jsonb(${approvalId}::text))`,
          })
          .where(
            and(
              eq(groupTaskRuns.id, runId),
              sql`${groupTaskRuns.steps}->0->>'approvalId' <> ${approvalId}`,
            ),
          )
          .returning({ id: groupTaskRuns.id }),
      );
      expect(moved).toEqual([{ id: runId }]);
    },
    /** A crew of two steps, driven until it is done or waits: the first runs `commands`. */
    async crew(...commands: string[]) {
      const groupId = randomUUID();
      const runId = await mine(async () => {
        await database
          .insert(wakerGroups)
          .values({ id: groupId, tenantId: owner, name: "组" });
        await database
          .insert(wakerGroupMembers)
          .values({ groupId, agentId: bot, position: "0" });
        const templateId = await pipeline.createTemplate({
          tenantId: owner,
          groupId,
          name: "两步的流程",
          steps: [
            {
              id: "work",
              agentId: bot,
              instruction: commands.map((command) => `〔${command}〕`).join(""),
            },
            { id: "sum-up", agentId: bot, instruction: "说说做得怎么样。" },
          ],
        });
        const started = await pipeline.start({
          tenantId: owner,
          templateId,
          task: "活",
          initiatedBy: owner,
        });
        await pipeline.advance({ tenantId: owner, runId: started.runId });
        return started.runId;
      });
      const now = async () => {
        const [run] = await mine(async () =>
          database
            .select()
            .from(groupTaskRuns)
            .where(eq(groupTaskRuns.id, runId)),
        );
        if (!run) throw new Error("The run is gone.");
        return run;
      };
      return {
        id: runId,
        now,
        /** The run is over. What follows a decision is driven after it is finished, so it is waited for. */
        async ended() {
          for (let tries = 0; tries < 100; tries += 1) {
            const run = await now();
            if (run.status !== "running") return run;
            await Bun.sleep(20);
          }
          return now();
        },
        /** The crew's own card and the first step's, as the board shows them. */
        async cards() {
          const { parentTaskId, steps } = await now();
          const card = async (taskId: string) => {
            const [row] = await mine(async () =>
              database
                .select({
                  status: tasks.status,
                  pendingApprovalId: tasks.pendingApprovalId,
                })
                .from(tasks)
                .where(and(eq(tasks.tenantId, owner), eq(tasks.id, taskId))),
            );
            return row;
          };
          return {
            crew: await card(String(parentTaskId)),
            step: await card(String(steps[0]?.taskId)),
          };
        },
      };
    },
  };
}

/** Both cards wait for the person on this request. */
const waitingOn = (id: string) => {
  const card = { status: "needs_action", pendingApprovalId: id } as const;
  return { crew: card, step: card };
};
const DONE = {
  status: "done",
  steps: [
    { id: "work", state: "done", output: "做完了 1 条命令。" },
    { id: "sum-up", state: "done" },
  ],
};

test("a request left over from before the upgrade is asked again, and the crew goes on once that is allowed", async () => {
  const { crew, onlyAsked, asWrittenBeforeTheUpgrade, answer, asked, ran } =
    await world(["laptop"]);
  const run = await crew("tidy-up");
  const old = await onlyAsked();
  await asWrittenBeforeTheUpgrade(old.id);

  // Nobody can say which computer it was for, so nothing is done on it: the person is asked once more.
  await answer(old.id);
  expect(ran).toEqual([]);
  const again = await onlyAsked();
  expect(again.id).not.toBe(old.id);
  expect(again.action).toMatchObject({ machine: "laptop" });
  expect(await run.now()).toMatchObject({
    status: "awaiting_action",
    cursor: 0,
    steps: [{ state: "awaiting_action", approvalId: again.id }, {}],
  });
  expect(await run.cards()).toEqual(waitingOn(again.id));

  await answer(again.id);
  expect(await run.ended()).toMatchObject(DONE);
  expect(ran).toEqual(["laptop: tidy-up"]);
  expect(await asked()).toEqual([]);
  expect(await run.cards()).toMatchObject({
    crew: { pendingApprovalId: null },
    step: { pendingApprovalId: null },
  });
});

test("a crew left on its first request by a server before the upgrade goes on once the second is allowed", async () => {
  const {
    crew,
    onlyAsked,
    answer,
    asked,
    ran,
    leftOnTheFirst,
    asWrittenBeforeTheUpgrade,
  } = await world(["laptop"]);
  const run = await crew("one", "two");
  const first = await onlyAsked();
  await answer(first.id);
  // The person was already being asked the second thing when the server was upgraded.
  await leftOnTheFirst(run.id, first.id);
  const second = await onlyAsked();
  await asWrittenBeforeTheUpgrade(second.id);

  await answer(second.id);
  const third = await onlyAsked();
  expect(third.action).toMatchObject({ args: { command: "two" } });
  expect(await run.cards()).toEqual(waitingOn(third.id));
  await answer(third.id);
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "做完了 2 条命令。" }, { state: "done" }],
  });
  expect(ran).toEqual(["laptop: one", "laptop: two"]);
  expect(await asked()).toEqual([]);
});

test("a crew's request allowed after the computer in use changed is asked again, and the crew goes on", async () => {
  const {
    crew,
    onlyAsked,
    restartWithTheOtherComputerFirst,
    answer,
    asked,
    ran,
  } = await world(["laptop", "desktop"]);
  const run = await crew("tidy-up");
  const first = await onlyAsked();
  expect(first.action).toMatchObject({ machine: "laptop" });
  restartWithTheOtherComputerFirst();

  await answer(first.id);
  expect(ran).toEqual([]);
  const second = await onlyAsked();
  expect(second.id).not.toBe(first.id);

  await answer(second.id);
  expect(await run.ended()).toMatchObject(DONE);
  // Once, and on the computer the person was asked about the second time.
  expect(ran).toEqual([`${second.action.machine}: tidy-up`]);
  expect(await asked()).toEqual([]);
});

test("a crew's step that asks for three things one after the other gets through all of them", async () => {
  const { crew, onlyAsked, answer, asked, ran } = await world(["laptop"]);
  const run = await crew("one", "two", "three");
  for (const command of ["one", "two", "three"]) {
    const request = await onlyAsked();
    expect(request.action).toMatchObject({ args: { command } });
    expect(await run.now()).toMatchObject({
      status: "awaiting_action",
      steps: [{ approvalId: request.id }, {}],
    });
    expect(await run.cards()).toEqual(waitingOn(request.id));
    await answer(request.id);
  }
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "做完了 3 条命令。" }, { state: "done" }],
  });
  expect(ran).toEqual(["laptop: one", "laptop: two", "laptop: three"]);
  expect(await asked()).toEqual([]);
});

test("a crew's second request that is declined is told to its step, and nothing is done", async () => {
  const { crew, onlyAsked, asWrittenBeforeTheUpgrade, answer, asked, ran } =
    await world(["laptop"]);
  const run = await crew("tidy-up");
  const old = await onlyAsked();
  await asWrittenBeforeTheUpgrade(old.id);
  await answer(old.id);
  await answer((await onlyAsked()).id, "deny");
  expect(await run.ended()).toMatchObject({
    status: "done",
    steps: [{ state: "done", output: "本人不同意，没有做。" }, {}],
  });
  expect(ran).toEqual([]);
  expect(await asked()).toEqual([]);
});
