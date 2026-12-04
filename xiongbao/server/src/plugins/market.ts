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
  ownerGrantsOf,
  type Unavailable,
  unavailableReason,
} from "./app-access";
import { brokeredProvenance } from "./shared-accounts";

/**
 * 能力市场的分类、状态、动作（规格 5.2、5.3），一处判断，前端只按结果画。
 *
 * 谁的账号、谁可以给员工、部署这一侧缺什么，都问 `./app-access` 的 `accountOf`、`ownerGrantsOf`、
 * `unavailableReason`，这里不另写一份。
 */

/** 一项在一位员工身上：装了没有、你有没有在等的申请、（应用）这个人经它用这个应用是什么状态。 */
export type MarketBotFacts = {
  installed: boolean;
  pending: boolean;
  /** 应用在这位员工上对这个人的状态；技能，或员工没装它时不读，为 null。 */
  state: AppAccessState | null;
};

export type MarketInput =
  | { kind: "skill"; isAdmin: boolean; bots: MarketBotFacts[] }
  | {
      kind: "app";
      /** 应用键：「先连接账号」「先添加」带着它去应用页。 */
      appKey: string;
      /**
       * 这个人对这个应用的事实，不针对哪一位员工：`granted` 不读；`mayGiveOwn` 是管理员有没有让这个人把
       * 自己的应用给自己的员工（`ownerApps`）。
       */
      facts: AppAccessFacts;
      /** 管理员上架了它，成员可以自己装（`plugin_install_listings`）。 */
      listed: boolean;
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
 * 部署这一侧缺的那一步，写给成员：他自己做不了，只说它还没设置好、找谁。缺的是什么（密钥、OAuth 客户端、
 * broker）是管理员的词，不写给成员（xiongbao-copy）；卡片的状态标签已分出「缺少凭据」和「连接异常」。
 */
function unavailableFor(reason: Unavailable): string {
  switch (reason) {
    case "absent":
      return "团队还没有添加它。";
    case "composio_unconfigured":
    case "oauth_client_missing":
    case "token_missing":
      return "它还没设置好，请联系管理员。";
    case "scheme_unreadable":
      return "它的连接方式还没定好，请联系管理员。";
  }
}

/**
 * 这一项对「你」的主按钮（规格 5.3 的表），按顺序：
 *
 * 1. 技能：装（成员装团队技能或自己写的，管理员也走技能的授予）。
 * 2. 团队还没添加的应用：成员看到要管理员先添加（`request`）；管理员先去设置里添加（`add-first`）。
 * 3. 部署这一侧缺东西（密钥、OAuth 客户端、broker 没配好、读不出怎么连）：谁也装不上，写原因。
 * 4. 管理员：一律装（整个应用）。
 * 5. 个人账号还没连（或要重连）的：先去连，上架的与主人可给的都一样（规格 5.3 不分上不上架）。
 * 6. 已上架：成员自己装。
 * 7. 主人可给（`owner_grants=any`，且管理员没关掉 `ownerApps`）：主人自己给（只读动作）。
 * 8. 其余要管理员先配好（`request`，前端画成灰按钮写原因；市场里不申请）。
 */
export function marketActionOf(input: MarketInput): MarketAction {
  if (input.kind === "skill") return { kind: "install", via: "skill" };
  const { facts } = input;
  const reason = unavailableReason(facts);
  if (reason === "absent")
    return input.isAdmin
      ? { kind: "add-first", appKey: input.appKey }
      : { kind: "request", requestKind: "enable" };
  if (reason !== null)
    return { kind: "unavailable", reason: unavailableFor(reason) };
  if (input.isAdmin) return { kind: "install", via: "admin" };
  const giveable = facts.mayGiveOwn && ownerGrantsOf(facts) === "any";
  if (
    (input.listed || giveable) &&
    accountOf(facts) === "personal" &&
    !facts.personal?.usable
  )
    return { kind: "connect-first", appKey: input.appKey };
  if (input.listed) return { kind: "install", via: "listed" };
  if (giveable) return { kind: "install", via: "give" };
  return { kind: "request", requestKind: "grant" };
}

/**
 * 卡片上的状态标签：
 *
 * - 部署这一侧缺密钥或 OAuth 客户端为「缺少凭据」，broker 没配好或读不出怎么连为「连接异常」——不管装在
 *   谁身上，都用不了。
 * - 在等的申请不改状态：市场不做申请与审批（用户 2026-12-04，人人独立），申请只留在 `bots[].pending`。
 * - 一位也没装为「未安装」；技能装了为「已安装」。
 * - 应用装了，按装着它的员工上的状态：要重连或团队账号没连好为「连接异常」；要连账号或团队账号还没批准你
 *   用为「待授权」；个人账号的应用都能用为「已授权」；其余为「已安装」。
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
  const states = new Set(installed.map((bot) => bot.state));
  if (states.has("reconnect") || states.has("shared_not_connected"))
    return "连接异常";
  if (states.has("not_connected") || states.has("shared_not_approved"))
    return "待授权";
  return accountOf(input.facts) === "personal" ? "已授权" : "已安装";
}
