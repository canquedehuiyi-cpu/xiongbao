import { IconPencil, IconSettings } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { SearchBox } from "@/components/layout/search-box";
import { SegmentedTabs } from "@/components/layout/segmented-tabs";
import {
  CARD_FACE,
  NoMatch,
  Pager,
  QueryState,
  SectionHead,
  TabEmpty,
  Tag,
} from "@/components/resources/resource-kit";
import { TranslateButton } from "@/components/translations/translate-button";
import { buttonVariants } from "@/components/ui/button";
import { marketQueryOptions } from "@/lib/market/queries";
import { useZh } from "@/lib/translations/queries";
import { cn } from "@/lib/utils";
import {
  MARKET_CATEGORY_LABEL,
  type MarketCategory,
  type MarketItem,
} from "../../../../shared/plugin-market";
import { installedCount, MarketCard } from "./market-card";
import { MarketSheet } from "./market-sheet";

/** 市场的三个页签：插件、技能、连接器（地址 `/capabilities/<tab>`）。 */
export type MarketTab = "plugins" | "skills" | "connectors";

/** 市场页的地址参数，三个页签同形，刷新和返回能回到原处。 */
export type MarketSearch = {
  view?: "market" | "mine";
  category?: string;
  page?: number;
  q?: string;
};

/** 每页 20 张卡片（设计 §5.1），翻页在前端做。 */
const PAGE_SIZE = 20;

/**
 * 每个页签自己的字。「插件市场 / 我的插件」是能力市场按用户 2026-12-04 的要求恢复的名字
 * （docs/specs/2026-12-04-capability-market-design.md §5.1）。
 */
const WORDS: Record<
  MarketTab,
  {
    noun: string;
    market: string;
    mine: string;
    manage: string;
    categories: MarketCategory[];
  }
> = {
  plugins: {
    noun: "插件",
    market: "插件市场",
    mine: "我的插件",
    manage: "管理插件",
    categories: ["builtin", "open", "brokered", "custom"],
  },
  skills: {
    noun: "技能",
    market: "技能市场",
    mine: "我的技能",
    manage: "管理技能",
    categories: ["team-skill", "my-skill"],
  },
  connectors: {
    noun: "连接器",
    market: "连接器市场",
    mine: "我的连接器",
    manage: "管理连接器",
    categories: ["personal", "team"],
  },
};

function isCategory(
  tab: MarketTab,
  value: string | undefined,
): value is MarketCategory {
  return (WORDS[tab].categories as string[]).includes(value ?? "");
}

function matches(
  item: MarketItem,
  query: string,
  zh: (text: string) => string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [zh(item.title), zh(item.summary), item.source, item.ref].some(
    (text) => text.toLowerCase().includes(needle),
  );
}

/** 管理员右上的「管理…」，去设置里管这一类的那一页。 */
function ManageLink({ tab, label }: { tab: MarketTab; label: string }) {
  const className = buttonVariants({ variant: "outline" });
  const body = (
    <>
      <IconSettings />
      {label}
    </>
  );
  if (tab === "skills")
    return (
      <Link className={className} to="/settings/connections/skills">
        {body}
      </Link>
    );
  if (tab === "connectors")
    return (
      <Link
        className={className}
        hash="team-apps"
        to="/settings/connections/apps"
      >
        {body}
      </Link>
    );
  return (
    <Link className={className} to="/settings/connections/apps">
      {body}
    </Link>
  );
}

