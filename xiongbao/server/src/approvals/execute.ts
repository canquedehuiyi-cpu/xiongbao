import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import {
  type HeadlessTool,
  HeadlessToolSuspension,
} from "@xiongbao/toolkit/headless-tools";
import { z } from "zod";
import { GIT_LOCAL_TOOLS } from "../../../shared/git-tools";
import type { RunAssertion } from "../agents/callback-token";
import type { AuditInitiator } from "../audit";
import { PluginRefusedError } from "../plugins/store";
import { failedCall } from "../plugins/tools";
import { isApprovalRecheck } from "./service";
import { handedOnRun, signedRunOf } from "./signed-run";
import {
  type ApprovalAction,
  type ApprovalCandidate,
  type ApprovalContinuation,
  ApprovalRefusedError,
  parseApprovalContinuation,
} from "./types";

/** What carrying out an approved action needs from the deployment. Injected so it can be tested. */
export type ApprovedActionDependencies = {
  /** The conversation the action came from, if this Bot and person can still reach it. */
  sourceFor(run: {
    actorId: string;
    botId: string;
    threadId: string;
    runId: string;
    depth: number;
    initiator: AuditInitiator;
    /** A colleague's turn: `threadId` is then the conversation the work was handed on from. */
    handoff?: RunAssertion["handoff"];
  }): Promise<unknown>;
  gate(candidate: ApprovalCandidate): Promise<unknown>;
  /** `toolName`: the tool the approval is for. */
  computerTools(
    actorId: string,
    botId: string,
    initiator: AuditInitiator,
    toolName: string,
  ): Promise<HeadlessTool[]>;
  hostTools(input: {
    actorId: string;
    botId: string;
    initiator: AuditInitiator;
  }): GrantedTool[];
  /**
   * The server's own tools that run a governed command or file call inside them, which the gate asks
   * about as that call (the git workflow tools, `computer/git-tools.ts`). Optional: absent, such a tool
   * is not carried out again after an approval.
   */
  nativeTools?(input: {
    actorId: string;
    botId: string;
    initiator: AuditInitiator;
  }): GrantedTool[] | Promise<GrantedTool[]>;
  callTool(input: {
    ref: string;
    args: Record<string, unknown>;
    botId: string;
    actorId: string;
    initiator: AuditInitiator;
    credentialActorId?: string;
    /** The conversation the approved action was asked in, as the live call would have known it. */
    threadId?: string;
  }): Promise<{ text: string; isError: boolean }>;
  /**
   * Whose connected account a call goes out on: the live call path's rule (a Team Bot reaches its
   * owner's account, a teammate's own only with consent), applied again here so an approved call
   * does not go out on the approver's own account instead.
   */
  credentialActorFor(
    actorId: string,
    botId: string,
    ref: string,
  ): Promise<string>;
  /** A hand-off or question tool (`bot/...`), run as the coordination tools run it live. */
  coordinationCall(input: {
    name: string;
    args: Record<string, unknown>;
    run: RunAssertion;
  }): Promise<{ text: string; isError: boolean } | null>;
  /** The signed run carried in the continuation, so a resumed hand-off keeps its original depth. */
  readRun?(forwardedProps: unknown): RunAssertion | null;
  answer(result: { text: string; isError: boolean }): string;
  privateShareToolRef: string;
  /**
   * The same tool's ref before v0.2.16, kept for good: an approval opened before the upgrade keeps it,
   * because the ref is part of the action's digest (`approvalAction`), so the record cannot be rewritten
   * and the migration left both alone.
   */
  legacyPrivateShareToolRef?: string;
  refusalMarker: string;
  personInitiator: AuditInitiator;
};

/**
 * Carry out one approved action as its own tool would have, so the action's own gate sees the
 * approval and lets it through. Also run under `validateReentry`, where that gate reports the action
 * it would have asked about instead of acting.
 */
