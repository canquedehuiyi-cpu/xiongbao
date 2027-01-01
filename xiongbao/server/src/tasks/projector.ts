import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { and, count, eq, lt, not, notInArray, or, sql } from "drizzle-orm";
import { NOT_SHOWN } from "../../../shared/component-markers";
import { attachmentIdsIn } from "../channels/attachment-parts";
import { HEADLESS_COMPONENTS } from "../components/headless";
import type { Database } from "../db/client";
import { approvalRequests, groupTaskRuns, tasks } from "../db/schema";
import { taskArchives } from "../db/schema/task-archives";
import { stepCalledOff, stepParked } from "../pipeline/parked";
import type { QuotaService } from "../quota/limits";
import { actedNearCard } from "../tenant/acted-nearby";
import { cardsActedNear } from "../tenant/acted-steps";
import { runAsTenant } from "../tenant/context";
import { cardSays, giveBackQuota, onCard } from "../tenant/void-records";
import {
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  VOIDED_WORDS,
} from "../tenant/voided";
import { handedOn } from "../threads/called-off";
import { withoutVoid } from "./account-cut";
import { editedFiles } from "./diff-summary";
import { staleUnattendedCards } from "./reclaim";

/**
 * What fired an unattended card, finer than its `source` lane (story C2), as the board's 自主工作
 * sub-label reads it: `routine` a routine firing (例行), `responsibility` a duty (职责), `proactive` a
 * Bot's background research (巡检), `wake_up` a follow-up a Bot scheduled for itself, `project_wiki`
 * a round writing a project's handbook, and `automation:<id>` an automation's own run. The board keys
 * its sub-labels by exact value, so `wake_up`, `project_wiki` (and `automation:<id>`, until the board
 * matches the `automation:` prefix) fall back to
 * the lane's own sub-label, 例行 for the `routine` lane. Free text in the column, so a new trigger
 * needs no migration -- only a member here. A person's own turn stores none.
 */
export type TriggerSource =
  | "proactive"
  | "routine"
  | "responsibility"
  | "wake_up"
  | "heartbeat"
  | "board_claim"
  | "project_wiki"
  | `automation:${string}`;

/**
 * The board's projector: every fact the run machinery already emits gets one
 * narrow function here that turns it into task state. For a card nobody follows
 * (`tracked = false`) nothing else writes `tasks`, so the board can be rebuilt
 * from scratch by replaying these calls, and no execution path reads the result.
 *
 * A followed card (`tracked = true`, the delivery loop) is the exception: it spans
 * turns, and its reads and writes live in `tasks/delivery.ts`. The transitions here
 * leave it to that module -- `finished` skips it, and the reclaim pass never closes
 * it. A `done` or `cancelled` card is over, and no run fact here moves it.
 *
 * Callers pass the tenant explicitly rather than trusting ambient scope,
 * because a routine fires outside any person's request -- the same reason the
 * audit rows carry their own initiator.
 */
