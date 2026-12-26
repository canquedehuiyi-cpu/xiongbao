import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isBareRunStop,
  runStopReasonOf,
  runStopText,
} from "@xiongbao/shared/run-stop";
import { VOIDED_REASON } from "@xiongbao/shared/voided-work";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { useScheduleZone, useZoneNote } from "@/lib/settings/work-hours";
import { taskAction } from "@/lib/tasks/actions";
import {
  cancelTask,
  type DeliveryVerb,
  deliveryErrorText,
  denyExtension,
  dueText,
  editCriteria,
  extendTask,
  nudgeTask,
  pendingExtension,
  plainErrorText,
  reassignTask,
  returnTask,
  taskEventsQueryOptions,
  trackTask,
} from "@/lib/tasks/delivery";
import { cn } from "@/lib/utils";
import { useSkinId } from "@/skins/store";

/*
 * 在跟卡上的几个动作（交付闭环 Task 8）：验收、退回（写原因）、取消、催一下、准许延期、换人接手。看板的
 * 卡和卡片详情用同一套，接口见 `lib/tasks/delivery.ts`。颜色只从 `--wb-*` 令牌取（`skin.css`）。
 */

/*
 * 卡片详情和这些弹层也可能在别的皮肤里打开（手机推送、深链落到 `/tasks/<id>`），那里没有 `--wb-*`。
 * 这时在弹出层的根上把用到的令牌接到应用自己的令牌上，颜色不至于透明。默认皮肤里什么都不加。
 */
const WB_FALLBACK = {
  "--wb-bg": "var(--background)",
  "--wb-list": "var(--popover)",
  "--wb-card": "var(--card)",
  "--wb-card2": "var(--muted)",
  "--wb-hover": "var(--accent)",
  "--wb-fg": "var(--foreground)",
  "--wb-fg2": "var(--foreground)",
  "--wb-muted": "var(--muted-foreground)",
  "--wb-line": "var(--border)",
  "--wb-line2": "var(--border)",
  "--wb-blue": "var(--primary)",
  "--wb-blue-fg": "var(--primary-foreground)",
  "--wb-blue-line": "var(--primary)",
  "--wb-blue-soft": "color-mix(in oklab, var(--primary) 14%, transparent)",
  "--wb-blue-text": "var(--primary)",
  "--wb-danger-fg": "var(--destructive)",
  "--wb-danger-soft":
    "color-mix(in oklab, var(--destructive) 14%, transparent)",
  "--wb-danger-line": "var(--destructive)",
  "--wb-amber": "#d98a00",
  "--wb-amber-soft": "rgba(245, 165, 36, 0.15)",
  "--wb-amber-fg": "#b06f00",
  "--wb-green": "#2f9e6a",
  "--wb-green-fg": "#1f9d63",
  "--wb-main": "var(--background)",
  "--wb-ctx-track": "var(--muted)",
  "--wb-radius": "12px",
  "--wb-radius-pill": "99px",
} as CSSProperties;

/** 别的皮肤里给弹出层根元素的兜底令牌；默认皮肤为 undefined。 */
export function useWbFallback(): CSSProperties | undefined {
  return useSkinId() === "xiongbao" ? undefined : WB_FALLBACK;
}

/**
 * 作息时区和这台设备的钟不一样时，清点页、卡片详情顶上的一行小字：「时间按你的作息时区（中国标准时间）显示」。
 * 一样时什么都不画。
 */
export function ZoneNote({ now }: { now?: Date }) {
  const note = useZoneNote(now);
  if (!note) return null;
  return (
    <p className="m-0 text-(--wb-muted) text-[12px]" data-zone-note>
      {note}
    </p>
  );
}

/**
 * 「当作一件活来跟」（规格第 1 节，你手动跟）：卡片详情和对话侧栏的「目标」块上，给不在跟、还没结束的卡。
 * 成功后看板、详情、侧栏一起重读，卡进「派出 · 待接下」；被拒时写服务器的中文原话（接活功能关着、已经
 * 在跟、已经结束），说不清的换成按动作写好的中文。
 */
