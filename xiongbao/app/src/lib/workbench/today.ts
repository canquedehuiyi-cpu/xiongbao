import type { ApprovalInboxData } from "@/lib/approvals";
import type { UnifiedEntry } from "@/lib/autonomous/unified";
import { wordsOnlyOf } from "@/lib/tasks/words-only";

/*
 * 工作台首页的今日口径（聊天工作台规格「今日 / 今晚的口径」），全按浏览器本地时区：
 *
 * - 今日完成：今天 0 点以来做完的任务。任务看板（`/api/tasks`）没有完成时间，所以按规格退一步，用
 *   「今天更新、状态是做完了」判断，不加字段。做完了是两个状态：员工做完、等你查收（`awaiting_review`，
 *   服务端 `projector.finished` 写的），和你查收或归档后的已完成（`done`）。失败不算。
 *   - 只数本人的员工做完的（和「在岗员工」是同一群人）：团队版的看板读得到整个工作区的卡，别人员工做完的
 *     不算进这个人的今日完成，两个数才对得上。
 *   - 员工只答了一段话就交了的（`wordsOnlyOf`）不算：是不是只要这些，等你查收了才知道。
 *   - 归档了的卡（`archivedAt` 有值）不算：归档会把 `updatedAt` 刷成归档那一刻，算进来就会在归档时冒出
 *     一条「X 完成了「…」」。
 * - 今晚定时任务：现在到下一个早上 06:00 之间要跑的自主工作项（`nextRunAt`）。
 */

/** 任务看板一张卡里这里用得到的几项（`/api/tasks` 的形状）。 */
export type TodayTask = {
  id: string;
  title: string;
  executorAgentId: string | null;
  status: string;
  updatedAt: string;
  /** 归档的时间；没归档（或归档后又动过）是 null，老服务端不带。 */
  archivedAt?: string | null;
  /** 这件活在哪段对话里做的（看板的 `open`）；地方没了是 null，老服务端不带。 */
  open?: { kind: string; id: string } | null;
  /** 老服务端只给这个：任务所在的单聊。 */
  channelRef?: string | null;
  /**
   * 上一轮失败时记下的一句话（看板同一列 `lastError`）；下一轮成功才清掉，所以新一轮在跑时它可能还在。
   * 一轮失败服务器不改卡的状态，卡仍是 `running`。老服务端不带。
   */
  lastError?: string | null;
  /** 员工交出来的东西（看板同一列）；只有一段话的那种（`wordsOnlyOf`），等你看过才算做完。老服务端不带。 */
  deliverableRef?: unknown;
};

/** 算「做完了」的任务状态。 */
export const COMPLETED_STATUSES: readonly string[] = [
  "awaiting_review",
  "done",
];

/** 员工交了成果、等你验收的状态（交付闭环的「已提交 · 待验收」）。 */
export const TO_ACCEPT_STATUS = "awaiting_review";

/** 员工正在做的状态。 */
export const RUNNING_STATUS = "running";

/** 工作台从任务看板读的状态：做完了的两种，加上正在做的。 */
export const WORKBENCH_STATUSES: readonly string[] = [
  ...COMPLETED_STATUSES,
  RUNNING_STATUS,
];

/** 今晚到早上几点为止。 */
const TONIGHT_ENDS_AT_HOUR = 6;

/** 今日动态最多几条。 */
export const FEED_LIMIT = 10;

