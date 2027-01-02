/**
 * Whether something was done in a conversation lately, where nobody wrote down for which work: a person's
 * answer may be gone on from in a turn, and on a card, of its own (`approvals/question-resume.ts`), and one
 * typed in the open conversation is any next message there. Void work of which nothing better is known then
 * says that some of it may be done (`VOIDED_ACTION_REASONS.maybe`), and never only "ask for it again".
 */
import { type SQL, sql } from "drizzle-orm";
import { PRIVATE_SHARE_EFFECT } from "../proactive/private-share";

/**
 * An action of `owner` that was begun, or that they did themselves, in one of `threads` since `from`, by when
 * it was done or answered: it may have been asked for days before. Not leave to show something, which does
 * nothing by itself (`actionBecame`).
 *
 * `offset 0` keeps it a question asked once for each row it is about. Joined, it would work `from` and
 * `threads` out again for every action there ever was, in the transaction that lets somebody back in.
 */
export const actedInThreads = (
  owner: SQL | string,
  threads: SQL,
  from: SQL,
  until?: SQL,
): SQL<boolean> => {
  const at = sql`coalesce(act.consumed_at, act.decided_at, act.created_at)`;
  return sql<boolean>`exists (
  select 1 from approval_requests act
  where act.owner_user_id = ${owner}
    and (act.consumed_at is not null or act.decision = 'handled')
    and ${at} > ${from} ${until ? sql`and ${at} < ${until}` : sql``}
    and act.action->>'effect' is distinct from ${PRIVATE_SHARE_EFFECT}
    and act.action->>'threadId' in (${threads})
  offset 0)`;
};

/**
 * The conversations a card's work is, or was, done in: a card may name the channel, or none of them. And
 * those of the work it was handed on from: whoever asks for that again has all of it done again. Not a
 * crew's, whose card says it of all its steps (`voidPipelines`).
 */
export const threadsOfCard: SQL = sql`
  select place.thread_id from (
    select "tasks"."tenant_id", "tasks"."thread_ref", "tasks"."channel_ref", "tasks"."executor_agent_id"
    union all select up.tenant_id, up.thread_ref, up.channel_ref, up.executor_agent_id from tasks up
      where up.tenant_id = "tasks"."tenant_id" and up.id = "tasks"."parent_task_id" and up.source <> 'group_run'
  ) card (tenant_id, thread_ref, channel_ref, executor_agent_id), lateral (
    select card.thread_ref union all select card.channel_ref
    union all select talk.thread_id from intelligence_channel_mappings talk
      where talk.user_id = card.tenant_id and talk.channel_id = card.channel_ref
    union all select own.thread_id from group_bot_threads own
      where own.owner_user_id = card.tenant_id and own.channel_id = card.channel_ref
        and own.agent_id = coalesce(card.executor_agent_id, own.agent_id)
  ) place (thread_id)
  union all select moved.detail->>'previousThreadRef' from task_events moved
    where moved.tenant_id = "tasks"."tenant_id" and moved.task_id = "tasks"."id" and moved.kind = 'reassigned'`;

/** Since when there is work that is followed in the conversation of an external employee's turn, if any. */
export const followedSince: SQL = sql`(
    select min(card.created_at) from tasks card
    where card.tenant_id = "acp_turns"."tenant_id" and card.tracked
      and card.status in ('running', 'needs_action')
      and card.thread_ref = "acp_turns"."thread_id")`;

/**
 * The same of an external employee's turn that waits, as part of a statement about `acp_turns`: it may be a
 * later round of work that is followed since long before, which has done something already.
 */
export const actedNearTurn: SQL<boolean> = actedInThreads(
  sql`"acp_turns"."tenant_id"`,
  sql`"acp_turns"."thread_id"`,
  sql`least("acp_turns"."created_at", ${followedSince}) - interval '1 day'`,
);

/**
 * And in a group, only where work is followed: such a round may be one nobody there had asked for, and "say
 * it again" is then about the work itself. What a colleague asked for is theirs to say again.
 */
export const actedBeforeRound: SQL<boolean> = sql<boolean>`(${followedSince} is not null and ${actedNearTurn})`;

/**
 * From when on what was done in them may have been for a card. The turn it is about may have begun, and
 * acted, a while before the card was there, and an answer may have come days after its question. The card of
 * a routine's or a goal's run is there from the start: what an earlier run did says nothing of this one.
 */
export const sinceCard: SQL = sql`(case when not "tasks"."tracked" and "tasks"."source" in ('routine', 'responsibility') then "tasks"."created_at"
    else least("tasks"."created_at", (
      select min(asked.created_at) from work_items asked
      where asked.tenant_id = "tasks"."tenant_id" and asked.kind = 'person.question'
        and asked.finished_at > "tasks"."created_at" - interval '1 day'
        and asked.payload->>'threadId' in (${threadsOfCard}))) - interval '1 day' end)`;

/** `actedNearCard`, up to `until` where the card has been closed since: what was done later is other work. */
export const actedNearCardUntil = (until?: SQL): SQL<boolean> =>
  actedInThreads(sql`"tasks"."tenant_id"`, threadsOfCard, sinceCard, until);

/** The same of a card, as part of a statement about `tasks`. */
export const actedNearCard: SQL<boolean> = actedNearCardUntil();