export type TaskProjector = {
  opened(input: {
    tenantId: string;
    title: string;
    /** See `tasks.executor_agent_id`: omit it when the card is a whole group's ask. */
    executorAgentId?: string | null;
    source: "chat" | "routine" | "responsibility" | "handoff" | "group_run";
    /**
     * Which autonomous trigger set the card in motion, finer than `source` (story C2). See
     * {@link TriggerSource}. Omitted, the column stays null, which is what a person's own turn stores.
     */
    triggerSource?: TriggerSource | null;
    channelRef?: string;
    runRef?: string;
    /**
     * Whether a card this `runRef` already opened is passed over once it failed or was cancelled, and
     * a new one opened. A board card put back and claimed again names the same `runRef`, and its old
     * card can take no more work. One still open is reused either way.
     */
    renewEnded?: boolean;
    parentTaskId?: string;
    /** Reserve parent + children before a pipeline can execute its first step. */
    quotaUnits?: number;
    /**
     * A card filed under a crew's parent that is not one of its steps -- a second piece of work a
     * step's coworker took on (`accept_task`): charged on its own like any other card, never out of
     * the run's reserved step slots, so the steps still to come keep theirs.
     */
    outsideReservation?: boolean;
    /**
     * The parent's card, named by the RUN that asked rather than by a card id.
     *
     * Only a handoff passes it: the hop knows its parent's run id from the queue (`work.runId`) and
     * never has the parent's card id, which lives in a row the hop's own code has no business reading.
     * Resolving it here keeps that lookup on the one path that already owns the task rows, instead of
     * threading a new pipe through the delivery to carry a value the board can find in one select.
     *
     * A miss is a card with no parent, not a failed hop: the parent may have been reviewed, archived or
     * reaped while this hop waited on the queue, and the work the person asked for still happened.
     */
    parentRunRef?: string;
    /**
     * The turn a hop was sent out by. The hop begins whenever its coworker is free, and what its person took
     * back in between is about it as well (`handedOn` in `threads/called-off.ts`).
     */
    handedOnBy?: Parameters<typeof handedOn>[3];
    /** The machine the coworker's actions will be carried out on, when there is one. */
    deviceId?: string | null;
  }): Promise<string>;
  needsAction(input: {
    tenantId: string;
    runRef: string;
    approvalId: string;
    pipelineRunId?: string;
    /**
     * The card the asking run works for, when its key is not that run's id (`ApprovalContinuation`'s
     * `cardRef`): a routine's card, or the card a carried-on turn hangs on.
     */
    cardRef?: string;
  }): Promise<void>;
  resumed(input: {
    tenantId: string;
    approvalId: string;
    failed: boolean;
    /**
     * Nothing carries the turn on (an approval withdrawn without a resume): the card is left where
     * the turn's own end left it, as if it had never been parked.
     */
    withdrawn?: boolean;
  }): Promise<void>;
  finished(input: {
    tenantId: string;
    runRef: string;
    deliverableRef?: unknown;
    /**
     * An entry (a group, a crew) closes the card of a turn that closes it itself too, and has nothing of
     * its own to add: that the turn only said something ({@link DeliverableRef.wordsOnly}) stays on it.
     */
    sameTurn?: boolean;
    failed?: boolean;
    /**
     * Its run was stopped before it had said what it had to (`threads/stopped-runs.ts`): not finished, so
     * `failed`, with nothing to review. Unlike a run that broke, what it had left with the person is still
     * open: a card whose approval is undecided keeps waiting on it, and a question it asked parks the card.
     */
    stopped?: boolean;
    pipelineRunId?: string;
    onlyUnsettled?: boolean;
    /**
     * This close has nothing to add to a card that failed already: the person's denial ended it, or the
     * turn only stopped for them again, or never ran. It stays as it is, filed away if they filed it.
     */
    keepFailed?: boolean;
    /**
     * A card that says its work is void (`VOIDED_WORDS`) stays as it is, unless it is this conversation's
     * own (its `channel_ref`): there the turn's answer itself is what the person reads.
     */
    keepVoidedOutside?: string;
    /**
     * Not failed but void: its person's account was disabled while it waited or ran, and the card says
     * so (`VOIDED_REASON`). One nobody had begun is given back to the month's count.
     */
    voided?: "begun" | "not begun";
    /** What the void card says, when that is more than that it is void (`VOIDED_ACTION_REASONS`). */
    voidedReason?: string;
    /**
     * The card is a step's of this crew's run (`pipeline/parked.ts`), whose turn was carried on. Called off
     * by its person, the card stays as that left it. `undone`: the turn got nowhere, so while the run is
     * parked on the step its card stays as it is too, as when the turn first stopped: the run closes it.
     */
    crewStep?: { runId: string; undone: boolean };
    /**
     * The run whose end this is, when the card is keyed by something else (`runRef`): a question it
     * left open parks the card too (`withQuestionParking`).
     */
    runId?: string;
  }): Promise<void>;
  reviewed(input: { tenantId: string; taskId: string }): Promise<boolean>;
  /**
   * File a card away (spec A5/A7). A card awaiting review becomes `done`; a failed card STAYS
   * `failed` and gains an archive stamp, so 已结束-失败 is never rewritten as a success. Anything
   * else -- running, needs_action, done, an already-archived failure, another tenant's card -- is
   * refused with `false`.
   */
  archived(input: {
    tenantId: string;
    taskId: string;
    /** Who filed it, when a person did. */
    archivedBy?: string | null;
  }): Promise<boolean>;
  /**
   * Close unattended cards whose run stopped existing, and say how many.
   *
   * A person's chat run is left alone: its thread is still there, and a card that outlived a closed
   * browser is the board remembering a conversation, not a job abandoned. Unattended cards are the
   * opposite — nobody is watching, so a card stuck in `running` after a restart is not a delay but
   * a permanent answer, and `running` is exactly what the board's "in progress" count and the
   * coworker screen's status line read.
   *
   * Cross-tenant by design, which is why it takes no tenant: it is called from the sweep, and it
   * runs in the platform scope the provisioning path already uses.
   */
  reclaimAbandoned(input: { olderThanMs: number }): Promise<number>;
};

