import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { HttpAgent } from "@ag-ui/client";
import { computerCalled } from "@xiongbao/shared/device-name";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createApprovedActionExecutor } from "../../src/approvals/execute";
import { createApprovalResumeTick } from "../../src/approvals/resume-sweep";
import { createApprovalService } from "../../src/approvals/service";
import { createApprovalStore } from "../../src/approvals/store";
import {
  type ApprovalDecision,
  approvalAction,
} from "../../src/approvals/types";
import { PERSON_INITIATOR } from "../../src/audit";
import type { ChannelStore } from "../../src/channels/routes";
import { createComputerGateway } from "../../src/computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolSuspension,
} from "../../src/computer/headless-tools";
import { createRunnerTransport } from "../../src/computer/runner-transport";
import { createDatabase } from "../../src/db/client";
import {
  agentProfiles,
  agents,
  approvalRequests,
  channels,
  groupTaskRuns,
  intelligenceChannelMappings,
  registeredDevices,
  tasks,
  users,
  wakerGroupMembers,
  wakerGroups,
  workItems,
} from "../../src/db/schema";
import { TEAM_TENANT } from "../../src/db/schema/tenant";
import { createCallDevices } from "../../src/devices/call-device";
import { createDeviceChannel } from "../../src/devices/channel";
import {
  createDeviceComputerProvider,
  createDeviceSelector,
} from "../../src/devices/selection";
import { createDeviceStore } from "../../src/devices/store";
import { createPipelineStore } from "../../src/pipeline/store";
import { createPipelineStepRunner } from "../../src/pipeline/turn-channel";
import type { ResponsibilityStore } from "../../src/responsibilities/types";
import { createTurnRunner } from "../../src/routines/run-turn";
import { createTaskProjector } from "../../src/tasks/projector";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { chosenFor, computerRemoved } from "../../src/threads/called-off";
import { createLocalThreadPlatform } from "../../src/threads/local-platform";
import { PostgresAgentRunner } from "../../src/threads/postgres-runner";
import { createWorkQueue } from "../../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./database";

/**
 * A person with their own computers, and a server beside them, for tests of what the person is asked and
 * where what they allow is carried out.
 *
 * Everything between the person and the computer is the real thing, on the real database: choosing the
 * computer, the approval gate, the resume loop, the turn runner and the pipeline. Only the model and the
 * computers are stand-ins.
 */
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

