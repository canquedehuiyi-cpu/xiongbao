/**
 * A few words saying what a conversation is about, since a channel's name is only its Bots' names.
 *
 * Not a headless turn: `run-turn.ts` takes the thread lock, which would refuse the person's own next
 * message with 409 for the lock's TTL. `getThreadMessages` takes no lock, so this reads and asks.
 *
 * Offer then claim, like `work/culler.ts`. The offer is derived from the table rather than from an
 * event, so a missed sweep costs two seconds where a missed event would cost the name entirely.
 *
 * WHOSE CONVERSATION THIS IS comes from the channel's own row (G01). "Which conversations have no
 * name" is asked as the platform, which sees every tenant's; each one is then offered from its own
 * tenant, so the queue row carries it, and named inside that tenant's frame: the read of the thread,
 * the title written and the event announced are all that person's. A channel or a queue row stamped
 * as nobody's (`system`, `platform`) is never named, and neither is one whose thread belongs to
 * somebody other than the tenant it is filed under.
 */
import { readFiring } from "@xiongbao/shared/routine-firing";
import { and, asc, eq, isNull, notExists, notInArray, sql } from "drizzle-orm";
import { allowedChannelMemberIds } from "../auth/org-groups";
import type { Database } from "../db/client";
import {
  channelMemberships,
  channels,
  intelligenceChannelMappings,
  workItems,
} from "../db/schema";
import { NOBODY_TENANTS } from "../db/schema/tenant";
import { consentDue, consentGiven } from "../legal/gate";
import { isAccessRevoked } from "../tenant/access";
import {
  assertPersonTenant,
  isPersonTenant,
  runAsTenant,
  TenantContextError,
} from "../tenant/context";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../work/queue";
import { CHANNEL_ACTIVITY_TOPIC, type ChannelActivityEvent } from "./events";
import { MAX_TITLE_GRAPHEMES, oneLine, plainLine } from "./text";

export const CHANNEL_SUMMARY_KIND = "channel.summary";

/** The skip reason for work that names no person it could be done for. */
export const SUMMARY_TENANT_UNRESOLVED = "no trusted tenant";

/**
 * More words than a sidebar title holds. An answer this long is the model replying to the
 * conversation, not naming it, and is not written as its name.
 */
const MAX_TITLE_WORDS = 8;

/** How much of the opening exchange the model is shown. Enough to see the topic, not the whole run. */
const MAX_EXCERPT_GRAPHEMES = 600;

/** A seam, so a test drives every path with no key and no network. Null means nothing worth writing. */
export type ChannelTitler = (excerpt: string) => Promise<string | null>;

/** The one method of the Intelligence client this file uses. Narrowed for the same reason. */
export type ThreadTranscript = {
  getThreadMessages(params: { threadId: string; userId: string }): Promise<{
    messages: { role: string; content?: unknown }[];
  }>;
};

export type ChannelSummaryOptions = {
  database: Database;
  queue: WorkQueue;
  transcript: ThreadTranscript;
  title: ChannelTitler;
  /** Who this replica is, for the lease. */
  owner: string;
  leaseMs?: number;
  maxAttempts?: number;
  /** How many channels one pass will offer, and how many it will claim. */
  limit?: number;
};

export type SummaryReport = {
  considered: number;
  written: string[];
  skipped: { channelId: string; reason: string }[];
};

/**
 * Offer every conversation that has been spoken in and has no name yet.
 *
 * `channels_awaiting_summary_idx` keeps this off a full scan; `offer` is idempotent on (kind, key),
 * so every replica and every later pass collapse onto one row.
 */
