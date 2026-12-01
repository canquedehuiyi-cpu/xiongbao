import { redirect } from "@tanstack/react-router";
import { searchText } from "@/lib/search-text";

/**
 * 旧地址换成新地址的那一张表（设计 §7）。
 *
 * 路由的重定向、服务器发来的旧地址（`movedHref`）、应用内链接的静态扫描都读它，所以一个旧地址只在这里
 * 写一次。后续每个 PR 往 `SETTINGS_MOVES` 末尾（同前缀的具体地址排在参数地址前面）加自己那批行，并给
 * `tests/settings-moves.test.tsx` 加对应的用例。
 */
export type SettingsMove = {
  /** §7 的行号，如 "U51" */
  id: string;
  /** 旧地址模式：`$name` 匹配一段；结尾 `/$` 匹配余下全部（可为空） */
  from: string;
  /** 新地址模式，引用 from 里同名参数；`$` 引用余下部分 */
  to: string;
  hash?: string;
  /** "all" 原样带全部查询参数；数组只带这些；省略不带 */
  search?: "all" | readonly string[];
  /** 只在满足时转（U41：带 focus） */
  only?: (search: Record<string, unknown>) => boolean;
  /**
   * §3.2 外部依赖的地址：服务器发来的（配额报错、部署清单、动作推演）和厂商记着的授权回跳。这些旧地址
   * 永远会再来，行不能删。`tests/settings-moves.test.tsx` 从服务器源码里读出它发的每个页面地址，逐个核对。
   */
  kept?: true;
};

/**
 * 先写的先匹配：具体地址必须排在同前缀的参数地址前面（U14/U15 在 U10 前，
 * `/settings/plugins/composio` 在 `/settings/plugins/$` 前）。
 */
