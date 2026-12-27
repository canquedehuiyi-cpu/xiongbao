import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type AuditInitiator, PERSON_INITIATOR } from "../audit";
import { sign, verify } from "../auth/signed-value";
import { isPersonTenant } from "../tenant/context";

/**
 * What an agent presents when it calls a tool back, and on whose behalf.
 *
 * Two separate things, because they answer different questions and one cannot answer both.
 *
 * The **token** says which agent is calling. It is issued per agent, held by whoever runs that agent,
 * and stored here only as a hash: we issue it and we only ever need to check one, so keeping the
 * token itself would make a database dump a working credential for every registered agent.
 *
 * The **run assertion** says which Bot and which person the call is for. A token cannot carry that:
 * it is minted once and reused for months, while the answer changes every run. Before this existed,
 * `/api/agent-tools/call` read the Bot and the actor out of the request body, so anything holding the
 * one deployment-wide token could spend any Bot's grants and write any person's name into the audit
 * trail. The trail is the product; a forgeable trail is worse than no trail.
 *
 * The two are checked against each other. An assertion names the Bot it was issued for, and a call is
 * refused unless that Bot is the one the presented token belongs to, so an agent cannot replay an
 * assertion it happened to see and act as somebody else's Bot.
 */

/** Recognisable on sight, so a leaked one can be found in a log or by a secret scanner. */
const TOKEN_PREFIX = "obot_agt_";

/**
 * Long enough that guessing is not a strategy.
 *
 * 32 bytes, which is the same material the deployment's other secrets use. There is no reason to be
 * thriftier here: nobody types this.
 */
const TOKEN_BYTES = 32;

/** Signed under its own label, so a signature here can never be replayed as a visitor's cookie. */
const RUN_LABEL = "xiongbao:agent-run";

/**
 * How long an assertion is good for.
 *
 * A run is not instant: a Bot may answer, call a tool, read the result and call another. Ten minutes
 * covers a slow tool loop with room to spare, and bounds what a captured assertion is worth.
 */
const RUN_TTL_MS = 10 * 60 * 1000;

/**
 * The run property (AG-UI `forwardedProps`) the signed assertion travels under: to the agent, back on
 * its tool calls, and into an approval's stored continuation.
 */
export const RUN_ASSERTION_PROP = "xiongbaoRun";

/** The assertion a run's properties carry. Not checked: see `readRunAssertion`. */
export function runAssertionIn(forwardedProps: unknown): unknown {
  if (!forwardedProps || typeof forwardedProps !== "object") return undefined;
  return (forwardedProps as Record<string, unknown>)[RUN_ASSERTION_PROP];
}

/** The same properties without the assertion. */
export function withoutRunAssertion<T extends Record<string, unknown>>(
  forwardedProps: T,
): Omit<T, typeof RUN_ASSERTION_PROP> {
  const { [RUN_ASSERTION_PROP]: _assertion, ...rest } = forwardedProps;
  return rest;
}

export function mintCallbackToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
}

export function hashCallbackToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Is this even shaped like one of ours? Cheap, and keeps obvious rubbish out of a database lookup. */
export function looksLikeCallbackToken(value: string): boolean {
  return (
    value.startsWith(TOKEN_PREFIX) && value.length > TOKEN_PREFIX.length + 20
  );
}

/**
 * Compare two hashes without leaking how much of one was right.
 *
 * The hashes are the same length by construction, so a length mismatch is malformed input rather than
 * a near miss.
 */