export async function offerChannelsAwaitingSummary(
  options: Pick<ChannelSummaryOptions, "database" | "queue" | "limit">,
): Promise<{ offered: string[] }> {
  // A question about every tenant's conversations, so asked as the platform rather than as `system`,
  // which would see only the platform's own and leave every person's unnamed.
  const rows = await runAsTenant("platform", () =>
    options.database
      .select({ id: channels.id, tenantId: channels.tenantId })
      .from(channels)
      .where(
        and(
          isNull(channels.summary),
          // A conversation its owner named needs no name from the model. Cleared, it is offered again.
          isNull(channels.title),
          isNull(channels.deletedAt),
          // Nobody's conversation has nobody to name it for, and must not take a place below.
          notInArray(channels.tenantId, [...NOBODY_TENANTS]),
          // Naming asks the model, which nothing does for somebody who has yet to agree to the terms.
          consentGiven(channels.tenantId),
          sql`${channels.lastMessageAt} is not null`,
          /*
           * Not one the queue already holds a row for, pending or settled.
           *
           * Offering it again changes nothing, but it takes one of the `limit` places. A conversation
           * this cannot name keeps no summary and so never leaves the set above, and enough of them
           * ahead of a new conversation left the new one unoffered on every pass. Once its settled row
           * is forgotten it is offered again, as before.
           */
          notExists(
            options.database
              .select({ key: workItems.key })
              .from(workItems)
              .where(
                and(
                  eq(workItems.kind, CHANNEL_SUMMARY_KIND),
                  eq(workItems.key, channels.id),
                ),
              ),
          ),
        ),
      )
      .limit(options.limit ?? 20),
  );

  const offered: string[] = [];
  for (const row of rows) {
    // Filtered above already; checked again because this is the line that decides the frame.
    if (!isPersonTenant(row.tenantId)) continue;
    // Offered from the channel's own tenant, so the queue row is stamped as that person's work.
    await runAsTenant(row.tenantId, () =>
      options.queue.offer({
        kind: CHANNEL_SUMMARY_KIND,
        key: row.id,
        payload: { channelId: row.id },
      }),
    );
    offered.push(row.id);
  }
  return { offered };
}

