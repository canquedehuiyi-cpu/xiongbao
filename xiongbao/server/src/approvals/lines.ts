import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { workItems } from "../db/schema/work";
import { runAsTenant } from "../tenant/context";
import { DEFAULT_MAX_ATTEMPTS } from "../work/queue";
import { OWN_COMPUTER_TOOLS } from "./policy";
import type { ApprovalAction } from "./types";

/**
 * WHAT CARRIES A PERSON'S DECISION OR ANSWER ON, AND WHAT IT WAITS BEHIND.
 *
 * A decision (`resume-sweep.ts`) and an answer to a Bot's question (`person-response-sweep.ts`) each
 * start a turn in the conversation that asked, so the two kinds stand in one line per conversation:
 * the later one would otherwise find the conversation busy, and an answer has one try. A decision
 * about something on a computer also stands in that person's computer's line: two turns there at once
 * end each other's desktop session, and a command that waits a minute behind another is given up.
 */
const ATTEMPTS = {
  "approval.resume": DEFAULT_MAX_ATTEMPTS,
  "person.response": 1,
};

/** How the two loops claim. */
export const claimInLine = (kind: keyof typeof ATTEMPTS) => ({
  kind,
  maxAttempts: ATTEMPTS[kind],
  oneAtATimeBy: ["threadId", "computer"],
  inLineWith: ATTEMPTS,
});

/** The lines a decision stands in, kept in its work item's payload. */
export const linesOf = (
  owner: string,
  action: Pick<ApprovalAction, "threadId" | "toolRef">,
) => ({
  threadId: action.threadId,
  ...(OWN_COMPUTER_TOOLS.test(action.toolRef) ? { computer: owner } : {}),
});

/**
 * Work left by the version before 0.2.29 names no line, so an upgrade with several of one
 * conversation waiting would start them together. Named here, once, before the loops start.
 */
export async function nameLines(database: Database): Promise<void> {
  const unnamed = (kind: keyof typeof ATTEMPTS) =>
    and(
      eq(workItems.kind, kind),
      isNull(workItems.finishedAt),
      sql`not (${workItems.payload} ? 'threadId')`,
    );
  await runAsTenant("platform", async () => {
    await database
      .update(workItems)
      .set({
        payload: sql`${workItems.payload} || jsonb_build_object('threadId', ${workItems.payload}->'question'->'threadId')`,
      })
      .where(
        and(
          unnamed("person.response"),
          sql`${workItems.payload}->'question' ? 'threadId'`,
        ),
      );
    await database.execute(sql`
      update "work_items"
      set "payload" = "work_items"."payload"
        || jsonb_build_object('threadId', "asked"."action"->'threadId')
        || case when "asked"."action"->>'toolRef' ~ ${OWN_COMPUTER_TOOLS.source}
          then jsonb_build_object('computer', "work_items"."payload"->'ownerUserId')
          else '{}'::jsonb end
      from "approval_requests" as "asked"
      where ${unnamed("approval.resume")}
        and "asked"."owner_user_id" = "work_items"."payload"->>'ownerUserId'
        and "asked"."id" = "work_items"."payload"->>'approvalId'
        and "asked"."action" ? 'threadId'
    `);
  });
}
