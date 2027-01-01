import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import type { ToolExecution } from "@xiongbao/toolkit/granted-tool";
import { z } from "zod";
import { RERUN_MAX } from "../../../shared/rerun";
import {
  ACCEPT_HINT,
  acceptWithReadsOn,
  withToolHint,
} from "../agents/step-hints";
import { currentApprovalContext } from "../approvals/types";
import { shortName } from "../brand";
import { currentModelRun, UNSCOPED } from "../models/token-metering";
import { runTimeZone } from "../person-time-zone";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import { TenantContextError } from "../tenant/context";
import { emitRunEvent } from "../threads/run-side-events";
import { accessLostSince } from "../threads/stopped-runs";
import type { Delivery } from "./delivery";
import type { DeliveryCopies } from "./delivery-copies";
import { DELIVERY_EVENTS } from "./delivery-events";
import { dueRefusalText, readDueTime } from "./due-time";
import {
  DELIVERY_ITEM_KINDS,
  type EvidenceGate,
  isStrictTestKind,
  missingTestRunReason,
  recomputeNotDeclared,
  requiredItemsOf,
  requiredTestRunsMissing,
} from "./evidence-gate";
import {
  FASTPATH_BOUNCE_KEY,
  fastPathBounceReason,
  uncheckedFastPath,
} from "./fastpath-gate";
import {
  FILE_DELIVERY_HINT,
  PHYSICAL_BOUNCE_KEY,
  physicalBounceNote,
  physicalBounceReason,
  physicalGateOn,
  RECOMPUTE_HINT,
  uncheckedPhysical,
} from "./physical-gate";
import type { DeliverableRef, TaskProjector, TriggerSource } from "./projector";
import {
  bouncedThisTurn,
  CLAIM_BOUNCE_KEY,
  cardRoundRuns,
  claimBounce,
  deliveryRerunOn,
  RECOMPUTE_BOUNCE_KEY,
  RECOMPUTE_BOUNCES_BEFORE_ACCEPT,
  RERUN_BOUNCE_KEY,
  RERUN_BOUNCES_BEFORE_ACCEPT,
  type RerunDeps,
  type RerunOutcome,
  rerunChecks,
  rerunClaimGateOn,
  unverifiedReruns,
} from "./rerun-gate";
import { entryCardRefOf, roundOnCard } from "./turn-cards";

/**
 * A coworker's three steps of the delivery loop (spec 2026-11-15-delivery-loop §4): take the work on
 * (`accept_task`), hand it in (`deliver_task`), ask for more time (`request_extension`).
 *
 * Built per person and coworker, like every tool a run is granted, and found at call time by the run
 * they are called in: the run's id and thread (`currentModelRun()`) name the card. A call outside a
 * run changes nothing. Every write goes through `tasks/delivery.ts`; a hand-in passes the server's
 * evidence gate (`tasks/evidence-gate.ts`) first. What the person should see -- the 接活回执, the
 * 延期申请, the 交付卡, a 挡回 line -- goes into the run's own stream as a `CUSTOM` event, so it is
 * stored and replayed with the run like everything else it said.
 */

export const ACCEPT_TASK = "accept_task";
export const DELIVER_TASK = "deliver_task";
export const REQUEST_EXTENSION = "request_extension";
/** The `<server>/<tool>` spelling a rule disables them by, as for every other tool. */
export const DELIVERY_TOOLS_SERVER = "delivery";
export const ACCEPT_TASK_REF = `${DELIVERY_TOOLS_SERVER}/${ACCEPT_TASK}`;
export const DELIVER_TASK_REF = `${DELIVERY_TOOLS_SERVER}/${DELIVER_TASK}`;
export const REQUEST_EXTENSION_REF = `${DELIVERY_TOOLS_SERVER}/${REQUEST_EXTENSION}`;

/**
 * The four rules, word for word as the design shows them, under this deployment's own name (the
 * brand exit, `brand.ts`); also the external coworkers' prefix.
 */
export function deliveryProtocol(): string {
  return `【${shortName()}交付规约】1 接活先回：已接下 + 预计几点交　2 做完再交：交付物 + 你怎么查过的　3 交不了就说：缺什么、要延到几点　4 没被验收前，不要说「做完了」`;
}
const PLAIN_QUESTIONS = "问一句答一句的普通对话不要用这三个工具";
/**
 * Appended after the rules, for a built-in coworker only (the rules themselves are shared with the external
 * coworkers' first prompt, which holds no tools): which tool hands the work in, and how the files it wrote
 * in its workspace go on the hand-in. Without it a coworker that wrote its files and said so in words left
 * a card nobody had handed in.
 */
const HAND_IN_WITH_FILES = `${FILE_DELIVERY_HINT}有文件产出的活，先用 accept_task 接下；做完用 deliver_task 交付，把你写在工作区里的文件用 workspace_file 逐个列上（ref 写工作区内的相对路径，如 reports/对比.xlsx）。`;
/** 开着 `XIONGBAO_ACCEPT_WITH_READS` 时，补充句后面再加一句：回执不单独占一步（`agents/step-hints.ts`）。 */
const handInWithFiles = () =>
  acceptWithReadsOn()
    ? `${HAND_IN_WITH_FILES}${ACCEPT_HINT}`
    : HAND_IN_WITH_FILES;

