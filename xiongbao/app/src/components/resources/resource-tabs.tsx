import {
  type Icon,
  IconArrowRight,
  IconArrowUpRight,
  IconFolder,
  IconGitBranch,
  IconNotebook,
  IconPlug,
  IconPuzzle,
  IconSparkles,
} from "@tabler/icons-react";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { cn } from "@/lib/utils";
import { CARD_FACE, ResourceSymbol, SectionHead } from "./resource-kit";

/**
 * 能力的页签（M5b：`/capabilities/*` 结构，熊宝的「资源入口」画法）。
 *
 * 每个页签是自己的地址（`capabilities.<tab>.tsx`），所以页签是链接，不是 `role="tab"`：刷新、后退、
 * 新标签页打开、分享链接都落在同一页签上。前三个画成「资源入口」的三格面板，各带一句它是做什么的；后几个是
 * 标题行右侧的小链接。技能、插件、连接器的页面在 设置 › 连接与技能（A52、A53），这里另有一组「能力市场」入口
 * 链过去（`CAPABILITY_MARKET`），见那里的说明。
 */
export const CAPABILITY_TABS = [
  {
    to: "/capabilities/knowledge",
    label: "知识库",
    description: "为员工准备可查阅的资料",
    icon: IconNotebook,
  },
  {
    to: "/capabilities/wakerflows",
    label: "WakerFlow",
    description: "把多步工作编排成流程",
    icon: IconGitBranch,
  },
  {
    to: "/capabilities/projects",
    label: "公开项目",
    description: "员工可在设备上共用的项目",
    icon: IconFolder,
  },
] as const satisfies readonly {
  to: string;
  label: string;
  description: string;
  icon: Icon;
}[];

export const MORE_CAPABILITY_TABS = [
  { to: "/capabilities/memory", label: "记忆与信息源" },
  { to: "/capabilities/roles", label: "角色模板" },
  // P4：员工级「被给了什么」一览（技能档位徽章、待绑定连接器、团队 4b 接入）。
  { to: "/capabilities/mine", label: "我的" },
] as const satisfies readonly { to: string; label: string }[];

/**
 * 能力市场：技能、插件、连接器（用户 2026-12-02：三样都属于能力，要能在能力里找到）。页面本身只有一份，在
 * 设置 › 连接与技能，这里只是入口：点了去那一页，不在能力里另画一份，所以它们不是能力的页签
 * （`ALL_CAPABILITY_TABS` 不收它们，永远不会是「当前页签」）。插件和连接器在同一个连接子页上，连接器落在
 * 「员工可用的连接器」一节（`#connectors`）。
 */
export const CAPABILITY_MARKET = [
  {
    to: "/settings/connections/skills",
    label: "技能",
    description: "在 设置 › 连接与技能 › 技能 打开",
    icon: IconSparkles,
  },
  {
    to: "/settings/connections/apps",
    label: "插件",
    description: "在 设置 › 连接与技能 › 连接 打开",
    icon: IconPuzzle,
  },
  {
    to: "/settings/connections/apps",
    hash: "connectors",
    label: "连接器",
    description: "在 设置 › 连接与技能 › 连接 的「员工可用的连接器」打开",
    icon: IconPlug,
  },
] as const satisfies readonly {
  to: string;
  hash?: string;
  label: string;
  description: string;
  icon: Icon;
}[];

export type CapabilityTab =
  | (typeof CAPABILITY_TABS)[number]
  | (typeof MORE_CAPABILITY_TABS)[number];

export const ALL_CAPABILITY_TABS: readonly CapabilityTab[] = [
  ...CAPABILITY_TABS,
  ...MORE_CAPABILITY_TABS,
];

/**
 * 当前地址落在哪个页签上。模糊匹配，所以 `/capabilities/knowledge?q=x` 这类页签下面的状态仍点亮它；
 * 不在任何页签上时是 undefined。
 */
export function useCurrentCapabilityTab(): CapabilityTab | undefined {
  const matchRoute = useMatchRoute();
  return ALL_CAPABILITY_TABS.find((tab) =>
    matchRoute({ to: tab.to, fuzzy: true }),
  );
}

const HEADING_ID = "capabilities-entry-heading";
const MARKET_HEADING_ID = "capabilities-market-heading";
const tabSlug = (to: string) => to.split("/").pop();
const labelId = (to: string) => `capabilities-tab-${tabSlug(to)}-label`;
const descriptionId = (to: string) => `capabilities-tab-${tabSlug(to)}-desc`;

