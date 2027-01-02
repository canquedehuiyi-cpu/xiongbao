import { buildResponsibilityTurn } from "@xiongbao/shared/responsibility-turn";
import { toolSegmentsFor, turnTimeoutFor } from "@xiongbao/toolkit/limits";
import type { ComponentCatalog } from "@xiongbao/toolkit/ports";
import { isExternalEmployee } from "../agents/acp/external";
import { canUseComputer } from "../agents/computer-access";
import { BOT_PAUSED_REASON, whyNotRun } from "../agents/lifecycle";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { toolParameters } from "../agents/tool-parameters";
import { serverTurnAdmission } from "../agents/turn-admission";
import { PERSON_QUESTION_WAITING } from "../approvals/question-resume";
import {
  parseApprovalContinuation,
  parseApprovalResult,
} from "../approvals/types";
import { type AuditStore, carriedOnBy } from "../audit";
import type { ChannelStore } from "../channels/routes";
import type { ComputerGateway } from "../computer/gateway";
import { createHeadlessComputerTools } from "../computer/headless-tools";
import type { Database } from "../db/client";
import type { DeliveryScope } from "../delivery/types";
import type { QuotaService } from "../quota/limits";
import {
  createTurnRunner,
  type IntelligenceLike,
  type RunnerLike,
} from "../routines/run-turn";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { reasonOfRun } from "../tenant/void-actions";
import { arrangementOf, calledOff } from "../threads/called-off";
import type { HoldConversation } from "../threads/one-at-a-time";
import { markUntrusted } from "../untrusted-content";
import { createWorkQueue } from "../work/queue";
import type { SignInOfWork } from "../xiongbao-account/sign-in";
import { goalTakenBackReason } from "./account-cut";
import {
  type BusyRetry,
  createResponsibilityEngine,
  type ResponsibilityEngine,
} from "./engine";
import { responsibilityTools } from "./tools";
import { type ResponsibilityStore, whyItRepeats } from "./types";

/**
 * The deployment's responsibility engine: a responsibility's turn, with the computer when the Bot
 * may use it and the responsibility's own tools, and its reply posted to the channel it watches.
 *
 * Moved out of index.ts verbatim. `notify` is taken as a function because delivery is assigned after
 * this is created, and a reply reads it when it is posted, never when this is built.
 *
 * This product's additions ride along, each optional so a test can leave them out: a responsibility run
 * is board work (ticket 020: `board`, `quota`, `deviceIdOf`), frozen for a banned workspace (spec J5:
 * `accessRevokedOf`), and its computer tools say where they act and what the person disabled
 * (`machine`, `appsFor`, `disabledFor`). The turn runner is the server's (routines/run-turn.ts), so
 * its usage row and card ports are always filled in.
 */