/** 本地时区今天 0 点。 */
export function startOfToday(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** 今晚到哪一刻为止：下一个本地早上 06:00（凌晨时是当天的 06:00）。 */
export function tonightEnds(now: Date): Date {
  const end = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    TONIGHT_ENDS_AT_HOUR,
  );
  if (now.getTime() >= end.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

const timeOf = (value: string | null | undefined) =>
  value ? Date.parse(value) : Number.NaN;

/** 本人的员工（`employees`）今天做完、没归档的任务，最近的在前。 */
function completedToday<T extends TodayTask>(
  tasks: readonly T[],
  employees: readonly string[],
  now: Date,
) {
  const since = startOfToday(now).getTime();
  const own = new Set(employees);
  return tasks
    .filter(
      (task) =>
        task.executorAgentId !== null &&
        own.has(task.executorAgentId) &&
        !task.archivedAt &&
        COMPLETED_STATUSES.includes(task.status) &&
        !(
          task.status === TO_ACCEPT_STATUS && wordsOnlyOf(task.deliverableRef)
        ) &&
        timeOf(task.updatedAt) >= since,
    )
    .sort((a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt));
}

export type TodayStats = {
  onDuty: number;
  doneToday: number;
  tonight: number;
};

/**
 * 工作台前三格之后的三个数：在岗员工（本人的员工数）、今日完成（这些员工今天做完的）、今晚定时任务。
 * `employees` 是本人员工的 id。每个数只管把给它的东西数对；哪个来源没读到，由页面决定不画那个数。
 */
export function todayStats(input: {
  tasks: readonly TodayTask[];
  autonomous: readonly Pick<UnifiedEntry, "nextRunAt">[];
  employees: readonly string[];
  now: Date;
}): TodayStats {
  const from = input.now.getTime();
  const until = tonightEnds(input.now).getTime();
  return {
    onDuty: input.employees.length,
    doneToday: completedToday(input.tasks, input.employees, input.now).length,
    tonight: input.autonomous.filter((entry) => {
      const next = timeOf(entry.nextRunAt);
      return next >= from && next < until;
    }).length,
  };
}

/** 「你的任务」（`/api/bot-tasks`）里这里用得到的几项。 */
export type WaitingTaskSource = {
  status: string;
  /** 任务那段对话的线程；对话没了是 null。 */
  threadId: string | null;
};

/** 「你的任务」里在等你的状态（服务端 `tasks/state.ts`：对话里有待批的动作、员工的提问或确认卡）。 */
export const TASK_NEEDS_INPUT = "needs_input";

/** 「你的任务」里在等你的那几件。 */
export function waitingTasks<T extends WaitingTaskSource>(
  tasks: readonly T[],
): T[] {
  return tasks.filter((task) => task.status === TASK_NEEDS_INPUT);
}

/**
 * 审批收件箱里还在等你决定的系统审批。给了 `tasks` 时，去掉落在一件在等你的任务对话里的：那件任务按一件算
 * （见 `headlineCounts`），里面的审批不再单算。
 */
export function waitingApprovals(
  inbox: ApprovalInboxData,
  tasks: readonly WaitingTaskSource[] = [],
): ApprovalInboxData["requests"] {
  const inTasks = new Set(
    waitingTasks(tasks)
      .map((task) => task.threadId)
      .filter((thread): thread is string => Boolean(thread)),
  );
  return inbox.requests.filter(
    (request) =>
      request.status === "pending" && !inTasks.has(request.action.threadId),
  );
}

export type HeadlineCounts = {
  waiting: number | null;
  toAccept: number | null;
  running: number | null;
};

/**
 * 工作台前三格（spec §5.7.4、A10），哪个来源读不到那一格就是 null，页面画「—」：
 *
 * - 等你处理 = 系统审批 + 员工提问 + 在等你的任务，同一件事只算一次：
 *   - 员工提问是 `/api/bots/attention` 每位员工的 `questions`。员工画的确认卡只在 `questions` 里（Task 13），
 *     不进系统审批。`attention` 的 `approvals` 和收件箱是同一批系统审批，收件箱的 `questions` 和这里的员工
 *     提问是同一批，都不再加。
 *   - `attention` 不数「你的任务」对话里的提问、确认卡和审批（服务端 `inListedTask`），它们让那件任务变成
 *     `needs_input`。这样的任务一件算一件，和服务端「一件任务等一个审批是一件事，不是两件」同一个规矩：
 *     收件箱里线程落在这些任务里的系统审批不再单算（`waitingApprovals(inbox, tasks)`），里面的提问 attention
 *     本来就没数。
 *   - 系统审批是收件箱里还在等的、不在上面这些任务里的。
 *   三个来源缺一个就是 null。
 * - 可验收 = 员工交了成果、等你验收的任务（`awaiting_review`）。
 * - 正在运行 = 正在做的任务，调用方已经挑好。
 */
export function headlineCounts(input: {
  inbox: ApprovalInboxData | undefined;
  attention: readonly { approvals: number; questions: number }[] | undefined;
  /** 「你的任务」（`/api/bot-tasks`）。 */
  tasks: readonly WaitingTaskSource[] | undefined;
  deliveries: readonly { status: string }[] | undefined;
  running: readonly unknown[] | undefined;
}): HeadlineCounts {
  const { inbox, attention, tasks, deliveries, running } = input;
  return {
    waiting:
      inbox && attention && tasks
        ? waitingApprovals(inbox, tasks).length +
          attention.reduce((sum, bot) => sum + bot.questions, 0) +
          waitingTasks(tasks).length
        : null,
    toAccept: deliveries
      ? deliveries.filter((task) => task.status === TO_ACCEPT_STATUS).length
      : null,
    running: running ? running.length : null,
  };
}

/**
 * 今日动态：本人的员工（`employees`）今天做完的任务，口径和「今日完成」一样，按时间倒序，最多
 * `FEED_LIMIT` 条。
 */
export function todayFeed<T extends TodayTask>(
  tasks: readonly T[],
  employees: readonly string[],
  now: Date,
): T[] {
  return completedToday(tasks, employees, now).slice(0, FEED_LIMIT);
}

/** 按本地时间问好：5–11 点早上好，12–17 点下午好，其余晚上好。 */
export function greetingFor(now: Date): "早上好" | "下午好" | "晚上好" {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "早上好";
  if (hour >= 12 && hour < 18) return "下午好";
  return "晚上好";
}

/** 时间写成本地的 `HH:MM`。 */
export function clockOf(value: string): string {
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