/**
 * How an external employee (`device_acp`, which holds none of the three tools) walks the same steps:
 * the server reads them from its replies (`agents/acp/delivery.ts`). Said after the four rules in its
 * first prompt on a card, and in every nudge and hand-over it is sent, so nothing it is told names a
 * tool it does not have. The examples are placeholders (「HH:MM」「N 分钟」) on purpose: an employee
 * repeating them back must not be read as having given a time.
 */
export const EXTERNAL_DELIVERY_GUIDE =
  "你没有接活、交付、延期的工具，服务器按你的回复替你走这三步：接下时在回复里写「预计 HH:MM」或「预计 N 分钟」报预计时间（换成真实的钟点或时长）；做完的改动会自动当作交付物，没有改动的就写一句「结论：」开头的交付结论，都用「自查：」开头的一句写你怎么查过的；交不了就写缺什么，并写「延到 HH:MM」说要延到几点。";

/** The card-drawing events the chat renders (Task 9); named in a leaf module both sides read. */
export { DELIVERY_EVENTS };

/**
 * Said, in its instructions, to a turn that is a round of a card the person asked to follow and the
 * coworker has not taken on yet (派出 · 待接下, spec §1 「你手动跟」): one line, and only while the card
 * waits. Not a message in the conversation -- nobody said it.
 */
export function receiptAsked(): string {
  return acceptWithReadsOn()
    ? "这段对话里有一件活被当作一件活来跟，还在等你的接活回执：调用 accept_task（写上预计几点交和验收标准），和第一批读取放在同一步一起发，再接着做。"
    : "这段对话里有一件活被当作一件活来跟，还在等你的接活回执：先调用 accept_task（写上预计几点交和验收标准），再接着做。";
}
/** 进程启动时的那一句，给只认常量的调用方；每一轮带进去的是 {@link receiptAsked} 当下的。 */
export const RECEIPT_ASKED = receiptAsked();

/** A run's input, carrying {@link RECEIPT_ASKED} in its context (which the Bot's instructions include). */
export function withReceiptAsked<T extends { context?: readonly unknown[] }>(
  input: T,
): T {
  return {
    ...input,
    context: [
      ...(input.context ?? []),
      { description: "交付闭环", value: receiptAsked() },
    ],
  };
}

/**
 * Said to a built-in coworker that holds `accept_task`, and to no other: a coworker whose 接活 is
 * switched off does not work in three steps, and is not told to.
 */
export function deliveryProtocolGuidance(
  toolNames: readonly string[],
): string | undefined {
  return toolNames.includes(ACCEPT_TASK)
    ? `${deliveryProtocol()}\n${PLAIN_QUESTIONS}\n${handInWithFiles()}`
    : undefined;
}

/**
 * What of the three a run is offered once the person's rules have had their say: switching off
 * `accept_task` switches off the loop, so the other two go with it (nothing can be handed in that was
 * never taken on).
 */
export function offeredDeliveryTools<T extends { name: string }>(
  tools: T[],
): T[] {
  if (tools.some((tool) => tool.name === ACCEPT_TASK)) return tools;
  return tools.filter(
    (tool) => tool.name !== DELIVER_TASK && tool.name !== REQUEST_EXTENSION,
  );
}

/** Where a run that says nothing about its zone is read: the product's own. */
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";

const acceptSchema = z.object({
  title: z.string().trim().max(200).optional(),
  due_at: z.string().trim().max(100).optional(),
  criteria: z.string().trim().min(1, "criteria 不能为空").max(1000),
});
const DELIVER_ITEM_MAX = 500;
/**
 * workspace_file 上的汇总口径（`recompute-check.ts`）。只管形状；列数上限在 `deliverSchema` 里按中文报。
 */
const recomputeSchema = z.object({
  source: z.string().max(4000),
  where: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
  group_by: z.array(z.string()).default([]),
  sum: z.array(z.string()).default([]),
  count_as: z.string().optional(),
  decimals: z.number().optional(),
  total: z.boolean().optional(),
});
const deliverBase = z.object({
  items: z
    .array(
      z.object({
        kind: z.enum(DELIVERY_ITEM_KINDS),
        ref: z.string().max(4000).optional(),
        title: z.string().optional(),
        port: z.number().optional(),
        path: z.string().optional(),
        /*
         * 不展开结构：这个 schema 每轮都发给模型，展开要多带几百字（`tests/prompt-budget.test.ts`）。
         * 形状由 `deliverSchema` 按 `recomputeSchema` 查，写法在接活回执的 summaryNote 里给。
         */
        recompute: z.unknown().optional(),
      }),
    )
    .max(30)
    .default([]),
  checks: z.array(z.string()).default([]),
  rerun: z.array(z.string()).default([]),
});
/**
 * checks、rerun 的单条上限和条数上限、title 长度只在 execute 里按这个严格 schema 查：AI SDK 在 execute 之前就按工具的参数 schema 校验，
 * 超长会抛一长串 "Type validation failed"（还回显整段参数），模型改不了。所以交给 SDK 的是不带单条上限的
 * `deliverBase`，超长在这里报成一行说清第几条、几字、怎么改的中文。
 */
