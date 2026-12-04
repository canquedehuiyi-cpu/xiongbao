/**
 * 能力市场（`GET /api/plugins/market`）的形状，服务端算、前端画，两边共用这一份声明。
 *
 * 分类、状态、动作都由服务端按当前用户一次算好（`server/src/plugins/market.ts`），前端只按它们画卡片、
 * 按 `action` 调对应的接口，不自己再推一遍。
 */

/** 三个页签：插件（不用连账号就能用）、技能、连接器（要连账号的外部系统）。 */
export type MarketTab = "plugins" | "skills" | "connectors";

export type MarketCategory =
  | "builtin"
  | "open"
  | "brokered"
  | "custom" // 插件页签：内置能力、免凭据、第三方应用、自定义
  | "personal"
  | "team" // 连接器页签：个人账号、团队凭据
  | "team-skill"
  | "my-skill"; // 技能页签：团队技能、我写的

export const MARKET_CATEGORY_LABEL: Record<MarketCategory, string> = {
  builtin: "内置能力",
  open: "免凭据",
  brokered: "第三方应用",
  custom: "自定义",
  personal: "个人账号",
  team: "团队凭据",
  "team-skill": "团队技能",
  "my-skill": "我写的",
};

export type MarketStatus =
  | "未安装"
  | "已安装"
  | "已授权"
  | "待授权"
  | "缺少凭据"
  | "连接异常"
  | "已申请";

/**
 * 这一项对「你」的主按钮。
 *
 * - `install`：装到员工上。`via` 说走哪条路：技能的授予、已上架应用的自助安装、主人把自己的应用给自己的
 *   员工（只给只读动作）、管理员的授予。
 * - `connect-first`：个人账号应用，你还没连（或要重连）账号，先去连。
 * - `request`：向管理员申请。`enable` 是团队还没添加，`grant` 是添加了但要管理员给。
 * - `add-first`：团队还没添加这个目录条目，管理员先去设置里添加（成员这时是 `request/enable`）。
 * - `unavailable`：现在谁也装不上，`reason` 写为什么。
 */
export type MarketAction =
  | { kind: "install"; via: "skill" | "listed" | "give" | "admin" }
  | { kind: "connect-first"; appKey: string }
  | { kind: "request"; requestKind: "enable" | "grant" }
  | { kind: "add-first"; appKey: string }
  | { kind: "unavailable"; reason: string };

/** 这一项在你的一位员工身上：装了没有，你有没有一条在等的申请。 */
export type MarketBotState = {
  agentId: string;
  installed: boolean;
  pendingRequestId: string | null;
};

export type MarketItem = {
  tab: MarketTab;
  category: MarketCategory;
  /** 技能 slug 或应用键。 */
  ref: string;
  title: string;
  summary: string;
  logo: string | null;
  /** 卡片上的「@来源」。 */
  source: string;
  status: MarketStatus;
  action: MarketAction;
  /**
   * 这个应用现在公布的全部操作引用（`<应用>/<工具>`，与 `/for/:agentId/apps/:app/grants` 的 body 同写法）；
   * 技能与团队还没添加的目录条目为 `[]`。「listed」「admin」整个应用一起装，就按它提交。
   */
  toolRefs: string[];
  /** `action.via === "give"` 时为真：只给只读动作。 */
  readOnlyOnly: boolean;
  /** 与 `MarketPage.bots` 同序。 */
  bots: MarketBotState[];
};

export type MarketBot = { id: string; name: string; avatar: string | null };

export type MarketPage = {
  isAdmin: boolean;
  /** 成员：他是主人的员工；管理员：他能改的所有员工。按名字排序。 */
  bots: MarketBot[];
  items: MarketItem[];
};
