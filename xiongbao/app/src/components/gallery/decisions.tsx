import { QueryClientContext } from "@tanstack/react-query";
import {
  DECISION_TOOL_BUILD,
  type DecisionToolName,
} from "@xiongbao/shared/decision-tools";
import { useContext, useState } from "react";
import { z } from "zod";
import { DecisionCard, OTHER } from "@/components/decisions/decision-card";
import { useBotNames } from "@/lib/agents/bot-names";
import { HELD_BY_SYSTEM_APPROVAL } from "@/lib/approvals";
import { useDeclaredBotId } from "@/lib/copilot/active-bot";
import type { GalleryComponent } from "@/lib/copilot/gallery-registry";
import { GalleryFrame } from "./frame";
import { GalleryMarkdown } from "./markdown";
import { byPosition } from "./positions";

/**
 * Human-in-the-loop gallery components. `respond` resolves the suspended Bot run, and completed
 * cards render the recorded answer rather than active controls.
 */

/** What the render props carry. Narrowed here so each component reads as its own small contract. */
type Waiting<T> =
  | {
      status: "inProgress";
      args: Partial<T>;
      respond: undefined;
      result: undefined;
    }
  | {
      status: "executing";
      args: T;
      respond: (result: unknown) => Promise<void>;
      result: undefined;
    }
  | { status: "complete"; args: T; respond: undefined; result: string };

export const ApprovalCardProps = z.object({
  title: z.string().describe("What is being approved, in a few words"),
  summary: z
    .string()
    .describe("What the person is agreeing to, in one or two sentences"),
  details: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .optional()
    .describe(
      "The facts they need in order to decide, e.g. amount, vendor, date",
    ),
  command: z
    .string()
    .optional()
    .describe(
      "只在用你自己带的、系统没给你的工具运行命令、并且要先问对方时填：照你要运行的原样写。它显示在卡片上，并和对方的回答一起列在电脑的活动里。系统给你的工具运行命令时由系统审批，不要为它画这张卡。",
    ),
  approveLabel: z
    .string()
    .optional()
    .describe(
      "默认「同意」。「批准」「允许」这类系统审批的词会被换回「同意」。",
    ),
  rejectLabel: z.string().optional().describe("默认「不同意」。"),
});

type ApprovalArgs = z.infer<typeof ApprovalCardProps>;

/**
 * 系统审批卡的按钮词（spec §5.6 第 3 条）。员工卡用了就像系统在问，点了却只是回答员工，所以去掉空白后
 * 等于或以这些词开头的一律换成默认词。
 */
const SYSTEM_DECISION_WORDS = ["批准", "允许", "允许一次", "同意执行"];

/** 冒充系统的按钮词换成默认词 */
export function safeDecisionLabel(
  label: string | undefined,
  fallback: "同意" | "不同意",
): string {
  const bare = (label ?? "").replace(/\s+/g, "");
  if (!bare) return fallback;
  return SYSTEM_DECISION_WORDS.some((word) => bare.startsWith(word))
    ? fallback
    : (label ?? "").trim();
}

/** 员工卡卡底的那行小字：和系统审批卡分开（§5.6 外观区分）。 */
const NOT_A_SYSTEM_APPROVAL =
  "这是员工的提问，不是系统审批。受保护的动作由系统另行审批。";

const askedBy = (name: string) => `${name || "员工"}在问你`;

/**
 * 卡顶「<员工名>在问你」。名字取对话所在屏幕的员工（渲染时拿不到调用方，授权卡片也按这位读），只在有
 * 查询客户端时去读名册：组件展示页的预览和测试里没有，写「员工在问你」。
 */
function AskingBot() {
  const queryClient = useContext(QueryClientContext);
  const botId = useDeclaredBotId();
  return queryClient && botId ? <NamedAskingBot botId={botId} /> : askedBy("");
}

function NamedAskingBot({ botId }: { botId: string }) {
  const nameFor = useBotNames();
  return askedBy(nameFor(botId));
}