/** A database connection of one test file's own, and the people on it. */
export function peopleWithComputers() {
  const database = createDatabase(testDatabaseUrl(), TEST_POOL);
  const owners: string[] = [];

  /** After the last test of a file: its people are taken away again. */
  async function leaveNothingBehind() {
    await asPlatform(async () => {
      for (const owner of owners) {
        await database.delete(workItems).where(eq(workItems.tenantId, owner));
        await database.delete(tasks).where(eq(tasks.tenantId, owner));
        await database
          .delete(groupTaskRuns)
          .where(eq(groupTaskRuns.tenantId, owner));
        await database.delete(channels).where(eq(channels.tenantId, owner));
        await database
          .delete(registeredDevices)
          .where(eq(registeredDevices.tenantId, owner));
        await database.delete(agents).where(eq(agents.id, `${owner}-bot`));
        await database.delete(users).where(eq(users.id, owner));
      }
    });
    await database.$client.close();
  }

  /**
   * One person with these computers connected, and a server beside them. A computer is called what its id
   * is, unless `names` calls it something else. `shared`: the employee is one they share with their team.
   * `colleague`: and somebody else there is who uses it, and who is asked.
   */
  async function world(
    machines: string[],
    names: Record<string, string> = {},
    { shared = false, colleague = false } = {},
  ) {
    const owner = `asked-again-${randomUUID()}`;
    const bot = `${owner}-bot`;
    owners.push(owner);
    const person = colleague ? `colleague-of-${owner}` : owner;
    if (colleague) owners.push(person);
    await asPlatform(() =>
      database.insert(users).values(
        [...new Set([owner, person])].map((id) => ({
          id,
          email: `${id}@example.test`,
        })),
      ),
    );
    await asPlatform(async () => {
      const tenantId = shared ? TEAM_TENANT : owner;
      await database.insert(agents).values({
        id: bot,
        tenantId,
        name: "员工",
        type: "built_in",
        configuration: {},
      });
      if (shared)
        await database.insert(agentProfiles).values({
          agentId: bot,
          tenantId,
          ownerUserId: owner,
          title: "助手",
          roleDescription: "助手",
          avatarSeed: bot,
          visibility: "private",
        });
    });

    const devices = machines.map((deviceId) => ({
      deviceId,
      name: names[deviceId] ?? deviceId,
      online: true,
    }));
    /** On somebody's list, as pairing it leaves it. */
    const listed = (whose: string, ids: string[]) =>
      runAsTenant(whose, () =>
        database.insert(registeredDevices).values(
          ids.map((deviceId) => ({
            deviceId,
            name: names[deviceId] ?? deviceId,
            platform: "linux",
            tokenHash: `${whose}-${deviceId}-${randomUUID()}`,
            lastSeenAt: new Date(),
          })),
        ),
      );
    if (machines.length > 0) await listed(owner, machines);
    const channel = createDeviceChannel();
    /** What was carried out, and on which computer. */
    const ran: string[] = [];
    /** What happens while a command is being carried out. */
    const during = new Map<string, () => Promise<unknown>>();
    const connections = new Map<string, string>();
    const connect = (deviceId: string) => {
      const target = { tenantId: owner, deviceId };
      const connection = channel.attach(target, {
        send(raw: string) {
          const frame = JSON.parse(raw) as {
            type: string;
            id: string;
            payload?: { command?: string };
          };
          if (frame.type !== "action") return;
          const command = frame.payload?.command ?? "";
          ran.push(`${deviceId}: ${command}`);
          void Promise.resolve(during.get(command)?.()).then(() =>
            channel.settle(target, {
              type: "result",
              id: frame.id,
              ok: true,
              output: { command, stdout: "ok", stderr: "", exitCode: 0 },
            }),
          );
        },
      });
      connections.set(deviceId, connection);
    };
    for (const deviceId of machines) connect(deviceId);
    const chooseAfresh = () =>
      createDeviceSelector({
        ownerOf: async () => owner,
        devicesOf: async () => devices,
        isReachable: (target) => channel.isReachable(target),
        movedTo: (tenantId, place) =>
          runAsTenant(tenantId, async () => {
            const choice = await chosenFor(database, tenantId, place);
            return choice?.removed ? undefined : choice?.deviceId;
          }),
      });
    let selector = chooseAfresh();
    const pairing = createDeviceStore(database);

    const board = createTaskProjector(database);
    const store = createApprovalStore(database, board);
    const service = createApprovalService(store, undefined, undefined, {
      settlement: "database",
    });
    await runAsTenant(person, () => store.setEnabled(person, true));
    const gateway = createComputerGateway({
      provider: createDeviceComputerProvider(),
      auditStore: { insert: async () => undefined },
      policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
      transport: createRunnerTransport(channel),
      resolveDevice: (botId) => createCallDevices(selector).forCall(botId),
      machineName: async ({ deviceId }) => computerCalled(deviceId, devices),
      approvalGate: service.gate,
      approvalRefusal: service.refusal,
    });
    const computerTools = async (initiator = PERSON_INITIATOR) =>
      createHeadlessComputerTools({
        gateway,
        seat: await gateway.seatFor(bot, person),
        actor: { id: person, userId: person, initiator },
        machine: "device",
        apps: false,
      });
    const runner = new PostgresAgentRunner(
      database,
      board,
      undefined,
      async (agentId, taskRef, threadId) =>
        (await createCallDevices(selector).forWork(agentId, taskRef, threadId))
          .deviceId,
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

    const mine = <T>(work: () => T) => runAsTenant(person, work);
    /** The requests the person is being asked, oldest first. */
    const asked = () =>
      mine(async () =>
        database
          .select()
          .from(approvalRequests)
          .where(
            and(
              eq(approvalRequests.ownerUserId, person),
              eq(approvalRequests.status, "pending"),
            ),
          )
          .orderBy(asc(approvalRequests.createdAt)),
      );
    const unfinished = and(
      eq(workItems.tenantId, person),
      eq(workItems.kind, "approval.resume"),
      isNull(workItems.finishedAt),
    );
    const told = (
      threadId: string,
      commands: string[],
      more: Partial<Parameters<typeof runTurn>[0]> = {},
    ) =>
      mine(() =>
        runTurn({
          ownerUserId: person,
          routineId: "test",
          agentId: bot,
          threadId,
          instruction: commands.map((command) => `〔${command}〕`).join(""),
          initiator: PERSON_INITIATOR,
          ...more,
        }),
      ).then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof HeadlessToolSuspension)) throw error;
        },
      );
    /** The conversation this thread is, which is where a card is. */
    const shown = async (threadId: string) => {
      const conversation = `conversation-${threadId}`;
      await mine(async () => {
        await database
          .insert(channels)
          .values({ id: conversation, name: "对话", description: "" })
          .onConflictDoNothing();
        await database
          .insert(intelligenceChannelMappings)
          .values({ userId: person, channelId: conversation, threadId })
          .onConflictDoNothing();
      });
      return conversation;
    };
    return {
      ran,
      during,
      asked,
      /** The one request the person is being asked. */
      async onlyAsked() {
        const [request, ...more] = await asked();
        if (!request || more.length > 0)
          throw new Error("The person is not being asked exactly one thing.");
        return request;
      },
      /** The person answers, does what `next` does, and the server carries the answer all the way on. */
      async answer(
        id: string,
        decision: ApprovalDecision = "allow_once",
        next?: () => Promise<unknown>,
      ) {
        await mine(() => service.decide(person, id, decision, "web"));
        await next?.();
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
      /** What the person's page lists, read again as it is when the page is opened. */
      async page() {
        const { requests } = await mine(() => service.inbox(person));
        return requests.filter((request) => request.status === "pending");
      },
      /** The device app on this computer is closed and opened again. */
      reopenTheAppOn(deviceId: string) {
        channel.detach(String(connections.get(deviceId)));
        connect(deviceId);
      },
      /** The person takes this computer off their list. */
      async remove(deviceId: string) {
        await runAsTenant(owner, () =>
          computerRemoved(database, owner, deviceId),
        );
        const target = { tenantId: owner, deviceId };
        devices.splice(
          devices.findIndex((device) => device.deviceId === deviceId),
          1,
        );
        channel.revoke(target);
      },
      /**
       * The person tells the coworker, in a conversation of its own, to run `commands` one after the
       * other. Back once the coworker is done or waits for the person.
       */
      async conversation(...commands: string[]) {
        const threadId = randomUUID();
        await told(threadId, commands);
        return threadId;
      },
      /** The person says more in a conversation they have already. */
      says: (threadId: string, ...commands: string[]) =>
        told(threadId, commands),
      /**
       * The coworker asked them something and its turn ended there; once they answer, however much later,
       * that same piece of work goes on with `commands`.
       */
      async question() {
        const threadId = randomUUID();
        const runRef = randomUUID();
        await told(threadId, [], { runId: runRef, runRef });
        return {
          threadId,
          answered: (...commands: string[]) =>
            told(threadId, commands, { runRef, cardOwnedByCaller: true }),
        };
      },
      /**
       * In this conversation a colleague is handed `commands`. It works as a hand-over does
       * (`agents/handoff-delivery.ts`): in a new thread nobody is shown, with a card that names the
       * conversation it was asked for in.
       */
      async handedOver(from: string, ...commands: string[]) {
        const threadId = randomUUID();
        const runId = randomUUID();
        await mine(() =>
          board.opened({
            tenantId: person,
            title: "交给同事的活",
            executorAgentId: bot,
            source: "handoff",
            channelRef: from,
            runRef: runId,
          }),
        );
        await told(threadId, commands, {
          runId,
          runRef: runId,
          cardOwnedByCaller: true,
        });
        return threadId;
      },
      /** 「改用这台」 on the card in this conversation that asks for a computer. */
      async goOnWith(threadId: string, deviceId: string) {
        const conversation = await shown(threadId);
        expect(
          await pairing.goesOn(person, {
            card: randomUUID(),
            conversation,
            deviceId,
            choose: false,
            byItself: false,
          }),
        ).toBe("yes");
      },
      /** Whoever is asked has these computers on their own list. */
      alsoHas: (...ids: string[]) => listed(person, ids),
      /** 「暂不」 on that card. */
      async notNow(threadId: string) {
        await pairing.sayOnCard(person, {
          card: randomUUID(),
          conversation: await shown(threadId),
          said: "later",
        });
      },
      /** A computer they took off their list is paired again, as the same one. */
      pairAgain(deviceId: string) {
        devices.push({ deviceId, name: deviceId, online: true });
        connect(deviceId);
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
                instruction: commands
                  .map((command) => `〔${command}〕`)
                  .join(""),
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

  return { world, leaveNothingBehind };
}
