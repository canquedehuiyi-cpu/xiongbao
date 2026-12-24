import { type LinkOptions, linkOptions } from "@tanstack/react-router";
import type {
  AgentReadiness,
  ReadinessModelSource,
} from "@/lib/agents/readiness";
import { managePaths } from "@/lib/manage-paths";

/*
 * 有效状态的原因词和下一步（settings consolidation §5.5，§16.1、§16.2 的补充）：模型和应用共用，
 * 话题页摘要、发送区、员工与模型页都从这里取词，不各写各的。
 */

export type StatusLine = {
  tone: "ok" | "warn" | "blocked" | "unknown";
  /** 显示 */
  text: string;
  /** 第二行小字：最近一次测试留下的一句原因、读不到的原因。 */
  detail?: string;
  next: { label: string; to?: LinkOptions; action?: "retest" } | null;
  /** 表里的「或」：第二条路，同样一行小字，不抢主按钮。 */
  alt?: { label: string; to?: LinkOptions } | null;
};

export const MODEL_SOURCE_LABEL: Record<ReadinessModelSource, string> = {
  deployment_default: "部署默认模型",
  deployment_model: "员工设置里选的部署模型",
  model_library: "我的模型库",
  platform_pool: "平台体验模型",
  // §16.1。「（当前：<名字>）」由读得到名字的页面补在后面。
  conversation: "随对话里选的模型；没选时用部署默认",
  remote: "由对方自己选择，运行时才知道",
};

/** §16.1：内置员工没绑定模型时的来源写法，带上读得到的部署默认模型名。 */
export function sourceLabel(
  source: ReadinessModelSource,
  deploymentDefault: string | null,
): string {
  if (source === "conversation" && deploymentDefault)
    return `${MODEL_SOURCE_LABEL.conversation}（当前：${deploymentDefault}）`;
  return MODEL_SOURCE_LABEL[source];
}

type ModelCtx = {
  isAdmin: boolean;
  edition?: "team" | "personal";
  modelLabel: string;
  sourceLabel: string;
};

const DEVICES = linkOptions({ to: "/settings/devices" });

export function modelStatusLine(r: AgentReadiness, ctx: ModelCtx): StatusLine {
  if (r.verdict === "ready" || r.verdict === "untested") {
    const text = `可以派活 · ${ctx.modelLabel} · 来自${ctx.sourceLabel}`;
    return r.verdict === "ready"
      ? { tone: "ok", text, next: null }
      : {
          tone: "warn",
          text: `${text} · 未测`,
          next: { label: "测试", action: "retest" },
        };
  }
  if (r.verdict === "remote") {
    return {
      tone: "unknown",
      text: MODEL_SOURCE_LABEL.remote,
      next: null,
    };
  }

  const paths = managePaths(ctx.edition ?? "team");
  const setup = linkOptions({
    to: "/bots/$agentId/setup",
    params: { agentId: r.agentId },
  });
  const tell = { label: "告诉管理员" } as const;
  switch (r.reason) {
    case "no_credential":
      // F03：新部署没有任何模型密钥。谁都能去模型库接一个自己的；管理员在同一页还能配团队的。
      return {
        tone: "blocked",
        text: "还没接入模型",
        next: { label: "去接入模型", to: paths.modelLibrary() },
      };
    case "key_rejected":
      return {
        tone: "blocked",
        text: "模型服务商不认这把密钥",
        next: ctx.isAdmin
          ? { label: "改密钥", to: paths.modelLibrary() }
          : tell,
      };
    case "provider_unavailable":
      return {
        tone: "blocked",
        text: "模型服务商暂时没回应",
        ...(r.lastTest?.reason ? { detail: r.lastTest.reason } : {}),
        next: { label: "再测一次", action: "retest" },
      };
    case "not_allowed":
      return {
        tone: "blocked",
        text: "管理员没有允许这个模型",
        next: ctx.isAdmin
          ? { label: "去允许", to: paths.providers() }
          : { label: "换一个允许的模型", to: setup },
      };
    case "plan_locked":
      return {
        tone: "blocked",
        text: "当前套餐只能用部署默认模型",
        next: { label: "查看套餐", to: linkOptions({ to: "/settings/plans" }) },
      };
    case "device_offline":
    case "remote_offline":
      return {
        tone: "blocked",
        text: "它要用的电脑现在不在线",
        next: { label: "查看设备", to: DEVICES },
      };
    case "capability_off":
      return {
        tone: "blocked",
        text: "管理员关了使用员工",
        next: ctx.isAdmin
          ? {
              label: "去团队管理 › 权限",
              to: paths.capabilities(),
            }
          : tell,
      };
    default:
      return {
        tone: "blocked",
        text: "这位员工还没选模型",
        next: { label: "选模型", to: setup },
      };
  }
}

