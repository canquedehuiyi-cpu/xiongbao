/**
 * What an employee did of its own accord, without anybody having been asked: an ordinary change that is let
 * through, or one its person always allows, leaves no request (`void-actions.ts`), only a step of the turn
 * it was done in. Void work of which nothing better is known says by these whether some of it may be done.
 */
import { type BaseEvent, EventType } from "@ag-ui/client";
import { saysOutcomeUnknown } from "@xiongbao/shared/approval-outcomes";
import { type SQL, sql } from "drizzle-orm";
import type { Database } from "../db/client";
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
};
const UNKNOWN = JSON.stringify({ ok: false, outcomeUnknown: true });

/**
 * These steps, with every call that was cut off answered as one nobody knows the outcome of: it may have
 * been done. A turn that ended by itself with a call open asked somebody for it, and nothing was done yet.
 */
function asFarAsKnown(steps: readonly Step[]): Step[] {
  const open = new Set<string>();
  const unknown = (toolCallId: string) =>
    ({
      type: EventType.TOOL_CALL_RESULT,
      toolCallId,
      content: UNKNOWN,
    }) as Step;
  const known = steps.map((step) => {
    const { type, toolCallId, toolCallName, content } = step;
    if (type === EventType.RUN_FINISHED) open.clear();
    if (!toolCallId) return step;
    if (type !== EventType.TOOL_CALL_RESULT) {
      if (toolCallName) open.add(toolCallId);
      return step;
    }
    open.delete(toolCallId);
    return typeof content === "string" && saysOutcomeUnknown(content)
      ? unknown(toolCallId)
      : step;
  });
  return [...known, ...[...open].map(unknown)];
}

const acted = (database: Reads, steps: readonly Step[]): Promise<boolean> =>
  mayHaveActed(database, asFarAsKnown(steps));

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
    return UNREADABLE;
  }
  try {
    return JSON.parse(text) as Step;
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
    select array_agg(distinct at."of") as "of", at.id, at.thread_id as thread from (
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
  }[];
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
