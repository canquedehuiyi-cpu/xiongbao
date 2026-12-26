import { and, eq, isNull, like, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  chatLinkCodes,
  deliveryChallenges,
  devicePairCodes,
  identityLinkChallenges,
  verifications,
} from "../db/schema";

/**
 * 作废这个人手里还没用的一次性码：桌面端登录、配对电脑、绑定聊天账号和外发渠道、连接外部身份。
 *
 * 它们几分钟就过期，但只认人，不认是哪次登录开的：那次登录已经不算数了，拿着码的还能登进来，或者把自己的
 * 电脑、聊天账号接到这个人名下。分不清是谁开的，就都作废，本人再开一个就是。在 `platform` 身份下调。
 */
export async function voidCodes(
  transaction: Pick<Database, "delete">,
  userId: string,
): Promise<void> {
  await transaction
    .delete(verifications)
    .where(
      and(
        like(verifications.identifier, "electron:%"),
        sql`position(${`"userId":${JSON.stringify(userId)}`} in ${verifications.value}) > 0`,
      ),
    );
  await transaction
    .delete(devicePairCodes)
    .where(
      and(eq(devicePairCodes.tenantId, userId), isNull(devicePairCodes.usedAt)),
    );
  await transaction
    .delete(chatLinkCodes)
    .where(
      and(eq(chatLinkCodes.userId, userId), isNull(chatLinkCodes.consumedAt)),
    );
  await transaction
    .delete(deliveryChallenges)
    .where(
      and(
        eq(deliveryChallenges.ownerUserId, userId),
        isNull(deliveryChallenges.consumedAt),
      ),
    );
  await transaction
    .delete(identityLinkChallenges)
    .where(eq(identityLinkChallenges.userId, userId));
}
