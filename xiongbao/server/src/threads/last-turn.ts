import { and, desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { threadRuns } from "../db/schema";
import { runAsTenant } from "../tenant/context";

/**
 * Whether the turn a page watched end is still the last one of its conversation. Asked just before a card
 * goes on with its task by itself, as the person: a page cannot see what another window has just said, nor
 * a routine that has just begun there, and speaking then would take a word that is theirs.
 */
export type WatchedTurn = { threadId: string; runId: string };

/** An id a page sent: a short text Postgres can keep, which a NUL or half a surrogate pair is not. */
export const idIn = (said: unknown): string | undefined =>
  typeof said === "string" &&
  said.length > 0 &&
  said.length <= 200 &&
  !said.includes("\0") &&
  said.isWellFormed()
    ? said
    : undefined;

/** Whether nothing of this person's has run in the conversation since that run, in any window. */
export async function isNewestRun(
  database: Pick<Database, "select">,
  tenantId: string,
  { threadId, runId }: WatchedTurn,
): Promise<boolean> {
  const [newest] = await database
    .select({ id: threadRuns.id })
    .from(threadRuns)
    .where(
      and(eq(threadRuns.tenantId, tenantId), eq(threadRuns.threadId, threadId)),
    )
    .orderBy(desc(threadRuns.createdAt))
    .limit(1);
  return newest?.id === runId;
}

/** `GET /api/threads/:threadId/last-turn?runId=`: `{ last }`, and false for a turn that is not theirs. */
export function createLastTurnRoutes(
  database: Database,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /** The last turn this server took in for a conversation, one that has not written anything yet included. */
  lastTurnOf: (threadId: string) => string | undefined = () => undefined,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.get("/:threadId/last-turn", requireUser, async (context) => {
    const threadId = idIn(context.req.param("threadId"));
    const runId = idIn(context.req.query("runId"));
    if (!threadId || !runId)
      return context.json({ error: "请求内容不正确。" }, 400);
    const taken = lastTurnOf(threadId);
    const { id: tenantId } = context.var.actor;
    return context.json({
      last:
        (taken === undefined || taken === runId) &&
        (await runAsTenant(tenantId, () =>
          isNewestRun(database, tenantId, { threadId, runId }),
        )),
    });
  });
  return routes;
}
