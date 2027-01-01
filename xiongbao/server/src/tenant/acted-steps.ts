/**
 * What an employee did of its own accord, without anybody having been asked: an ordinary change that is let
 * through, or one its person always allows, leaves no request (`void-actions.ts`), only a step of the turn
 * it was done in. Void work of which nothing better is known says by these whether some of it may be done.
 */
import { type BaseEvent, EventType } from "@ag-ui/client";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  DECLINED_BY_PERSON,
  NOT_DONE,
  saysNotCarriedOut,
  saysOutcomeUnknown,
} from "@xiongbao/shared/approval-outcomes";
import { type SQL, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { answerFailed } from "../learning/tool-outcome";
import { REFUSAL_MARKER } from "../plugins/refusal";
import { toolNameFor } from "../plugins/store-helpers";
import { HELD_EVENT_COUNT } from "../recovery/interrupted-runs";
import { mayHaveActed } from "../tasks/acted";
import { followedSince, sinceCard, threadsOfCard } from "./acted-nearby";

type Reads = Pick<Database, "select" | "execute">;

/** A turn going on here. Its last steps are not stored yet (`RunEventWriter`). */
type GoingOn = {
  tenant: string;
  threadId: string;
  /** The ref the work it is for goes by: a turn that carries work on has a run of its own. */
  work: string;
  startedAt: number;
  events: readonly BaseEvent[];
};
const goingOn = new Map<string, GoingOn>();

/** Keep the steps of this turn at hand until the answer is called: by then they are stored. */
export function keepSteps(runId: string, turn: GoingOn): () => void {
  goingOn.set(runId, turn);
  return () => {
    if (goingOn.get(runId) === turn) goingOn.delete(runId);
  };
}

type Step = BaseEvent & {
  toolCallId?: string;
  toolCallName?: string;
  content?: unknown;
  outcome?: { type?: unknown };
};
const UNKNOWN = JSON.stringify({ ok: false, outcomeUnknown: true });

/** What the open page does by itself once the turn has ended on it. Its other tools draw a card, or look. */
const BY_THE_PAGE = /^(?:computer_\w+|save_bot|save_skill)$/;

/**
 * Whether a call the turn ended on, unanswered, may have been done for all that. Most were asked of somebody,
 * and nothing was done yet. But a part given to a subagent goes on beside the call that stopped the turn, and
 * the page brings what it did to the next turn.
 */
const mayGoOn = (tool: string, { outcome }: Step): boolean =>
  tool === "run_subagent" ||
  (outcome?.type !== "interrupt" && BY_THE_PAGE.test(tool));

/**
 * Refusals in name only: a framework employee's runtime puts every error its callback got this way, and the
 * bridge to a folder says so too of an operation the desktop had taken when its time ran out.
 */
const AFTER_IT_BEGAN =
  /^Refused\. (?:Tool callback returned HTTP (?:408|409|5\d\d)|.*before the operation finished|Host access was stopped|The native host operation failed)/;

/** Tools that work at a computer, and what it says of a step that did not reach it or its page did not let happen. */
const AT_A_COMPUTER = /^(?:computer_\w+|git_\w+|open_pull_request)$/;
const NOT_AT_THE_COMPUTER =
  /^(?:The Bot's computer isn't running\.$|The computer is still starting\.|设备 \S+ 现在没有连到服务器)|so (?:the click can't reach it|it can't be used|it couldn't be used|nothing was sent)|It's read-only on the page/;

/** Whole answers, or whole errors, of a step that was not let begin. */
const NOT_LET = new Set([
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  DECLINED_BY_PERSON,
  NOT_DONE,
]);

/** Tools that look at what they were asked for before they begin, and say so in these words. */
const LOOKS_FIRST = /^(?:generate_image|generate_video|git_\w+)$/;
const NOT_AS_ASKED = /^没有(?:生成|提交)：/;

/**
 * Whether this answer, of a tool that did not succeed, says in words of our own that it never began. Any
 * other failure may have come after the work: a mail was sent and the answer lost, a page was clicked and
 * closed itself, a picture was paid for and not saved. There is no end to the ways to word those, and an
 * app's own "error" may be one of them, so what is listed here is what did nothing, not what did. What only
 * some tools say counts from those alone: of a mail, "bounced" is said after it was sent.
 */
function neverBegan(tool: string, answer: string): boolean {
  // What an external employee's own commands print comes as it is: none of it is in words of our own.
  if (tool.startsWith("acp/") || saysOutcomeUnknown(answer)) return false;
  if (answer.startsWith(REFUSAL_MARKER)) return !AFTER_IT_BEGAN.test(answer);
  if (NOT_AS_ASKED.test(answer)) return LOOKS_FIRST.test(tool);
  const atAComputer = AT_A_COMPUTER.test(tool);
  try {
    const { error, outcomeUnknown, notPerformed, bounced, steps } = JSON.parse(
      answer,
    ) as Record<string, unknown>;
    if (outcomeUnknown === true) return false;
    if (
      // A computer that was still starting.
      (notPerformed === true && atAComputer) ||
      // Work handed in and not accepted.
      (bounced === true && tool === "deliver_task") ||
      // A subagent that had used no tool.
      (steps === 0 && tool === "run_subagent")
    )
      return true;
    return (
      typeof error === "string" &&
      (NOT_LET.has(error) ||
        /^Not (?:done|run): /.test(error) ||
        saysNotCarriedOut(error) ||
        (atAComputer && NOT_AT_THE_COMPUTER.test(error)))
    );
  } catch {
    return false;
  }
}

/**
 * These steps, with every call answered as unknown that may have been done for all anybody can tell. Which
 * tools change nothing, whatever they answer, is for `mayHaveActed` to say.
 */
function asFarAsKnown(steps: readonly Step[]): Step[] {
  /** The tool of each call, and the calls that have no answer yet. */
  const tools = new Map<string, string>();
  const open = new Set<string>();
  const unknown = (toolCallId: string) =>
    ({
      type: EventType.TOOL_CALL_RESULT,
      toolCallId,
      content: UNKNOWN,
    }) as Step;
  const known = steps.map((step) => {
    const { type, toolCallId, toolCallName, content } = step;
    if (type === EventType.RUN_FINISHED)
      for (const call of open)
        if (!mayGoOn(tools.get(call) ?? "", step)) open.delete(call);
    if (!toolCallId) return step;
    if (type !== EventType.TOOL_CALL_RESULT) {
      if (toolCallName) {
        tools.set(toolCallId, toolCallName);
        open.add(toolCallId);
      }
      return step;
    }
    open.delete(toolCallId);
    return typeof content === "string" &&
      answerFailed(content) &&
      !neverBegan(tools.get(toolCallId) ?? "", content.trim())
      ? unknown(toolCallId)
      : step;
  });
  return [...known, ...[...open].map(unknown)];
}

const acted = (database: Reads, steps: readonly Step[]): Promise<boolean> =>
  mayHaveActed(database, asFarAsKnown(steps));

/**
 * Whether one of these tools, called by its ref with no turn around it (an action step of a Flow), may have
 * changed something: there is no step of such a call, and nobody had to be asked about it.
 */
export const toolsMayAct = async (
  database: Reads,
  refs: readonly string[],
): Promise<boolean> =>
  refs.length > 0 &&
  acted(
    database,
    refs.map((ref) => ({
      type: EventType.TOOL_CALL_START,
      toolCallId: ref,
      toolCallName: toolNameFor(ref),
    })),
  );

/** Where to look for the steps of `of`: one run, or what was done in a conversation in this time. */
type Place = {
  of: string;
  run?: string;
  thread?: string;
  since?: string;
  until?: string | null;
};

/** Long answers are not read whole: one that says it was not done is short. */
const LONG = 4_000;
/** Runs whose steps are read at once, the newest first. */
const RUNS = 50;

/** One stored step. One that cannot be read counts as done, as whatever nobody can tell does. */
function stepOf({ text, size }: { text: string; size: number }): Step {
  if (size > LONG) {
    const toolCallId = /"toolCallId": ?"([^"\\]+)"/.exec(text)?.[1];
    if (toolCallId && /"type": ?"TOOL_CALL_RESULT"/.test(text))
      return { type: EventType.TOOL_CALL_RESULT, toolCallId, content: "" };
    // What a turn waits for is kept with its end, and can be long.
    if (/"type": ?"RUN_FINISHED"/.test(text))
      return { type: EventType.RUN_FINISHED, outcome: { type: "interrupt" } };
    return UNREADABLE;
  }
  try {
    const step = JSON.parse(text) as Step;
    return typeof (step.toolCallName ?? "") === "string" ? step : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}
const UNREADABLE: Step = {
  type: EventType.TOOL_CALL_START,
  toolCallId: "unreadable",
  toolCallName: "unreadable",
};

/** Of whom, among these, a turn may have changed something. */
async function actedAt(
  database: Reads,
  userId: string,
  places: readonly Place[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (places.length === 0) return found;
  // One of these may end, and be stored, while this is asked.
  const here = new Set(goingOn.keys());
  for (const [runId, turn] of goingOn) {
    if (turn.tenant !== userId) continue;
    const at = turn.startedAt;
    const of = places.filter(
      ({ run, thread, since, until }) =>
        run === runId ||
        run === turn.work ||
        (thread === turn.threadId &&
          Date.parse(since ?? "") <= at &&
          (!until || at <= Date.parse(until))),
    );
    if (of.length > 0 && (await acted(database, turn.events)))
      for (const place of of) found.add(place.of);
  }
  const runs = (await database.execute(sql`
    with place as materialized (
      select * from jsonb_to_recordset(${JSON.stringify(places)}::text::jsonb)
        as place("of" text, run text, thread text, since timestamptz, until timestamptz))
    select array_agg(distinct at."of") as "of", at.id, at.thread_id as thread, exists (
        select 1 from thread_run_liveness alive join thread_runs ran on ran.id = alive.run_id
        where alive.run_id = at.id and alive.status <> 'finished' and ran.event_count <> ${HELD_EVENT_COUNT}) as lost
      from (
      select place."of", ran.id, ran.thread_id, ran.created_at from place
        join thread_runs ran on ran.id = place.run where ran.tenant_id = ${userId}
      union all
      select place."of", ran.id, ran.thread_id, ran.created_at from place
        join thread_runs ran on ran.thread_id = place.thread and ran.created_at > place.since
          and (place.until is null or ran.created_at < place.until)
        where ran.tenant_id = ${userId}) at
    group by at.id, at.thread_id order by max(at.created_at) desc`)) as unknown as {
    of: string[];
    id: string;
    thread: string;
    lost: boolean;
  }[];
  // Cut off with its server, or going on at another: what it did last may not be stored.
  for (const { id, of, lost } of runs)
    if (lost && !here.has(id) && !goingOn.has(id))
      for (const one of of) found.add(one);
  for (let at = 0; at < runs.length; at += RUNS) {
    const these = runs
      .slice(at, at + RUNS)
      .filter(({ of }) => of.some((one) => !found.has(one)));
    if (these.length === 0) continue;
    // A step is stored as the text of its event. Only its calls, and its end, are of any use here.
    const steps = (await database.execute(sql`
      select step.run_id as run, length(step.event #>> '{}') as size,
        case when length(step.event #>> '{}') > ${LONG} then left(step.event #>> '{}', ${LONG}) else step.event #>> '{}' end as text
      from jsonb_to_recordset(${JSON.stringify(these)}::text::jsonb) as ran(id text, thread text)
      join thread_run_events step on step.thread_id = ran.thread and step.run_id = ran.id
      where step.event #>> '{}' ~ '"type": ?"(TOOL_CALL_START|TOOL_CALL_CHUNK|TOOL_CALL_RESULT|RUN_FINISHED)"'
      order by step.seq`)) as unknown as {
      run: string;
      size: number;
      text: string;
    }[];
    const ofRun = Map.groupBy(steps, ({ run }) => run);
    for (const { id, of } of these)
      if (
        of.some((one) => !found.has(one)) &&
        (await acted(database, (ofRun.get(id) ?? []).map(stepOf)))
      )
        for (const one of of) found.add(one);
  }
  return found;
}

const placesOf = async (database: Reads, places: SQL): Promise<Place[]> =>
  (await database.execute(places)) as unknown as Place[];

/**
 * From when on a turn was one for this card. A routine's or a goal's turn is there before its card is: the
 * conversation is taken for it first (`takeThread`, threads/postgres-runner.ts).
 */
const begunFor = (
  since: SQL,
) => sql`(${since} - case when "tasks"."source" in ('routine', 'responsibility')
  then interval '1 minute' else interval '0' end)`;

/** When nothing more was done for a card that is closed: what came later in its conversation is other work. */
const untilClosed = sql`case when "tasks"."status" in ('running', 'needs_action') then null
  else "tasks"."updated_at" + interval '1 minute' end`;

/**
 * Of these pieces of work, by the refs they go by, those that may have changed something: in the run of that
 * name, or in one that carried it on, in its conversation and since its card was there.
 */
export async function actedInSteps(
  database: Reads,
  userId: string,
  refs: readonly string[],
): Promise<Set<string>> {
  if (refs.length === 0) return new Set();
  const since = await placesOf(
    database,
    sql`select "tasks"."run_ref" as "of", place.thread_id as thread,
        ${begunFor(sql`"tasks"."created_at"`)}::text as since, (${untilClosed})::text as until
      from tasks cross join lateral (${threadsOfCard}) place(thread_id)
      where "tasks"."tenant_id" = ${userId} and not "tasks"."tracked" and place.thread_id is not null
        and "tasks"."run_ref" in (select jsonb_array_elements_text(${JSON.stringify(refs)}::text::jsonb))`,
  );
  return actedAt(database, userId, [
    ...refs.map((ref) => ({ of: ref, run: ref })),
    ...since,
  ]);
}

/**
 * Of these lines of a group, by id, those since which the employee may have changed something where it works
 * for that group: a turn that goes on with a line has a run of its own, and the card may be about more.
 */
export const linesActedSince = async (
  database: Reads,
  userId: string,
  lines: readonly string[],
): Promise<Set<string>> =>
  lines.length === 0
    ? new Set()
    : actedAt(
        database,
        userId,
        await placesOf(
          database,
          sql`select line.id as "of", own.thread_id as thread, line.created_at::text as since, null::text as until
            from group_messages line join group_bot_threads own on own.owner_user_id = line.owner_user_id
              and own.channel_id = line.channel_id and own.agent_id = line.agent_id
            where line.owner_user_id = ${userId}
              and line.id in (select jsonb_array_elements_text(${JSON.stringify(lines)}::text::jsonb))`,
        ),
      );

/** The cards, by id, that answer `which` and in whose conversation something may have been changed of late. */
export async function cardsActedNear(
  database: Reads,
  userId: string,
  which: SQL | undefined,
): Promise<string[]> {
  const near = await placesOf(
    database,
    sql`select "tasks"."id"::text as "of", "tasks"."run_ref" as run, place.thread_id as thread,
        ${begunFor(sinceCard)}::text as since, (${untilClosed})::text as until
      from tasks cross join lateral (${threadsOfCard}) place(thread_id)
      where "tasks"."tenant_id" = ${userId} and ${which ?? sql`true`}`,
  );
  return [...(await actedAt(database, userId, near))];
}

/** Of these questions, by key, those in whose conversation something may have been changed since the day before. */
export const questionsActedNear = async (
  database: Reads,
  userId: string,
  keys: readonly string[],
): Promise<Set<string>> =>
  keys.length === 0
    ? new Set()
    : actedAt(
        database,
        userId,
        await placesOf(
          database,
          sql`select key as "of", payload->>'threadId' as thread,
              (created_at - interval '1 day')::text as since, null::text as until
            from work_items where kind = 'person.question'
              and key in (select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`,
        ),
      );

/**
 * Of these external employees' turns, by id, those that wait as a later round of work that is followed, which
 * may have changed something in a round before.
 */
export const roundsActedBefore = async (
  database: Reads,
  userId: string,
  turnIds: readonly string[],
): Promise<Set<string>> =>
  turnIds.length === 0
    ? new Set()
    : actedAt(
        database,
        userId,
        await placesOf(
          database,
          sql`select "acp_turns"."turn_id" as "of", "acp_turns"."thread_id" as thread,
              (least("acp_turns"."created_at", ${followedSince}) - interval '1 day')::text as since, null::text as until
            from acp_turns where "acp_turns"."tenant_id" = ${userId} and ${followedSince} is not null
              and "acp_turns"."turn_id" in (select jsonb_array_elements_text(${JSON.stringify(turnIds)}::text::jsonb))`,
        ),
      );