export function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type RunAssertion = {
  /** The Bot this run is for. Checked against the agent the token belongs to. */
  botId: string;
  /** Who the deployment resolved this run to. What the audit row will say. */
  actorId: string;
  /** The run itself, so a trail can tie a tool call to the answer it informed. */
  runId: string;
  /**
   * The conversation this run belongs to.
   *
   * HERE RATHER THAN IN THE TOOL CALL, because a Bot handing work to another has to say where the
   * answer goes, and letting the model name it would let one Bot drop a turn into a conversation it
   * was never part of. This is the deployment's own statement of which thread the run is in, signed
   * with the rest.
   *
   * Optional because an assertion minted before this existed still reads, and a run with no thread
   * simply cannot hand work on.
   */
  threadId?: string;
  /**
   * How many Bots deep this run already is. Absent means it began with a person, which is zero.
   *
   * IT TRAVELS HERE BECAUSE IT HAS TO CROSS A PROCESS. A Bot handing work to another Bot is A to B to
   * C, three runs on up to three pods, and a counter held in a variable stops applying the moment the
   * second hop lands somewhere else. That is also the moment a loop starts costing real money, so the
   * cap would go quiet exactly when it was needed. This is signed by the deployment and already
   * crosses every boundary the run does, which makes it the one place a Bot cannot edit it.
   *
   * Optional on the way in so an assertion minted before this existed still reads, and read as zero.
   */
  depth?: number;
  /**
   * What started this run, for the audit rows written by whoever holds the assertion.
   *
   * IT TRAVELS HERE FOR THE REASON `depth` DOES: a hop is A to B on up to two pods, and the thing
   * that knows a routine began the run is the process that claimed the routine, not the one writing
   * the row. Signed with the rest, so a Bot cannot relabel its own run as a person's.
   *
   * Optional on the way in so an assertion minted before this existed still reads, and read as a
   * person, which is what those runs were.
   */
  initiator?: AuditInitiator;
  /** The durable handoff claim under which a remote delivery may coordinate further work. */
  handoff?: { key: string; owner: string };
  /**
   * The run answering, when it ends as its person's 熊宝 account is cut (`xiongbao-account/sign-in.ts`
   * `endedAtCut`). Its own field because a hop's `runId` is not the run that answers the hop.
   *
   * IT TRAVELS HERE FOR THE REASON `depth` DOES: which runs those are is held by the process running
   * them, and the Bot's call may be answered by another, or by this one after a restart.
   */
  endsWithAccount?: string;
  /**
   * When the work this run does was accepted, or began to wait. A Bot can take seconds to get ready before
   * its assertion is signed: its person's account disabled and given back in between, or a cut in between,
   * ended the run all the same, and judged by when it was signed the assertion would work again. One signed
   * before this existed is judged by that.
   */
  acceptedAt?: number;
};

type SignedRun = RunAssertion & { exp: number };

/**
 * Mint the assertion for one run.
 *
 * Sent to the agent in `forwardedProps` rather than a header, because that is the part of an AG-UI
 * run a framework hands back to the code the customer writes. A header would arrive at their HTTP
 * layer and be gone by the time their tool call needs it.
 */
export function mintRunAssertion(
  run: RunAssertion,
  encryptionKey: string,
  now: number = Date.now(),
): string {
  const payload: SignedRun = {
    ...run,
    depth: run.depth ?? 0,
    initiator: run.initiator ?? PERSON_INITIATOR,
    exp: now + RUN_TTL_MS,
  };
  const value = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return sign(value, encryptionKey, RUN_LABEL);
}

/**
 * The assertion a call carries, or nothing.
 *
 * Nothing on any doubt: a bad signature, an expired one, a payload that is not the right shape. The
 * caller refuses when this returns null, so every unclear case fails closed.
 */
