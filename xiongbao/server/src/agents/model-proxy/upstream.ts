import { isDeepSeekEndpoint } from "../../models/deepseek-thinking";

/**
 * Where a request in one wire format goes for a given provider, and how it is signed there.
 *
 * THE FIRST VERSION ONLY FORWARDS. A request is passed on untouched (but for the model name, the
 * credential and the usage that is read back) to a provider that speaks that format itself. A provider
 * that does not is refused with a sentence the person can act on; turning one format into another is
 * not done here. The address comes only from the employee's own model configuration, never from the
 * request.
 */

/** The formats the proxy serves: Codex speaks `responses`, Claude Code `messages`. */
export type ModelWire = "responses" | "messages";

/** Whether the proxy forwards the client payload untouched or translates via Chat Completions (T-13). */
export type UpstreamMode = "passthrough" | "chat-completions";

export type UpstreamTarget = {
  url: string;
  /** How the real key is presented: `Authorization: Bearer`, or the `x-api-key` header. */
  auth: "bearer" | "x-api-key";
  /** Headers this provider needs beyond the client's own allowed ones. */
  headers: Record<string, string>;
  mode: UpstreamMode;
};

/** 路线图 T-13：控制外部编码员工模型代理是否启用 Chat Completions 协议转换（设 `off` 回退仅透传）。 */
export const AGENT_MODEL_TRANSLATE_ENV = "XIONGBAO_AGENT_MODEL_TRANSLATE";

export function agentModelTranslateOn(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[AGENT_MODEL_TRANSLATE_ENV]?.trim().toLowerCase() !== "off";
}

const OPENAI_BASE = "https://api.openai.com/v1";
const ANTHROPIC_BASE = "https://api.anthropic.com";

/** 不支持原生 Responses/Messages 时，内置提供方模板对应的标准 Chat Completions 基址。 */
const CHAT_COMPLETIONS_DEFAULTS: Readonly<Record<string, string>> = {
  openai: OPENAI_BASE,
  openrouter: "https://openrouter.ai/api/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  moonshot: "https://api.moonshot.cn/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  aihub: "https://aihubcc.cc/v1",
};

/** 明确不讲 OpenAI Chat Completions 协议的原生厂商，不得盲目按 Chat Completions 转换。 */
const NON_OPENAI_CHAT_PROVIDERS = new Set(["anthropic", "google"]);

/** `base` without its trailing slashes and a final `/v1`. */
function rootOf(base: string): string {
  return base.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

function chatCompletionsUrl(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions")
    ? trimmed
    : `${trimmed}/chat/completions`;
}

/** The target for `wire`, or null when this provider has no reachable endpoint. */
export function upstreamTarget(
  wire: ModelWire,
  provider: string,
  baseUrl: string | null,
  options: { translate?: boolean } = {},
): UpstreamTarget | null {
  const base = baseUrl?.trim() || defaultBase(provider);
  if (base && isDeepSeekEndpoint(base)) {
    let origin: string;
    try {
      origin = new URL(base).origin;
    } catch {
      return null;
    }
    return wire === "responses"
      ? {
          url: `${origin}/responses`,
          auth: "bearer",
          headers: {},
          mode: "passthrough",
        }
      : {
          url: `${origin}/anthropic/v1/messages`,
          auth: "bearer",
          headers: {},
          mode: "passthrough",
        };
  }
  if (wire === "responses" && provider === "openai") {
    return {
      url: `${rootOf(baseUrl || OPENAI_BASE)}/v1/responses`,
      auth: "bearer",
      headers: {},
      mode: "passthrough",
    };
  }
  if (wire === "messages" && provider === "anthropic") {
    return {
      url: `${rootOf(baseUrl || ANTHROPIC_BASE)}/v1/messages`,
      auth: "x-api-key",
      headers: {},
      mode: "passthrough",
    };
  }
  if (options.translate && !NON_OPENAI_CHAT_PROVIDERS.has(provider)) {
    const compatBase =
      baseUrl?.trim() || CHAT_COMPLETIONS_DEFAULTS[provider] || null;
    if (compatBase && isHttpUrl(compatBase)) {
      return {
        url: chatCompletionsUrl(compatBase),
        auth: "bearer",
        headers: {},
        mode: "chat-completions",
      };
    }
  }
  return null;
}

/** The address a provider template points at when the binding names none (DeepSeek's only). */
function defaultBase(provider: string): string | null {
  return provider === "deepseek" ? "https://api.deepseek.com/v1" : null;
}

/** What each harness is called in the sentence that refuses a provider that cannot serve it. */
const HARNESS_NAME: Record<ModelWire, string> = {
  responses: "Codex",
  messages: "Claude Code",
};

/** The Chinese sentence for a model whose provider has no endpoint in this format. */
export function unsupportedWireMessage(
  wire: ModelWire,
  modelLabel: string,
): string {
  return `这位员工的模型（${modelLabel}）不支持 ${HARNESS_NAME[wire]} 接入，请换成 DeepSeek 等兼容模型。`;
}