/** A display component a run drew, with the props it drew it with. */
export type DeliverableComponent = {
  name: string;
  args: Record<string, unknown>;
};

/**
 * What a finished run left for a person to look at (spec A9, design note D6): the display components
 * it drew and the attachments it produced. Stored on `tasks.deliverable_ref`.
 *
 * `kind` is what the board keys on. Other writers may put other shapes in the same column, and the
 * board's chip is drawn only for this one, so a record that is not an output is never shown as one.
 *
 * The delivery loop (spec 2026-11-15-delivery-loop §4) adds four more kinds of thing a hand-in can
 * name: `links`, `diffs` (an external coworker's change summary), `notes` (a words-only conclusion)
 * and `checks` (the coworker's self-check lines). A file the coworker Bot saved in its own workspace
 * is named by `workspaceFiles`, relative to that workspace. All eight arrays are optional; a record
 * written before this existed, with only `components` and `attachments`, is still a deliverable.
 */
export type DeliverableRef = {
  kind: "deliverable";
  /**
   * Nothing but words came of a turn its person had not helped along (`tasks/answer-only.ts`): the first
   * of `notes` says so. Nowhere shown as work that was done before its person has looked at it.
   */
  wordsOnly?: true;
  components?: DeliverableComponent[];
  /** Attachment ids, as `/api/attachments/<id>` serves them. */
  attachments?: string[];
  links?: { url: string; title: string }[];
  diffs?: { files: number; added: number; removed: number; ref: string }[];
  notes?: string[];
  checks?: string[];
  /**
   * Files a coworker Bot saved in its own computer's workspace, as workspace-relative paths
   * (`reports/对比.xlsx`). The board names each one as a line of the hand-in, so the only shape
   * that may be stored here is a path inside that workspace.
   */
  workspaceFiles?: string[];
  /**
   * Which contents of `workspaceFiles` were handed in, as the server read them off the coworker's
   * computer at that moment (`tasks/delivery-copies.ts`), never anything the coworker said: the
   * SHA-256 of each, and the `attachments` row the bytes were kept in. The workspace is shared by every
   * conversation with the coworker, so a path alone may hold another customer's file by now. No `id`: the
   * file was not kept (over the hand-in's total, no conversation to keep it in), and its link is checked
   * against the digest. A file not listed here could not be read then, or is larger than a version may
   * be (`shared/file-version.ts`), or was handed in before cards kept this: the card says so.
   */
  keptFiles?: { path: string; sha256: string; id?: string }[];
  /** The `workspaceFiles` the server could not check for being there (a paired personal computer, or a computer that did not answer): the card says 未核实. */
  unverifiedFiles?: string[];
  /** Programs a coworker Bot left running on its own computer: the port, the first page and the name the card shows. */
  apps?: { port: number; path: string; title: string }[];
  /** The ports of `apps` the server could not request a page from (a paired personal computer): the card says 未核实. */
  unverifiedApps?: number[];
  /**
   * The computer the coworker's `workspaceFiles` and `apps` are on, as `computerKeyText` writes it
   * (`person:<id>` or `bot:<id>`): the seat the server itself worked out for the coworker and the card's
   * person when it took the hand-in (`delivery.delivered`'s `seat`), never anything the coworker said.
   * A delivery card's preview and download read from it (`computer/artifact-access-store.ts`), still
   * checked against the seat the server works out at that time. Absent on a card handed in before
   * cards kept it, and on one with no file or program.
   */
  seat?: string;
  /**
   * What became of the check commands the coworker named for re-running (`deliver_task`'s `rerun`,
   * `tasks/rerun-gate.ts`): each passed, did not match (the card's 「复核不一致」, accepted only after two
   * bounces), or was not re-run, with why. Absent when none were named.
   */
  reruns?: {
    command: string;
    result: "passed" | "mismatch" | "unverified";
    why?: string;
  }[];
  /**
   * What the server found reading the hand-in's workspace files (`tasks/file-format-check.ts`,
   * `tasks/recompute-check.ts`): a `format` line is only kept when there is something to say (a hint,
   * or the file could not be read); a `recompute` line is each declared summary, passed (the card's
   * 「已核算」), not matching its source (「核算不一致」, accepted only after two bounces), or not
   * checked, with why. Absent when there was nothing to say.
   */
  fileChecks?: {
    path: string;
    check: "format" | "recompute";
    result: "passed" | "mismatch" | "unverified";
    why?: string;
  }[];
};

/**
 * The ref for what a run produced, or undefined when it produced nothing to look at.
 *
 * Undefined rather than an empty record, so a turn that only answered in words stores null exactly as
 * it did before. What lane such a card belongs in is a separate product decision, and the status rule
 * in `finished` does not read this value.
 */
