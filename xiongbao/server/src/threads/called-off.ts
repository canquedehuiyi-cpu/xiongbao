import { type SQL, sql } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  agentProfiles,
  automationFirings,
  botLifecycle,
  channels,
  groupBotThreads,
  groupTaskRuns,
  intelligenceChannelMappings,
  taskEvents,
  tasks,
  threadRuns,
  workItems,
} from "../db/schema";
import { GROUP_RUN_PREFIX } from "../pipeline/initiator";

/**
 * How a person took back work they had asked for, each with what is said of it: 「还没发给电脑，……，已经作废」.
 */
export const CALLED_OFF = {
  paused: "这位员工就被暂停了",
  stopped: "你就按了停止",
  declined: "你就选了先不连接电脑",
  moved: "你就改用了另一台电脑",
  ended: "这件活就取消或换人接手了",
  run: "这次流程就被中止了",
  goal: "这个长期目标就暂停或删除了",
  /** Whoever ended it, the person or the server: nothing says when, and it may have been before they answered. */
  over: "这个长期目标已经停下或结束了",
  /** Paused before they answered, and still. */
  resting: "这位员工还暂停着",
  routine: "这个例行任务就停用或删除了",
  automation: "这个自动任务就停用或删除了",
  gone: "这段对话或这位员工就被删除了",
  /** By the computer's owner, told to a colleague who was using their employee: not why. */
  withdrawn: "这位员工就停下来了",
} as const;
export type CalledOff = keyof typeof CALLED_OFF;

/**
 * What is said of a turn that was to go on once its person had answered, and does not begin. An aborted run
 * and a deleted conversation do not say when, either.
 */
export const notGoneOn = (why: CalledOff) =>
  `还没轮到接着做，${
    why === "run" || why === "gone"
      ? CALLED_OFF[why].replace("就", "已经")
      : CALLED_OFF[why]
  }，所以没有接着做。还要做的话，再发一条消息说一声就行。`;

/** A piece of work, as whoever is about to carry it on knows it. */
export type Work = {
  agentId: string;
  threadId: string;
  /** The turn that asked for it, or, for an answer, the one its card is known by. */
  runId?: string | undefined;
  /** What had arranged that turn, where the person did not start it themselves ({@link arrangementOf}). */
  by?: string | undefined;
  /**
   * When the person last had it go on, where they did: by approving the step, or by answering what its turn
   * had asked them. Whatever they had switched off before, they want this.
   */
  decidedAt?: Moment | undefined;
  /** The computer it would run on. */
  deviceId?: string | undefined;
};

/**
 * What is about to happen, since not everything that takes back what waits also ends what is under way.
 *
 * `waiting`: it is, or would be, left for a computer that is away, to start by itself some time.
 * `running`: a step of a turn that is going on, about to be sent to a computer that is there.
 * `approved`: the person approved it, and it is carried out now.
 * `answered`: they answered what its turn had asked them, and the turn that goes on is about to begin. What
 * they said about the computer alone (「暂不」, another one) ends what was for it, not that turn.
 * `speaking`: a card is about to say 「请继续」 for the person.
 */
export type About =
  | "waiting"
  | "running"
  | "approved"
  | "answered"
  | "speaking";

/** A moment as Postgres writes it, or a `Date`, which has lost what came after the millisecond. */
type Moment = string | Date;
const moment = (at: Moment) =>
  sql`${typeof at === "string" ? at : at.toISOString()}::text::timestamptz`;

type Handle = Pick<Database, "execute">;

/*
 * Pausing, stopping, 「暂不」 and switching a routine off leave nothing that says when they happened, nor
 * who did it: a resumed employee reads like one that was never paused, and a routine the server stopped
 * after ten failures like one its person did. So each is written down here where a person does it, one row
 * to a thing, and a step asked for before it is known as such however late it turns up. A finished row of
 * the work queue: nobody claims it.
 */
