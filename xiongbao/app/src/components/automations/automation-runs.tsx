import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type Automation,
  type AutomationFiring,
  automationFiringsQueryOptions,
  firingFailed,
  firingInFlight,
  firingStatusWord,
  TRIGGER_KIND_LABEL,
} from "@/lib/automations/queries";
import { relativeTime } from "@/lib/relative-time";
import { cn } from "@/lib/utils";

/*
 * docs/design/ios-studio `.badge`, as the automation's own state pill: a failure (or the firing that
 * tripped the breaker) is the alert pill, a run in flight the bright one with a breathing dot, a
 * success the quiet bright one, and a skip, a wait or a queue the dim one. The words carry it.
 */
const BADGE =
  "inline-flex items-center gap-[5px] whitespace-nowrap rounded-full px-[8px] py-[3px] font-semibold text-[11px]";

function tone(status: string): string {
  if (firingFailed(status)) return "bg-signal-soft text-signal-ink";
  if (firingInFlight(status) || status === "succeeded") {
    return "bg-foreground/[0.09] text-foreground";
  }
  return "bg-foreground/[0.05] text-muted-foreground";
}

function formatInstant(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString("zh-CN", { hour12: false });
}

function FiringRow({ firing }: { firing: AutomationFiring }) {
  return (
    <li
      className="flex flex-wrap items-center gap-x-[8px] gap-y-[2px] text-[12px] leading-[18px]"
      data-firing={firing.id}
    >
      <time
        className="tabular-nums text-foreground/90"
        dateTime={firing.at}
        title={formatInstant(firing.at)}
      >
        {relativeTime(firing.at)}
      </time>
      <span className="text-muted-foreground">
        {firing.triggerKind
          ? TRIGGER_KIND_LABEL[firing.triggerKind]
          : "触发条件已不可读"}
      </span>
      <span className={cn(BADGE, tone(firing.status))}>
        {firingInFlight(firing.status) ? (
          <span
            aria-hidden="true"
            className="size-[5px] shrink-0 rounded-full bg-foreground motion-safe:animate-pulse"
          />
        ) : null}
        {firingStatusWord(firing.status)}
      </span>
      {/* Why it failed or was skipped, in the words the server recorded. Red only for a failure: a
          skip (paused, a full month, the last run still going) is not something that went wrong. */}
      {firing.error ? (
        <span
          className={cn(
            "min-w-0 basis-full break-words",
            firingFailed(firing.status)
              ? "text-signal-ink"
              : "text-muted-foreground",
          )}
        >
          原因：{firing.error}
        </span>
      ) : null}
    </li>
  );
}

/**
 * 验收 08: an automation's run history in its detail — each firing newest first, when it started
 * (relative, the instant on hover), what started it, how it ended and, for a failure or a skip, why;
 * then the way to the task board, where every firing has its card to review (查收).
 */
export function AutomationRuns({
  automation,
  boardQuery = automation.name,
}: {
  automation: Automation;
  /**
   * What the board is searched by to find these runs' cards: a Waker firing's card carries the
   * automation's name, a WakerFlow run's card the Flow's own (the run-start path names it).
   */
  boardQuery?: string;
}) {
  const firings = useQuery(automationFiringsQueryOptions(automation.id));

  return (
    <section aria-label="运行记录" className="flex flex-col gap-[6px] pt-2">
      <h3 className="font-semibold text-[12px] text-foreground/90">运行记录</h3>
      {firings.isPending ? (
        <Skeleton className="h-[18px] w-full max-w-[320px]" />
      ) : firings.isError ? (
        <p className="text-destructive text-xs">
          运行记录加载失败：{firings.error.message}
        </p>
      ) : firings.data.length === 0 ? (
        <p className="text-muted-foreground text-xs">还没有运行过</p>
      ) : (
        <ol aria-label="运行记录列表" className="flex flex-col gap-[6px]">
          {firings.data.map((firing) => (
            <FiringRow firing={firing} key={firing.id} />
          ))}
        </ol>
      )}
      <Link
        className="self-start text-[12px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
        search={{ q: boardQuery, period: "all" }}
        to="/tasks"
      >
        到任务看板查收
      </Link>
    </section>
  );
}