export function readRunAssertion(
  signed: unknown,
  encryptionKey: string,
  now: number = Date.now(),
  options: { ignoreExpiry?: boolean } = {},
): RunAssertion | null {
  if (typeof signed !== "string" || !signed) return null;

  const value = verify(signed, encryptionKey, RUN_LABEL);
  if (!value) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as Partial<SignedRun>;
    if (
      typeof payload.botId !== "string" ||
      typeof payload.actorId !== "string" ||
      typeof payload.runId !== "string" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    if (!options.ignoreExpiry && payload.exp <= now) return null;
    if (
      payload.handoff !== undefined &&
      (!payload.handoff ||
        typeof payload.handoff.key !== "string" ||
        !payload.handoff.key ||
        typeof payload.handoff.owner !== "string" ||
        !payload.handoff.owner)
    )
      return null;
    return {
      botId: payload.botId,
      actorId: payload.actorId,
      runId: payload.runId,
      ...(typeof payload.threadId === "string" && payload.threadId
        ? { threadId: payload.threadId }
        : {}),
      /*
       * A depth that is not a whole number at least zero is not a depth. Read as zero rather than
       * refused, because the assertion's signature has already been checked: this is a field that
       * predates the handoff feature being absent, not a caller lying, and the cap that consumes it
       * refuses on the way out anyway.
       */
      depth:
        typeof payload.depth === "number" &&
        Number.isInteger(payload.depth) &&
        payload.depth >= 0
          ? payload.depth
          : 0,
      // Read as a person on anything unclear, for the reason depth reads as zero: an assertion
      // minted before this existed carries none, and a person is what those runs were.
      initiator: readInitiator(payload.initiator),
      ...(payload.handoff ? { handoff: payload.handoff } : {}),
      ...(typeof payload.endsWithAccount === "string" && payload.endsWithAccount
        ? { endsWithAccount: payload.endsWithAccount }
        : {}),
      ...(typeof payload.acceptedAt === "number"
        ? { acceptedAt: payload.acceptedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

/** When an assertion was minted. For one `readRunAssertion` has just read. */
export function mintedAt(signed: unknown, encryptionKey: string): number {
  const value = verify(String(signed), encryptionKey, RUN_LABEL) ?? "";
  const { exp } = JSON.parse(
    Buffer.from(value, "base64url").toString("utf8"),
  ) as SignedRun;
  return exp - RUN_TTL_MS;
}

/**
 * The initiator a signed payload carries, narrowed back to the union.
 *
 * A kind that is not one this deployment writes is read as a person rather than kept, so a field
 * from a future version cannot arrive as a string the Audit screen has no branch for.
 */
/** A person's run asked in a chat app's group keeps that mark, so its callbacks never read memory. */
function readPerson(value: object): AuditInitiator {
  return (value as { audience?: unknown }).audience === "im_group"
    ? { kind: "person", audience: "im_group" }
    : { kind: "person" };
}

function readInitiator(value: unknown): AuditInitiator {
  if (!value || typeof value !== "object") return PERSON_INITIATOR;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "person") return readPerson(value);
  if (kind === "deployment") return { kind };
  if (
    kind !== "routine" &&
    kind !== "handoff" &&
    kind !== "responsibility" &&
    kind !== "memory"
  )
    return PERSON_INITIATOR;
  const id = (value as { id?: unknown }).id;
  if (typeof id !== "string" || !id) return PERSON_INITIATOR;
  if (kind === "handoff") {
    const origin = readOrigin((value as { origin?: unknown }).origin);
    return origin ? { kind, id, origin } : { kind, id };
  }
  // A goal on trial stays one: dropping the mark here would let its callbacks write.
  if (
    kind === "responsibility" &&
    (value as { trial?: unknown }).trial === true
  )
    return { kind, id, trial: true };
  return { kind, id };
}

/**
 * Where a hop's run started, read STRICTLY.
 *
 * `readInitiator` turns anything it cannot read into a person, which is right for the Audit screen
 * and wrong here: an origin decides whether outside input is steering a run, and "unreadable" read as
 * "a person" would hide exactly that. Unreadable is `undefined`, and a hop with no origin is refused
 * wherever one is needed.
 */
export function readOrigin(value: unknown): AuditInitiator | undefined {
  if (!value || typeof value !== "object") return undefined;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "person") return readPerson(value);
  if (kind === "deployment") return { kind };
  if (kind !== "routine" && kind !== "responsibility" && kind !== "memory")
    return undefined;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" && id ? { kind, id } : undefined;
}

/**
 * The Bot a callback token was issued to, as the token lookup answers it.
 *
 * `tenantId` is the stamp on that Bot's profile: a person's tenant for a private Bot, `team` for a
 * published or public one, `system` for the catalogue. Absent where the caller authenticated with
 * the deployment-wide token, which names no Bot of its own.
 */
export type CallbackTokenHolder = { id: string; tenantId?: string };

export type CallVerdict =
  | {
      ok: true;
      botId: string;
      actorId: string;
      initiator?: AuditInitiator;
      run: RunAssertion;
      /** The token holder's stamp, when a Bot's own token proved the call; see {@link callbackFrameFor}. */
      botTenant?: string;
      /** When this deployment signed the run. */
      signedAt: number;
    }
  | { ok: false; status: 401 | 403; reason: string };

/**
 * What a framework Bot asks to run, parsed out of the request body.
 *
 * The route used to check `if (!body?.name)` and then call `body.name.replace`, so a
 * non-string name (`123`, `{}`, `["mcp__x"]`) passed the truthiness guard and threw
 * `TypeError: body.name.replace is not a function` inside the `try`, which the catch
 * answered as a 200 tool refusal with the marker text. A caller error looked like a tool
 * saying no, with no audit row and no 400. `args` had the same shape problem: anything
 * non-null (`"str"`, `42`, `[]`) flowed straight into `callTool` as a `Record`.
 *
 * Parsed here, pure and unit-tested, so the route answers 400 before auth output or the
 * store ever sees the values. The `mcp__server__tool` to `server/tool` mapping lives here
 * too, so the route never calls a string method on untrusted input again.
 */
export type AgentToolCallInput = {
  /** The store-shaped tool ref, with the `mcp__` prefix mapped. */
  ref: string;
  /** The tool arguments, defaulting to `{}` when absent. */
  args: Record<string, unknown>;
};

export function parseAgentToolCallInput(
  body: unknown,
): { ok: true; value: AgentToolCallInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "A tool is required." };
  }
  const name = (body as { name?: unknown }).name;
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, error: "A tool is required." };
  }
  const rawArgs = (body as { args?: unknown }).args;
  if (rawArgs === undefined) {
    return {
      ok: true,
      value: {
        ref: name
          .trim()
          .replace(/^mcp__/, "")
          .replace("__", "/"),
        args: {},
      },
    };
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, error: "Tool arguments must be an object." };
  }
  return {
    ok: true,
    value: {
      ref: name
        .trim()
        .replace(/^mcp__/, "")
        .replace("__", "/"),
      args: rawArgs as Record<string, unknown>,
    },
  };
}

