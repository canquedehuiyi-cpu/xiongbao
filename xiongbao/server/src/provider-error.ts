import { type BaseEvent, EventType } from "@ag-ui/client";
import { droppedConnection } from "@xiongbao/toolkit/network-error";
import { catchError, type Observable, of, throwError } from "rxjs";
import { type RefusalKind, refusalToldBy } from "./agents/provider-refusal";
import { BILLING } from "./model-billing";
import { isRunErrorCode, runErrorCode } from "./wire-codes";

/**
 * A provider's refusal, turned into something a person can read.
 *
 * The AI SDK signals a rejected call with `AI_APICallError`, which carries the HTTP status and the
 * provider's own response body. Until now every refusal left the observable errored, so
 * the browser printed "network error", the board closed the card as failed with no reason anywhere on it,
 * and the one party that said what was wrong — the provider, in its own sentence — was thrown away. The
 * audit's first real-model attempt died exactly this way: a 400 naming the model names the endpoint does
 * support, and a screen that showed none of it (N3).
 *
 * The refusal therefore goes on the stream as the event both surfaces already handle — `RUN_ERROR` — and
 * the stream then closes normally, which is also what makes the task card land in `failed` rather than
 * `awaiting_review` (see `carriedFailure` in `threads/postgres-runner.ts`).
 *
 * NOT 401. That status is a key or sign-in that no longer works, which the caller's own reader
 * (`agents/provider-refusal.ts`) says as a credential problem. Converting it here would make a dead
 * key read as the model's refusal, so it is rethrown untouched.
 *
 * NOT every error either. "Unable to connect" is not a refusal by anybody and inventing a provider
 * sentence for it would send the person to edit a model name that was never the problem.
 */

/** The most the provider's own words contribute to the sentence, counted in code points. */
const MAX_PROVIDER_WORDS = 300;

/**
 * Credentials a provider might echo back inside its error body.
 *
 * Some vendors quote the rejected `Authorization` header verbatim, and this text is about to be written
 * into a task card, a transcript, and whatever log the deployment keeps. A key must not travel there.
 */
const CREDENTIAL_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

type ProviderFailure = { status: number; body: string };

/** Walks the cause chain, because `BuiltInAgent` wraps the SDK error before rethrowing it. */
function findFailure(value: unknown, depth = 0): ProviderFailure | null {
  if (depth > 5 || !(value instanceof Error)) return null;
  const candidate = value as Error & {
    statusCode?: unknown;
    responseBody?: unknown;
  };
  if (
    candidate.name === "AI_APICallError" &&
    typeof candidate.statusCode === "number"
  ) {
    return {
      status: candidate.statusCode,
      body:
        typeof candidate.responseBody === "string"
          ? candidate.responseBody
          : "",
    };
  }
  return value.cause === value ? null : findFailure(value.cause, depth + 1);
}

/** The provider's sentence, out of whatever shape its body came in. */
function providerWords(body: string): string {
  const withoutCredentials = CREDENTIAL_SHAPES.reduce(
    (text, shape) => text.replace(shape, "«凭据已隐去»"),
    body,
  ).trim();
  if (!withoutCredentials) return "";
  let text = withoutCredentials;
  try {
    const parsed: unknown = JSON.parse(withoutCredentials);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const nested =
        record.error && typeof record.error === "object"
          ? (record.error as Record<string, unknown>).message
          : undefined;
      const direct =
        typeof record.message === "string"
          ? record.message
          : typeof record.error === "string"
            ? record.error
            : undefined;
      const words = typeof nested === "string" ? nested : direct;
      if (words) text = words;
    }
  } catch {
    // Not JSON: many gateways answer 429 with a plain line, and that line is the whole message.
  }
  const codePoints = Array.from(text.replace(/\s+/g, " "));
  return codePoints.length > MAX_PROVIDER_WORDS
    ? `${codePoints.slice(0, MAX_PROVIDER_WORDS).join("")}…`
    : codePoints.join("");
}

/** Who refused, in the person's language, from the status the provider actually sent. */
function refusalOf(status: number): string {
  if (status === 400) return "模型供应商不接受这一轮的请求";
  if (status === 401) return "模型供应商不认这份凭据";
  if (status === 402) return "模型供应商因为账户余额已经用完而停止服务";
  if (status === 403) return "模型供应商说这个账户无权使用该模型";
  if (status === 404) return "模型供应商说它这里没有这个模型";
  if (status === 429) return "模型供应商在这一刻限流了，这一轮没有排上";
  if (status >= 500) return "模型供应商那边出了错";
  return `模型供应商返回了 HTTP ${status}`;
}

/** A refusal for want of credit, said as that, never as Forbidden or a bad request. */
const BILLING_REFUSAL =
  "模型供应商说账户余额已经用完或达到了消费上限，请充值或调高上限后再试";