/** Name what this replica can claim. The lease is renewed per item: a model call is not instant. */
export async function summariseClaimedChannels(
  options: ChannelSummaryOptions,
): Promise<SummaryReport> {
  const leaseMs = options.leaseMs ?? 60_000;
  const claimed = await options.queue.claim({
    kind: CHANNEL_SUMMARY_KIND,
    owner: options.owner,
    leaseMs,
    limit: options.limit ?? 5,
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
  });

  const report: SummaryReport = {
    considered: claimed.length,
    written: [],
    skipped: [],
  };

  for (const item of claimed) {
    const channelId = String(item.payload.channelId ?? item.key);
    if (
      !(await options.queue.renew({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
        leaseMs,
      }))
    ) {
      report.skipped.push({
        channelId,
        reason: "the lease went to another replica",
      });
      continue;
    }

    /*
     * The tenant stamped on the claimed row is whose work this is; the payload never says. A row
     * stamped as nobody's is finished, not retried: nothing about it changes on the next pass.
     */
    let tenant: string;
    try {
      tenant = assertPersonTenant(item.tenantId);
    } catch (error) {
      if (!(error instanceof TenantContextError)) throw error;
      await dropUntrusted(options, item.key, "row");
      report.skipped.push({ channelId, reason: SUMMARY_TENANT_UNRESOLVED });
      continue;
    }

    try {
      const attempt = await runAsTenant(tenant, () =>
        summariseOne(options, channelId, tenant),
      );
      if (attempt === "not yet") {
        // Put back, not finished: Intelligence has not persisted the message yet.
        await options.queue.release({
          kind: CHANNEL_SUMMARY_KIND,
          key: item.key,
          owner: options.owner,
          delayMs: 15_000,
          reason: "the conversation is not readable yet",
        });
        report.skipped.push({ channelId, reason: "not readable yet" });
        continue;
      }
      if (attempt === SUMMARY_TENANT_UNRESOLVED) {
        // The row named a person, but the conversation is not theirs: dropped with the same trace.
        await dropUntrusted(options, item.key, "channel");
        report.skipped.push({ channelId, reason: attempt });
        continue;
      }
      await options.queue.finish({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
      });
      if (attempt === "written") report.written.push(channelId);
      else report.skipped.push({ channelId, reason: attempt });
    } catch (error) {
      // Released and pushed out: a model that just refused will refuse again, and nothing is broken meanwhile.
      const reason =
        error instanceof Error ? error.message : "could not be summarised";
      await options.queue.release({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
        delayMs: 60_000,
        reason,
      });
      // Said out loud when it gives up, because at the cap this loop simply never sees the channel
      // again and every pass afterwards looks clean.
      if (item.attempts >= (options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) {
        console.warn(
          JSON.stringify({
            type: "channel-summary-gave-up",
            channelId,
            attempts: item.attempts,
            reason,
          }),
        );
      }
      report.skipped.push({ channelId, reason });
    }
  }

  return report;
}

/**
 * Finish work that names no person it could be done for, and leave the reason on the row.
 *
 * `finish` takes no reason, so the reason is written first, as the platform and only while this
 * replica still holds the lease: a dropped row is then a fact somebody can find in the queue (until
 * `forgetSettledSummaries` purges it) rather than a silence. Nothing is written in any person's
 * frame, because the whole point is that this work has no trustworthy person.
 */
async function dropUntrusted(
  options: ChannelSummaryOptions,
  key: string,
  mismatch: "row" | "channel",
): Promise<void> {
  await runAsTenant("platform", () =>
    options.database
      .update(workItems)
      .set({ lastError: SUMMARY_TENANT_UNRESOLVED, updatedAt: sql`now()` })
      .where(
        and(
          eq(workItems.kind, CHANNEL_SUMMARY_KIND),
          eq(workItems.key, key),
          eq(workItems.claimedBy, options.owner),
          isNull(workItems.finishedAt),
        ),
      ),
  );
  await options.queue.finish({
    kind: CHANNEL_SUMMARY_KIND,
    key,
    owner: options.owner,
  });
  console.warn(
    JSON.stringify({
      type: "channel-summary-untrusted-tenant",
      key,
      mismatch,
    }),
  );
}

/**
 * Three words, not a boolean, so `"not yet"` is told apart from the rest: a conversation offered the
 * instant somebody speaks may have no message in Intelligence yet, and finishing it never names it.
 */
type Attempt =
  | "written"
  | "not yet"
  | "nothing to name it with"
  | typeof SUMMARY_TENANT_UNRESOLVED;

async function summariseOne(
  options: ChannelSummaryOptions,
  channelId: string,
  tenant: string,
): Promise<Attempt> {
  /*
   * A queue key is not a foreign key, so work outlives its channel. Gone is final, not not-yet.
   * Read in the work's own tenant, so another person's conversation reads as gone from here.
   */
  const [existing] = await options.database
    .select({ deletedAt: channels.deletedAt, tenantId: channels.tenantId })
    .from(channels)
    .where(eq(channels.id, channelId));
  if (!existing || existing.deletedAt !== null)
    return "nothing to name it with";
  // A `system` channel is still visible from a person's frame. It is not theirs to name.
  if (existing.tenantId !== tenant) return SUMMARY_TENANT_UNRESOLVED;

  /*
   * Threads are per person, so the one read must be chosen: the earliest member opened it. Only the
   * tenant's own person: a thread is private to whoever holds it, and work filed under one tenant
   * never reads another's.
   */
  const [owner] = await options.database
    .select({
      userId: channelMemberships.userId,
      threadId: intelligenceChannelMappings.threadId,
    })
    .from(channelMemberships)
    .innerJoin(
      intelligenceChannelMappings,
      and(
        eq(intelligenceChannelMappings.channelId, channelMemberships.channelId),
        eq(intelligenceChannelMappings.userId, channelMemberships.userId),
      ),
    )
    .where(
      and(
        eq(channelMemberships.channelId, channelId),
        eq(channelMemberships.userId, tenant),
      ),
    )
    .orderBy(asc(channelMemberships.createdAt), asc(channelMemberships.userId))
    .limit(1);

  // No member holds a thread for this channel yet, so there is nothing to read — yet.
  if (!owner) return "not yet";

  const excerpt = await openingOf(options.transcript, owner);
  if (!excerpt) return "not yet";

  // 停用了的人的对话不再花模型起名。没有名字的过一阵会再排上，恢复以后就有了。
  // 还没同意协议的人也一样。
  if (
    (await isAccessRevoked(options.database, tenant)) ||
    (await consentDue(tenant))
  )
    return "nothing to name it with";

  // Final, unlike the two above: no key or nothing usable does not change a minute later.
  const answer = await options.title(excerpt);
  if (!answer) return "nothing to name it with";

  const title = titleFrom(answer);
  if (!title) return "nothing to name it with";

  return await options.database.transaction<Attempt>(
    async (transaction) => {
      // Conditional, not check-then-write: a second replica changes no rows and announces nothing.
      const applied = await transaction
        .update(channels)
        .set({ summary: title, summaryAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(channels.id, channelId),
            isNull(channels.summary),
            /*
             * Renamed while the model worked: the person's name stands, and announcing the summary
             * would put the model's words on every member's row in its place until they reload.
             */
            isNull(channels.title),
            isNull(channels.deletedAt),
          ),
        )
        .returning({ id: channels.id });
      if (applied.length === 0) {
        // Another writer's title stands, and so does a name the person gave it, but a conversation
        // deleted while the model worked is gone. All settle the queue item; only a surviving
        // conversation counts as named.
        const [remaining] = await transaction
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.id, channelId), isNull(channels.deletedAt)))
          .limit(1);
        return remaining ? "written" : "nothing to name it with";
      }

      const memberIds = await allowedChannelMemberIds(transaction, channelId);

      // Announced inside the transaction, so it is delivered on commit and a write that rolls back
      // is never announced — the rule every other writer in this area follows.
      const event: ChannelActivityEvent = {
        channelId,
        memberIds,
        lastMessage: null,
        lastMessageAt: null,
        lastMessageAgentId: null,
        summary: title,
      };
      await transaction.execute(
        sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(event)})`,
      );
      return "written";
    },
    { isolationLevel: "read committed" },
  );
}

/* The opening exchange only: a conversation that wandered is still filed under what it opened for. */
async function openingOf(
  transcript: ThreadTranscript,
  owner: { threadId: string; userId: string },
): Promise<string | null> {
  let history: Awaited<ReturnType<ThreadTranscript["getThreadMessages"]>>;
  try {
    history = await transcript.getThreadMessages({
      threadId: owner.threadId,
      userId: owner.userId,
    });
  } catch (error) {
    // A channel holds its thread id from the moment it is created; Intelligence creates the thread
    // only when the first run starts. A sweep on any replica can get there first and be told 404,
    // which is the same "not yet" as an empty history. Duck-typed as in thread-status.ts.
    if ((error as { status?: unknown } | null)?.status === 404) return null;
    throw error;
  }
  const question = history.messages.find((message) => message.role === "user");
  if (!question) return null;
  const answer = history.messages.find(
    (message) => message.role === "assistant",
  );

  const rawAsked = textOf(question.content);
  if (!rawAsked) return null;
  // A channel a routine opened has the firing frame wrapped around its first message, not a
  // person's words. Unwrapped before it can become the title, same as the transcript unwraps it
  // before it can become what a person reads.
  const asked = readFiring(rawAsked) ?? rawAsked;
  const replied = answer ? textOf(answer.content) : "";

  return oneLine(
    replied ? `Asked: ${asked}\nAnswered: ${replied}` : `Asked: ${asked}`,
    MAX_EXCERPT_GRAPHEMES,
  );
}

/* `content` is a string or an array of parts; anything else is no text, not `[object Object]`. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join(" ")
    .trim();
}

/**
 * The model's answer as a sidebar title, or null when it is not one.
 *
 * Plain, because the model writes Markdown as readily as a Bot does, and the roster draws text, not
 * Markdown. Refused when it runs to more than a title's words: that is the model answering the
 * conversation, a status report in the format the person asked the Bot for, say, and written as the
 * name it would stay the name. Refused, the conversation keeps its opening.
 */
function titleFrom(answer: string): string | null {
  const title = plainLine(stripWrappingQuotes(answer), MAX_TITLE_GRAPHEMES);
  if (!title || title.split(" ").length > MAX_TITLE_WORDS) return null;
  return title;
}

/* Only a matched pair wrapping the whole answer: a title containing a quote keeps it. */
function stripWrappingQuotes(text: string): string {
  const trimmed = text.trim();
  const pairs: [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["\u201c", "\u201d"],
    ["\u00ab", "\u00bb"],
  ];
  for (const [open, close] of pairs) {
    if (
      trimmed.length > 1 &&
      trimmed.startsWith(open) &&
      trimmed.endsWith(close)
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/* Finished rows kept an hour, given-up rows a day. That day IS the backoff before a fresh offer. */
export async function forgetSettledSummaries(
  options: Pick<ChannelSummaryOptions, "queue" | "maxAttempts">,
): Promise<number> {
  return await options.queue.purge({
    kind: CHANNEL_SUMMARY_KIND,
    olderThanMs: 24 * 60 * 60 * 1_000,
    finishedOlderThanMs: 60 * 60 * 1_000,
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
  });
}
