import type { CredentialSecretReader } from "../../credentials";
import type { Database } from "../../db/client";
import {
  CONSENT_DUE_MESSAGE,
  CONSENT_UNREAD_MESSAGE,
  consentDue,
} from "../../legal/gate";
import {
  boundModelName,
  createAgentUpstreamResolver,
  type DeploymentModel,
} from "../../models/runtime-resolver";
import type { ModelTokenCallSink } from "../../models/token-metering";
import type { OutboundPolicy } from "../../net/outbound-guard";
import type { QuotaService } from "../../quota/limits";
import type { TokenBudgetService } from "../../quota/token-budget";
import { accessReturnedAt, isAccessRevoked } from "../../tenant/access";
import { runAsTenant } from "../../tenant/context";
import { loadDeviceAcpEmployee } from "../runtime-agents";
import {
  type AcpModelAccess,
  type AgentModelProxyConfig,
  createAcpModelAccess,
} from "./access";
import { type AgentModelProxy, createAgentModelProxy } from "./proxy";
import { type AgentModelTokens, createAgentModelTokens } from "./token";

/**
 * The model proxy of this deployment and what hands its passes out: one token minter shared by the
 * proxy that checks them and the `acp.open` that issues them.
 */
export type AgentModelService = {
  tokens: AgentModelTokens;
  proxy: AgentModelProxy;
  access: AcpModelAccess;
};

/** A sentence when the tenant is over its plan's monthly task allowance, else null. */
export async function overMonthlyAllowance(
  quota: Pick<QuotaService, "planFor" | "usageFor">,
  tenantId: string,
): Promise<string | null> {
  const [plan, usage] = await Promise.all([
    quota.planFor(tenantId),
    quota.usageFor(tenantId),
  ]);
  const allowed = plan.limits.tasksPerMonth;
  return usage.tasks > allowed
    ? `本月任务额度已用完（${usage.tasks}/${allowed}），升级套餐或等下个月再继续。`
    : null;
}

export function createAgentModelService(options: {
  database: Database;
  credentials: CredentialSecretReader;
  encryptionKey: string;
  sink: ModelTokenCallSink;
  quota?: Pick<QuotaService, "planFor" | "usageFor">;
  /** 可选 Token/费用预算服务（路线图 T-08）：触顶后在代理转发前直接返回 429。 */
  budget?: Pick<TokenBudgetService, "checkCall">;
  outbound: OutboundPolicy;
  config: AgentModelProxyConfig;
  /** The proxy's address as a cloud computer reaches it (`readAgentModelComputerUrl`). */
  computerBaseUrl?: string | undefined;
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * The deployment default model: what a built-in employee answers on each turn, and so what an
   * external employee with no model of its own is given. Read when needed, since it is built after
   * this service is. Absent, or answering nothing (no key), such an employee has no model.
   */
  deployment?: () => Promise<DeploymentModel | undefined>;
  /** 可选跨副本吊销广播回调（路线图 T-15）。 */
  onTokenRevoke?: (event: {
    tenantId: string;
    agentId: string;
    cutoffMs: number;
  }) => void;
  /** 可选跨副本共享限流器（路线图 T-15）。 */
  sharedRateLimit?: (
    claims: { tenantId: string; agentId: string },
    perMinute: number,
    nowMs: number,
  ) => Promise<number> | number;
}): AgentModelService {
  const { database, config } = options;
  const tokens = createAgentModelTokens({
    encryptionKey: options.encryptionKey,
    ...(options.onTokenRevoke ? { onRevoke: options.onTokenRevoke } : {}),
  });
  const resolve = createAgentUpstreamResolver(
    database,
    options.credentials,
    options.encryptionKey,
    {
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.deployment ? { deployment: options.deployment } : {}),
    },
  );
  const quota = options.quota;
  const budget = options.budget;
  const quotaGate = async (
    tenantId: string,
    claims: { agentId: string; threadId: string },
  ): Promise<string | null> => {
    // Its pass outlives a restart with new terms, and every call it makes is paid for. The proxy lets a
    // call through when an allowance can't be read; this it must not, so a failed read is a refusal here.
    try {
      if (await consentDue(tenantId)) return CONSENT_DUE_MESSAGE;
    } catch {
      return CONSENT_UNREAD_MESSAGE;
    }
    if (quota) {
      const allowance = await overMonthlyAllowance(quota, tenantId);
      if (allowance) return allowance;
    }
    if (budget) {
      const decision = await budget.checkCall({
        tenantId,
        agentId: claims.agentId,
        threadId: claims.threadId,
      });
      if (decision.action === "block") return decision.refusal.message;
    }
    return null;
  };
  const proxy = createAgentModelProxy({
    tokens,
    // Asked in the tenant's own frame (the proxy opens it): a deleted employee, one that is not an
    // external employee any more, or another tenant's is not found. A banned person's gets the same
    // answer (spec J5): their computer may be offline when it is told to stop, and its pass outlives
    // that by hours.
    employeeActive: async (claims) => {
      if (await isAccessRevoked(database, claims.tenantId)) return false;
      const employee = await loadDeviceAcpEmployee(database, claims.agentId);
      return employee?.ownerUserId === claims.tenantId;
    },
    passOutdated: async (claims) => {
      const returned = await accessReturnedAt(database, claims.tenantId);
      return returned !== undefined && !(claims.issuedAt > returned);
    },
    resolveUpstream: (claims) => resolve(claims.agentId),
    quota: quotaGate,
    sink: options.sink,
    outbound: options.outbound,
    ...(options.environment ? { env: options.environment } : {}),
    ...(config.perMinute ? { perMinute: config.perMinute } : {}),
    ...(options.sharedRateLimit
      ? { sharedRateLimit: options.sharedRateLimit }
      : {}),
  });
  const access = createAcpModelAccess({
    tokens,
    baseUrl: config.baseUrl,
    ...(options.computerBaseUrl === undefined
      ? {}
      : { computerBaseUrl: options.computerBaseUrl }),
    boundModel: async (tenantId, agentId) => {
      const name = await runAsTenant(tenantId, () =>
        boundModelName(database, agentId, options.environment ?? process.env),
      );
      // `provider/model`: the harness is told the model's own name.
      if (name) return name.slice(name.indexOf("/") + 1);
      // Nothing bound: the deployment default, as for a built-in employee. The proxy forwards to the
      // same one (`resolveUpstream`), so the name told here is the model that answers.
      const fallback = await options.deployment?.().catch(() => undefined);
      return fallback?.modelName ?? null;
    },
    voidBefore: (tenantId) => accessReturnedAt(database, tenantId),
  });
  return { tokens, proxy, access };
}