export function TrackButton({
  taskId,
  size = "md",
  className,
}: {
  taskId: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const queryClient = useQueryClient();
  const track = useMutation({
    mutationFn: () => trackTask(taskId),
    retry: false,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks-briefing"] });
      void queryClient.invalidateQueries({
        queryKey: ["conversation-sidebar"],
      });
    },
  });
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <button
        className={cn(deliveryButton(true, size), "self-start")}
        disabled={track.isPending || track.isSuccess}
        onClick={() => track.mutate()}
        type="button"
      >
        {track.isPending
          ? "正在加入三步收货…"
          : track.isSuccess
            ? "已经在跟了"
            : "当作一件活来跟"}
      </button>
      {track.error ? (
        <p className="m-0 text-(--wb-danger-fg) text-[12.5px]" role="alert">
          {deliveryErrorText(track.error, "track")}
        </p>
      ) : null}
    </div>
  );
}

/** 设计稿 1 的按钮：32px 高的灰按钮，`primary` 是验收那种蓝按钮。 */
export const deliveryButton = (
  primary = false,
  size: "sm" | "md" | "lg" = "sm",
) =>
  cn(
    "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[8px] border px-3 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-(--wb-blue) disabled:cursor-default disabled:opacity-60",
    size === "sm"
      ? "h-8 text-[13px]"
      : size === "md"
        ? "h-9 px-[14px] text-[13px]"
        : "h-11 rounded-[10px] text-[14px]",
    primary
      ? "border-(--wb-blue) bg-(--wb-blue) font-semibold text-(--wb-blue-fg) hover:opacity-90"
      : "border-(--wb-line2) bg-(--wb-card2) text-(--wb-fg) hover:bg-(--wb-hover)",
  );

const FIELD =
  "w-full rounded-[10px] border border-(--wb-line2) bg-(--wb-card2) px-3 py-2 text-(--wb-fg) text-[14px] outline-none placeholder:text-(--wb-muted) focus-visible:border-(--wb-blue)";

/** 卡片上一个动作要知道的那张卡。 */
export type ActionCard = {
  id: string;
  title: string;
  executorAgentId: string | null;
};

type DeliveryWriteVerb = "review" | "cancel" | "nudge";
type TerminalDeliveryVerb = "review" | "cancel";

/**
 * 不带输入的几个写：验收、取消、催一下。用 ref 同步挡住同一渲染帧内的连点，并记住终态动作
 * （验收、取消）已成功的卡，避免列表重读回来前按钮再次闪烁可点；失败时解锁并留下服务器自己的那句话。
 * 写结束后看板、摘要和清点一起重读。
 */
export function useDeliveryWrites() {
  const queryClient = useQueryClient();
  const inflightRef = useRef(new Set<string>());
  const activeVerbRef = useRef(new Map<string, DeliveryWriteVerb>());
  const completedRef = useRef(new Map<string, TerminalDeliveryVerb>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [activeVerb, setActiveVerb] = useState<
    ReadonlyMap<string, DeliveryWriteVerb>
  >(new Map());
  const [completed, setCompleted] = useState<
    ReadonlyMap<string, TerminalDeliveryVerb>
  >(new Map());
  const [failure, setFailure] = useState<{
    title: string;
    message: string;
  } | null>(null);
  const write = useMutation({
    mutationFn: (input: {
      card: ActionCard;
      verb: DeliveryWriteVerb;
      deliveryEventId?: string;
    }) =>
      input.verb === "review"
        ? taskAction({
            id: input.card.id,
            verb: "review",
            deliveryEventId: input.deliveryEventId,
          })
        : input.verb === "cancel"
          ? cancelTask(input.card.id)
          : nudgeTask(input.card.id),
    // 写没收到回应时也可能已经落了地：不重放，只把话说出来。
    retry: false,
    onSuccess: (_data, input) => {
      if (input.verb === "review" || input.verb === "cancel") {
        completedRef.current.set(input.card.id, input.verb);
        setCompleted(new Map(completedRef.current));
      }
    },
    onError: (error, input) =>
      setFailure({
        title: input.card.title,
        message: deliveryErrorText(error, input.verb),
      }),
    onSettled: (_data, _error, input) => {
      inflightRef.current.delete(input.card.id);
      activeVerbRef.current.delete(input.card.id);
      setBusy(new Set(inflightRef.current));
      setActiveVerb(new Map(activeVerbRef.current));
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks-summary"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks-briefing"] });
    },
  });
  return {
    busy,
    activeVerb,
    completed,
    failure,
    clearFailure: () => setFailure(null),
    run: (
      card: ActionCard,
      verb: DeliveryWriteVerb,
      options?: { deliveryEventId?: string },
    ) => {
      if (inflightRef.current.has(card.id) || completedRef.current.has(card.id))
        return;
      inflightRef.current.add(card.id);
      activeVerbRef.current.set(card.id, verb);
      setFailure(null);
      setBusy(new Set(inflightRef.current));
      setActiveVerb(new Map(activeVerbRef.current));
      write.mutate({ card, verb, deliveryEventId: options?.deliveryEventId });
    },
  };
}

