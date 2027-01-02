import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ALREADY_WAITING,
  DECLINED_BY_PERSON,
  HANDLED_BY_PERSON,
  NOT_DONE,
  notCarriedOut,
  notDoneOnRecheck,
  OUTCOME_UNKNOWN,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { desktopActionWordsOf } from "../../../shared/desktop-control";
import { PERSON_INITIATOR } from "../audit";
import { CONSENT_DUE_MESSAGE, consentDue } from "../legal/gate";
import { entryCardRefOf } from "../tasks/turn-cards";
import { currentTenant } from "../tenant/context";
import { type ActionBecame, actionBecame } from "./action-became";
import {
  DESKTOP_SESSION_TOOL,
  desktopActionFloor,
  desktopCard,
  desktopFloor,
} from "./desktop-policy";
import {
  ApprovalFreshError,
  createApprovalFreshCoordinator,
} from "./fresh-producer";
import {
  applicableRules,
  DEFAULT_SENSITIVE_PATHS,
  decideAction,
  effectiveHostCommandPolicy,
  type ReviewModel,
  refusedOutright,
  ruleMatches,
  toolDisabled,
} from "./policy";
import type { ApprovalQuestions } from "./questions";
import { REOPENED_REASON, wasReopened } from "./reopen";
import {
  APPROVAL_DECISIONS,
  type ApprovalAction,
  ApprovalAlreadyAnsweredError,
  type ApprovalCandidate,
  type ApprovalContinuation,
  type ApprovalConversationGrant,
  type ApprovalDecision,
  ApprovalForbiddenError,
  type ApprovalFreshProducerPort,
  ApprovalNotFoundError,
  type ApprovalPermit,
  type ApprovalPolicyOutcome,
  type ApprovalPreferences,
  type ApprovalRecord,
  type ApprovalRecoveryContext,
  type ApprovalRecoveryOutcome,
  type ApprovalRecoveryPort,
  ApprovalRefusedError,
  type ApprovalRule,
  type ApprovalRuleAuthoring,
  type ApprovalRuleInput,
  type ApprovalStore,
  type ApprovalTeamSettings,
  type ApprovalVia,
  approvalAction,
  approvalArgsPreview,
  approvalPreview,
  currentApprovalContext,
  EMPLOYEE_TOOL_BEHAVIOUR,
  type EmployeeSecuritySettings,
  type EmployeeToolMode,
  type HostCommandPolicy,
  isAcpAction,
  parseApprovalContinuation,
  validateApprovalRecoveryContext,
  withApprovalContext,
} from "./types";

// The sentences a Bot is told about a step it did not carry out live with their person-facing
// versions (shared/approval-outcomes.ts), so the app translates exactly what is sent here.
export {
  ALREADY_WAITING,
  DECLINED_BY_PERSON,
  HANDLED_BY_PERSON,
  OUTCOME_UNKNOWN,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
};
/** Why a change in a check-in task waits for the person, on its card where they decide it. */
export const TASK_ASKS =
  "Tasks started from a check-in ask before every change.";
/** What a step is refused with when the person's account is disabled, or was since the step's work began. */
export const ACCESS_WAS_GONE =
  "账号停用了，或者在这件活开始以后停用过，这一步没有执行。还需要的话，请重新交代。";

/** Snapshot ids and element refs change on every page read; the action they point at does not. */
const VOLATILE = new Set(["snapshotId", "ref", "toolCallId", "signal"]);
function stable(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((entry) => stable(entry, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !VOLATILE.has(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, stable(entry, depth + 1)]),
  );
}
export function equivalenceOf(candidate: ApprovalCandidate): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        candidate.actorId,
        candidate.botId,
        candidate.toolRef,
        candidate.effect,
        candidate.scope,
        // Both: a connector, host or hand-off target names the tool, not the call, so the target
        // alone made every later call to that tool "the same" as one the person declined.
        stable(candidate.target),
        stable(candidate.args),
        // 哪个邮箱：拒绝了从一个账号发出的邮件，不代表另一个账号也被拒绝。
        ...(candidate.account ? [candidate.account] : []),
      ]),
    )
    .digest("hex");
}
/** The call a verdict is about, for the trail, so its request pairs with it (see `recordDecision`). */
const callOf = (continuation: ApprovalContinuation | undefined) =>
  continuation?.runId && continuation.toolCallId
    ? {
        call: {
          runId: continuation.runId,
          toolCallId: continuation.toolCallId,
        },
      }
    : {};
const userTurnsOf = (continuation: ApprovalContinuation | undefined) =>
  (continuation?.messages ?? []).filter((message) => message.role === "user")
    .length;

/**
 * What the Bot is told when an approved action was started and the process running it stopped
 * before its result was saved (结果不明). It is never run a second time. The sentence itself now
 * lives with its person-facing version in shared/approval-outcomes.ts.
 */
export const APPROVAL_OUTCOME_UNKNOWN = OUTCOME_UNKNOWN;
/** The approved action, as its approval bound it: which tool, with which arguments, on what. */
export type ApprovedActionBinding = {
  toolRef: string;
  args: unknown;
  target: unknown;
  /** The paired computer it was allowed on, in device mode (`ApprovalCandidate.machine`). */
  machine?: string;
  /**
   * The device's reasons the card named, kept with the request (`policy.deviceReasons`, final review
   * round 4): what a desktop write approved is sent with, and nothing else. Not part of the action.
   */
  deviceReasons?: string[];
};
/** The device's reasons a request kept with its card (round 4), or none. */
const deviceReasonsOf = (action: ApprovalAction): string[] | undefined => {
  const kept = action.policy?.deviceReasons;
  if (!Array.isArray(kept)) return undefined;
  const reasons = kept.filter(
    (reason): reason is string => typeof reason === "string" && reason !== "",
  );
  return reasons.length > 0 ? reasons : undefined;
};
const bindingOf = (action: ApprovalAction): ApprovedActionBinding => {
  const deviceReasons = deviceReasonsOf(action);
  return {
    toolRef: action.toolRef,
    args: action.args,
    target: action.target,
    ...(action.machine ? { machine: action.machine } : {}),
    ...(deviceReasons ? { deviceReasons } : {}),
  };
};
const executionAuthority = new AsyncLocalStorage<{
  approvalId: string;
  digest: string;
  owner: string;
  bound: ApprovedActionBinding;
}>();
const validationProbe = new AsyncLocalStorage<{
  action?: ApprovalAction;
  bound?: ApprovedActionBinding;
}>();
/** When the person answered the request `resume` is carrying out, and what its card promised. */
export type ApprovedDecision = {
  decidedAt: Date;
  /** The card said that approving starts a stopped desktop session again (`policy.reopensSession`). */
  reopensSession: boolean;
};
const approvedDecision = new AsyncLocalStorage<ApprovedDecision | undefined>();
/**
 * The person's answer behind the approved action this call is the re-check or the run of, from the
 * saved request: when it was given and what its card said. Undefined anywhere else, and for a
 * request with no time of decision.
 */
export const approvedDecisionUnderway = (): ApprovedDecision | undefined =>
  approvedActionUnderway() ? approvedDecision.getStore() : undefined;
const decisionOf = (request: ApprovalRecord): ApprovedDecision | undefined =>
  request.decidedAt
    ? {
        decidedAt: new Date(request.decidedAt),
        reopensSession: request.action.policy?.reopensSession === true,
      }
    : undefined;
/**
 * Whether this call is an approved action's re-check, which only asks the gate what it would decide.
 * Anything with a side effect of its own (spending a one-time consent) must wait for the real run.
 */
export const isApprovalRecheck = () => validationProbe.getStore() !== undefined;
/**
 * Run `work` as if no re-check were under way. A re-check (`validateReentry`) takes the FIRST action the
 * gate is asked about as the one the person approved, so anything a tool does before its governed action
 * that goes through the gate too (a file read to check what it is about to commit) would be taken for it
 * and never match. Only for a read whose answer the tool's own command depends on, which is then the same
 * in the re-check as it was in the call that asked.
 */