export const SETTINGS_MOVES: readonly SettingsMove[] = [
  // 服务端配额报错里的 `upgradeUrl`，前端 lib/client.ts 也按它走。
  { id: "U01", from: "/plans", to: "/settings/plans", kept: true },
  // 部署清单（server/src/setup/checklist.ts）与动作推演（server/src/what-if-check.ts）发来的电脑页。
  {
    id: "U51",
    from: "/admin/computers",
    to: "/settings/devices",
    hash: "team-computers",
    kept: true,
  },
  // 部署清单发来的个人版电脑页。
  {
    id: "U52",
    from: "/settings/computer",
    to: "/settings/devices",
    hash: "this-computer",
    kept: true,
  },
  // 审批收件箱搬回 /approvals：群里「去审批」带着 focus 的旧链接。不带 focus 的 /settings/approvals 是审批与安全页本身。
  {
    id: "U41",
    from: "/settings/approvals",
    to: "/approvals",
    search: ["focus"],
    only: (search) => typeof search.focus === "string",
  },
  // 审批与安全的子页（Task 11）。U42、U45 也是动作推演（server/src/what-if-check.ts）发来的地址。
  {
    id: "U42",
    from: "/admin/approvals",
    to: "/settings/approvals",
    hash: "team-approvals",
    kept: true,
  },
  {
    id: "U43",
    from: "/admin/approvals/guidance",
    to: "/settings/approvals/guidance",
  },
  {
    id: "U44",
    from: "/admin/approvals/describe",
    to: "/settings/approvals/describe",
  },
  {
    id: "U45",
    from: "/admin/boundaries",
    to: "/settings/approvals/boundaries",
    kept: true,
  },
  // 具体的 /new 排在参数的 /$index 前面。
  {
    id: "U46",
    from: "/admin/boundaries/new",
    to: "/settings/approvals/boundaries/new",
  },
  {
    id: "U47",
    from: "/admin/boundaries/$index",
    to: "/settings/approvals/boundaries/$index",
  },
  // 审计记录读 `?bot=`（某位员工的记录），动作推演读 `?action=`（推演一条动作）：旧链接带着它们来。
  {
    id: "U48",
    from: "/admin/audit",
    to: "/settings/approvals/audit",
    search: ["bot"],
  },
  {
    id: "U49",
    from: "/settings/activity",
    to: "/settings/approvals/audit",
    search: ["bot"],
  },
  {
    id: "U50",
    from: "/admin/what-if",
    to: "/settings/approvals/what-if",
    search: ["action"],
  },
  // 员工与模型（Task 19）：能力 › 模型库与管理 › 模型提供方都并进 /settings/models。
  {
    id: "U33",
    from: "/capabilities/models",
    to: "/settings/models",
    hash: "model-library",
  },
  {
    id: "U34",
    from: "/admin/providers",
    to: "/settings/models",
    hash: "team-models",
  },
  // 界面组件与试验台（Task 20）：设置 › 组件展示、能力 › 组件、管理 › 界面组件与试验台并进 员工与模型 之下。
  // 能力页那一份带的 `?q=` 搜索词不带走：新的列表页没有搜索框。
  {
    id: "U36",
    from: "/settings/components-gallery/$name",
    to: "/settings/models/components/$name",
  },
  {
    id: "U35",
    from: "/settings/components-gallery",
    to: "/settings/models/components",
  },
  {
    id: "U37",
    from: "/capabilities/components",
    to: "/settings/models/components",
  },
  {
    id: "U39",
    from: "/admin/components/$name",
    to: "/settings/models/components/$name",
  },
  {
    id: "U38",
    from: "/admin/components",
    to: "/settings/models/components",
  },
  {
    id: "U40",
    from: "/admin/playground",
    to: "/settings/models/playground",
  },
  // 连接与技能（Task 21）：`/connections` 是授权失败的回跳地址（厂商记着它），参数一个不丢地带走。
  {
    id: "U04",
    from: "/connections",
    to: "/settings/connections/apps",
    search: "all",
    kept: true,
  },
  // 动作推演（server/src/what-if-check.ts）发来的插件页：管理 › 插件并进连接子页的团队的应用一节。
  {
    id: "U11",
    from: "/admin/plugins",
    to: "/settings/connections/apps",
    hash: "team-apps",
    kept: true,
  },
  /*
   * 应用页、工具页、员工页与目录页（Task 22）：都搬到连接子页下面。应用页与管理员插件页合成一页，管理员
   * 的部分是它的「团队设置」一节。
   *
   * 迁移前发出去的授权，厂商记着旧的 `/settings/connected-accounts` 回跳地址：那两页只读这几个参数，照带。
   */
  {
    id: "U02",
    from: "/settings/connected-accounts",
    to: "/settings/connections/apps",
    search: ["connected", "authorized", "linked"],
    kept: true,
  },
  {
    id: "U03",
    from: "/settings/connected-accounts/$key",
    to: "/settings/connections/apps/$key",
    search: ["linked", "action", "connect"],
    kept: true,
  },
  // 应用授权成功的回跳（server/src/plugins/oauth.ts），参数一个不丢。目录页排在 `$key` 前面。
  {
    id: "U08",
    from: "/connections/browse/composio",
    to: "/settings/connections/apps/browse/composio",
  },
  {
    id: "U09",
    from: "/connections/browse/arcade",
    to: "/settings/connections/apps/browse/arcade",
  },
  {
    id: "U05",
    from: "/connections/$key",
    to: "/settings/connections/apps/$key",
    search: "all",
    kept: true,
  },
  // 工具页、员工页：新页自己决定，团队版管理员画，别人送回应用页。
  {
    id: "U06",
    from: "/connections/$key/tools/$tool",
    to: "/settings/connections/apps/$key/tools/$tool",
  },
  {
    id: "U07",
    from: "/connections/$key/bots/$agentId",
    to: "/settings/connections/apps/$key/bots/$agentId",
  },
  // 管理 › 插件下的目录页排在 `$key` 前面，不被当成叫 composio、arcade 的应用（U14、U15 在 U10 前）。
  {
    id: "U14",
    from: "/admin/plugins/composio",
    to: "/settings/connections/apps/browse/composio",
  },
  {
    id: "U15",
    from: "/admin/plugins/arcade",
    to: "/settings/connections/apps/browse/arcade",
  },
  // 管理员授权的回跳（server/src/plugins/oauth.ts），落在应用页的团队设置一节，参数一个不丢。
  {
    id: "U10",
    from: "/admin/plugins/$key",
    to: "/settings/connections/apps/$key",
    hash: "team-app",
    search: "all",
    kept: true,
  },
  {
    id: "U12",
    from: "/admin/plugins/$key/tools/$tool",
    to: "/settings/connections/apps/$key/tools/$tool",
  },
  {
    id: "U13",
    from: "/admin/plugins/$key/bots/$agentId",
    to: "/settings/connections/apps/$key/bots/$agentId",
  },
  /*
   * 个人版的 `/settings/plugins/*`（应用并进连接之前的地址）去连接下面的同一页，目录页去 `browse`，排在 `$key`
   * 前面。逐种写出来而不是一条 `/$`，免得多出来的段落到一个不存在的页。
   */
  {
    id: "U16",
    from: "/settings/plugins",
    to: "/settings/connections/apps",
  },
  {
    id: "U16",
    from: "/settings/plugins/composio",
    to: "/settings/connections/apps/browse/composio",
  },
  {
    id: "U16",
    from: "/settings/plugins/arcade",
    to: "/settings/connections/apps/browse/arcade",
  },
  {
    id: "U16",
    from: "/settings/plugins/$key",
    to: "/settings/connections/apps/$key",
    search: "all",
  },
  {
    id: "U16",
    from: "/settings/plugins/$key/tools/$tool",
    to: "/settings/connections/apps/$key/tools/$tool",
  },
  {
    id: "U16",
    from: "/settings/plugins/$key/bots/$agentId",
    to: "/settings/connections/apps/$key/bots/$agentId",
  },
  // 能力 › 插件归档（A52）：应用目录三份合一，落在连接子页；插件页签的搜索词带上。
  {
    id: "U17",
    from: "/capabilities/plugins",
    to: "/settings/connections/apps",
    search: ["q"],
  },
  /*
   * 技能（Task 24）：管理 › 技能、个人版的 设置 › 技能、能力 › 技能都并进 设置 › 连接与技能 › 技能。列表落在
   * 团队的技能一节（个人版叫技能管理，同一个锚点）；写技能的 `/new` 排在详情的 `$slug` 前面。
   */
  {
    id: "U23",
    from: "/admin/skills",
    to: "/settings/connections/skills",
    hash: "team-skills",
  },
  {
    id: "U24",
    from: "/admin/skills/new",
    to: "/settings/connections/skills/new",
  },
  {
    id: "U25",
    from: "/admin/skills/$slug",
    to: "/settings/connections/skills/$slug",
  },
  {
    id: "U26",
    from: "/settings/skills",
    to: "/settings/connections/skills",
    hash: "team-skills",
  },
  {
    id: "U27",
    from: "/settings/skills/new",
    to: "/settings/connections/skills/new",
  },
  {
    id: "U28",
    from: "/settings/skills/$slug",
    to: "/settings/connections/skills/$slug",
  },
  // 写技能、改技能、读正文、搜索都是地址参数，照带。
  {
    id: "U29",
    from: "/capabilities/skills",
    to: "/settings/connections/skills",
    search: ["new", "edit", "view", "q"],
  },
  // 对话里提议的技能链到 `/skills?new=true`、`?edit=<slug>`，那些消息还留在历史里。
  {
    id: "U30",
    from: "/skills",
    to: "/settings/connections/skills",
    search: ["new", "edit"],
  },
  /*
   * 学习、已保存的登录、密钥（Task 25）：都并进 设置 › 连接与技能。学习是话题页上的一节，登录和密钥是子页。
   * 部署清单（server/src/setup/checklist.ts）的「去处理」发来两个版本的密钥页（U19 团队版、U21 个人版）。
   */
  {
    id: "U31",
    from: "/settings/learning",
    to: "/settings/connections",
    hash: "learning",
  },
  {
    id: "U32",
    from: "/settings/passwords",
    to: "/settings/connections/logins",
  },
  {
    id: "U19",
    from: "/admin/credentials",
    to: "/settings/connections/keys",
    kept: true,
  },
  {
    id: "U20",
    from: "/admin/credentials/new",
    to: "/settings/connections/keys/new",
  },
  {
    id: "U21",
    from: "/settings/credentials",
    to: "/settings/connections/keys",
    kept: true,
  },
  {
    id: "U22",
    from: "/settings/credentials/new",
    to: "/settings/connections/keys/new",
  },
  // 管理 › 主动巡检并进 主动与通知 › 团队的主动巡检（Task 26）；组织层的开关只留在权限里。
  {
    id: "U53",
    from: "/admin/proactive",
    to: "/settings/notifications",
    hash: "team-check-ins",
  },
  /*
   * 团队管理（Task 27）：管理后台的成员、权限、身份提供方、平台几页和企业管控都并进 设置 › 团队管理。管理概览
   * 本身（U18）也去团队管理；成员和个人版到了那里再被守卫送回 /settings。U55 也是动作推演
   * （server/src/what-if-check.ts）发来的地址。企业管控拆散了，落在它原来的第一节「登录」（U57）。
   */
  { id: "U18", from: "/admin", to: "/settings/team" },
  { id: "U54", from: "/admin/people", to: "/settings/team/people" },
  {
    id: "U55",
    from: "/admin/permissions",
    to: "/settings/team",
    hash: "permissions",
    kept: true,
  },
  {
    id: "U56",
    from: "/admin/permissions/describe",
    to: "/settings/team/permissions/describe",
  },
  {
    id: "U57",
    from: "/admin/enterprise",
    to: "/settings/team",
    hash: "sign-in",
  },
  {
    id: "U58",
    from: "/admin/identity-providers",
    to: "/settings/team",
    hash: "identity-providers",
  },
  { id: "U59", from: "/admin/platform", to: "/settings/team/platform" },
  // 平台管理更早的地址（M5b 之前），原来由 `LEGACY_PAGES` 转到 /admin/platform。
  { id: "U60", from: "/platform", to: "/settings/team/platform" },
];

