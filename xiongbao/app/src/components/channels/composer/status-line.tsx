import { useQuery } from "@tanstack/react-query";
import { Link, type LinkOptions, linkOptions } from "@tanstack/react-router";
import { useId, useState } from "react";
import {
  APP_STATUS_BASIS,
  mayAct,
  unreadableText,
  useAppStatus,
} from "@/components/settings/app-status-section";
import { runtimeOf } from "@/lib/agents/external";
import type { AgentProfile, ExternalRun } from "@/lib/agents/queries";
import {
  type AgentReadiness,
  agentReadinessQueryOptions,
} from "@/lib/agents/readiness";
import { type AppAccess, botAppsQueryOptions } from "@/lib/app-access/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import {
  appStatusLine,
  MODEL_SOURCE_LABEL,
  modelStatusLine,
  type StatusLine,
  sourceLabel,
} from "@/lib/settings/status-words";
import { sidebarQueryOptions } from "@/lib/threads/sidebar";
import { cn } from "@/lib/utils";
import type { SidebarEnvironment } from "../../../../../shared/conversation-sidebar";
import { saveReturnPoint } from "./draft";

/*
 * 发送区状态行（settings consolidation §5.7.3、§16.2）：输入框上方一行，写这条消息发给谁、它在哪儿执行、相关
 * 能力现在能不能用。执行环境只读，后面跟「去员工设置改」（云端部署下主人自己的员工改成去「电脑与设备」）。能力是一排状态点，词照 `modelStatusLine` /
 * `appStatusLine`；点开一个才展开它的数据范围、权限和下一步。
 *
 * 去连接、去申请授权的链接（状态点展开后的下一步），点之前都先记一个返回点（`saveReturnPoint`），输入框卸载时
 * 把草稿和附件存下，连接页、应用页和技能与应用页顶部给「回到原来的对话」。「去员工设置改」不记：员工设置页不给
 * 「回到原来的对话」，记了只会让之后打开的连接页多一条过期的提醒。
 */

/**
 * 员工在哪儿执行（§5.7.3、§16.2）。
 *
 * - 外部员工：看它跑在云电脑上还是招聘人配对的电脑上（只有招聘人读得到 `runtime`，外部员工也只有招聘人看得到）。
 * - 内置员工：看这一段对话的侧栏「环境」（`GET /api/threads/:threadId/sidebar` 的 `environment`）。电脑上的
 *   动作落在哪台机器，是部署的运行方式定的（`TENANT_RUNTIME=device` 时落在配对的电脑上，项目也只在这时才有），
 *   侧栏按运行时同一个判断（`machinesOf`）给出 `kind` 和电脑名。侧栏还在读、或者读不到时，调用方不画这一段
 *   （见 `ComposerStatusLine`）：设备部署下回落成云端就写错了地方。
 *   云端部署下，主人自己的员工另外能用他配对的电脑（看窗口、操作桌面、用本机应用），读得到就接着写是哪台。
 * - 按地址接入的员工：和建员工对话框同一个说法，「连接的电脑」。
 *
 * 读得到电脑名就写上，电脑不在线也写明。
 */
export function executionPlaceOf(
  agent: Pick<AgentProfile, "builtIn" | "external">,
  environment?: Pick<
    SidebarEnvironment,
    "kind" | "deviceName" | "online" | "ownComputer" | "unpaired"
  > | null,
): string {
  const paired = () => {
    const name = environment?.deviceName;
    if (!name) return environment?.unpaired ? "未连接" : "已配对电脑";
    return environment?.online === false
      ? `已配对电脑：${name}（不在线）`
      : `已配对电脑：${name}`;
  };
  if (agent.external)
    return runtimeOf(agent.external as Pick<ExternalRun, "runtime">) === "cloud"
      ? "员工云端工作区"
      : paired();
  if (!agent.builtIn) return "连接的电脑";
  if (environment?.kind === "device") return paired();
  const own = environment?.ownComputer;
  if (!own) return "员工云端工作区";
  return `员工云端工作区，可用你的电脑：${own.name}${own.online ? "" : "（不在线）"}`;
}

/** 一个状态点：模型，或者一个应用。 */
type Capability = {
  id: string;
  label: string;
  line: StatusLine;
  /** 点上和展开后写的那句。 */
  text: string;
  /** 用谁的账号、能看到什么。 */
  range?: string;
  /** 只读还是会改动。 */
  permission?: string;
  /** 下一步没有地址时补的去处（申请管理员授权去员工的「技能与应用」页，那里有申请的按钮）。 */
  fallbackTo?: LinkOptions;
};

