/**
 * 上线时把普通用户发布过的团队员工退回主人（规格 §5.2a，用户选甲）。
 *
 * 甲之后只有管理员能发布。在这之前普通用户发布出去的员工，会让别人经它用上发布者的应用和账号，所以上线时
 * 退回给主人，变回私人员工。走的是主人自己「取消发布」那一条路（`teamBots.unpublish`，在主人的帧里）：发布、
 * 受众删掉，私人员工连同它的授予搬回主人名下（`moveToOwner`）。设成公开的员工取消发布后照旧公开，和主人自己
 * 取消发布一样。
 *
 * 只做一次。第一次跑完就在 `enterprise_settings` 记下 {@link MEMBERS_RETURNED_SETTING}，不论有没有退回失败的，
 * 以后启动直接跳过：管理员之后被降级，他发布过的员工不动（规格 §5.2a 的默认），他只是不能再发布新的。要是
 * 失败了就不记，下次启动会把那时已降级的管理员发布的员工也当普通用户的退掉，所以失败也记。哪一位员工退回
 * 失败，记日志（`team-bots-return-failed`，汇总里也列出编号，记号的值里也存一份），接着退别的；这些要人去
 * 处理（主人或管理员取消发布）。
 *
 * 在 `platform` 帧里调用（服务器启动时那一段平台帧，`index.ts`）：哪些员工发布了、主人是谁，要跨所有人读。
 * 每一位员工的退回都在它主人自己的帧里做，不在 `platform` 帧里写别人的行。本文件不开任何帧之外的门。
 */
import { SYSTEM_MARKER_PREFIX } from "@xiongbao/shared/xiongbao-actor";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../db/client";
import { enterpriseSettings } from "../db/schema/admin";
import { agentProfiles } from "../db/schema/coworker";
import { teamBotPublications } from "../db/schema/team-bots";
import { TEAM_TENANT } from "../db/schema/tenant";
import { ownerIsAdmin } from "../plugins/owner-is-admin";
import { isPersonTenant, runAsTenant } from "../tenant/context";
import { createTeamBots } from "./team-bots";

/** 「上线时的退回已经做过」的记号。 */
export const MEMBERS_RETURNED_SETTING = "team_bots_members_returned";

export async function returnMembersTeamBots(
  database: Database,
): Promise<{ returned: string[]; failed: string[] }> {
  const [done] = await database
    .select({ key: enterpriseSettings.key })
    .from(enterpriseSettings)
    .where(eq(enterpriseSettings.key, MEMBERS_RETURNED_SETTING))
    .limit(1);
  if (done) return { returned: [], failed: [] };

  const published = await database
    .select({
      agentId: teamBotPublications.agentId,
      ownerUserId: agentProfiles.ownerUserId,
    })
    .from(teamBotPublications)
    .innerJoin(
      agentProfiles,
      eq(agentProfiles.agentId, teamBotPublications.agentId),
    )
    .where(
      and(
        eq(teamBotPublications.tenantId, TEAM_TENANT),
        isNull(agentProfiles.deletedAt),
      ),
    )
    .orderBy(teamBotPublications.agentId);

  // 取消发布不问谁连了什么账号，用不到连接。
  const teamBots = createTeamBots({
    database,
    connectedServers: async () => new Set(),
  });
  const returned: string[] = [];
  const failed: string[] = [];
  for (const { agentId, ownerUserId } of published) {
    // 没有主人的员工是站点自己的（`botMayUseSiteAccount`），没有人可退给。
    if (!isPersonTenant(ownerUserId)) continue;
    if (await ownerIsAdmin(database, ownerUserId)) continue;
    try {
      await runAsTenant(ownerUserId, () =>
        teamBots.unpublish({ id: ownerUserId, role: "user" }, agentId),
      );
      returned.push(agentId);
    } catch (error) {
      failed.push(agentId);
      console.warn(
        JSON.stringify({
          type: "team-bots-return-failed",
          bot: agentId,
          errorType: error instanceof Error ? error.name : typeof error,
        }),
      );
    }
  }
  if (returned.length || failed.length)
    console.info(
      JSON.stringify({
        type: "team-bots-returned-to-owners",
        bots: returned,
        failed,
      }),
    );
  await database
    .insert(enterpriseSettings)
    .values({
      key: MEMBERS_RETURNED_SETTING,
      value: { value: true, returned, failed },
      updatedBy: `${SYSTEM_MARKER_PREFIX}team-bots-return`,
    })
    .onConflictDoNothing();
  return { returned, failed };
}
