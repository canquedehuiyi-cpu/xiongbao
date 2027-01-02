import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { workItems } from "../db/schema";
import { HANDOFF_KIND, type HandoffEnvelope, handoffRunId } from "./handoff";

/**
 * The hop `runRef` was a try of, and which one it was (`nth`, from 1). Its row is gone in a day. `open`: also
 * one that is not over yet.
 */
export const hopOf = async (
  database: Pick<Database, "select">,
  tenantId: string,
  toBotId: string,
  runRef: string,
  { open = false }: { open?: boolean } = {},
) =>
  (
    await database
      .select({
        key: workItems.key,
        attempts: workItems.attempts,
        payload: workItems.payload,
      })
      .from(workItems)
      .where(
        and(
          eq(workItems.tenantId, tenantId),
          eq(workItems.kind, HANDOFF_KIND),
          ...(open ? [] : [isNotNull(workItems.finishedAt)]),
          sql`${workItems.payload}->>'toBotId' = ${toBotId}`,
        ),
      )
  )
    .map(({ key, attempts, payload }) => ({
      key,
      payload,
      nth:
        1 +
        Array.from({ length: attempts }, (_, before) =>
          handoffRunId(key, before + 1),
        ).indexOf(runRef),
    }))
    .find(({ nth }) => nth > 0);

/**
 * What the one that handed the work over (`runRef`: the run of its try) asked for, in its own words. Its card has
 * the first 200 characters of the task, and nothing of what bounds it. Null: no hop has that run any more.
 */
export const askedForIn = async (
  database: Pick<Database, "select">,
  tenantId: string,
  toBotId: string,
  runRef: string,
): Promise<string | null> => {
  const hop = await hopOf(database, tenantId, toBotId, runRef, { open: true });
  if (!hop) return null;
  const { task, constraints, expecting } = hop.payload as HandoffEnvelope;
  return [
    task,
    ...(constraints ? [`要求：${constraints}`] : []),
    ...(expecting ? [`要交的结果：${expecting}`] : []),
  ].join("\n");
};
