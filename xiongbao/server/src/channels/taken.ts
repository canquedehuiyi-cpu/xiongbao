import { and, eq, inArray } from "drizzle-orm";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AgentActor } from "../agents/profile-types";
import { type PersonQuestion, questionAnswerId } from "../approvals/questions";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import {
  attachments,
  groupMessages,
  threadRuns,
  workItems,
} from "../db/schema";
import { isUuidShaped } from "./attachments";
import { CHANNEL_DISPATCH_KIND, dispatchRunId } from "./dispatch";

/**
 * Whether what a person sent from a page ever got here.
 *
 * A page keeps each message it sends until it hears back (`app/src/lib/channels/unsent.ts`). When the
 * account is disconnected or the network goes in between, the page cannot tell a message nobody took
 * from one a coworker is already working on, and sending the second kind again does the work twice. So
 * before it offers to send one again it asks here.
 *
 * Only ever read: nothing is sent, started or changed by asking.
 */
export type Taken = {
  /** A turn is going on in the conversation, so what became of a message is not known yet. */
  running: boolean;
  /** Of the ids asked about, those that reached a coworker, or were put on record for one. */
  taken: string[];
  /**
   * A turn of about that time left no record of what it was given (the server went down in its first
   * moments): whether it was this message's cannot be told.
   */
  unclear: boolean;
  /**
   * Of the ids asked about, those that are here with a turn being got ready, or just begun: not on record
   * yet, and not to be sent again.
   */
  arriving: string[];
  /** Of the files asked about, those that are not there any more. */
  gone: string[];
};

const askedSchema = z.strictObject({
  ids: z.array(z.string().min(1).max(200)).max(100),
  /** When the oldest of them was sent, by the page's clock. */
  since: z.number().int().nonnegative(),
  files: z.array(z.string().min(1).max(200)).max(200).optional(),
});

/** The questions an answer stored under `id` may be the answer to: see `questionAnswerId`. */
function answeredQuestions(id: string): string[] {
  const prefix = questionAnswerId("");
  if (!id.startsWith(prefix)) return [];
  const key = id.slice(prefix.length);
  // Answered again after it was given back: one more part behind the question's own id.
  const again = key.lastIndexOf(":");
  return again > 0 ? [key, key.slice(0, again)] : [key];
}

/** What a runner answers about one thread (`PostgresAgentRunner.tookMessages`). */
export type ThreadTook = (
  threadId: string,
  ids: readonly string[],
  since: number,
) => Promise<Pick<Taken, "running" | "taken" | "unclear" | "arriving">>;