export function deliverableRefOf(input: {
  components?: readonly DeliverableComponent[];
  attachments?: readonly string[];
}): DeliverableRef | undefined {
  const components = [...(input.components ?? [])];
  const attachments = [...new Set(input.attachments ?? [])];
  if (components.length === 0 && attachments.length === 0) return undefined;
  return { kind: "deliverable", components, attachments };
}

const DELIVERABLE_ARRAYS = [
  "components",
  "attachments",
  "links",
  "diffs",
  "notes",
  "checks",
  "workspaceFiles",
  "apps",
] as const;

/**
 * Whether a stored `deliverable_ref` is a run's output rather than some other record: the right
 * `kind`, at least one of the eight lists present, and every list that is present really a list.
 * Accepts both the original `{components, attachments}` shape and the delivery loop's.
 */
export function isDeliverableRef(value: unknown): value is DeliverableRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Record<string, unknown>;
  if (ref.kind !== "deliverable") return false;
  const present = DELIVERABLE_ARRAYS.filter((key) => ref[key] !== undefined);
  if (
    present.length === 0 ||
    !present.every((key) => Array.isArray(ref[key]))
  ) {
    return false;
  }
  return (["attachments", "notes", "checks", "workspaceFiles"] as const).every(
    (key) =>
      ref[key] === undefined ||
      (ref[key] as unknown[]).every((item) => typeof item === "string"),
  );
}

const DISPLAY_COMPONENTS = new Set(HEADLESS_COMPONENTS.map(({ name }) => name));

function parsedArgs(raw: string): Record<string, unknown> | null {
  try {
    const args = JSON.parse(raw || "{}");
    return args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  } catch {
    // Arguments that are not JSON were refused by the schema check, so nothing was drawn.
    return null;
  }
}

/**
 * The attachments a run's own assistant messages carry. A person's attachments are input, not
 * output, so user messages are never read here.
 */
export function producedAttachments(messages: readonly Message[]): string[] {
  const ids: string[] = [];
  for (const message of messages)
    if (message.role === "assistant")
      ids.push(...attachmentIdsIn(message.content));
  return [...new Set(ids)];
}

/**
 * What one streamed run produced, read from the events it emitted.
 *
 * A component counts when its call named a display component and carried JSON arguments, and no
 * result in the same stream refused it. A browser answers its own component calls after the stream
 * ends, so a result is only seen here for a call the server answered itself.
 *
 * `earlier` names the messages the run was handed: a snapshot repeats the whole thread, and an
 * attachment an earlier turn produced is not this run's output.
 */
export function deliverableFromEvents(
  events: readonly BaseEvent[],
  earlier: ReadonlySet<string> = new Set(),
): DeliverableRef | undefined {
  const attachments: string[] = [];
  for (const event of events) {
    if (event.type !== EventType.MESSAGES_SNAPSHOT) continue;
    const messages = (event as BaseEvent & { messages?: Message[] }).messages;
    attachments.push(
      ...producedAttachments(
        (messages ?? []).filter((message) => !earlier.has(message.id)),
      ),
    );
  }
  const components: DeliverableComponent[] = drawnComponents(events).map(
    ({ name, args }) => ({ name, args }),
  );
  const files = editedFiles(events);
  if (files.length > 0) components.push({ name: ACP_DIFF, args: { files } });
  return deliverableRefOf({ components, attachments });
}

/**
 * The display components a stream drew, each with the id of the call that drew it, in the order the
 * calls started. A component counts when its call named a display component and carried JSON
 * arguments, and no result in the same stream refused it (see {@link deliverableFromEvents}).
 */
export function drawnComponents(
  events: readonly BaseEvent[],
): (DeliverableComponent & { toolCallId: string })[] {
  const calls = new Map<string, { name: string; args: string }>();
  const refused = new Set<string>();
  for (const event of events) {
    const value = event as BaseEvent & {
      toolCallId?: string;
      toolCallName?: string;
      delta?: string;
      content?: unknown;
    };
    switch (event.type) {
      case EventType.TOOL_CALL_START:
      case EventType.TOOL_CALL_CHUNK: {
        if (!value.toolCallId) break;
        const call = calls.get(value.toolCallId) ?? {
          name: value.toolCallName ?? "",
          args: "",
        };
        if (value.toolCallName) call.name = value.toolCallName;
        if (event.type === EventType.TOOL_CALL_CHUNK && value.delta)
          call.args += value.delta;
        calls.set(value.toolCallId, call);
        break;
      }
      case EventType.TOOL_CALL_ARGS: {
        const call = value.toolCallId ? calls.get(value.toolCallId) : undefined;
        if (call && value.delta) call.args += value.delta;
        break;
      }
      case EventType.TOOL_CALL_RESULT:
        if (
          value.toolCallId &&
          typeof value.content === "string" &&
          value.content.startsWith(NOT_SHOWN)
        )
          refused.add(value.toolCallId);
        break;
    }
  }
  const components: (DeliverableComponent & { toolCallId: string })[] = [];
  for (const [toolCallId, call] of calls) {
    if (!DISPLAY_COMPONENTS.has(call.name) || refused.has(toolCallId)) continue;
    const args = parsedArgs(call.args);
    if (args) components.push({ toolCallId, name: call.name, args });
  }
  return components;
}

