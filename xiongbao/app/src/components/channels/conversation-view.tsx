import type { Message } from "@ag-ui/core";
import type { Attachment } from "@copilotkit/react-core/v2";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useBotLook } from "@/components/agents/bot-look";
import {
  ChatTranscript,
  skillLabels,
  type TranscriptCompaction,
  type TranscriptNote,
  type Typist,
} from "@/components/channels/chat-transcript";
import {
  type AgentOption,
  type CommandOption,
  Composer,
  type ComposerDraft,
  type ComposerFill,
  type CrewOption,
  type DroppedAttachments,
  type QueueAction,
  type QueuedMessage,
  reduceQueue,
} from "@/components/channels/composer";
import {
  classifySendFailure,
  DISCONNECTED_UNSENT_REASON,
  isHeldMessage,
  type RecoveryScope,
  readUnsentQueue,
  saveUnsentQueue,
} from "@/components/channels/composer/queue-recovery";
import { NotifyPrompt } from "@/components/notifications/notify-prompt";
import { onSessionEvent } from "@/lib/auth/session-watch";
import { attachmentUrl } from "@/lib/channels/attachments";
import type { RunStage } from "@/lib/channels/run-stage";
import { newId } from "../../lib/new-id";

// Only offer optional notifications on a simple first request. A tool can ask
// for access in its own card. Leave that decision and its retry alone.
function firstRequestWithoutTools(messages: readonly Message[]): boolean {
  let asked = false;
  for (const message of messages) {
    if (message.role === "tool") return false;
    if (message.role === "assistant" && message.toolCalls?.length) return false;
    if (message.role === "user") {
      if (asked) return false;
      asked = true;
    }
  }
  return asked;
}

