/**
 * Where an old `/agents` link goes now that the roster and each Bot's page replaced it.
 *
 * Old links are not only bookmarks: the model was told a new Bot's profile is at
 * `/agents?agent=<id>`, and that sentence is in conversations people still scroll back through.
 */
export function legacyAgentsTarget(search: { new?: boolean; agent?: string }) {
  if (search.new === true) {
    return { to: "/bots", search: { new: true }, replace: true } as const;
  }
  if (search.agent) {
    return {
      to: "/bots/$agentId",
      params: { agentId: search.agent },
      replace: true,
    } as const;
  }
  return { to: "/bots", replace: true } as const;
}

/**
 * The pages that left the sidebar, and where their contents went. What was about one Bot is on that
 * Bot's page; what was the person's own is in Settings.
 *
 * 熊宝版：`/reachability`（@Waker）不搬走，仍是主导航里的跨员工总览；`/responsibilities` 只有带
 * `?agent=` 时才转到那位员工的长期职责分页（`legacyResponsibilitiesTarget`），不带时仍是全量页。其余是熊宝
 * 自己的旧地址，搬进新的页面结构后（M5b）在这里统一维护。`/plans` 是服务端 `upgradeUrl` 的契约，所以只能
 * 重定向、不能删。
 */
export const LEGACY_PAGES = {
  "/memory": "/capabilities/memory",
  "/knowledge": "/capabilities/knowledge",
  "/role-templates": "/capabilities/roles",
  "/plans": "/settings/plans",
} as const;

/** `/wakers`（员工管理）的地址参数，和 `components/wakers/wakers-search.ts` 的 `WakersSearch` 同形。 */
type LegacyWakersSearch = {
  tab?: "groups";
  q?: string;
  status?: "working" | "resting" | "paused" | "unknown";
  role?: string;
  env?: "device" | "unbound";
  sort?: "name" | "recent" | "tasks";
  view?: "list";
  new?: true;
  agent?: string;
};

/**
 * `/wakers` → `/bots`。筛选、排序、群组页签和新建员工都照带；`?agent=<id>` 原来打开那位员工的编辑框，
 * 现在去那位员工自己的页面（同 `/agents?agent=`）。新建优先，和 `/agents` 一样。
 */
export function legacyWakersTarget(search: LegacyWakersSearch) {
  const { agent, ...wall } = search;
  if (agent && !wall.new) {
    return {
      to: "/bots/$agentId",
      params: { agentId: agent },
      replace: true,
    } as const;
  }
  return { to: "/bots", search: wall, replace: true } as const;
}

/** `/wakers/$agentId`（员工详情）→ `/bots/$agentId`。 */
export function legacyWakerTarget(agentId: string) {
  return {
    to: "/bots/$agentId",
    params: { agentId },
    replace: true,
  } as const;
}

/** `/assemble/$agentId`（装配）→ 那位员工的「设置」分页。 */
export function legacyAssembleTarget(agentId: string) {
  return {
    to: "/bots/$agentId/setup",
    params: { agentId },
    replace: true,
  } as const;
}

/** `/responsibilities?agent=X` → 那位员工的「长期职责」分页；不带 `agent` 时返回 null，页面照旧。 */
export function legacyResponsibilitiesTarget(search: { agent?: string }) {
  if (!search.agent) return null;
  return {
    to: "/bots/$agentId/responsibilities",
    params: { agentId: search.agent },
    replace: true,
  } as const;
}

/** `/resources?tab=` 的页签，和 `components/resources/resource-tabs.tsx` 的 `ResourceTab` 同名。 */
export type LegacyResourceTab =
  | "plugins"
  | "skills"
  | "connectors"
  | "knowledge"
  | "wakerflows"
  | "projects"
  | "models"
  | "components"
  | "sources";

/** 每个旧页签现在的地址。信息源与记忆（sources）进「记忆」；连接器进「连接」页。 */
export const LEGACY_RESOURCE_TABS = {
  // 能力 › 插件归档（A52）：应用目录三份合一，落在连接子页（U62；插件页签自己的旧地址是 U17）。
  plugins: "/settings/connections/apps",
  // 技能搬到 设置 › 连接与技能 › 技能（U62 的技能那一格，Task 24；能力页签自己的旧地址是 U29）。
  skills: "/settings/connections/skills",
  connectors: "/settings/connections/apps",
  knowledge: "/capabilities/knowledge",
  wakerflows: "/capabilities/wakerflows",
  projects: "/capabilities/projects",
  // 模型库搬去了 设置 › 员工与模型（落在 `#model-library`，见 `legacyResourcesTarget`）。
  models: "/settings/models",
  // 组件搬去了 设置 › 员工与模型 › 界面组件（U37）。
  components: "/settings/models/components",
  sources: "/capabilities/memory",
} as const satisfies Record<LegacyResourceTab, string>;

type LegacyResourcesSearch = {
  tab?: LegacyResourceTab;
  view?: "market" | "mine";
  category?: string;
  page?: number;
  q?: string;
  new?: true;
  edit?: string;
};

/**
 * `/resources?tab=X` → 对应的能力页签（不带 `tab` 是原来的插件页签，现在落在连接子页）。每个页签自己的参数照带：
 * 插件只剩搜索词 `q`（同 U17；市场、分类、分页随插件页签一起归档），技能的 `new,edit`，知识库、WakerFlow 的
 * `q`；组件搬去了 设置 › 员工与模型 › 界面组件（不带搜索词）。
 */
export function legacyResourcesTarget(search: LegacyResourcesSearch) {
  const { tab = "plugins", q } = search;
  const query = q ? { q } : {};
  switch (tab) {
    case "plugins":
      return {
        to: LEGACY_RESOURCE_TABS.plugins,
        search: query,
        replace: true,
      } as const;
    case "skills":
      return legacySkillsTarget(search);
    case "knowledge":
    case "wakerflows":
      return {
        to: LEGACY_RESOURCE_TABS[tab],
        search: query,
        replace: true,
      } as const;
    case "models":
      return {
        to: LEGACY_RESOURCE_TABS.models,
        hash: "model-library",
        replace: true,
      } as const;
    case "connectors":
    case "projects":
    case "components":
    case "sources":
      return { to: LEGACY_RESOURCE_TABS[tab], replace: true } as const;
  }
}

/**
 * `/resources?tab=skills` → 设置 › 连接与技能 › 技能，写技能的 `new` 和正在改的 `edit` 照带。`/skills` 自己由旧地址表
 * 转（U30），同样带这两个。
 */
export function legacySkillsTarget(search: { new?: true; edit?: string }) {
  return {
    to: LEGACY_RESOURCE_TABS.skills,
    search: {
      ...(search.new ? { new: true } : {}),
      ...(search.edit ? { edit: search.edit } : {}),
    },
    replace: true,
  } as const;
}
