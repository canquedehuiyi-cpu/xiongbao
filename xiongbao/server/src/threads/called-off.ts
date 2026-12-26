import { and, eq, gte, isNotNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { botLifecycle, taskEvents, tasks } from "../db/schema";

/** Paused: the employee is. Ended: its task was cancelled, or somebody else has it now. */
export type CalledOff = "paused" | "ended";

/**
 * Whether the person took this work back after `since`, in a way that leaves no new turn in the
 * conversation: they paused the employee, cancelled the task, or gave it to another one.
 *
 * Stopping, declining a step and saying something else all end in the conversation itself, where whoever
 * goes on sees them. These three are pressed elsewhere (the employee's card, the board, WeChat), and the
 * conversation reads as if it were still waiting. So everything that starts again by itself when a
 * computer comes online asks this first: what waited for that computer (`devices/queue.ts`), and a card
 * about to speak for the person (`threads/last-turn.ts`).
 *
 * A pause counts for as long as it lasts, whenever it began. Whatever was waiting is given up when the
 * pause begins (`giveUpWaiting`), so that resuming the employee does not bring it back either.
 *
 * In the person's own frame. The caller's handle, so that it can be asked inside a transaction; it throws
 * when it cannot be answered, and nothing may start then.
 */
export async function calledOff(
  handle: Pick<Database, "select">,
  tenantId: string,
  work: { agentId: string; threadId: string },
  since: Date,
): Promise<CalledOff | undefined> {
  const [paused] = await handle
    .select({ agentId: botLifecycle.agentId })
    .from(botLifecycle)
    .where(
      and(
        eq(botLifecycle.ownerUserId, tenantId),
        eq(botLifecycle.agentId, work.agentId),
        isNotNull(botLifecycle.pausedAt),
      ),
    )
    .limit(1);
  if (paused) return "paused";
  const [ended] = await handle
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .leftJoin(
      tasks,
      and(
        eq(tasks.tenantId, taskEvents.tenantId),
        eq(tasks.id, taskEvents.taskId),
      ),
    )
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        gte(taskEvents.createdAt, since),
        or(
          and(
            eq(taskEvents.kind, "cancelled"),
            eq(tasks.threadRef, work.threadId),
          ),
          and(
            eq(taskEvents.kind, "reassigned"),
            sql`${taskEvents.detail}->>'previousThreadRef' = ${work.threadId}`,
          ),
        ),
      ),
    )
    .limit(1);
  return ended && "ended";
}
