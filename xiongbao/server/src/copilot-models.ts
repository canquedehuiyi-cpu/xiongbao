import { resolveModel } from "@copilotkit/runtime/v2";
import {
  defaultModelFor,
  requiresResponsesApi,
} from "@xiongbao/shared/model-providers";
import type { LanguageModel } from "ai";
import {
  type PlanModelConfig,
  planModelForEnvironment,
} from "./agents/plan-model";
import {
  deepSeekLanguageModel,
  isDeepSeekEndpoint,
} from "./models/deepseek-thinking";
import type { ModelPick } from "./models/model-picks";
import type { DeploymentModel } from "./models/runtime-resolver";

export type RuntimeModel = {
  provider: "openai" | "anthropic";
  defaultModel: string;
  plan?: PlanModelConfig;
  /** How hard this run thinks, only ever one the model takes. Absent: the model's own default. */
  effort?: string;
  /** Whether `defaultModel` came from the provider's listing rather than configuration. */
  listed?: boolean;
  /**
   * What the composer's model picker calls `defaultModel`, for a run whose model the catalogue
   * chose (`modelForRun`). The Bot is told it (`modelGuidance`). Absent where nothing chose it: a
   * plan whose own listing was not read leaves its harness to its own model, which XiongBao can't name.
   */
  label?: string;
  /**
   * Whether an operator named `defaultModel` (`BOT_MODEL`, the Desktop setup screen). Named, it is
   * the default while the credential lists it; otherwise the middle of the provider's line is.
   */
  pinned?: boolean;
  /**
   * 期七：这个模型是服务器为这一次运行定的（子代理的 `model` 参数），不是对话里的选择。它排在员工自己绑定的
   * 模型前面：派活的人要的就是这一个。对话里的选择从不带它。见 {@link modelForRun}、`bindingFor`。
   */
  forced?: boolean;
  /** 这一次运行选的是模型库的一条或平台体验模型，见 `RunChoice.binding`。 */
  binding?: ModelPick;
};

/** Optional desktop environment values may be present but blank; SDKs treat them as URLs. */
export function normalizeModelBaseUrls(
  environment: Record<string, string | undefined> = process.env,
): void {
  for (const key of ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"]) {
    const value = environment[key]?.trim();
    if (!value) {
      delete environment[key];
    } else if (key === "ANTHROPIC_BASE_URL") {
      // The SDK appends only /messages; match the selector's versioned-base contract.
      const base = value.replace(/\/+$/, "");
      environment[key] = /\/v\d+$/.test(base) ? base : `${base}/v1`;
    } else {
      environment[key] = value;
    }
  }
}

/**
 * The OpenAI model the built-in Bot falls back to when someone switches it to OpenAI and names none.
 *
 * DELIBERATELY NOT `defaultModelFor("openai")`, which is `gpt-5.5`. That default is for the remote
 * Bots: `agent-bot` and several framework Bots speak `/v1/chat/completions`, where the 5.6 models
 * refuse function tools (`agent-bot/src/index.ts`, and `docker-compose.yml` on `AGENT_BOT_MODEL`).
 * The built-in Bot speaks the Responses API, so it can run the newer model, and matches the tenant
 * package's own default (`examples/fintech/model.yaml`). The Anthropic fallback has no such split and
 * is read from the shared spec.
 */
const BUILT_IN_OPENAI_FALLBACK_MODEL = "gpt-5.6-terra";

export function runtimeModelForEnvironment(
  packageModel: RuntimeModel,
  environment: Record<string, string | undefined> = process.env,
): RuntimeModel {
  const selectedModel = environment.BOT_MODEL?.trim();
  const selectedProvider = environment.BOT_PROVIDER?.trim().toLowerCase();
  // The desktop writes an empty provider when switching back to OpenAI. An absent
  // choice leaves the tenant package authoritative.
  const provider =
    selectedProvider === "anthropic"
      ? "anthropic"
      : selectedProvider === "openai" || selectedProvider === ""
        ? "openai"
        : packageModel.provider;
  const defaultModel =
    provider === packageModel.provider
      ? packageModel.defaultModel
      : provider === "anthropic"
        ? defaultModelFor("anthropic")
        : BUILT_IN_OPENAI_FALLBACK_MODEL;
  /*
   * A model an operator named is the deployment's, on every provider. Nothing injects one any more
   * (compose leaves `BOT_MODEL` empty when unset, and the Desktop writes it only for a model the
   * person chose), so set means chosen, and the model list keeps it as the default while the
   * credential lists it (`model-catalogue.ts`).
   */
  const plan = planModelForEnvironment(environment);
  if (selectedModel)
    return { provider, plan, defaultModel: selectedModel, pinned: true };
  return { provider, plan, defaultModel };
}

