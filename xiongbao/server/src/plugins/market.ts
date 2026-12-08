import type {
  MarketAction,
  MarketCategory,
  MarketStatus,
  MarketTab,
} from "@xiongbao/shared/plugin-market";
import {
  type AppAccessFacts,
  type AppAccessState,
  accountOf,
  type Unavailable,
  unavailableReason,
} from "./app-access";
import { OWNER_APPS_OFF } from "./owner-grants";
import { brokeredProvenance } from "./shared-accounts";

/**
 * 能力市场的分类、状态、动作（规格 5.2、5.3），一处判断，前端只按结果画。
 *
 * 谁的账号、应用还缺什么，都问 `./app-access` 的 `accountOf`、`unavailableReason`，这里不另写一份。
 */

/** 一项在一位员工身上：装了没有、（应用）这个人经它用这个应用是什么状态。 */
export type MarketBotFacts = {
  installed: boolean;
  /** 应用在这位员工上对这个人的状态；技能，或员工没装它时不读，为 null。 */
  state: AppAccessState | null;
};

/**
 * 这个应用对看的人应答的是哪一行（规格 §5.1、§5.2）：他自己添加的（`own`），站点预置（`preset`），或者还没有
 * 行（`absent`：目录里的条目，站点没有预置、他也没加）。同一个目录键两者都有时，他自己的那行应答。
 */
export type MarketHolder = "own" | "preset" | "absent";

export type MarketInput =
  | { kind: "skill"; isAdmin: boolean; bots: MarketBotFacts[] }
  | {
      kind: "app";
      /** 应用键：「先连接账号」「先添加」带着它去应用页。 */
      appKey: string;
      /**
       * 这个人对这个应用的事实，不针对哪一位员工：`granted` 不读；`mayGiveOwn` 是管理员有没有让这个人自己
       * 装应用（`ownerApps`）。
       */
      facts: AppAccessFacts;
      holder: MarketHolder;
      isAdmin: boolean;
      bots: MarketBotFacts[];
    };

type CategoryFacts = Pick<
  AppAccessFacts,
  "provider" | "authScheme" | "accountMode" | "catalogueAuth" | "hasCredential"
>;

/**
 * 按员工拿它做什么分（规格 5.2）：不用连账号的进插件页签，要连账号的进连接器页签。
 *
 * broker 应用「免凭据」就是 `accountOf` 读作部署的那种（`authScheme=NO_AUTH`，没有可连的账号）。
 */
export function marketCategoryOf(facts: CategoryFacts): MarketCategory {
  const auth = facts.catalogueAuth?.kind;
  if (auth === "builtin") return "builtin";
  if (auth === "none") return "open";
  const account = accountOf(facts);
  if (brokeredProvenance(facts.provider) && account === "deployment")
    return "brokered";
  if (facts.provider === "custom" && !facts.hasCredential) return "custom";
  if (account === "personal") return "personal";
  return "team";
}

const TAB_OF: Record<MarketCategory, MarketTab> = {
  builtin: "plugins",
  open: "plugins",
  brokered: "plugins",
  custom: "plugins",
  personal: "connectors",
  team: "connectors",
  "team-skill": "skills",
  "my-skill": "skills",
};

export function marketTabOf(category: MarketCategory): MarketTab {
  return TAB_OF[category];
}

/**
 * 应用还缺的那一步。站点预置写给成员：他自己做不了，只说它还没设置好、找谁；缺的是什么（密钥、OAuth 客户端、
 * broker）是管理员的词，不写给成员（xiongbao-copy）。他自己添加的应用，补上那一步的就是他自己。卡片的状态标签
 * 已分出「缺少凭据」和「连接异常」。
 */
function unavailableFor(reason: Unavailable, holder: MarketHolder): string {
  switch (reason) {
    case "absent":
      return "还没有添加它。";
    case "composio_unconfigured":
      return "它还没设置好，请联系管理员。";
    case "oauth_client_missing":
    case "token_missing":
      return holder === "own"
        ? "它还没设置好。到这个应用的页面补上要填的东西。"
        : "它还没设置好，请联系管理员。";
    case "scheme_unreadable":
      return "它的连接方式还没定好，请联系管理员。";
  }
}

/**
 * 调用会不会带上站点名下的凭据，和 store 的 `reachesSiteAccount` 同一个判断，从事实读：站点预置里共用一个
 * 账号的应用（不需要认证的除外，`accountOf` 读作 deployment），或者存了令牌的部署令牌行。他自己的应用的令牌是
 * 他自己的，不算。
 */