/** The `RUN_ERROR` both surfaces already subscribe to, carrying the sentence. */
function runError(failure: ProviderFailure): BaseEvent {
  const words = providerWords(failure.body);
  /*
   * Out of credit or at a spending limit, whatever status says so: xAI
   * says it with a 403 and Anthropic with a 400, which read as "no right to this model" or "a request
   * it would not take" and send the person to the wrong setting.
   */
  const billing = BILLING.test(failure.body);
  return {
    type: EventType.RUN_ERROR,
    message: `${billing ? BILLING_REFUSAL : refusalOf(failure.status)}（HTTP ${failure.status}）。${
      words ? `供应商原话：「${words}」` : "供应商没有说明原因。"
    }`,
    code: runErrorCode("PROVIDER_REQUEST_REFUSED"),
  } as unknown as BaseEvent;
}

/**
 * Replace a provider refusal with a `RUN_ERROR` and a normal close; pass anything else through.
 *
 * Applied wherever an agent stream is handed to the runner — see `observeModelConnection`, which is the
 * one helper all three of those sites already call.
 */
export function providerFailureAsRunError(
  stream: Observable<BaseEvent>,
): Observable<BaseEvent> {
  return stream.pipe(
    catchError((error: unknown) => {
      const failure = findFailure(error);
      if (!failure || failure.status === 401) return throwError(() => error);
      return of(runError(failure));
    }),
  );
}

/** The status {@link runError} writes into its sentence, read back below. */
const STATUS_IN_SENTENCE = /（HTTP (\d{3})）/;

/**
 * What {@link runError} said of a refusal: the status, and the sentence without the provider's own words,
 * which may well name another status or a rate limit. Undefined for any other failure.
 */
function refusalSaid(
  error: unknown,
): { status: number; sentence: string; passes: boolean } | undefined {
  if (!(error instanceof Error) || !error.message.startsWith("模型供应商"))
    return undefined;
  const found = STATUS_IN_SENTENCE.exec(error.message);
  if (!found) return undefined;
  const status = Number(found[1]);
  const sentence = error.message.slice(0, found.index);
  return {
    status,
    sentence,
    passes:
      sentence !== BILLING_REFUSAL &&
      (status === 408 || status === 429 || (status >= 500 && status < 600)),
  };
}

/**
 * Whether the model was only too busy to take the turn: what a provider answers with a 429, unless that is
 * its way of saying the account is out of credit.
 */
export function rateLimited(error: unknown): boolean {
  const said = refusalSaid(error);
  if (said) return said.status === 429 && said.passes;
  const told =
    error instanceof Error ? refusalToldBy(error.message) : undefined;
  if (told) return told === "rate_limit";
  const failure = findFailure(error);
  if (failure) return failure.status === 429 && !BILLING.test(failure.body);
  return (
    error instanceof Error &&
    /^[\s"([]*(?:HTTP[\s:/.\d]*)?429\b|\bstatus(?: code)?[\s:=]*429\b|\btoo many requests\b|\brate.?limit(?:ed| exceeded| reached)\b/i.test(
      error.message,
    )
  );
}

/** The refusals of `agents/provider-refusal.ts` that waiting does not help, as their person is told them. */
const LASTING: Partial<Record<RefusalKind, string>> = {
  key: "模型供应商不认现在的密钥或登录了",
  billing: "模型账户的余额用完了，或者到了消费上限",
  model: "这个账户用不了员工现在选的模型",
  too_many_tools: "员工的工具比这个模型收得下的多",
  too_long: "这段对话对这个模型来说太长了",
  too_large: "这次要发给模型的内容太大了",
};

/** Why a provider refused, where waiting does not help: somebody has to add credit or change a setting. */
export const lastingRefusal = (error: unknown): string | undefined => {
  const said = refusalSaid(error);
  if (said) return said.passes ? undefined : said.sentence;
  const told =
    error instanceof Error ? refusalToldBy(error.message) : undefined;
  return told && LASTING[told];
};

/**
 * Whether a failed turn failed for a reason that passes: a connection that dropped or never opened,
 * or a provider that said it timed out (408), was rate-limited (429) or broke (5xx). Not a refusal
 * for want of credit, whatever its status (some providers say that with a 429), and not any other
 * refusal: those stay wrong until a person changes something.
 *
 * Read from the failure as a turn reports it: the `RUN_ERROR` this file emits, which the turn
 * runner raises with the code it carried, or the network error itself.
 */
export function worthTryingAgain(error: unknown): boolean {
  const code =
    error instanceof Error
      ? (error as Error & { code?: unknown }).code
      : undefined;
  /*
   * A failure that carries a run's error code is decided by that code alone. Its sentence quotes
   * the provider, whose own words ("Image fetch failed: …") must not read as a dropped connection.
   */
  if (typeof code !== "string" || !code.startsWith(runErrorCode("")))
    return droppedConnection(error);
  if (!isRunErrorCode(code, "PROVIDER_REQUEST_REFUSED")) return false;
  return refusalSaid(error)?.passes === true;
}
