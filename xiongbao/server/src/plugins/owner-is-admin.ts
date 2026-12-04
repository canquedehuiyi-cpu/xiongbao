import { ownerTenantOfBot } from "../agents/bot-owner";
import { createRoleRepository } from "../auth/guards";
import type { Database } from "../db/client";

/**
 * 这个人此刻是不是管理员：按 `user_roles` 读，不按会话里写的角色（规格 §5.2）。
 *
 * 用站点账号的预置（共用账号，或团队行存的令牌）只给管理员的员工用，判断的是「调用这一刻，员工的主人是管理员」。会话里的角色可以比
 * `user_roles` 晚一步（角色已被收回，会话还写着 admin），所以授予和调用都问这里：降级之后立刻不能用。
 *
 * `user_roles` 没有行安全，任何帧里都读得到，不需要跨租户的门。没有人（空 id）答 false。
 */
export async function ownerIsAdmin(
  database: Database,
  userId: string,
): Promise<boolean> {
  if (!userId) return false;
  const roles = await createRoleRepository(database).rolesForUser(userId);
  return roles.includes("admin");
}

/**
 * 这位员工能不能用站点的账号：主人此刻是管理员，或者它没有主人（规格 §5.2，协调者裁定）。
 *
 * 没有主人的员工（目录里的公开员工、主人没写的团队员工）是站点自己的：发布只有管理员能做，所以算作管理员的
 * 员工。主人按 `ownerTenantOfBot` 读（它自己在 platform 帧里读，只把答案带出来）。
 */
export async function botMayUseSiteAccount(
  database: Database,
  botId: string,
): Promise<boolean> {
  const owner = await ownerTenantOfBot(database, botId);
  return owner === null || (await ownerIsAdmin(database, owner));
}