export function ConversationView({
  messages,
  threadId,
  acpApprovals,
  compaction,
  notes,
  stage,
  elapsedMs,
  elapsedObserved,
  busy = false,
  notice,
  notificationBlocked = Boolean(notice || acpApprovals),
  attached,
  agents = [],
  crews = [],
  commands,
  channelId,
  accountId,
  workspaceId,
  deferUploads = false,
  disabled = false,
  onSendHeld,
  pending = false,
  autoFocus = false,
  stopped,
  working,
  stoppable,
  queueWhileBusy = false,
  restoring = false,
  empty,
  intro,
  introBar,
  starterSuggestions,
  nextSteps,
  suggestion,
  fillRef,
  onEmptyChange,
  onSubmit,
  onStop,
  voiceCall,
  modelPicker,
  statusLine,
  routine,
  typist,
}: {
  messages: readonly Message[];
  threadId?: string;
  /** 读审批收件箱，把外部员工没画到步骤上的请求许可卡画在末尾；见 `ChatTranscript`。 */
  acpApprovals?: boolean;
  /** 压缩会话的分隔线（默认皮肤）；见 `ChatTranscript`。 */
  compaction?: TranscriptCompaction | null;
  /** 跟在某条消息下面的卡（交付卡、外部员工的卡）；见 `ChatTranscript`。 */
  notes?: readonly TranscriptNote[];
  /** 正在跑的这一轮走到哪一段（由这一轮的事件推出来）；见 `ChatTranscript`。不给就一切照旧。 */
  stage?: RunStage | null;
  /** 这一轮从被看见起跑了多少毫秒；见 `ChatTranscript`。不给就一切照旧。 */
  elapsedMs?: number;
  /** 起点是半路看见的，措辞用「已进行」；见 `ChatTranscript`。 */
  elapsedObserved?: boolean;
  busy?: boolean;
  /** Shown above the composer. An error, or why this conversation is read-only. */
  notice?: ReactNode;
  /** A channel mounts its notice slot and approval reader even when both draw nothing. */
  notificationBlocked?: boolean;
  /**
   * A drawer on the composer's top edge, for what the next message answers: a little narrower than
   * the composer, and tucked under it, so the two read as one control.
   */
  attached?: ReactNode;
  agents?: readonly AgentOption[];
  /** Crew flows `@` can start, forwarded to the composer untouched. */
  crews?: readonly CrewOption[];
  /**
   * The `/` menu for this Bot's granted skills, supplied by the route that owns grant loading.
   */
  commands?: readonly CommandOption[];
  /**
   * The channel this conversation belongs to, forwarded to the composer so it can upload
   * attachments to it. Omitted by a caller with no channel yet — `/channel/new` creates one on
   * first send — which leaves the composer exactly as it behaved before attachments existed.
   */
  channelId?: string;
  /** Current signed-in account id, used to isolate recoverable unsent messages and drafts. */
  accountId?: string;
  /** Optional workspace id paired with accountId for storage isolation. */
  workspaceId?: string;
  /**
   * 还没有对话时附件先放在本地，发送时随草稿交出去（`ComposerDraft.files`），等对话建好再上传。原样交给输入框，
   * 见 `Composer` 的同名属性。只有新对话页的一对一对话用它。
   */
  deferUploads?: boolean;
  disabled?: boolean;
  /** Writing is open and sending waits on the caller; forwarded to the composer. */
  onSendHeld?: () => void;
  /**
   * A turn is in flight: the Bot has been asked something and has not come back yet.
   *
   * It has to mean the TURN and not the run underneath it. A turn that uses the browser is several
   * runs in a row with the agent reporting itself idle between them, and a caller that passes its
   * agent's run status straight through will tell this component the conversation is free in the
   * middle of an answer. `queueWhileBusy` is the part that cannot survive that, because the queue
   * drains on this falling.
   */
  pending?: boolean;
  /** Focus the composer the moment it can take a caret; forwarded to the composer. */
  autoFocus?: boolean;
  /** Why the last turn ended without an answer. Drawn at the end of the transcript, not here. */
  stopped?: string;
  /** Work the conversation waits on that is not this tab's run. Drawn at the end of the transcript. */
  working?: ReactNode;
  /** Who is answering, for the default skin's 「正在输入」; see `ChatTranscript`. */
  typist?: Typist;
  /**
   * There is a run for Stop to abort, which is a narrower fact than `pending` and is the honest one
   * to draw a Stop button from. Defaults to `pending` for a caller with no gap between the two.
   */
  stoppable?: boolean;
  /**
   * Let somebody type at a Bot that is already working, and run what they typed when it finishes.
   *
   * Off by default, and asked for rather than assumed, because it is only true of a conversation
   * that will still be here when the turn ends. The compose screen creates the channel on send and
   * navigates away; a message parked there would go down with the unmount, and a message that
   * silently disappears is a worse answer than a send button that will not go.
   *
   * The other place somebody talks to a Bot, the direct `/bot` chat, does not get this either, and
   * not by a decision made here: that screen draws the agent SDK's own chat rather than this composer,
   * so there is nothing on it for this flag to reach. Giving it the same affordance means either
   * moving it onto this composer or asking for it upstream, and neither is a queue.
   */
  queueWhileBusy?: boolean;
  /** History has been asked for and has not arrived. Drawn as placeholder rows; see `ChatTranscript`. */
  restoring?: boolean;
  /** Shown in place of an empty transcript; see `ChatTranscript`. */
  empty?: ReactNode;
  /**
   * The top of the conversation, drawn above the first message and scrolled away with it. Only
   * where Bots are orbs (`useBotLook`); elsewhere the transcript starts at its first message.
   */
  intro?: ReactNode;
  /** The intro folded to one line, over the top of the pane once the intro has scrolled away. */
  introBar?: (away: boolean) => ReactNode;
  /**
   * One-time starter tasks, separate from the Bot introduction and its attribution. Directly above
   * the composer, and not drawn while `attached` is out.
   */
  starterSuggestions?: ReactNode;
  /**
   * 下一步提示里输入框上方的那排按钮（`NextStepChips`）。和新手建议同一个位置，让位的次序是：问题抽屉
   * （`attached`）、新手建议、它。
   */
  nextSteps?: ReactNode;
  /** 下一步提示的第一句，输入框里的灰字。See `Composer`. */
  suggestion?: string;
  /** 往输入框里填字的把手，给上面的按钮用。See `Composer`. */
  fillRef?: Ref<ComposerFill>;
  /** 输入框空不空。See `Composer`. */
  onEmptyChange?: (empty: boolean) => void;
  onSubmit: (draft: ComposerDraft) => void | Promise<void>;
  /** Stop the Bot mid-answer; forwarded to turn the send button into a stop button. */
  onStop?: () => void;
  voiceCall?: { active: boolean; supported: boolean; onStart(): void };
  /** The composer's model picker. See `Composer`. */
  modelPicker?: ReactNode;
  /** 输入框上方的状态行。See `Composer`. */
  statusLine?: ReactNode;
  /** The Bot and conversation for the composer's routine clock. See `Composer`. */
  routine?: { agentId: string; channelId: string };
}) {
  const orbs = useBotLook() === "orb";
  const scope = useMemo<RecoveryScope | null>(
    () =>
      accountId && channelId
        ? { accountId, workspaceId: workspaceId ?? null, channelId }
        : null,
    [accountId, workspaceId, channelId],
  );
  const scopeRef = useRef<RecoveryScope | null>(scope);
  scopeRef.current = scope;
  const scopeKey = scope
    ? `${scope.workspaceId ?? "default"}\0${scope.accountId}\0${scope.channelId}`
    : "";
  const mountedScopeKey = useRef(scopeKey);
  const skipReleaseOnUnmount = useRef(false);

  const [queued, setQueued] = useState<readonly QueuedMessage[]>(() =>
    scope ? readUnsentQueue(scope) : [],
  );
  const queuedRef = useRef<readonly QueuedMessage[]>(queued);

  const [droppedAttachments, setDroppedAttachments] =
    useState<DroppedAttachments>();

  const [running, setRunning] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const retryingRef = useRef(false);
  const inFlight = pending || running;

  const persistHeld = useCallback(
    (messages: readonly QueuedMessage[], targetScope = scopeRef.current) => {
      if (!targetScope) return;
      saveUnsentQueue(targetScope, messages);
    },
    [],
  );

  const apply = useCallback(
    (action: QueueAction, options?: { skipPersist?: boolean }) => {
      const next = reduceQueue(queuedRef.current, action);
      queuedRef.current = next.queue;
      setQueued(next.queue);
      if (
        !options?.skipPersist &&
        (action.type === "restore" ||
          action.type === "hold" ||
          action.type === "remove" ||
          action.type === "hydrate" ||
          action.type === "settle" ||
          action.type === "submit")
      ) {
        persistHeld(next.queue);
      }
      if (next.droppedAttachments.length > 0) {
        for (const attachment of next.droppedAttachments) {
          releaseStagedAttachment(attachment);
        }
        setDroppedAttachments({
          attachments: next.droppedAttachments,
          cause:
            action.type === "remove"
              ? "queued-message-removed"
              : "merged-over-cap",
        });
      }
      return next;
    },
    [persistHeld],
  );

  /*
   * 账号、工作区或对话切换时重置内存里的队列，绝不把上一个账号的条目带到下一个账号，
   * 也不在换号时用新账号的会话去 DELETE 上一个账号的附件行。
   */
  useEffect(() => {
    if (mountedScopeKey.current === scopeKey) {
      if (scope) {
        const persisted = readUnsentQueue(scope);
        if (persisted.length > 0) {
          apply(
            { type: "hydrate", messages: persisted },
            { skipPersist: true },
          );
        }
      }
      return;
    }
    mountedScopeKey.current = scopeKey;
    skipReleaseOnUnmount.current = false;
    retryingRef.current = false;
    setRetryingId(null);
    const restored = scope ? readUnsentQueue(scope) : [];
    queuedRef.current = restored;
    setQueued(restored);
  }, [apply, scope, scopeKey]);

  /*
   * 登录失效（lost）时把仍排着队的文字和附件转成「未发送」并落到按账号+工作区隔离的暂存里，
   * 卸载时不删附件行；换号（switched）时跳过卸载删除，避免拿新账号身份操作旧账号附件。
   */
  useEffect(() => {
    skipReleaseOnUnmount.current = false;
    return onSessionEvent((event) => {
      skipReleaseOnUnmount.current = true;
      if (event === "lost") {
        apply({
          type: "hold",
          status: "unsent",
          reason: DISCONNECTED_UNSENT_REASON,
          holdStandalone: true,
        });
      }
    });
  }, [apply]);

  useEffect(
    () => () => {
      if (skipReleaseOnUnmount.current) return;
      for (const message of queuedRef.current) {
        // 已标成未发送/结果未知的可恢复条目不能在卸载时删掉附件，否则重连后无法恢复。
        if (isHeldMessage(message)) continue;
        for (const attachment of message.attachments) {
          releaseStagedAttachment(attachment);
        }
      }
    },
    [],
  );

  const heldBack = useRef(false);

  const restoreFailedRun = useCallback(
    (messages: readonly QueuedMessage[], error?: unknown) => {
      if (messages.length === 0) {
        return;
      }
      heldBack.current = true;
      const failure = classifySendFailure(error);
      apply({
        messages,
        type: "restore",
        status: failure.outcome,
        reason: failure.reason,
        holdStandalone: failure.holdStandalone,
      });
    },
    [apply],
  );

  const start = async (draft: ComposerDraft) => {
    setRunning(true);
    try {
      await onSubmit(draft);
    } finally {
      setRunning(false);
    }
  };
  /** Read through a ref so an inline `onSubmit` from the route does not re-run the drain effect. */
  const startRef = useRef(start);
  startRef.current = start;

  const submit = useCallback(
    (draft: ComposerDraft, whileBusy: boolean) => {
      const next = apply({
        busy: whileBusy,
        draft,
        id: newId(),
        type: "submit",
      });
      if (!next.run) {
        return undefined;
      }
      const started = startRef.current(next.run);
      if (next.restoreIfRunFails.length > 0) {
        const carried = next.restoreIfRunFails;
        void started.catch((error: unknown) => {
          restoreFailedRun(carried, error);
        });
      }
      return started;
    },
    [apply, restoreFailedRun],
  );

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const retryQueued = useCallback(
    (id: string) => {
      // 同步锁防连点：同一条或当前已有请求在飞时绝不重复发出。
      if (retryingRef.current || inFlight || disabled) return;
      const target = queuedRef.current.find(
        (message) => message.id === id && isHeldMessage(message),
      );
      if (!target) return;
      retryingRef.current = true;
      setRetryingId(id);
      const retryScope = scopeRef.current;
      // 从界面队列取出，但在请求确认成功前暂存里仍标为结果未知，防止重试途中刷新丢失。
      const remaining = apply(
        { id, type: "take" },
        { skipPersist: true },
      ).queue;
      if (retryScope) {
        saveUnsentQueue(retryScope, [
          {
            ...target,
            status: "unknown",
            holdStandalone: true,
            reason: "正在重试，结果尚未确认。",
          },
          ...remaining,
        ]);
      }
      const retryDraft: ComposerDraft = {
        text: target.text,
        agentId: null,
        crewTemplateId: null,
        commandIds: [...target.commandIds],
        isEmpty: target.text.trim().length === 0,
        attachments: [...target.attachments],
      };
      void startRef
        .current(retryDraft)
        .then(() => {
          if (
            retryScope &&
            isMountedRef.current &&
            mountedScopeKey.current === scopeKey
          ) {
            persistHeld(queuedRef.current, retryScope);
          } else if (retryScope) {
            const existing = readUnsentQueue(retryScope);
            saveUnsentQueue(
              retryScope,
              existing.filter((item) => item.id !== id),
            );
          }
        })
        .catch((error: unknown) => {
          const failure = classifySendFailure(error);
          if (isMountedRef.current && mountedScopeKey.current === scopeKey) {
            heldBack.current = true;
            apply({
              messages: [target],
              type: "restore",
              status: failure.outcome,
              reason: failure.reason,
              holdStandalone: true,
            });
          } else if (retryScope) {
            const existing = readUnsentQueue(retryScope).filter(
              (item) => item.id !== id,
            );
            saveUnsentQueue(retryScope, [
              {
                ...target,
                status: failure.outcome,
                reason: failure.reason,
                holdStandalone: true,
              },
              ...existing,
            ]);
          }
        })
        .finally(() => {
          retryingRef.current = false;
          if (isMountedRef.current) setRetryingId(null);
        });
    },
    [apply, disabled, inFlight, persistHeld, scopeKey],
  );

  useEffect(() => {
    if (inFlight) {
      heldBack.current = false;
      return;
    }
    if (
      disabled ||
      heldBack.current ||
      !queuedRef.current.some((message) => !isHeldMessage(message))
    ) {
      return;
    }
    const next = apply({ type: "settle" });
    if (!next.run) {
      return;
    }
    const carried = next.restoreIfRunFails;
    void startRef.current(next.run).catch((error: unknown) => {
      restoreFailedRun(carried, error);
    });
  }, [apply, disabled, inFlight, restoreFailedRun]);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
        <ChatTranscript
          {...(acpApprovals ? { acpApprovals } : {})}
          compaction={compaction}
          {...(notes ? { notes } : {})}
          threadId={threadId}
          busy={busy}
          commandLabels={skillLabels(commands ?? [])}
          empty={empty}
          {...(orbs && intro ? { intro } : {})}
          {...(orbs && intro && introBar ? { introBar } : {})}
          messages={messages}
          onRemoveQueued={(id) => {
            apply({ id, type: "remove" });
          }}
          onRetryQueued={retryQueued}
          retryDisabled={disabled || inFlight || retryingId !== null}
          queued={queued}
          restoring={restoring}
          {...(stopped ? { stopped } : {})}
          {...(typist ? { typist } : {})}
          {...(stage ? { stage } : {})}
          {...(elapsedMs !== undefined ? { elapsedMs } : {})}
          {...(elapsedObserved !== undefined ? { elapsedObserved } : {})}
          working={working}
        />
      </div>
      {/*
       * THE TRANSCRIPT'S SIDE INSET IN A NARROW PANE, AND THE SAME 768px COMPOSER IN A WIDE ONE.
       *
       * The composer had no inset of its own, so in a pane narrower than its 768px column it ran to
       * the pane's border, and the starter tasks above it with it, while the transcript kept 16px a
       * side. Now the column always pads `px-4`, as the transcript's does, and is allowed 2rem more
       * than `max-w-3xl` to pay for it: from an 800px pane up the composer is 768px wide exactly as
       * before, and below that it stands 16px off each edge.
       *
       * A width, not a breakpoint, on purpose. A viewport breakpoint does not know how much of the
       * window the sidebar takes, and a container query would need `@container` on an ancestor of
       * the composer, which is layout containment: it would become the containing block for the @
       * menu, which is `position: fixed` at the caret (see `DictationSurface`).
       */}
      <div
        className="mx-auto w-full max-w-[calc(var(--container-3xl)+2rem)] shrink-0 px-4 pb-4"
        data-slot="composer-column"
      >
        {notice}
        {!busy &&
        !inFlight &&
        !notificationBlocked &&
        !disabled &&
        !restoring &&
        !stopped &&
        !attached &&
        queued.length === 0 &&
        firstRequestWithoutTools(messages) ? (
          <NotifyPrompt />
        ) : null}
        {/*
         * THE DRAWER IS THE LAST THING ABOVE THE COMPOSER, AND THE STARTER TASKS STEP ASIDE FOR IT.
         *
         * It is tucked under the composer (`-mb-4`, no bottom border), so anything drawn between the
         * two lands on its open bottom edge. The starter tasks and the notifications offer used to
         * sit there, and the question the Bot was waiting on read as cut off behind them.
         *
         * The starter tasks give way rather than move above the drawer: while the Bot waits on an
         * answer they cannot start anything (`channel-chat.tsx` disables them), they look the same
         * disabled, and in the Desktop's default window the room belongs to the question. They come
         * back when it is answered or dismissed.
         *
         * 下一步提示的按钮也在这个位置，排在最后：有新手建议时不画（调用方在新手建议显示时本来就不给）。
         */}
        {attached ? (
          <div
            className="mx-5 -mb-4 rounded-t-2xl border border-border border-b-0 bg-muted pb-4"
            data-slot="composer-drawer"
          >
            {attached}
          </div>
        ) : (
          (starterSuggestions ?? nextSteps)
        )}
        <Composer
          modelPicker={modelPicker}
          {...(suggestion !== undefined ? { suggestion } : {})}
          {...(fillRef ? { fillRef } : {})}
          {...(onEmptyChange ? { onEmptyChange } : {})}
          statusLine={statusLine}
          {...(routine ? { routine } : {})}
          agents={agents}
          crews={crews}
          autoFocus={autoFocus}
          {...(channelId ? { channelId } : {})}
          {...(accountId ? { accountId } : {})}
          {...(workspaceId ? { workspaceId } : {})}
          {...(deferUploads ? { deferUploads } : {})}
          {...(commands ? { commands } : {})}
          className="relative w-full mt-auto"
          compact
          voiceCall={voiceCall}
          disabled={disabled}
          {...(onSendHeld ? { onSendHeld } : {})}
          droppedAttachments={droppedAttachments}
          onQueue={
            queueWhileBusy
              ? (draft) => {
                  // A crew flow is not a turn, so there is nothing for it to wait behind: it starts
                  // now, while the coworker still answering holds only the queue for messages that
                  // expect a reply.
                  submit(draft, draft.crewTemplateId === null);
                }
              : undefined
          }
          onStop={onStop}
          onSubmit={(draft) => submit(draft, false)}
          /*
           * `inFlight` rather than the `pending` this was given. A drained turn is started from the
           * effect above rather than from the composer, so the composer's own send tracking knows
           * nothing about it — told only `pending`, it would believe the conversation was idle for
           * as long as the drained run took to start, and the next thing typed would open a third
           * turn instead of joining the queue.
           */
          pending={inFlight}
          /*
           * THE HALF OF THE PER-MESSAGE CAP THE COMPOSER CANNOT SEE.
           *
           * The composer counts what is on its own strip, and parking a message empties it. The
           * server counts every row this person has staged in that composer's `uploadGroup` that
           * has not been sent, and parking a message changes nothing about those: `attachedAt` is
           * written when the message really goes. So without this the two disagree by exactly the
           * size of the queue, and a ninth pick behind eight parked files is accepted here and
           * refused on arrival — a 409 the person was given no chance to avoid, phrased as a count
           * against a strip they can see is empty.
           *
           * READ OFF THE QUEUE ON EVERY RENDER RATHER THAN ACCUMULATED, which is what makes it fall
           * as well as rise. A running total would be right until somebody took a parked message
           * back, and then it would hold slots that nothing occupies — the same refusal, now issued
           * by their own client with no round trip to blame it on.
           *
           * `queued` and not `queuedRef`: this is a render, so the state is the value React is
           * drawing from, and the ref exists for the callbacks that cannot wait a render. They
           * agree here anyway — `apply` writes both on the same line.
           */
          queuedAttachmentCount={queued.reduce(
            (total, message) => total + message.attachments.length,
            0,
          )}
          /*
           * The caller's answer, not `inFlight`. `running` is true from the instant `start` is
           * entered, which is before `onSubmit` has done anything at all, so a Stop drawn from
           * `inFlight` appears while there is still nothing to stop — the press is swallowed and the
           * message goes anyway.
           */
          stoppable={stoppable ?? pending}
        />
      </div>
    </div>
  );
}