const TAKEN_BACK = "work.taken-back";
/** What an entry counts for: an employee, a conversation, what a computer is for in one, or what arranges work. */
type Scope =
  | `bot:${string}`
  | `thread:${string}`
  | `computer:${string}`
  | `goal:${string}`
  | `routine:${string}`
  | `automation:${string}`;
const keyOf = (tenantId: string, scope: Scope) => `${tenantId}/${scope}`;

/**
 * Write down that the person took back what they had asked for until `at`, or now. `before`: until just
 * before then, where what they asked for at that very moment is wanted. In their own frame.
 */
export async function writeTakenBack(
  handle: Handle,
  tenantId: string,
  scope: Scope,
  {
    at,
    before,
    why,
    deviceId,
  }: { at?: string; before?: string; why: CalledOff; deviceId?: string },
): Promise<void> {
  const said = JSON.stringify({ why, ...(deviceId ? { deviceId } : {}) });
  const until = before
    ? sql`${moment(before)} - interval '1 microsecond'`
    : at
      ? moment(at)
      : sql`clock_timestamp()`;
  await handle.execute(sql`
    insert into ${workItems} (tenant_id, kind, key, finished_at, payload)
    values (${tenantId}, ${TAKEN_BACK}, ${keyOf(tenantId, scope)}, ${until}, ${said}::text::jsonb)
    on conflict (kind, key) do update
      set finished_at = greatest(${workItems.finishedAt}, excluded.finished_at),
        payload = case when ${workItems.finishedAt} < excluded.finished_at then excluded.payload
          else ${workItems.payload} - 'again' end,
        updated_at = now()`);
}

/**
 * What arranges work was switched on again by the person. What they took back stays taken back; what is
 * asked for from now on is not theirs to have called off.
 */
export async function switchedOnAgain(
  handle: Handle,
  tenantId: string,
  scope: Scope,
): Promise<void> {
  await handle.execute(sql`
    update ${workItems} set payload = payload || '{"again":true}'::jsonb, updated_at = now()
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and key = ${keyOf(tenantId, scope)}`);
}

/** The moment `ago` milliseconds before now, by the clock everything here is written down with. */
export async function momentAgo(handle: Handle, ago: number): Promise<string> {
  const [then] = await handle.execute<{ at: string }>(
    sql`select (clock_timestamp() - make_interval(secs => ${ago / 1000}))::text as at`,
  );
  return (then as { at: string }).at;
}

/**
 * When a step was asked for: when its turn began, or the one that turn is still part of (`turn`), or when the
 * person last had it go on ({@link Work} `decidedAt`), which may be a while before the turn that goes on
 * finds its conversation free. Not when it
 * turns up at the computer: it may have been looked at for a while on its way there, and what they did
 * meanwhile counts. In the frame of the person whose turn it is.
 */
export async function askedAt(
  handle: Handle,
  {
    runId,
    turn,
    decidedAt,
  }: { runId?: string | undefined; turn?: string; decidedAt?: string },
): Promise<string> {
  const [asked] = await handle.execute<{ at: string }>(sql`
    select coalesce(
      ${decidedAt ?? null}::text::timestamptz,
      (select min(created_at) from ${threadRuns} where ${threadRuns.id} in (${runId ?? ""}, ${turn ?? ""})),
      clock_timestamp())::text as at`);
  return (asked as { at: string }).at;
}

/** What had arranged a turn, in one word: a goal, a routine, an automation's firing, a crew's run. */
export function arrangementOf(
  asked: AuditInitiator | null | undefined,
): string | undefined {
  const initiator = asked?.kind === "handoff" ? asked.origin : asked;
  if (initiator?.kind === "responsibility") return `goal:${initiator.id}`;
  if (initiator?.kind !== "routine") return undefined;
  const firing = firingOfInitiator(initiator);
  if (firing) return `firing:${firing}`;
  if (initiator.id.startsWith(GROUP_RUN_PREFIX))
    return `run:${initiator.id.slice(GROUP_RUN_PREFIX.length)}`;
  // The rest are the server's own rounds (follow-ups, check-ins, a card's reminders): nothing to switch off.
  return initiator.id.startsWith("routine_")
    ? `routine:${initiator.id}`
    : undefined;
}

