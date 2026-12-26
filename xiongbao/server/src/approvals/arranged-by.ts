import { and, eq, sql } from "drizzle-orm";
import { HEARTBEAT_KEY } from "../../../shared/heartbeat";
import {
  FOLLOW_UP_PREFIX,
  HEARTBEAT_PREFIX,
  WAKE_UP_KIND,
} from "../agents/light-model";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  agents,
  approvalRequests,
  automationFirings,
  automations,
  boardCards,
  groupTaskRuns,
  heartbeatRuns,
  responsibilities,
  routines,
  workItems,
} from "../db/schema";
import { GROUP_RUN_PREFIX } from "../pipeline/initiator";
import { NUDGE_RUN_PREFIX } from "../tasks/initiator";
import type { Arranged } from "../xiongbao-account/sign-in";

const own = (found: Arranged | undefined) =>
  found?.signedInWith === "own" ? "own" : undefined;

/**
 * 要这次批准的那件活（例行任务、自动任务、长期目标、流程、看板上派给岗位的卡、员工的心跳和跟进）是不是凭原来的登录安排的。是的话，批准后
 * 接着跑的那一轮也算它的：熊宝账号断开，它照样跑完。看不出的答 undefined。在这个人自己的帧里调。
 */
export async function arrangedWithOwn(
  database: Database,
  ownerUserId: string,
  approvalId: string,
): Promise<"own" | undefined> {
  // 流程里哪一步停在这次批准上，记在流程的运行里，不在批准上。
  const [flow] = await database
    .select({ signedInWith: groupTaskRuns.signedInWith })
    .from(groupTaskRuns)
    .where(
      and(
        eq(groupTaskRuns.tenantId, ownerUserId),
        eq(groupTaskRuns.status, "awaiting_action"),
        sql`exists (select 1 from jsonb_array_elements(${groupTaskRuns.steps}) as step where step->>'approvalId' = ${approvalId})`,
      ),
    )
    .limit(1);
  if (own(flow)) return "own";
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
  return own(await arrangedBy(database, ownerUserId, request?.initiator));
}

/**
 * 叫起一轮的那件活，记着是凭哪种登录安排的；本人自己说的话、认不出的，没有。停下来的一轮把谁叫起它的记在续跑里，等的
 * 是批准还是等他到电脑前都一样。在这个人自己的帧里调。
 */
export async function arrangedBy(
  database: Pick<Database, "select">,
  ownerUserId: string,
  asked: AuditInitiator | null | undefined,
): Promise<Arranged | undefined> {
  const first = (found: Arranged[]) => found[0];
  const initiator = asked?.kind === "handoff" ? asked.origin : asked;
  if (initiator?.kind === "responsibility")
    return first(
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
    return first(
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
  if (id.startsWith(GROUP_RUN_PREFIX))
    return first(
      await database
        .select({ signedInWith: groupTaskRuns.signedInWith })
        .from(groupTaskRuns)
        .where(
          and(
            sql`${groupTaskRuns.id}::text = ${id.slice(GROUP_RUN_PREFIX.length)}`,
            eq(groupTaskRuns.tenantId, ownerUserId),
          ),
        )
        .limit(1),
    );
  // 看板上派给岗位、员工领走的那张卡。
  if (id.startsWith(NUDGE_RUN_PREFIX))
    return first(
      await database
        .select({ signedInWith: boardCards.signedInWith })
        .from(boardCards)
        .where(
          and(
            sql`${boardCards.taskId}::text = ${id.slice(NUDGE_RUN_PREFIX.length)}`,
            eq(boardCards.ownerUserId, ownerUserId),
          ),
        )
        .limit(1),
    );
  if (id.startsWith(HEARTBEAT_PREFIX))
    return first(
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
    return first(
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
  return first(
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
