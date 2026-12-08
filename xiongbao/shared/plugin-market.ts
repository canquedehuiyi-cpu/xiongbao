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
  | "连接异常";

/**
 * 这一项对「你」的主按钮（规格 §5.2、§5.6：人人添加自己的应用、装站点预置，不经谁批准）。
 *
 * - `install`：装到员工上。`via` 说走哪条路：技能的授予、主人把自己的应用或站点预置给自己的员工（只给只读
 *   动作）、管理员的授予（整个应用）。
 * - `connect-first`：个人账号应用，你还没连（或要重连）账号，先去连。
 * - `add-first`：目录里的条目，站点没有预置、你自己也还没加，先去应用页把它加到「我的应用」。人人都有。
 *   站点的预置用站点账号、你装不上时也是它，带 `besideSitePreset`：加的是你自己的一份。
 * - `unavailable`：现在装不上，`reason` 写为什么（应用没设置好、管理员关掉了你自己装、共用账号的预置只给
 *   管理员的员工）。
 */
export type MarketAction =
  | { kind: "install"; via: "skill" | "give" | "admin" }
  | { kind: "connect-first"; appKey: string }
  | {
      kind: "add-first";
      appKey: string;
      /**
       * 站点已经有这个应用，但那一份用站点的账号、只给管理员的员工（用户 2026-12-04 定）：先加的是你自己的
       * 一份。没人加过的目录条目不带这个字段。
       */
      besideSitePreset?: true;
    }
  | { kind: "unavailable"; reason: string };

/**
 * 这一项在你的一位员工身上：装了没有；装不上这一位时 `refusal` 写为什么（发布出去的员工只能用站点预置，
 * 你自己的应用装不上它）。能装时不带这个字段。
 */
export type MarketBotState = {
  agentId: string;
  installed: boolean;
  refusal?: string;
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
   * 技能与还没添加的目录条目为 `[]`。「admin」整个应用一起装，就按它提交。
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
  /** 你自己是主人的员工，管理员也一样。按名字排序。 */
  bots: MarketBot[];
  items: MarketItem[];
};
