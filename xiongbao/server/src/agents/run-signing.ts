import { type AuditInitiator, PERSON_INITIATOR } from "../audit";
import { workingSince } from "../tenant/working-since";
import { acceptedSince } from "../threads/stopped-runs";
import { runEndsWithAccount } from "../xiongbao-account/sign-in";
import {
  mintedAt,
  mintRunAssertion,
  readApprovedRunAssertion,
  readRunAssertion,
} from "./callback-token";

/**
 * What the deployment tells a remote Bot about the run it is starting.
 *
 * Signed with the encryption key the server holds, so the runtime module never holds a secret. The Bot
 * hands this back when it calls a tool, and it is where the Bot id and the person's name come
 * from: its own token proves which agent is calling, this proves who it is calling for, and
 * neither is read out of the request body any more.
 *
 * Kept outside index.ts for the reason `handoff-signing.ts` is: a test signs as production does.
 */
export const createRunSigner =
  (encryptionKey: string) =>
  (
    actorId: string,
    initiator: AuditInitiator = PERSON_INITIATOR,
    // How deep in a Bot-to-Bot chain a headless turn already is; see createGroupConversations.
    depth?: number,
  ) =>
  (
    botId: string,
    runId: string,
    threadId?: string,
    previousAssertion?: unknown,
  ): string => {
    // The runner has noted it by now: a run is signed as the Bot is started.
    const since = runEndsWithAccount(runId, actorId);
    const ends =
      since === undefined ? {} : { endsWithAccount: runId, acceptedAt: since };
    const previous = readRunAssertion(previousAssertion, encryptionKey);
    if (previous?.handoff) {
      if (previous.botId !== botId || previous.actorId !== actorId)
        throw new Error(
          "The delegated run identity does not match this Bot and owner.",
        );
      // The hop's own statement, except whether the run answering it now ends with the account. As old as
      // it was, too: signed again after its person's account was disabled and given back, it would be
      // taken for one from after that (`accessHeldSince`).
      const { endsWithAccount: _of, ...hop } = previous;
      const minted = mintedAt(previousAssertion, encryptionKey);
      const acceptedAt = Math.min(
        hop.acceptedAt ?? minted,
        since ?? Number.POSITIVE_INFINITY,
      );
      return mintRunAssertion(
        { ...hop, ...ends, acceptedAt },
        encryptionKey,
        minted,
      );
    }
    /*
     * A hop's turn going on after its person took longer than those ten minutes to answer. Signed as of
     * now, or the Bot's calls would be refused; still that hop's, or what it asks next belongs to no
     * conversation (`approvals/signed-run.ts`); and still judged by when the hop was accepted.
     */
    const late = previous
      ? null
      : readApprovedRunAssertion(previousAssertion, encryptionKey);
    if (late?.handoff && late.botId === botId && late.actorId === actorId) {
      const { endsWithAccount: _of, ...hop } = late;
      return mintRunAssertion(
        {
          ...hop,
          ...ends,
          acceptedAt: Math.min(
            hop.acceptedAt ?? mintedAt(previousAssertion, encryptionKey),
            since ?? Number.POSITIVE_INFINITY,
          ),
        },
        encryptionKey,
      );
    }
    const acceptedAt = acceptedSince(runId) ?? workingSince(actorId);
    return mintRunAssertion(
      {
        botId,
        actorId,
        runId,
        ...(acceptedAt === undefined ? {} : { acceptedAt }),
        ...(threadId === undefined ? {} : { threadId }),
        initiator,
        ...(depth ? { depth } : {}),
        ...ends,
      },
      encryptionKey,
    );
  };
