import type { Message } from "@ag-ui/core";
import type { Attachment } from "@copilotkit/react-core/v2";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
  type ComposerProps,
  type CrewOption,
  type DroppedAttachments,
  type QueueAction,
  type QueuedMessage,
  reduceQueue,
} from "@/components/channels/composer";
import { isHeldMessage } from "@/components/channels/composer/queue-recovery";
import { ContinueLine } from "@/components/channels/step-limit-note";
import { NotifyPrompt } from "@/components/notifications/notify-prompt";
import { attachmentUrl } from "@/lib/channels/attachments";
import { notStartedMessage } from "@/lib/channels/not-started";
import type { RunStage } from "@/lib/channels/run-stage";
import {
  attachmentRow,
  forgetUnsent,
  heldHere,
  inFrontOf,
  inOtherHands,
  isHereOnly,
  keepAsking,
  keepUnsent,
  leaveUnsent,
  newUnsent,
  nothingTakenOver,
  readyToResend,
  type Sending,
  type Settled,
  sendUnsent,
  takeUpUnsent,
  turnsTakenOver,
  turnsThrough,
  type UnsentMessage,
  type UnsentPlace,
  unsentAt,
  untilOver,
  watchUnsent,
} from "@/lib/channels/unsent";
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
/** What is kept of a message from the moment it leaves the box. */
const leavingBox = (
  draft: ComposerDraft,
  id: string,
  status: "queued" | "sending",
) =>
  newUnsent({
    id,
    text: draft.text,
    commandIds: [...draft.commandIds],
    attachments: [...draft.attachments],
    agentId: draft.agentId,
    crewTemplateId: draft.crewTemplateId,
    status,
  });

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
  box,
  onSubmit,
  onSettled,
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
  /** 新对话页的输入框：放回来的字和文件，和它们的去向。See `Composer`. */
  box?: Pick<
    ComposerProps,
    "initialValue" | "initialFiles" | "onFilesChange" | "onTakenAway"
  >;
  /** `sending` carries the id to send it under, which is what the server is asked about afterwards. */
  onSubmit: (draft: ComposerDraft, sending: Sending) => void | Promise<void>;
  /** What the server answered about messages nobody had heard back about (`lib/channels/unsent.ts`). */
  onSettled?: (settled: Settled) => void;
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
  /*
   * Where what this conversation is sending is kept until it is known to have arrived. Without an
   * account or a conversation there is nobody to keep it for: it lives in this mount and goes with it.
   */
  const [mountId] = useState(newId);
  const place = useMemo<UnsentPlace>(
    () =>
      accountId && channelId
        ? { accountId, workspaceId: workspaceId ?? null, channelId }
        : {
            accountId: accountId ?? "",
            channelId: `${channelId ?? ""}#${mountId}`,
            pageOnly: true,
          },
    [accountId, workspaceId, channelId, mountId],
  );
  const placeRef = useRef(place);

  const [queued, setQueued] = useState<readonly QueuedMessage[]>(() =>
    unsentAt(place),
  );
  const queuedRef = useRef<readonly QueuedMessage[]>(queued);

  const [droppedAttachments, setDroppedAttachments] =
    useState<DroppedAttachments>();

  const [running, setRunning] = useState(false);
  const runningRef = useRef(running);
  runningRef.current = running;
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const retryingRef = useRef(false);
  const inFlight = pending || running;
  const inFlightRef = useRef(inFlight);
  inFlightRef.current = inFlight;
  const mounted = useRef(true);
  /**
   * What the queue has waited for, by every id it went under, and when. Gone from the list does not mean
   * over: whoever took it off, this page or another window, may have done so because it had arrived, and a
   * coworker may still be at it. Only one whose own turn went through here, under whichever of its ids
   * (`sentAs`), holds nothing back any more.
   */
  const waitedFor = useRef(
    new Map<string, { at: number; sentAs: readonly string[] }>(),
  );
  const waited = useCallback(() => {
    const over = turnsThrough(placeRef.current.channelId);
    for (const [id, { sentAs }] of waitedFor.current)
      if (sentAs.some((as) => over.has(as))) waitedFor.current.delete(id);
    return waitedFor.current;
  }, []);
  /** The server is being asked whether what the queue waits for is over. */
  const askingForQueue = useRef(false);
  /** It said no: the conversation counts as busy for the queue's sake, with no turn of this screen's going. */
  const waitsElsewhere = useRef(false);
  /** Rows staged by the composer on this screen: what its per-message cap counts on the server. */
  const stagedHere = useRef(new Set<string>());

  const apply = useCallback((action: QueueAction) => {
    const next = reduceQueue(queuedRef.current, action);
    queuedRef.current = next.queue;
    setQueued(next.queue);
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
  }, []);

  /** The queue as what is kept says it stands, this page's own changes and other windows' alike. */
  const mirror = useCallback(() => {
    const kept = unsentAt(placeRef.current);
    const here = heldHere(placeRef.current);
    const held = queuedRef.current.filter(isHeldMessage);
    if (
      JSON.stringify(kept) === JSON.stringify(held) &&
      queuedRef.current.every(
        (message) => isHeldMessage(message) || here.has(message.id),
      )
    )
      return;
    apply({ type: "mirror", kept, here });
  }, [apply]);

  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const tell = useCallback((settled: Settled) => {
    if (mounted.current) settledRef.current?.(settled);
  }, []);

  /* The account became known, or changed, under an open conversation. Before it is painted. */
  useLayoutEffect(() => {
    const before = placeRef.current;
    if (before === place) return;
    const queue = queuedRef.current;
    const claimed = before.accountId === "" && !place.pageOnly;
    // Nobody knew whose these were: they are this account's. Kept there before the queue looks there.
    if (claimed)
      for (const message of queue)
        keepUnsent(place, newUnsent({ status: "queued", ...message }));
    placeRef.current = place;
    if (claimed) for (const message of queue) forgetUnsent(before, message.id);
    else leaveBehind(before, queue);
    mirror();
  }, [mirror, place]);

  useEffect(() => {
    const off = watchUnsent(mirror);
    mirror();
    const stopAsking = keepAsking(place, tell);
    return () => {
      off();
      stopAsking();
    };
  }, [mirror, place, tell]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      leaveBehind(placeRef.current, queuedRef.current);
    };
  }, []);

  /** Read through a ref so an inline `onSubmit` from the route does not re-run the drain effect. */
  const submitRef = useRef(onSubmit);
  submitRef.current = onSubmit;

  /**
   * One run, and the messages it is made of. They are kept until it is known to have arrived: a
   * connection that goes before the answer leaves them on the queue, asked after and never sent again
   * by themselves. `box` is the one the composer puts back itself when the send is refused.
   */
  const send = useCallback(
    async (
      draft: ComposerDraft,
      parts: readonly QueuedMessage[],
      box?: string,
    ) => {
      setRunning(true);
      try {
        await sendUnsent(
          placeRef.current,
          parts.map((part) => newUnsent({ ...part, status: "sending" })),
          (sending) => submitRef.current(draft, sending),
          {
            box: () => (mounted.current ? box : undefined),
            // The server starts nothing twice under one id where it is handed to another coworker.
            sameId: draft.agentId !== null,
            tell,
          },
        );
      } finally {
        setRunning(false);
      }
    },
    [tell],
  );

  /** The coworker this conversation is with: naming anybody else hands them the message. */
  const workerRef = useRef(typist?.agentId);
  workerRef.current = typist?.agentId;

  const submit = useCallback(
    (draft: ComposerDraft, busy: boolean) => {
      const id = newId();
      // Another window may have sent or removed one of these since.
      mirror();
      /*
       * The queue waits for something this screen does not see going: sent with it now, this one would cut
       * that off. Not where what it waits for is drawn here as not sent: sending is the person's answer to it.
       * Nor one for another coworker, which the queue would not remember.
       */
      const handsOff =
        draft.agentId !== null && draft.agentId !== workerRef.current;
      // Handed over as it always was where this screen has no turn going, though the composer lets go of it.
      const handedOver =
        busy && handsOff && waitsElsewhere.current && !runningRef.current;
      const whileBusy =
        (busy && !handedOver) ||
        (draft.crewTemplateId === null &&
          !handsOff &&
          (askingForQueue.current ||
            queuedRef.current.some(
              (message) =>
                !isHeldMessage(message) &&
                inFrontOf(placeRef.current, message.id).some((one) =>
                  inOtherHands(placeRef.current, one.id),
                ),
            )));
      if (whileBusy)
        keepUnsent(placeRef.current, leavingBox(draft, id, "queued"));
      for (const attachment of draft.attachments) {
        const row = attachmentRow(attachment);
        if (row) stagedHere.current.add(row);
      }
      const next = apply({
        busy: whileBusy,
        draft,
        id,
        type: "submit",
        handsOff,
      });
      if (!next.run) {
        return undefined;
      }
      const { attachments } = next.run;
      return send(
        next.run,
        [
          ...next.restoreIfRunFails,
          leavingBox(
            {
              ...draft,
              attachments: draft.attachments.filter((attachment) =>
                attachments.includes(attachment),
              ),
            },
            id,
            "sending",
          ),
        ],
        // The composer has emptied already, and puts nothing back: refused, it stays here as not sent.
        handedOver ? undefined : id,
      );
    },
    [apply, mirror, send],
  );

  const retryQueued = useCallback(
    (id: string) => {
      // 同步锁防连点：同一条或当前已有请求在飞时绝不重复发出。
      if (retryingRef.current || inFlightRef.current || disabled) return;
      retryingRef.current = true;
      setRetryingId(id);
      void (async () => {
        // Asked once more first: what has arrived since is not sent again.
        const target = await readyToResend(placeRef.current, id, tell);
        if (!target) return;
        if (!mounted.current || inFlightRef.current) {
          leaveUnsent(placeRef.current, id);
          return;
        }
        await send(
          {
            text: target.text,
            agentId: target.agentId ?? null,
            crewTemplateId: target.crewTemplateId ?? null,
            commandIds: [...target.commandIds],
            isEmpty: target.text.trim().length === 0,
            attachments: [...target.attachments],
          },
          [target],
        );
      })()
        .catch(() => undefined)
        .finally(() => {
          retryingRef.current = false;
          if (mounted.current) setRetryingId(null);
        });
    },
    [disabled, send, tell],
  );

  const waitsForOne = useCallback(() => {
    const ahead = queuedRef.current.flatMap((message) =>
      isHeldMessage(message) ? [] : inFrontOf(placeRef.current, message.id),
    );
    const ids = waited();
    // One whose turn went through here is only still to be taken off the list: it is not waited for again.
    const over = turnsThrough(placeRef.current.channelId);
    for (const { sentAs, at } of ahead)
      if (!sentAs.some((id) => over.has(id)))
        for (const id of sentAs) ids.set(id, { at, sentAs });
    return ahead.length > 0;
  }, [waited]);
  /** Read as it changes: the one it waits for may be in another window's hands, and is not in the queue here. */
  const held = useSyncExternalStore(watchUnsent, waitsForOne, () => false);
  /** Send what is in line, if nothing is in its way now. */
  const drain = useCallback(() => {
    // The server may have taken a while to answer: another window may have taken one of these over since.
    mirror();
    if (inFlightRef.current || waitsForOne()) return;
    const next = apply({ type: "settle" });
    if (!next.run) {
      return;
    }
    void send(next.run, next.restoreIfRunFails).catch(() => undefined);
  }, [apply, mirror, send, waitsForOne]);

  useEffect(() => {
    if (inFlight || disabled) return;
    waitsElsewhere.current = false;
    if (!queued.some((message) => !isHeldMessage(message))) {
      waited().clear();
      return;
    }
    mirror();
    // What was sent from here and did not arrive, wherever from: what was typed behind it waits until it
    // is gone from the queue and no turn is going on it, or until another turn has begun.
    if (held || waitsForOne()) return;
    const over = turnsTakenOver(place.channelId);
    const ids = new Map([
      ...[...waited()].map(([id, { at }]) => [id, at] as const),
      ...over,
    ]);
    if (ids.size === 0 || place.pageOnly) {
      drain();
      return;
    }
    askingForQueue.current = true;
    const stop = untilOver(place.channelId, ids, (answer) => {
      const missing = answer.missing.filter((id) => !over.has(id));
      if (!answer.idle) {
        waitsElsewhere.current = true;
        // The conversation counts as busy from here on, and asks on by itself until that turn is over.
        tell({
          taken: [],
          missing,
          waiting: [],
          running: false,
          idle: false,
          elsewhere: true,
        });
        return;
      }
      tell({ ...answer, missing });
      askingForQueue.current = false;
      waited().clear();
      nothingTakenOver(place.channelId);
      drain();
    });
    return () => {
      askingForQueue.current = false;
      stop();
    };
  }, [
    disabled,
    drain,
    held,
    inFlight,
    mirror,
    place,
    queued,
    tell,
    waited,
    waitsForOne,
  ]);

  const drawn = useMemo(
    () => new Set(messages.map((message) => message.id)),
    [messages],
  );
  /*
   * One being asked after that the transcript already shows is not drawn twice: where it stands is said
   * under the transcript until the answer comes. But one the browser could not store: that it goes with
   * this page is said nowhere else.
   */
  const waiting = queued
    .filter(
      (message) =>
        message.status !== "checking" ||
        isHereOnly(place, message.id) ||
        !(message as UnsentMessage).sentAs.some((id) => drawn.has(id)),
    )
    // One still in line goes with this page too, when the browser could not store it.
    .map((message) =>
      isHereOnly(place, message.id) ? { ...message, hereOnly: true } : message,
    );

  /*
   * The conversation stands at a message the server kept and no coworker was given: 熊宝 was cut before
   * its turn began. It can be sent from where it stands, words and files as they were. From the press on
   * it is one that was not sent like any other: asked after first, and drawn with them if it fails.
   */
  const notStarted = useMemo(() => notStartedMessage(messages), [messages]);
  const sendable =
    notStarted !== null &&
    !disabled &&
    !inFlight &&
    !restoring &&
    !queued.some((message) => message.id === notStarted.id);
  const placed = useMemo<readonly TranscriptNote[] | undefined>(() => {
    if (!sendable) return notes;
    return [
      ...(notes ?? []),
      {
        key: "not-started",
        anchor: null,
        node: (
          <ContinueLine
            dataAttribute="data-not-started"
            onContinue={() => {
              takeUpUnsent(placeRef.current, {
                ...notStarted,
                at: Date.now(),
              });
              mirror();
              retryQueued(notStarted.id);
            }}
            press="重新发送"
            said={
              notStarted.attachments.length > 0 ? "原文和附件都在" : "原文还在"
            }
          />
        ),
      },
    ];
  }, [mirror, notStarted, notes, retryQueued, sendable]);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
        <ChatTranscript
          {...(acpApprovals ? { acpApprovals } : {})}
          compaction={compaction}
          {...(placed ? { notes: placed } : {})}
          threadId={threadId}
          busy={busy}
          commandLabels={skillLabels(commands ?? [])}
          empty={empty}
          {...(orbs && intro ? { intro } : {})}
          {...(orbs && intro && introBar ? { introBar } : {})}
          messages={messages}
          onRemoveQueued={(id) => {
            apply({ id, type: "remove" });
            forgetUnsent(place, id);
          }}
          onRetryQueued={retryQueued}
          retryDisabled={disabled || inFlight || retryingId !== null}
          queued={waiting}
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
          {...box}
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
           *
           * ONLY ROWS STAGED ON THIS SCREEN. One kept from an earlier visit was staged by a composer
           * that is gone, so the server does not count its files against this one.
           */
          queuedAttachmentCount={queued.reduce(
            (total, message) =>
              total +
              message.attachments.filter((attachment) => {
                const row = attachmentRow(attachment);
                return row === undefined || stagedHere.current.has(row);
              }).length,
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
 * LEAVING A CONVERSATION WITH MESSAGES PARKED IN IT. They will not run by themselves any more: each
 * stays kept as one that was not sent, files and all. Where there was nobody to keep them for, they go
 * with the mount and their files are given back.
 */
function leaveBehind(
  place: UnsentPlace,
  queue: readonly QueuedMessage[],
): void {
  for (const message of queue) {
    if (!place.pageOnly) {
      if (!isHeldMessage(message)) leaveUnsent(place, message.id);
      continue;
    }
    forgetUnsent(place, message.id);
    if (isHeldMessage(message)) continue;
    for (const attachment of message.attachments) {
      releaseStagedAttachment(attachment);
    }
  }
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