export const outsideRecheck = <T>(work: () => T): T =>
  validationProbe.exit(work);
/**
 * The approved action this call is the re-check or the run of (`validateReentry`, `resume`), as its
 * approval bound it, or undefined anywhere else. For a call whose own view of its target is kept by
 * one replica for a while (a desktop control, plan Task 22): an approval answered after that view is
 * gone can be carried out on the target the person approved, and the gate still compares the whole
 * action, so a target that reads differently now is not carried out.
 */
export function approvedActionUnderway(): ApprovedActionBinding | undefined {
  return (
    executionAuthority.getStore()?.bound ?? validationProbe.getStore()?.bound
  );
}

/**
 * Whether this call is the approved action itself, being carried out by `resume`: the one place the
 * gate lets an action through with no permit although the person approved it (it was decided when
 * they answered, and is never asked again). The same match the gate makes: this person, and exactly
 * the action approved. A caller that has to know whether the person agreed to this very step (opening
 * a desktop session, plan Task 16) asks this as well as whether the gate handed it a permit.
 */
export function isApprovedExecution(candidate: ApprovalCandidate): boolean {
  const authority = executionAuthority.getStore();
  if (!authority) return false;
  try {
    const approved = approvalAction(candidate);
    return (
      authority.owner === approved.actorId &&
      authority.digest === approved.actionDigest
    );
  } catch {
    return false;
  }
}
const askingNobody = new AsyncLocalStorage<true>();
/** What a call made inside {@link withoutAsking} is told when the rules would have asked about it. */
export const NOT_ASKED =
  "这一步只在不用审批时执行，按现在的规则它要审批或被禁止，没有执行。";
/**
 * Run `work` so that the gate never opens a request inside it: an action the rules let through runs,
 * and one they would ask about (or hand off) is refused with {@link NOT_ASKED} instead of asking. For
 * a step the server takes on its own, after the fact (re-running a delivery's checks), which must
 * never put a card in front of the person.
 */
export const withoutAsking = <T>(work: () => Promise<T>): Promise<T> =>
  askingNobody.run(true, work);
