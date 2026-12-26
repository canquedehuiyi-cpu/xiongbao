import { eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { xiongbaoAccountLinks } from "../db/schema";
import { isAccessRevoked } from "../tenant/access";
import { asPlatform } from "../tenant/context";
import {
  ACCOUNT_ID,
  type AccountClient,
  AccountRefusedError,
  AccountUnreachableError,
} from "./client";

/**
 * 关着公开注册时（`SIGNUP_MODE=invite`），熊宝账号第一次来也不自动开户：管理员先按账号编号邀请
 * （`auth/invitation-routes.ts`），来的人在账号服务那里的编号对得上，才开户（`auth/sign-up-gate.ts`）。
 * 已经有对应用户的不走这里，照常登录。
 */
export class AccountUninvitedError extends Error {
  override name = "AccountUninvitedError";
  constructor(readonly accountId: string) {
    super("account not invited");
  }
}

export const UNINVITED_MESSAGE =
  "这个熊宝账号还没有受到邀请。新成员请联系管理员；已经有账户的，先在网页上用原来的方式登录，再到「设置」里绑定熊宝账号。";
/** 绑定不了的时候说的：只留了熊宝账号登录，或者组织要求单点登录（`link.ts`）。 */
export const UNINVITED_NO_LINK_MESSAGE =
  "这个熊宝账号还没有受到邀请，请联系管理员。";

/** 按编号邀请前问清楚这个编号是谁：名字给管理员核对，不能邀请的说明原因。 */
export type InviteeLookup = (
  accountId: string,
) => Promise<
  | { ok: true; accountId: string; name: string }
  | { ok: false; status: 400 | 404 | 409 | 503; message: string }
>;

export function createInviteeLookup(deps: {
  database: Database;
  client: Pick<AccountClient, "user">;
}): InviteeLookup {
  const { database, client } = deps;
  const refuse = (status: 400 | 404 | 409 | 503, message: string) =>
    ({ ok: false, status, message }) as const;
  return async (given) => {
    const accountId = given.trim().toLowerCase();
    if (!ACCOUNT_ID.test(accountId))
      return refuse(400, "熊宝账号编号不对，请让对方重新复制一次。");
    const [link] = await asPlatform(() =>
      database
        .select({
          userId: xiongbaoAccountLinks.userId,
          disabled: xiongbaoAccountLinks.disabled,
        })
        .from(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.accountId, accountId))
        .limit(1),
    );
    if (link) {
      if (await isAccessRevoked(database, link.userId))
        return refuse(
          409,
          "这个人的访问权限已经停用。请先在下面的名单里恢复，再让对方登录。",
        );
      // 绑在原有账户上的，熊宝账号停用时人不在停用名单上，现在用它登录也会被拒。
      return refuse(
        409,
        link.disabled
          ? "这个熊宝账号已经是成员了，但账号现在停用着。账号恢复以后，对方直接登录就行。"
          : "这个熊宝账号已经是成员了，直接登录就行。",
      );
    }
    try {
      const { userName, disabled } = await client.user(accountId);
      return disabled
        ? refuse(409, "这个熊宝账号已停用，不能邀请。")
        : { ok: true, accountId, name: userName };
    } catch (error) {
      if (error instanceof AccountRefusedError)
        return refuse(404, "没有这个熊宝账号，请核对编号。");
      if (error instanceof AccountUnreachableError)
        return refuse(503, "暂时核对不了熊宝账号，请稍后再试。");
      throw error;
    }
  };
}