const TONE_ORDER: Record<StatusLine["tone"], number> = {
  blocked: 0,
  warn: 1,
  unknown: 2,
  ok: 3,
};

const TONE_DOT: Record<StatusLine["tone"], string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  blocked: "bg-destructive",
  unknown: "bg-muted-foreground/50",
};

/**
 * 绑定模型的显示名：员工绑了模型库或平台体验模型时，侧栏「环境」的 `model.label` 就是那一行的显示名（服务器
 * `threads/sidebar.ts` 的 `modelLabel`，`label` 空时用模型名）。没绑定、或读不到侧栏时为 null，调用方退回标识。
 */
export function boundModelLabel(
  readiness: Pick<AgentReadiness, "source"> | undefined,
  environment: Pick<SidebarEnvironment, "model"> | null | undefined,
): string | null {
  if (
    readiness?.source !== "deployment_model" &&
    readiness?.source !== "model_library" &&
    readiness?.source !== "platform_pool"
  )
    return null;
  return environment?.model?.label?.trim() || null;
}

/** 员工用谁的账号调这个应用。 */
function rangeOf(held: AppAccess | undefined): string | undefined {
  if (!held) return undefined;
  if (held.account === "shared") return "用团队账号。";
  if (held.accountHolder === "owner") return "用它主人的账号。";
  if (held.account === "personal")
    return "用你的账号，只能看到你能看到的内容。";
  return undefined;
}

