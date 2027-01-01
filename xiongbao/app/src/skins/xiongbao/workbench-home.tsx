import {
  type Icon,
  IconAt,
  IconBolt,
  IconBoxSeam,
  IconChecks,
  IconChevronRight,
  IconCircleCheck,
  IconCpu,
  IconLayoutKanban,
  IconListDetails,
  IconPlug,
  IconRoute,
  IconSettings,
  IconUsers,
  IconUsersGroup,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps } from "@tanstack/react-router";
import { runStopReasonOf, runStopText } from "@xiongbao/shared/run-stop";
import { approvalPhrase } from "@xiongbao/shared/tool-name";
import { saysVoided } from "@xiongbao/shared/voided-work";
import { useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useId, useState } from "react";
import coolIdleVideo from "@/assets/brand/bao-xiaoxiong/videos/cool-idle.mp4";
import happyIdleVideo from "@/assets/brand/bao-xiaoxiong/videos/happy-idle.mp4";
import sweetIdleVideo from "@/assets/brand/bao-xiaoxiong/videos/sweet-idle.mp4";
import coolPoster from "@/assets/brand/xiongbao-cool.png";
import happyPoster from "@/assets/brand/xiongbao-happy.png";
import sweetPoster from "@/assets/brand/xiongbao-sweet.png";
import {
  employeeGroups,
  listedEmployees,
} from "@/components/app-sidebar/roster";
import { ChannelAvatar } from "@/components/channels/avatar";
import { CloudFiligree, IP_HERO_IMAGES } from "@/components/layout/ip-motifs";
import {
  SidebarToggleBar,
  useSidebarToggleVisible,
} from "@/components/layout/sidebar-toggle";
import type { AvatarMotionState } from "@/components/portraits/preset-animations";
import {
  knownPresence,
  type PresenceStatus,
  usePresence,
} from "@/lib/agents/presence";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { type ApprovalInboxData, approvalInboxOptions } from "@/lib/approvals";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { automationListQueryOptions } from "@/lib/automations/queries";
import { autonomousOverviewQueryOptions } from "@/lib/autonomous/queries";
import { buildEntries } from "@/lib/autonomous/unified";
import {
  type BotAttention,
  botAttentionQueryOptions,
} from "@/lib/bot-lifecycle/queries";
import { offeredIn, useNavigationEdition } from "@/lib/navigation";
import { shows, useSettingsAudience } from "@/lib/settings/audience";
import { type BotTask, taskListQueryOptions } from "@/lib/tasks/queries";
import { wordsOnlyOf } from "@/lib/tasks/words-only";
import { cn } from "@/lib/utils";
import { workbenchTasksQueryOptions } from "@/lib/workbench/queries";
import {
  clockOf,
  FEED_LIMIT,
  greetingFor,
  headlineCounts,
  RUNNING_STATUS,
  TO_ACCEPT_STATUS,
  type TodayTask,
  todayFeed,
  todayStats,
  waitingApprovals,
  waitingTasks,
} from "@/lib/workbench/today";
import { TONE, useEmployeeCard } from "./employee-card";

