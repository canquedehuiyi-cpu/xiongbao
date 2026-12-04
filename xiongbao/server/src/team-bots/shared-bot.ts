/**
 * 别人共享出来的员工：发布出去的团队员工，或者主人设成公开的员工（规格 §5.2a；用户 2026-12-04 定：公开员工
 * 按发布员工处理）。
 *
 * 两件事都按这里的同一个判断：
 *
 * - 应用只认站点预置（{@link presetsOnlyFor}）：插件 store 的 `callTool`、`listForAgent`、`grantableApp`。
 *   发布出去的员工谁用都这样，主人也一样；公开员工只在别人用的时候这样，主人用自己的公开员工仍是本人行优先。
 * - 用调用人自己的账号前先问他（{@link asksConsent}）：`teamBots.credentialActorFor` 那套同意卡片。
 *
 * 只依赖表结构，插件 store 和 team-bots 都能引用，不成环。在调用人的帧里读：看得到这位员工的人都读得到
 * 它的资料和发布。
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../db/client";
import { agentProfiles } from "../db/schema/coworker";
import { teamBotPublications } from "../db/schema/team-bots";
import { TEAM_TENANT } from "../db/schema/tenant";
import { isPersonTenant } from "../tenant/context";

/** 一位共享出来的员工：主人是谁（没有主人为 null），是不是发布出去的。 */
export type SharedBot = { ownerUserId: string | null; published: boolean };

/**
 * 这位员工是不是别人能用的共享员工：有发布行；或者是公开的、有主人的员工。私人员工、没有主人的公开员工
 * （目录里站点自己的员工）、已删除或读不到的员工答 null。
 */
export async function sharedBot(
  database: Pick<Database, "select">,
  botId: string,
): Promise<SharedBot | null> {
  const [row] = await database
    .select({
      ownerUserId: agentProfiles.ownerUserId,
      visibility: agentProfiles.visibility,
      published: teamBotPublications.agentId,
    })
    .from(agentProfiles)
    .leftJoin(
      teamBotPublications,
      and(
        eq(teamBotPublications.agentId, agentProfiles.agentId),
        eq(teamBotPublications.tenantId, TEAM_TENANT),
      ),
    )
    .where(
      and(eq(agentProfiles.agentId, botId), isNull(agentProfiles.deletedAt)),
    )
    .limit(1);
  if (!row) return null;
  if (row.published !== null)
    return { ownerUserId: row.ownerUserId, published: true };
  if (row.visibility === "public" && isPersonTenant(row.ownerUserId))
    return { ownerUserId: row.ownerUserId, published: false };
  return null;
}

/**
 * 这一次 `callerId` 用这位员工，应用是不是只认站点预置：发布出去的员工一律是；公开员工在调用人不是主人时是。
 * 调用人是帧本身时，`platform`（后台、说不出是谁）不是主人，按别人算。
 */
export function presetsOnlyFor(
  shared: SharedBot | null,
  callerId: string,
): boolean {
  return (
    shared !== null && (shared.published || shared.ownerUserId !== callerId)
  );
}

/** 共享员工的主人，调用人不是他时；别的情况为 null。调用人用自己的账号前要先得到他的同意。 */
export function asksConsent(
  shared: SharedBot | null,
  callerId: string,
): string | null {
  const owner = shared?.ownerUserId ?? null;
  return owner && owner !== callerId ? owner : null;
}
