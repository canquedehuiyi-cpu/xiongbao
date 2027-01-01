import {
  IconArrowLeft,
  IconBell,
  IconChecks,
  IconDevices,
  IconLink,
  IconSettings,
  IconSparkles,
  IconUsersGroup,
} from "@tabler/icons-react";
import { Link, type LinkOptions, useRouterState } from "@tanstack/react-router";
import type * as React from "react";
import {
  type SectionAudience,
  type SettingsAudience,
  shows,
  useSettingsAudience,
} from "@/lib/settings/audience";
import { useSetupToFix } from "@/lib/setup/queries";

export type SettingsTopic = {
  id:
    | "account"
    | "models"
    | "approvals"
    | "connections"
    | "devices"
    | "notifications"
    | "team";
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  linkOptions: LinkOptions;
  /** 除自己地址外还归它亮的地址前缀（同 NAVIGATION.owns）；account 的 "/settings" 精确匹配 */
  owns?: readonly string[];
  audience?: SectionAudience;
  /** 部署设置待办数挂在这一项上 */
  setupBadge?: boolean;
};

/*
 * 七个话题照设计稿 §5.2。部署设置（`/settings/setup`）和它的待办数归谁看受众（§5.1.4、§5.2）：团队版管理员
 * 归团队管理（入口是团队管理的部署设置一节），个人版和本机评估的成员归账户与外观（入口在关于一节）。
 * 下面写的是后一种，`settingsTopics` 按受众挪给团队管理。
 */
const TOPICS: SettingsTopic[] = [
  {
    id: "account",
    title: "账户与外观",
    icon: IconSettings,
    linkOptions: { to: "/settings" },
    owns: ["/settings/plans", "/settings/about", "/settings/setup"],
    setupBadge: true,
  },
  {
    id: "models",
    title: "员工与模型",
    icon: IconSparkles,
    linkOptions: { to: "/settings/models" },
  },
  {
    id: "approvals",
    title: "审批与安全",
    icon: IconChecks,
    linkOptions: { to: "/settings/approvals" },
  },
  {
    id: "connections",
    title: "连接与技能",
    icon: IconLink,
    linkOptions: { to: "/settings/connections" },
  },
  {
    id: "devices",
    title: "电脑与设备",
    icon: IconDevices,
    linkOptions: { to: "/settings/devices" },
  },
  {
    id: "notifications",
    title: "主动与通知",
    icon: IconBell,
    linkOptions: { to: "/settings/notifications" },
  },
  {
    id: "team",
    title: "团队管理",
    icon: IconUsersGroup,
    linkOptions: { to: "/settings/team" },
    audience: { who: "team-admin", edition: "team" },
  },
];

const SETUP = "/settings/setup";

export function settingsTopics(audience: SettingsAudience): SettingsTopic[] {
  const topics = TOPICS.filter(
    (t) => !t.audience || shows(t.audience, audience),
  );
  // 看得见团队管理的人（团队版管理员），部署设置和它的待办数跟团队管理走。
  if (!topics.some((t) => t.id === "team")) return topics;
  return topics.map((topic) => {
    if (topic.id === "account") {
      return {
        ...topic,
        owns: topic.owns?.filter((prefix) => prefix !== SETUP),
        setupBadge: false,
      };
    }
    if (topic.id === "team") {
      return { ...topic, owns: [SETUP], setupBadge: true };
    }
    return topic;
  });
}

const within = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/** 打开 pathname 时亮哪一项：自己的地址或认领的前缀里最长的那个；"/settings" 只精确匹配。 */
export function activeTopic(
  topics: SettingsTopic[],
  pathname: string,
): SettingsTopic["id"] | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  let best: { id: SettingsTopic["id"]; length: number } | null = null;
  for (const topic of topics) {
    const own = (topic.linkOptions as { to: string }).to;
    const prefixes = [own, ...(topic.owns ?? [])];
    for (const prefix of prefixes) {
      const hit =
        prefix === "/settings" ? path === prefix : within(path, prefix);
      if (hit && (!best || prefix.length > best.length))
        best = { id: topic.id, length: prefix.length };
    }
  }
  return best?.id ?? null;
}

