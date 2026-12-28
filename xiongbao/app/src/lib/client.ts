/**
 * The one place the browser talks to the API server.
 *
 * WHAT THIS REPLACES. Every read opened with the same four lines — fetch with `credentials`, check
 * `ok`, throw a sentence, unwrap the envelope — and every entity that wrote more than once grew its
 * own private copy of the same request helper: `agentRequest`, `componentRequest`, and two others,
 * identical apart from the fallback sentence. Four copies of one function is four places for the
 * `body.error` extraction to be forgotten, and it had been, in more than one of them.
 *
 * WHAT IT DOES NOT DO. It owns the transport and nothing about meaning. The envelope key and the
 * sentence a person reads are per-endpoint facts, so they stay at the call site — a client that
 * guessed the envelope would be a client that had to be argued with.
 */

export type ClientOptions = {
  /** Absent means GET. */
  method?: string;
  /** Serialised as JSON, which is also what sets the content type. */
  body?: unknown;
  /**
   * What a person reads when the server sent no message of its own.
   *
   * Name the entity in it — "Couldn't load your Bots." rather than "Request failed" — because this
   * is the sentence that reaches the screen when the server is the one that broke.
   */
  fallback?: string;
  /** For the calls a Bot makes on a person's behalf, which are abandoned when the turn is. */
  signal?: AbortSignal;
  /** Optional extra headers (for example, expected account id on stale-tab guards). */
  headers?: Record<string, string>;
};

/** Only this validated refusal data may accompany a RequestError. */
export type QuotaErrorDetails = Readonly<{
  code: "quota_exceeded";
  metric: "wakers" | "tasksPerMonth" | "devices" | "customModels";
  used: number;
  limit: number;
  plan: string;
  upgradeUrl: "/plans";
}>;

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function quotaDetails(value: unknown): QuotaErrorDetails | undefined {
  const body = errorRecord(value);
  if (
    body?.code !== "quota_exceeded" ||
    (body.metric !== "wakers" &&
      body.metric !== "tasksPerMonth" &&
      body.metric !== "devices" &&
      body.metric !== "customModels") ||
    typeof body.used !== "number" ||
    !Number.isFinite(body.used) ||
    body.used < 0 ||
    typeof body.limit !== "number" ||
    !Number.isFinite(body.limit) ||
    body.limit < 0 ||
    typeof body.plan !== "string" ||
    body.plan.trim().length === 0 ||
    body.upgradeUrl !== "/plans"
  )
    return undefined;
  return Object.freeze({
    code: "quota_exceeded",
    metric: body.metric,
    used: body.used,
    limit: body.limit,
    plan: body.plan,
    upgradeUrl: "/plans",
  });
}

/** The server's code for it, on a refused request and on a turn's `RUN_ERROR` alike. */
export const CONSENT_DUE = "legal_consent_required";

let consentWatch: (() => void) | undefined;

/** Who to tell that new terms are waiting for this person's agreement (`lib/legal/consent-watch.tsx`). */
export function onConsentDue(ask: (() => void) | undefined): void {
  consentWatch = ask;
}

/**
 * The same response, looked at for one refusal: this person has not agreed to the terms in force.
 *
 * Read off the answer rather than off what the caller throws, because many callers turn a refusal into
 * a value or into their own error and the person would then never be asked. Every request made here
 * passes through; the few places that call `fetch` themselves wrap it.
 */
export function noticeConsent(response: Response): Response {
  if (response.status === 403 && consentWatch)
    void response
      .clone()
      .json()
      .then(
        (body: unknown) => {
          if (errorRecord(body)?.code === CONSENT_DUE) consentWatch?.();
        },
        () => undefined,
      );
  return response;
}

/**
 * A refusal from the server: its own sentence, and the status it came with.
 *
 * The sentence is still the message, so every caller that only shows `error.message` is unchanged.
 * The status is for the few screens where the same sentence needs a different answer — a full
 * allowance (409) is not a form to correct, and a coworker that is not there (404) is not a field
 * to fix.
 */
export class RequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly quota: QuotaErrorDetails | undefined;

  constructor(message: string, status: number, details: unknown = undefined) {
    super(message);
    this.status = status;
    const code = errorRecord(details)?.code;
    this.code = typeof code === "string" ? code : undefined;
    this.quota = quotaDetails(details);
  }
}

/** Every request in this app is authenticated, and every one of them is JSON or nothing. */
async function send(path: string, options: ClientOptions): Promise<Response> {
  const headers =
    options.body === undefined && !options.headers
      ? undefined
      : {
          ...(options.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...options.headers,
        };
  return noticeConsent(
    await fetch(path, {
      method: options.method,
      credentials: "include",
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      ...(options.signal ? { signal: options.signal } : {}),
    }),
  );
}

/**
 * A request whose failure is a value rather than a throw.
 *
 * For the endpoints where a refusal is the answer: the gateway declining a component call, or the
 * catalogue announcement that is allowed to come back empty. Those callers read the status
 * themselves, and turning a refusal into an exception would make the boundary working look like the
 * boundary breaking.
 */
export function tryClient(
  path: string,
  options: ClientOptions = {},
): Promise<Response> {
  return send(path, options);
}

/**
 * A request that throws when the server says no, carrying the server's own message.
 *
 * With a `key`, the JSON body is parsed and that key unwrapped, so a caller receives the payload
 * rather than the envelope it arrived in. Without one, the `Response` is returned for a caller that
 * only needed to know it worked.
 */
export async function client<T>(
  path: string,
  key: string,
  options?: ClientOptions,
): Promise<T>;
export async function client(
  path: string,
  options?: ClientOptions,
): Promise<Response>;
export async function client<T>(
  path: string,
  keyOrOptions?: string | ClientOptions,
  maybeOptions?: ClientOptions,
): Promise<T | Response> {
  const key = typeof keyOrOptions === "string" ? keyOrOptions : undefined;
  const options =
    (typeof keyOrOptions === "string" ? maybeOptions : keyOrOptions) ?? {};

  const response = await send(path, options);

  if (!response.ok) {
    /*
     * The server's message is the useful one: it names the field or the permission that failed. The
     * fallback is only for the cases where it sent none, or sent something that is not JSON.
     */
    const body: unknown = await response.json().catch(() => undefined);
    const record = errorRecord(body);
    const message =
      typeof record?.error === "string" ? record.error : undefined;
    throw new RequestError(
      message ?? options.fallback ?? "这次请求没成功。",
      response.status,
      body,
    );
  }

  if (key === undefined) return response;

  // A 204 or a non-JSON body used to throw a bare SyntaxError, and `null` or an array body threw
  // a TypeError on property access. Malformed success is a failed request with the fallback.
  const body = (await response.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(options.fallback ?? "这次请求没成功。");
  }
  return (body as Record<string, T>)[key];
}
