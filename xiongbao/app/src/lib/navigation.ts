import {
  type Icon,
  IconAt,
  IconBolt,
  IconBoxSeam,
  IconGauge,
  IconLayoutKanban,
  IconPlug,
  IconRoute,
  IconSettings,
  IconUserCircle,
  IconUsers,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * Where a person can go in XiongBao, in one list, for the sidebar and every skin that replaces it.
 *
 * A destination added here reaches every frame at once. One left out of a frame's own copy would
 * simply be missing from that skin, with nothing failing to say so.
 *
 * `section` says where each entry belongs: `primary` destinations sit with the main places, `more`
 * ones in the sidebar's 「更多」 fold, `account` ones in the menu under the person's name. A skin may
 * group them its own way.
 *
 * 熊宝版（M5b，用户拍板）按这个页面结构排：员工、任务看板、自主工作、@Waker、能力、连接；
 * 「更多」里是组团流程；账户菜单是我的分身、套餐与用量、设置。管理后台解散了（Task 28，§5.10）：团队管理在
 * 设置侧栏里，团队版管理员看得到，导航里不再有「管理」一项。「能力」只在团队版（A04）：个人版没有能力页。
 *
 * 不在这份清单里的一项：
 * - 我的分身：地址是这个人自己的分身员工（`/bots/avatar-<tenant>`，id 读自 `GET /api/me/avatar/sources`），
 *   不是固定页面，所以单独定义成 `AVATAR_MENU_ITEM`，由账户菜单解析出地址后画在最前面。
 */
/** 聊天工作台最左侧入口栏的四个入口：消息、通讯录、工作台、我。 */
export type Rail = "msg" | "contacts" | "work" | "me";

export type NavigationItem = {
  /*
   * "routines" is a Routines entry. This product does not list it: scheduled work is
   * under 自主工作, and `/routines` redirects there. It stays in the type so the skins that filter it
   * out of the list (OpenDots draws Routines as its own screen) still compile.
   */
  id:
    | "bots"
    | "tasks"
    | "autonomous"
    | "reachability"
    | "routines"
    | "capabilities"
    | "connections"
    | "pipelines"
    | "plans"
    | "settings";
  label: string;
  to:
    | "/bots"
    | "/tasks"
    | "/autonomous"
    | "/reachability"
    | "/capabilities"
    | "/settings/connections/apps"
    | "/pipelines"
    | "/settings/plans"
    | "/settings";
  icon: Icon;
  section: "primary" | "more" | "account";
  /** 这一项归入口栏的哪一个入口。 */
  rail: Rail;
  /** 只在团队版的一项（§5.3 的 ▲）：个人版不画，版本还在读时也先不画（见 `offeredIn`）。 */
  teamOnly?: true;
  /**
   * 不在 `to` 下面、却归这一项管的页面，打开它们时这一项仍然亮着：定时任务和长期职责归自主工作，
   * WakerFlow 详情归能力。旧地址（`/wakers`、`/resources` 等）都重定向到新地址，不用列。
   */
  owns?: readonly string[];
  /**
   * 快捷入口（§5.2 的 *）：列在 `rail` 那一栏里，页面却在别处（「连接」打开 设置 › 连接与技能 › 连接）。
   * 它不认领任何地址（`navigationOwns` 恒为 false），打开那一页时亮的是页面真正所在的那一项和入口（「我」）。
   */
  shortcut?: true;
};

/** An entry that is a page. Every entry is one; kept so the skins can keep filtering on it. */
export type NavigationLink = NavigationItem;

export function isNavigationLink(item: NavigationItem): item is NavigationLink {
  return Boolean(item.to);
}

export const NAVIGATION: readonly NavigationItem[] = [
  {
    id: "bots",
    label: "人才市场",
    to: "/bots",
    icon: IconUsers,
    section: "primary",
    rail: "contacts",
  },
  {
    id: "tasks",
    label: "任务看板",
    to: "/tasks",
    icon: IconLayoutKanban,
    section: "primary",
    rail: "work",
  },
  {
    id: "autonomous",
    label: "自主工作",
    to: "/autonomous",
    icon: IconBolt,
    section: "primary",
    rail: "work",
    owns: ["/responsibilities", "/routines"],
  },
  {
    id: "reachability",
    label: "@Waker",
    to: "/reachability",
    icon: IconAt,
    section: "primary",
    rail: "work",
  },
  {
    id: "capabilities",
    label: "能力",
    to: "/capabilities",
    icon: IconBoxSeam,
    section: "primary",
    rail: "work",
    owns: ["/wakerflows"],
    // A04：个人版没有能力页（能力外壳在个人版不画页签），入口也不给。
    teamOnly: true,
  },
  {
    id: "connections",
    label: "连接",
    to: "/settings/connections/apps",
    icon: IconPlug,
    section: "primary",
    rail: "work",
    shortcut: true,
  },
  {
    id: "pipelines",
    label: "组团流程",
    to: "/pipelines",
    icon: IconRoute,
    section: "more",
    rail: "work",
  },
  {
    id: "plans",
    label: "套餐与用量",
    to: "/settings/plans",
    icon: IconGauge,
    section: "account",
    rail: "me",
  },
  {
    id: "settings",
    label: "设置",
    to: "/settings",
    icon: IconSettings,
    section: "account",
    rail: "me",
  },
];

/**
 * 账户菜单的第一项「我的分身」。地址在运行时才知道（这个人的分身员工 id），所以不进 `NAVIGATION`：账户菜单
 * 读到分身 id 后链到 `/bots/$agentId`，读不到时不画。
 */
export const AVATAR_MENU_ITEM = {
  id: "avatar",
  label: "我的分身",
  icon: IconUserCircle,
  section: "account",
} as const satisfies {
  id: string;
  label: string;
  icon: Icon;
  section: NavigationItem["section"];
};

/** 部署的版本；`null` 是还在读。 */
export type NavigationEdition = "team" | "personal" | null;

/**
 * 一个入口在这个版本上给不给：只在团队版的项只给团队版。版本还在读（`null`）时先不给，个人版就不会看见它
 * 一闪又消失（§10.2「不闪」）；读不到版本按团队版，由 `useNavigationEdition` 读成 `team`。
 */
export function offeredIn(
  item: { teamOnly?: true },
  edition: NavigationEdition,
): boolean {
  return !item.teamOnly || edition === "team";
}

/** The destinations this deployment offers, in order. 管理员和成员是同一份（管理员的入口都在设置里）。 */
export function navigationFor(
  edition: NavigationEdition = "team",
): readonly NavigationItem[] {
  return NAVIGATION.filter((item) => offeredIn(item, edition));
}

/**
 * Whether `pathname` is the entry's own page, a page under it, or one of the pages it owns. A
 * shortcut owns nothing: its page belongs to the entry it is a shortcut into.
 */
export function navigationOwns(
  item: NavigationItem,
  pathname: string,
): boolean {
  if (item.shortcut) return false;
  const under = (path: string) =>
    pathname === path || pathname.startsWith(`${path}/`);
  return under(item.to) || (item.owns ?? []).some(under);
}

/** 不在导航表里的页面，按路径前缀归入口；导航表里的页面先由 `navigationOwns` 认领。 */
const RAIL_PREFIXES: readonly (readonly [string, Rail])[] = [
  ["/channel", "msg"],
  ["/group", "msg"],
  ["/bots", "contacts"],
  ["/contacts", "contacts"],
  ["/assemble", "contacts"],
  ["/tasks", "work"],
  ["/briefing", "work"],
  ["/autonomous", "work"],
  ["/reachability", "work"],
  ["/capabilities", "work"],
  ["/pipelines", "work"],
  ["/team-bots", "work"],
  ["/approvals", "work"],
  ["/workbench", "work"],
  ["/settings", "me"],
  ["/me", "me"],
];

/** 打开 `pathname` 时入口栏亮哪一个入口；认不出的地址归消息。 */
export function railForPath(pathname: string): Rail {
  const owner = NAVIGATION.find((item) => navigationOwns(item, pathname));
  if (owner) return owner.rail;
  const hit = RAIL_PREFIXES.find(
    ([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  return hit ? hit[1] : "msg";
}

/** 这个部署的版本：读到前是 `null`，读不到按团队版（`lib/edition-guard.ts` 的 `editionOf` 同一条）。 */
export function useNavigationEdition(): NavigationEdition {
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions());
  if (capabilities.isPending) return null;
  return capabilities.data?.edition ?? "team";
}

/** `navigationFor` this deployment's edition. */
export function useNavigationItems(): readonly NavigationItem[] {
  return navigationFor(useNavigationEdition());
}