export function ComposerStatusLine({
  agent,
  channelId,
  threadId,
}: {
  agent: AgentProfile;
  channelId: string;
  /** 这段对话的线程：读侧栏的「环境」（在哪台电脑上、绑定模型的显示名）。不给就只按员工资料说。 */
  threadId?: string;
}) {
  const audience = useSettingsAudience();
  const readiness = useQuery(agentReadinessQueryOptions(agent.id));
  /*
   * 侧栏那一份读取（同一个工厂、同一个键）。这里不轮询：在哪台电脑上不会随手变，侧栏面板开着时它自己会轮询，
   * 数据跟着更新。远程员工侧栏不说在哪，不读。
   */
  const sidebar = useQuery({
    ...sidebarQueryOptions({ threadId: threadId ?? "" }),
    enabled: Boolean(threadId) && (agent.builtIn || Boolean(agent.external)),
    refetchInterval: false,
  });
  const environment = sidebar.data?.environment ?? null;
  /*
   * 内置员工在哪儿执行只能从侧栏读到。还在读、或者读不到又没有之前读到的那份时，不写执行环境：先说云端再改成
   * 电脑会闪，读不到时说云端更是写错（设备部署下东西其实落在配对的电脑上）。外部员工和按地址接入的员工不看侧栏。
   */
  const placeUnknown =
    sidebar.isLoading ||
    (!agent.external && agent.builtIn && sidebar.isError && !sidebar.data);
  /*
   * 云端部署下主人自己的员工：能不能碰他的电脑，看的是他有没有配对电脑，员工设置里没有这一项，所以链接换成去
   * 「电脑与设备」。其余情况（设备部署、外部员工、别人的员工）没有这个字段，照旧。
   */
  const ownComputer =
    agent.builtIn && !agent.external && environment?.kind === "cloud"
      ? environment.ownComputer
      : undefined;
  const apps = useQuery(botAppsQueryOptions(agent.id));
  const status = useAppStatus([agent]);
  const [open, setOpen] = useState<string | null>(null);
  const panelId = useId();
  const accountId = useQuery({
    ...currentUserQueryOptions(),
    enabled: false,
  }).data?.id;
  const leave = () =>
    saveReturnPoint(channelId, accountId ? { accountId } : undefined);

  const capabilities: Capability[] = [];
  if (readiness.error) {
    const line = appStatusLine(
      { kind: "unreadable", reason: "这位员工现在能不能派活" },
      { isAdmin: mayAct(audience) },
    );
    capabilities.push({
      id: "model",
      label: "模型",
      line,
      text: unreadableText(line),
    });
  } else if (readiness.data && readiness.data.verdict !== "remote") {
    const r = readiness.data;
    const line = modelStatusLine(r, {
      isAdmin: audience.isAdmin,
      edition: audience.edition,
      modelLabel:
        boundModelLabel(r, environment) ??
        r.model ??
        MODEL_SOURCE_LABEL.deployment_default,
      sourceLabel: sourceLabel(r.source, r.deploymentDefault),
    });
    capabilities.push({ id: "model", label: "模型", line, text: line.text });
  }
  if (!status.waiting) {
    for (const row of status.rows) {
      const entry = row.entries[0];
      if (!entry) continue;
      const line = appStatusLine(entry.input, { isAdmin: mayAct(audience) });
      const held = apps.data?.find((app) => app.key === row.id);
      const range = rangeOf(held);
      capabilities.push({
        id: `app:${row.id}`,
        label: row.title,
        line,
        text:
          entry.input.kind === "unreadable" ? unreadableText(line) : line.text,
        ...(range ? { range } : {}),
        ...(entry.input.kind === "granted"
          ? {
              permission: entry.input.writes
                ? "可以读取，也能改动内容。"
                : "只能读取，不会改动内容。",
            }
          : {}),
        ...(entry.input.kind === "not_granted"
          ? {
              fallbackTo: linkOptions({
                to: "/bots/$agentId/access",
                params: { agentId: agent.id },
              }),
            }
          : {}),
      });
    }
    const failure = status.failures[0];
    if (failure)
      capabilities.push({
        id: "apps-unread",
        label: "应用",
        line: { tone: "unknown", text: failure.text, next: null },
        text: failure.text,
      });
  }
  // 卡住的排前面，能用的排后面；同样的保持原来的先后（模型在前）。
  capabilities.sort(
    (left, right) => TONE_ORDER[left.line.tone] - TONE_ORDER[right.line.tone],
  );
  const shown = capabilities.find((capability) => capability.id === open);

  return (
    <div
      className="min-w-0 pb-2 text-muted-foreground text-xs"
      data-slot="composer-status"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="min-w-0 break-words">
          发给<span className="text-foreground">{agent.name}</span>
        </span>
        <span aria-hidden>·</span>
        {placeUnknown ? null : (
          <span data-slot="composer-place">
            {executionPlaceOf(agent, environment)}
          </span>
        )}
        {ownComputer !== undefined ? (
          <Link
            className="underline underline-offset-2 hover:text-foreground"
            onClick={leave}
            to="/settings/devices"
          >
            {ownComputer ? "管理电脑" : "连接你的电脑"}
          </Link>
        ) : agent.canManage ? (
          <Link
            className="underline underline-offset-2 hover:text-foreground"
            params={{ agentId: agent.id }}
            to="/bots/$agentId/setup"
          >
            去员工设置改
          </Link>
        ) : null}
        {capabilities.length > 0 ? <span aria-hidden>·</span> : null}
        {capabilities.map((capability) => (
          <button
            aria-controls={open === capability.id ? panelId : undefined}
            aria-expanded={open === capability.id}
            aria-label={`${capability.label}：${capability.text}`}
            className={cn(
              "inline-flex max-w-full items-center gap-1 rounded-full px-1.5 py-0.5 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
              open === capability.id ? "bg-muted text-foreground" : null,
            )}
            data-capability={capability.id}
            data-tone={capability.line.tone}
            key={capability.id}
            onClick={() =>
              setOpen((current) =>
                current === capability.id ? null : capability.id,
              )
            }
            title={capability.text}
            type="button"
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                TONE_DOT[capability.line.tone],
              )}
            />
            <span className="truncate">{capability.label}</span>
          </button>
        ))}
      </div>
      {shown ? (
        <div
          className="mt-1.5 space-y-0.5 rounded-lg border border-border bg-card px-3 py-2"
          data-slot="composer-status-detail"
          id={panelId}
        >
          <p
            className={cn(
              "break-words",
              shown.line.tone === "blocked"
                ? "text-destructive"
                : "text-foreground",
            )}
          >
            {shown.text}
            {shown.line.detail && !shown.text.endsWith(shown.line.detail)
              ? ` · ${shown.line.detail}`
              : null}
          </p>
          {shown.range ? <p>数据范围：{shown.range}</p> : null}
          {shown.permission ? <p>权限：{shown.permission}</p> : null}
          <Steps capability={shown} onLeave={leave} />
          {shown.id.startsWith("app:") ? <p>{APP_STATUS_BASIS}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/** 下一步：有地址的是链接（点之前记返回点），没地址的是一句话；要在这里按的（重测）不画。 */
function Steps({
  capability,
  onLeave,
}: {
  capability: Capability;
  onLeave: () => void;
}) {
  const steps = [capability.line.next, capability.line.alt].filter(
    (step): step is NonNullable<StatusLine["next"]> =>
      Boolean(step) && !(step && "action" in step && step.action),
  );
  if (steps.length === 0) return null;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-0.5">
      {steps.map((step) => {
        const to = step.to ?? capability.fallbackTo;
        return to ? (
          <Link
            {...to}
            className="text-foreground underline underline-offset-2"
            key={step.label}
            onClick={onLeave}
          >
            {step.label}
          </Link>
        ) : (
          <span key={step.label}>{step.label}</span>
        );
      })}
    </p>
  );
}