/** How a step run without asking answers when its tool throws (`toolkit/src/headless-tools.ts`). */
const failedStep = (error: unknown, reason: string) =>
  JSON.stringify({
    ok: false,
    error: reason,
    ...((error as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true
      ? { outcomeUnknown: true }
      : {}),
  });

class ApprovalValidated extends HeadlessToolSuspension {
  constructor() {
    super("The action was checked before execution.", {
      kind: "approval_validation",
    });
  }
}
export type ApprovalResumeDependencies = {
  /**
   * Whether the deployment still lets this Bot run for this person (Use Bots, the model allowlist).
   * Asked before anything else, so a refused action is never carried out, and final: the Bot cannot
   * answer the result either, so the request ends with the refusal saved and no continuation.
   * Asked again once the action has run, so it is told what became of the action: whoever reads the
   * refusal must not be sent to do a second time what was done. `decidedAt` is when the person decided:
   * what they took back since then is refused as well.
   */
  refusal?(
    action: ApprovalAction,
    became: ActionBecame,
    decidedAt: Date | null,
  ): Promise<string | null>;
  /**
   * Resolve the target again and recheck current policy/grants; never trust approval as authority.
   * `askedAt` is when the request was made, which is what the person's answer is about; `decidedAt` is when
   * they answered.
   */
  validate(
    action: ApprovalAction,
    askedAt: Date,
    decidedAt: Date | null,
  ): Promise<ApprovalAction>;
  execute(action: ApprovalAction): Promise<unknown>;
  /** Persist this deterministic tool result and resume its canonical conversation. */
  continue(input: {
    approvalId: string;
    messageId: string;
    continuation: ApprovalContinuation;
    result: { content: string; error?: string };
  }): Promise<void>;
};
export class ApprovalRecoveryBlockedError extends Error {
  constructor() {
    super("approval_recovery_blocked");
    this.name = "ApprovalRecoveryBlockedError";
  }
}
export class ApprovalRecoveryUnknownError extends Error {
  constructor() {
    super("approval_recovery_unknown");
    this.name = "ApprovalRecoveryUnknownError";
  }
}
export class ApprovalRecoveryBusyError extends Error {
  constructor() {
    super("approval_recovery_busy");
    this.name = "ApprovalRecoveryBusyError";
  }
}
export type ApprovalService = ReturnType<typeof createApprovalService>;

export function createApprovalService(
  store: ApprovalStore,
  questions?: ApprovalQuestions,
  frontend?: (
    ownerUserId: string,
    botId: string,
    snapshot: ApprovalContinuation,
  ) => Promise<unknown>,
  options: {
    /** The deployment's configured model, for auto-review and pre-approval checks. */
    review?: ReviewModel;
    continuationRecovery?: ApprovalRecoveryPort;
    freshProducer?: ApprovalFreshProducerPort;
    /**
     * `database`: the server settles an approved action itself, on the approval row, when neither
     * Root-attested port above is supplied. Internal composition only (index.ts); no request or
     * configuration value maps to it, and with either port present that port's path is used instead.
     *
     * The row is the fence. `consume` claims the run (approved → consumed, result still SQL NULL,
     * under a row lock), so at most one process ever carries the action out; `saveResult` is a
     * compare-and-set on the NULL result, so exactly one answer is kept and only the process that
     * saved it continues the conversation; `finish` comes last. A row found consumed with no result
     * is never run again: it is answered "outcome unknown".
     */
    settlement?: "database";
    /**
     * Whose an external employee's approval is to answer (agents/acp/permissions.ts
     * `createAcpApprovalHirer`), read in the decider's own frame: undefined for any other approval
     * (or one the decider cannot see, which the store then answers 404), the hirer, or null for
     * nobody.
     */
    externalAgentHirer?: (
      approvalId: string,
      deciderId: string,
    ) => Promise<string | null | undefined>;
    /**
     * Asked before a decision is saved, in the decider's own request; throwing an
     * ApprovalRefusedError leaves the request pending. It runs before the save because the resume
     * sweep may carry the decision out the moment it is saved.
     */
    beforeDecision?: (
      ownerUserId: string,
      approvalId: string,
      decision: ApprovalDecision,
    ) => Promise<void>;
    /**
     * Whether this person's access is gone, or was since the work running here began (`accessLost`,
     * tenant/access.ts): then they decide nothing, and no rule of theirs lets that work do anything.
     */
    accessRevokedOf?: (userId: string) => Promise<boolean>;
  } = {},
) {
  const fresh = options.freshProducer
    ? createApprovalFreshCoordinator(store, options.freshProducer)
    : undefined;
  // Decided once, here: a resume never reads an option, so a blocked retry touches nothing.
  const databaseSettled =
    options.settlement === "database" &&
    !fresh &&
    !options.continuationRecovery;
  /**
   * The row this frame reads must be the owner's own, stamped with the frame's tenant, and bound to
   * the run and call it was opened for (G01). Anything else is never run and never answered.
   */
  async function assertDatabaseBinding(request: ApprovalRecord, owner: string) {
    if (!store.getRecoveryContext) throw new ApprovalRecoveryBlockedError();
    try {
      const context = await store.getRecoveryContext(owner, request.id);
      validateApprovalRecoveryContext(
        context,
        owner,
        request.id,
        currentTenant(),
      );
      if (!isDeepStrictEqual(context.request.action, request.action))
        throw new ApprovalRecoveryBlockedError();
    } catch (error) {
      if (error instanceof ApprovalNotFoundError) throw error;
      throw new ApprovalRecoveryBlockedError();
    }
  }
  /** The saved answer goes back to the conversation that asked, then the request is closed. */
  async function publishDatabase(
    request: ApprovalRecord,
    owner: string,
    result: NonNullable<ApprovalRecord["result"]>,
    dependencies: Pick<ApprovalResumeDependencies, "continue" | "refusal">,
  ) {
    // A Bot the deployment no longer lets run is not continued, even with an answer saved earlier.
    const refused = dependencies.refusal
      ? await dependencies.refusal(
          request.action,
          actionBecame({ ...request, result }),
          request.decidedAt,
        )
      : null;
    const continuation = request.action.continuation;
    if (!refused && continuation)
      await dependencies.continue({
        approvalId: request.id,
        messageId: `approval:${request.id}`,
        continuation,
        result,
      });
    await store.finish(owner, request.id);
  }
  async function freshOperation<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ApprovalFreshError && error.kind === "blocked")
        throw new ApprovalRecoveryBlockedError();
      throw new ApprovalRecoveryUnknownError();
    }
  }
  async function recoverSaved(
    request: ApprovalRecord,
    owner: string,
    mode: "resume" | "abandon",
  ): Promise<void> {
    if (
      !options.continuationRecovery ||
      !store.getRecoveryContext ||
      !request.result
    )
      throw new ApprovalRecoveryBlockedError();
    let context: ApprovalRecoveryContext;
    try {
      context = await store.getRecoveryContext(owner, request.id);
      validateApprovalRecoveryContext(
        context,
        owner,
        request.id,
        currentTenant(),
      );
      if (
        !context.request.result ||
        !isDeepStrictEqual(context.request.result, request.result)
      )
        throw new ApprovalRecoveryBlockedError();
    } catch (error) {
      if (error instanceof ApprovalNotFoundError) throw error;
      throw new ApprovalRecoveryBlockedError();
    }
    let outcome: ApprovalRecoveryOutcome;
    try {
      outcome = await options.continuationRecovery.recover({
        context,
        mode,
        result: context.request.result,
      });
    } catch {
      throw new ApprovalRecoveryUnknownError();
    }
    if (outcome.kind === "busy") throw new ApprovalRecoveryBusyError();
    if (outcome.kind === "blocked") throw new ApprovalRecoveryBlockedError();
    if (outcome.kind !== "completed") throw new ApprovalRecoveryUnknownError();
    // The trusted protocol port committed receipt + approval.finish atomically.
    // Never call ordinary store.finish a second time here.
  }
  /** Told of every decision once it is saved (`onDecided`). */
  const decisionListeners = new Set<
    (request: ApprovalRecord, decision: ApprovalDecision) => void
  >();
  /**
   * A personal "allow" rule closes the requests it now covers that were only waiting on the person's
   * default or their own rules. Safety hand-offs, team rules and auto-review stops are left alone.
   */
  async function withdrawAllowed(ownerUserId: string, rule: ApprovalRule) {
    if (rule.behaviour !== "allow" || !store.policy) return;
    await store.policy.withdrawPending(
      ownerUserId,
      WITHDRAWN_RULE_ALLOWS,
      (action) =>
        (!action.policy ||
          action.policy.source === "default" ||
          action.policy.source === "personal_rule") &&
        ruleMatches(rule, action),
    );
  }
  /** Safety, rules, auto-review and the person's default, settled once per action and audited. */
  async function evaluate(
    candidate: ApprovalCandidate,
  ): Promise<ApprovalPolicyOutcome | undefined> {
    const policy = store.policy;
    if (!policy) return undefined;
    const { outcome, continuation } = await outcomeOf(candidate, policy, true);
    // An unremarkable read is not a verdict anybody asked for; everything else is on the trail.
    if (
      outcome.review ||
      outcome.behaviour !== "allow" ||
      outcome.source !== "default"
    )
      await policy.recordDecision({
        ownerUserId: candidate.actorId,
        botId: candidate.botId,
        toolRef: candidate.toolRef,
        effect: candidate.effect,
        scope: candidate.scope,
        outcome,
        target: candidate.target,
        ...(continuation?.initiator
          ? { initiator: continuation.initiator }
          : {}),
        ...callOf(continuation),
      });
    return outcome;
  }
  /**
   * What the rules decide about this action, read only. `withReviewer` false leaves the reviewer model
   * out: an action that needs reviewing then fails closed (asks) without a call to any model.
   */
  async function outcomeOf(
    candidate: ApprovalCandidate,
    policy: NonNullable<ApprovalStore["policy"]>,
    withReviewer: boolean,
  ) {
    /*
     * The Bot owner's side is read in the owner's frame whoever acts (SEC1 D9). A failure to read it
     * is not "no owner rules": it throws, and the action is not carried out (fail closed).
     */
    const [preferences, team, teamRules, personal, employee, guidance] =
      await Promise.all([
        policy.preferences(candidate.actorId),
        policy.teamSettings(),
        policy.teamRules(),
        store.rules(candidate.actorId),
        policy.employee?.(candidate.botId),
        // The admin's guidance for auto-review, which the reviewer reads below the built-in rules.
        policy.reviewerGuidance?.() ?? null,
      ]);
    const continuation = candidate.continuation ?? currentApprovalContext();
    // Only this conversation's answers: one given in another conversation never reaches this one.
    const conversation =
      continuation?.threadId && policy.conversationGrants
        ? await policy.conversationGrants(
            candidate.actorId,
            continuation.threadId,
          )
        : [];
    const outcome = await decideAction({
      candidate,
      messages: continuation?.messages,
      team: teamRules,
      personal,
      // The owner's own rules are already their personal rules when the owner is the one acting.
      ...(employee?.ownerUserId && employee.ownerUserId !== candidate.actorId
        ? { owner: employee.rules }
        : {}),
      conversation,
      actionKinds: team.actionKinds,
      customRulesEnabled: team.customRulesEnabled,
      autoReview: preferences.autoReview || team.enforceAutoReview,
      askBeforeChanges: preferences.enabled,
      ...(options.review && withReviewer ? { model: options.review } : {}),
      ...(employee ? { security: employee.security } : {}),
      enforceDangerousCommands: team.enforceDangerousCommands,
      hostCommandsCap: team.hostCommandsCap,
      desktopActionWords: team.desktopActionWords ?? undefined,
      ...(guidance ? { guidance } : {}),
    });
    return { outcome, continuation };
  }
  return {
    store,
    /**
     * The reviewer model the gate asks, so a replay of auto-review over past requests asks the very
     * same one (./reviewer-guidance.ts). Absent where none is configured, and then the gate fails closed.
     */
    reviewer: options.review,
    async frontendAction(ownerUserId: string, botId: string, input: unknown) {
      if (!frontend)
        throw new ApprovalRefusedError(
          "Computer approvals are unavailable in this deployment.",
        );
      const snapshot = parseApprovalContinuation(input);
      snapshot.initiator = PERSON_INITIATOR;
      /*
       * The card a request carries on is the server's to know (`approvalAction` reads the asking turn's),
       * never the browser's: a key named here would hang the resume on any card and skip its charge.
       */
      delete snapshot.cardRef;
      /*
       * Nor a run of the server's own: a browser's request is a person's chat turn, which files no card
       * under another key. A run id that names such a turn in flight here (a routine's, a carried-on
       * turn's) is not this conversation's, and would hang the request on that card (审计 F04).
       */
      if (entryCardRefOf(snapshot.runId) !== undefined)
        throw new ApprovalRefusedError(
          "The action does not match an unanswered tool call in this conversation.",
        );
      if (!snapshot.toolName.startsWith("computer_"))
        throw new ApprovalRefusedError(
          "That tool cannot be called through this computer request.",
        );
      const call = snapshot.messages
        .flatMap((message) =>
          message.role === "assistant" ? (message.toolCalls ?? []) : [],
        )
        .find((call) => call.id === snapshot.toolCallId);
      if (
        !call ||
        call.function.name !== snapshot.toolName ||
        !isDeepStrictEqual(
          JSON.parse(call.function.arguments),
          snapshot.args,
        ) ||
        snapshot.messages.some(
          (message) =>
            message.role === "tool" && message.toolCallId === call.id,
        )
      )
        throw new ApprovalRefusedError(
          "The action does not match an unanswered tool call in this conversation.",
        );
      return withApprovalContext(snapshot, () =>
        frontend(ownerUserId, botId, snapshot),
      );
    },
    async validateReentry(
      action: ApprovalAction,
      execute: () => Promise<unknown>,
    ): Promise<ApprovalAction> {
      const continuation = parseApprovalContinuation(action.continuation);
      const probe: { action?: ApprovalAction; bound?: ApprovedActionBinding } =
        { bound: bindingOf(action) };
      try {
        await withApprovalContext(continuation, () =>
          validationProbe.run(probe, execute),
        );
      } catch (error) {
        if (!(error instanceof ApprovalValidated)) throw error;
      }
      if (!probe.action)
        throw new ApprovalRefusedError(
          "That action is no longer available for approval.",
        );
      return probe.action;
    },
    async gate(
      candidate: ApprovalCandidate,
    ): Promise<ApprovalPermit | undefined> {
      const probe = validationProbe.getStore();
      if (probe) {
        probe.action = approvalAction(candidate);
        throw new ApprovalValidated();
      }
      // The approved action itself, being executed by `resume`. Decided already; never re-asked.
      const authority = executionAuthority.getStore();
      if (authority) {
        const approved = approvalAction(candidate);
        if (
          authority.owner === approved.actorId &&
          authority.digest === approved.actionDigest
        )
          return;
      }
      // Before any rule: 「总是允许」 is for what they ask for from now on, not for a turn left over
      // from before their account was disabled.
      if (await options.accessRevokedOf?.(candidate.actorId))
        throw new ApprovalRefusedError(ACCESS_WAS_GONE);
      /*
       * The person's own earlier answer in this conversation comes first, before any policy that
       * might now allow the action: a declined action and its equivalents are not tried again until
       * the person has spoken since, and an action already waiting is not asked about twice.
       */
      const policy = store.policy;
      const continuation = candidate.continuation ?? currentApprovalContext();
      /*
       * A TASK STARTED FROM A CHECK-IN ASKS BEFORE EVERYTHING BUT A TRUSTED READ, whatever the
       * person's own switch or rules would allow: the work came from something a Bot noticed, not
       * something the person wrote out, so they see each step before it happens. The one thing it
       * does unasked is read an app the person connected with their own account, with a tool a
       * reviewed read list names (`ownConnectionRead`). A tool only labelled a read, by its server or
       * a broker, asks; so does a read chat would run freely (a page, a search on the deployment's
       * key). A stricter answer (a hand-off, a refusal) still stands.
       */
      const inTask =
        continuation?.threadId !== undefined &&
        (await store.asksEveryChange?.(
          candidate.actorId,
          continuation.threadId,
        )) === true;
      const trustedRead = inTask && candidate.ownConnectionRead === true;
      const taskAsks = inTask && !trustedRead;
      const equivalence =
        policy &&
        (candidate.effect !== "read" || taskAsks) &&
        continuation?.threadId
          ? equivalenceOf(candidate)
          : undefined;
      const userTurns = userTurnsOf(continuation);
      if (policy && equivalence && continuation) {
        const prior = await policy.findEquivalent({
          ownerUserId: candidate.actorId,
          threadId: continuation.threadId,
          equivalence,
          excludeToolCallId: continuation.toolCallId,
        });
        if (prior?.status === "pending")
          throw new ApprovalRefusedError(ALREADY_WAITING);
        if (
          prior?.decision === "deny" &&
          (prior.action.userTurns ?? 0) >= userTurns
        ) {
          await policy.recordDecision({
            ownerUserId: candidate.actorId,
            botId: candidate.botId,
            toolRef: candidate.toolRef,
            effect: candidate.effect,
            scope: candidate.scope,
            outcome: {
              behaviour: "deny",
              source: "person_declined",
              reason: DECLINED_BY_PERSON,
            },
            target: candidate.target,
            ...(continuation.initiator
              ? { initiator: continuation.initiator }
              : {}),
            ...callOf(continuation),
          });
          throw new ApprovalRefusedError(DECLINED_BY_PERSON);
        }
      }
      /*
       * A trusted read in a task is judged as the read it is, the way a check-in judges it: the
       * person's and the team's rules about reads still apply, and the switch that asks before
       * changes does not, though chat classifies the tool as a change.
       */
      const evaluated = await evaluate(
        trustedRead ? { ...candidate, effect: "read" } : candidate,
      );
      /*
       * EVERY ASK IN A TASK IS THE TASK'S, whichever layer would have asked anyway. An ask the
       * person's own switch or rule raised would otherwise keep `default` or `personal_rule`, and
       * those are exactly what "Always allow here", turning the switch off and saving an allow rule
       * answer: the card would offer a rule the next task ignores, and the switch or the rule would
       * withdraw what the task is waiting on. Only a stricter answer, a hand-off or a refusal,
       * keeps its own source.
       */
      const decided: ApprovalPolicyOutcome | undefined =
        taskAsks &&
        evaluated?.behaviour !== "hand_off" &&
        evaluated?.behaviour !== "deny"
          ? {
              behaviour: "ask",
              source: "task",
              reason: TASK_ASKS,
              ...(evaluated?.review ? { review: evaluated.review } : {}),
            }
          : evaluated;
      /*
       * A desktop write's card names the device's reasons whichever layer's words it has (a task's
       * replace the floor's), and keeps them with the request: the one place an approved write's
       * `approvedReason` is taken from (final review, round 4).
       */
      const outcome =
        decided && candidate.subject?.desktopWrite
          ? desktopCard(candidate, decided)
          : decided;
      if (outcome) {
        if (outcome.behaviour === "allow") return;
        // Disabled: refused here, after its audit row, with nothing opened and nothing to approve.
        if (outcome.behaviour === "deny")
          throw new ApprovalRefusedError(outcome.reason);
      } else if (
        // No policy to raise the desktop floor: a sensitive (or unconfirmed) window is still asked,
        // and so is a desktop write that reads (the clipboard), which asks every time.
        candidate.effect === "read"
          ? !desktopFloor(candidate) &&
            !(
              candidate.subject?.desktopWrite &&
              desktopActionFloor(candidate, desktopActionWordsOf(undefined))
            )
          : trustedRead || !(await store.enabled(candidate.actorId))
      )
        return;
      // Inside `withoutAsking`: nothing is opened; the step is refused instead.
      if (askingNobody.getStore()) throw new ApprovalRefusedError(NOT_ASKED);
      const { ownConnectionRead: _trust, ...asked } = candidate;
      const action: ApprovalAction = {
        ...approvalAction(asked),
        ...(outcome ? { policy: outcome } : {}),
        ...(equivalence ? { equivalence, userTurns } : {}),
      };
      const request = await store.open(action);
      if (request.decision === "handled")
        return { replay: HANDLED_BY_PERSON, complete: async () => undefined };
      if (request.result) {
        if (request.result.error)
          throw new ApprovalAlreadyAnsweredError(request.result.error);
        let replay: unknown;
        try {
          replay = JSON.parse(request.result.content);
        } catch {
          replay = request.result.content;
        }
        return { replay, complete: async () => undefined };
      }
      if (request.status === "denied")
        throw new ApprovalAlreadyAnsweredError(DECLINED_BY_PERSON);
      if (
        request.status === "approved" &&
        (await store.consume(action.actorId, request.id, action.actionDigest))
      ) {
        // What the approved request's own card named (round 4): never this call's view of it.
        const deviceReasons = deviceReasonsOf(request.action);
        return {
          ...(deviceReasons ? { deviceReasons } : {}),
          ...(request.decidedAt
            ? { decidedAt: new Date(request.decidedAt) }
            : {}),
          complete: async (output) => {
            const content =
              typeof output === "string" ? output : JSON.stringify(output);
            if (content === undefined)
              throw new ApprovalRefusedError(
                "The approved action returned no result.",
              );
            await store.saveResult(action.actorId, request.id, { content });
            await store.finish(action.actorId, request.id);
          },
        };
      }
      if (request.status !== "pending")
        throw new ApprovalAlreadyAnsweredError(
          "This approval has already been used or revoked. The action was not repeated.",
        );
      const handOff = request.action.policy?.behaviour === "hand_off";
      throw new HeadlessToolSuspension(
        handOff
          ? `This needs you: ${request.action.policy?.reason} Do it yourself, then mark it done on the Bot's page in the app.`
          : "This action is waiting for your approval.",
        {
          kind: "approval",
          approvalId: request.id,
          requestId: request.id,
          ...(handOff ? { handoff: true } : {}),
          continuation: action.continuation,
        },
      );
    },
    /**
     * Whether `gate` would let this action through right now without asking anybody, read only: the
     * same inputs and order as the gate (an approved action's re-check or run, a task that asks before
     * every change, the person's earlier answer in this conversation, then `decideAction`), but it
     * opens no request, asks nobody, records no decision and calls no reviewer model. An action that
     * would need reviewing answers false, as does anything but a plain allow.
     */
    async wouldAllow(candidate: ApprovalCandidate): Promise<boolean> {
      if (validationProbe.getStore() || executionAuthority.getStore())
        return false;
      if (await options.accessRevokedOf?.(candidate.actorId)) return false;
      const policy = store.policy;
      const continuation = candidate.continuation ?? currentApprovalContext();
      const inTask =
        continuation?.threadId !== undefined &&
        (await store.asksEveryChange?.(
          candidate.actorId,
          continuation.threadId,
        )) === true;
      const trustedRead = inTask && candidate.ownConnectionRead === true;
      if (inTask && !trustedRead) return false;
      if (policy && candidate.effect !== "read" && continuation?.threadId) {
        const prior = await policy.findEquivalent({
          ownerUserId: candidate.actorId,
          threadId: continuation.threadId,
          equivalence: equivalenceOf(candidate),
          excludeToolCallId: continuation.toolCallId,
        });
        if (prior?.status === "pending") return false;
        if (
          prior?.decision === "deny" &&
          (prior.action.userTurns ?? 0) >= userTurnsOf(continuation)
        )
          return false;
      }
      if (policy) {
        const { outcome } = await outcomeOf(
          trustedRead ? { ...candidate, effect: "read" } : candidate,
          policy,
          false,
        );
        return outcome.behaviour === "allow";
      }
      return candidate.effect === "read"
        ? !desktopFloor(candidate) &&
            !(
              candidate.subject?.desktopWrite &&
              desktopActionFloor(candidate, desktopActionWordsOf(undefined))
            )
        : trustedRead || !(await store.enabled(candidate.actorId));
    },
    /**
     * `via`：本人在哪里决定的（网页 `web`、微信 `wechat`、Slack / Teams 卡片），记进审批的 `decided_via`，
     * 网页上据此显示「已由 某某 在 微信 批准」。必填：新的决定入口不说渠道就编译不过。
     */
    async decide(
      ownerUserId: string,
      id: string,
      decision: ApprovalDecision,
      via: ApprovalVia,
    ) {
      if (!(APPROVAL_DECISIONS as readonly string[]).includes(decision))
        throw new ApprovalRefusedError(
          "Choose allow once, allow for this conversation, always allow, deny, or done.",
        );
      // A page cannot be opened after a ban, but a chat app still brings the answer here (spec J5).
      // The request stays as it was, and is void once they are let back in (`tenant/void-waiting.ts`).
      if (await options.accessRevokedOf?.(ownerUserId))
        throw new ApprovalRefusedError(
          "这个账号的访问权限已被收回，不能处理审批。",
        );
      // The same for somebody who has not agreed to the terms: allowing carries the paid work on.
      if (await consentDue(ownerUserId))
        throw new ApprovalRefusedError(CONSENT_DUE_MESSAGE);
      /*
       * AN EXTERNAL EMPLOYEE'S PERMISSION IS ITS HIRER'S TO GIVE (spec §1, §6): in a group, the
       * member who asked it to work and the group's owner see the card and cannot answer it. Its
       * three answers are allow once, allow for this conversation, and deny.
       */
      const hirer = await options.externalAgentHirer?.(id, ownerUserId);
      if (hirer !== undefined) {
        if (hirer !== ownerUserId) throw new ApprovalForbiddenError();
        if (decision === "allow_always" || decision === "handled")
          throw new ApprovalRefusedError(
            "外部员工的许可只能「批准这一次」「这次对话里都允许」或「拒绝」。",
          );
      }
      await options.beforeDecision?.(ownerUserId, id, decision);
      const decided = await store.decide(ownerUserId, id, decision, via);
      for (const listener of [...decisionListeners]) {
        try {
          listener(decided, decision);
        } catch (error) {
          console.error("approval decision listener failed", error);
        }
      }
      return decided;
    },
    /**
     * Told of every decision, synchronously, once it is saved (the permission bridge of external
     * employees answers the agent from here). Returns the function that stops it.
     */
    onDecided(
      listener: (request: ApprovalRecord, decision: ApprovalDecision) => void,
    ): () => void {
      decisionListeners.add(listener);
      return () => {
        decisionListeners.delete(listener);
      };
    },
    /**
     * Safety, rules, auto-review and the person's default for one action, settled and audited as
     * the gate settles it, with nothing opened (the permission bridge of external employees asks
     * through its own approvals). Undefined where there is no policy store.
     */
    policyOutcome: async (
      candidate: ApprovalCandidate,
    ): Promise<ApprovalPolicyOutcome | undefined> =>
      (await options.accessRevokedOf?.(candidate.actorId))
        ? { behaviour: "deny", source: "safety", reason: ACCESS_WAS_GONE }
        : evaluate(candidate),
    revoke: (ownerUserId: string, id: string) => store.revoke(ownerUserId, id),
    /** Turn off one "Allow for this conversation": the next such call in it asks again. */
    async revokeConversationGrant(ownerUserId: string, id: string) {
      if (!store.policy?.revokeConversationGrant)
        throw new ApprovalRefusedError(
          "Conversation approvals are unavailable here.",
        );
      return store.policy.revokeConversationGrant(ownerUserId, id);
    },
    async answerQuestion(
      ownerUserId: string,
      id: string,
      response: string,
      options?: { inConversation?: boolean; via?: ApprovalVia },
    ) {
      if (!questions)
        throw new ApprovalRefusedError(
          "Questions are unavailable in this deployment.",
        );
      // Left open, so the answer can be given once they have agreed.
      if (await consentDue(ownerUserId))
        throw new ApprovalRefusedError(CONSENT_DUE_MESSAGE);
      return questions.respond(ownerUserId, id, response, options);
    },
    async dismissQuestion(ownerUserId: string, id: string) {
      if (!questions)
        throw new ApprovalRefusedError(
          "Questions are unavailable in this deployment.",
        );
      return questions.dismiss(ownerUserId, id);
    },
    /**
     * One of this person's own requests, in the inbox's shape, or ApprovalNotFoundError. The inbox
     * carries only the newest hundred, and a board card can be parked on an older one: the card has
     * to learn the request's policy (a hand-off is answered 已处理, not 批准) from somewhere.
     */
    async request(ownerUserId: string, id: string) {
      return publicApproval(await store.get(ownerUserId, id));
    },
    async inbox(ownerUserId: string) {
      const requests = await store.list(ownerUserId);
      const policy = store.policy;
      const [preferences, team, teamRules] = policy
        ? await Promise.all([
            policy.preferences(ownerUserId),
            policy.teamSettings(),
            policy.teamRules(),
          ])
        : [undefined, undefined, []];
      return {
        enabled: await store.enabled(ownerUserId),
        requests: requests.map((request) =>
          publicApproval(
            request,
            request.status === "pending" ? undefined : DECIDED_SHOWN_CHARS,
          ),
        ),
        rules: await store.rules(ownerUserId),
        teamRules,
        conversationGrants: (
          (await policy?.allConversationGrants?.(ownerUserId)) ?? []
        ).map(publicGrant),
        ...(preferences && team
          ? {
              preferences,
              team,
              hostCommands: effectiveHostCommandPolicy(
                preferences.hostCommands,
                team.hostCommandsCap,
              ),
            }
          : {}),
        questions: (await questions?.list(ownerUserId)) ?? [],
      };
    },
    /**
     * Which tools to leave out of what the model is offered for this person and Bot (SEC1 D4): those
     * a `deny` disables outright in any layer the gate weighs, the team's, the Bot owner's and the
     * person's own, filtered exactly as the gate filters them. The gate still refuses each of them
     * (the second half of D4), so this only decides what the model is shown. A read that fails
     * throws, as the gate's own would.
     */
    async disabledTools(
      actorId: string,
      botId: string,
    ): Promise<(toolRef: string) => boolean> {
      const policy = store.policy;
      if (!policy) return () => false;
      const [team, teamRules, personal, employee] = await Promise.all([
        policy.teamSettings(),
        policy.teamRules(),
        store.rules(actorId),
        policy.employee?.(botId),
      ]);
      const layers = applicableRules({
        personal,
        ...(employee?.ownerUserId && employee.ownerUserId !== actorId
          ? { owner: employee.rules }
          : {}),
        customRulesEnabled: team.customRulesEnabled,
      });
      const rules = [teamRules, layers.owner, layers.personal];
      return (toolRef) => toolDisabled({ botId, toolRef }, rules);
    },
    /**
     * Why this action would be refused outright, whichever way it turns out to change things: a
     * disabled tool, or the team's host-command cap of `never` (SEC1 D4, D5). Asked before the work of
     * finding out (a local app's tool list starts the app on the machine), so a refused call starts
     * nothing; the gate still decides the action in full afterwards. Undefined: not refused outright.
     */
    async refusal(candidate: ApprovalCandidate): Promise<string | undefined> {
      const policy = store.policy;
      if (!policy) return undefined;
      const [team, teamRules, personal, employee] = await Promise.all([
        policy.teamSettings(),
        policy.teamRules(),
        store.rules(candidate.actorId),
        policy.employee?.(candidate.botId),
      ]);
      let outcome: ApprovalPolicyOutcome | undefined;
      for (const effect of ["read", "write"]) {
        const refused = refusedOutright({
          candidate: { ...candidate, effect },
          team: teamRules,
          personal,
          ...(employee?.ownerUserId &&
          employee.ownerUserId !== candidate.actorId
            ? { owner: employee.rules }
            : {}),
          customRulesEnabled: team.customRulesEnabled,
          hostCommandsCap: team.hostCommandsCap,
        });
        if (!refused) return undefined;
        outcome = refused;
      }
      if (!outcome) return undefined;
      // On the decision log like the gate's own refusal, so a disabled tool is counted either way.
      const continuation = candidate.continuation ?? currentApprovalContext();
      await policy.recordDecision({
        ownerUserId: candidate.actorId,
        botId: candidate.botId,
        toolRef: candidate.toolRef,
        effect: candidate.effect,
        scope: candidate.scope,
        outcome,
        ...(continuation?.initiator
          ? { initiator: continuation.initiator }
          : {}),
      });
      return outcome.reason;
    },
    /**
     * The action words that make a desktop click ask (plan design decision 11): the team's list
     * without blank words, or the default. What the gateway sends the device, so the device checks
     * with the same list the policy decided on.
     */
    async desktopActionWords(): Promise<readonly string[]> {
      const policy = store.policy;
      if (!policy) return desktopActionWordsOf(undefined);
      const team = await policy.teamSettings();
      return desktopActionWordsOf(team.desktopActionWords ?? undefined);
    },
    /** Commands on this person's own computer, after the team cap: the stricter setting applies. */
    async hostCommandPolicy(ownerUserId: string): Promise<HostCommandPolicy> {
      const policy = store.policy;
      if (!policy) return "ask";
      const [preferences, team] = await Promise.all([
        policy.preferences(ownerUserId),
        policy.teamSettings(),
      ]);
      return effectiveHostCommandPolicy(
        preferences.hostCommands,
        team.hostCommandsCap,
      );
    },
    async setPreferences(
      ownerUserId: string,
      input: Partial<ApprovalPreferences>,
    ) {
      if (!store.policy)
        throw new ApprovalRefusedError("Custom rules are unavailable here.");
      if (input.enabled !== undefined)
        await store.setEnabled(ownerUserId, input.enabled);
      const saved = await store.policy.setPreferences(ownerUserId, input);
      // Requests that were only asked because of this switch would otherwise wait for ever.
      if (input.enabled === false)
        await store.policy.withdrawPending(
          ownerUserId,
          WITHDRAWN_APPROVALS_OFF,
          (action) => !action.policy || action.policy.source === "default",
        );
      return saved;
    },
    async createRule(ownerUserId: string, input: ApprovalRuleInput) {
      const policy = store.policy;
      if (!policy)
        throw new ApprovalRefusedError("Custom rules are unavailable here.");
      if (!(await policy.teamSettings()).customRulesEnabled)
        throw new ApprovalRefusedError(
          "Your workspace has switched custom rules off, so personal rules cannot be edited.",
        );
      const rule = await policy.createRule(ownerUserId, input);
      await withdrawAllowed(ownerUserId, rule);
      return rule;
    },
    async updateRule(
      ownerUserId: string,
      id: string,
      input: Partial<ApprovalRuleInput>,
    ) {
      const policy = store.policy;
      if (!policy)
        throw new ApprovalRefusedError("Custom rules are unavailable here.");
      if (!(await policy.teamSettings()).customRulesEnabled)
        throw new ApprovalRefusedError(
          "Your workspace has switched custom rules off, so personal rules cannot be edited.",
        );
      const rule = await policy.updateRule(ownerUserId, id, input);
      await withdrawAllowed(ownerUserId, rule);
      return rule;
    },
    async updateTeamRule(
      by: string,
      id: string,
      input: Partial<ApprovalRuleInput>,
    ) {
      if (!store.policy)
        throw new ApprovalRefusedError("Team rules are unavailable here.");
      return store.policy.updateTeamRule(by, id, input);
    },
    async setTeamSettings(by: string, input: Partial<ApprovalTeamSettings>) {
      if (!store.policy)
        throw new ApprovalRefusedError("Team rules are unavailable here.");
      return store.policy.setTeamSettings(by, input);
    },
    async createTeamRule(by: string, input: ApprovalRuleInput) {
      if (!store.policy)
        throw new ApprovalRefusedError("Team rules are unavailable here.");
      return store.policy.createTeamRule(by, input);
    },
    /**
     * One Bot's permissions page (SEC1 §4.5): the tool modes and floors its owner set, the team's
     * locked rows that name it, and whether the person asking may change them (only the owner may).
     *
     * Somebody else using the Bot sees the owner's settings read-only, because they apply to them
     * too (D9): that is the semantic change the page labels "员工所有者设定".
     */
    async employeePermissions(actorId: string, botId: string) {
      const policy = store.policy;
      if (!policy?.employee)
        throw new ApprovalRefusedError(
          "Employee permissions are unavailable here.",
        );
      // Another person's private Bot is not found, rather than having its owner's settings read out.
      if (policy.botVisible && !(await policy.botVisible(botId)))
        throw new ApprovalNotFoundError();
      const [employee, team, teamRules] = await Promise.all([
        policy.employee(botId),
        policy.teamSettings(),
        policy.teamRules(),
      ]);
      const forThisBot = (rule: {
        botId: string;
        effect: string;
        scope: string;
      }) => rule.botId === botId && rule.effect === "*" && rule.scope === "*";
      return {
        botId,
        editable: employee.ownerUserId === actorId,
        ownedByAnother:
          employee.ownerUserId !== null && employee.ownerUserId !== actorId,
        modes: employee.rules.filter(forThisBot).map((rule) => ({
          id: rule.id,
          toolRef: rule.toolRef,
          behaviour: rule.behaviour,
        })),
        teamRules: teamRules
          .filter((rule) =>
            ruleMatches(
              rule,
              {
                actorId,
                botId,
                toolRef: rule.toolRef,
                effect: rule.effect,
                scope: rule.scope,
                args: null,
              },
              "team_rule",
            ),
          )
          .map((rule) => ({
            id: rule.id,
            toolRef: rule.toolRef,
            effect: rule.effect,
            scope: rule.scope,
            behaviour: rule.behaviour,
          })),
        security: employee.security,
        defaultSensitivePaths: [...DEFAULT_SENSITIVE_PATHS],
        enforceDangerousCommands: team.enforceDangerousCommands,
        customRulesEnabled: team.customRulesEnabled,
      };
    },
    /**
     * The owner sets one tool on one of their Bots to run directly, ask, or be disabled (SEC1 §4.5),
     * or back to no rule. Saved as the owner's own rule `{botId, toolRef, effect: *, scope: *}`.
     *
     * The new rule is written before the old one is revoked, so for the moment both exist the
     * stricter of the two applies and the tool is never briefly looser than either setting. With
     * custom rules off only a tightening mode may be chosen (D6): "run directly" is refused.
     */
    async setEmployeeToolMode(
      ownerUserId: string,
      botId: string,
      toolRef: string,
      mode: EmployeeToolMode | "default",
    ) {
      const policy = store.policy;
      if (!policy?.employee)
        throw new ApprovalRefusedError(
          "Employee permissions are unavailable here.",
        );
      const employee = await policy.employee(botId);
      if (employee.ownerUserId !== ownerUserId)
        throw new ApprovalRefusedError(
          "Only this Bot's owner can change what it may do.",
        );
      if (mode === "direct" && toolRef === DESKTOP_SESSION_TOOL)
        throw new ApprovalRefusedError(
          "操作桌面每次开始前都要你批准，不能设为直接。",
        );
      if (
        mode === "direct" &&
        !(await policy.teamSettings()).customRulesEnabled
      )
        throw new ApprovalRefusedError(
          "Your workspace has switched custom rules off, so a tool can be set to ask or disabled, but not to run directly.",
        );
      const previous = (await store.rules(ownerUserId)).filter(
        (rule) =>
          rule.botId === botId &&
          rule.toolRef === toolRef &&
          rule.effect === "*" &&
          rule.scope === "*",
      );
      const rule =
        mode === "default"
          ? undefined
          : await policy.createRule(ownerUserId, {
              botId,
              toolRef,
              effect: "*",
              scope: "*",
              behaviour: EMPLOYEE_TOOL_BEHAVIOUR[mode],
            });
      for (const old of previous) await store.revoke(ownerUserId, old.id);
      if (rule) await withdrawAllowed(ownerUserId, rule);
      return rule ?? null;
    },
    /** The owner changes one of their Bots' floors. Row security refuses anybody else's. */
    async setEmployeeSecurity(
      ownerUserId: string,
      botId: string,
      input: Partial<EmployeeSecuritySettings>,
    ) {
      const policy = store.policy;
      if (!policy?.employee || !policy.setEmployeeSecurity)
        throw new ApprovalRefusedError(
          "Employee permissions are unavailable here.",
        );
      if ((await policy.employee(botId)).ownerUserId !== ownerUserId)
        throw new ApprovalRefusedError(
          "Only this Bot's owner can change what it may do.",
        );
      return policy.setEmployeeSecurity(ownerUserId, botId, input);
    },
    async revokeTeamRule(by: string, id: string) {
      if (!store.policy)
        throw new ApprovalRefusedError("Team rules are unavailable here.");
      return store.policy.revokeTeamRule(by, id);
    },
    /** Several team rules in one save, with the sentence they were written from. */
    async createTeamRules(
      by: string,
      input: readonly ApprovalRuleInput[],
      authoring?: ApprovalRuleAuthoring,
    ) {
      if (!store.policy?.createTeamRules)
        throw new ApprovalRefusedError("Team rules are unavailable here.");
      return store.policy.createTeamRules(by, input, authoring);
    },
    async resume(
      ownerUserId: string,
      id: string,
      dependencies: ApprovalResumeDependencies,
    ): Promise<void> {
      const request = await store.get(ownerUserId, id);
      if (request.status === "completed") return;
      // Answered to the agent on the hirer's computer by the permission bridge: nothing runs here.
      if (isAcpAction(request.action)) return;
      if (request.status === "pending")
        throw new ApprovalRefusedError(
          "This action is still waiting for your decision.",
        );
      // The server's own settlement checks the row's binding before anything else is read.
      if (databaseSettled) await assertDatabaseBinding(request, ownerUserId);
      // Otherwise the default remains closed. A trusted producer must verify an
      // EXISTING frozen seed before validation, execution or any result write.
      // The no-result/no-producer case is decided first so a blocked retry
      // reads no recovery option or store capability at all.
      else if (
        (!request.result && !fresh) ||
        !options.continuationRecovery ||
        !store.getRecoveryContext
      )
        throw new ApprovalRecoveryBlockedError();
      const prepared =
        !request.result && fresh
          ? await freshOperation(() => fresh.prepare(request, ownerUserId))
          : undefined;
      let executionClaimed = false;
      const saveFresh = async (
        value: NonNullable<ApprovalRecord["result"]>,
        disposition: "continue" | "final" = "continue",
      ) => {
        // Compare-and-set on the SQL NULL result: one answer is kept, and only its saver goes on.
        if (databaseSettled) return store.saveResult(ownerUserId, id, value);
        if (!prepared) throw new ApprovalRecoveryBlockedError();
        return freshOperation(() =>
          prepared.commit(
            value,
            disposition,
            executionClaimed ? "consumed" : request.status,
          ),
        );
      };
      const continuation = request.action.continuation;
      if (!continuation)
        throw new ApprovalRefusedError(
          "The interrupted conversation is unavailable.",
        );
      let result = request.result;
      const refused =
        (!result || databaseSettled) && dependencies.refusal
          ? await dependencies.refusal(
              request.action,
              actionBecame(request),
              request.decidedAt,
            )
          : null;
      if (refused && databaseSettled) {
        /*
         * Final: the Bot cannot answer, so nothing is continued. An answer already saved is kept;
         * otherwise only the process that saves the refusal ends the request. A run that was
         * started is not described as not done, nor is what the person did themselves.
         */
        const answer =
          request.status === "consumed" ? APPROVAL_OUTCOME_UNKNOWN : refused;
        if (
          !result &&
          !(await saveFresh(
            request.decision === "handled"
              ? { content: HANDLED_BY_PERSON }
              : { content: answer, error: answer },
            "final",
          ))
        )
          return;
        await store.finish(ownerUserId, id);
        return;
      }
      if (refused) {
        // Only the process that saves the refusal ends the request.
        if (
          !(await saveFresh(
            {
              content: refused,
              error: refused,
            },
            "final",
          ))
        )
          return;
        if (!fresh) throw new ApprovalRecoveryBlockedError();
        await freshOperation(() => fresh.publish(request, ownerUserId));
        return;
      }
      if (!result && request.status === "consumed") {
        /*
         * Started, and the process running it stopped before saving what happened. Repeating it
         * could do it twice, and refusing to answer left the conversation waiting forever, so the
         * Bot is told. Only the process that saves this answer continues the conversation.
         */
        const reason = APPROVAL_OUTCOME_UNKNOWN;
        if (!(await saveFresh({ content: reason, error: reason }))) return;
        result = { content: reason, error: reason };
      } else if (!result) {
        if (request.status === "denied")
          result = { content: DECLINED_BY_PERSON, error: DECLINED_BY_PERSON };
        else if (request.decision === "handled")
          result = { content: HANDLED_BY_PERSON };
        else {
          /*
           * A re-check that refuses is an answer, not a failure to retry. Thrown, the sweep retried
           * it until its attempts ran out, nothing was saved, and the conversation hung with the
           * request stuck in `approved`. Told to the Bot, the run continues. Anything else (a
           * database or network failure) still throws, so the sweep retries it.
           */
          let current: ApprovalAction | undefined;
          let refusal: string | undefined;
          try {
            current = await approvedDecision.run(decisionOf(request), () =>
              dependencies.validate(
                request.action,
                request.createdAt,
                request.decidedAt,
              ),
            );
            if (
              current.actorId !== ownerUserId ||
              current.actionDigest !== request.action.actionDigest
            )
              throw new ApprovalRefusedError(
                "The approved action or resolved target has changed.",
              );
            if (!(await store.consume(ownerUserId, id, current.actionDigest))) {
              // Still `approved`: an "Always allow" whose rule was revoked before it ran. Anything
              // else means another replica took the request, and it continues the conversation.
              const latest = await store.get(ownerUserId, id);
              if (latest.status !== "approved" || latest.result) return;
              throw new ApprovalRefusedError(
                "The rule that allowed this was removed before it ran.",
              );
            }
            executionClaimed = true;
          } catch (error) {
            if (!(error instanceof ApprovalRefusedError) && !isPermanent(error))
              throw error;
            refusal = notDoneOnRecheck(
              error instanceof ApprovalRefusedError
                ? error.message
                : permanentReason(error),
            );
          }
          if (refusal !== undefined || !current) {
            const reason = refusal ?? NOT_DONE;
            result = { content: reason, error: reason };
          } else {
            const approved = current;
            try {
              const output = await withApprovalContext(continuation, () =>
                executionAuthority.run(
                  {
                    approvalId: id,
                    digest: approved.actionDigest,
                    owner: ownerUserId,
                    // What the card named is the request's own (`policy.deviceReasons`, round
                    // 4): the re-check's action has no policy.
                    bound: bindingOf({
                      ...approved,
                      ...(request.action.policy
                        ? { policy: request.action.policy }
                        : {}),
                    }),
                  },
                  () =>
                    approvedDecision.run(decisionOf(request), () =>
                      dependencies.execute(approved),
                    ),
                ),
              );
              const content =
                typeof output === "string" ? output : JSON.stringify(output);
              if (content === undefined)
                throw new Error("The approved action returned no result.");
              result = { content };
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : String(error);
              result = {
                // In the shape the same step answers in when nobody had to be asked: a bare sentence
                // from a computer's tool reads as "a rule stopped it", and this one was let through.
                content: approved.toolRef.startsWith("computer_")
                  ? failedStep(error, reason)
                  : reason,
                error: reason,
              };
            }
          }
        }
        // Saved by one process only: whichever saves the answer is the one that continues.
        if (!(await saveFresh(result))) return;
      }
      if (databaseSettled) {
        if (!result) throw new ApprovalRecoveryBlockedError();
        // Saved before it is published: a retry after a crash here re-sends this answer, never the action.
        await publishDatabase(
          executionClaimed ? { ...request, status: "consumed" } : request,
          ownerUserId,
          result,
          dependencies,
        );
        return;
      }
      const published = fresh
        ? await freshOperation(() => fresh.publish(request, ownerUserId))
        : { request, final: false };
      if (!published.final)
        await recoverSaved(published.request, ownerUserId, "resume");
    },
    async abandon(
      ownerUserId: string,
      id: string,
      reason: string,
      dependencies: Pick<ApprovalResumeDependencies, "continue" | "refusal">,
    ): Promise<void> {
      const request = await store.get(ownerUserId, id);
      if (request.status === "completed" || request.status === "pending")
        return;
      if (databaseSettled) {
        /*
         * The work item ran out of tries. The action is never run from here: the Bot is told it
         * could not be carried out (or, if it was started, that its outcome is unknown), and only
         * the process that saves that answer continues the conversation.
         */
        await assertDatabaseBinding(request, ownerUserId);
        let result = request.result;
        if (!result) {
          const content =
            request.status === "consumed"
              ? APPROVAL_OUTCOME_UNKNOWN
              : notCarriedOut(reason);
          result =
            request.decision === "handled"
              ? { content: HANDLED_BY_PERSON }
              : { content, error: content };
          if (!(await store.saveResult(ownerUserId, id, result))) return;
        }
        await publishDatabase(request, ownerUserId, result, dependencies);
        return;
      }
      if (!request.result) {
        if (
          !fresh ||
          !options.continuationRecovery ||
          !store.getRecoveryContext
        )
          throw new ApprovalRecoveryBlockedError();
        const prepared = await freshOperation(() =>
          fresh.prepare(request, ownerUserId),
        );
        const content =
          request.status === "consumed"
            ? APPROVAL_OUTCOME_UNKNOWN
            : notCarriedOut(reason);
        if (
          !(await freshOperation(() =>
            prepared.commit({ content, error: content }),
          ))
        )
          return;
      }
      const published = fresh
        ? await freshOperation(() => fresh.publish(request, ownerUserId))
        : { request, final: false };
      if (!published.final)
        await recoverSaved(published.request, ownerUserId, "abandon");
    },
  };
}

