import { type SQL, sql } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  agentProfiles,
  automationFirings,
  automations,
  botLifecycle,
  channels,
  groupBotThreads,
  groupTaskRuns,
  intelligenceChannelMappings,
  responsibilities,
  routines,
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
  routine: "这个例行任务就停用或删除了",
  automation: "这个自动任务就停用或删除了",
  gone: "这段对话或这位员工就被删除了",
  /** By the computer's owner, told to a colleague who was using their employee: not why. */
  withdrawn: "这位员工就停下来了",
} as const;
export type CalledOff = keyof typeof CALLED_OFF;

/** A piece of work, as whoever is about to carry it on knows it. */
export type Work = {
  agentId: string;
  threadId: string;
  /** The turn that asked for it. */
  runId?: string | undefined;
  /** What had arranged that turn, where the person did not start it themselves ({@link arrangementOf}). */
  by?: string | undefined;
  /** The computer it would run on. */
  deviceId?: string | undefined;
};

/**
 * What is about to happen, since not everything that takes back what waits also ends what is under way.
 *
 * `waiting`: it is, or would be, left for a computer that is away, to start by itself some time.
 * `running`: a step of a turn that is going on, about to be sent to a computer that is there.
 * `approved`: the person approved it, and it is carried out now.
 * `speaking`: a card is about to say 「请继续」 for the person.
 */
export type About = "waiting" | "running" | "approved" | "speaking";

/** A moment as Postgres writes it, or a `Date`, which has lost what came after the millisecond. */
type Moment = string | Date;
const moment = (at: Moment) =>
  sql`${typeof at === "string" ? at : at.toISOString()}::text::timestamptz`;

type Handle = Pick<Database, "execute">;

/*
 * Pausing, stopping and 「暂不」 leave nothing that says when they happened: a resumed employee reads like
 * one that was never paused. So each is written down here, one row to an employee or a conversation, and
 * a step asked for before it is known as such however late it turns up. A finished row of the work queue:
 * nobody claims it.
 */
const TAKEN_BACK = "work.taken-back";
/** What an entry counts for: an employee, a conversation, or what waits in one for a computer. */
type Scope = `bot:${string}` | `thread:${string}` | `computer:${string}`;
const keyOf = (tenantId: string, scope: Scope) => `${tenantId}/${scope}`;

/** Write down that the person took back what they had asked for until `at`. In their own frame. */
export async function writeTakenBack(
  handle: Handle,
  tenantId: string,
  scope: Scope,
  { at, why, deviceId }: { at: string; why: CalledOff; deviceId?: string },
): Promise<void> {
  const said = JSON.stringify({ why, ...(deviceId ? { deviceId } : {}) });
  await handle.execute(sql`
    insert into ${workItems} (tenant_id, kind, key, finished_at, payload)
    values (${tenantId}, ${TAKEN_BACK}, ${keyOf(tenantId, scope)}, ${moment(at)}, ${said}::text::jsonb)
    on conflict (kind, key) do update
      set finished_at = excluded.finished_at, payload = excluded.payload, updated_at = now()
      where ${workItems.finishedAt} < excluded.finished_at`);
}

/** The moment `ago` milliseconds before now, by the clock everything here is written down with. */
export async function momentAgo(handle: Handle, ago: number): Promise<string> {
  const [then] = await handle.execute<{ at: string }>(
    sql`select (clock_timestamp() - make_interval(secs => ${ago / 1000}))::text as at`,
  );
  return (then as { at: string }).at;
}

/**
 * When a step was asked for: when its turn began, or, for one the person approved, when they did. Not when
 * it turns up at the computer: it may have been looked at for a while on its way there, and what they did
 * meanwhile counts. In the frame of the person whose turn it is.
 */