export function createServerResponsibilityEngine(deps: {
  database: Database;
  responsibilityStore: ResponsibilityStore;
  routineIntelligence: IntelligenceLike;
  routineAgentRunner: RunnerLike;
  componentCatalog: ComponentCatalog;
  buildAgentFor: Parameters<typeof createTurnRunner>[0]["buildAgentFor"];
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  computerGateway: ComputerGateway | undefined;
  agentProfileStore: AgentProfileStore;
  bootAuditStore: AuditStore;
  signInService: Parameters<typeof createHeadlessComputerTools>[0]["signIn"];
  channelStore: ChannelStore;
  notify: (
    scope: DeliveryScope,
    input: { id: string; kind: "reply"; text: string },
  ) => Promise<void>;
  /** How long a run waits for a busy conversation. `BUSY_RETRY` unless a test says otherwise. */
  busyRetry?: BusyRetry;
  /** Take the conversation a run works in, before its card: see the engine's own `hold`. */
  hold?: HoldConversation;
  /** An event that woke a coworker is board work too (ticket 020): same projector, same ceiling. */
  board?: Pick<TaskProjector, "opened" | "finished">;
  quota?: QuotaService;
  deviceIdOf?: (
    agentId: string,
    taskRef?: string,
    channelId?: string,
  ) => Promise<string | null>;
  /** Spec J5: a responsibility woken for a banned workspace stays in place until the ban is lifted. */
  accessRevokedOf?: (userId: string, since?: number) => Promise<boolean>;
  signInOf?: SignInOfWork;
  /** One line of a Bot in its own conversation. False: the conversation is mid-run. */
  say?: (line: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }) => Promise<unknown>;
  /** Where the computer tools act, so their descriptions tell the model the truth (G5). */
  machine?: "device" | "workspace";
  /** Whether this run gets the local-app tools (device MCP bridge §4.1). */
  appsFor?: (agentId: string, actorId: string) => Promise<boolean>;
  /** The tools this person disabled for this Bot (SEC1 D4). */
  disabledFor?: (
    actorId: string,
    agentId: string,
  ) => Promise<(toolRef: string) => boolean>;
}): ResponsibilityEngine {
  const {
    database,
    responsibilityStore,
    routineIntelligence,
    routineAgentRunner,
    componentCatalog,
    buildAgentFor,
    actorFor,
    computerGateway,
    agentProfileStore,
    bootAuditStore,
    signInService,
    channelStore,
  } = deps;
  const responsibilityQueue = createWorkQueue(database);
  const responsibilityEngine: ResponsibilityEngine = createResponsibilityEngine(
    {
      store: responsibilityStore,
      queue: responsibilityQueue,
      ...(deps.busyRetry ? { busyRetry: deps.busyRetry } : {}),
      ...(deps.hold ? { hold: deps.hold } : {}),
      ...(deps.board ? { board: deps.board } : {}),
      ...(deps.quota ? { quota: deps.quota } : {}),
      ...(deps.deviceIdOf ? { deviceIdOf: deps.deviceIdOf } : {}),
      ...(deps.accessRevokedOf
        ? { accessRevokedOf: deps.accessRevokedOf }
        : {}),
      ...(deps.signInOf ? { signInOf: deps.signInOf } : {}),
      takenBack: async ({ responsibilityId, continuation, off, ...run }) => {
        if (!continuation) return undefined;
        const since = continuation.answeredAt ?? continuation.resumed?.at;
        return runAsTenant(run.ownerUserId, async () => {
          const why =
            // After an approval too: the step it was for is carried out already, and only the turn is left.
            (since &&
              (await calledOff(
                database,
                run.ownerUserId,
                {
                  agentId: run.agentId,
                  threadId: run.threadId,
                  runId: run.runId,
                  by: arrangementOf({
                    kind: "responsibility",
                    id: responsibilityId,
                  }),
                },
                since,
                "answered",
              ))) ||
            (off && "over") ||
            // Paused before they answered: it does not begin, and what was done of it is not left unsaid.
            ((await whyNotRun(run.ownerUserId, run.agentId)) ===
              BOT_PAUSED_REASON &&
              "resting");
          return why
            ? goalTakenBackReason(database, continuation, why)
            : undefined;
        });
      },
      say: async ({ runId, ownerUserId, agentId, threadId }, text) =>
        deps.say?.({
          tenantId: ownerUserId,
          agentId,
          threadId,
          id: `goal-run-off:${runId}`,
          text,
        }),
      voidedReasonOf: ({ ownerUserId, runId, continuation }) =>
        runAsTenant(ownerUserId, () =>
          reasonOfRun(
            database,
            ownerUserId,
            runId,
            continuation?.waiting.approvalId,
          ),
        ),
      runTurn: async (context) => {
        // A goal on trial is marked on its initiator, which every door that holds a run to reading
        // asks (`isReadOnlyInitiator`). Read off the goal as this run began, never from the event.
        const initiator = carriedOnBy(
          {
            kind: "responsibility",
            id: context.responsibilityId,
            ...(context.trial ? { trial: true as const } : {}),
          },
          context.continuation?.resumed ??
            // Answered under a version that did not say when.
            (context.continuation?.waiting.kind === PERSON_QUESTION_WAITING
              ? { said: true }
              : undefined),
        );
        const tools = responsibilityTools({
          store: responsibilityStore,
          engine: responsibilityEngine,
          ownerUserId: context.ownerUserId,
          agentId: context.agentId,
          channelId: context.channelId,
          responsibilityRunId: context.runId,
          ...(context.trial ? { trial: true } : {}),
        });
        /*
         * An external employee works on its hirer's computer, in its own agent, and is slower than a
         * patrol's light clock allows: its goal's run keeps the working clock (外部员工接试运行职责).
         */
        const external = await isExternalEmployee(
          database,
          context.ownerUserId,
          context.agentId,
        ).catch(() => false);
        const runner = createTurnRunner({
          // A responsibility's patrol is a light turn and keeps the light clock (期五).
          turnTimeoutMs: external
            ? turnTimeoutFor("unattended")
            : turnTimeoutFor("patrol"),
          maxToolSegments: toolSegmentsFor("patrol"),
          admission: serverTurnAdmission,
          intelligence: routineIntelligence,
          runner: routineAgentRunner,
          components: componentCatalog,
          buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
          toolsForTurn: async () => {
            const actor = await actorFor(context.ownerUserId);
            // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
            // A run on trial only reads, and the computer is never only reading.
            const computer =
              !context.trial &&
              computerGateway &&
              canUseComputer(
                await agentProfileStore
                  .get(actor, context.agentId)
                  .catch(() => null),
                actor,
              )
                ? createHeadlessComputerTools({
                    gateway: computerGateway,
                    seat: await computerGateway.seatFor(
                      context.agentId,
                      actor.id,
                    ),
                    actor: { id: actor.id, userId: actor.id, initiator },
                    auditStore: bootAuditStore,
                    ...(signInService ? { signIn: signInService } : {}),
                    ...(deps.machine ? { machine: deps.machine } : {}),
                    ...(deps.appsFor
                      ? { apps: await deps.appsFor(context.agentId, actor.id) }
                      : {}),
                    ...(deps.disabledFor
                      ? {
                          disabled: await deps.disabledFor(
                            actor.id,
                            context.agentId,
                          ),
                        }
                      : {}),
                  })
                : [];
            return [
              ...computer,
              ...tools.map((tool) => ({
                definition: {
                  name: tool.name,
                  description: tool.description,
                  parameters: toolParameters(tool.parameters),
                },
                execute: (args: unknown) => tool.execute(args),
              })),
            ];
          },
        });
        const saved = context.continuation;
        const snapshot = saved
          ? parseApprovalContinuation(saved.waiting.continuation)
          : undefined;
        const toolResult = saved
          ? parseApprovalResult(saved.response)
          : undefined;
        return runner({
          ownerUserId: context.ownerUserId,
          routineId: context.responsibilityId,
          agentId: context.agentId,
          threadId: context.threadId,
          runId: context.turnRunId,
          // The engine's card is this run's record: the runner files and counts none of its own.
          runRef: context.runId,
          cardOwnedByCaller: context.cardOwnedByCaller,
          initiator,
          signal: context.signal,
          /*
           * The same run tried again (`FAILED_RETRY`) or picked up after a crash sends its message
           * once: one the conversation already holds is not added twice. Counted by its events, so
           * a run that took more events while it waited sends them, in a message of its own.
           */
          turnMessageId: `responsibility-turn:${context.runId}:${1 + (context.laterEvents?.length ?? 0)}`,
          ...(snapshot && toolResult
            ? {
                continuation: {
                  snapshot,
                  result: toolResult,
                  messageId: `responsibility-result:${context.runId}:${snapshot.toolCallId}`,
                },
              }
            : {}),
          instruction: buildResponsibilityTurn({
            instruction: context.instruction,
            successCriteria: context.successCriteria,
            progress: context.progress,
            trigger: context.event,
            /*
             * One event is its payload, as it always was. Several folded into this run are a list
             * of each one's source, type and payload, oldest first, in one envelope.
             */
            eventData: context.laterEvents?.length
              ? markUntrusted(
                  JSON.stringify(
                    [context.event, ...context.laterEvents].map(
                      ({ source, type, payload }) => ({
                        source,
                        type,
                        payload,
                      }),
                    ),
                  ),
                  `${context.event.source} events`,
                )
              : markUntrusted(
                  JSON.stringify(context.event.payload),
                  `${context.event.source} event`,
                ),
            ...(context.laterEvents?.length
              ? { events: context.laterEvents.length + 1 }
              : {}),
            responsibilityId: context.responsibilityId,
            ...(context.repeats
              ? { repeats: whyItRepeats(context.repeats) }
              : {}),
            ...(context.trial ? { trial: true } : {}),
          }),
        });
      },
      onReply: async (context, text) => {
        await channelStore.recordActivity(
          await actorFor(context.ownerUserId),
          context.channelId,
          { text, agentId: context.agentId, at: new Date() },
          { id: `responsibility:${context.runId}` },
        );
        await deps.notify(
          {
            ownerUserId: context.ownerUserId,
            channelId: context.channelId,
            agentId: context.agentId,
            threadId: context.threadId,
          },
          { id: `responsibility:${context.runId}`, kind: "reply", text },
        );
      },
    },
  );
  return responsibilityEngine;
}