/**
 * Failures the re-check will meet again on every try: the connector was removed, a saved argument no
 * longer parses, or a private-share check is waiting again. Retried, they only delayed the moment the
 * work item died and the conversation hung.
 */
function isPermanent(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ZodError" || error.name === "CatalogueEntryUnknownError")
    return true;
  return (
    error instanceof HeadlessToolSuspension &&
    !(error instanceof ApprovalValidated)
  );
}
function permanentReason(error: unknown): string {
  if (error instanceof HeadlessToolSuspension)
    return "it is waiting for another decision first.";
  if (error instanceof Error && error.name === "ZodError")
    return "the saved request no longer has a valid shape.";
  return "the app it needs is no longer available.";
}
/** A conversation answer as the browser reads it: what it allows, where, and how to turn it off. */
function publicGrant(grant: ApprovalConversationGrant) {
  return {
    id: grant.id,
    threadId: grant.threadId,
    botId: grant.botId,
    toolRef: grant.toolRef,
    effect: grant.effect,
    scope: grant.scope,
    ...(grant.account ? { account: grant.account } : {}),
    ...(grant.kind ? { kind: grant.kind } : {}),
    createdAt: grant.createdAt,
  };
}
/**
 * How much of a decided request's arguments the inbox carries. It is read again every few seconds with
 * the newest hundred requests in it, and nobody is asked about these any more; the whole of one is read
 * by its id.
 */