/**
 * GIVE BACK THE STAGED ROW BEHIND AN ATTACHMENT THE QUEUE HAS LET GO OF.
 *
 * The composer hands its staged attachments to the queue as a message is parked and clears its own
 * strip in the same breath, so a parked entry holds the only reference anything has to those rows.
 * When `reduceQueue` reports one in `droppedAttachments` — a message taken back before it ran, or
 * the excess the cap re-check bumped off a drained turn — this is the last chance to release it.
 *
 * WHAT NOT DOING THIS COSTS. The row stays with `attachedAt IS NULL` until `cull-staged-
 * attachments.ts` sweeps it a day later. Until then the upload handler counts it against this
 * person's per-channel limit and refuses their ninth pick by naming files that are on nobody's
 * screen, with no way back to them. For the cap case that is the exact 409 the on-screen notice
 * exists to pre-empt, so leaving the row behind shipped the warning together with its cause.
 *
 * ONLY A ROW THAT EXISTS. `metadata.attachmentId` is written by `attachmentsConfigFor` from the
 * upload response, so an attachment that never finished uploading carries none and there is
 * nothing to delete — the same test `composer.tsx` applies before its own DELETE.
 *
 * BEST-EFFORT, AND DELIBERATELY UNINSPECTED, for the reason `composer.tsx` records against the
 * same request: the person did not ask for this, so neither of the two answers it can fail with —
 * 404 for a non-uploader, 409 for an attachment already sent — is anything they could act on.
 *
 * THE SECOND CALLER OF THIS ENDPOINT, and deliberately not shared with the first. `composer.tsx`
 * owns the identical two lines for its own strip; a common helper is the right end state and is a
 * change to a file this one does not own, so the duplication is written down here rather than
 * reached across for.
 */
function releaseStagedAttachment(attachment: Attachment): void {
  const metadata = attachment.metadata as
    | { attachmentId?: unknown }
    | undefined;
  if (typeof metadata?.attachmentId !== "string") {
    return;
  }
  void fetch(attachmentUrl(metadata.attachmentId), {
    method: "DELETE",
    credentials: "include",
  }).catch(() => undefined);
}