/**
 * 「资源入口」(docs/design/ios-studio, 05-能力与资源.png)：三个入口是一整块面板，用细线分成三格（模型库搬去了
 * 设置 › 员工与模型，插件、技能并进了 设置 › 连接与技能）——左上 33px 图标底板，下面 13px 粗体名字，右下一个
 * 箭头。当前格底边一道 2px 红线、红色图标、底色略亮；三格在窄屏上也排成一行（每格约 110px，名字放得下，折成
 * 两行会剩一格孤零零地占半行）。熊宝自己的入口是分区标题行
 * 右侧的小链接（「记忆与信息源 · 角色模板 · 我的」），当前那个加下划线。
 *
 * 全部是导航链接（`<nav>`），当前页签带 `aria-current="page"`；格子的名字由它的名字那一行给
 * （`aria-labelledby`），当前格的那句说明是它的 `aria-describedby`（读出来，不画出来），所以链接的名字就是
 * 页签名本身；箭头是装饰（`aria-hidden`）。
 */
export function CapabilityTabs() {
  const current = useCurrentCapabilityTab();

  return (
    <>
      <section aria-labelledby={HEADING_ID} className="relative mt-[5px]">
        <SectionHead id={HEADING_ID} title="资源入口" />
        <nav aria-label="能力">
          <div
            className={cn(
              CARD_FACE,
              "grid grid-cols-3 overflow-hidden rounded-[14px]",
            )}
            data-slot="resource-entry-cards"
          >
            {CAPABILITY_TABS.map((tab, index) => {
              const selected = tab === current;
              const Glyph = tab.icon;
              return (
                <Link
                  aria-current={selected ? "page" : undefined}
                  aria-describedby={
                    selected ? descriptionId(tab.to) : undefined
                  }
                  aria-labelledby={labelId(tab.to)}
                  className={cn(
                    "relative flex min-h-[86px] min-w-0 flex-col items-start px-[11px] pt-[9px] pb-[11px] text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset motion-reduce:transition-none",
                    // Hairlines between cells: one row of three at every width.
                    index > 0 ? "border-border border-l" : null,
                    selected
                      ? "bg-foreground/[0.03] shadow-[inset_0_-2px_0_var(--signal)]"
                      : "hover:bg-foreground/[0.02]",
                  )}
                  data-state={selected ? "active" : "idle"}
                  key={tab.to}
                  to={tab.to}
                >
                  <ResourceSymbol active={selected}>
                    <Glyph stroke={1.6} />
                  </ResourceSymbol>
                  <span
                    className="mt-[6px] max-w-full truncate pr-[14px] font-bold text-[13px] text-foreground leading-[18px]"
                    data-slot="entry-label"
                    id={labelId(tab.to)}
                  >
                    {tab.label}
                  </span>
                  {selected ? (
                    <span
                      className="sr-only"
                      data-slot="entry-description"
                      id={descriptionId(tab.to)}
                    >
                      {tab.description}
                    </span>
                  ) : null}
                  <IconArrowRight
                    aria-hidden="true"
                    className={cn(
                      "absolute right-[9px] bottom-[11px] size-[13px]",
                      selected ? "text-foreground/80" : "text-faint",
                    )}
                    data-slot="entry-arrow"
                    data-state={selected ? "active" : "idle"}
                    stroke={1.8}
                  />
                </Link>
              );
            })}
          </div>
          <div
            // On the title's line, right-aligned: the section's own secondary entries.
            className="absolute top-0 right-0 flex h-[26px] max-w-[calc(100%-90px)] items-center justify-end gap-x-[2px] overflow-hidden text-[12px]"
            data-slot="resource-more-tabs"
          >
            {MORE_CAPABILITY_TABS.map((tab, index) => {
              const selected = tab === current;
              return (
                <span
                  className="flex min-w-0 items-center gap-x-[2px]"
                  key={tab.to}
                >
                  {index > 0 ? (
                    <span aria-hidden="true" className="text-faint">
                      ·
                    </span>
                  ) : null}
                  <Link
                    aria-current={selected ? "page" : undefined}
                    className={cn(
                      "inline-flex h-[24px] items-center whitespace-nowrap rounded-[7px] px-[4px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 motion-reduce:transition-none",
                      selected
                        ? "font-semibold text-foreground underline decoration-2 decoration-signal underline-offset-[6px]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    to={tab.to}
                  >
                    {tab.label}
                  </Link>
                </span>
              );
            })}
          </div>
        </nav>
      </section>
      <CapabilityMarket />
    </>
  );
}

/**
 * 能力市场（`CAPABILITY_MARKET`）：和资源入口同一种三格面板，排在它下面。格子都去设置里的页面，所以没有「当前」格；
 * 右下角是斜上箭头（去别处），不是资源入口的右箭头。去哪里是链接的说明（`aria-describedby`），读出来，不画出来。
 */
function CapabilityMarket() {
  return (
    <section
      aria-labelledby={MARKET_HEADING_ID}
      className="mt-[18px]"
      data-slot="capability-market"
    >
      <SectionHead id={MARKET_HEADING_ID} title="能力市场" />
      <nav aria-label="能力市场">
        <div
          className={cn(
            CARD_FACE,
            "grid grid-cols-3 overflow-hidden rounded-[14px]",
          )}
          data-slot="capability-market-cards"
        >
          {CAPABILITY_MARKET.map((entry, index) => {
            const Glyph = entry.icon;
            const id = `capabilities-market-${index}`;
            return (
              <Link
                aria-describedby={`${id}-desc`}
                aria-labelledby={`${id}-label`}
                className={cn(
                  "relative flex min-h-[86px] min-w-0 flex-col items-start px-[11px] pt-[9px] pb-[11px] text-left outline-none transition-colors hover:bg-foreground/[0.02] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset motion-reduce:transition-none",
                  index > 0 ? "border-border border-l" : null,
                )}
                hash={"hash" in entry ? entry.hash : undefined}
                key={entry.label}
                to={entry.to}
              >
                <ResourceSymbol>
                  <Glyph stroke={1.6} />
                </ResourceSymbol>
                <span
                  className="mt-[6px] max-w-full truncate pr-[14px] font-bold text-[13px] text-foreground leading-[18px]"
                  data-slot="entry-label"
                  id={`${id}-label`}
                >
                  {entry.label}
                </span>
                <span
                  className="sr-only"
                  data-slot="entry-description"
                  id={`${id}-desc`}
                >
                  {entry.description}
                </span>
                <IconArrowUpRight
                  aria-hidden="true"
                  className="absolute right-[9px] bottom-[11px] size-[13px] text-faint"
                  data-slot="entry-arrow"
                  stroke={1.8}
                />
              </Link>
            );
          })}
        </div>
      </nav>
    </section>
  );
}

/*
 * ── 旧地址 `/resources?tab=` ──────────────────────────────────────────────────────────────────
 *
 * 能力与资源原来是一页九个页签，选中的是 `?tab=`。地址保留成重定向（`routes/_authed/_app/resources.tsx`，
 * 去向见 `lib/agents/legacy-routes.ts` 的 `legacyResourcesTarget`），这里只留它的地址参数校验：旧链接、
 * 书签和对话历史里的 `/resources?tab=…` 照样能解析，每个页签自己的参数照带。
 */
const LEGACY_RESOURCE_TABS = [
  "plugins",
  "skills",
  "connectors",
  "knowledge",
  "wakerflows",
  "projects",
  "models",
  "components",
  "sources",
] as const;

export type ResourceTab = (typeof LEGACY_RESOURCE_TABS)[number];

export function isResourceTab(value: unknown): value is ResourceTab {
  return LEGACY_RESOURCE_TABS.some((tab) => tab === value);
}

export type ResourcesSearch = {
  tab?: ResourceTab;
  view?: "market" | "mine";
  category?: string;
  page?: number;
  q?: string;
  /** 技能: the authoring panel is open. */
  new?: true;
  /** 技能: the slug being edited. */
  edit?: string;
};

export function resourcesSearch(
  search: Record<string, unknown>,
): ResourcesSearch {
  const page = Number(search.page);
  // A numeric slug arrives as a number: the default search parser reads `?edit=42` as JSON.
  const edit =
    typeof search.edit === "number" ? String(search.edit) : search.edit;
  const q = typeof search.q === "number" ? String(search.q) : search.q;
  return {
    ...(isResourceTab(search.tab) ? { tab: search.tab } : {}),
    ...(search.view === "market" || search.view === "mine"
      ? { view: search.view }
      : {}),
    ...(typeof search.category === "string" && search.category
      ? { category: search.category }
      : {}),
    ...(Number.isInteger(page) && page > 1 ? { page } : {}),
    ...(typeof q === "string" && q ? { q } : {}),
    ...(search.new === true || search.new === "true"
      ? { new: true as const }
      : {}),
    ...(typeof edit === "string" && edit ? { edit } : {}),
  };
}
