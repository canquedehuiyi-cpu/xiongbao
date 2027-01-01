import { and, desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { threadRuns } from "../db/schema";
import { runAsTenant } from "../tenant/context";
import { calledOff } from "./called-off";

/**
 * Whether the turn a page watched end is still where its conversation stands. Asked just before a card
 * goes on with its task as the person, who pressed on it a while ago: a page cannot see what another
 * window has just said, nor a routine that has just begun there, nor that they have paused the employee
 * or taken the task back since, and speaking then would take a word that is theirs.
 */
export type WatchedTurn = { threadId: string; runId: string };

/** How late a press of 「停止」 is still heard: a page cut off from here says it again until it gets through. */
const STOP_HEARD_FOR_MS = 24 * 60 * 60_000;

/** An id a page sent: a short text Postgres can keep, which a NUL or half a surrogate pair is not. */
export const idIn = (said: unknown): string | undefined =>
  typeof said === "string" &&
  said.length > 0 &&
  said.length <= 200 &&
  !said.includes("\0") &&
  said.isWellFormed()
    ? said
    : undefined;

/**
 * Whether nothing of this person's has run in the conversation since that run, in any window, and what it
 * was about is still theirs to go on with ({@link calledOff}). `pressedAt` is when they pressed on the
 * card that asks, where that is known: an employee they paused after the turn and resumed before the press
 * is one they want to go on, one they paused after it is not, resumed or not.
 */
export async function stillStands(
  database: Pick<Database, "select" | "execute">,
  tenantId: string,
  { threadId, runId }: WatchedTurn,
  pressedAt?: string,
): Promise<boolean> {
  const [newest] = await database
    .select({
      id: threadRuns.id,
      agentId: threadRuns.agentId,
      startedAt: threadRuns.createdAt,
    })
    .from(threadRuns)
    .where(
      and(eq(threadRuns.tenantId, tenantId), eq(threadRuns.threadId, threadId)),
    )
    .orderBy(desc(threadRuns.createdAt))
    .limit(1);
  return (
    newest?.id === runId &&
    !(await calledOff(
      database,
      tenantId,
      { agentId: newest.agentId, threadId },
      newest.startedAt,
      "speaking",
      pressedAt,
    ))
  );
}

/**
 * `GET /api/threads/:threadId/last-turn?runId=`: `{ last }`, whether the conversation still stands where
 * that turn left it ({@link stillStands}); false for a turn that is not theirs.
 */
export function createLastTurnRoutes(
  database: Database,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /** The last turn this server took in for a conversation, one that has not written anything yet included. */
  lastTurnOf: (threadId: string) => string | undefined = () => undefined,
  /** Give up what still waits for a computer in the conversation the person stopped. */
  giveUp: (
    tenantId: string,
    stopped: { threadId: string; ago?: number; runId?: string },
  ) => Promise<void> = async () => undefined,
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
          stillStands(database, tenantId, { threadId, runId }),
        )),
    });
  });
  /*
   * The person pressed 「停止」. Said by the page and not read off the run's own stop: a page also stops a
   * run that is to wait for an approval, and what waits beside it is not given up for that. It says how
   * long ago (`ago`, in milliseconds), and which turn it was on where it ran that itself (`runId`), so that
   * this, late or sent again, does not take back what they asked for next.
   */
  routes.post("/:threadId/stopped", requireUser, async (context) => {
    const threadId = idIn(context.req.param("threadId"));
    if (!threadId) return context.json({ error: "请求内容不正确。" }, 400);
    const said = await context.req.json().catch(() => null);
    const ago = Math.max(Number(said?.ago) || 0, 0);
    const runId = idIn(said?.runId);
    if (ago <= STOP_HEARD_FOR_MS)
      await giveUp(context.var.actor.id, {
        threadId,
        ago,
        ...(runId ? { runId } : {}),
      });
    return context.body(null, 204);
  });
  return routes;
}
