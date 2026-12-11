import {
  IconChecklist,
  IconCommand,
  IconDeviceDesktop,
  IconLayoutGrid,
  IconMessageCircle,
  IconMessagePlus,
  IconMoon,
  IconSearch,
  IconSettings,
  IconShieldCheck,
  IconSparkles,
  IconSun,
  IconUsers,
  IconUsersPlus,
} from "@tabler/icons-react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AbstractAvatar } from "@/components/agents/abstract-avatar";
import { isGroupChannel } from "@/components/app-sidebar/roster";
import { CloudFiligree } from "@/components/layout/ip-motifs";
import { useOptionalTheme } from "@/components/theme-provider";
import { useBotNames } from "@/lib/agents/bot-names";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { untitledLine } from "@/lib/channels/label";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { isComposing } from "@/lib/composing";
import { cn } from "@/lib/utils";
import { useEmployeeCard } from "./employee-card";

const OPEN_EVENT = "xiongbao:command-palette";

/** 打开或切换全局命令面板（快捷键 ⌘K / Ctrl+K）。 */
export function openCommandPalette() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_EVENT));
}

type CommandGroup = "快捷操作" | "页面直达" | "最近会话" | "员工";

type CommandItem = {
  id: string;
  group: CommandGroup;
  label: string;
  subtitle?: string;
  keywords: string;
  icon: ReactNode;
  shortcut?: string;
  run: () => void;
};

/**
 * 全局效率命令面板（`⌘K` / `Ctrl+K`）：挂载在工作台外壳内，关闭时零查询、零 DOM 负担。
 * 支持模糊检索快捷动作、核心页面、最近会话与员工名片，全键盘 `↑ / ↓ / Enter / Esc` 操作。
 */
export function CommandPalette() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  if (!open) return null;
  return <CommandPaletteModal onClose={() => setOpen(false)} />;
}

function CommandPaletteModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const theme = useOptionalTheme();
  const employeeCard = useEmployeeCard();
  const botName = useBotNames();
  const channels = useInfiniteQuery(channelListQueryOptions());
  const agents = useQuery(agentListQueryOptions());

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const go = useCallback(
    (to: string) => {
      onClose();
      void navigate({ to });
    },
    [navigate, onClose],
  );

  const items = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [
      {
        id: "action-new-chat",
        group: "快捷操作",
        label: "发起新对话",
        subtitle: "开启一段与员工的新会话",
        keywords: "new chat 对话 新建 提问",
        icon: <IconMessagePlus className="size-4" />,
        run: () => go("/channel/new"),
      },
      {
        id: "action-new-group",
        group: "快捷操作",
        label: "新建群组",
        subtitle: "拉多位员工进同一个群组协作",
        keywords: "new group 群组 协作 多人",
        icon: <IconUsersPlus className="size-4" />,
        run: () => go("/group/new"),
      },
    ];

    if (theme) {
      list.push({
        id: "action-toggle-theme",
        group: "快捷操作",
        label: theme.dark
          ? "切换为浅色外观（宣纸描金）"
          : "切换为深色外观（玄墨鎏金）",
        subtitle: theme.dark ? "当前：深色模式" : "当前：浅色模式",
        keywords: "theme dark light 深色 浅色 外观 主题 切换",
        icon: theme.dark ? (
          <IconSun className="size-4" />
        ) : (
          <IconMoon className="size-4" />
        ),
        run: () => {
          theme.setDark(!theme.dark);
          onClose();
        },
      });
    }

    list.push(
      {
        id: "nav-workbench",
        group: "页面直达",
        label: "工作台",
        subtitle: "应用入口、今日概况与动态",
        keywords: "workbench home 工作台 首页",
        icon: <IconLayoutGrid className="size-4" />,
        run: () => go("/workbench"),
      },
      {
        id: "nav-tasks",
        group: "页面直达",
        label: "任务看板",
        subtitle: "三步收货、交付闭环与工作记录",
        keywords: "tasks board 任务 看板 交付 收货",
        icon: <IconChecklist className="size-4" />,
        run: () => go("/tasks"),
      },
      {
        id: "nav-approvals",
        group: "页面直达",
        label: "待审批",
        subtitle: "员工的提问、动作确认与访问申请",
        keywords: "approvals 审批 批准 确认 待办",
        icon: <IconShieldCheck className="size-4" />,
        run: () => go("/approvals"),
      },
      {
        id: "nav-contacts",
        group: "页面直达",
        label: "通讯录",
        subtitle: "查看团队架构、员工与群组",
        keywords: "contacts 通讯录 组织 架构",
        icon: <IconUsers className="size-4" />,
        run: () => go("/contacts"),
      },
      {
        id: "nav-bots",
        group: "页面直达",
        label: "人才市场",
        subtitle: "召唤与管理你的员工",
        keywords: "bots talent market 人才市场 召唤 员工",
        icon: <IconSparkles className="size-4" />,
        run: () => go("/bots"),
      },
      {
        id: "nav-devices",
        group: "页面直达",
        label: "电脑与设备",
        subtitle: "已连接的电脑、文件夹与桌面权限",
        keywords: "devices computer 电脑 设备 连接",
        icon: <IconDeviceDesktop className="size-4" />,
        run: () => go("/settings/devices"),
      },
      {
        id: "nav-settings",
        group: "页面直达",
        label: "设置中心",
        subtitle: "外观、通知、作息时间与安全规则",
        keywords: "settings preferences 设置 偏好 安全",
        icon: <IconSettings className="size-4" />,
        run: () => go("/settings"),
      },
    );

    const recentChannels = (channels.data ?? []).slice(0, 12);
    for (const channel of recentChannels) {
      const group = isGroupChannel(channel);
      const title =
        channel.summary?.trim() ||
        untitledLine(channel)?.trim() ||
        channel.name?.trim() ||
        (channel.agentIds.length === 1
          ? botName(channel.agentIds[0] ?? "")
          : "") ||
        "未命名会话";
      list.push({
        id: `channel-${channel.id}`,
        group: "最近会话",
        label: title,
        subtitle: group ? "群组会话" : "员工对话",
        keywords: `${title} ${channel.name ?? ""} ${group ? "群组 group" : "对话 chat"}`,
        icon: <IconMessageCircle className="size-4" />,
        run: () => {
          onClose();
          void navigate(
            group
              ? { to: "/group/$channelId", params: { channelId: channel.id } }
              : {
                  to: "/channel/$channelId",
                  params: { channelId: channel.id },
                },
          );
        },
      });
    }

    const activeAgents = (agents.data ?? [])
      .filter((agent) => !agent.hidden)
      .slice(0, 16);
    for (const agent of activeAgents) {
      list.push({
        id: `agent-${agent.id}`,
        group: "员工",
        label: agent.name,
        subtitle: agent.title?.trim() || "查看员工名片",
        keywords: `${agent.name} ${agent.title ?? ""} 员工`,
        icon: (
          <AbstractAvatar
            name={agent.name}
            portrait={{ kind: "coworker", id: agent.id }}
            seed={agent.avatarSeed}
            size={20}
          />
        ),
        run: () => {
          onClose();
          employeeCard?.openEmployeeCard(agent.id);
        },
      });
    }

    return list;
  }, [
    agents.data,
    botName,
    channels.data,
    employeeCard,
    go,
    navigate,
    onClose,
    theme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      const quick = items.filter((item) => item.group === "快捷操作");
      const nav = items.filter((item) => item.group === "页面直达");
      const recent = items
        .filter((item) => item.group === "最近会话")
        .slice(0, 4);
      const coworkers = items
        .filter((item) => item.group === "员工")
        .slice(0, 4);
      return [...quick, ...nav, ...recent, ...coworkers];
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      const hay =
        `${item.label} ${item.subtitle ?? ""} ${item.keywords}`.toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
  }, [items, query]);

  const safeIndex =
    filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);

  const grouped = useMemo(() => {
    const map = new Map<CommandGroup, { item: CommandItem; index: number }[]>();
    filtered.forEach((item, index) => {
      const bucket = map.get(item.group) ?? [];
      bucket.push({ item, index });
      map.set(item.group, bucket);
    });
    return [...map.entries()];
  }, [filtered]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // 输入法还在拼字：回车是选字、方向键是挑候选、Esc 是放弃拼字，都归输入法。
    if (isComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (filtered.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(
        (current) => (current - 1 + filtered.length) % filtered.length,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      filtered[safeIndex]?.run();
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      aria-label="命令面板"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh]"
      data-command-palette=""
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={onKeyDown}
      role="dialog"
    >
      <div className="relative flex max-h-[70vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[16px] border border-(--gold-line,var(--wb-line2)) bg-(--wb-card) text-(--wb-fg) shadow-[0_24px_64px_-12px_rgba(0,0,0,0.55),inset_0_1px_0_rgba(255,255,255,0.06)]">
        <CloudFiligree className="pointer-events-none absolute -top-1 right-3 h-10 w-24 opacity-40" />
        <div className="relative flex items-center gap-2.5 border-(--wb-line) border-b px-4 py-3">
          <IconSearch
            aria-hidden="true"
            className="size-4 shrink-0 text-(--gold,var(--wb-muted))"
          />
          <input
            aria-label="搜索命令、页面、会话或员工"
            className="min-w-0 flex-1 border-0 bg-transparent text-(--wb-fg) text-[14.5px] outline-none placeholder:text-(--wb-muted)"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索命令、页面、会话或员工…"
            ref={inputRef}
            type="text"
            value={query}
          />
          <kbd className="hidden rounded-[6px] border border-(--wb-line2) bg-(--wb-card2) px-1.5 py-0.5 font-mono text-(--wb-muted) text-[11px] sm:inline-block">
            ESC
          </kbd>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2" role="listbox">
          {grouped.length === 0 ? (
            <p className="m-0 py-10 text-center text-(--wb-muted) text-[13px]">
              没有找到匹配的命令或页面
            </p>
          ) : (
            grouped.map(([group, entries]) => (
              <div className="mb-2 last:mb-0" key={group}>
                <div className="px-2.5 py-1.5 font-semibold text-(--wb-muted) text-[11px] tracking-[0.04em]">
                  {group}
                </div>
                <div className="flex flex-col gap-0.5">
                  {entries.map(({ item, index }) => {
                    const selected = index === safeIndex;
                    return (
                      <button
                        aria-selected={selected}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-3 rounded-[10px] border border-transparent px-2.5 py-2 text-left transition-colors outline-none",
                          selected
                            ? "border-(--gold-line,var(--wb-line2)) bg-(--wb-hover) text-(--wb-fg)"
                            : "bg-transparent text-(--wb-fg2) hover:bg-(--wb-hover)",
                        )}
                        key={item.id}
                        onClick={() => item.run()}
                        onMouseEnter={() => setActiveIndex(index)}
                        role="option"
                        type="button"
                      >
                        <span
                          className={cn(
                            "grid size-7 shrink-0 place-items-center rounded-[8px] bg-(--wb-card2) text-(--wb-muted)",
                            selected && "text-(--gold,var(--wb-accent))",
                          )}
                        >
                          {item.icon}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-(--wb-fg) text-[13.5px]">
                            {item.label}
                          </span>
                          {item.subtitle ? (
                            <span className="block truncate text-(--wb-muted) text-[11.5px]">
                              {item.subtitle}
                            </span>
                          ) : null}
                        </span>
                        {selected ? (
                          <span className="shrink-0 font-mono text-(--wb-muted) text-[11px]">
                            ↵
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <footer className="flex items-center justify-between border-(--wb-line) border-t bg-(--wb-list) px-4 py-2 text-(--wb-muted) text-[11.5px]">
          <span className="inline-flex items-center gap-1.5">
            <IconCommand
              aria-hidden="true"
              className="size-3.5 text-(--gold,var(--wb-muted))"
            />
            全局快捷指令
          </span>
          <span className="flex items-center gap-3">
            <span>↑↓ 选择</span>
            <span>↵ 打开</span>
            <span>ESC 关闭</span>
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
