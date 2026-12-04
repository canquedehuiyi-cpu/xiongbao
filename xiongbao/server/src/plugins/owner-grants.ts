import { eq } from "drizzle-orm";
import { enterpriseControls } from "../admin/controls";
import { ownerTenantOfBot } from "../agents/bot-owner";
import type { Database } from "../db/client";
import { revokedAccess, users } from "../db/schema/core";
import type { SharedAudience, SharedUseStore } from "./shared-use-store";
import { type PluginStore, ServerNotFoundError } from "./store";

/**
 * 员工的主人把应用装给自己的员工，不需要任何人批准（`owner-grants.ts`，规格 §5.2）。
 *
 * 三处限定，每一处都是另外两处安全的理由：
 *
 * - 哪些应用。他自己添加的（本人印记的行），和站点预置（`team` 印记的行）。别人的应用他读不到，答的和不存在
 *   一样（「找不到这个应用。」）。每个应用的 `owner_grants`（`any`／`admin`）不再参与：没有批准这一步了。
 * - 哪些员工。只有这个人自己拥有的。没有主人的员工（目录里的公开员工）代表的是没有人，仍由管理员配置。
 * - 谁的账号。授予标为 `granted_as = owner`，这样的调用永远用提问人自己的账号，即使在主人发布的 Team Bot
 *   上也一样（`team-bots.ts` 的 `credentialActorFor`）。发布员工不能把主人的邮箱交给队友。
 *
 * 用站点账号的预置是例外：共用账号（`account_mode = shared`）的应用，和团队行存了令牌的服务器，不管谁在问
 * 都带站点运营者的那一份凭据，在互不认识的人之间等于把这个账号交出去，所以只给管理员的员工用（没有主人的
 * 员工是站点自己的，也算）。装的时候拒绝（{@link ownerGrantRefusal}），已经装上的在调用时拒绝
 * （`store.callTool`）。两处问的是 store 的同一个判断（`reachesSiteAccount`）。
 *
 * 管理员还能经 `ownerApps` 能力对任何人整个关掉「自己添加、自己装」，这里每一处检查都读它。
 */

/** 管理员对这个人关掉了 `ownerApps`：添加和装都拒绝，答这一句。 */
export const OWNER_APPS_OFF = "管理员关掉了你自己添加和安装应用。";

/** 用站点账号的预置，员工的主人不是管理员（规格 §5.2 原话）。 */
export const SHARED_PRESET_ADMIN_ONLY =
  "这个应用用的是站点的共用账号，只给管理员的员工用。";

/**
 * 发布出去的员工（团队员工）、或别人的公开员工上装本人的应用（规格 §5.2a；用户定公开员工按发布员工处理）。
 * 主人给自己的公开员工装自己的应用不在此列。
 */
export const PUBLISHED_BOT_PRESETS_ONLY =
  "发布出去的员工和别人的公开员工只能用站点预置的应用。";

/** 管理员有没有让这个人把自己的应用给自己的员工。 */
export async function ownerAppsAllowed(userId: string): Promise<boolean> {
  return (
    (await enterpriseControls()?.capabilityFor(userId, "ownerApps")) ?? true
  );
}

/** 员工的主人是谁：id 与邮箱；没有主人为 null；读不出来为 `unknown`（按主人的授予处理，失败闭合）。 */
export type OwnerIdentity = { id: string; email: string } | null | "unknown";

export async function ownerIdentityOf(
  database: Database,
  botId: string,
): Promise<OwnerIdentity> {
  try {
    const owner = await ownerTenantOfBot(database, botId);
    if (!owner) return null;
    const [person] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, owner))
      .limit(1);
    return person ? { id: owner, email: person.email } : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * 这条授予是不是员工的主人做的。标了 `owner` 的是；标了 `admin` 的不是；没有标记的（这一列出现之前写的，
 * 0197 回填之外剩下的）看授予人：就是员工的主人（邮箱不分大小写，或 id）就是主人的。主人读不出来时按
 * 主人的授予处理——失败闭合：Team Bot 上不会因此走主人的账号。
 */
export function isOwnersGrant(
  grant: { grantedAs: string | null; grantedBy: string | null },
  owner: OwnerIdentity,
): boolean {
  if (grant.grantedAs === "owner") return true;
  if (grant.grantedAs === "admin") return false;
  if (!grant.grantedBy || owner === null) return false;
  if (owner === "unknown") return true;
  const by = grant.grantedBy.trim().toLowerCase();
  return (
    by === owner.email.trim().toLowerCase() || by === owner.id.toLowerCase()
  );
}

/** {@link isOwnersGrant}，先读出员工的主人。 */
export async function grantedByOwner(
  database: Database,
  botId: string,
  grant: { grantedAs: string | null; grantedBy: string | null },
): Promise<boolean> {
  if (grant.grantedAs === "owner") return true;
  if (grant.grantedAs === "admin" || !grant.grantedBy) return false;
  return isOwnersGrant(grant, await ownerIdentityOf(database, botId));
}

/**
 * 员工的主人还能不能「给」：人还在（没有被移出部署，`revoked_access`），并且管理员没对他关掉 `ownerApps`。
 * 主人设下的团队账号受众与主人做的授予都在调用时问它，所以主人离开或被关掉能力之后，它们不再生效，
 * 不需要先清理。`allowed` 只为测试替换。
 */