/** 现在几点，每分钟走一次：问候、「今天」「今晚」跨过点时跟着变。 */
function useNow(fixed: Date | undefined): Date {
  const [now, setNow] = useState(() => fixed ?? new Date());
  useEffect(() => {
    if (fixed) return;
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [fixed]);
  return fixed ?? now;
}

/** 一个数的三种样子：读到了是数，还在读或读不到都只画「—」，读屏念出是哪一种。 */
type Reading = number | "loading" | "error";

function reading(
  query: { isError: boolean; data: unknown },
  value: () => number,
): Reading {
  if (query.data !== undefined) return value();
  return query.isError ? "error" : "loading";
}

/** 一组来源一起才算得出的数：都读到了才是数，有一个读不到就是读不到。 */
function readingOf(
  queries: readonly { isError: boolean; data: unknown }[],
  value: () => number,
): Reading {
  if (queries.every((query) => query.data !== undefined)) return value();
  return queries.some((query) => query.isError && query.data === undefined)
    ? "error"
    : "loading";
}

/** 前三格的数从 `headlineCounts` 来：读到了是数；是 null 时看是哪个来源读不到还是还在读。 */
function readingFrom(
  value: number | null,
  queries: readonly { isError: boolean; data: unknown }[],
): Reading {
  if (value !== null) return value;
  return queries.some((query) => query.isError && query.data === undefined)
    ? "error"
    : "loading";
}

/** 前三格能点开：点了在格子下面列出是哪几件，每件直达那张卡。 */
type StatToggle = {
  expanded: boolean;
  controls: string;
  onToggle: () => void;
};

function Stat({
  label,
  value,
  toggle,
  featured = false,
  accent,
  hint,
  actionLabel,
  className,
}: {
  label: string;
  value: Reading;
  toggle?: StatToggle;
  featured?: boolean;
  accent?: "red" | "gold";
  hint?: string;
  actionLabel?: string;
  className?: string;
}) {
  const labelId = useId();
  const valueId = useId();
  const interactive = toggle !== undefined && typeof value === "number";
  const positive = typeof value === "number" && value > 0;
  const zero = typeof value === "number" && value === 0;
  return (
    <div
      className={cn(
        "relative flex min-w-0 flex-col justify-between overflow-hidden rounded-[16px] border transition-[transform,border-color,box-shadow] duration-150",
        featured ? "p-5" : "p-4",
        TONE.card,
        interactive && toggle.expanded ? TONE.line2 : TONE.line,
        "shadow-[var(--wb-shadow-1,none)]",
        interactive &&
          "motion-safe:hover:-translate-y-px hover:border-[color:var(--wb-line2,var(--border))] hover:shadow-[var(--wb-shadow-2,none)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[color:var(--wb-accent,var(--ring))]",
        className,
      )}
    >
      {featured && positive && accent === "red" ? (
        <span
          aria-hidden="true"
          className="absolute top-3.5 bottom-3.5 left-0 w-[3px] rounded-r-full bg-[color:var(--wb-accent,var(--signal))]"
        />
      ) : null}
      {featured && positive && accent === "gold" ? (
        <span
          aria-hidden="true"
          className="absolute top-3.5 bottom-3.5 left-0 w-[3px] rounded-r-full bg-[color:var(--wb-gold,var(--muted-foreground))]"
        />
      ) : null}
      <div className="flex flex-col-reverse gap-1">
        <dt
          className={cn(
            featured
              ? "font-medium text-[12px] tracking-[0.04em]"
              : "text-[12px]",
            featured && positive && accent === "red"
              ? "text-[color:var(--wb-accent2,var(--signal-ink))]"
              : featured && positive && accent === "gold"
                ? "text-[color:var(--wb-gold,var(--muted-foreground))]"
                : TONE.muted,
          )}
          id={labelId}
        >
          {label}
        </dt>
        <dd
          className={cn(
            "m-0 font-semibold tabular-nums leading-none tracking-[-0.03em]",
            featured ? "text-[36px]" : "text-[26px]",
            zero ? TONE.muted : TONE.fg,
          )}
        >
          {interactive ? (
            <button
              // 清单只在展开时画，收起时不指向不存在的元素。
              aria-controls={toggle.expanded ? toggle.controls : undefined}
              aria-expanded={toggle.expanded}
              aria-labelledby={`${labelId} ${valueId}`}
              className="m-0 cursor-pointer border-0 bg-transparent p-0 text-left font-[inherit] text-inherit outline-none after:absolute after:inset-0 after:rounded-[16px] after:content-['']"
              onClick={toggle.onToggle}
              type="button"
            >
              <span id={valueId}>{value}</span>
            </button>
          ) : typeof value === "number" ? (
            value
          ) : (
            <>
              <span aria-hidden="true">—</span>
              <span className="sr-only">
                {value === "error" ? "读不到" : "正在读取"}
              </span>
            </>
          )}
        </dd>
      </div>
      {featured && (hint || actionLabel) ? (
        <div className="mt-3 flex items-center justify-between gap-2 text-[12.5px]">
          {hint ? (
            <span className={cn("min-w-0 truncate", TONE.muted)}>{hint}</span>
          ) : (
            <span />
          )}
          {actionLabel ? (
            <span
              aria-hidden="true"
              className={cn(
                "shrink-0 font-medium",
                positive && accent === "red"
                  ? "text-[color:var(--wb-accent2,var(--signal-ink))]"
                  : TONE.fg,
              )}
            >
              {actionLabel}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 前三格点开后列出的一行：一句话，点了去哪，代表几件（员工提问按员工一行，一行可能是好几个提问）。
 */
type HeadlineRow = {
  key: string;
  text: string;
  link: LinkProps;
  count: number;
};

type HeadlineKey = "waiting" | "toAccept" | "running";

/** 前三格的名字，和点开后一件都没有时说的话。 */
const HEADLINES: Record<HeadlineKey, { label: string; empty: string }> = {
  waiting: { label: "等你处理", empty: "现在没有等你处理的事。" },
  toAccept: { label: "可验收", empty: "现在没有待验收的成果。" },
  running: { label: "正在运行", empty: "现在没有正在做的任务。" },
};

/** 点开后最多列几行；更多的去对应的页面看。 */
const HEADLINE_ROWS = FEED_LIMIT;

/**
 * 列不下时最后一行去哪：等你处理去待审批（审批排在清单最后，列不下的多半是它们），另外两格去任务看板（复查和
 * 筛选在那里）。
 */
const HEADLINE_MORE: Record<HeadlineKey, LinkProps> = {
  waiting: { to: "/approvals" },
  toAccept: { to: "/tasks" },
  running: { to: "/tasks" },
};

/**
 * 一件活在哪段对话里：看板的 `open` 说是单聊还是群聊；老服务端只给 `channelRef`。都没有（或在组团流程、
 * WakerFlow 里跑）时去这件活自己的详情页。`card` 给了时，到了对话再滚到这件活的交付卡（`useScrollToCard`）。
 */
function taskLink(task: TodayTask, card: boolean): LinkProps {
  const search = card ? { card: task.id } : undefined;
  if (task.open?.kind === "channel")
    return {
      to: "/channel/$channelId",
      params: { channelId: task.open.id },
      search,
    };
  if (task.open?.kind === "group")
    return {
      to: "/group/$channelId",
      params: { channelId: task.open.id },
      search,
    };
  if (task.open === undefined && task.channelRef)
    return {
      to: "/channel/$channelId",
      params: { channelId: task.channelRef },
      search,
    };
  return { to: "/tasks/$taskId", params: { taskId: task.id } };
}

/**
 * 「正在运行」里一件活怎么念（名字之后的部分）：上一轮没出事是「正在做」；上一轮被停下（`shared/run-stop`）
 * 说停下和原因；其余失败说「上一轮出错了」。
 */
function runningWords(task: Pick<TodayTask, "title" | "lastError">): string {
  const error = task.lastError?.trim();
  if (!error) return `正在做「${task.title}」`;
  if (saysVoided(error))
    return `手上的「${task.title}」停下了：账号停用过，不会自己接着做`;
  const stop = runStopReasonOf(error);
  return stop
    ? `手上的「${task.title}」上一轮被停下了：${runStopText(stop)}`
    : `手上的「${task.title}」上一轮出错了`;
}

/**
 * 员工提问那一行去哪：这位员工最新的一个、不在「你的任务」对话里（attention 不数那里的）的员工提问所在的对话（收件箱给每个提问的
 * 对话，提问贴在那里的输入框上方）。只剩员工确认卡时收件箱里没有它们，也没有别处说卡在哪段对话，就去这位
 * 员工的「动态」页，那里每张在等你的卡各一行、各链到自己的对话。不用 attention 的 `waitingIn`：它是这位
 * 员工最新一件等你的事，可能是别处的审批或交接。
 */
function questionLink(
  bot: BotAttention,
  inbox: ApprovalInboxData,
  tasks: readonly BotTask[],
): LinkProps {
  const taskThreads = new Set(tasks.map((task) => task.threadId));
  const taskChannels = new Set(tasks.map((task) => task.channelId));
  const asked = inbox.questions
    .filter(
      (question) =>
        (question.conversationBotId ?? question.botId) === bot.agentId &&
        question.channelId !== undefined &&
        !taskChannels.has(question.channelId) &&
        !taskThreads.has(question.threadId),
    )
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  return asked?.channelId
    ? { to: "/channel/$channelId", params: { channelId: asked.channelId } }
    : { to: "/bots/$agentId/activity", params: { agentId: bot.agentId } };
}

/**
 * 等你处理的各件，口径同 `headlineCounts`，件数加起来和格子里的数一样（`count`）：
 * - 在等你的任务（「你的任务」里 `needs_input` 的）一件一行，去那件任务的对话：里面的审批、提问和确认卡都在
 *   那段对话里画着（审批在对话里就地批，提问贴在输入框上方，确认卡在末尾）。
 * - 员工提问按员工一行，去 `questionLink`。
 * - 系统审批一条一行，去 `/approvals?focus=<id>`（待审批页标出那一条并滚过去）。排在最后：列不下时「还有 N 件」
 *   也去待审批。
 */
function waitingRows(
  inbox: ApprovalInboxData,
  attention: readonly BotAttention[],
  tasks: readonly BotTask[],
  nameOf: (agentId: string, fallback?: string) => string,
): HeadlineRow[] {
  const waiting = waitingTasks(tasks);
  const taskRows = waiting.map(
    (task): HeadlineRow => ({
      key: `task:${task.id}`,
      text: `${nameOf(task.agentId)} 的任务「${task.title}」在等你处理`,
      link: {
        to: "/channel/$channelId",
        params: { channelId: task.channelId },
      },
      count: 1,
    }),
  );
  const questions = attention
    .filter((bot) => bot.questions > 0)
    .map(
      (bot): HeadlineRow => ({
        key: `questions:${bot.agentId}`,
        text: `${nameOf(bot.agentId, bot.name)} 有 ${bot.questions} 个问题等你回答`,
        link: questionLink(bot, inbox, tasks),
        count: bot.questions,
      }),
    );
  const approvals = waitingApprovals(inbox, tasks)
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map(
      (request): HeadlineRow => ({
        key: `approval:${request.id}`,
        text: `${nameOf(request.action.botId)} 等你批准：${approvalPhrase(request.action)}`,
        link: { to: "/approvals", search: { focus: request.id } },
        count: 1,
      }),
    );
  return [...taskRows, ...questions, ...approvals];
}

/** 点开的那一格下面的清单。 */
function HeadlinePanel({
  id,
  which,
  rows,
}: {
  id: string;
  which: HeadlineKey;
  rows: readonly HeadlineRow[];
}) {
  const { label, empty } = HEADLINES[which];
  const shown = rows.slice(0, HEADLINE_ROWS);
  // 按件数算，不按行数：员工提问一行可能是好几件。
  const count = (list: readonly HeadlineRow[]) =>
    list.reduce((sum, row) => sum + row.count, 0);
  const more = count(rows) - count(shown);
  return (
    <section
      aria-label={label}
      className={cn(
        "mt-3 rounded-[14px] border px-3.5 py-1.5",
        TONE.card,
        TONE.line,
      )}
      id={id}
    >
      {rows.length === 0 ? (
        <p className={cn("m-0 py-2.5 text-[13px]", TONE.muted)}>{empty}</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {shown.map((row) => (
            <HeadlineItem key={row.key} link={row.link}>
              {row.text}
            </HeadlineItem>
          ))}
          {more > 0 ? (
            <HeadlineItem link={HEADLINE_MORE[which]} muted>
              {`还有 ${more} 件`}
            </HeadlineItem>
          ) : null}
        </ul>
      )}
    </section>
  );
}

function HeadlineItem({
  link,
  muted = false,
  children,
}: {
  link: LinkProps;
  muted?: boolean;
  children: ReactNode;
}) {
  return (
    <li className={cn("border-t first:border-t-0", TONE.line)}>
      <Link
        {...link}
        className={cn(
          "flex min-w-0 items-center gap-2.5 rounded-[8px] py-2.5 text-[13px]",
          muted ? TONE.muted : TONE.fg2,
          TONE.focus,
        )}
      >
        <span className="min-w-0 flex-1 truncate">{children}</span>
        <IconChevronRight
          aria-hidden="true"
          className={cn("size-4 shrink-0", TONE.muted)}
        />
      </Link>
    </li>
  );
}

type Tile = {
  id: string;
  label: string;
  detail: string;
  icon: Icon;
  /** 图标底色，取 `skin.css` 里的 `--wb-app-*`。 */
  tone: string;
  link: LinkProps;
  /** 只在团队版的磁贴，同 `NavigationItem.teamOnly`。 */
  teamOnly?: true;
};

/** 应用格子（设计稿工作台那一屏的 `.apps`）：常用六个在前，更多四个在后。 */
const APP_TILES: readonly Tile[] = [
  {
    id: "tasks",
    label: "任务看板",
    detail: "谁在做什么",
    icon: IconLayoutKanban,
    tone: "--wb-app-red",
    link: { to: "/tasks" },
  },
  {
    id: "autonomous",
    label: "自主工作",
    detail: "定时与自动运行",
    icon: IconBolt,
    tone: "--wb-app-amber",
    link: { to: "/autonomous" },
  },
  {
    id: "reachability",
    label: "Waker",
    detail: "规则唤起员工",
    icon: IconAt,
    tone: "--wb-app-violet",
    link: { to: "/reachability" },
  },
  {
    id: "bots",
    label: "人才市场",
    detail: "召唤新员工",
    icon: IconUsers,
    tone: "--wb-app-gold",
    link: { to: "/bots" },
  },
  {
    id: "capabilities",
    label: "能力",
    detail: "技能与插件",
    icon: IconBoxSeam,
    tone: "--wb-app-teal",
    link: { to: "/capabilities" },
    // A12：个人版没有能力页。
    teamOnly: true,
  },
  {
    id: "connections",
    label: "连接",
    detail: "授权你的账号",
    icon: IconPlug,
    tone: "--wb-app-blue",
    // A13：快捷入口，打开 设置 › 连接与技能 › 连接。
    link: { to: "/settings/connections/apps" },
  },
];

const MORE_TILES: readonly Tile[] = [
  {
    id: "pipelines",
    label: "组团流程",
    detail: "谁先做、交给谁",
    icon: IconRoute,
    tone: "--wb-app-teal",
    link: { to: "/pipelines" },
  },
  {
    id: "team-bots",
    label: "团队 Bot",
    detail: "同事共享的员工",
    icon: IconUsersGroup,
    tone: "--wb-app-blue",
    link: { to: "/team-bots" },
    // A14：个人版 `teamBots` 固定关。
    teamOnly: true,
  },
  {
    id: "approvals",
    label: "待审批",
    detail: "等你拍板",
    icon: IconChecks,
    tone: "--wb-app-red",
    link: { to: "/approvals" },
  },
];

/**
 * 管理磁贴（仅团队版管理员）：快捷入口，各自落到设置里唯一的那一页（§5.2、第十四节问题 2 选 A）。管理区标题
 * 随管理后台解散删了（§8），三张磁贴排在应用格子的最后，第二行写「仅管理员」。
 */
const ADMIN_TILES: readonly Tile[] = [
  {
    id: "models",
    label: "员工与模型",
    detail: "仅管理员",
    icon: IconCpu,
    tone: "--wb-app-admin",
    // A16：员工与模型里团队的模型一节（原「模型与套餐」，名不副实：并不通往套餐）。
    link: { to: "/settings/models", hash: "team-models" },
  },
  {
    id: "audit",
    label: "审计记录",
    detail: "仅管理员",
    icon: IconListDetails,
    tone: "--wb-app-admin",
    link: { to: "/settings/approvals/audit" },
  },
  {
    id: "platform",
    // A18：平台设置、平台、平台管理三个名字合一（§5.8）。
    label: "平台管理",
    detail: "仅管理员",
    icon: IconSettings,
    tone: "--wb-app-admin",
    link: { to: "/settings/team/platform" },
  },
];

function tileTintVar(tone: string): string {
  return tone.replace("--wb-app-", "--wb-app-tint-");
}

function TileLink({ tile }: { tile: Tile }) {
  const detailId = useId();
  const Glyph = tile.icon;
  return (
    <li className="flex min-w-0">
      <Link
        {...tile.link}
        aria-describedby={detailId}
        className={cn(
          "grid w-full min-w-0 grid-cols-[40px_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 rounded-[16px] border px-3.5 py-3 font-medium text-[13.5px] shadow-[var(--wb-shadow-1,none)] transition-[transform,border-color,background-color,box-shadow] duration-150 motion-safe:hover:-translate-y-px hover:border-[color:var(--wb-line2,var(--border))] hover:bg-[color:var(--wb-hover,var(--accent))] hover:shadow-[var(--wb-shadow-2,none)]",
          TONE.card,
          TONE.line,
          TONE.fg,
          TONE.focus,
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "row-span-2 grid size-10 shrink-0 place-items-center rounded-[12px] border [&>svg]:size-[19px]",
            TONE.line,
          )}
          style={{
            backgroundImage: `var(${tile.tone}, none)`,
            color: `var(${tileTintVar(tile.tone)}, var(--wb-app-fg, var(--foreground)))`,
          }}
        >
          <Glyph />
        </span>
        <span className="truncate font-medium">{tile.label}</span>
        <span
          aria-hidden="true"
          className={cn("truncate font-normal text-[12px]", TONE.muted)}
          id={detailId}
        >
          {tile.detail}
        </span>
      </Link>
    </li>
  );
}

/**
 * 快捷应用坞：手机上双列、平板自适应、桌面固定 4 列排布（40px 圆角 12px 中性图标底）。
 */
const tileGridClassName =
  "m-0 grid list-none grid-cols-2 gap-3 p-0 md:grid-cols-[repeat(auto-fill,minmax(176px,1fr))] lg:grid-cols-4";

/**
 * 页面的一列：`minmax(0,1fr)` 而不是默认的 `auto`，这一列就不会被里面不换行的长内容（今日动态里截断的
 * 长标题）撑得比屏幕还宽；左右留 13px（够宽时 26px）。
 */
const pageClassName =
  "mx-auto grid w-full max-w-[1280px] grid-cols-[minmax(0,1fr)] gap-5 px-[13px] py-6 md:px-[26px]";

const sectionTitleClassName = cn(
  "m-0 mb-2.5 font-semibold text-[12px] tracking-[.04em]",
  TONE.muted,
);

type HeroMoodId = "happy" | "cool" | "sweet";

const HERO_MOODS: Record<
  HeroMoodId,
  {
    id: HeroMoodId;
    label: string;
    role: string;
    status: string;
    video: string;
    poster: string;
  }
> = {
  happy: {
    id: "happy",
    label: "小管家",
    role: "晨间活力",
    status: "随时待命 · 准备就绪",
    video: happyIdleVideo,
    poster: happyPoster,
  },
  cool: {
    id: "cool",
    label: "研发熊",
    role: "午后专注",
    status: "高效推进 · 全速运转",
    video: coolIdleVideo,
    poster: coolPoster,
  },
  sweet: {
    id: "sweet",
    label: "贴心熊",
    role: "晚间值守",
    status: "底线护航 · 安稳收尾",
    video: sweetIdleVideo,
    poster: sweetPoster,
  },
};

function defaultMoodForHour(hour: number): HeroMoodId {
  if (hour >= 5 && hour < 12) return "happy";
  if (hour >= 12 && hour < 18) return "cool";
  return "sweet";
}

function presenceToMotion(
  status: PresenceStatus | undefined,
): AvatarMotionState {
  if (status === "working") return "working";
  return "idle";
}

function presenceText(status: PresenceStatus | undefined): {
  label: string;
  toneClass: string;
} {
  if (status === "working") {
    return {
      label: "工作中",
      toneClass: "text-[color:var(--wb-gold,var(--foreground))]",
    };
  }
  if (status === "paused") {
    return {
      label: "已暂停",
      toneClass: TONE.muted,
    };
  }
  if (status === "offline") {
    return { label: "离线", toneClass: TONE.muted };
  }
  return {
    label: "待机",
    toneClass: "text-[color:var(--wb-green-fg,var(--success))]",
  };
}

/**
 * 三张管理磁贴给不给：与设置里团队版管理员的节同一个判断（`useSettingsAudience`）。用户和版本都读完之前不画，
 * 免得个人版的管理员看见它们一闪；版本读不到按团队版。
 */
function useShowsTeamAdminTiles(): boolean {
  return shows({ who: "team-admin", edition: "team" }, useSettingsAudience());
}

/**
 * 工作台首页（`/workbench`，设计稿工作台那一屏）：按本地时间问好；今日六个数（2 大 + 4 小），前三格是等你处理、可验收、
 * 正在运行（spec §5.7.4、A10，点开列出是哪几件、每件直达那张卡），后面是在岗员工、今日完成、今晚定时任务；在岗员工动态条；
 * 今日动态时间线（今天做完的任务，按时间倒序，最多 10 条）；4 列应用格子（个人版没有能力、团队 Bot），
 * 团队版管理员在格子最后多三张管理磁贴。
 * 「整理今日日报」先不做（规格「不做」）。
 *
 * 每个数只在它的来源读到后才画；还在读或读不到都是「—」，不编 0。今日口径见 `lib/workbench/today.ts`。
 *
 * 颜色只从 `--wb-*` 令牌取（`skin.css`）；这一页也会画在别的皮肤（包括「经典」）里，那里没有 `--wb-*`，
 * 每个取值都带一个应用自己的令牌做后备。`now` 只给测试用。
 */
export function WorkbenchHome({ now: fixedNow }: { now?: Date } = {}) {
  const now = useNow(fixedNow);
  const prefersReducedMotion = Boolean(useReducedMotion());
  const cards = useEmployeeCard();
  const showToggle = useSidebarToggleVisible();
  const user = useQuery(currentUserQueryOptions()).data;
  const agents = useQuery(agentListQueryOptions());
  const inbox = useQuery(approvalInboxOptions());
  const attention = useQuery(botAttentionQueryOptions());
  /** 「你的任务」：它们对话里等你的事 attention 不数，算在任务上（`headlineCounts`）。 */
  const botTasks = useQuery(taskListQueryOptions());
  const overview = useQuery(autonomousOverviewQueryOptions(true));
  const automations = useQuery(automationListQueryOptions());
  const teamAdminTiles = useShowsTeamAdminTiles();
  const edition = useNavigationEdition();

  const [selectedMood, setSelectedMood] = useState<HeroMoodId | null>(null);
  const heroMood =
    HERO_MOODS[selectedMood ?? defaultMoodForHour(now.getHours())];

  const names = new Map(
    (agents.data ?? []).map((agent) => [agent.id, agent.name]),
  );
  /*
   * 自动任务的下一次运行从它的触发器来。现在的服务端在列表里带着触发器；老服务端不带，要一个个读详情，
   * 这里不读——带不全时今晚的数就算读不到，不少数。
   */
  const automationList = automations.data ?? [];
  const triggersKnown = automationList.every((automation) =>
    Array.isArray(automation.triggers),
  );
  const autonomous = buildEntries({
    overview: overview.data ?? [],
    automations: automationList,
    triggersOf: (id) =>
      automationList.find((automation) => automation.id === id)?.triggers,
    routines: [],
    responsibilities: [],
    agentName: (id) => names.get(id) ?? id,
    flowName: () => "WakerFlow",
    now,
  });
  /** 本人的员工：「在岗员工」数的是他们，「今日完成」和今日动态也只算他们做完的。 */
  const summonedAgents = agents.data
    ? employeeGroups(listedEmployees(agents.data)).summoned
    : [];
  const employees = summonedAgents.map((agent) => agent.id);
  const presenceMap = usePresence(employees);
  // 先知道本人有哪些员工，再按他们读今天做完的卡。
  const tasks = useQuery({
    ...workbenchTasksQueryOptions(employees),
    enabled: agents.data !== undefined,
  });
  const counts = todayStats({
    tasks: tasks.data ?? [],
    autonomous,
    employees,
    now,
  });
  /** 可验收、正在运行：本人员工手上没归档的卡，和今日完成同一批读。 */
  const openTasks =
    tasks.data !== undefined && agents.data !== undefined
      ? tasks.data.filter((task) => !task.archivedAt)
      : undefined;
  const toAccept = openTasks?.filter(
    (task) => task.status === TO_ACCEPT_STATUS,
  );
  const running = openTasks?.filter((task) => task.status === RUNNING_STATUS);
  const headline = headlineCounts({
    inbox: inbox.data,
    attention: attention.data,
    tasks: botTasks.data,
    deliveries: toAccept,
    running,
  });
  const [expanded, setExpanded] = useState<HeadlineKey | null>(null);
  const panelId = useId();
  const toggleOf = (which: HeadlineKey): StatToggle => ({
    expanded: expanded === which,
    controls: panelId,
    onToggle: () => setExpanded((open) => (open === which ? null : which)),
  });
  /** 员工的名字按员工名单念（和今日动态一样）；名单里没有时用来源带的名字，都没有叫「员工」。 */
  const nameOf = (agentId: string, fallback = "员工") =>
    names.get(agentId) ?? fallback;
  const doing = (task: TodayTask) =>
    task.executorAgentId ? nameOf(task.executorAgentId) : "员工";
  const rows: Record<HeadlineKey, HeadlineRow[] | undefined> = {
    waiting:
      inbox.data && attention.data && botTasks.data
        ? waitingRows(inbox.data, attention.data, botTasks.data, nameOf)
        : undefined,
    toAccept: toAccept?.map((task) => ({
      key: task.id,
      text: wordsOnlyOf(task.deliverableRef)
        ? `${doing(task)} 只答了一段话「${task.title}」，待你看够不够`
        : `${doing(task)} 已提交「${task.title}」，待验收`,
      link: taskLink(task, true),
      count: 1,
    })),
    /*
     * 一轮失败时卡仍是 `running`（服务器只记 `lastError`），这时不写「正在做」：会话里同一件活写的是受阻。也不写
     * 「受阻」：人开了新一轮以后，`lastError` 要到那一轮结束才清掉，「上一轮出错了」在两种情况下都是真话。
     * 上一轮是被停下的（提前结束、步数到顶、超时）就写「上一轮被停下了：<原因>」，和卡片流水、卡头同一个说法。
     * 账号停用留下的那一句不等新一轮结束：新一轮一开就清掉（服务器 `attachRun`）。
     * 数字照样计入。
     */
    running: running?.map((task) => ({
      key: task.id,
      text: `${doing(task)} ${runningWords(task)}`,
      link: taskLink(task, false),
      count: 1,
    })),
  };
  const openRows = expanded ? rows[expanded] : undefined;
  const automationsReading =
    automations.data !== undefined && !triggersKnown
      ? { isError: true, data: undefined }
      : automations;
  const feedReady = tasks.data !== undefined && agents.data !== undefined;
  const feed = feedReady ? todayFeed(tasks.data ?? [], employees, now) : [];

  const name = user?.name?.trim() || user?.email || "";
  const hello = greetingFor(now);
  const apps = [
    ...[...APP_TILES, ...MORE_TILES].filter((tile) => offeredIn(tile, edition)),
    ...(teamAdminTiles ? ADMIN_TILES : []),
  ];

  const waitingVal = readingFrom(headline.waiting, [
    inbox,
    attention,
    botTasks,
  ]);
  const toAcceptVal = readingFrom(headline.toAccept, [tasks, agents]);

  return (
    <div
      className={cn("flex h-full min-h-0 flex-col", TONE.fg)}
      data-workbench-home
    >
      {showToggle ? <SidebarToggleBar /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={pageClassName}>
          {/* HERO: 左侧大问候与今日摘要，右侧「头像动画形象卡」（按时段切换 happy / cool / sweet） */}
          <header
            className={cn(
              "relative grid grid-cols-1 items-center gap-5 overflow-hidden rounded-[20px] border px-6 py-5 shadow-[var(--wb-shadow-2,none)] md:grid-cols-12",
              TONE.card,
              TONE.line2,
            )}
            style={{
              minHeight: 184,
              backgroundImage:
                "radial-gradient(ellipse 52% 90% at 88% 45%, var(--wb-gold-soft, transparent), transparent 72%)",
            }}
          >
            <CloudFiligree className="pointer-events-none absolute right-2 bottom-0 w-[340px]" />
            <div className="relative z-[1] min-w-0 space-y-2 md:col-span-7">
              <p className="m-0 inline-flex items-center gap-1.5 rounded-full border border-[color:var(--wb-line2,var(--border))] bg-[color:var(--wb-card2,var(--muted))] px-2.5 py-0.5 font-medium text-[11px] text-[color:var(--wb-fg2,var(--muted-foreground))]">
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-[color:var(--wb-green,var(--success))]"
                />
                工作台 · 今日概览
              </p>
              <h1 className="m-0 font-semibold text-[28px] leading-tight tracking-[-0.02em] [overflow-wrap:anywhere]">
                {name ? `${hello}，${name}` : hello}
              </h1>
              <p className={cn("m-0 text-[14px] leading-relaxed", TONE.muted)}>
                查看员工在岗动态、待处理审批与可验收交付物。
              </p>
            </div>

            {/* 曜石动画头像形象卡（v6 确认稿：循环头像视频 + 状态环 + 3 态一键切换） */}
            <div className="relative z-[1] hidden justify-end sm:flex md:col-span-5">
              <div
                className={cn(
                  "flex w-full max-w-[276px] flex-col items-center rounded-[18px] border px-4 py-3.5 text-center shadow-[var(--wb-shadow-1,none)]",
                  TONE.line2,
                )}
                style={{
                  background:
                    "linear-gradient(160deg, var(--wb-card2, var(--muted)), var(--wb-card, var(--card)))",
                }}
              >
                <div className="relative mb-2 size-[88px] rounded-full p-[2.5px] ring-1 ring-[color:var(--wb-gold-line,var(--border))]">
                  <div className="size-full overflow-hidden rounded-full bg-[color:var(--wb-frame,var(--background))]">
                    {prefersReducedMotion ? (
                      <img
                        alt={heroMood.label}
                        className="size-full object-cover select-none"
                        decoding="async"
                        draggable={false}
                        src={heroMood.poster}
                      />
                    ) : (
                      <video
                        autoPlay
                        className="size-full object-cover select-none"
                        data-hero-avatar-video=""
                        draggable={false}
                        key={heroMood.id}
                        loop
                        muted
                        playsInline
                        poster={heroMood.poster}
                        src={heroMood.video}
                      />
                    )}
                  </div>
                </div>
                <div className="font-semibold text-[14px] tracking-tight">
                  {heroMood.label}
                  <span
                    className={cn("ml-1 font-normal text-[11.5px]", TONE.muted)}
                  >
                    · {heroMood.role}
                  </span>
                </div>
                <div className="mt-0.5 text-[11.5px] text-[color:var(--wb-green-fg,var(--success))]">
                  ● {heroMood.status}
                </div>
                <div className="mt-2.5 flex items-center gap-1 rounded-full border border-[color:var(--wb-line,var(--border))] bg-[color:var(--wb-frame,var(--background))] p-0.5">
                  {(["happy", "cool", "sweet"] as const).map((moodId) => {
                    const active = heroMood.id === moodId;
                    return (
                      <button
                        aria-pressed={active}
                        className={cn(
                          "cursor-pointer rounded-full px-2.5 py-0.5 font-medium text-[11px] transition-colors",
                          active
                            ? "bg-[color:var(--wb-fg,var(--primary))] text-[color:var(--wb-frame,var(--primary-foreground))]"
                            : cn(
                                TONE.muted,
                                "hover:text-[color:var(--wb-fg,var(--foreground))]",
                              ),
                        )}
                        key={moodId}
                        onClick={() => setSelectedMood(moodId)}
                        type="button"
                      >
                        {HERO_MOODS[moodId].label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </header>

          {/* 统计卡：手机 3 列 2 行；桌面 2 大（等你处理 / 可验收）+ 4 小（正在运行 / 在岗员工 / 今日完成 / 今晚定时任务） */}
          <section aria-label="今日数据">
            <dl className="m-0 grid grid-cols-3 gap-3 md:grid-cols-12">
              <Stat
                accent="red"
                actionLabel="去处理 →"
                className="col-span-1 md:col-span-6"
                featured
                hint="含员工提问、受阻任务与敏感审批"
                label={HEADLINES.waiting.label}
                toggle={toggleOf("waiting")}
                value={waitingVal}
              />
              <Stat
                accent="gold"
                actionLabel="去验收 →"
                className="col-span-1 md:col-span-6"
                featured
                hint="员工交来的结果，点开核验"
                label={HEADLINES.toAccept.label}
                toggle={toggleOf("toAccept")}
                value={toAcceptVal}
              />
              <Stat
                className="col-span-1 md:col-span-3"
                label={HEADLINES.running.label}
                toggle={toggleOf("running")}
                value={readingFrom(headline.running, [tasks, agents])}
              />
              <Stat
                className="col-span-1 md:col-span-3"
                label="在岗员工"
                value={reading(agents, () => counts.onDuty)}
              />
              <Stat
                className="col-span-1 md:col-span-3"
                label="今日完成"
                value={readingOf([tasks, agents], () => counts.doneToday)}
              />
              <Stat
                className="col-span-1 md:col-span-3"
                label="今晚定时任务"
                value={readingOf(
                  [overview, automationsReading],
                  () => counts.tonight,
                )}
              />
            </dl>
            {expanded && openRows ? (
              <HeadlinePanel id={panelId} rows={openRows} which={expanded} />
            ) : null}
          </section>

          {/* 在岗员工横向动态条：常播动态头像（按实时状态切换 idle / working / waiting_for_subagents） */}
          {summonedAgents.length > 0 ? (
            <section aria-labelledby="workbench-onduty-title">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h2
                  className={cn(sectionTitleClassName, "mb-0")}
                  id="workbench-onduty-title"
                >
                  在岗员工动态
                </h2>
                <Link
                  className={cn(
                    "font-medium text-[12px] transition-colors hover:underline",
                    TONE.muted,
                    TONE.focus,
                  )}
                  to="/contacts"
                >
                  查看全部 →
                </Link>
              </div>
              <ul className="m-0 flex list-none gap-3 overflow-x-auto p-0 pb-1">
                {summonedAgents.slice(0, 8).map((agent) => {
                  const status = knownPresence(
                    presenceMap.get(agent.id),
                  )?.status;
                  const meta = presenceText(status);
                  const motion = presenceToMotion(status);
                  const content = (
                    <>
                      <ChannelAvatar
                        motion={motion}
                        motionPolicy="always"
                        participantIds={[agent.id]}
                        size={42}
                        typing={status === "working"}
                      />
                      <span className="flex min-w-0 flex-1 flex-col text-left">
                        <span className="truncate font-semibold text-[13.5px]">
                          {agent.name}
                        </span>
                        <span
                          className={cn(
                            "mt-0.5 truncate font-medium text-[11.5px]",
                            meta.toneClass,
                          )}
                        >
                          ● {meta.label}
                        </span>
                      </span>
                    </>
                  );
                  return (
                    <li className="shrink-0" key={agent.id}>
                      {cards ? (
                        <button
                          className={cn(
                            "flex w-[184px] cursor-pointer items-center gap-3 rounded-[16px] border px-3.5 py-2.5 shadow-[var(--wb-shadow-1,none)] transition-[transform,border-color,box-shadow] duration-150 motion-safe:hover:-translate-y-px hover:border-[color:var(--wb-line2,var(--border))] hover:shadow-[var(--wb-shadow-2,none)]",
                            TONE.card,
                            TONE.line,
                            TONE.fg,
                            TONE.focus,
                          )}
                          onClick={() => cards.openEmployeeCard(agent.id)}
                          type="button"
                        >
                          {content}
                        </button>
                      ) : (
                        <Link
                          className={cn(
                            "flex w-[184px] items-center gap-3 rounded-[16px] border px-3.5 py-2.5 shadow-[var(--wb-shadow-1,none)] transition-[transform,border-color,box-shadow] duration-150 motion-safe:hover:-translate-y-px hover:border-[color:var(--wb-line2,var(--border))] hover:shadow-[var(--wb-shadow-2,none)]",
                            TONE.card,
                            TONE.line,
                            TONE.fg,
                            TONE.focus,
                          )}
                          params={{ agentId: agent.id }}
                          to="/bots/$agentId/setup"
                        >
                          {content}
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {/* 今日动态：2px 竖线时间线 + 空状态宝小熊插画 */}
          <section aria-labelledby="workbench-feed-title">
            <h2 className={sectionTitleClassName} id="workbench-feed-title">
              今日动态
            </h2>
            <div
              className={cn(
                "rounded-[16px] border px-4 py-3 shadow-[var(--wb-shadow-1,none)]",
                TONE.card,
                TONE.line,
              )}
            >
              {feed.length > 0 ? (
                <ol className="relative m-0 ml-2.5 list-none space-y-2.5 border-[color:var(--wb-line2,var(--border))] border-l-2 p-0 pl-4">
                  {feed.map((task) => {
                    const who = task.executorAgentId
                      ? names.get(task.executorAgentId)
                      : undefined;
                    return (
                      <li
                        className={cn(
                          "relative flex items-center gap-2.5 py-1 text-[13px]",
                          TONE.fg2,
                        )}
                        key={task.id}
                      >
                        <span
                          aria-hidden="true"
                          className="absolute -left-[22px] size-2.5 rounded-full border-2 border-[color:var(--wb-card,var(--card))] bg-[color:var(--wb-gold,var(--foreground))]"
                        />
                        <span aria-hidden="true" className="shrink-0">
                          {task.executorAgentId ? (
                            <ChannelAvatar
                              participantIds={[task.executorAgentId]}
                              size={26}
                            />
                          ) : (
                            <IconCircleCheck
                              className={cn("size-[26px]", TONE.muted)}
                            />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          {who
                            ? `${who} 完成了「${task.title}」`
                            : `「${task.title}」已完成`}
                        </span>
                        <time
                          className={cn(
                            "shrink-0 font-mono text-[11.5px] tabular-nums",
                            TONE.muted,
                          )}
                          dateTime={task.updatedAt}
                        >
                          {clockOf(task.updatedAt)}
                        </time>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <div className="flex items-center gap-3.5 py-2">
                  <img
                    alt=""
                    aria-hidden="true"
                    className="size-12 shrink-0 object-contain select-none"
                    decoding="async"
                    draggable={false}
                    src={IP_HERO_IMAGES.casual}
                  />
                  <p className={cn("m-0 text-[13px]", TONE.muted)}>
                    {feedReady
                      ? "今天还没有做完的任务。"
                      : (tasks.isError && !tasks.data) ||
                          (agents.isError && !agents.data)
                        ? "读不到今天的任务。"
                        : "正在读取今天的任务…"}
                  </p>
                </div>
              )}
            </div>
          </section>

          <section aria-labelledby="workbench-apps-title">
            <h2 className={sectionTitleClassName} id="workbench-apps-title">
              应用
            </h2>
            <ul className={tileGridClassName}>
              {apps.map((tile) => (
                <TileLink key={tile.id} tile={tile} />
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