/**
 * Whether what had arranged this was switched off or deleted by the person. Not asked about a turn going
 * on: that is let finish. `off`: also when that was before the turn began and it is off still. A colleague
 * it was handed to begins later, and so does a turn that waited for its conversation or for somebody who
 * never came: nobody asked for it again.
 */
function arrangementOff(
  tenantId: string,
  by: string,
  since: SQL,
  off: boolean,
): SQL | undefined {
  const kind = by.slice(0, by.indexOf(":"));
  const named = by.slice(kind.length + 1);
  if (kind === "goal" || kind === "routine")
    return sql`(mark.key = ${keyOf(tenantId, `${kind}:${named}`)}
      and (mark.finished_at >= ${since}${off ? sql` or mark.payload->>'again' is null` : sql``}))`;
  // One firing: what was switched off before it is about earlier ones.
  if (kind === "firing")
    return sql`exists (select 1 from ${automationFirings} firing where firing.id::text = ${named}
      and mark.key = ${keyOf(tenantId, "automation:")}::text || firing.automation_id::text
      and (mark.finished_at >= ${since}${off ? sql` or (mark.finished_at >= firing.created_at and mark.payload->>'again' is null)` : sql``}))`;
  return undefined;
}

/** Whether the employee was deleted, or every conversation this is one. */
const deleted = (agentId: string, threadId: string) =>
  sql`exists (select 1 from ${agentProfiles} where agent_id = ${agentId} and deleted_at is not null)
    or (select bool_and(${channels.deletedAt} is not null) from ${channels} where ${channels.id} in (
      select channel_id from ${intelligenceChannelMappings} where thread_id = ${threadId}
      union all select channel_id from ${groupBotThreads} where thread_id = ${threadId}))`;

/** {@link deleted}, for what is left to its queue by everything else that is taken back. */
export async function conversationDeleted(
  handle: Handle,
  { agentId, threadId }: Pick<Work, "agentId" | "threadId">,
): Promise<boolean> {
  const [answer] = await handle.execute<{ gone: boolean | null }>(
    sql`select ${deleted(agentId, threadId)} as gone`,
  );
  return answer?.gone === true;
}

/** Whether the crew's run it was done in was aborted, which is of that run alone. */
const runAborted = (runId: string) =>
  // A run inside it may be over already when the outer one is aborted.
  sql`exists (
    with recursive runs as (
      select id, parent_run_id, status from ${groupTaskRuns} where id::text = ${runId}
      union select outer_run.id, outer_run.parent_run_id, outer_run.status
        from ${groupTaskRuns} outer_run join runs on outer_run.id = runs.parent_run_id)
    select 1 from runs where status = 'aborted')`;

/**
 * Whether the person took this work back after `since`, and how.
 *
 * Asked by everything that would carry work on by itself: what waits for a computer (`devices/queue.ts`),
 * a step on its way to one, an approved action whose turn has come (`approvals/resume-sweep.ts`), a turn that
 * goes on with an answer (`approvals/person-response-sweep.ts`, a goal's run, one that waited for a sign-in),
 * and a card about to speak for the person (`threads/last-turn.ts`). One question, so that no way of taking
 * work back holds for some of them only.
 *
 * `since` is when it was asked for ({@link askedAt}). `marksSince` where that differs for what they say on
 * the employee and in the conversation: a card counts from their press on it.
 *
 * In the person's own frame, on the caller's handle, so that it can be asked inside a transaction. It
 * throws when it cannot be answered, and nothing may start then.
 */