function overLong(
  list: string[],
  name: string,
  fix: string,
  ctx: z.RefinementCtx,
) {
  const at = list.findIndex((entry) => entry.length > DELIVER_ITEM_MAX);
  if (at >= 0)
    ctx.addIssue({
      code: "custom",
      message: `${name} 第 ${at + 1} 条有 ${list[at]?.length} 字，超过 ${DELIVER_ITEM_MAX} 字：${fix}`,
    });
}
const CHECKS_MAX = 20;
const RECOMPUTE_GROUPS_MAX = 3;
const RECOMPUTE_SUMS_MAX = 5;
const RECOMPUTE_WHERE_MAX = 5;
const TITLE_MAX = 200;
const RECOMPUTE_SHAPE =
  "source 写来源文件路径，group_by、sum 写列名数组，where 写 {列: 值或值数组}，count_as 写笔数列名，decimals 写固定小数位，total 写 true 要求有合计行";
const deliverSchema = deliverBase
  .superRefine((value, ctx) => {
    const refuse = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (value.rerun.length > RERUN_MAX)
      refuse(
        `rerun 写了 ${value.rerun.length} 条，最多 ${RERUN_MAX} 条：只留最能证明结果的几条。`,
      );
    if (value.checks.length > CHECKS_MAX)
      refuse(
        `checks 写了 ${value.checks.length} 条，最多 ${CHECKS_MAX} 条：合并相近的几条。`,
      );
    const long = value.items.findIndex(
      (entry) => (entry.title?.length ?? 0) > TITLE_MAX,
    );
    if (long >= 0)
      refuse(
        `第 ${long + 1} 个交付物的 title 有 ${value.items[long]?.title?.length} 字，超过 ${TITLE_MAX} 字：写成一句短名称。`,
      );
    overLong(
      value.rerun,
      "rerun",
      "rerun 只写直接调用的核对命令（如「bun test 路径」）；长的核对逻辑复跑不了，改在 checks 写「无法复跑：原因」。",
      ctx,
    );
    overLong(value.checks, "checks", "拆成几条短的，每条一件事。", ctx);
    value.items.forEach((entry, index) => {
      if (entry.recompute === undefined) return;
      const at = `第 ${index + 1} 个交付物的 recompute`;
      const shaped = recomputeSchema.safeParse(entry.recompute);
      if (!shaped.success) {
        refuse(`${at} 写法不对：${RECOMPUTE_SHAPE}。`);
        return;
      }
      const summary = shaped.data;
      if (!summary.source.trim()) refuse(`${at}.source 要写来源文件的路径。`);
      if (summary.group_by.length > RECOMPUTE_GROUPS_MAX)
        refuse(
          `${at}.group_by 写了 ${summary.group_by.length} 列，最多 ${RECOMPUTE_GROUPS_MAX} 列。`,
        );
      if (summary.sum.length === 0)
        refuse(`${at}.sum 至少写 1 列，要核对的金额列。`);
      if (summary.sum.length > RECOMPUTE_SUMS_MAX)
        refuse(
          `${at}.sum 写了 ${summary.sum.length} 列，最多 ${RECOMPUTE_SUMS_MAX} 列。`,
        );
      if (
        summary.decimals !== undefined &&
        !(
          Number.isInteger(summary.decimals) &&
          summary.decimals >= 0 &&
          summary.decimals <= 6
        )
      )
        refuse(`${at}.decimals 写 0 到 6 的整数。`);
      const conditions = Object.keys(summary.where ?? {}).length;
      if (conditions > RECOMPUTE_WHERE_MAX)
        refuse(
          `${at}.where 写了 ${conditions} 个条件，最多 ${RECOMPUTE_WHERE_MAX} 个。`,
        );
    });
  })
  .transform((value) => ({
    ...value,
    items: value.items.map(({ recompute, ...entry }) =>
      recompute === undefined
        ? entry
        : { ...entry, recompute: recomputeSchema.parse(recompute) },
    ),
  }));
const extensionSchema = z.object({
  due_at: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1, "reason 不能为空").max(500),
});

/** The run a call is part of: its id and thread, or undefined outside any run. */
function currentRun(): { runId: string; threadId: string } | undefined {
  const scope = currentModelRun();
  if (scope && scope.runId !== UNSCOPED && scope.threadId !== UNSCOPED)
    return { runId: scope.runId, threadId: scope.threadId };
  /*
   * A built-in Bot's tools run where Bun has dropped the model run's frame (see
   * `@xiongbao/toolkit/native-approval`); the call's own context, re-entered for every native call,
   * names the same run.
   */
  const call = currentApprovalContext();
  if (call?.runId && call.threadId)
    return { runId: call.runId, threadId: call.threadId };
  return undefined;
}

/** 恢复时已经替它把活停住了：再接下、延期，就成了停用前的活自己接着做。 */
const VOIDED_ROUND = `${REFUSAL_MARKER} 这一轮开始以后，这个人的账号停用过：这一轮不再接着做，也不能再接活、交付和延期。`;
const OUTSIDE_A_RUN = `${REFUSAL_MARKER} 这个工具只能在一轮对话里用：现在不在任何一轮里，什么都没改。`;

