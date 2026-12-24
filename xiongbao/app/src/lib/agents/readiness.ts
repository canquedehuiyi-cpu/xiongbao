import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { agentKeys } from "./queries";

/*
 * 员工此刻能不能派活，以及不能时为什么（settings consolidation §5.5）：
 * `GET /api/agents/:agentId/readiness`，类型与服务器 `server/src/agents/readiness.ts` 同形。
 *
 * `plan_locked` 和 `device_offline` 留在类型里，服务器今天不会回答它们（那份文件头说明了原因）。
 */

export type ReadinessModelSource =
  | "deployment_default"
  | "deployment_model"
  | "model_library"
  | "platform_pool"
  | "conversation"
  | "remote";

export type ReadinessReason =
  | "no_model"
  /** 内置员工没有可用的模型凭据：没绑带密钥的模型，部署也没有密钥（F03）。 */
  | "no_credential"
  | "key_rejected"
  | "provider_unavailable"
  | "not_allowed"
  | "plan_locked"
  | "device_offline"
  | "capability_off"
  | "remote_offline";

export type AgentReadiness = {
  agentId: string;
  kind: "built_in" | "remote";
  /** 远程为 null */
  model: string | null;
  source: ReadinessModelSource;
  deploymentDefault: string | null;
  /** 只对模型库条目 */
  lastTest: {
    at: string;
    ok: boolean;
    status: number | null;
    reason: string | null;
  } | null;
  verdict: "ready" | "untested" | "blocked" | "remote";
  /** verdict 为 blocked 时必有 */
  reason: ReadinessReason | null;
};

/** 不轮询：设置页打开时读一次，测试后由调用方失效。 */
export function agentReadinessQueryOptions(agentId: string) {
  return queryOptions({
    queryKey: [...agentKeys.all, "readiness", agentId] as const,
    queryFn: async (): Promise<AgentReadiness> => {
      const response = await client(
        `/api/agents/${encodeURIComponent(agentId)}/readiness`,
        { fallback: "读不到这位员工现在能不能派活。" },
      );
      return (await response.json()) as AgentReadiness;
    },
    staleTime: 30_000,
  });
}