export async function calledOff(
  handle: Handle,
  tenantId: string,
  work: Work,
  since: Moment,
  about: About,
  marksSince: Moment = since,
): Promise<CalledOff | undefined> {
  const { agentId, threadId, runId, by, decidedAt, deviceId } = work;
  const cases: SQL[] = [];
  const when = (why: CalledOff, is: SQL) =>
    cases.push(sql`when ${is} then ${why}::text`);
  const scopes: Scope[] = [`bot:${agentId}`, `thread:${threadId}`];
  // What they said on the computer's card a card asks about itself (`goesOn` in `devices/store.ts`).
  if (about !== "speaking" && about !== "answered")
    scopes.push(`computer:${threadId}`);
  const keys = scopes.map((scope) => sql`${keyOf(tenantId, scope)}`);
  /** It would begin by itself: not a turn going on, nor a card that speaks. */
  const begins =
    about === "waiting" || about === "approved" || about === "answered";
  const arranged =
    by && begins
      ? arrangementOff(
          tenantId,
          by,
          moment(marksSince),
          about === "waiting" && !decidedAt,
        )
      : undefined;
  // Going on with another computer takes back what was for the others: asked once it is known which this is.
  const elsewhere = sql`mark.payload->>'deviceId' is null
    or mark.payload->>'deviceId' <> ${deviceId ?? null}::text`;
  const mark = sql`(select mark.payload->>'why' from ${workItems} mark
    where mark.tenant_id = ${tenantId} and mark.kind = ${TAKEN_BACK} and (
      (mark.key in (${sql.join(keys, sql`, `)}) and mark.finished_at >= ${moment(marksSince)} and (${elsewhere}))
      ${arranged ? sql`or ${arranged}` : sql``})
    order by mark.finished_at desc limit 1)`;
  /*
   * Paused now, whenever it was: nothing is left waiting and nobody is spoken for. A step under way counts
   * from when it was asked for, since a person may talk to an employee they have paused.
   */
  when(
    "paused",
    sql`exists (select 1 from ${botLifecycle}
      where owner_user_id = ${tenantId} and agent_id = ${agentId}
        and paused_at >= ${
          about === "waiting" || about === "speaking"
            ? sql`'-infinity'::timestamptz`
            : moment(marksSince)
        })`,
  );
  /*
   * A cancelled task, and one somebody else has now. What waits goes with every task of the conversation:
   * which of them it was for is not known. A step under way goes with its own only, and so does an answer:
   * the one its turn was a round of, which may be a later round than the one that took it on.
   */
  const run = runId ?? "";
  when(
    "ended",
    about === "answered"
      ? sql`exists (select 1 from ${taskEvents} event
          left join ${tasks} task on task.tenant_id = event.tenant_id and task.id = event.task_id
          where event.tenant_id = ${tenantId} and event.created_at >= ${moment(since)}
            and (task.run_ref = ${run} or event.detail->>'runId' = ${run}
              or exists (select 1 from ${taskEvents} round where round.tenant_id = event.tenant_id
                and round.task_id = event.task_id and round.detail->>'runId' = ${run}))
            and (event.kind in ('cancelled', 'reassigned')
              or (event.kind = 'run_failed' and event.detail->>'reason' = 'reassigned')))`
      : about === "running"
        ? sql`exists (select 1 from ${taskEvents}
          where tenant_id = ${tenantId} and created_at >= ${moment(since)} and detail->>'runId' = ${run}
            and (kind = 'cancelled' or (kind = 'run_failed' and detail->>'reason' = 'reassigned')))`
        : sql`exists (select 1 from ${taskEvents} event
          left join ${tasks} task on task.tenant_id = event.tenant_id and task.id = event.task_id
          where event.tenant_id = ${tenantId} and event.created_at >= ${moment(since)}
            and ((event.kind = 'cancelled' and task.thread_ref = ${threadId})
              or (event.kind = 'reassigned' and event.detail->>'previousThreadRef' = ${threadId})))`,
  );
  if (by?.startsWith("run:")) when("run", runAborted(by.slice(4)));
  if (begins) when("gone", deleted(agentId, threadId));
  const [answer] = await handle.execute<{ why: CalledOff | null }>(
    sql`select coalesce(${mark}, case ${sql.join(cases, sql` `)} end) as why`,
  );
  if (!answer) throw new Error("Whether the work was taken back is unknown.");
  return answer.why ?? undefined;
}