export async function ownerStillGives(
  database: Database,
  ownerId: string,
  allowed: (userId: string) => Promise<boolean> = ownerAppsAllowed,
): Promise<boolean> {
  const [person] = await database
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, ownerId))
    .limit(1);
  if (!person) return false;
  const [removed] = await database
    .select({ email: revokedAccess.email })
    .from(revokedAccess)
    .where(eq(revokedAccess.email, person.email.trim().toLowerCase()))
    .limit(1);
  if (removed) return false;
  return allowed(ownerId);
}

/**
 * 一个应用对调用的人是什么，授予只问这几件事；调用的人读不到这个应用时为 null。
 *
 * - `own`：应答的是他自己的行（本人印记）。
 * - `preset`：应答的是站点预置（`team` 印记的行）。同一个目录键他自己也有一行时，他自己的那行应答，这里就不是
 *   预置（规格 §5.2：授予按目录键记，主人自己的行在他的员工上先于预置）。发布出去的员工例外，见下一条。
 * - `siteAccount`：调用会带站点名下的凭据：共用账号的应用，或团队行存的令牌（store 的 `reachesSiteAccount`，
 *   和调用时同一个判断）。
 * - `ownOnPublishedBot`：员工是发布出去的团队员工，它只按站点预置解析，而这个地址只有调用人自己的一份
 *   （规格 §5.2a）。同一个目录键也有预置时，应答的是预置，这里是 false。
 */
export type GivenApp = {
  own: boolean;
  preset: boolean;
  siteAccount: boolean;
  ownOnPublishedBot: boolean;
};

/** 不能装时的答复：状态码和那句话。读不到的应用是 404，其余是 403。 */
export type OwnerGrantRefusal = { status: 403 | 404; error: string };

/**
 * 这个人为什么不能把这个应用装给这位员工；可以时为 null。按顺序问（规格 §5.2）：
 *
 * 1. 员工是他自己的；
 * 2. 管理员没对他关掉 `ownerApps`；
 * 3. 员工是发布出去的团队员工时，只能装站点预置，装他自己的应用答 403（规格 §5.2a）；
 * 4. 应用是他自己的，或者是站点预置。读不到（不存在，或是别人的）一律 404「找不到这个应用。」；
 * 5. 用站点账号的预置，只有管理员（按 `user_roles`，`./owner-is-admin` 的 `ownerIsAdmin`）能装给自己的员工。
 *
 * 员工的主人在这里再读一次，因为拒绝按此刻为真的事判，不按页面一分钟前读到的。
 */
export async function ownerGrantRefusal(
  store: Pick<
    PluginStore,
    "agentOwner" | "agentIsRegistered" | "personIsAdmin"
  >,
  actorId: string,
  agentId: string,
  app: GivenApp | null,
): Promise<OwnerGrantRefusal | null> {
  if (
    !(await store.agentIsRegistered(agentId)) ||
    (await store.agentOwner(agentId)) !== actorId
  )
    return { status: 403, error: "只能把应用给你自己的员工。" };
  if (!(await ownerAppsAllowed(actorId)))
    return { status: 403, error: OWNER_APPS_OFF };
  if (app?.ownOnPublishedBot)
    return { status: 403, error: PUBLISHED_BOT_PRESETS_ONLY };
  if (!app || !(app.own || app.preset))
    return { status: 404, error: new ServerNotFoundError().message };
  if (app.preset && app.siteAccount && !(await store.personIsAdmin(actorId)))
    return { status: 403, error: SHARED_PRESET_ADMIN_ONLY };
  return null;
}

/**
 * 员工的主人这次授予设下的团队账号受众，以及它在轨迹里的一行。应用不是 Shared、规则不是 `any`、或这位
 * 员工已经有批准时什么都不做；见 `SharedUseStore.approveOwnerGrant`。在员工主人的帧里。
 */
export async function approveOwnersSharedUse(
  audience: Pick<SharedAudience, "record">,
  sharedUse: Pick<SharedUseStore, "approveOwnerGrant" | "appIdOf">,
  input: { botId: string; serverId: string; ownerId: string },
): Promise<void> {
  if (!input.serverId) return;
  const approval = await sharedUse.approveOwnerGrant({
    botId: input.botId,
    serverId: input.serverId,
    by: input.ownerId,
  });
  if (!approval) return;
  const appId = await sharedUse.appIdOf(input.serverId);
  await audience.record({
    eventType: "shared_use.owner_approved",
    targetId: appId,
    actorUserId: input.ownerId,
    payload: {
      bot: input.botId,
      server: appId,
      audience: approval.audience,
      members: approval.members,
      outsideInput: approval.outsideInput,
    },
  });
}

/**
 * 主人收回应用时，撤回他的授予在这个应用上为这位员工设下的受众，各写一行轨迹。管理员的批准从不动。
 * 在员工主人的帧里。管理员改规则时的撤回跨每位主人，在 `store.setOwnerGrants` 里做，轨迹由路由写。
 */
export async function withdrawOwnersSharedUse(
  audience: Pick<SharedAudience, "record">,
  sharedUse: Pick<SharedUseStore, "withdrawOwnerApprovals" | "appIdOf">,
  input: { serverId: string; botId: string; actorId: string },
): Promise<void> {
  const bots = await sharedUse.withdrawOwnerApprovals({
    serverId: input.serverId,
    botId: input.botId,
  });
  if (bots.length === 0) return;
  const appId = await sharedUse.appIdOf(input.serverId);
  for (const bot of bots)
    await audience.record({
      eventType: "shared_use.owner_withdrawn",
      targetId: appId,
      actorUserId: input.actorId,
      payload: { bot, server: appId, why: "owner_took_back" },
    });
}