export function reachesSiteAccount(
  facts: AppAccessFacts,
  holder: MarketHolder,
): boolean {
  if (holder !== "preset") return false;
  const account = accountOf(facts);
  if (account === "shared") return true;
  return (
    account === "deployment" &&
    facts.hasCredential &&
    !brokeredProvenance(facts.provider)
  );
}

/**
 * 这一项对「你」的主按钮（规格 §5.2、§5.6 的规则，与授予的 `ownerGrantRefusal` 同一套），按顺序：
 *
 * 1. 技能：装。
 * 2. 管理员对你关掉了「自己添加、自己装」（`ownerApps`）、又不是站点预置的：先添加也走不通，写原话。
 * 3. 目录里的条目，站点没有预置、你也没加（`absent`）：先添加（`add-first`），加到「我的应用」。
 * 4. 应用还缺东西（密钥、登录方式、broker 没配好、读不出怎么连）：装上也用不了，写原因。
 * 5. 管理员：一律装（整个应用）。
 * 6. 管理员对你关掉了 `ownerApps`（站点预置也一样）：装不了，写原话。
 * 7. 用站点账号的预置（共用账号，或站点存的令牌）：只给管理员的员工，成员先添加自己的一份（`add-first`，
 *    用户 2026-12-04 定）；加了以后这一项按他自己那份（`own`）读。
 * 8. 个人账号还没连（或要重连）的：先去连。
 * 9. 其余：你自己装（`give`，只给只读动作）。
 *
 * 不再有「请管理员先配好」：预置人人能装，自己的应用本来就能装（规格 §5.2）。`owner_grants` 和上架都不再参与。
 */
export function marketActionOf(input: MarketInput): MarketAction {
  if (input.kind === "skill") return { kind: "install", via: "skill" };
  const { facts, holder } = input;
  const reason = unavailableReason(facts);
  // 管理员关掉了他自己添加应用：先添加也走不通，直接说原因。
  if (!input.isAdmin && !facts.mayGiveOwn && holder !== "preset")
    return { kind: "unavailable", reason: OWNER_APPS_OFF };
  if (reason === "absent" || holder === "absent")
    return { kind: "add-first", appKey: input.appKey };
  if (reason !== null)
    return { kind: "unavailable", reason: unavailableFor(reason, holder) };
  if (input.isAdmin) return { kind: "install", via: "admin" };
  if (!facts.mayGiveOwn) return { kind: "unavailable", reason: OWNER_APPS_OFF };
  // 用站点账号的预置成员装不上，可以另加自己的一份（用户 2026-12-04 定），用他自己的账号。
  if (reachesSiteAccount(facts, holder))
    return { kind: "add-first", appKey: input.appKey, besideSitePreset: true };
  if (accountOf(facts) === "personal" && !facts.personal?.usable)
    return { kind: "connect-first", appKey: input.appKey };
  return { kind: "install", via: "give" };
}

/**
 * 卡片上的状态标签：
 *
 * - 应用缺密钥或登录方式为「缺少凭据」，broker 没配好或读不出怎么连为「连接异常」——不管装在谁身上，都用不了。
 * - 一位也没装为「未安装」；技能装了为「已安装」。
 * - 用站点账号的预置装在不是管理员的人的员工上：调用时一律被拒（规格 §5.2），为「连接异常」。
 * - 其余应用按装着它的员工上的状态：要重连或团队账号没连好为「连接异常」；要连账号或团队账号还没批准你用为
 *   「待授权」；个人账号的应用都能用为「已授权」；其余为「已安装」。
 */
export function marketStatusOf(input: MarketInput): MarketStatus {
  if (input.kind === "app") {
    const reason = unavailableReason(input.facts);
    if (reason === "oauth_client_missing" || reason === "token_missing")
      return "缺少凭据";
    if (reason === "composio_unconfigured" || reason === "scheme_unreadable")
      return "连接异常";
  }
  const installed = input.bots.filter((bot) => bot.installed);
  if (installed.length === 0) return "未安装";
  if (input.kind === "skill") return "已安装";
  if (!input.isAdmin && reachesSiteAccount(input.facts, input.holder))
    return "连接异常";
  const states = new Set(installed.map((bot) => bot.state));
  if (states.has("reconnect") || states.has("shared_not_connected"))
    return "连接异常";
  if (states.has("not_connected") || states.has("shared_not_approved"))
    return "待授权";
  return accountOf(input.facts) === "personal" ? "已授权" : "已安装";
}
