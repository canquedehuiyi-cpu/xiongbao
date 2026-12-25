import type {
  AcpHarness,
  AcpOpenModel,
  AcpRuntime,
} from "../../../../shared/acp";
import { AGENT_MODEL_TOKEN_TTL_MS, type AgentModelTokens } from "./token";
import type { ModelWire } from "./upstream";

/**
 * What an external employee's `acp.open` carries so its agent sends model requests to the proxy
 * (`./proxy.ts`) instead of using the owner's own settings.
 *
 * ONLY WHERE IT WORKS. Codex and Claude Code are pointed at the proxy; Hermes and the owner's own
 * agent are not (they have no such setting here). An employee with no model of its own in XiongBao, a
 * deployment that has no public address for the device to reach, and a deployment that switched the
 * proxy off all get nothing, and the agent then runs on what the owner configured, as before.
 */

const WIRE_OF: Partial<Record<AcpHarness, ModelWire>> = {
  codex: "responses",
  "claude-code": "messages",
};

export type AcpModelAccess = {
  /** The `model` block for this open, or null for none. Never throws. */
  issue(input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    harness: AcpHarness;
    /** Where the agent runs: a cloud computer reaches this server at its own address. Absent: a device. */
    runtime?: AcpRuntime;
  }): Promise<AcpOpenModel | null>;
};

export function createAcpModelAccess(options: {
  tokens: AgentModelTokens;
  /** The proxy's address without a version segment, or undefined where devices cannot reach one. */
  baseUrl: string | undefined;
  /**
   * The proxy's address as a cloud computer reaches it (`readAgentModelComputerUrl`), which can differ
   * from a device's: a computer sits in the deployment's own network. Absent: the one above.
   */
  computerBaseUrl?: string | undefined;
  /** The model this employee is bound to (its name alone), null when it has none of its own. */
  boundModel: (tenantId: string, agentId: string) => Promise<string | null>;
  /** When this person was let back in after a ban: passes issued up to then are void. */
  voidBefore?: (tenantId: string) => Promise<number | undefined>;
}): AcpModelAccess {
  return {
    async issue({ tenantId, agentId, threadId, harness, runtime }) {
      const wire = WIRE_OF[harness];
      const baseUrl =
        runtime === "cloud"
          ? (options.computerBaseUrl ?? options.baseUrl)
          : options.baseUrl;
      if (!wire || !baseUrl) return null;
      try {
        const model = await options.boundModel(tenantId, agentId);
        if (!model) return null;
        const voidBefore = await options.voidBefore?.(tenantId);
        const { token, expiresAt } = options.tokens.issue({
          tenantId,
          agentId,
          threadId,
          after: voidBefore,
        });
        return {
          baseUrl,
          token,
          model,
          wire,
          expiresAt,
          // Every pass lasts as long as every other, so the void ones expire by then.
          ...(voidBefore === undefined
            ? {}
            : { voidExpiringBy: voidBefore + AGENT_MODEL_TOKEN_TTL_MS }),
        };
      } catch {
        return null;
      }
    },
  };
}

export type AgentModelProxyConfig = {
  enabled: boolean;
  /** The proxy's address without a version segment, when there is a public one. */
  baseUrl: string | undefined;
  perMinute: number | undefined;
};

/**
 * `XIONGBAO_AGENT_MODEL_PROXY` (`off`, `0` or `false` switches it off), `XIONGBAO_AGENT_MODEL_PUBLIC_URL`
 * (the address devices reach this server at, when it is not the deployment's public address) and
 * `XIONGBAO_AGENT_MODEL_RATE_PER_MINUTE`.
 */
export function readAgentModelProxyConfig(
  environment: Readonly<Record<string, string | undefined>>,
  publicUrl: string | undefined,
  route: string,
): AgentModelProxyConfig {
  const off = /^(off|0|false)$/i.test(
    environment.XIONGBAO_AGENT_MODEL_PROXY?.trim() ?? "",
  );
  const origin = (
    environment.XIONGBAO_AGENT_MODEL_PUBLIC_URL?.trim() ||
    publicUrl ||
    ""
  ).replace(/\/+$/, "");
  let baseUrl: string | undefined;
  try {
    const url = new URL(origin);
    if (url.protocol === "https:" || url.protocol === "http:")
      baseUrl = `${url.origin}${route}`;
  } catch {
    baseUrl = undefined;
  }
  const rate = Number(environment.XIONGBAO_AGENT_MODEL_RATE_PER_MINUTE);
  return {
    enabled: !off,
    baseUrl: off ? undefined : baseUrl,
    perMinute: Number.isSafeInteger(rate) && rate > 0 ? rate : undefined,
  };
}

/**
 * The address a cloud computer reaches the model proxy at: `XIONGBAO_AGENT_MODEL_COMPUTER_URL` (the
 * address of this server as seen from inside the deployment's network, e.g. `http://server:3001`, set
 * only when it is not the address devices use), else the one devices use. Undefined where there is
 * neither, and then a cloud employee cannot be given a model.
 */
export function readAgentModelComputerUrl(
  environment: Readonly<Record<string, string | undefined>>,
  deviceBaseUrl: string | undefined,
  route: string,
): string | undefined {
  const raw = environment.XIONGBAO_AGENT_MODEL_COMPUTER_URL?.trim();
  if (!raw) return deviceBaseUrl;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:"
      ? `${url.origin}${route}`
      : deviceBaseUrl;
  } catch {
    return deviceBaseUrl;
  }
}