type Params = { named: Record<string, string>; rest: string | null };

function segmentsOf(path: string): string[] {
  return path.split("/").filter((part) => part !== "");
}

/** 解码一次；坏的转义原样留着，不让一个错地址把路由炸掉。 */
function decodeOnce(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchFrom(from: string, pathname: string): Params | null {
  const pattern = segmentsOf(from);
  const actual = segmentsOf(pathname);
  const hasRest = pattern[pattern.length - 1] === "$";
  const fixed = hasRest ? pattern.slice(0, -1) : pattern;
  if (hasRest ? actual.length < fixed.length : actual.length !== fixed.length) {
    return null;
  }
  const named: Record<string, string> = {};
  for (const [index, part] of fixed.entries()) {
    const segment = actual[index] as string;
    if (part.startsWith("$")) named[part.slice(1)] = decodeOnce(segment);
    else if (part !== segment) return null;
  }
  const rest = hasRest ? actual.slice(fixed.length) : null;
  return {
    named,
    // 余下部分按段解码再按段编码，段内的 `%2F` 不会变成路径分隔。
    rest: rest
      ? rest.map((part) => encodeURIComponent(decodeOnce(part))).join("/")
      : null,
  };
}

function fillTo(to: string, params: Params): string {
  const parts = segmentsOf(to).map((part) => {
    if (part === "$") return params.rest ?? "";
    if (part.startsWith("$")) {
      return encodeURIComponent(params.named[part.slice(1)] ?? "");
    }
    return part;
  });
  return `/${parts.filter((part) => part !== "").join("/")}`;
}

function queryOf(
  search: Record<string, unknown>,
  keep: SettingsMove["search"],
): string {
  if (!keep) return "";
  const query = new URLSearchParams();
  const keys = keep === "all" ? Object.keys(search) : keep;
  for (const key of keys) {
    const value = search[key];
    for (const item of Array.isArray(value) ? value : [value]) {
      // 按它在地址里的文字带上（同页面读参数的 `searchText`）：`?x=null` 的 null 也是一个值，不能丢。
      const text = searchText(item);
      if (text !== undefined) query.append(key, text);
    }
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

/** `resolveMove` 的纯核心：拿一张表来匹配，规则测试用小表。 */
export function resolveMoveIn(
  moves: readonly SettingsMove[],
  pathname: string,
  search: Record<string, unknown>,
): string | null {
  for (const move of moves) {
    const params = matchFrom(move.from, pathname);
    if (!params) continue;
    if (move.only && !move.only(search)) continue;
    const hash = move.hash ? `#${move.hash}` : "";
    return `${fillTo(move.to, params)}${queryOf(search, move.search)}${hash}`;
  }
  return null;
}

/** 命中返回完整 href（路径 + ?查询 + #锚点），未命中 null。参数值解码一次再编码一次。 */
export function resolveMove(
  pathname: string,
  search: Record<string, unknown>,
): string | null {
  return resolveMoveIn(SETTINGS_MOVES, pathname, search);
}

/** 服务器发来的旧地址换成新地址；没有对应就原样返回。 */
export function movedHref(href: string): string {
  const hashAt = href.indexOf("#");
  const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : href.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  const pathname = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const search: Record<string, unknown> = {};
  if (queryAt !== -1) {
    for (const [key, value] of new URLSearchParams(
      beforeHash.slice(queryAt + 1),
    )) {
      const seen = search[key];
      search[key] =
        seen === undefined
          ? value
          : [...(Array.isArray(seen) ? seen : [seen]), value];
    }
  }
  const moved = resolveMove(pathname, search);
  if (moved === null) return href;
  return moved.includes("#") ? moved : `${moved}${hash}`;
}

/** 路由 beforeLoad 用：命中时 throw redirect。 */
export function redirectIfMoved(opts: {
  location: { pathname: string; search: Record<string, unknown> };
}): void {
  const href = resolveMove(opts.location.pathname, opts.location.search);
  if (href !== null) throw redirect({ href, replace: true });
}