/**
 * 卡上「上一轮出错」那一行。原因像一句通俗中文就照写；不像（英文异常、网关报错）就只说「上一轮出错了」，
 * 原文折叠在「技术细节」里，要看的人点开看。
 *
 * 上一轮是被停下的（提前结束、步数到顶、超时，`shared/run-stop`）就不说出错：用受阻卡头那种提醒色写
 * 「上一轮被停下了：<原因>」，和流水同一个说法。原文不只是停下那一句时，照旧折叠在「技术细节」里。
 */
export function LastError({
  raw,
  className,
}: {
  raw: string;
  className?: string;
}) {
  // 不是出错：账号停用过，这件活不会自己接着做。
  if (raw === VOIDED_REASON)
    return (
      <p
        className={cn(
          "m-0 text-(--wb-amber-fg) leading-[1.5] [overflow-wrap:anywhere]",
          className,
        )}
      >
        {raw}
      </p>
    );
  const stop = runStopReasonOf(raw);
  if (stop) {
    const said = `上一轮被停下了：${runStopText(stop)}`;
    return isBareRunStop(raw) ? (
      <p
        className={cn(
          "m-0 text-(--wb-amber-fg) leading-[1.5] [overflow-wrap:anywhere]",
          className,
        )}
        data-run-stop=""
      >
        {said}
      </p>
    ) : (
      <TechnicalError
        className={className}
        data-run-stop=""
        raw={raw}
        said={said}
        tone="amber"
      />
    );
  }
  const plain = plainErrorText(raw);
  if (plain)
    return (
      <p
        className={cn(
          "m-0 text-(--wb-danger-fg) leading-[1.5] [overflow-wrap:anywhere]",
          className,
        )}
      >
        上一轮出错：{plain}
      </p>
    );
  return <TechnicalError className={className} raw={raw} said="上一轮出错了" />;
}

/** 一句人话，后面折叠着原文。 */
export function TechnicalError({
  said,
  raw,
  className,
  tone = "danger",
  "data-run-stop": runStop,
}: {
  /** 折叠前的那句人话；流水里那一行已经说了「这一轮出错了」，就不再说。 */
  said?: ReactNode;
  raw: string;
  className?: string;
  /** 那句人话的颜色：出错是红色，被停下是提醒色。 */
  tone?: "danger" | "amber";
  "data-run-stop"?: string;
}) {
  return (
    <div
      className={cn("flex flex-col gap-0.5 leading-[1.5]", className)}
      data-run-stop={runStop}
    >
      {said ? (
        <span
          className={
            tone === "amber" ? "text-(--wb-amber-fg)" : "text-(--wb-danger-fg)"
          }
        >
          {said}
        </span>
      ) : null}
      <details className="text-(--wb-muted)">
        <summary className="cursor-pointer outline-none hover:text-(--wb-fg2) focus-visible:text-(--wb-fg)">
          技术细节
        </summary>
        <code className="mt-1 block whitespace-pre-wrap break-all font-mono text-[11.5px]">
          {raw}
        </code>
      </details>
    </div>
  );
}

/** 写失败时卡片上方的一行：哪件活、服务器怎么说。 */
export function WriteFailure({
  failure,
  onDismiss,
}: {
  failure: { title: string; message: string } | null;
  onDismiss: () => void;
}) {
  if (!failure) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-(--wb-radius) border border-(--wb-danger-line) bg-(--wb-danger-soft) px-4 py-2.5 text-(--wb-fg) text-[13px]"
      role="alert"
    >
      <span>
        「{failure.title}」没处理成：{failure.message}
      </span>
      <button
        className={cn(deliveryButton(), "ml-auto h-7")}
        onClick={onDismiss}
        type="button"
      >
        知道了
      </button>
    </div>
  );
}

