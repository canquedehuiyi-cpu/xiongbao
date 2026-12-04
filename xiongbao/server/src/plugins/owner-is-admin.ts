import { createRoleRepository } from "../auth/guards";
import type { Database } from "../db/client";

/**
 * 这个人此刻是不是管理员：按 `user_roles` 读，不按会话里写的角色（规格 §5.2）。
 *
 * 共用账号的站点预置只给管理员的员工用，判断的是「调用这一刻，员工的主人是管理员」。会话里的角色可以比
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