/** 模型库条目最近一次测试，与 `ConnectedModel.lastTest` 同形。 */
type ModelTest = {
  ok: boolean;
  status: number | null;
  reason: string | null;
};

/**
 * 模型库一行的连通测试结果（§5.5）：从没测过写「未测」；通过写「测试通过」；401、403 是密钥不对；其余失败
 * （503、限流、没回应，以及别的错误）是暂时不可用，与服务器 readiness 的归类一致。原因写在第二行小字。
 */
export function modelTestLine(
  lastTest: ModelTest | null | undefined,
): StatusLine {
  if (!lastTest)
    return {
      tone: "warn",
      text: "未测",
      next: { label: "测试", action: "retest" },
    };
  if (lastTest.ok) return { tone: "ok", text: "测试通过", next: null };
  const detail = lastTest.reason ? { detail: lastTest.reason } : {};
  if (lastTest.status === 401 || lastTest.status === 403)
    return {
      tone: "blocked",
      text: "模型服务商不认这把密钥",
      ...detail,
      next: null,
    };
  return {
    tone: "blocked",
    text: "模型服务商暂时没回应",
    ...detail,
    next: { label: "再测一次", action: "retest" },
  };
}

export type AppStatusInput =
  | { kind: "not_connected"; app: string; canConnect: boolean }
  | { kind: "not_granted"; app: string; bot: string }
  | { kind: "granted"; app: string; writes: boolean }
  | { kind: "needs_device"; bot: { id: string } }
  | { kind: "blocked_by_rule" }
  | { kind: "unreadable"; reason: string };

export function appStatusLine(
  input: AppStatusInput,
  ctx: { isAdmin: boolean },
): StatusLine {
  switch (input.kind) {
    case "not_connected":
      return {
        tone: "warn",
        text: `${input.app}尚未连接`,
        next: input.canConnect
          ? {
              label: "去连接",
              to: linkOptions({ to: "/settings/connections/apps" }),
            }
          : null,
      };
    case "not_granted":
      // 按员工写，不写总数（§5.5）。
      return {
        tone: "warn",
        text: `${input.bot}还不能用${input.app}`,
        next: ctx.isAdmin
          ? { label: "查看可用员工", to: linkOptions({ to: "/bots" }) }
          : { label: "申请管理员授权" },
      };
    case "granted":
      return {
        tone: "ok",
        text: input.writes ? `可以使用${input.app}` : `可以读取${input.app}`,
        next: { label: "发原任务或缩小资料范围" },
      };
    case "needs_device":
      // §16.2：「改选获准环境」一律写「去员工设置改执行位置」。
      return {
        tone: "blocked",
        text: "这项能力需要在线设备",
        next: { label: "查看设备", to: DEVICES },
        alt: {
          label: "去员工设置改执行位置",
          to: linkOptions({
            to: "/bots/$agentId/setup",
            params: { agentId: input.bot.id },
          }),
        },
      };
    case "blocked_by_rule":
      return {
        tone: "blocked",
        text: "当前动作受团队规则限制",
        next: {
          label: "查看原因",
          to: linkOptions({ to: "/settings/approvals/audit" }),
        },
        alt: { label: "按授权流程申请" },
      };
    case "unreadable":
      return {
        tone: "unknown",
        text: "读不到",
        detail: input.reason,
        next: null,
      };
  }
}