/** 三个弹层共用的外框。 */
function ActionDialog({
  title,
  description,
  children,
  onClose,
  busy,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
  onClose: () => void;
  busy: boolean;
}) {
  const fallback = useWbFallback();
  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      open
    >
      <DialogContent
        className="max-w-[460px] gap-3 rounded-[16px] border-(--wb-line2) bg-(--wb-card) p-[22px] text-(--wb-fg)"
        showCloseButton={false}
        style={fallback}
      >
        <DialogTitle className="m-0 font-semibold text-(--wb-fg) text-[17px]">
          {title}
        </DialogTitle>
        <DialogDescription className="m-0 text-(--wb-fg2) text-[13.5px] leading-[1.7]">
          {description}
        </DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function DialogFailure({
  error,
  verb,
}: {
  error: unknown;
  verb: DeliveryVerb;
}) {
  if (!error) return null;
  return (
    <p className="m-0 text-(--wb-danger-fg) text-[13px]" role="alert">
      {deliveryErrorText(error, verb)}
    </p>
  );
}

/**
 * 弹层底部：「先不」，加上表单自己写的提交按钮（`children`）。提交按钮写在各自的 `<form>` 里，读代码（和表单
 * 守卫 `tests/form-submit-controls.test.ts`）一眼就看得出这个表单由谁提交。
 */
function DialogButtons({
  onClose,
  busy,
  children,
}: {
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex justify-end gap-2.5">
      <button
        className={deliveryButton(false, "md")}
        disabled={busy}
        onClick={onClose}
        type="button"
      >
        先不
      </button>
      {children}
    </div>
  );
}

/** 弹层的提交按钮（蓝的）。 */
const SUBMIT = deliveryButton(true, "md");

const useSettled = () => {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    void queryClient.invalidateQueries({ queryKey: ["tasks-summary"] });
    void queryClient.invalidateQueries({ queryKey: ["tasks-briefing"] });
  };
};

/**
 * 退回（规格第 6 节）：原因必填，服务器以你的名义把它发进这件活的对话，员工接着做。只写空格不算原因，
 * 提交按钮一直灰着。
 */
export function ReturnDialog({
  card,
  onClose,
}: {
  card: ActionCard;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const settled = useSettled();
  const send = useMutation({
    mutationFn: (text: string) => returnTask(card.id, text),
    retry: false,
    onSuccess: () => onClose(),
    onSettled: settled,
  });
  const text = reason.trim();
  return (
    <ActionDialog
      busy={send.isPending}
      description="写清楚哪里不对、要它怎么改。原因会以你的名义发进这件活的对话，员工接着改，改完再交给你验收。"
      onClose={onClose}
      title={`退回「${card.title}」`}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (text && !send.isPending) send.mutate(text);
        }}
      >
        <textarea
          aria-label="退回原因"
          className={cn(FIELD, "min-h-[96px] resize-y leading-[1.6]")}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
          placeholder="例如：缺了 C 家的电话，补上再交"
          value={reason}
        />
        <span className="text-(--wb-muted) text-[12px]">
          {text ? `${text.length} / 500` : "退回要写原因，写了才能提交。"}
        </span>
        <DialogFailure error={send.error} verb="return" />
        <DialogButtons busy={send.isPending} onClose={onClose}>
          <button
            className={SUBMIT}
            disabled={!text || send.isPending}
            type="submit"
          >
            {send.isPending ? "正在退回…" : "退回给员工"}
          </button>
        </DialogButtons>
      </form>
    </ActionDialog>
  );
}

/**
 * 准许延期到……：员工申请过、还没答复，就答复那条申请（默认填它要的时间）；没申请过就是你直接改预计时间。
 * 时间照你平时说的写（「16:00」「40 分钟」「明天上午十点」），服务器按你的时区认。
 */
