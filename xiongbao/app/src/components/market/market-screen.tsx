/** 市场的三个页签：插件、技能、连接器（地址 `/capabilities/<tab>`）。 */
export type MarketTab = "plugins" | "skills" | "connectors";

/** 市场页的地址参数，三个页签同形，刷新和返回能回到原处。 */
export type MarketSearch = {
  view?: "market" | "mine";
  category?: string;
  page?: number;
  q?: string;
};

const MARKET_TITLES: Record<MarketTab, string> = {
  plugins: "插件",
  skills: "技能",
  connectors: "连接器",
};

/**
 * 能力 › 插件、技能、连接器共用的市场页。这里先只画标题，列表、分类、卡片与详情抽屉在后面的任务里接上
 * （`lib/market/queries.ts` 已有数据）。
 */
export function MarketScreen({
  tab,
}: {
  tab: MarketTab;
  search: MarketSearch;
  onSearch: (search: MarketSearch) => void;
}) {
  return <h2 className="font-semibold text-lg">{MARKET_TITLES[tab]}</h2>;
}
