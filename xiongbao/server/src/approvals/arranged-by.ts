import { and, eq, sql } from "drizzle-orm";
import { HEARTBEAT_KEY } from "../../../shared/heartbeat";
import { FOLLOW_UP_PREFIX, HEARTBEAT_PREFIX } from "../agents/light-model";
import { WAKE_UP_KIND } from "../agents/wake-up";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/firing-initiator";
import type { Database } from "../db/client";
import {
  agents,
  approvalRequests,
  automationFirings,
  automations,
  groupTaskRuns,
  heartbeatRuns,
  responsibilities,
  routines,
  workItems,
} from "../db/schema";

/**
 * 要这次批准的那件活（例行任务、自动任务、长期目标、流程、员工的心跳和跟进）是不是凭原来的登录安排的。是的话，批准后
 * 接着跑的那一轮也算它的：熊宝账号断开，它照样跑完。看不出的答 undefined。在这个人自己的帧里调。
 */
export async function arrangedWithOwn(
  database: Database,
  ownerUserId: string,
  approvalId: string,
): Promise<"own" | undefined> {
  const own = (found: { signedInWith: string | null }[]) =>
    found[0]?.signedInWith === "own" ? "own" : undefined;
  // 流程里哪一步停在这次批准上，记在流程的运行里，不在批准上。
  const flow = own(
    await database
      .select({ signedInWith: groupTaskRuns.signedInWith })
      .from(groupTaskRuns)
      .where(
        and(
          eq(groupTaskRuns.tenantId, ownerUserId),
          eq(groupTaskRuns.status, "awaiting_action"),
          sql`exists (select 1 from jsonb_array_elements(${groupTaskRuns.steps}) as step where step->>'approvalId' = ${approvalId})`,
        ),
      )
      .limit(1),
  );
  if (flow) return flow;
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
  if (initiator?.kind === "responsibility")
    return own(
      await database
        .select({ signedInWith: responsibilities.signedInWith })
        .from(responsibilities)
        .where(
          and(
            sql`${responsibilities.id}::text = ${initiator.id}`,
            eq(responsibilities.ownerUserId, ownerUserId),
          ),
        )
        .limit(1),
    );
  if (initiator?.kind !== "routine") return undefined;
  const { id } = initiator;
  const firing = firingOfInitiator(initiator);
  if (firing)
    return own(
      await database
        .select({ signedInWith: automations.signedInWith })
        .from(automationFirings)
        .innerJoin(
          automations,
          eq(automations.id, automationFirings.automationId),
        )
        .where(sql`${automationFirings.id}::text = ${firing}`)
        .limit(1),
    );
  if (id.startsWith(HEARTBEAT_PREFIX))
    return own(
      await database
        .select({
          signedInWith: sql<
            string | null
          >`${agents.configuration}->${HEARTBEAT_KEY}::text->>'signedInWith'`,
        })
        .from(heartbeatRuns)
        .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
        .where(
          and(
            sql`${heartbeatRuns.id}::text = ${id.slice(HEARTBEAT_PREFIX.length)}`,
            eq(heartbeatRuns.ownerUserId, ownerUserId),
          ),
        )
        .limit(1),
    );
  if (id.startsWith(FOLLOW_UP_PREFIX))
    return own(
      await database
        .select({
          signedInWith: sql<
            string | null
          >`${workItems.payload}->>'signedInWith'`,
        })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, WAKE_UP_KIND),
            eq(workItems.key, id.slice(FOLLOW_UP_PREFIX.length)),
            eq(workItems.tenantId, ownerUserId),
          ),
        )
        .limit(1),
    );
  return own(
    await database
      .select({ signedInWith: routines.signedInWith })
      .from(routines)
      .where(
        and(
          sql`${routines.id}::text = ${id}`,
          eq(routines.ownerUserId, ownerUserId),
        ),
      )
      .limit(1),
  );
}