const DECIDED_SHOWN_CHARS = 2_000;
function publicApproval(request: ApprovalRecord, shownChars?: number) {
  const { action, ...record } = request;
  const reopened = wasReopened(request);
  // 有的请求（私密内容的分享）没有策略：退回重批的也要写明原因。
  const policy: Partial<ApprovalPolicyOutcome> | undefined =
    action.policy ?? (reopened ? { behaviour: "ask", reason: "" } : undefined);
  return {
    ...record,
    result: request.result ? { error: request.result.error } : null,
    action: {
      botId: action.botId,
      toolRef: action.toolRef,
      effect: action.effect,
      scope: action.scope,
      threadId: action.threadId,
      // The owner's own call id, so the conversation can draw this request where the action was.
      toolCallId: action.toolCallId,
      args: approvalArgsPreview(action, shownChars),
      target: approvalPreview(action.target),
      // 卡片点名的账号：「send email（Gmail 账号 dana@work.example）」。
      ...(action.account ? { account: action.account } : {}),
      // 在本人的哪一台电脑上：「在 你的电脑「办公室」 上执行命令」。
      ...(action.display?.computer
        ? { computer: action.display.computer }
        : {}),
      ...(policy
        ? {
            policy: {
              behaviour: policy.behaviour,
              source: policy.source ?? "",
              reason: reopened
                ? `${REOPENED_REASON}${policy.reason}`
                : policy.reason,
              ...(policy.kind ? { kind: policy.kind } : {}),
              ...(policy.closed ? { closed: true } : {}),
            },
          }
        : {}),
    },
  };
}
