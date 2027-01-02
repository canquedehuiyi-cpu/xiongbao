import { type SQL, sql } from "drizzle-orm";
import { HEARTBEAT_KEY } from "../../../shared/heartbeat";
import { HEARTBEAT_PREFIX } from "../agents/light-model";
import type { AuditInitiator, Resumed } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  agentProfiles,
  agents,
  automationFirings,
  automations,
  botLifecycle,
  channels,
  flowConfirmations,
  groupBotThreads,
  groupTaskRuns,
  heartbeatRuns,
  intelligenceChannelMappings,
  responsibilities,
  routines,
  taskEvents,
  tasks,
  threadRuns,
  threads,
  wakerFlowRequests,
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
  /** They went on with a computer, and since when it has been the one in use is not known, or only since. */
  unsure: "批准时用的不一定是现在这台电脑",
  ended: "这件活就取消或换人接手了",
  run: "这次流程就被中止了",
  goal: "这个长期目标就暂停或结束了",
  /** Whoever ended it, the person or the server: nothing says when, and it may have been before they answered. */
  over: "这个长期目标已经停下或结束了",
  /** Paused before they answered, and still. */
  resting: "这位员工还暂停着",
  routine: "这个例行任务就停用或删除了",
  automation: "这个自动任务就停用或删除了",
  heartbeat: "这位员工的心跳就关掉了",
  /** Queued by a server that did not write down what had arranged it, so which of them wanted it is unknown. */
  unsaid:
    "你就停掉了安排好的任务，这一步是升级以前排的，没有记是不是那件任务要的",
  gone: "这段对话或这位员工就被删除了",
  /** By the computer's owner, told to a colleague who was using their employee: not why. */
  withdrawn: "这位员工就停下来了",
} as const;
export type CalledOff = keyof typeof CALLED_OFF;

/** {@link CALLED_OFF}, of a turn that was to go on. An aborted run and a deleted conversation do not say when. */
export const offBeforeItsTurn = (why: CalledOff) =>
  why === "run" || why === "gone"
    ? CALLED_OFF[why].replace("就", "已经")
    : CALLED_OFF[why];

/** What is said of a turn that was to go on once its person had answered, and does not begin. */
export const notGoneOn = (why: CalledOff) =>
  `还没轮到接着做，${offBeforeItsTurn(why)}，所以没有接着做。还要做的话，再发一条消息说一声就行。`;