/**
 * 能力 › 插件、技能、连接器共用的市场（设计 §5.1，照最初的 `plugins-tab.tsx`）：上面「…市场 / 我的…」
 * 切换，管理员在右边多「管理…」；左栏搜索与本页签的分类（带数量，选中的红边），右边三列卡片，每页 20 张。
 * 点卡片开详情抽屉，装给员工、从员工身上拿掉都在抽屉和它的选员工弹窗里。
 *
 * 这一页画在 `CapabilitiesShell` 的 `PageShell`（`width="workbench"`）里，用的是工作台的卡片网格和
 * `resource-kit`，不是设置页的 `PageRows` 行：应用、技能靠图标和名字挑，和知识库、WakerFlow 这些页签一样。
 *
 * 地址参数只写自己认识的四个：技能页签的 `search` 可能带着个人版旧地址的 `legacy`，团队版不该把它写回地址。
 */
export function MarketScreen({
  tab,
  search,
  onSearch,
}: {
  tab: MarketTab;
  search: MarketSearch;
  onSearch: (search: MarketSearch) => void;
}) {
  const market = useQuery(marketQueryOptions());
  const zh = useZh();
  /** 打开的那一项按引用记，每次从最新的一次读里取，装上、拿掉后抽屉跟着刷新。 */
  const [openRef, setOpenRef] = useState<string | null>(null);
  const words = WORDS[tab];
  const view = search.view ?? "market";
  const category = isCategory(tab, search.category) ? search.category : null;
  const query = search.q ?? "";

  const patch = (next: MarketSearch) => {
    const merged: MarketSearch = {
      view: search.view,
      category: search.category,
      page: search.page,
      q: search.q,
      ...next,
    };
    onSearch({
      ...(merged.view === "mine" ? { view: "mine" as const } : {}),
      ...(merged.category ? { category: merged.category } : {}),
      ...(merged.page && merged.page > 1 ? { page: merged.page } : {}),
      ...(merged.q ? { q: merged.q } : {}),
    });
  };

  const isAdmin = market.data?.isAdmin ?? false;
  const bots = market.data?.bots ?? [];
  const inTab = (market.data?.items ?? []).filter((item) => item.tab === tab);
  const mine = inTab.filter((item) => installedCount(item) > 0);
  const scoped = view === "mine" ? mine : inTab;
  const searched = scoped.filter((item) => matches(item, query, zh));
  const shown = category
    ? searched.filter((item) => item.category === category)
    : searched;
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, search.page ?? 1), pages);
  const paged = shown.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const opened = inTab.find((item) => item.ref === openRef) ?? null;

  return (
    <>
      <div className="mt-[22px] mb-[9px] flex flex-wrap items-center justify-between gap-[10px]">
        <SegmentedTabs
          label={`${words.noun}范围`}
          onValueChange={(next) =>
            patch({ view: next, category: undefined, page: undefined })
          }
          tabs={[
            {
              value: "market" as const,
              label: words.market,
              ...(market.data ? { count: inTab.length } : {}),
            },
            {
              value: "mine" as const,
              label: words.mine,
              ...(market.data ? { count: mine.length } : {}),
            },
          ]}
          value={view}
        />
        <div className="flex flex-wrap items-center gap-[7px]">
          {tab === "skills" ? (
            <Link
              className={buttonVariants({ variant: "outline" })}
              search={{ new: true }}
              to="/settings/connections/skills"
            >
              <IconPencil />
              撰写技能
            </Link>
          ) : null}
          {isAdmin ? <ManageLink label={words.manage} tab={tab} /> : null}
        </div>
      </div>
      <QueryState label={`读不到${words.market}`} query={market}>
        {scoped.length === 0 ? (
          view === "market" ? (
            <TabEmpty
              description={`团队添加的${words.noun}会出现在这里。`}
              title={`${words.market}里还没有${words.noun}`}
            />
          ) : (
            <TabEmpty
              description={`在${words.market}里选一个，装给你的员工。`}
              title={`你的员工还没装${words.noun}`}
            />
          )
        ) : (
          <div className="grid grid-cols-1 gap-[12px] min-[791px]:grid-cols-[155px_minmax(0,1fr)]">
            <div
              className={cn(
                CARD_FACE,
                "flex flex-col gap-[6px] self-start px-[7px] py-[9px]",
              )}
              data-slot="market-rail"
            >
              <SearchBox
                className="h-[31px] w-full"
                label={`搜索${words.noun}`}
                onValueChange={(value) =>
                  patch({ q: value || undefined, page: undefined })
                }
                placeholder={`搜索${words.noun}`}
                value={query}
              />
              <CategoryRail
                categories={words.categories}
                items={searched}
                label={`${words.noun}分类`}
                onChange={(next) =>
                  patch({ category: next ?? undefined, page: undefined })
                }
                value={category}
              />
            </div>
            <div className="@container min-w-0">
              <SectionHead
                aside={
                  <Tag>
                    {shown.length} 个{words.noun}
                  </Tag>
                }
                title={category ? MARKET_CATEGORY_LABEL[category] : "全部分类"}
              />
              {shown.length === 0 ? (
                <NoMatch
                  onClear={() =>
                    patch({
                      q: undefined,
                      category: undefined,
                      page: undefined,
                    })
                  }
                  title={`没有匹配的${words.noun}`}
                />
              ) : (
                <>
                  <TranslateButton
                    also={paged.map((item) => item.title)}
                    className="mb-[9px]"
                    texts={paged.map((item) => item.summary)}
                    what={`这一页${words.noun}的名字和简介`}
                  />
                  <ul
                    aria-label={`${words.noun}列表`}
                    className="grid grid-cols-1 gap-[9px] @min-[400px]:grid-cols-2 @min-[600px]:grid-cols-3"
                  >
                    {paged.map((item) => (
                      <MarketCard
                        item={item}
                        key={item.ref}
                        onOpen={() => setOpenRef(item.ref)}
                      />
                    ))}
                  </ul>
                  <Pager
                    onPage={(next) => patch({ page: next })}
                    page={current}
                    pages={pages}
                  />
                </>
              )}
            </div>
          </div>
        )}
      </QueryState>
      <MarketSheet bots={bots} item={opened} onClose={() => setOpenRef(null)} />
    </>
  );
}