export function createApprovedActionExecutor(deps: ApprovedActionDependencies) {
  return async (action: ApprovalAction): Promise<unknown> => {
    const snapshot: ApprovalContinuation = parseApprovalContinuation(
      action.continuation,
    );
    const initiator = snapshot.initiator ?? deps.personInitiator;
    const asked = {
      actorId: action.actorId,
      botId: action.botId,
      runId: action.runId,
      initiator,
    };
    const handedOn = handedOnRun(action, deps.readRun);
    /*
     * A colleague works in a thread of its own that belongs to no conversation, so the person is asked
     * for in the one its work was handed on from. Still theirs to reach, or nothing is done.
     */
    const source =
      (await deps.sourceFor({
        ...asked,
        threadId: action.threadId,
        depth: 0,
      })) ??
      (handedOn?.threadId
        ? await deps.sourceFor({
            ...asked,
            threadId: handedOn.threadId,
            depth: handedOn.depth ?? 0,
            handoff: handedOn.handoff,
          })
        : null);
    if (!source)
      throw new ApprovalRefusedError(
        "That conversation is no longer available to this Bot and person.",
      );
    // A private-information share the person allowed: the approval is the whole action, and the Bot
    // is told to send again, which the share check then passes. Gated so re-entry validation sees it.
    if (
      action.toolRef === deps.privateShareToolRef ||
      (deps.legacyPrivateShareToolRef !== undefined &&
        action.toolRef === deps.legacyPrivateShareToolRef)
    ) {
      await deps.gate({
        actorId: action.actorId,
        botId: action.botId,
        toolRef: action.toolRef,
        effect: action.effect,
        scope: action.scope,
        args: action.args,
        target: action.target,
        continuation: snapshot,
      });
      return "The person allowed this share. Send it again now, unchanged.";
    }
    const computer = await deps.computerTools(
      action.actorId,
      action.botId,
      initiator,
      snapshot.toolName,
    );
    if (snapshot.toolName.startsWith("computer_")) {
      const tool = computer.find(
        (tool) => tool.definition.name === snapshot.toolName,
      );
      if (!tool)
        throw new ApprovalRefusedError(
          "That computer tool is no longer available.",
        );
      return tool.execute(snapshot.args, {
        toolCallId: snapshot.toolCallId,
        signal: new AbortController().signal,
      });
    }
    /*
     * A git tool (`git_branch`, `git_commit`, `git_diff_summary`) is the call that was asked about: its one
     * governed command was approved, so the tool is carried out again and that command passes the gate
     * as the approved action. `open_pull_request` is not here: what it asks about is the connector's own
     * call, with the arguments it was given, which the connector path below carries out.
     */
    if (GIT_LOCAL_TOOLS.includes(snapshot.toolName) && deps.nativeTools) {
      const tool = (
        await deps.nativeTools({
          actorId: action.actorId,
          botId: action.botId,
          initiator,
        })
      ).find((tool) => tool.name === snapshot.toolName);
      // Switched off for this employee since it was approved, or not offered any more: not carried out.
      if (!tool)
        throw new ApprovalRefusedError(
          "Not done: that git tool is no longer available to this employee (it may have been switched off in their tool permissions).",
        );
      const result = await tool.execute(snapshot.args, {
        toolCallId: snapshot.toolCallId,
        signal: new AbortController().signal,
      });
      return result;
    }
    if (snapshot.toolName.startsWith("host_")) {
      const tool = deps
        .hostTools({ actorId: action.actorId, botId: action.botId, initiator })
        .find((tool) => tool.name === snapshot.toolName);
      if (!tool)
        throw new ApprovalRefusedError(
          "That host tool is no longer available.",
        );
      const result = await tool.execute(snapshot.args);
      if (result.startsWith(deps.refusalMarker))
        throw new ApprovalRefusedError(result);
      return result;
    }
    const args = z.record(z.string(), z.unknown()).parse(snapshot.args);
    // A hand-off is not a connector call: sent to the connector path, it was refused as not
    // granted, so "Allow once" on a hand-off could never be carried out.
    if (action.toolRef.startsWith("bot/")) {
      const run: RunAssertion = signedRunOf(action, deps.readRun) ?? {
        ...asked,
        threadId: action.threadId,
        depth: 0,
      };
      const answered = await deps.coordinationCall({
        name: snapshot.toolName,
        args,
        run,
      });
      if (!answered)
        throw new ApprovalRefusedError(
          "That coordination tool is no longer available.",
        );
      if (answered.isError) throw new ApprovalRefusedError(answered.text);
      return answered.text;
    }
    // A refused call (the grant was removed, a teammate's consent is missing) is an answer for the
    // Bot. Left as the connector's own error, the approval sweep retried it until it gave up.
    let result: { text: string; isError: boolean };
    try {
      // The re-check stops at the gate before the call is made, so it must not resolve the account:
      // that spends a teammate's one-time consent, and the real run would then be refused.
      const credentialActorId = isApprovalRecheck()
        ? action.actorId
        : await deps.credentialActorFor(
            action.actorId,
            action.botId,
            action.toolRef,
          );
      result = await deps.callTool({
        ref: action.toolRef,
        args,
        botId: action.botId,
        actorId: action.actorId,
        initiator,
        ...(credentialActorId === action.actorId ? {} : { credentialActorId }),
        // Carried explicitly: an approved call may run from a sweep, long after its run ended.
        threadId: action.threadId,
      });
    } catch (error) {
      // The gate's own answers: the re-check stopping before the call, or a call that has to be asked about.
      if (error instanceof HeadlessToolSuspension) throw error;
      const refused =
        error instanceof PluginRefusedError ||
        error instanceof ApprovalRefusedError;
      if (isApprovalRecheck())
        throw refused ? new ApprovalRefusedError(error.message) : error;
      // In the live call's words, so the step reads as the refusal or the failure it was.
      const said = failedCall(error);
      throw refused ? new ApprovalRefusedError(said) : new Error(said);
    }
    // The same for a call the vendor answered with an error, and the vendor's text as theirs.
    if (result.isError) throw new Error(deps.answer(result));
    return deps.answer(result);
  };
}