export function createTakenCheck(deps: {
  database: Database;
  channel(
    actor: AgentActor,
    channelId: string,
  ): Promise<{ id: string; threadId: string } | null>;
  took: ThreadTook;
}) {
  const { database } = deps;
  return async (
    actor: AgentActor,
    channelId: string,
    asked: z.infer<typeof askedSchema>,
  ): Promise<Taken | null> => {
    const channel = await deps.channel(actor, channelId);
    if (!channel) return null;
    const ids = [...new Set(asked.ids)];
    const files = [...new Set(asked.files ?? [])];
    const turn = await deps.took(channel.threadId, ids, asked.since);
    const taken = new Set(turn.taken);
    if (ids.length > 0) {
      // Handed to another coworker with `@`: queued under an id made of this one.
      const dispatched = new Map(
        ids.map((id) => [dispatchRunId(actor.id, channel.id, id), id]),
      );
      const runs = [...dispatched.keys()];
      // An answer to a question of this conversation, waiting for its turn to be carried on.
      const questions = ids.flatMap(answeredQuestions);
      const [queued, ran, said, answered] = await Promise.all([
        database
          .select({ id: workItems.key })
          .from(workItems)
          .where(
            and(
              eq(workItems.kind, CHANNEL_DISPATCH_KIND),
              inArray(workItems.key, runs),
            ),
          ),
        database
          .select({ id: threadRuns.id })
          .from(threadRuns)
          .where(inArray(threadRuns.id, runs)),
        database
          .select({ id: groupMessages.id })
          .from(groupMessages)
          .where(
            and(
              inArray(groupMessages.id, ids),
              eq(groupMessages.ownerUserId, actor.id),
              eq(groupMessages.channelId, channel.id),
            ),
          ),
        questions.length === 0
          ? []
          : database
              .select({ key: workItems.key, payload: workItems.payload })
              .from(workItems)
              .where(
                and(
                  eq(workItems.kind, "person.response"),
                  inArray(workItems.key, questions),
                ),
              ),
      ]);
      for (const { id } of [...queued, ...ran]) {
        const asId = dispatched.get(id);
        if (asId) taken.add(asId);
      }
      for (const { id } of said) taken.add(id);
      for (const { key, payload } of answered) {
        const answer = payload as {
          ownerUserId?: string;
          threadId?: string;
          question?: PersonQuestion;
        };
        const id = questionAnswerId(key, answer.question);
        if (
          answer.ownerUserId === actor.id &&
          answer.threadId === channel.threadId &&
          ids.includes(id)
        )
          taken.add(id);
      }
    }
    const known = files.filter(isUuidShaped);
    const there = new Set(
      known.length === 0
        ? []
        : (
            await database
              .select({ id: attachments.id })
              .from(attachments)
              .where(
                and(
                  inArray(attachments.id, known),
                  eq(attachments.uploadedBy, actor.id),
                  eq(attachments.channelId, channel.id),
                ),
              )
          ).map(({ id }) => id),
    );
    return {
      running: turn.running,
      unclear: turn.unclear,
      taken: ids.filter((id) => taken.has(id)),
      arriving: turn.arriving.filter((id) => !taken.has(id)),
      gone: files.filter((id) => !there.has(id)),
    };
  };
}

const DEFAULT_TAKEN_LIMIT = 60;
const DEFAULT_TAKEN_WINDOW_MS = 60_000;
const MAX_TRACKED_ACTORS = 1_000;

export type TakenRateLimit = {
  /** Max requests allowed per actor within one sliding window. */
  max?: number;
  /** Window duration in milliseconds. */
  windowMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
};

function createTakenLimiter(options: TakenRateLimit = {}) {
  const max = options.max ?? DEFAULT_TAKEN_LIMIT;
  const windowMs = options.windowMs ?? DEFAULT_TAKEN_WINDOW_MS;
  const now = options.now ?? Date.now;
  const seen = new Map<string, number[]>();

  return (
    actorId: string,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number } => {
    const at = now();
    const cutoff = at - windowMs;
    if (seen.size > MAX_TRACKED_ACTORS) {
      for (const [id, stamps] of seen) {
        const recent = stamps.filter((stamp) => stamp > cutoff);
        if (recent.length === 0) seen.delete(id);
        else seen.set(id, recent);
      }
    }
    const existing = seen.get(actorId);
    const recent = existing ? existing.filter((stamp) => stamp > cutoff) : [];
    if (recent.length >= max) {
      seen.set(actorId, recent);
      const oldest = recent[0] ?? at;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((oldest + windowMs - at) / 1000),
        ),
      };
    }
    recent.push(at);
    seen.set(actorId, recent);
    return { allowed: true };
  };
}

const missing = (context: Context) =>
  context.json({ error: "Couldn't find that conversation." }, 404);

/** `POST /api/channels/:channelId/taken` `{ids, since, files?}`: see {@link Taken}. */
export function createTakenRoutes(
  check: ReturnType<typeof createTakenCheck>,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  rateLimit?: TakenRateLimit,
) {
  const take = createTakenLimiter(rateLimit);
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.post("/:channelId/taken", requireUser, async (context) => {
    const quota = take(context.var.actor.id);
    if (!quota.allowed) {
      context.header("Retry-After", String(quota.retryAfterSeconds));
      return context.json({ error: "核对过于频繁，请稍后再试。" }, 429);
    }
    const parsed = askedSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success)
      return context.json({ error: "请求内容不正确。" }, 400);
    const answer = await check(
      context.var.actor,
      context.req.param("channelId"),
      parsed.data,
    );
    return answer ? context.json(answer) : missing(context);
  });
  return routes;
}