/** 左栏：「全部」，然后本页签里有东西的每个分类，各带数量；选中的左边一道红。 */
function CategoryRail({
  categories,
  items,
  value,
  label,
  onChange,
}: {
  categories: MarketCategory[];
  items: MarketItem[];
  value: MarketCategory | null;
  label: string;
  onChange: (value: MarketCategory | null) => void;
}) {
  const counts = new Map<MarketCategory, number>();
  for (const item of items)
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  const rows: { id: MarketCategory | null; label: string; count: number }[] = [
    { id: null, label: "全部", count: items.length },
    ...categories
      .filter((id) => counts.has(id) || id === value)
      .map((id) => ({
        id,
        label: MARKET_CATEGORY_LABEL[id],
        count: counts.get(id) ?? 0,
      })),
  ];
  return (
    <nav
      aria-label={label}
      // 面板里是一列；790px 及以下折成一行可换行的小块，照参考稿。
      className="flex flex-row flex-wrap gap-[4px] min-[791px]:flex-col min-[791px]:gap-[2px]"
    >
      {rows.map((row) => {
        const selected = row.id === value;
        return (
          <button
            aria-pressed={selected}
            className={cn(
              "flex min-h-[30px] items-center justify-between gap-[8px] rounded-[7px] px-[8px] py-[6px] text-left text-[12px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 motion-reduce:transition-none",
              selected
                ? "bg-foreground/[0.047] font-medium text-foreground shadow-[inset_2px_0_0_var(--signal)]"
                : "text-muted-foreground hover:bg-foreground/[0.03] hover:text-foreground",
            )}
            key={row.id ?? "all"}
            onClick={() => onChange(row.id)}
            type="button"
          >
            <span>{row.label}</span>
            <span
              className={cn(
                "tabular-nums",
                selected ? "text-foreground/90" : "text-faint",
              )}
            >
              {row.count}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