export async function askedAt(
  handle: Handle,
  { runId, decidedAt }: { runId?: string | undefined; decidedAt?: string },
): Promise<string> {
  const [asked] = await handle.execute<{ at: string }>(sql`
    select coalesce(
      greatest(
        (select created_at from ${threadRuns} where ${threadRuns.id} = ${runId ?? ""}),
        ${decidedAt ?? null}::text::timestamptz
      ), clock_timestamp())::text as at`);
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

/** Whether what had arranged it is off by now, and what that is called. */
function arrangementOff(
  by: string | undefined,
  about: About,
): [CalledOff, SQL] | undefined {
  if (!by) return undefined;
  const kind = by.slice(0, by.indexOf(":"));
  const named = by.slice(kind.length + 1);
  if (kind === "run")
    // A run inside it may be over already when the outer one is aborted.
    return [
      "run",
      sql`exists (
        with recursive runs as (
          select id, parent_run_id, status from ${groupTaskRuns} where id::text = ${named}
          union select outer_run.id, outer_run.parent_run_id, outer_run.status
            from ${groupTaskRuns} outer_run join runs on outer_run.id = runs.parent_run_id)
        select 1 from runs where status = 'aborted')`,
    ];
  // The turn going on is let finish, as it was; and what they approved after switching it off, they want.
  if (about !== "waiting") return undefined;
  if (kind === "goal")
    return [
      "goal",
      sql`not exists (select 1 from ${responsibilities}
        where ${responsibilities.id}::text = ${named} and ${responsibilities.status} <> 'paused')`,
    ];
  if (kind === "routine")
    return [
      "routine",
      sql`not exists (select 1 from ${routines}
        where ${routines.id} = ${named} and ${routines.enabled})`,
    ];
  if (kind === "firing")
    return [
      "automation",
      // One that switched itself off, with its last run or on its last day, was not called off.
      sql`exists (select 1 from ${automationFirings}
        join ${automations} on ${automations.id} = ${automationFirings.automationId}
        where ${automationFirings.id}::text = ${named}
          and (${automations.deletedAt} is not null
            or (not ${automations.enabled}
              and coalesce(${automations.endDate}, 'infinity') > now()
              and ${automations.runCount} < coalesce(${automations.maxRuns}, ${automations.runCount} + 1))))`,
    ];
  return undefined;
}

/**
 * Whether the person took this work back after `since`, and how.
 *
 * Asked by everything that would carry work on by itself: what waits for a computer (`devices/queue.ts`),
 * a step on its way to one, an approved action whose turn has come (`approvals/resume-sweep.ts`), and a
 * card about to speak for the person (`threads/last-turn.ts`). One question, so that no way of taking work
 * back holds for some of them only.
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
  const { agentId, threadId, runId, deviceId } = work;
  const cases: SQL[] = [];
  const when = (why: CalledOff, is: SQL) =>
    cases.push(sql`when ${is} then ${why}::text`);
  const scopes: Scope[] = [`bot:${agentId}`, `thread:${threadId}`];
  if (about === "waiting") scopes.push(`computer:${threadId}`);
  const keys = scopes.map((scope) => sql`${keyOf(tenantId, scope)}`);
  const mark = sql`(select payload->>'why' from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and key in (${sql.join(keys, sql`, `)})
      and finished_at >= ${moment(marksSince)}
      and payload->>'deviceId' is distinct from ${deviceId ?? ""}
    order by finished_at desc limit 1)`;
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
   * which of them it was for is not known. A step under way goes with its own only.
   */
  when(
    "ended",
    about === "running"
      ? sql`exists (select 1 from ${taskEvents}
          where tenant_id = ${tenantId} and created_at >= ${moment(since)} and detail->>'runId' = ${runId ?? ""}
            and (kind = 'cancelled' or (kind = 'run_failed' and detail->>'reason' = 'reassigned')))`
      : sql`exists (select 1 from ${taskEvents} event
          left join ${tasks} task on task.tenant_id = event.tenant_id and task.id = event.task_id
          where event.tenant_id = ${tenantId} and event.created_at >= ${moment(since)}
            and ((event.kind = 'cancelled' and task.thread_ref = ${threadId})
              or (event.kind = 'reassigned' and event.detail->>'previousThreadRef' = ${threadId})))`,
  );
  const arrangement = arrangementOff(work.by, about);
  if (arrangement) when(...arrangement);
  if (about === "waiting" || about === "approved")
    when(
      "gone",
      sql`exists (select 1 from ${agentProfiles} where agent_id = ${agentId} and deleted_at is not null)
        or (select bool_and(${channels.deletedAt} is not null) from ${channels} where ${channels.id} in (
          select channel_id from ${intelligenceChannelMappings} where thread_id = ${threadId}
          union all select channel_id from ${groupBotThreads} where thread_id = ${threadId}))`,
    );
  const [answer] = await handle.execute<{ why: CalledOff | null }>(
    sql`select coalesce(${mark}, case ${sql.join(cases, sql` `)} end) as why`,
  );
  if (!answer) throw new Error("Whether the work was taken back is unknown.");
  return answer.why ?? undefined;
}