/**
 * A card that is over: the person reviewed it or cancelled it. No run fact moves it again -- not a late
 * close, not an approval or a question a round raised after the person ended the work.
 */
const ENDED = ["done", "cancelled"] as const;

/**
 * The card a run's facts belong to: the card the run opened (`run_ref`), or the followed card the run
 * is a round of right now (`active_run_ref`, written by `tasks/delivery.ts`'s `attachRun`).
 */
function runOf(runRef: string) {
  return or(eq(tasks.runRef, runRef), eq(tasks.activeRunRef, runRef));
}

/**
 * What an external employee changed (`CUSTOM acp.diff`, agents/acp/translate.ts), on its card as
 * one `acp.diff` component: `{files: {path, added, removed}[]}`, summed per file over its tool
 * calls (`editedFiles`).
 */
const ACP_DIFF = "acp.diff";

export function createTaskProjector(
  database: Database,
  notify?: (tenantId: string) => void,
  /** The tenant's monthly task ceiling, when this deployment counts one (ticket 022). */
  quota?: QuotaService,
): TaskProjector {
  const announce = (tenantId: string) => {
    try {
      notify?.(tenantId);
    } catch (error) {
      console.error("task board notify failed", error);
    }
  };
  return {
    async opened(input) {
      const id = await runAsTenant(input.tenantId, () =>
        database.transaction(async (transaction) => {
          await transaction.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`task:${input.tenantId}`}, 0))`,
          );
          if (input.runRef) {
            const [existing] = await transaction
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                and(
                  eq(tasks.tenantId, input.tenantId),
                  eq(tasks.runRef, input.runRef),
                  input.renewEnded
                    ? notInArray(tasks.status, ["failed", "cancelled"])
                    : undefined,
                ),
              )
              .limit(1);
            if (existing) return existing.id;
          }
          /*
           * The tally moves with the row, and nothing else.
           *
           * The ceiling itself is asked at the point work starts — before a turn runs, before a routine
           * fires — because refusing a card after the model has already answered would charge for work
           * that happened. What is counted here is the month's use, which filing a card away does not
           * refund: the plans screen says so in those words.
           */
          /*
           * A parent named by its run is looked up here, in the tenant frame this write is already
           * inside. Only a handoff arrives with a run rather than a card id -- see the input.
           */
          let parentTaskId = input.parentTaskId ?? null;
          if (!parentTaskId && input.parentRunRef) {
            const [parent] = await transaction
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                and(
                  eq(tasks.tenantId, input.tenantId),
                  eq(tasks.runRef, input.parentRunRef),
                ),
              )
              .limit(1);
            parentTaskId = parent?.id ?? null;
          }

          let units = input.quotaUnits ?? 1;
          if (!Number.isSafeInteger(units) || units < 1)
            throw new TypeError("Task quota units must be a positive integer");
          if (
            input.source === "group_run" &&
            parentTaskId &&
            !input.outsideReservation
          ) {
            const [parent] = await transaction
              .select({ quotaUnits: tasks.quotaUnits, source: tasks.source })
              .from(tasks)
              .where(
                and(
                  eq(tasks.tenantId, input.tenantId),
                  eq(tasks.id, parentTaskId),
                ),
              )
              .limit(1);
            if (parent?.source === "group_run" && parent.quotaUnits > 1) {
              // The slots taken: children opened out of the reservation (charged nothing themselves).
              const [children] = await transaction
                .select({ value: count() })
                .from(tasks)
                .where(
                  and(
                    eq(tasks.tenantId, input.tenantId),
                    eq(tasks.parentTaskId, parentTaskId),
                    eq(tasks.quotaUnits, 0),
                  ),
                );
              if ((children?.value ?? 0) >= parent.quotaUnits - 1)
                throw new Error(
                  "Pipeline has exhausted its reserved task slots",
                );
              units = 0;
            }
          }
          if (units > 0)
            await quota?.assertCapacityWithin(
              transaction,
              input.tenantId,
              "tasksPerMonth",
              units,
            );
          const [row] = await transaction
            .insert(tasks)
            .values({
              tenantId: input.tenantId,
              title: input.title.slice(0, 200),
              executorAgentId: input.executorAgentId ?? null,
              source: input.source,
              triggerSource: input.triggerSource ?? null,
              channelRef: input.channelRef,
              deviceId: input.deviceId ?? null,
              runRef: input.runRef,
              parentTaskId,
              quotaUnits: units,
            })
            .returning({ id: tasks.id });
          if (units > 0)
            await quota?.recordTaskWithin(transaction, input.tenantId, units);
          if (input.handedOnBy && input.runRef)
            await handedOn(
              transaction,
              input.tenantId,
              input.runRef,
              input.handedOnBy,
            );
          return row.id;
        }),
      );
      announce(input.tenantId);
      return id;
    },

    async needsAction(input) {
      return runAsTenant(input.tenantId, async () => {
        // A run that parks on an approval parks its task; the run id is the
        // join because that is what the approval row already carries. A round
        // hung on a followed card is found by the card's `active_run_ref`.
        await database
          .update(tasks)
          .set({
            /*
             * Except a followed card already handed in (已交成果): a later round on it -- a follow-up
             * the person asked after the hand-in -- waiting on them does not take the hand-in back.
             * The card stays awaiting review, and `pending_approval_id` says it also waits on them
             * (spec 2026-11-15-delivery-loop §3: 「等你操作」 is added to the card, not a lane).
             */
            status: sql`case when ${tasks.tracked} and ${tasks.status} = 'awaiting_review' then ${tasks.status} else 'needs_action'::task_status end`,
            pendingApprovalId: input.approvalId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.tenantId, input.tenantId),
              input.cardRef
                ? or(runOf(input.runRef), eq(tasks.runRef, input.cardRef))
                : runOf(input.runRef),
              notInArray(tasks.status, [...ENDED]),
              /*
               * Not for a request already decided or withdrawn: the park is written without waiting
               * and may land after that (审计 F04). A question's key is no request, and parks.
               */
              sql`not exists (select 1 from ${approvalRequests} where ${approvalRequests.tenantId} = ${input.tenantId} and ${approvalRequests.id} = ${input.approvalId} and ${approvalRequests.status} <> 'pending')`,
              ...(input.pipelineRunId
                ? [
                    sql`exists (select 1 from ${groupTaskRuns} where ${groupTaskRuns.id} = ${input.pipelineRunId} and ${groupTaskRuns.tenantId} = ${input.tenantId} and ${groupTaskRuns.status} = 'awaiting_action')`,
                  ]
                : []),
            ),
          );
        announce(input.tenantId);
      });
    },

    async resumed(input) {
      return runAsTenant(input.tenantId, async () => {
        await database
          .update(tasks)
          .set({
            /*
             * A denial fails an untracked card's run, and with it the card. A followed card is not
             * ended by one round: it goes back to its coworker (spec 2026-11-15-delivery-loop §3) --
             * unless it was handed in, which a round after the hand-in does not undo (`needsAction`).
             */
            status: input.withdrawn
              ? // 没人再接着做：停着的卡回到这一轮结束时本该有的样子（跟进的卡回到员工手里）。
                sql`case when ${tasks.status} <> 'needs_action' then ${tasks.status} when ${tasks.tracked} then 'running'::task_status else 'awaiting_review'::task_status end`
              : input.failed
                ? sql`case when ${tasks.tracked} and ${tasks.status} = 'awaiting_review' then ${tasks.status} when ${tasks.tracked} then 'running'::task_status else 'failed'::task_status end`
                : sql`case when ${tasks.tracked} and ${tasks.status} = 'awaiting_review' then ${tasks.status} else 'running'::task_status end`,
            pendingApprovalId: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.tenantId, input.tenantId),
              eq(tasks.pendingApprovalId, input.approvalId),
              notInArray(tasks.status, [...ENDED]),
            ),
          );
        announce(input.tenantId);
      });
    },

    async finished(input) {
      return runAsTenant(input.tenantId, async () => {
        /*
         * Not a followed card: one of its rounds ending is not the work ending (spec 2026-11-15-delivery-loop
         * §3), so its status and its hand-in stay as they are, and the round's line is written by
         * `tasks/delivery.ts`'s `runEnded`. Not an ended card either (reviewed or cancelled): a run that
         * ends after the person ended the work must not bring the card back.
         *
         * 一轮停在审批上就结束了（审批续跑另起一轮接着做）：卡挂着的审批（`needsAction` 停上去的）还没人
         * 决定，卡就还在等人（需要操作），不是「待查收」。不然决定之后 `resumed` 按审批 id 找不到这张卡：
         * 允许了也不回到进行中，拒绝了也不结束（审计 F04）。已经决定或撤回的审批不算。没做完的一轮照旧
         * 记失败。外部员工要的许可跟着它那一轮走：那一轮被停下，许可就作废了，没有人能再批，卡也不再等。
         */
        const waiting = input.failed
          ? null
          : sql`(select ar.id from approval_requests ar where ar.tenant_id = ${input.tenantId} and ar.id = "tasks"."pending_approval_id" and ar.status = 'pending'${input.stopped ? sql` and coalesce(ar.action->>'toolRef', '') not like 'acp/%'` : sql``})`;
        const crewStep = input.crewStep && {
          tenantId: input.tenantId,
          runId: input.crewStep.runId,
          runRef: input.runRef,
        };
        const parkedStep =
          crewStep && input.crewStep?.undone && !input.stopped
            ? sql`when ${stepParked(crewStep)} then ${tasks.status}`
            : sql``;
        // What nobody was asked about is only known by the steps. One that nobody can look up may be done.
        const acted =
          input.voided === "begun" &&
          !input.voidedReason &&
          (await cardsActedNear(
            database,
            input.tenantId,
            and(runOf(input.runRef), eq(tasks.tracked, false)),
          ).then(
            (cards) => cards.length > 0,
            (error: unknown) => {
              console.error("steps of an ended turn unreadable", error);
              return true;
            },
          ));
        await database
          .update(tasks)
          .set({
            status: input.failed
              ? "failed"
              : sql`case when ${waiting} is not null then 'needs_action'::task_status ${parkedStep} else ${input.stopped ? "failed" : "awaiting_review"}::task_status end`,
            ...(input.voided
              ? {
                  // Whoever knows what became of the action it had stopped for may have been here first.
                  lastError: input.voidedReason
                    ? onCard(input.voidedReason)
                    : sql`case when ${cardSays(Object.values(VOIDED_ACTION_REASONS))}
                      then ${tasks.lastError}
                      ${input.voided === "begun" ? sql`when ${acted ? sql`true` : actedNearCard} then ${onCard(VOIDED_ACTION_REASONS.maybe)}` : sql``}
                      else ${onCard(VOIDED_REASON)} end`,
                }
              : input.failed || input.stopped
                ? {}
                : {
                    // Done after all: disabled and let back while the turn was ending, it was void in between.
                    lastError: withoutVoid,
                  }),
            deliverableRef: input.stopped
              ? // What an earlier turn made for it is still there to be had.
                input.keepFailed
                ? sql`${tasks.deliverableRef}`
                : null
              : input.voided
                ? sql`${tasks.deliverableRef}`
                : input.sameTurn && !input.deliverableRef && !input.failed
                  ? sql`case when ${tasks.deliverableRef} -> 'wordsOnly' = 'true'::jsonb then ${tasks.deliverableRef} end`
                  : (input.deliverableRef ?? null),
            pendingApprovalId: waiting ?? null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.tenantId, input.tenantId),
              runOf(input.runRef),
              eq(tasks.tracked, false),
              notInArray(tasks.status, [...ENDED]),
              ...(input.onlyUnsettled
                ? [sql`${tasks.status} in ('running', 'needs_action')`]
                : []),
              ...(input.keepFailed ? [sql`${tasks.status} <> 'failed'`] : []),
              ...(input.keepVoidedOutside
                ? [
                    sql`not (${tasks.status} = 'failed' and ${tasks.channelRef} is distinct from ${input.keepVoidedOutside} and coalesce(${tasks.lastError}, '') in ${[...VOIDED_WORDS]})`,
                  ]
                : []),
              ...(crewStep ? [not(stepCalledOff(crewStep))] : []),
              ...(input.pipelineRunId
                ? [
                    sql`exists (select 1 from ${groupTaskRuns} where ${groupTaskRuns.id} = ${input.pipelineRunId} and ${groupTaskRuns.tenantId} = ${input.tenantId} and ${groupTaskRuns.status} not in ('aborted', 'failed'))`,
                  ]
                : []),
            ),
          );
        // After the close, which leaves the count of a card that was already over as it is.
        if (input.voided === "not begun")
          await database.transaction((tx) =>
            giveBackQuota(tx, input.tenantId, [input.runRef]),
          );
        announce(input.tenantId);
      });
    },

    async reviewed(input) {
      return runAsTenant(input.tenantId, async () => {
        const rows = await database
          .update(tasks)
          .set({ status: "done", updatedAt: new Date() })
          .where(
            and(
              eq(tasks.tenantId, input.tenantId),
              eq(tasks.id, input.taskId),
              eq(tasks.status, "awaiting_review"),
            ),
          )
          .returning({ id: tasks.id });
        announce(input.tenantId);
        return rows.length > 0;
      });
    },

    async archived(input) {
      const ok = await runAsTenant(input.tenantId, () =>
        database.transaction(async (transaction) => {
          // Archiving is the one human-authored transition, and it only moves
          // sideways into the finished lane -- never back into running. A followed
          // card's archive is its 验收, and `tasks/delivery.ts` writes that.
          const reviewed = await transaction
            .update(tasks)
            .set({ status: "done", updatedAt: new Date() })
            .where(
              and(
                eq(tasks.tenantId, input.tenantId),
                eq(tasks.id, input.taskId),
                eq(tasks.status, "awaiting_review"),
                eq(tasks.tracked, false),
              ),
            )
            .returning({ id: tasks.id });
          if (reviewed.length > 0) return true;

          /*
           * A failure keeps its status: what is archived is that a person saw it, not that it
           * worked. The stamp's tenant is copied from the claimed row rather than from the
           * caller or the session default, and the row lock keeps a concurrent status change
           * from slipping between the read and the stamp.
           */
          const [claimed] = await transaction
            .select({
              tenantId: tasks.tenantId,
              id: tasks.id,
              updatedAt: tasks.updatedAt,
            })
            .from(tasks)
            .where(
              and(
                eq(tasks.tenantId, input.tenantId),
                eq(tasks.id, input.taskId),
                eq(tasks.status, "failed"),
              ),
            )
            .limit(1)
            .for("update");
          if (!claimed) return false;
          /*
           * A stamp speaks for the failure it was written against and no later one. The card and its
           * stamp share one instant, and every later transition moves `updatedAt` past it -- which is
           * how the board (`GET /`) tells "this failure was filed away" from "a stamp is left over
           * from an earlier one". So a stamp older than the card's last change is replaced, and only
           * a current one makes a second archive a refusal.
           */
          const at = new Date();
          const stamped = await transaction
            .insert(taskArchives)
            .values({
              tenantId: claimed.tenantId,
              taskId: claimed.id,
              archivedBy: input.archivedBy ?? null,
              archivedAt: at,
            })
            .onConflictDoUpdate({
              target: taskArchives.taskId,
              set: {
                tenantId: claimed.tenantId,
                archivedBy: input.archivedBy ?? null,
                archivedAt: at,
              },
              setWhere: lt(taskArchives.archivedAt, claimed.updatedAt),
            })
            .returning({ taskId: taskArchives.taskId });
          // Already archived: a second archive is a refusal, not a silent success.
          if (stamped.length === 0) return false;
          await transaction
            .update(tasks)
            .set({ updatedAt: at })
            .where(
              and(
                eq(tasks.tenantId, claimed.tenantId),
                eq(tasks.id, claimed.id),
              ),
            );
          return true;
        }),
      );
      announce(input.tenantId);
      return ok;
    },

    async reclaimAbandoned(input) {
      return runAsTenant("platform", async () => {
        /*
         * One statement, not a read-then-write per card: this pass runs on every replica, and a
         * second replica taking the same row would count work it did not do. Postgres evaluates the
         * predicate and the update under one row lock, so `rows.length` is what this pass moved.
         */
        const rows = await database
          .update(tasks)
          .set({
            status: "failed",
            // Whatever it was parked on went with the run, so the card must not stay answerable to
            // a decision nobody can still make.
            pendingApprovalId: null,
            updatedAt: new Date(),
          })
          /*
           * The predicate lives in `reclaim.ts` rather than here because its subject is the two run
           * ledgers, not the board: which cards may be closed is decided by whether the work behind
           * them is still recorded as in flight. Note that `group_run` is no longer in this pass — a
           * crew's cards are reconciled by `pipeline/reap.ts`, which knows the parent and its parked
           * step apart. A followed card (`tracked`) is never closed here: only the person ends one.
           */
          .where(staleUnattendedCards(input.olderThanMs))
          .returning({ id: tasks.id });
        // Not announced: `announce` takes one tenant and this spans them all. A restart is not the
        // moment anybody is watching the board, and it refetches on its own interval.
        return rows.length;
      });
    },
  };
}