/**
 * The OpenAI API the built-in Bots' model is called on, where `OPENAI_BASE_URL` points somewhere: `responses` when
 * that model takes tools only there, and nothing otherwise. Returns what it set.
 *
 * The agent runtime decides by host since 1.79: OpenAI and Azure get the Responses API, and any other host gets
 * Chat Completions, because most OpenAI-compatible servers serve only `/chat/completions`. A gateway or a proxy in
 * front of OpenAI (LiteLLM, Portkey, a company's own proxy) is any other host, and on Chat Completions
 * `gpt-5.6-terra`, the model the built-in Bots run on by default, refuses every function tool: every turn of every
 * built-in Bot failed with "Function tools with reasoning_effort are not supported". The host cannot say which API a
 * model takes, so the model decides where it has to (`requiresResponsesApi`), and every other model keeps the
 * runtime's rule, so a server that serves only Chat Completions, or serves it better (Groq's `/responses` refuses
 * tool calls), is asked as it always was.
 *
 * Set on the environment because the runtime library's own switch is an environment variable, read whenever a Bot's
 * model is resolved, and a deployment runs its built-in Bots on one model, decided once at boot. An operator decides
 * with `XIONGBAO_OPENAI_API` (`responses` or `chat`), copied onto the library's switch here; one who set the library's
 * switch directly has decided too. Either stands, `chat` included.
 */
export function chooseOpenAIApi(
  model: RuntimeModel,
  environment: Record<string, string | undefined> = process.env,
): "responses" | undefined {
  const chosen = environment.XIONGBAO_OPENAI_API?.trim();
  if (chosen && !environment.COPILOTKIT_OPENAI_API?.trim())
    environment.COPILOTKIT_OPENAI_API = chosen;
  if (
    model.provider !== "openai" ||
    environment.COPILOTKIT_OPENAI_API?.trim() ||
    !environment.OPENAI_BASE_URL?.trim() ||
    !requiresResponsesApi(model.defaultModel)
  )
    return undefined;
  environment.COPILOTKIT_OPENAI_API = "responses";
  return "responses";
}

/**
 * The deployment default model when `OPENAI_BASE_URL` is DeepSeek's own API (期三), or `undefined`
 * for every other deployment, which the runtime keeps building from `provider/model` as before.
 *
 * The runtime would build `@ai-sdk/openai`'s chat model, which neither reads DeepSeek's
 * `reasoning_content` nor sends it back, so thinking could not stream and a tool loop in thinking
 * mode would be refused. The key is the one the runtime would have used. See
 * `models/deepseek-thinking.ts`.
 */
export function deepSeekDeploymentModel(
  model: RuntimeModel,
  apiKey: string | null | undefined,
): LanguageModel | undefined {
  const baseURL = process.env.OPENAI_BASE_URL?.trim();
  const key = apiKey || process.env.OPENAI_API_KEY;
  if (model.provider !== "openai" || !key || !isDeepSeekEndpoint(baseURL))
    return undefined;
  return deepSeekLanguageModel({
    baseURL: baseURL as string,
    apiKey: key,
    modelName: model.defaultModel,
  });
}

/** A run's provider options: the person's effort, when there is one. */
export function providerOptionsOf(
  effort: Record<string, Record<string, string>> | undefined,
): { providerOptions?: Record<string, Record<string, unknown>> } {
  return effort && Object.keys(effort).length > 0
    ? { providerOptions: effort }
    : {};
}

/**
 * The deployment default model, built the way the runtime builds it from `provider/model` and the
 * deployment key — the same function, so the endpoint (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`) and
 * the key are exactly the ones a string would have reached.
 *
 * Built here and handed to the model resolver so that an unbound coworker's calls can be metered
 * (audit defect #11): a model the runtime builds from a string inside itself never passes through
 * the meter. `undefined` if it cannot be built, which leaves the string path, as before.
 */
export function deploymentModel(
  model: RuntimeModel,
  apiKey: string,
): DeploymentModel | undefined {
  try {
    return {
      model:
        deepSeekDeploymentModel(model, apiKey) ??
        resolveModel(`${model.provider}/${model.defaultModel}`, apiKey),
      provider: model.provider,
      modelName: model.defaultModel,
      baseUrl:
        process.env[
          model.provider === "anthropic"
            ? "ANTHROPIC_BASE_URL"
            : "OPENAI_BASE_URL"
        ]?.trim() || null,
      apiKey,
    };
  } catch {
    return undefined;
  }
}

/**
 * What a harness is told to run on: the model and effort, as `forwardedProps.xiongbaoModel`. Only
 * for a model that came from a listing, so the harness's own fallback applies otherwise.
 */
export function planChoice(
  model: RuntimeModel,
): { model: string; reasoningEffort?: string } | undefined {
  if (!model.listed) return undefined;
  return {
    model: model.defaultModel,
    ...(model.effort ? { reasoningEffort: model.effort } : {}),
  };
}

/**
 * How a built-in Bot's effort reaches the model: the AI SDK's own provider option, which the
 * Responses API sends as `reasoning.effort`, Chat Completions (any OpenAI-compatible endpoint,
 * Google's and xAI's included) as `reasoning_effort`, and Anthropic as `output_config.effort`.
 */
export function effortProviderOptions(
  model: RuntimeModel,
): Record<string, Record<string, string>> | undefined {
  if (!model.effort) return undefined;
  return model.provider === "anthropic"
    ? { anthropic: { effort: model.effort } }
    : { openai: { reasoningEffort: model.effort } };
}
