/**
 * One model call for a short answer. Not a Bot and not a turn: what is asked is not said to anybody
 * and is not part of the conversation it is about, so there is no runtime work and no thread to hold.
 * The titler and the next-step suggestions are the two callers; each brings its own instruction.
 */
import { PlanModel, type PlanModelConfig } from "../agents/plan-model";
import type { RuntimeModel } from "../copilot";
import { anthropicMessagesUrl, chatCompletionsUrl } from "../routing/model";
import { oneLine } from "./text";

export type TitlerOptions = {
  /**
   * Who serves `model`, the provider the built-in Bots run on. Anthropic is asked on its own Messages
   * API with its own key header: the Chat Completions call sent an Anthropic key to OpenAI, which
   * refused it, and on a deployment running on Anthropic no conversation was ever named.
   */
  provider?: RuntimeModel["provider"];
  /** The model to ask, from the tenant package. */
  model: string;
  /**
   * The plan the deployment signed in to instead of a key (a Claude or ChatGPT plan on XiongBao
   * Desktop). Present, the title is asked of the plan's own harness, as the built-in Bots are
   * answered: there is no key to ask a provider with, and without this no conversation was named.
   */
  plan?: PlanModelConfig;
  /** Resolved per call, so a rotated credential is picked up without a restart. */
  resolveApiKey: () => Promise<string | null>;
  environment?: Record<string, string | undefined>;
  /** Injectable so a test drives this without a network. */
  fetchImpl?: typeof fetch;
  /** How long one call may take before it is given up on. */
  timeoutMs?: number;
};

/** No key resolves to null and is not retried; a provider error throws, so the caller decides. */
export function createHelperModel(
  options: TitlerOptions & {
    instruction: string;
    purpose: string;
    maxTokens: number;
  },
) {
  const call = options.fetchImpl ?? fetch;

  return async (text: string): Promise<string | null> => {
    if (options.plan) return askPlan(options, options.plan, text);
    const apiKey = await options.resolveApiKey();
    if (!apiKey) return null;

    const environment = options.environment ?? process.env;
    const anthropic = options.provider === "anthropic";
    const response = await call(
      anthropic
        ? anthropicMessagesUrl(environment)
        : chatCompletionsUrl(environment),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(anthropic
            ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
            : { authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify(
          anthropic
            ? {
                model: options.model,
                system: options.instruction,
                messages: [{ role: "user", content: text }],
                max_tokens: options.maxTokens,
              }
            : {
                model: options.model,
                messages: [
                  { role: "system", content: options.instruction },
                  { role: "user", content: text },
                ],
                // Reasoning tokens come out of this budget, so a cap sized for the answer alone 400s.
                max_completion_tokens: options.maxTokens,
              },
        ),
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      },
    );

    if (!response.ok) {
      // Capped: the message is logged and stored by callers, and an HTML error page would land whole.
      const detail = oneLine(await response.text().catch(() => ""), 200);
      throw new Error(
        `The model refused the ${options.purpose} request: ${response.status} ${detail}`.trim(),
      );
    }

    const body = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
      content?: { type?: string; text?: unknown }[];
    };
    const content = anthropic
      ? body.content
          ?.filter(
            (block) => block.type === "text" && typeof block.text === "string",
          )
          .map((block) => block.text)
          .join("")
      : body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    const answer = content.trim();
    return answer.length > 0 ? answer : null;
  };
}

/**
 * One answer from the plan's own harness: model only, no tools, and a conversation of its own each
 * time, so no answer is ever a turn in somebody's thread. A failure throws.
 */
async function askPlan(
  options: {
    instruction: string;
    purpose: string;
    maxTokens: number;
    timeoutMs?: number;
  },
  plan: PlanModelConfig,
  text: string,
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  // Aborted by hand: `AbortSignal.timeout` makes HttpAgent's cleanup rethrow a TimeoutError that
  // nothing catches. The same reason `voice/summary.ts` gives.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const result = await new PlanModel(
      plan,
      options.purpose,
      { threadId: crypto.randomUUID() },
      new Set(),
      controller.signal,
    ).doGenerate({
      prompt: [
        { role: "system", content: options.instruction },
        { role: "user", content: [{ type: "text", text }] },
      ],
      maxOutputTokens: options.maxTokens,
      abortSignal: controller.signal,
    });
    const answer = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
      .trim();
    return answer.length > 0 ? answer : null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