/** 设置侧栏行：13px 清晰字阶，选中态呈精密卡片与细朱砂指示点。 */
const rowClassName =
  "flex h-[36px] items-center gap-[10px] rounded-[9px] border border-transparent px-[11px] text-[13px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.04] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 data-[status=active]:border-border data-[status=active]:bg-card data-[status=active]:font-medium data-[status=active]:text-foreground data-[status=active]:shadow-[inset_0_1px_0_rgb(255_255_255/0.05)] after:ml-auto after:hidden after:h-[12px] after:w-[3px] after:shrink-0 after:rounded-full after:bg-signal after:content-[''] data-[status=active]:after:block [&>svg]:size-[16px] [&>svg]:shrink-0";

/**
 * Settings' own column (description (7) of the parity brief): ~240px on the list surface, between
 * the rail/sidebar and the settings page. 「← 返回」 on top, then the seven topics.
 */
export function SettingsNav({
  compact = false,
  backLink = false,
}: {
  compact?: boolean;
  backLink?: boolean;
} = {}) {
  const audience = useSettingsAudience();
  const toFix = useSetupToFix();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const topics = settingsTopics(audience);
  const active = activeTopic(topics, pathname);
  const links = topics.map((topic) => {
    const isActive = active === topic.id;
    return (
      <Link
        {...topic.linkOptions}
        activeOptions={{ exact: true }}
        activeProps={{}}
        aria-current={isActive ? "page" : undefined}
        className={rowClassName}
        data-status={isActive ? "active" : undefined}
        inactiveProps={{}}
        key={topic.id}
      >
        <topic.icon />
        {topic.title}
        {topic.setupBadge && toFix > 0 ? (
          <>
            <span className="sr-only">，{toFix} 项待设置</span>
            <span
              aria-hidden="true"
              className="ml-auto rounded-full bg-foreground/10 px-1.5 text-[11px] tabular-nums"
            >
              {toFix}
            </span>
          </>
        ) : null}
      </Link>
    );
  });
  // The workbench phone header already has a back link. Classic skin opts in via `backLink`.
  if (compact) {
    return (
      <nav
        aria-label="设置导航"
        className="max-h-[42svh] shrink-0 overflow-y-auto border-border border-b bg-card"
      >
        <div className="flex items-start justify-between gap-2">
          <details className="min-w-0 flex-1" key={pathname}>
            <summary className="cursor-pointer px-4 py-3 text-sm">
              切换设置
              <span className="ml-3 text-muted-foreground">
                {topics.find((topic) => topic.id === active)?.title}
              </span>
              {toFix > 0 ? (
                <span className="ml-2 text-xs">{toFix} 项待设置</span>
              ) : null}
            </summary>
            <div className="grid grid-cols-1 gap-1 px-2 pb-2 min-[360px]:grid-cols-2">
              {links}
            </div>
          </details>
          {backLink ? (
            <Link
              activeOptions={{ exact: true }}
              activeProps={{}}
              className="mr-3 mt-2.5 flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-muted-foreground text-sm hover:text-foreground"
              to="/"
            >
              <IconArrowLeft className="size-4" />
              返回
            </Link>
          ) : null}
        </div>
      </nav>
    );
  }
  return (
    <nav
      aria-label="设置导航"
      className="flex w-[156px] shrink-0 flex-col gap-[3px] overflow-y-auto border-border border-r bg-[color:var(--wb-list,var(--sidebar))] px-[10px] py-[14px] md:w-[244px] md:px-[14px]"
    >
      <Link
        activeOptions={{ exact: true }}
        activeProps={{}}
        className={`${rowClassName} mb-[8px] text-muted-foreground`}
        to="/"
      >
        <IconArrowLeft />
        返回
      </Link>
      {links}
    </nav>
  );
}