/**
 * May this call proceed, and as whom?
 *
 * Pure, and separate from the route, because this is the whole of the security decision and it should
 * be readable and testable without standing up an app. The route's job is to turn the verdict into a
 * response.
 *
 * Two credentials, checked against each other:
 * the token says which agent is calling, the assertion says which Bot and person the run is for, and
 * an agent may only act as the Bot its token was issued for. Everything unclear is a refusal.
 */
export async function authoriseAgentCall(options: {
  /** The `x-xiongbao-agent-token` header, as presented. */
  presented: string;
  /** The `run` field from the body, as presented. */
  run: unknown;
  /** The deployment key the assertion was signed with. */
  encryptionKey: string;
  /**
   * The deployment-wide token, still accepted for the Bots that ship in the box.
   *
   * It authenticates only. The Bot and the actor still come from the assertion, so it cannot be used
   * to spend another Bot's grants or to write somebody else's name into the trail. Empty disables it.
   */
  legacyToken?: string;
  /** Which agent holds a token hash, if any, and its profile's stamp. */
  lookup: (hash: string) => Promise<CallbackTokenHolder | null>;
  /**
   * Whether a person has had access without a break since then. When somebody's access is taken away
   * their runs end with it, and an agent on another server may be the last to hear.
   */
  accessHeldSince?: (personId: string, at: number) => Promise<boolean>;
  now?: number;
}): Promise<CallVerdict> {
  const { presented, run, encryptionKey, legacyToken, lookup, now } = options;

  if (!presented) return { ok: false, status: 401, reason: "Not authorised." };

  const assertion = readRunAssertion(run, encryptionKey, now);
  /*
   * Refused without saying which half was wrong.
   *
   * A caller learning that its token was accepted but its assertion was stale has learned that its
   * token is good, which is the useful half of a guess.
   */
  if (!assertion) return { ok: false, status: 401, reason: "Not authorised." };

  const caller: CallbackTokenHolder | null = looksLikeCallbackToken(presented)
    ? await lookup(hashCallbackToken(presented))
    : legacyToken && sameToken(presented, legacyToken)
      ? { id: assertion.botId }
      : null;

  if (!caller) return { ok: false, status: 401, reason: "Not authorised." };

  /*
   * An agent may only act as the Bot it was issued for.
   *
   * Without this, an assertion seen once could be replayed by any other credentialled agent to borrow
   * that Bot's grants. The token says who is calling; this says they may not be somebody else.
   */
  if (caller.id !== assertion.botId) {
    return {
      ok: false,
      status: 403,
      reason: "That token is not for this Bot.",
    };
  }

  // As good as expired, and answered the same. Not known is not held: nothing runs on a guess.
  let held: boolean | undefined;
  try {
    held = await options.accessHeldSince?.(
      assertion.actorId,
      assertion.acceptedAt ?? mintedAt(run, encryptionKey),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "agent-call-access-unread",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    held = false;
  }
  if (held === false)
    return { ok: false, status: 401, reason: "Not authorised." };

  return {
    ok: true,
    botId: assertion.botId,
    actorId: assertion.actorId,
    initiator: assertion.initiator,
    run: assertion,
    ...(caller.tenantId !== undefined ? { botTenant: caller.tenantId } : {}),
    signedAt: mintedAt(run, encryptionKey),
  };
}

/**
 * The tenant frame an authorised callback runs its call in, or null for a refusal (G01-E PCB).
 *
 * Pure, beside {@link authoriseAgentCall}, because it is the second half of the same decision: the
 * token said which Bot, the assertion said which person, and this says whose frame the grants are
 * read in and the trail is written to.
 *
 *   - The person the signed run names must be a person. A run naming nobody (`system`, `platform`,
 *     `team`, empty) is refused rather than run as the platform or as `system`.
 *   - A person's private Bot runs in that person's tenant, which is its stamp, and only for that
 *     person: a run for anybody else on somebody's private Bot is refused, never run in either frame.
 *     No signed run can legitimately name anybody else — only the owner's frame sees the Bot to start
 *     one — so the refusal costs no real caller anything.
 *   - A `team` Bot runs in the frame of the person asking. `team` is a stamp, never a frame, and the
 *     owner's frame is not the asker's to borrow: an in-process turn for a teammate runs this same
 *     `callTool` in the teammate's own frame (`loadToolsForActor`), where `team_read` shows the Bot's
 *     `team` grants only while the Bot is visible to them, and the trail row is theirs.
 *   - A catalogue Bot (`system`), and a caller holding the deployment-wide token (no stamp at all),
 *     run in the asker's frame, as they always have.
 */
export function callbackFrameFor(verdict: {
  actorId: string;
  botTenant?: string;
}): string | null {
  if (!isPersonTenant(verdict.actorId)) return null;
  const stamp = verdict.botTenant;
  if (isPersonTenant(stamp)) return stamp === verdict.actorId ? stamp : null;
  // `team`, the catalogue's `system`, or no stamp at all: the asker's own frame.
  return verdict.actorId;
}

/**
 * The assertion stored with an approved action, read for carrying that action out.
 *
 * The signature is checked; the expiry is not. The expiry bounds how long a live run may call back,
 * but an approval is answered when the person gets to it, usually long after ten minutes, and the
 * approval is what authorises the action now. Read with the live expiry, a hand-off approved late
 * lost its depth and hand-off claim and restarted the Bot-to-Bot chain at depth zero.
 */
export function readApprovedRunAssertion(
  signed: unknown,
  encryptionKey: string,
): RunAssertion | null {
  return readRunAssertion(signed, encryptionKey, Date.now(), {
    ignoreExpiry: true,
  });
}