export function ExtendDialog({
  card,
  onClose,
  now = new Date(),
  mode = "extend",
}: {
  card: ActionCard;
  onClose: () => void;
  now?: Date;
  /**
   * `edit` 是对话里接活回执上的「改预计时间」：标题、输入框和按钮都按「改预计时间」说；员工有待答复的
   * 延期申请时，在说明里讲明这次填的时间会作为对那条申请的答复。
   */
  mode?: "extend" | "edit";
}) {
  const editing = mode === "edit";
  const events = useQuery(taskEventsQueryOptions(card.id));
  const latest = events.data ? pendingExtension(events.data) : null;
  /*
   * 弹层打开时（流水第一次读到时）要答复的是哪一条申请，记下来，之后就答复这一条（`pending`）。流水每 5 秒
   * 重读一次：那条申请在别处（另一台设备、对话里的延期卡）被答复了，或员工又申请了一次，此刻的就和记下的
   * 不一样了（`moved`）——这时不让提交：不能悄悄从「答复申请」变成直接改预计时间，盖掉别处刚定的时间。
   */
  const [opened, setOpened] = useState<{
    pending: ReturnType<typeof pendingExtension>;
  } | null>(null);
  if (opened === null && events.data) setOpened({ pending: latest });
  const pending = opened ? opened.pending : latest;
  const moved =
    opened !== null &&
    (opened.pending?.eventId ?? null) !== (latest?.eventId ?? null);
  /*
   * 员工要的时间按作息时区写进输入框（「明早 10:30」），只给人看。没改输入框就提交时，送的是那条申请里的
   * 原时间（ISO），不是这段文字：服务器不用再认一遍字，作息时区还没读到时也不会差几个小时。改了输入框的，
   * 照旧送你写的话，服务器按作息时区认。
   */
  const zone = useScheduleZone();
  const requested = pending?.dueAt ? dueText(pending.dueAt, now, zone) : "";
  const [typed, setTyped] = useState<string | null>(null);
  const value = typed ?? requested;
  const settled = useSettled();
  const send = useMutation({
    mutationFn: (dueAt: string) =>
      extendTask(
        card.id,
        dueAt,
        pending
          ? { requestedDueAt: pending.dueAt, requestEventId: pending.eventId }
          : null,
      ),
    retry: false,
    onSuccess: () => onClose(),
    onSettled: settled,
  });
  const deny = useMutation({
    // 不批的也是弹层里这一条：员工后来又申请了一次时服务器拒，不替你否掉一条你没看到的申请。
    mutationFn: () =>
      denyExtension(
        card.id,
        pending
          ? { requestedDueAt: pending.dueAt, requestEventId: pending.eventId }
          : undefined,
      ),
    retry: false,
    onSuccess: () => onClose(),
    onSettled: settled,
  });
  const busy = send.isPending || deny.isPending;
  /*
   * 读不到流水就不知道员工有没有待答复的延期申请：这时提交会绕过那条申请直接改时间，申请一直悬着。
   * 所以读失败时不让提交，请人稍后再试。
   */
  const unknown = events.isError || moved;
  return (
    <ActionDialog
      busy={busy}
      description={
        pending
          ? editing
            ? `员工有一条待答复的延期申请${requested ? `（要延到 ${requested}）` : ""}。这里填的时间会作为对它的答复：按你填的时间准许。也可以不批。`
            : `员工申请延期${requested ? `到 ${requested}` : ""}。可以照准，也可以改一个时间，或者不批。`
          : "给员工一个新的预计时间，到点还没交，服务器照常催、照常记逾期。"
      }
      onClose={onClose}
      title={
        editing
          ? `改「${card.title}」的预计时间`
          : `准许「${card.title}」延期到……`
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const dueAt =
            typed === null && pending?.dueAt ? pending.dueAt : value.trim();
          if (dueAt && !busy && !unknown && !events.isPending)
            send.mutate(dueAt);
        }}
      >
        <input
          aria-label={editing ? "改到几点" : "延到几点"}
          className={cn(FIELD, "h-10")}
          maxLength={100}
          onChange={(event) => setTyped(event.target.value)}
          placeholder="例如 16:00、40 分钟、明天上午十点"
          value={value}
        />
        {moved ? (
          <p className="m-0 text-(--wb-danger-fg) text-[13px]" role="alert">
            {opened?.pending
              ? "这条延期申请已经在别处处理了，关掉弹层看看现在的预计时间。"
              : "员工刚申请了延期，关掉弹层再打开，答复那条申请。"}
          </p>
        ) : unknown ? (
          <p className="m-0 text-(--wb-danger-fg) text-[13px]" role="alert">
            读不到这件活的延期申请，先别改，稍后再试。
          </p>
        ) : null}
        <DialogFailure error={send.error} verb="extend" />
        <DialogFailure error={deny.error} verb="deny" />
        {pending ? (
          <button
            className={cn(deliveryButton(false, "md"), "self-start")}
            disabled={busy || unknown}
            onClick={() => deny.mutate()}
            type="button"
          >
            {deny.isPending ? "正在答复…" : "不批，按原时间交"}
          </button>
        ) : null}
        <DialogButtons busy={busy} onClose={onClose}>
          <button
            className={SUBMIT}
            disabled={!value.trim() || events.isPending || unknown || busy}
            type="submit"
          >
            {busy
              ? "正在改…"
              : editing
                ? pending
                  ? "按这个时间准许"
                  : "改预计时间"
                : "准许延期"}
          </button>
        </DialogButtons>
      </form>
    </ActionDialog>
  );
}

