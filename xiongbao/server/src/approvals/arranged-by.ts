import { and, eq, sql } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/waker-executor";
import type { Database } from "../db/client";
import {
  approvalRequests,
  automationFirings,
  automations,
  routines,
} from "../db/schema";

/**
 * 要这次批准的那件活（例行任务、自动任务）是不是凭原来的登录安排的。是的话，批准后接着跑的那一轮也算它的：熊宝账号
 * 断开，它照样跑完。看不出的答 undefined。在这个人自己的帧里调。
 */
export async function arrangedWithOwn(
  database: Database,
  ownerUserId: string,
  approvalId: string,
): Promise<"own" | undefined> {
  const [request] = await database
    .select({
      initiator: sql<AuditInitiator | null>`${approvalRequests.action}->'continuation'->'initiator'`,
    })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, approvalId),
        eq(approvalRequests.ownerUserId, ownerUserId),
      ),
    )
    .limit(1);
  const asked = request?.initiator;
  const initiator = asked?.kind === "handoff" ? asked.origin : asked;
  if (initiator?.kind !== "routine") return undefined;
  const firing = firingOfInitiator(initiator);
  const [work] = firing
    ? await database
        .select({ signedInWith: automations.signedInWith })
        .from(automationFirings)
        .innerJoin(
          automations,
          eq(automations.id, automationFirings.automationId),
        )
        .where(sql`${automationFirings.id}::text = ${firing}`)
        .limit(1)
    : await database
        .select({ signedInWith: routines.signedInWith })
        .from(routines)
        .where(
          and(
            sql`${routines.id}::text = ${initiator.id}`,
            eq(routines.ownerUserId, ownerUserId),
          ),
        )
        .limit(1);
  return work?.signedInWith === "own" ? "own" : undefined;
}