export function ApprovalCard(props: Waiting<ApprovalArgs> & { name?: string }) {
  const { args, status, respond } = props;
  const [sending, setSending] = useState(false);

  if (status === "inProgress") {
    return (
      <GalleryFrame title={args.title ?? "正在等待员工…"}>
        <p className="text-sm text-muted-foreground">正在准备请求…</p>
      </GalleryFrame>
    );
  }
  // 同一个动作已经在等系统审批，处理函数没让它挂起（gallery-tools.tsx）：这张卡不画。
  if (status === "complete" && props.result === HELD_BY_SYSTEM_APPROVAL)
    return null;

  const approve = safeDecisionLabel(args.approveLabel, "同意");
  const decline = safeDecisionLabel(args.rejectLabel, "不同意");
  const decided =
    status === "complete" ? readDecision(props.result) : undefined;
  const command = args.command?.trim() || undefined;
  // The command once: a Bot that also lists it among the facts would show it twice.
  const details = (args.details ?? []).filter(
    (detail) => !command || detail.value?.trim() !== command,
  );

  return (
    <DecisionCard
      answer={
        decided
          ? decided.decision === "approved"
            ? { label: "已同意", choice: approve, tone: "positive" }
            : decided.decision === "declined"
              ? { label: "没同意", choice: decline, tone: "negative" }
              : { label: "已回答", note: decided.note, tone: "neutral" }
          : undefined
      }
      onSubmit={async (value, text) => {
        if (!respond) return;
        setSending(true);
        // Words instead of a yes or no go back as the answer itself; the Bot reads `note`.
        await respond(
          value === OTHER
            ? { decision: "other", note: text }
            : { decision: value },
        );
      }}
      options={[
        {
          value: "approved",
          label: approve,
          description: "员工会继续做下去。",
        },
        {
          value: "declined",
          label: decline,
          description: "员工不会做，并且会知道你没同意。",
        },
      ]}
      footnote={NOT_A_SYSTEM_APPROVAL}
      kicker={<AskingBot />}
      other={{ placeholder: "跟员工说点别的…" }}
      submitting={sending || !respond}
      title={args.title}
    >
      <GalleryMarkdown className="text-sm">{args.summary}</GalleryMarkdown>
      {command || details.length ? (
        <dl className="mt-3 grid grid-cols-[minmax(0,9rem)_1fr] gap-x-4 gap-y-1.5 rounded-lg bg-muted/60 px-3 py-2 text-sm">
          {command ? (
            <div className="contents">
              <dt className="truncate text-muted-foreground">命令</dt>
              <dd className="min-w-0">
                <code className="break-all font-mono text-xs">{command}</code>
              </dd>
            </div>
          ) : null}
          {byPosition(details).map(({ item: detail, key }) => (
            <div className="contents" key={key}>
              <dt className="truncate text-muted-foreground">{detail.label}</dt>
              <dd className="min-w-0 break-words">
                <GalleryMarkdown>{detail.value}</GalleryMarkdown>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </DecisionCard>
  );
}

export const ChoiceCardProps = z.object({
  title: z.string().describe("The question being asked"),
  summary: z
    .string()
    .optional()
    .describe("Any context the person needs to choose"),
  options: z
    .array(
      z.object({
        id: z
          .string()
          .describe("What comes back to you when this one is picked"),
        label: z.string(),
        description: z.string().optional(),
      }),
    )
    .describe("The options, in the order they should be offered"),
});

type ChoiceArgs = z.infer<typeof ChoiceCardProps>;

export function ChoiceCard(props: Waiting<ChoiceArgs>) {
  const { args, status, respond } = props;
  const [sending, setSending] = useState(false);

  if (status === "inProgress") {
    return (
      <GalleryFrame title={args.title ?? "正在等待员工…"}>
        <p className="text-sm text-muted-foreground">正在准备问题…</p>
      </GalleryFrame>
    );
  }

  const options = args.options ?? [];
  const chosen = status === "complete" ? readChoice(props.result) : undefined;
  const chosenLabel =
    chosen?.choice !== undefined
      ? (options.find((option) => option.id === chosen.choice)?.label ??
        chosen.choice)
      : undefined;

  return (
    <DecisionCard
      answer={
        chosen
          ? chosenLabel !== undefined
            ? { label: "已回答", choice: chosenLabel, tone: "positive" }
            : { label: "已回答", note: chosen.answer, tone: "positive" }
          : undefined
      }
      onSubmit={async (value, text) => {
        if (!respond) return;
        setSending(true);
        await respond(
          value === OTHER
            ? { answer: text }
            : {
                choice: value,
                label: options.find((option) => option.id === value)?.label,
              },
        );
      }}
      options={options.map((option) => ({
        value: option.id,
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      }))}
      other={{ placeholder: "回答点别的…" }}
      submitting={sending || !respond}
      title={args.title}
    >
      {/* Drawn as the approval's summary is: a Bot writes it in markdown, which a caption shows raw. */}
      {args.summary ? (
        <GalleryMarkdown className="text-sm">{args.summary}</GalleryMarkdown>
      ) : null}
    </DecisionCard>
  );
}

/**
 * Read completed answers defensively from the runtime's serialized tool result.
 */
function readResult(
  result: string | undefined,
): Record<string, unknown> | undefined {
  if (!result) return undefined;
  try {
    const parsed = JSON.parse(result);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readDecision(
  result: string | undefined,
): { decision: "approved" | "declined" | "other"; note?: string } | undefined {
  const read = readResult(result);
  const value = read?.decision;
  const note = typeof read?.note === "string" ? read.note : undefined;
  return value === "approved" || value === "declined" || value === "other"
    ? { decision: value, ...(note ? { note } : {}) }
    : undefined;
}

/** The option picked, or the words typed instead. */
function readChoice(
  result: string | undefined,
): { choice?: string; answer?: string } | undefined {
  const read = readResult(result);
  if (typeof read?.choice === "string") return { choice: read.choice };
  if (typeof read?.answer === "string") return { answer: read.answer };
  return undefined;
}

/**
 * `kind: "decision"` is what makes these suspend the run: they are registered as human-in-the-loop
 * tools (`useDecisionTool`) rather than as ordinary ones, and the person's answer IS the tool result, so
 * there is no confirmation line to give the model.
 */
export const GALLERY: GalleryComponent[] = [
  {
    name: "askApproval" satisfies DecisionToolName,
    title: DECISION_TOOL_BUILD.askApproval.title,
    kind: "decision",
    summary: "员工遇到只有你能做的决定时向你确认，会等你回答。",
    description: DECISION_TOOL_BUILD.askApproval.buildDescription,
    parameters: ApprovalCardProps,
    Component: ApprovalCard as GalleryComponent["Component"],
    preview: {
      // The whole interaction, because that is what this component is handed: it suspends a run,
      // so its arguments arrive wrapped in the state of the decision it is waiting on.
      status: "executing",
      args: {
        title: "给这笔订单退款吗？",
        summary: "同一笔订单向客户扣了两次款，第二笔还没有结算。",
        details: [
          { label: "金额", value: "$128.40" },
          { label: "客户", value: "北风贸易" },
          { label: "订单", value: "2043" },
        ],
        approveLabel: "退款",
      },
      respond: async () => {},
    },
  },
  {
    name: "askChoice" satisfies DecisionToolName,
    title: DECISION_TOOL_BUILD.askChoice.title,
    kind: "decision",
    summary: "请你从几个选项里选一个，员工会等你回答。",
    description: DECISION_TOOL_BUILD.askChoice.buildDescription,
    parameters: ChoiceCardProps,
    Component: ChoiceCard as GalleryComponent["Component"],
    preview: {
      status: "executing",
      args: {
        title: "要发布到哪个环境？",
        summary: "构建已通过，队列里也没有别的任务。",
        options: [
          {
            id: "staging",
            label: "预发环境",
            description: "安全，可回退",
          },
          {
            id: "production",
            label: "生产环境",
            description: "面向真实客户",
          },
        ],
      },
      respond: async () => {},
    },
  },
];