/**
 * 改验收标准（对话里接活回执上的「改验收标准」）：你改的直接生效，员工交付时按新的核对，里面写的
 * 「必需：A、B、C」照样逐项核对。交了成果以后改不了，退回后可以再改。
 */
export function CriteriaDialog({
  card,
  current,
  onClose,
}: {
  card: ActionCard;
  /** 此刻的验收标准，预先填好。 */
  current: string | null;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState(current ?? "");
  const settled = useSettled();
  const send = useMutation({
    mutationFn: (criteria: string) => editCriteria(card.id, criteria),
    retry: false,
    onSuccess: () => onClose(),
    onSettled: settled,
  });
  const text = typed.trim();
  return (
    <ActionDialog
      busy={send.isPending}
      description="改了直接生效，员工交付时按新的标准核对。要求必须交的项，可以在末尾写「必需：A、B、C」。"
      onClose={onClose}
      title={`改「${card.title}」的验收标准`}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (text && text !== (current ?? "").trim() && !send.isPending)
            send.mutate(text);
        }}
      >
        <textarea
          aria-label="验收标准"
          className={cn(FIELD, "min-h-[96px] resize-y leading-[1.6]")}
          maxLength={1000}
          onChange={(event) => setTyped(event.target.value)}
          placeholder="例如：三家全部在售款，带本周和上周价格。必需：A 家、B 家、C 家"
          value={typed}
        />
        <DialogFailure error={send.error} verb="criteria" />
        <DialogButtons busy={send.isPending} onClose={onClose}>
          <button
            className={SUBMIT}
            disabled={
              !text || text === (current ?? "").trim() || send.isPending
            }
            type="submit"
          >
            {send.isPending ? "正在改…" : "改验收标准"}
          </button>
        </DialogButtons>
      </form>
    </ActionDialog>
  );
}

/** 换个员工接手（规格第 8 节）：新员工要重新接下，卡回到「派出 · 待接下」。 */
export function ReassignDialog({
  card,
  onClose,
}: {
  card: ActionCard;
  onClose: () => void;
}) {
  const coworkers = useQuery(agentListQueryOptions());
  const choices = (coworkers.data ?? []).filter(
    (coworker) => coworker.id !== card.executorAgentId,
  );
  const [agentId, setAgentId] = useState("");
  const settled = useSettled();
  const send = useMutation({
    mutationFn: (to: string) => reassignTask(card.id, to),
    retry: false,
    onSuccess: () => onClose(),
    onSettled: settled,
  });
  return (
    <ActionDialog
      busy={send.isPending}
      description="原来那位员工这一轮会停下。新员工拿到标题、验收标准、已有的交付物和最后的进度，要重新接下，自己报预计时间。"
      onClose={onClose}
      title={`换个员工接手「${card.title}」`}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (agentId && !send.isPending) send.mutate(agentId);
        }}
      >
        <select
          aria-label="换给谁"
          className={cn(FIELD, "h-10")}
          onChange={(event) => setAgentId(event.target.value)}
          value={agentId}
        >
          <option value="">选一位员工</option>
          {choices.map((coworker) => (
            <option key={coworker.id} value={coworker.id}>
              {coworker.name}
            </option>
          ))}
        </select>
        <DialogFailure error={send.error} verb="reassign" />
        <DialogButtons busy={send.isPending} onClose={onClose}>
          <button
            className={SUBMIT}
            disabled={!agentId || send.isPending}
            type="submit"
          >
            {send.isPending ? "正在换…" : "换人接手"}
          </button>
        </DialogButtons>
      </form>
    </ActionDialog>
  );
}

/** 哪张卡开着哪个弹层。 */
export type OpenDialog =
  | { kind: "return"; card: ActionCard }
  | { kind: "extend"; card: ActionCard }
  | { kind: "reassign"; card: ActionCard }
  | null;

export function DeliveryDialogs({
  open,
  onClose,
}: {
  open: OpenDialog;
  onClose: () => void;
}) {
  if (!open) return null;
  if (open.kind === "return")
    return <ReturnDialog card={open.card} onClose={onClose} />;
  if (open.kind === "extend")
    return <ExtendDialog card={open.card} onClose={onClose} />;
  return <ReassignDialog card={open.card} onClose={onClose} />;
}