export function deliveryTools(options: {
  delivery: Delivery;
  gate: EvidenceGate;
  board: Pick<TaskProjector, "opened">;
  /** The person the card is for: its tenant. */
  ownerUserId: string;
  agentId: string;
  now?: () => Date;
  /** The person's zone for this call; the run's own, read from the call, by default. */
  timeZone?: () => string | undefined;
  /**
   * The zone the person saved (`readWorkHours`), for a round that carries none of its own: a nudge,
   * a hand-over, any round the server starts without a browser behind it. Read only when needed.
   */
  savedTimeZone?: () => Promise<string>;
  /** Where the card-drawing events go; the run's own stream by default. */
  emit?: (runId: string, event: BaseEvent) => void;
  /**
   * The computer this coworker works on for the card's person, as `computerKeyText` writes it: the seat
   * the evidence gate looked for the files on (`gateway.seatFor`). Kept on the card with a hand-in that
   * lists files or programs (`Delivery.delivered`'s `seat`). Absent, or failing, nothing is kept and
   * the hand-in goes through as before.
   */
  seatOf?: () => Promise<string | undefined>;
  /**
   * 交付时把工作区文件另存一份（`delivery-copies.ts`）：交付卡打开的是那一份，不是工作区里后来的。没有时卡上
   * 不记版本，页面照实写没有留底。必填：漏接了交付照样成立、页面照样能开，只有类型检查看得出来。
   */
  copies: DeliveryCopies | undefined;
  /**
   * 交付时复跑员工声明的核对命令要的（`rerun-gate.ts`）：这张卡的运行事件、因复跑挡回过几次、员工的电脑能不能
   * 由服务器执行、规则放不放行、真去执行。没有时声明的命令都记「未复核」，不挡回。
   */
  rerun?: RerunDeps;
  /**
   * 这张卡因汇总表核算对不上挡回过几次（`rerunBouncesOf` 带 {@link RECOMPUTE_BOUNCE_KEY}）。没有时核算不一致
   * 也不挡回，直接记「核算不一致」：数不了次数就不能保证不会无限挡回。
   */
  recomputeBounces?: (tenantId: string, taskId: string) => Promise<number>;
}): GrantedTool[] {
  const { delivery, gate, board, ownerUserId: tenantId, agentId } = options;
  const now = options.now ?? (() => new Date());
  /*
   * The zone a time the coworker writes is read on: the call's own, else the one the round's browser
   * said, else the one the person saved -- so 「下午三点」 in a nudge round is the person's 3pm, not
   * the product's -- and only then the product's.
   */
  const zone = async (): Promise<string> =>
    options.timeZone?.() ??
    runTimeZone(currentApprovalContext()?.forwardedProps) ??
    (await options.savedTimeZone?.().catch(() => undefined)) ??
    DEFAULT_TIME_ZONE;
  const emit =
    options.emit ??
    ((runId: string, event: BaseEvent) => {
      emitRunEvent(runId, event);
    });
  const actor = `agent:${agentId}` as const;
  /** The seat to keep with a hand-in, or undefined: not knowing it never stops the hand-in. */
  const seatNow = async (): Promise<string | undefined> => {
    try {
      return (await options.seatOf?.()) || undefined;
    } catch {
      return undefined;
    }
  };
  const said = (runId: string, name: string, value: Record<string, unknown>) =>
    emit(runId, { type: EventType.CUSTOM, name, value } as BaseEvent);
  const localTime = (instant: Date, timeZone: string) =>
    new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(instant);
  const cardOf = (run: { runId: string }) =>
    delivery.cardOfRun(tenantId, {
      runId: run.runId,
      agentId,
      ...(entryCardRefOf(run.runId)
        ? { entryRef: entryCardRefOf(run.runId) }
        : {}),
    });

  function tool<T>(
    name: string,
    description: string,
    parameters: z.ZodType<T>,
    execute: (
      value: T,
      run: { runId: string; threadId: string },
      execution?: ToolExecution,
    ) => Promise<string>,
    /** 交给 AI SDK 的参数 schema（比 `parameters` 宽）：没有就用 `parameters`。 */
    sdkParameters?: z.ZodType,
  ): GrantedTool {
    return {
      name,
      ref: `${DELIVERY_TOOLS_SERVER}/${name}`,
      description: withToolHint(name, description),
      /*
       * 只有接活回执可以和同一步的别的调用一起开始（无头运行；`agents/step-hints.ts`）。交付、申请延期要在别的
       * 调用之后按顺序做，不标。
       */
      ...(name === ACCEPT_TASK && acceptWithReadsOn()
        ? { concurrent: true as const }
        : {}),
      parameters: sdkParameters ?? parameters,
      async execute(args, execution) {
        const value = parameters.safeParse(args ?? {});
        if (!value.success)
          return `${REFUSAL_MARKER} ${value.error.issues[0]?.message ?? "参数不对。"}`;
        try {
          const run = currentRun();
          if (!run) return OUTSIDE_A_RUN;
          if (await accessLostSince(run.runId)) return VOIDED_ROUND;
          const answer = await execute(value.data, run, execution);
          // 问的时候还没停用，接下以前停用又恢复了：恢复时没看见这张卡。
          if (name !== ACCEPT_TASK || !(await accessLostSince(run.runId)))
            return answer;
          await delivery.holdTakenOn(tenantId, run.runId);
          return VOIDED_ROUND;
        } catch (error) {
          if (error instanceof TenantContextError)
            return `${REFUSAL_MARKER} 只能替这一轮对话的人接活和交付。`;
          throw error;
        }
      },
    };
  }

  /**
   * 把一张卡接下：`accept_task` 和交付时还没接下的自动接下共用这一段存储调用和事件。返回 null 表示接不了
   * （卡片已结束或已被接下）。
   */
  async function takeOn(
    run: { runId: string; threadId: string },
    taskId: string,
    input: { title?: string; dueAt: Date | null; criteria?: string },
  ) {
    // The 接下 line's id, named here so the chat's 接活回执 finds that line by it (not by its due time).
    const line = randomUUID();
    const accepted = await delivery.accept(tenantId, taskId, {
      eventId: line,
      at: now(),
      runId: run.runId,
      threadRef: run.threadId,
      actor,
      ...(input.title ? { title: input.title } : {}),
      dueAt: input.dueAt,
      ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
    });
    if (!accepted) return { accepted: null, line };
    // This round now belongs to the card, whichever entry started the turn: its end is written there.
    roundOnCard(run.runId, tenantId, taskId);
    said(run.runId, DELIVERY_EVENTS.accepted, {
      taskId,
      eventId: line,
      dueAt: accepted.dueAt?.toISOString() ?? null,
      criteria: accepted.criteria,
    });
    return { accepted, line };
  }

  /**
   * 说法门、复跑挡回一次：写一条带标记的 `bounced` 事件（复跑的累计次数数的是它），聊天里画挡回那一行，返回值和
   * 证据门挡回同形，带上标记（每轮只挡一次、累计 2 次的判断读它）。卡片没动。
   */
  async function rerunBounce(
    runId: string,
    taskId: string,
    reason: string,
    key:
      | typeof CLAIM_BOUNCE_KEY
      | typeof RERUN_BOUNCE_KEY
      | typeof RECOMPUTE_BOUNCE_KEY,
  ): Promise<string> {
    const bouncedLine = randomUUID();
    await delivery.bounced(tenantId, taskId, {
      eventId: bouncedLine,
      runId,
      actor,
      reason,
      gate: key,
    });
    said(runId, DELIVERY_EVENTS.bounced, {
      taskId,
      eventId: bouncedLine,
      reason,
    });
    return JSON.stringify({
      bounced: true,
      [key]: true,
      reason,
      note:
        key === CLAIM_BOUNCE_KEY
          ? "没交上：卡片没动。在 rerun 里写上能复跑的核对命令，或在 checks 里写明无法复跑的原因，再调用 deliver_task。"
          : key === RECOMPUTE_BOUNCE_KEY
            ? "没交上：卡片没动。用代码从来源数据重算，改好表或改对 recompute 口径后再调用 deliver_task。"
            : "没交上：卡片没动。查清复跑对不上的原因、修好后再调用 deliver_task。",
    });
  }

  return [
    tool(
      ACCEPT_TASK,
      "接活回执：判断对方交给你的是一件有交付物的活时调用（规约第 1 条）。due_at 写预计几点交，可以是「40 分钟」「2 小时」「15:00」「下午三点」「明早 10 点」，按对方的时区算；不知道就不填，按接下后 2 小时核对。criteria 是你根据对方的话整理的验收标准，一两句；有必须交的项就在末尾写「必需：A、B、C」，每项是要交的东西或要点的短名称（如「汇总表、检索日期」），不写成整句条件。同一个对话里再接另一件活，再调一次，会另开一张卡。",
      acceptSchema,
      async (value, run) => {
        const timeZone = await zone();
        const due = value.due_at
          ? readDueTime(value.due_at, now(), timeZone)
          : null;
        const dueAt = due?.at ?? null;
        const card = await cardOf(run);
        let taskId: string;
        if (card && !(card.tracked && card.acceptedAt)) taskId = card.id;
        else {
          /*
           * A second piece of work taken on in this thread (spec §2: its own card, and later rounds
           * hang on the newest), or a turn whose own card was never filed.
           */
          try {
            taskId = await board.opened({
              tenantId,
              title: value.title || card?.title || "对话任务",
              executorAgentId: agentId,
              source: card?.source ?? "chat",
              triggerSource: (card?.triggerSource ??
                null) as TriggerSource | null,
              channelRef: card?.channelRef ?? run.threadId,
              // The run's own card is filed under the run id; a second card must not be found by it.
              ...(card ? {} : { runRef: run.runId }),
              /*
               * Taken on during a crew's step: the board reaches a crew's card only through the run it
               * belongs to (`tasks/routes.ts` `openTargetsFor`), so the new card hangs under the same
               * crew card as the step -- or under the card itself when it is the crew's -- and opens
               * the run as the step does. It is charged on its own, not out of the steps' reservation.
               */
              ...(card?.source === "group_run"
                ? {
                    parentTaskId: card.parentTaskId ?? card.id,
                    outsideReservation: true,
                  }
                : {}),
              deviceId: card?.deviceId ?? null,
            });
          } catch (error) {
            return `${REFUSAL_MARKER} 没能另开一件活：${error instanceof Error ? error.message : String(error)}`;
          }
        }
        const { accepted } = await takeOn(run, taskId, {
          ...(value.title ? { title: value.title } : {}),
          dueAt,
          criteria: value.criteria,
        });
        if (!accepted)
          return `${REFUSAL_MARKER} 这件活现在接不了：它已经结束或已经被接下了。`;
        // The person's own criteria, set while the card waited, stand: the coworker is told which.
        const theirs = accepted.criteria !== value.criteria;
        // 和证据门用的是同一份：从这张卡现在的验收标准里解析出来的必需项。
        const required = requiredItemsOf(accepted.criteria);
        return JSON.stringify({
          accepted: true,
          taskId,
          dueAt: accepted.dueAt?.toISOString() ?? null,
          dueReported: dueAt !== null,
          ...(theirs
            ? {
                criteria: accepted.criteria,
                criteriaNote:
                  "对方在你接下前改过验收标准，按对方的为准（含其中的必需项）。",
              }
            : {}),
          ...(required.length > 0
            ? {
                requiredItems: required,
                requiredNote:
                  "交付时在交付物标题或自查里逐条写到这些必需项的原词。",
              }
            : {}),
          // 汇总表的 recompute 写法只在这里给一次，不放进每轮都发的 deliver_task 说明里（提示词体积）。
          summaryNote: RECOMPUTE_HINT,
          note: dueAt
            ? `已接下，预计 ${localTime(dueAt, timeZone)} 交。做完用 deliver_task 交付物和自查；交不了就用 request_extension。`
            : due && due.at === null
              ? `已接下，但预计时间「${value.due_at}」没有记上（${dueRefusalText(due.why)}）：这件活按没报时间处理，接下后 2 小时核对。可以在回复里告诉对方大概几点交。`
              : "已接下，没报预计时间：接下后 2 小时核对。",
        });
      },
    ),
    tool(
      DELIVER_TASK,
      "交付（规约第 2 条）：做完接下的活时调用。items 列出交付物：attachment（这个对话里的附件 id）、component（这件活里画过的组件，ref 写组件名或它那次调用的 id）、link（http(s) 地址）、workspace_file（写在你自己工作区里的文件，ref 写工作区内的相对路径，如 reports/对比.xlsx，任务卡会把它念成一行产物）、app（运行中的程序：port、path 默认 /、title，ref 可省；服务器会请求一次首页）、note（只有文字结论时，ref 写结论）；title 写清是什么。checks 写你怎么查过的，每条一句、不超过 500 字。验收标准写了「必需：…」时，每个必需项都要在 title 或 checks 里提到。服务器会核对，不过会被挡回并告诉你缺什么；补齐再交。交了以后等对方验收，没被验收前不要说「做完了」。" +
        FILE_DELIVERY_HINT +
        `rerun 最多 ${RERUN_MAX} 条、每条不超过 500 字，只写直接调用的核对命令；原样写你这张卡里跑过、能证明结果的核对命令（测试、校验脚本、统计数），服务器会在你的电脑上再跑一次核对；没有能复跑的，在 checks 里写一条『无法复跑：原因』。` +
        RECOMPUTE_HINT,
      deliverSchema,
      async (value, run, execution) => {
        // An app item has no ref of its own: its port and path say what it is.
        const handedIn = value.items.map((item) => ({
          ...item,
          ref: item.ref ?? "",
        }));
        const card = await cardOf(run);
        if (!card)
          return `${REFUSAL_MARKER} 这一轮没有接下的活：先用 accept_task 接下，再交付。`;
        if (card.status === "needs_action")
          return `${REFUSAL_MARKER} 这件活还在等对方处理（审批或提问），处理完再交。`;
        /*
         * 还没接下就交付：按卡片上已有的验收标准替它接下（不报预计时间，和 accept_task 不填 due_at 一样），
         * 再照常走证据门。证据门挡回时接下已经生效，下一次交付直接走证据门。和 accept_task 认同一张卡：
         * 这一轮的卡还没被跟（看板派来的活在接下前就是这样）或跟了还没接下，都接这张。
         */
        let autoAccepted = false;
        if (!(card.tracked && card.acceptedAt)) {
          const { accepted } = await takeOn(run, card.id, {
            dueAt: null,
            ...(card.criteria ? { criteria: card.criteria } : {}),
          });
          if (!accepted)
            return `${REFUSAL_MARKER} 这件活现在接不了：它已经结束或已经被接下了。`;
          autoAccepted = true;
        }
        let verdict = await gate.checkEvidence({
          tenantId,
          taskId: card.id,
          threadRef: card.threadRef,
          items: handedIn,
          checks: value.checks,
          criteria: card.criteria,
          agentId,
        });
        /*
         * 必需项点了名的测试命令（bun test、pytest……）要有这张卡里实际跑过、最后一次通过的运行记录（交付前审计
         * F01）：自查写的不算。读不到这张卡的运行记录时（没接复跑）不在这里挡。
         */
        if (verdict.ok && options.rerun) {
          const required = requiredItemsOf(card.criteria);
          const missingRuns = required.some(isStrictTestKind)
            ? requiredTestRunsMissing(
                required,
                await options.rerun
                  .cardHistory(tenantId, card.id)
                  .then((history) =>
                    cardRoundRuns(history.rounds, history.approved),
                  ),
              )
            : [];
          if (missingRuns.length > 0)
            verdict = {
              ok: false,
              reason: missingTestRunReason(missingRuns),
              missing: [...new Set(missingRuns.map((line) => line.item))],
            };
        }
        if (verdict.ok) {
          const undeclared = recomputeNotDeclared(
            requiredItemsOf(card.criteria),
            handedIn,
          );
          if (undeclared)
            verdict = {
              ok: false,
              reason: `必需项「${undeclared.item}」要求从来源核算，${undeclared.paths.join("、")} 没写 recompute 口径，服务器核不了。在汇总表那个 workspace_file 上写 recompute（${RECOMPUTE_SHAPE}）后再交。`,
              missing: [undeclared.item],
            };
        }
        if (!verdict.ok) {
          const bouncedLine = randomUUID();
          await delivery.bounced(tenantId, card.id, {
            eventId: bouncedLine,
            runId: run.runId,
            actor,
            reason: verdict.reason,
            ...(verdict.missing ? { missing: verdict.missing } : {}),
          });
          said(run.runId, DELIVERY_EVENTS.bounced, {
            taskId: card.id,
            eventId: bouncedLine,
            reason: verdict.reason,
          });
          return JSON.stringify({
            bounced: true,
            reason: verdict.reason,
            ...(verdict.missing?.length ? { missing: verdict.missing } : {}),
            ...(verdict.fix?.length ? { fix: verdict.fix } : {}),
            note: verdict.fix?.length
              ? "没交上：卡片没动。照 fix 逐条处理后再调用 deliver_task。"
              : "没交上：卡片没动。补齐后再调用 deliver_task。",
          });
        }
        /*
         * 用了技能快路径、还没运行过技能的核对命令：这一轮第一次交付挡回，让员工先核对（`fastpath-gate.ts`）。
         * 卡片没动，不算已交付；每轮只挡一次。
         */
        const unchecked = uncheckedFastPath({
          runId: run.runId,
          messages: (currentApprovalContext()?.messages ?? []) as never,
        });
        if (unchecked) {
          console.error(
            JSON.stringify({
              type: "fastpath-check-bounce",
              runId: run.runId,
              timestamp: new Date().toISOString(),
            }),
          );
          const reason = fastPathBounceReason(unchecked);
          return JSON.stringify({
            bounced: true,
            [FASTPATH_BOUNCE_KEY]: true,
            reason,
            note: "没交上：卡片没动。先运行核对命令，确认通过后再调用 deliver_task。",
          });
        }
        /*
         * 只交了 note、而这件活要实物：这一轮第一次交付挡回，让员工存成文件交付（`physical-gate.ts`）。
         * 卡片没动，不算已交付；每轮只挡一次。
         */
        if (
          physicalGateOn() &&
          uncheckedPhysical({
            items: handedIn,
            criteria: card.criteria,
            title: card.title,
            messages: currentApprovalContext()?.messages ?? [],
          })
        ) {
          console.warn(
            JSON.stringify({
              type: "physical-gate-bounce",
              agentId,
              taskId: card.id,
            }),
          );
          return JSON.stringify({
            bounced: true,
            [PHYSICAL_BOUNCE_KEY]: true,
            reason: physicalBounceReason(),
            note: physicalBounceNote(),
          });
        }
        /*
         * 说法门（`rerun-gate.ts`）：checks 或 note 里说测过，却没写 rerun、也没写「无法复跑：原因」，这一轮第一次
         * 交付挡回。只看交付里写的，不看对话；每轮只挡一次。
         */
        const notes = handedIn
          .filter((item) => item.kind === "note")
          .flatMap((item) => [item.ref, item.title ?? ""]);
        const claimed = rerunClaimGateOn()
          ? claimBounce({
              rerun: value.rerun,
              checks: value.checks,
              notes,
              alreadyBounced: bouncedThisTurn(
                currentApprovalContext()?.messages ?? [],
                CLAIM_BOUNCE_KEY,
              ),
            })
          : null;
        if (claimed)
          return await rerunBounce(
            run.runId,
            card.id,
            claimed,
            CLAIM_BOUNCE_KEY,
          );
        /*
         * 复跑（`rerun-gate.ts`）：员工声明的核对命令在它自己的电脑上再跑一次，和这张卡里最近一次比。对不上的挡回；
         * 同一张卡因此挡回满 2 次后第 3 次照收，结果（含「复核不一致」）写进交付记录。从不创建审批请求。
         */
        let reruns: RerunOutcome[] | undefined;
        if (
          deliveryRerunOn() &&
          value.rerun.some((command) => command.trim())
        ) {
          const deps = options.rerun;
          if (!deps) reruns = unverifiedReruns(value.rerun);
          else {
            const checked = await rerunChecks({
              commands: value.rerun,
              runs: await deps
                .cardHistory(tenantId, card.id)
                .then((history) =>
                  cardRoundRuns(history.rounds, history.approved),
                ),
              canExecute: await deps.canExecute(),
              wouldAllow: (command) => deps.wouldAllow(command),
              run: (command) => deps.run(command, execution?.signal),
            });
            if (
              checked.bounce &&
              (await deps.rerunBounces(tenantId, card.id)) <
                RERUN_BOUNCES_BEFORE_ACCEPT
            )
              return await rerunBounce(
                run.runId,
                card.id,
                checked.bounce,
                RERUN_BOUNCE_KEY,
              );
            reruns = checked.outcomes;
          }
        }
        /*
         * 汇总表核算（`recompute-check.ts`）：证据门从来源文件重算出的结论在 `fileChecks` 里。对不上的挡回；
         * 同一张卡因此挡回满 2 次后第 3 次照收，记「核算不一致」。数不了挡回次数时不挡回。
         */
        const recomputeMismatches = (verdict.ref.fileChecks ?? []).filter(
          (line) => line.check === "recompute" && line.result === "mismatch",
        );
        if (
          recomputeMismatches.length > 0 &&
          options.recomputeBounces &&
          (await options.recomputeBounces(tenantId, card.id)) <
            RECOMPUTE_BOUNCES_BEFORE_ACCEPT
        )
          return await rerunBounce(
            run.runId,
            card.id,
            `汇总表核算对不上：\n\n${recomputeMismatches
              .map((line) => `${line.path}：${line.why ?? ""}`)
              .join(
                "\n\n",
              )}\n\n用代码从来源数据重算、改好表或改对 recompute 口径后再交。`,
            RECOMPUTE_BOUNCE_KEY,
          );
        /*
         * 留底（`delivery-copies.ts`）：交付成立之前把文件读出来、记下摘要，成立了才存。读不到、存不了都不拦交付，
         * 只是这份文件没有底。
         */
        const taken = await options.copies?.take({
          tenantId,
          card: { taskId: card.id, agentId },
          paths: verdict.ref.workspaceFiles ?? [],
        });
        const deliverable: DeliverableRef = {
          ...verdict.ref,
          ...(reruns?.length ? { reruns } : {}),
          ...(taken ? { keptFiles: taken.files } : {}),
        };
        /*
         * 交付卡上的文件和程序在哪台电脑上：记下服务器这时给这位员工和这个人算出的座位。卡片预览按它找电脑，
         * 不再靠这张卡的某一轮发过 `computer.turn_artifacts`：经过审批的写入在所有轮之外执行，没有那条事件。
         */
        const seat =
          deliverable.workspaceFiles?.length || deliverable.apps?.length
            ? await seatNow()
            : undefined;
        // Each hand-in its own line id: a second, identical hand-in after a 退回 is its own card.
        const deliveredLine = randomUUID();
        // 上面的检查要花时间：这中间停用的，和一开始就问到的一样不收。
        if (await accessLostSince(run.runId)) {
          if (autoAccepted) await delivery.holdTakenOn(tenantId, run.runId);
          return VOIDED_ROUND;
        }
        const merged = await delivery.delivered(tenantId, card.id, {
          eventId: deliveredLine,
          runId: run.runId,
          agentId,
          actor,
          deliverable,
          ...(seat ? { seat } : {}),
        });
        if (!merged)
          return `${REFUSAL_MARKER} 这件活现在交不了：它已经结束、还在等对方处理，或已经换给别的员工。`;
        await options.copies?.store(taken);
        said(run.runId, DELIVERY_EVENTS.delivered, {
          taskId: card.id,
          eventId: deliveredLine,
          agentId,
          // 卡片只用得上「是哪一版」；存在哪一行是服务器自己的事，不进聊天记录。
          deliverable: taken
            ? {
                ...deliverable,
                keptFiles: taken.files.map(({ path, sha256 }) => ({
                  path,
                  sha256,
                })),
              }
            : deliverable,
        });
        return JSON.stringify({
          delivered: true,
          taskId: card.id,
          ...(autoAccepted ? { autoAccepted: true } : {}),
          note: "已交成果，等对方验收。没被验收前，不要说「做完了」。",
        });
      },
      deliverBase,
    ),
    tool(
      REQUEST_EXTENSION,
      "申请延期（规约第 3 条）：接下的活到预计时间交不了时调用。due_at 写想延到几点（「1 小时」「明早 10 点」…），reason 写缺什么、为什么。对方准许前，预计时间不变。",
      extensionSchema,
      async (value, run) => {
        const card = await cardOf(run);
        if (!card?.tracked)
          return `${REFUSAL_MARKER} 这一轮没有接下的活，不用申请延期。`;
        const timeZone = await zone();
        const due = readDueTime(value.due_at, now(), timeZone);
        if (due.at === null)
          return `${REFUSAL_MARKER} 「${value.due_at}」不能用来申请延期（${dueRefusalText(due.why)}）：换成「1 小时」「17:30」「明早 10 点」这样、30 天以内的时间再申请。`;
        const dueAt = due.at;
        const askedLine = randomUUID();
        const asked = await delivery.requestExtension(tenantId, card.id, {
          eventId: askedLine,
          dueAt,
          reason: value.reason,
          runId: run.runId,
          actor,
        });
        if (!asked) return `${REFUSAL_MARKER} 这件活已经结束，不用申请延期。`;
        said(run.runId, DELIVERY_EVENTS.extensionRequested, {
          taskId: card.id,
          eventId: askedLine,
          dueAt: dueAt.toISOString(),
          reason: value.reason,
        });
        return JSON.stringify({
          requested: true,
          taskId: card.id,
          dueAt: dueAt.toISOString(),
          note: `已申请延到 ${localTime(dueAt, timeZone)}；对方准许前，预计时间不变。`,
        });
      },
    ),
  ];
}