/** A piece of work, as whoever is about to carry it on knows it. */
export type Work = {
  agentId: string;
  threadId: string;
  /** The requesting turn (for answers, the card’s turn), and the turn it continues, if any. */
  runId?: string | undefined;
  turn?: string | undefined;
  /** The message that turn works on, where it goes on after an approval as a turn of its own. */
  card?: string | undefined;
  /** What had arranged that turn, where the person did not start it themselves ({@link arrangementOf}). */
  by?: string | undefined;
  /** An older server queued it, which did not say (`by`). */
  unsaid?: boolean;
  /** It does not touch a computer: what they said about computers is not about this. */
  noComputer?: boolean;
  /**
   * When the person last had it go on, where they did: by approving the step, or by answering what its turn
   * had asked them. Whatever they had switched off before, they want this.
   */
  decidedAt?: Moment | undefined;
  /**
   * When they came back to its turn while that waited for them on the spot. A pause they had ended before
   * then, and what had arranged it switched off before then, are not about what they came back for.
   */
  cameBackAt?: Moment | undefined;
  /** When this employee was sent it by another one: a pause of theirs from before then is not about it. */
  sentAt?: Moment | undefined;
  /**
   * When the person allowed just that, where they were asked: theirs from then on, though it may have waited
   * its turn before it was sent, and whatever they had switched off before.
   */
  allowedAt?: Moment | undefined;
  /** The computer it would run on, where that is known. */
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
export type Moment = string | Date;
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
/**
 * What an entry counts for: an employee, a conversation, a turn, or what arranges work; and, from a
 * conversation's card, what was last said of a computer there (`computer`), and when they last said 「暂不」 or
 * left the one it had used for another (`left`), which going on with the same one again does not hide: once
 * for the conversation, and once for each computer that was not the one they went on with (`/<deviceId>`).
 * `removed`: a computer, which may be paired again ({@link removedSince}).
 * `handed`: a computer that was another account's in between ({@link handedOnSince}).
 */
type Scope =
  | `bot:${string}`
  | `thread:${string}`
  | `turn:${string}`
  | `computer:${string}`
  | `left:${string}`
  /** The computer a conversation goes on with, where each has one of its own ({@link chosenFor}). */
  | `moved:${string}`
  | `removed:${string}`
  | `handed:${string}`
  | `goal:${string}`
  | `routine:${string}`
  | `automation:${string}`
  | `heartbeat:${string}`;
const keyOf = (tenantId: string, scope: Scope) => `${tenantId}/${scope}`;
/** Whose work it arranged, where that is not one employee's. */
export const ANY_EMPLOYEE = "*";

/**
 * Write down that the person took back what they had asked for until `at`, or now. `before`: until just
 * before then, where what they asked for at that very moment is wanted. `agentId`: whose work it arranged.
 * `runId`: the turn they stopped; what begins after it is not taken back, however late this is written.
 * `usedSince`: since when it was done on the computer they go on with already. In their own frame.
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
    agentId,
    runId,
    usedSince,
  }: {
    at?: Moment;
    before?: string;
    why: CalledOff;
    deviceId?: string;
    agentId?: string;
    runId?: string;
    usedSince?: Moment | undefined;
  },
): Promise<void> {
  const said = JSON.stringify({
    why,
    ...(deviceId ? { deviceId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(runId ? { runId } : {}),
    ...(usedSince ? { usedSince } : {}),
  });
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
 * Whether they stopped this very turn (`turn:`), as 「动态」 does with work handed on to another employee; or that
 * work is given out by another server now, and is not to be begun from here any more (`alreadyAtItFrom`).
 */
export async function turnTakenBack(
  handle: Handle,
  tenantId: string,
  runId: string,
): Promise<boolean> {
  const [mark] = await handle.execute(sql`
    select 1 from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and key = ${keyOf(tenantId, `turn:${runId}`)}
    limit 1`);
  return mark !== undefined;
}

/** Whether it became so of this computer of theirs since then, or, where it is not known which, of any. */
async function becameSince(
  handle: Handle,
  tenantId: string,
  what: "removed" | "handed",
  deviceId: string | undefined,
  since: Moment,
): Promise<boolean> {
  const key = keyOf(tenantId, `${what}:${deviceId ?? ""}`);
  const [mark] = await handle.execute(sql`
    select 1 from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK}
      and ${deviceId ? sql`key = ${key}` : sql`starts_with(key, ${key}::text)`}
      and finished_at >= ${moment(since)}
    limit 1`);
  return mark !== undefined;
}

/**
 * Whether they removed this computer since then. Paired again since or not, it is not what they had approved.
 * Where the approval does not say which computer it was for, it may have been any they removed.
 */
export const removedSince = (
  handle: Handle,
  tenantId: string,
  deviceId: string | undefined,
  since: Moment,
) => becameSince(handle, tenantId, "removed", deviceId, since);

/** The same of one that was connected to another account since then, or cannot say that it was not, and is back. */
export const handedOnSince = (
  handle: Handle,
  tenantId: string,
  deviceId: string | undefined,
  since: Moment,
) => becameSince(handle, tenantId, "handed", deviceId, since);

/** Either of the two, which is when what they approved for it before no longer counts. */
export const computerChangedSince = async (
  handle: Handle,
  tenantId: string,
  deviceId: string,
  since: Moment,
): Promise<boolean> =>
  (await removedSince(handle, tenantId, deviceId, since)) ||
  (await handedOnSince(handle, tenantId, deviceId, since));

/** When they last removed this computer, if they ever did. */
export async function removedAt(
  handle: Handle,
  tenantId: string,
  deviceId: string,
): Promise<Date | undefined> {
  const [mark] = await handle.execute<{ at: string }>(sql`
    select finished_at::text as at from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and key = ${keyOf(tenantId, `removed:${deviceId}`)}`);
  return mark && new Date(mark.at);
}

/** The computers they ever removed: one may be paired again, and what was approved for it is still there. */
export async function removedComputers(
  handle: Handle,
  tenantId: string,
): Promise<string[]> {
  const removed = keyOf(tenantId, "removed:");
  const marks = await handle.execute<{ id: string }>(sql`
    select substr(key, length(${removed}::text) + 1) as id from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and starts_with(key, ${removed}::text)`);
  return marks.map(({ id }) => id);
}

/**
 * A conversation, by its own id or its thread's, and with it those its work was sent out from: what a
 * colleague is handed is done in a thread of its own that nobody is shown (`agents/handoff-delivery.ts`),
 * and what the person says where they asked for it is about that as well. In the frame of who asked.
 */
const askedIn = (
  tenantId: string,
  place: string,
) => sql`asked_in(thread_id) as (
  (select ${place}::text
    union all select thread_id from ${intelligenceChannelMappings}
      where user_id = ${tenantId} and channel_id = ${place})
  union select card.channel_ref from asked_in
    join ${threadRuns} hop on hop.thread_id = asked_in.thread_id
    join ${tasks} card on card.run_ref = hop.id
    where card.tenant_id = ${tenantId} and card.source = 'handoff' and card.channel_ref is not null
      and not exists (select 1 from ${intelligenceChannelMappings} shown where shown.thread_id = asked_in.thread_id))`;

/** What they last said of the computer for a conversation: `device`, when (`at`), and whether it was removed since. */
const choiceFor = (tenantId: string, place: string) => sql`(
  with recursive ${askedIn(tenantId, place)}
  select payload->>'deviceId' as device, finished_at as at, payload->'removed' is not null as removed,
    coalesce(payload->>'usedSince', finished_at::text) as since
  from ${workItems} where tenant_id = ${tenantId} and kind = ${TAKEN_BACK}
    and key in (select ${`${tenantId}/moved:`}::text || thread_id from asked_in)
  order by finished_at desc limit 1)`;

/** The computer the person had a conversation go on with (`goesOn` in `devices/store.ts`), and when. */
export type Choice = {
  deviceId: string;
  /** Since when its work is done there: from before they said so, where it was there already. */
  since: string;
  /** It was taken away since: it says where the work is not, and no longer where it goes. */
  removed: boolean;
};

/**
 * Where a deployment gives each piece of work a computer by itself, that is kept in memory only. What the
 * person said about it is written down, for that conversation and what it sends out, and holds until they
 * say otherwise there or take that computer away: the server starting again, or a long wait, does not take
 * the work back to the one they had it leave. In their own frame.
 */
export async function chosenFor(
  handle: Handle,
  tenantId: string,
  place: string,
): Promise<Choice | undefined> {
  const [choice] = await handle.execute<{
    device: string;
    since: string;
    removed: boolean;
  }>(
    sql`select device, since, removed from ${choiceFor(tenantId, place)} choice`,
  );
  return (
    choice && {
      deviceId: choice.device,
      since: choice.since,
      removed: choice.removed,
    }
  );
}

/**
 * Whether what was asked for at `since`, on this computer, is from before its conversation went on with
 * another one. The one it was asked about must not do it then, however late its person allows it: they
 * are asked again, about the computer it is on now.
 */
export async function movedOff(
  handle: Handle,
  tenantId: string,
  work: { threadId: string; deviceId: string },
  since: Moment,
): Promise<boolean> {
  const [moved] = await handle.execute(
    sql`select 1 from ${choiceFor(tenantId, work.threadId)} choice
      where choice.device <> ${work.deviceId} and choice.at >= ${moment(since)}`,
  );
  return moved !== undefined;
}

/**
 * How they left a computer since then, in a conversation this work was sent out from: what was allowed there
 * before is not done on it. `deviceId` where the approval names it; one that does not may have been for any.
 * Of its own conversation the same marks are asked about in {@link calledOff}. In their own frame.
 */
export async function leftWhereAsked(
  handle: Handle,
  tenantId: string,
  { threadId, deviceId }: { threadId: string; deviceId?: string | undefined },
  since: Moment,
): Promise<CalledOff | undefined> {
  const [left] = await handle.execute<{ why: CalledOff }>(sql`
    with recursive ${askedIn(tenantId, threadId)}
    select payload->>'why' as why from ${workItems}
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK}
      and key in (select ${keyOf(tenantId, "left:")}::text || thread_id || ${deviceId ? `/${deviceId}` : ""}::text
        from asked_in where thread_id <> ${threadId})
      and finished_at >= ${moment(since)}
    order by finished_at desc limit 1`);
  return left?.why;
}

/** The computers an employee's conversations were told to go on with, where one is. In their own frame. */
export async function chosenWith(
  handle: Handle,
  tenantId: string,
  agentId: string,
): Promise<string[]> {
  const chosen = await handle.execute<{ device: string }>(
    sql`select distinct payload->>'deviceId' as device from ${workItems}
      where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and starts_with(key, ${`${tenantId}/moved:`})
        and payload->>'agentId' = ${agentId} and payload->'removed' is null`,
  );
  return chosen.map(({ device }) => device);
}

/**
 * A computer was taken away: no conversation goes on with it any more, and what was approved for it and not
 * carried out yet is not, also when it is paired again.
 */
export async function computerRemoved(
  handle: Handle,
  tenantId: string,
  deviceId: string,
): Promise<void> {
  await writeTakenBack(handle, tenantId, `removed:${deviceId}`, {
    why: "moved",
  });
  await handle.execute(sql`
    update ${workItems} set payload = payload || '{"removed":true}'::jsonb, updated_at = now()
    where tenant_id = ${tenantId} and kind = ${TAKEN_BACK} and starts_with(key, ${`${tenantId}/moved:`})
      and payload->>'deviceId' = ${deviceId}`);
}

/** Whether this work was asked for in one of these conversations, or sent out from there. In their own frame. */
export async function sentFrom(
  handle: Handle,
  tenantId: string,
  threadId: string,
  conversations: readonly string[],
): Promise<boolean> {
  const from = await handle.execute<{ thread_id: string }>(
    sql`with recursive ${askedIn(tenantId, threadId)} select thread_id from asked_in`,
  );
  return from.some(({ thread_id }) => conversations.includes(thread_id));
}

/**
 * Where the person reads of work done in this thread, where that is not the thread itself: the conversation
 * it was sent out from, or the group a Bot's thread there stands for. In their own frame.
 */
export async function toldIn(
  handle: Handle,
  tenantId: string,
  threadId: string,
): Promise<{ threadId: string; agentId: string; group: boolean } | undefined> {
  const [shown] = await handle.execute<{
    id: string;
    agent_id: string;
    in_group: boolean;
  }>(sql`with recursive ${askedIn(tenantId, threadId)}
    select thread.id, thread.agent_id, in_group from asked_in
    join ${threads} thread on thread.id = asked_in.thread_id,
    lateral (select exists (select 1 from ${groupBotThreads} where thread_id = thread.id) as in_group) as place
    where in_group or (thread.id <> ${threadId}
      and exists (select 1 from ${intelligenceChannelMappings} shown where shown.thread_id = thread.id))
    limit 1`);
  return (
    shown && {
      threadId: shown.id,
      agentId: shown.agent_id,
      group: shown.in_group,
    }
  );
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
 * When the work of a colleague's turn was asked for, and when they were sent it: a finished row of the work
 * queue, by that turn. Dropped with the hop itself, only much later (`reap` in agents/handoff-runner.ts).
 */
export const HANDED_ON = "work.handed-on";

/** What tells when a step was asked for, as it goes along with the step (`QueuedOrigin` in `devices/queue.ts`). */
type Asked = {
  runId?: string | undefined;
  turn?: string | undefined;
  decidedAt?: string | undefined;
};

/**
 * When a step was asked for: when its turn began, or the one that turn is still part of (`turn`), or when the
 * person last had it go on ({@link Work} `decidedAt`), which may be a while before the turn that goes on
 * finds its conversation free. What a colleague was handed was asked for in the turn that handed it on
 * ({@link handedOn}), however long it waited for the colleague to begin. Not when it
 * turns up at the computer: it may have been looked at for a while on its way there, and what they did
 * meanwhile counts. In the frame of the person whose turn it is.
 */
export async function askedAt(
  handle: Handle,
  { runId, turn, decidedAt }: Asked,
): Promise<string> {
  const turns = sql`(${runId ?? ""}, ${turn ?? ""})`;
  const [asked] = await handle.execute<{ at: string }>(sql`
    select coalesce(
      ${decidedAt ?? null}::text::timestamptz,
      least(
        (select min(created_at) from ${threadRuns} where ${threadRuns.id} in ${turns}),
        (select min(finished_at) from ${workItems} where kind = ${HANDED_ON} and key in ${turns})),
      clock_timestamp())::text as at`);
  return (asked as { at: string }).at;
}

/**
 * When a colleague was sent what this turn of theirs does, and when its person allowed just that, where they
 * were asked. In the frame of that person.
 */
export async function handOver(
  handle: Handle,
  { runId, turn }: Asked,
): Promise<{ sentAt?: string; allowedAt?: string }> {
  const [sent] = await handle.execute<{
    sent: string | null;
    allowed: string | null;
  }>(sql`
    select max(payload->>'sentAt') as sent, max(payload->>'allowedAt') as allowed from ${workItems}
    where kind = ${HANDED_ON} and key in (${runId ?? ""}, ${turn ?? ""})`);
  return {
    ...(sent?.sent ? { sentAt: sent.sent } : {}),
    ...(sent?.allowed ? { allowedAt: sent.allowed } : {}),
  };
}

/** A colleague takes on, with the turn `runId`, what this turn handed them. In the person's own frame. */
export async function handedOn(
  handle: Handle,
  tenantId: string,
  runId: string,
  by: {
    runId: string;
    resumed?: Resumed | undefined;
    /** When they were sent it, which may be long after the turn that did began. */
    sentAt?: Date | undefined;
    /** When the person allowed it. One from before the turn that did began was about an earlier time. */
    allowedAt?: string | undefined;
  },
): Promise<void> {
  const asked = await askedAt(handle, {
    runId: by.runId,
    turn: by.resumed?.turn,
    decidedAt: by.resumed?.at,
  });
  // A `Date` of it has lost what came after the millisecond.
  const allowed = sql`${by.allowedAt ?? null}::text`;
  await handle.execute(sql`
    insert into ${workItems} (tenant_id, kind, key, finished_at, payload)
    values (${tenantId}, ${HANDED_ON}, ${runId},
      greatest(${moment(asked)}, ${allowed}::timestamptz),
      jsonb_strip_nulls(jsonb_build_object('sentAt', ${by.sentAt?.toISOString() ?? null}::text,
        'allowedAt', case when ${allowed}::timestamptz >= date_trunc('milliseconds', ${moment(asked)}) then ${allowed} end)))
    on conflict (kind, key) do nothing`);
}

/** What had arranged a turn, in one word: a goal, a routine, an automation's firing, a crew's run, a heartbeat. */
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
  if (initiator.id.startsWith(HEARTBEAT_PREFIX))
    return `heartbeat:${initiator.id.slice(HEARTBEAT_PREFIX.length)}`;
  // The rest are the server's own rounds (follow-ups, check-ins, a card's reminders): nothing to switch off,
  // or, like a check-in, nothing that changes anything.
  return initiator.id.startsWith("routine_")
    ? `routine:${initiator.id}`
    : undefined;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A crew's run, or those `which` says, and those they were started from, outermost included. */
const runsOf = (which: SQL) => sql`runs as (
  select id, parent_run_id, status from ${groupTaskRuns} where ${which}
  union select outer_run.id, outer_run.parent_run_id, outer_run.status
    from ${groupTaskRuns} outer_run join runs on outer_run.id = runs.parent_run_id)`;

/**
 * What to look for among the marks when it is to be known whether what had arranged this was switched off
 * or deleted by the person: the key it goes by, since when it has been at work, and whether it is on now.
 * `tables`: what the three are read from, looked up once. Not asked about a turn going on: that is let finish.
 */
function arrangement(
  tenantId: string,
  by: string,
): { tables?: SQL; key: SQL; began?: SQL; on: SQL } | undefined {
  const kind = by.slice(0, by.indexOf(":"));
  const named = by.slice(kind.length + 1);
  if (kind === "goal")
    return {
      key: sql`${keyOf(tenantId, `goal:${named}`)}::text`,
      on: sql`exists (select 1 from ${responsibilities} where id = ${named} and status = 'active')`,
    };
  if (kind === "routine")
    return {
      key: sql`${keyOf(tenantId, `routine:${named}`)}::text`,
      on: sql`exists (select 1 from ${routines} where id = ${named} and enabled)`,
    };
  if (!UUID.test(named)) return undefined;
  if (kind === "heartbeat")
    return {
      tables: sql`beat as (select agent_id from ${heartbeatRuns} where id = ${named}::uuid)`,
      key: sql`(select ${keyOf(tenantId, "heartbeat:")}::text || agent_id from beat)`,
      on: sql`exists (select 1 from ${agents} where id = (select agent_id from beat)
        and configuration->${HEARTBEAT_KEY}::text->>'enabled' = 'true')`,
    };
  // One firing, or the crew's run an automation had begun: what was switched off before is about earlier
  // ones, or, where the run or one inside it has asked its person since and they answered, not about the rest.
  const firing =
    kind === "firing"
      ? sql`select automation_id, created_at from ${automationFirings} where id = ${named}::uuid`
      : kind === "run"
        ? sql`select firing.automation_id, greatest(firing.created_at, (select max(asked.updated_at)
              from ${flowConfirmations} asked where asked.tenant_id = ${tenantId}
                and asked.run_id in (select id from tree) and asked.status <> 'pending')) as created_at
            from runs join ${wakerFlowRequests} request on request.tenant_id = ${tenantId} and request.run_id = runs.id
            join ${automationFirings} firing on firing.id = request.request_id limit 1`
        : undefined;
  if (!firing) return undefined;
  return {
    tables: sql`${
      kind === "run"
        ? sql`${runsOf(sql`id = ${named}::uuid`)}, tree as (select id from runs union
            select inner_run.id from ${groupTaskRuns} inner_run join tree
              on inner_run.tenant_id = ${tenantId} and inner_run.parent_run_id = tree.id), `
        : sql``
    }firing as (${firing})`,
    key: sql`(select ${keyOf(tenantId, "automation:")}::text || automation_id from firing)`,
    began: sql`(select created_at from firing)`,
    on: sql`exists (select 1 from ${automations}
      where id = (select automation_id from firing) and enabled and deleted_at is null)`,
  };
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
const runAborted = (which: SQL) =>
  // A run inside it may be over already when the outer one is aborted.
  sql`exists (with recursive ${runsOf(which)} select 1 from runs where status = 'aborted')`;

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
  const {
    agentId,
    threadId,
    runId,
    turn,
    card,
    by,
    decidedAt,
    cameBackAt,
    allowedAt,
    sentAt: sent,
    deviceId,
  } = work;
  const cases: SQL[] = [];
  const when = (why: CalledOff, is: SQL) =>
    cases.push(sql`when ${is} then ${why}::text`);
  const scopes: Scope[] = [`bot:${agentId}`, `thread:${threadId}`];
  for (const id of new Set([runId, turn, card]))
    if (id) scopes.push(`turn:${id}`);
  // What they said on the computer's card a card asks about itself (`goesOn` in `devices/store.ts`).
  // Going on with the one an approval was given for takes nothing of it back. Not every approval says which.
  if (about !== "speaking" && about !== "answered" && !work.noComputer)
    scopes.push(
      about !== "approved"
        ? `computer:${threadId}`
        : deviceId
          ? `left:${threadId}/${deviceId}`
          : `left:${threadId}`,
    );
  const keys = scopes.map((scope) => sql`${keyOf(tenantId, scope)}`);
  /** It would begin by itself: not a turn going on, nor a card that speaks. */
  const begins =
    about === "waiting" || about === "approved" || about === "answered";
  const arranged = by && begins ? arrangement(tenantId, by) : undefined;
  /*
   * Switched off since; or before the turn began, and off still. A colleague it was handed to begins later,
   * and so does a turn that waited for its conversation or for somebody who never came: nobody asked for it
   * again.
   */
  const offStill =
    about === "waiting" && !decidedAt && !allowedAt
      ? sql` or (mark.payload->>'again' is null and not ${arranged?.on ?? sql`true`}
          ${arranged?.began ? sql`and mark.finished_at >= ${arranged.began}` : sql``})`
      : sql``;
  // A pause that is still on is not among these: `paused` below.
  const pauseOver = cameBackAt
    ? sql`and not (mark.payload->>'why' = 'paused' and mark.finished_at < ${moment(cameBackAt)})`
    : sql``;
  // In the middle of the turn that sent it to them they may have been paused, and back at work by then.
  const sentSince =
    sent && !allowedAt
      ? sql`and not (mark.key = ${keyOf(tenantId, `bot:${agentId}`)} and mark.finished_at < ${moment(sent)})`
      : sql``;
  const sinceBack = cameBackAt
    ? sql` and mark.finished_at >= ${moment(cameBackAt)}`
    : sql``;
  // Going on with another computer takes back what was for the others, and approvals not pinned to one.
  const elsewhere = sql`mark.payload->>'deviceId' is null
    or mark.payload->>'deviceId' is distinct from ${deviceId ?? null}::text`;
  // Asked for as the turn after the stopped one began, which may have been while the stop was on its way.
  const next = sql`exists (select 1 from ${threadRuns} mine join ${threadRuns} stopped using (thread_id)
    where mine.id = ${runId ?? ""} and stopped.id = mark.payload->>'runId' and mine.created_at > stopped.created_at
      and date_trunc('milliseconds', mine.created_at) <= ${moment(marksSince)})`;
  const mark = sql`(${arranged?.tables ? sql`with recursive ${arranged.tables}` : sql``}
    select mark.payload->>'why' from ${workItems} mark
    where mark.tenant_id = ${tenantId} and mark.kind = ${TAKEN_BACK}
      -- Everybody's are in this table: by their keys, each a value or a whole query, or the index goes unused.
      and mark.key in (${sql.join(arranged ? [...keys, arranged.key] : keys, sql`, `)}) and (
      (mark.key in (${sql.join(keys, sql`, `)}) and mark.finished_at >= ${moment(marksSince)} and (${elsewhere})
        and not ${next} ${pauseOver} ${sentSince})
      ${
        arranged
          ? sql`or (mark.key = ${arranged.key} and (mark.finished_at >= ${moment(marksSince)}${offStill})${sinceBack})`
          : sql``
      })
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
   * Its own conversation's card is among the marks; these are where it was sent out from another one. 「暂不」
   * there is about it as well. What was allowed is refused instead ({@link movedOff}, {@link leftWhereAsked}):
   * nobody has that turn go on with a word of their own, so it does, and says what was not done or asks
   * again about the computer it is on now.
   */
  if (
    deviceId &&
    !work.noComputer &&
    (about === "waiting" || about === "running")
  ) {
    when(
      "declined",
      sql`exists (with recursive ${askedIn(tenantId, threadId)}
        select 1 from ${workItems} said
        where said.tenant_id = ${tenantId} and said.kind = ${TAKEN_BACK}
          and said.key in (select ${keyOf(tenantId, "computer:")}::text || thread_id
            from asked_in where thread_id <> ${threadId})
          and said.payload->>'why' = 'declined' and said.finished_at >= ${moment(marksSince)})`,
    );
    when(
      "moved",
      sql`exists (select 1 from ${choiceFor(tenantId, threadId)} choice
        where choice.device <> ${deviceId} and choice.at >= ${moment(marksSince)})`,
    );
  }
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
            -- Ended by this server and not by them: another employee's task then takes back nothing but itself.
            and ((event.kind = 'cancelled' and task.thread_ref = ${threadId}
                and (event.actor <> 'system' or task.executor_agent_id = ${agentId}))
              or (event.kind = 'reassigned' and event.detail->>'previousThreadRef' = ${threadId})))`,
  );
  if (by?.startsWith("run:") && UUID.test(by.slice(4)))
    when("run", runAborted(sql`id = ${by.slice(4)}::uuid`));
  // An older server's step of a crew's run: its conversation is that step's own (`pipeline/turn-channel.ts`).
  if (work.unsaid && threadId.startsWith("group-run-"))
    when(
      "run",
      runAborted(sql`tenant_id = ${tenantId} and steps @> jsonb_build_array(
        jsonb_build_object('runRef', ${threadId.slice("group-run-".length)}::text))`),
    );
  if (work.unsaid)
    when(
      "unsaid",
      sql`exists (select 1 from ${workItems} mark
        where mark.tenant_id = ${tenantId} and mark.kind = ${TAKEN_BACK} and mark.finished_at >= ${moment(marksSince)}
          and mark.payload->>'agentId' in (${agentId}, ${ANY_EMPLOYEE}))`,
    );
  if (begins) when("gone", deleted(agentId, threadId));
  const [answer] = await handle.execute<{ why: CalledOff | null }>(
    sql`select coalesce(${mark}, case ${sql.join(cases, sql` `)} end) as why`,
  );
  if (!answer) throw new Error("Whether the work was taken back is unknown.");
  return answer.why ?? undefined;
}
