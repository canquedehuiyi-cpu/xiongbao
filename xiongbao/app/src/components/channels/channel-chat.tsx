import type { Message } from "@ag-ui/core";
import {
  type Attachment,
  CopilotChatConfigurationProvider,
  UseAgentUpdate,
  useAgent,
  useCopilotKit as useChatRuntime,
} from "@copilotkit/react-core/v2";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { HISTORY_UNREAD } from "@xiongbao/shared/history-unread";
import { isStarterTourAgent } from "@xiongbao/shared/starter-tour";
import type { UserPreferences } from "@xiongbao/shared/user-preferences";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BotOrb } from "@/components/agents/bot-orb";
import { ConversationAllowances } from "@/components/approvals/conversation-allowances";
import {
  answerMessage,
  askedSinceLastMessage,
  conversationQuestion,
  isAnswerId,
  QuestionNotice,
  questionAnsweredBefore,
  shownAnswer,
  useConversationQuestion,
} from "@/components/approvals/question-notice";
import { acpNotes } from "@/components/channels/acp-cards";
import { backgroundHintNotes } from "@/components/channels/background-hint";
import { ChannelWorkRows } from "@/components/channels/channel-work";
import { attachmentModality } from "@/components/channels/chat-messages";
import {
  type ComposerFill,
  toGroupOptions,
  withGroupMembers,
} from "@/components/channels/composer";
import { ComposerModel } from "@/components/channels/composer/model-picker";
import { NextStepChips } from "@/components/channels/composer/next-step-chips";
import {
  BUSY_UNSENT_REASON,
  begunBeforeItBroke,
  DISCONNECTED_UNKNOWN_REASON,
  DISCONNECTED_UNSENT_REASON,
  httpStatusOfError,
  isAccountCutMessage,
  isUnheard,
  SendFailureError,
} from "@/components/channels/composer/queue-recovery";
import { ComposerStatusLine } from "@/components/channels/composer/status-line";
import {
  ConversationIntro,
  ConversationIntroBar,
} from "@/components/channels/conversation-intro";
import { ConversationView } from "@/components/channels/conversation-view";
import { PinnedPlans } from "@/components/channels/pinned-plans";
import { PlanCard } from "@/components/channels/plan-card";
import { ProgressRow } from "@/components/channels/progress-row";
import { stepLimitNotes } from "@/components/channels/step-limit-note";
import { reasoningTimesSubscriber } from "@/components/channels/thinking-block";
import {
  type FirstMessage,
  seedMessage,
  takeFirstMessage,
  transcriptMessages,
} from "@/components/channels/transcript-messages";
import { turnArtifactNotes } from "@/components/channels/turn-artifacts";
import { turnStopNotes } from "@/components/channels/turn-stop-note";
import { VoiceCallWidget } from "@/components/channels/voice-call-widget";
import type { ComputerControlMode } from "@/components/computer/computer-controls";
import { HandoffResumeNotice } from "@/components/computer/handoff-resume-notice";
import { ProjectPicker } from "@/components/projects/project-picker";
import { StarterSuggestions } from "@/components/starter-tour/starter-suggestions";
import { showStarterTour } from "@/components/starter-tour/suggestions";
import { takesUnattendedWork } from "@/lib/agents/external";
import { type AgentProfile, agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalInboxData,
  answerPersonQuestionMutationOptions,
  approvalInboxOptions,
  carryingOnAfterApproval,
  stepAnswers,
} from "@/lib/approvals";
import { usePageAccount } from "@/lib/auth/page-account";
import { checkSession } from "@/lib/auth/session-watch";
import {
  type AcpCardTracker,
  createAcpCardTracker,
} from "@/lib/channels/acp-events";
import { attachmentUrl } from "@/lib/channels/attachments";
import {
  beginTurn,
  endTurn,
  observeRun,
  useBackgroundHint,
  useBackgroundRun,
  useServerRuns,
} from "@/lib/channels/background-run";
import {
  dispatchedNotice,
  mentionRoster,
  sendChannelDraft,
} from "@/lib/channels/dispatch";
import {
  recordChannelActivityMutationOptions,
  requestNextStepsMutationOptions,
  setChannelBusy,
} from "@/lib/channels/mutations";
import { endingOf, nextStepsAreCurrent } from "@/lib/channels/next-step-ending";
import { latestPlan } from "@/lib/channels/plan";
import {
  type AgentChannel,
  type ChannelSummary,
  channelKeys,
  nextStepsQueryOptions,
} from "@/lib/channels/queries";
import { runReply } from "@/lib/channels/run-reply";
import {
  createRunStageTracker,
  type RunStageTracker,
} from "@/lib/channels/run-stage";
import {
  continueAfterStepLimit,
  createStepLimitTracker,
  type StepLimitTracker,
} from "@/lib/channels/step-limit";
import {
  beginWatchedTurn,
  giveUpWaiting,
  turnStopped,
  useTurnEnd,
  type WatchedTurn,
} from "@/lib/channels/turn-end";
import {
  createTurnStopTracker,
  type TurnStopTracker,
} from "@/lib/channels/turn-notice";
import {
  onTurnFinishedAway,
  turnFinishedAway,
} from "@/lib/channels/turns-finished-away";
import {
  askAfter,
  CONVERSATION_GONE,
  forgetArrived,
  holdUnsent,
  isBeingAsked,
  newUnsent,
  type Sending,
  type Settled,
  sendUnsent,
  turnTakenOver,
  turnWentThrough,
  type UnsentMessage,
  type UnsentPlace,
} from "@/lib/channels/unsent";
import { useTurnArtifactEvents } from "@/lib/channels/use-turn-artifact-events";
import { CONSENT_DUE, RequestError } from "@/lib/client";
import { useConversationActivity } from "@/lib/computers/activity";
import {
  createStreamActivity,
  type StreamActivity,
} from "@/lib/computers/stream-activity";
import { channelAgentId, useActiveBot } from "@/lib/copilot/active-bot";
import {
  observeApprovalAgent,
  whileObserved,
} from "@/lib/copilot/approval-context";
import { offerItsOwnTools } from "@/lib/copilot/bot-offer";
import {
  reportComputerActivity,
  withdrawComputerActivity,
} from "@/lib/copilot/computer-activity";
import {
  ConversationProvider,
  type SendFailure,
} from "@/lib/copilot/conversation";
import { afterMs, joinWithin } from "@/lib/copilot/join-thread";
import {
  repairUnansweredToolCalls,
  unansweredToolCalls,
  withStoredAnswers,
} from "@/lib/copilot/repair-history";
import { isServerHeldTool } from "@/lib/copilot/server-computer-tools";
import { releaseServerOwnedInterrupts } from "@/lib/copilot/server-owned-interrupts";
import {
  CONNECTION_LOST,
  followLastRun,
  runErrorReason,
  stoppedReason,
} from "@/lib/copilot/stopped-turn";
import {
  readThreadMessages,
  withCurrentA2uiVersions,
} from "@/lib/copilot/thread-messages";
import { useEveryModel } from "@/lib/models/choices";
import { useConversationModel } from "@/lib/models/run-model";
import { useSkillCommands } from "@/lib/plugins/skill-commands";
import { QUOTA_RUN_ERROR_CODE, reportIfQuotaError } from "@/lib/quota/guidance";
import { publishedSandboxedQueryOptions } from "@/lib/sandboxed/queries";
import { useUserPreferences } from "@/lib/settings/message-list";
import { useDeliveryChatEvents } from "@/lib/tasks/use-delivery-chat-events";
import {
  compactionOutcomeOf,
  invalidateConversationSidebar,
  receiveCompactionOutcome,
  sidebarQueryOptions,
} from "@/lib/threads/sidebar";
import { useNow } from "@/lib/use-now";
import {
  askChannelAgent,
  messageText,
  voiceContext,
  withVoiceContext,
} from "@/lib/voice/agent-bridge";
import {
  cachedVoiceArchive,
  loadVoiceArchive,
  useVoiceArchive,
  voiceArchiveContext,
  withVoiceChats,
} from "@/lib/voice/archive";
import { useVoiceCall } from "@/lib/voice/use-voice-call";
import { wakerGroupsQueryOptions } from "@/lib/waker-groups/queries";
import { queryClient } from "@/query-client";
import { useSkinId } from "@/skins/store";
import { deliveryNotes } from "@/skins/xiongbao/delivery-chat";
import type { SidebarContext } from "../../../../shared/conversation-sidebar";
import { newId } from "../../lib/new-id";

/**
 * How long a stalled thread join is worth waiting for before it is ended.
 *
 * Ended, not outrun. See `lib/copilot/join-thread.ts` for what a connect left in flight does to the
 * next message sent.
 */
const JOIN_DEADLINE_MS = 1500;

/**
 * The same, for a turn known to be over that is joined for what it left. What was drawn stays on screen
 * meanwhile, so a slow connection is waited for rather than taken for one that brought everything.
 */
const CATCH_UP_DEADLINE_MS = 8_000;

/**
 * Whether the roster says a turn is running in this conversation now: one this tab started from a
 * chat it has since left, or work the server runs with no browser attached.
 */
function rosterSaysWorking(channelId: string): boolean {
  const row = rosterRow(channelId);
  return (row?.busy ?? false) || (row?.work?.length ?? 0) > 0;
}

function rosterRow(channelId: string): ChannelSummary | undefined {
  return queryClient
    .getQueryData<{ pages: { channels: ChannelSummary[] }[] }>(
      channelKeys.list(),
    )
    ?.pages.flatMap((page) => page.channels)
    .find((channel) => channel.id === channelId);
}

/**
 * The turns the roster says are going on in this conversation. A Bot its Bot asked works out of sight, in a
 * thread of its own, and is not counted.
 */
function rosterTurns(channelId: string): string[] {
  const row = rosterRow(channelId);
  const turns = (row?.work ?? []).filter(({ kind }) => kind !== "handoff");
  return [...(row?.busy ? ["busy"] : []), ...turns.map(({ key }) => key)];
}

/** Whether the Bot has said or done anything since the person last spoke. */
function begunOn(messages: readonly Message[]): boolean {
  return messages
    .slice(messages.findLastIndex(({ role }) => role === "user") + 1)
    .some(
      (message) =>
        message.role === "assistant" &&
        (messageText(message) !== "" || (message.toolCalls?.length ?? 0) > 0),
    );
}

/** Whether a replay has come to something that was not drawn before it began: see `held`. */
function bringsMore(now: readonly Message[], drawn: readonly Message[]) {
  const last = now.at(-1);
  if (!last) return false;
  const before = drawn.find(({ id }) => id === last.id);
  const size = (message: Message) =>
    messageText(message).length +
    (message.role === "assistant"
      ? JSON.stringify(message.toolCalls ?? []).length
      : 0);
  return before === undefined || size(last) > size(before);
}

/**
 * Backstop for a message typed before the runtime agent exists; it must not be discarded.
 */
const SEND_WITHOUT_RUNTIME_AFTER_MS = 1500;

/**
 * How often to ask about a turn this screen lost sight of, and to join it again; see `following`. Sooner
 * the first times: most cuts last a second or two.
 */
const FOLLOW_EVERY_MS = 4_000;
const FOLLOW_SOON_MS = [1_000, 2_000];

/**
 * When to ask about a turn the roster says has started and the server has not: the page that starts one
 * says so before it sends it.
 */
const LOOK_AFTER_MS = [0, 1_000, 2_000, 4_000];

/**
 * How long after the end of a turn begun elsewhere the server is asked once more. A message waiting behind it
 * on the page that began it goes out first, and what waits here waits for that one too.
 */
const ONCE_MORE_AFTER_MS = 1_000;

/**
 * How many times to join a turn begun elsewhere that the joining does not bring here. The server says it is
 * running from the moment it arrives, and there is nothing to join until its agent is ready; on another
 * replica there never is.
 */
const JOINS_ELSEWHERE = 4;

/**
 * A turn going on the server that this screen is not hearing. Of one sent from here, what the server has said
 * of the message (`onSettled`): `lost` from the moment the connection goes until it has answered, when nothing
 * is known; then `taken`, or `asking` while it may be on its way. `elsewhere`: a turn started on another page
 * or device, or by the server itself.
 */
type Following = "lost" | "taken" | "asking" | "elsewhere";

/** What is said of it while none of it can be seen here. Null where a sentence of its own says it (`runError`). */
function followingWords(
  following: Following | null,
  cutOff: boolean,
  botName: string,
  /** By the person, and the server did not answer: it was not the connection that broke off. */
  stopped: boolean,
): string | null {
  // The server has not been heard since, so this is not known: only that it had begun.
  if (cutOff)
    return `网络断了，正在连回去。${botName}可能还在做，先不用重发，连上以后会接着显示。`;
  const why = stopped ? "" : "刚才断了一下，";
  switch (following) {
    case "taken":
      return `${why}你的话${botName}收到了，还在做。做完会出现在这里，不用重发。`;
    case "asking":
      return `${why}正在确认${botName}收到你的话没有，先不用重发。`;
    case "elsewhere":
      return `${botName}正在忙，做完会出现在这里。`;
    default:
      return null;
  }
}

/** What a turn that never left the browser says, with the person's words back in the box. */
const NOT_SENT = "你的消息没有发出去，请重试。";
/**
 * What a card hears of its words when a turn failed before anything was heard of it. `unsent`: it
 * certainly never got there, so what was said is nowhere but on this screen. `unknown`: the line broke
 * first, and the server may be working on it. Null once the server had begun: they are in the conversation.
 */
const heardOf = new WeakMap<Error, SendFailure | null>();
/** Answered by something in front of the server, which gave up on it with the request perhaps passed on. */
const PASSED_ON = [502, 504, 520, 522, 524];
/** What the server says of a turn it never began. Any other error may come from an employee who took it on. */
const NOT_BEGUN: unknown[] = [
  QUOTA_RUN_ERROR_CODE,
  "token_budget_exceeded",
  "model_not_connected",
  CONSENT_DUE,
];

/** 发消息以前，最多花这么久去问没有答案的那几步后来怎样了。 */
const ANSWERS_BEFORE_SEND_MS = 1500;

type ChannelActivitySignature = {
  agentId: string;
  at: string;
  text: string;
};

function sameActivity(
  left: ChannelActivitySignature | null,
  right: ChannelActivitySignature | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.agentId === right.agentId &&
    left.at === right.at &&
    left.text === right.text
  );
}

/**
 * Whether the transcript still waits behind the placeholder.
 *
 * A channel opened from the roster waits for its whole history: the stored thread (`restoring`) and
 * its voice chats. A channel just started from the compose screen has no history; its first message
 * is already in hand and shows at once, not after a voice-chat request with nothing in it.
 *
 * Exported for its tests.
 */
export function historyIsLoading({
  restoring,
  seeded,
  voicePending,
  voiceWaitedOut = false,
}: {
  restoring: boolean;
  seeded: boolean;
  voicePending: boolean;
  /** The voice chats have had their `VOICE_WAIT_MS` since the thread came in. */
  voiceWaitedOut?: boolean;
}): boolean {
  return restoring || (!seeded && voicePending && !voiceWaitedOut);
}

/**
 * How long, once the thread is in, the conversation waits for its voice chats before showing
 * without them. A slow or failing voice service must not hold up text chat; cards that arrive after
 * this join the transcript where they belong.
 */
export const VOICE_WAIT_MS = 1500;

/** Whether `VOICE_WAIT_MS` has passed since `waiting` became true. Reset whenever it is false. */
function useWaitedOut(waiting: boolean, key: string): boolean {
  const [waitedOut, setWaitedOut] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaitedOut(key), VOICE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, key]);
  return waiting && waitedOut === key;
}

export function channelHistoryNotice({
  restoring,
  messageCount,
  lastMessageAt,
  historyAvailability,
  historyReadFailed = false,
  unreadable,
}: {
  restoring: boolean;
  messageCount: number;
  lastMessageAt: string | null;
  historyAvailability: "ready" | "unavailable";
  historyReadFailed?: boolean;
  unreadable: number;
}): string | null {
  if (restoring) return null;

  if (
    historyAvailability === "unavailable" &&
    (historyReadFailed || (messageCount === 0 && lastMessageAt !== null))
  ) {
    return "更早的消息现在读不到，请过一会儿刷新页面。";
  }

  if (unreadable > 0) {
    return unreadable === 1
      ? "有一条更早的消息读不出来，没有显示。这段对话的其余部分是完整的。"
      : `有 ${unreadable} 条更早的消息读不出来，没有显示。这段对话的其余部分是完整的。`;
  }

  return null;
}

/**
 * Insert missing durable messages before their next shared ID, keeping local content and order.
 * A shorter read can still contain missing turns after unreadable rows are filtered out. Without a
 * following shared anchor, append the missing tail: the store cannot place it among local-only rows.
 * Return the original array when nothing was added so refreshes can wait for the store to catch up.
 *
 * ONE KIND OF LOCAL CONTENT GIVES WAY: a Bot's words that the store holds more of. A reply this tab
 * never streamed (a turn the server carried on) is known here only from a read, and a read taken
 * while the platform was still catching up holds it half written. Kept as it was, "...shared with"
 * stayed the reply until the conversation was opened again. Only a reply the stored copy carries on
 * from is replaced, so a read can lengthen what is on screen and never cut it short or change it.
 *
 * Exported for its tests.
 */
export function mergeStoredMessages(
  local: Message[],
  stored: Message[],
): Message[] {
  const localIds = new Set(local.map((message) => message.id));
  /*
   * The store can name a tool call's message differently from the live turn — `assistant-call_1`
   * where the stream said `call_1` — so a stored message whose every call the live turn already
   * holds is that live message, not a missing one. Added as missing, its card was drawn twice.
   */
  const localByCall = new Map<string, string>();
  for (const message of local) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? [])
      localByCall.set(call.id, message.id);
  }
  const heldAs = (message: Message): string | undefined => {
    if (localIds.has(message.id)) return message.id;
    if (message.role !== "assistant" || !message.toolCalls?.length) return;
    const holders = new Set(
      message.toolCalls.map((call) => localByCall.get(call.id)),
    );
    const [holder] = holders;
    return holders.size === 1 ? holder : undefined;
  };
  const seenStored = new Set<string>();
  const before = new Map<string, Message[]>();
  let pending: Message[] = [];
  for (const message of stored) {
    if (seenStored.has(message.id)) continue;
    seenStored.add(message.id);
    const held = heldAs(message);
    if (held !== undefined) {
      if (pending.length > 0) before.set(held, pending);
      pending = [];
    } else {
      pending.push(message);
    }
  }
  const storedById = new Map(stored.map((message) => [message.id, message]));
  let lengthened = false;
  const current = local.map((message) => {
    const later = storedById.get(message.id);
    if (
      message.role !== "assistant" ||
      later?.role !== "assistant" ||
      typeof message.content !== "string" ||
      typeof later.content !== "string" ||
      later.content.length <= message.content.length ||
      !later.content.startsWith(message.content)
    )
      return message;
    lengthened = true;
    return { ...message, content: later.content };
  });
  if (!lengthened && before.size === 0 && pending.length === 0) return local;
  return [
    ...current.flatMap((message) => [
      ...(before.get(message.id) ?? []),
      message,
    ]),
    ...pending,
  ];
}

/**
 * The uploaded id and filename an `Attachment` carries once it is `ready`, read from the
 * `metadata` the composer's `onUpload` stamped on it — see `composer/attachments.ts`. Not the
 * SDK's own `attachment.id`, which is a client-side handle for the upload placeholder rather than
 * the id this deployment stored the file under.
 */
function uploadedAttachment(attachment: Attachment): {
  attachmentId: string;
  filename?: string;
} {
  const metadata = attachment.metadata as
    | { attachmentId?: unknown; filename?: unknown }
    | undefined;
  const attachmentId = metadata?.attachmentId;
  if (typeof attachmentId !== "string") {
    throw new Error("Attachment is missing its uploaded id.");
  }
  const filename =
    typeof metadata?.filename === "string" ? metadata.filename : undefined;
  return filename ? { attachmentId, filename } : { attachmentId };
}

/**
 * One attachment, turned into the part shape a stored message carries.
 *
 * THE MODALITY COMES FROM THE BYTES, NOT FROM `attachment.type`, AND THIS IS THE ONLY PLACE IT CAN.
 *
 * `attachment.type` is the browser's claim, fixed before the upload and never reconciled with what
 * the file turned out to be. The server stopped trusting it — `resolvePart` decides an attachment's
 * modality with `classifyAttachment` on its own sniffed `mimeType` — but that correction lives on
 * the server and never comes back here. What this function writes IS the stored message, so a
 * `document` written here is what every later render of that message reads, for ever: a screenshot
 * whose part the browser mislabelled drew a grey file card over the picture, and the transcript's
 * document probe then paid a whole-file read per render for the privilege.
 *
 * Narrowed through the source union rather than read straight off, for the reason `parkedTiles` in
 * `chat-transcript.tsx` narrows the same field: a `data` source's `mimeType` is `file.type`, the
 * very claim being refused, and only a `url` source has been past the server. `attachmentModality`
 * falls back to the declared type when there is no corroborated one, so an attachment that somehow
 * arrives unuploaded is written exactly as it used to be.
 *
 * The comment this replaces said only "image" and "document" reach here because the composer's
 * upload config accepts no other kind of file. That reason is no longer true — the config's
 * `accept` is now the wildcard, and it is `screenPickedFiles` that holds the line. The conclusion still
 * holds; the justification had rotted, which is why the modality is now derived rather than cast.
 */
function toAttachmentPart(attachment: Attachment) {
  const { attachmentId, filename } = uploadedAttachment(attachment);
  const { source } = attachment;
  const mimeType =
    source.type === "url" && source.mimeType ? source.mimeType : undefined;
  return {
    type: attachmentModality(attachment.type, mimeType),
    source: { type: "url" as const, value: attachmentUrl(attachmentId) },
    metadata: filename ? { attachmentId, filename } : { attachmentId },
  };
}

/**
 * A plain string when there is nothing attached, exactly as every message in every channel has
 * always been sent — never a single-element array wrapping the same text, which every existing
 * reader would take a different path for no gain. With attachments, the text goes first as its
 * own part and is left out entirely when empty, since an empty text part is noise the model has
 * to read past.
 *
 * Exported for the test that pins this wire format. Reaching it through `deliver`/`say` would mean
 * standing up `useAgent`'s runtime, the thread join and the ready/join gates around it just to
 * observe a pure string-in-object-out mapping — none of that machinery bears on what this function
 * decides, so a narrow export is the honest way to test the contract without restructuring the
 * module around a test.
 */
export function toMessageContent(
  trimmed: string,
  attachments: readonly Attachment[],
) {
  if (attachments.length === 0) return trimmed;
  const refs = attachments.map(toAttachmentPart);
  return trimmed ? [{ type: "text" as const, text: trimmed }, ...refs] : refs;
}

/** What the person said, as the conversation holds it, under the id it is asked after by. */
function userMessage(
  id: string,
  text: string,
  attachments: Attachment[],
): Message {
  return {
    id,
    role: "user",
    content: toMessageContent(text.trim(), attachments),
  };
}

/**
 * 新对话交过来的第一条消息（`takeFirstMessage`），拆成这一屏要的三样：先画出来的那一条（`seed`），和发出去时
 * 交给 `say` 的字与附件。带附件时 `seed` 的内容用 `toMessageContent` 拼，和 `say` 发出去的那一条同一个样子，
 * 所以对话接上之后换成服务器那一条时，画面不会变形。
 *
 * 导出只为测试，理由同 `toMessageContent`。
 */
export function firstTurn(
  pending: FirstMessage,
  id: string,
): {
  seed: Message;
  text: string;
  attachments: Attachment[];
  kept?: UnsentMessage;
} {
  const attachments = pending.attachments ?? [];
  const kept = pending.kept ? { kept: pending.kept } : {};
  if (attachments.length === 0) {
    return {
      seed: seedMessage(pending.text, id),
      text: pending.text,
      attachments,
      ...kept,
    };
  }
  return {
    seed: userMessage(id, pending.text, attachments),
    text: pending.text,
    attachments,
    ...kept,
  };
}

/**
 * Why a turn ended without an answer, and what that says about the message that started it: whether it
 * can have reached the Bot, and whether the server said so itself or nobody heard the end of it.
 */
function turnFailed(
  message: string,
  error: unknown,
  startedOnServer: boolean,
  saidByServer: boolean,
): SendFailureError {
  const httpStatus = httpStatusOfError(error);
  const status = httpStatus === undefined ? {} : { httpStatus };
  if (httpStatus === 401)
    return new SendFailureError(
      startedOnServer
        ? DISCONNECTED_UNKNOWN_REASON
        : DISCONNECTED_UNSENT_REASON,
      {
        outcome: startedOnServer ? "unknown" : "unsent",
        accountCut: true,
        ended: true,
        httpStatus,
      },
    );
  if (isAccountCutMessage(message))
    return new SendFailureError(message, {
      // Even one that says nothing was done may be on record in the conversation: it is asked after.
      outcome: "unknown",
      accountCut: true,
      ended: true,
      ...status,
    });
  // 尚未收到 RUN_STARTED 时的 503 是明确拒收：确实没送到。
  const refusedBefore = !startedOnServer && httpStatus === 503;
  return new SendFailureError(refusedBefore ? BUSY_UNSENT_REASON : message, {
    outcome: refusedBefore ? "unsent" : "unknown",
    ended:
      saidByServer ||
      refusedBefore ||
      (error !== undefined && !isUnheard(error)),
    ...status,
  });
}

/** A later run of a turn, which the server did not take: the step before it is done, and nothing came after. */
function notCarriedOn(error: unknown, status: number): string {
  // What the server says of a refusal is for the person when it is one plain sentence; `busy`, and what it
  // says of its own breakdown, are not.
  const { error: said } = ((error as { payload?: unknown } | null)?.payload ??
    {}) as { error?: unknown };
  const why =
    status < 500 &&
    typeof said === "string" &&
    /^[\u4e00-\u9fff][^\n]{0,200}$/.test(said)
      ? said.replace(/[。.]$/, "")
      : undefined;
  return `员工做完一步，服务器没有接着往下做${
    why ? `：${why}` : `（HTTP ${status}）`
  }。先看看做到哪了，要它接着做就说一句「继续」。`;
}
const STOPPED_UNHEARD =
  "你按了停止，服务器一直没有回音，还不知道员工收到没有。连上以后会自己确认，先不用重发。";
const LEFT_ON_A_STEP =
  "断线的时候员工停在这一步上，没有接着做。先看看做到哪了，要它接着做就说一句「继续」。";

/**
 * On a step that waits for the person themselves. Where the request had got to the server the work goes on
 * once they are done; where the line went first nothing was asked, though some steps show a button all the same.
 */
const LEFT_TO_PERSON =
  "断线的时候员工停在等你处理的这一步上。没法处理，或者处理完它没有接着做，就说一句「继续」。";
const WAITS_FOR_PERSON = new Set([
  "computer_request_help",
  "computer_request_secret",
  "computer_request_sign_in",
]);

/** What the Bot said last, when it ends on a step nothing answered. Not one before the last thing said. */
function openStepOf(messages: readonly Message[]) {
  const last = messages.findLast(({ role }) => role !== "tool");
  if (last?.role !== "assistant") return undefined;
  const open = unansweredToolCalls(messages);
  const calls = (last.toolCalls ?? []).filter(({ id }) => open.has(id));
  return calls.length > 0 ? { id: last.id, calls } : undefined;
}

/**
 * Without the answers nobody gave. A stream that closed while the server was on a step leaves its call
 * unanswered here, and the SDK answers it with nothing: the step would read as done, with no output.
 */
function withoutMadeUpAnswers(messages: readonly Message[]): Message[] {
  const servers = new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? (message.toolCalls ?? []).flatMap(({ id, function: { name } }) =>
            isServerHeldTool(name) ? [id] : [],
          )
        : [],
    ),
  );
  return messages.filter(
    (message) =>
      message.role !== "tool" ||
      message.content !== "" ||
      !servers.has(message.toolCallId),
  );
}

/** The messages the Bot has in the conversation now. */
const saidBy = (messages: readonly Message[]): ReadonlySet<string> =>
  new Set(
    messages.flatMap(({ id, role }) => (role === "assistant" ? [id] : [])),
  );

/** What the roster's "last thing said" reads when a message carried no caption. */
function describeAttachments(attachments: readonly Attachment[]): string {
  if (attachments.length === 1) {
    const { filename } = uploadedAttachment(attachments[0]);
    return filename ? `发送了 ${filename}` : "发送了一个附件";
  }
  return `发送了 ${attachments.length} 个附件`;
}

/** The components this deployment's people wrote, which a Bot draws as tools of those names. */
function authoredComponents(): ReadonlySet<string> {
  return new Set(
    (
      queryClient.getQueryData(publishedSandboxedQueryOptions().queryKey) ?? []
    ).map((component) => component.name),
  );
}

/** 侧栏数据里的最近一次压缩。 */
type LastCompaction = NonNullable<SidebarContext["lastCompaction"]>;

/**
 * 这段对话里有没有在等人的：一个没答的问题，或者一张待批准的卡（这段对话里的那一步要人点头，外部员工的
 * 请求许可也在这里）。有就不出下一步提示：人该先处理的是它。
 */
function waitingOnPerson(
  inbox: ApprovalInboxData | undefined,
  channelId: string,
  threadId: string,
): boolean {
  if (!inbox) return false;
  if (conversationQuestion(inbox, channelId, threadId)) return true;
  return inbox.requests.some(
    (request) =>
      request.status === "pending" && request.action.threadId === threadId,
  );
}

/**
 * One channel's conversation with one coworker.
 *
 * The local agent id is channel-scoped so two channels with the same coworker keep separate
 * durable threads.
 */
export function ChannelChat({
  channel,
  runtimeAgentId,
  compactionDivider,
  controlMode = "poll",
}: {
  channel: AgentChannel;
  runtimeAgentId: string;
  /**
   * 默认皮肤的对话侧栏：压缩会话的分隔线怎么画（侧栏里的组件，由路由给）。给了才读最近一次压缩、报对话消息
   * 条数给压缩弹窗、接自动压缩的运行事件。
   */
  compactionDivider?: (compaction: LastCompaction) => ReactNode;
  controlMode?: ComputerControlMode;
}) {
  // The core attaches the frontend tool registry; direct agent runs do not.
  const { copilotkit: copilotCore } = useChatRuntime();
  const accountId = usePageAccount();
  // Mentions are scoped to the channel's permitted agents.
  const { data: agentProfiles } = useQuery(agentListQueryOptions());
  // Groups expand into their members in the `@` menu (spec B1); a failed read just lists no Groups.
  const { data: wakerGroups } = useQuery(wakerGroupsQueryOptions());
  const roster = mentionRoster(agentProfiles, channel.agentIds);
  const botProfile = agentProfiles?.find(
    (profile) => profile.id === runtimeAgentId,
  );
  const workbench = useSkinId() === "xiongbao";
  // 运行事件里的自动压缩只在默认皮肤（给了分隔线的）处理；见 `onCustomEvent`。
  const compactingHere = useRef(false);
  compactingHere.current = compactionDivider !== undefined;
  const localAgentId = channelAgentId(channel.id);
  const { agent, isReady } = useAgent({
    agentId: localAgentId,
    runtimeAgentId,
    threadId: channel.threadId,
    updates: [
      UseAgentUpdate.OnMessagesChanged,
      UseAgentUpdate.OnRunStatusChanged,
    ],
  });
  /*
   * FOR THE AGENT'S TURNS, NOT THE SCREEN'S. A turn goes on after the person leaves this
   * conversation, and a step a rule asks about is still sent to the gate with this conversation,
   * which needs the run's input captured. Leaving lets the observer go, and it stops once the last
   * turn started here (`whileObserved`, below) is over. It used to stop on leaving, and a run that
   * started after that went to the gate under the previous run's id.
   *
   * And the agent is given its own Bot's offer as it is made, so its runs, here or after the person
   * has left, are offered this Bot's tools and never the screen's (`bot-offer.ts`).
   */
  const queries = useQueryClient();
  useEffect(() => {
    offerItsOwnTools(agent, runtimeAgentId, queries);
    return observeApprovalAgent(agent);
  }, [agent, runtimeAgentId, queries]);

  /**
   * First-message seed from the compose screen. It is taken once per mount and retained until the
   * agent has its own messages because joining a fresh thread can temporarily empty the agent.
   */
  const [first] = useState(() => {
    const pending = takeFirstMessage(channel.id);
    return pending ? firstTurn(pending, newId()) : null;
  });
  const seed = first?.seed ?? null;

  /** Cleared by the send-on-mount effect without restarting it. */
  const seedRef = useRef(first);

  /** Promise gate for ordering the first message after the thread join when possible. */
  const openJoinGate = useRef<() => void>(() => {});
  const joinGate = useRef<Promise<void> | null>(null);
  if (joinGate.current === null) {
    joinGate.current = new Promise<void>((resolve) => {
      openJoinGate.current = resolve;
    });
  }
  const joinGatePromise = joinGate.current;

  /**
   * Opened once the join has replayed the thread, or given up, and before history is read. Every
   * read of the store waits for it; see `pull` below.
   */
  const openJoined = useRef<() => void>(() => {});
  const joinedGate = useRef<Promise<void> | null>(null);
  if (joinedGate.current === null) {
    joinedGate.current = new Promise<void>((resolve) => {
      openJoined.current = resolve;
    });
  }
  const joinedPromise = joinedGate.current;
  /** Whether the thread is being joined again: see `following`. */
  const joiningAgain = useRef(false);

  /** Promise gate so messages typed before runtime readiness wait instead of being discarded. */
  const openReadyGate = useRef<() => void>(() => {});
  const readyGate = useRef<Promise<void> | null>(null);
  if (readyGate.current === null) {
    readyGate.current = new Promise<void>((resolve) => {
      openReadyGate.current = resolve;
    });
  }
  const readyGatePromise = readyGate.current;
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;

  /*
   * THE AGENT IS READ WHEN IT IS USED, NEVER CAPTURED BEFORE A WAIT. `useAgent` hands back a
   * provisional agent until the proxied one is registered, and a different object afterwards. The
   * stale one still runs and still reaches the thread, so the answer is stored and shows up on the
   * next reload while the rendered agent sits empty. `say` waits, so it spans that swap.
   */
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const voiceArchive = useVoiceArchive(channel.id);
  const [voiceContextNotice, setVoiceContextNotice] = useState<string | null>(
    null,
  );

  /**
   * History has been asked for and has not arrived. True for a channel opened from the roster, where
   * an empty transcript is also a real answer; false for one started from the compose screen, which
   * already has the message that started it.
   */
  const [restoring, setRestoring] = useState(seed === null);
  /**
   * How many stored turns this app could not read.
   *
   * Held rather than derived, because the transcript is the running agent's once history is handed
   * over: `agent.messages` is what was restored, and what was dropped on the way in is not
   * recoverable from it.
   */
  const [unreadable, setUnreadable] = useState(0);
  const [historyAvailability, setHistoryAvailability] = useState<
    "ready" | "unavailable"
  >("ready");
  const [historyReadFailed, setHistoryReadFailed] = useState(false);
  /**
   * What is on screen is not the whole conversation: its history could not be read. `"refused"` when the
   * server said so itself, and takes no message until it can. Read again before the next one (`deliver`).
   */
  const historyMissing = useRef<"unread" | "refused" | null>(null);
  /** This agent was given it once: a server that refuses a message later takes nothing of it off the screen. */
  const historyWasRead = useRef(false);
  const historyRefused = () => historyMissing.current === "refused";
  // Ahead of the join below, which is told the same way when it cannot replay the conversation.
  useEffect(() => {
    historyWasRead.current = false;
    const subscription = agent.subscribe?.({
      onRunErrorEvent: ({ event }) => {
        if (event.message !== HISTORY_UNREAD) return;
        historyMissing.current = "refused";
        // Said on coming back to a turn: what that went on to do was never brought here.
        if (joiningAgain.current) historyWasRead.current = false;
      },
    });
    return () => subscription?.unsubscribe();
  }, [agent]);
  /**
   * Why the last run ended without an answer, drawn under the transcript.
   *
   * Set by a turn of this mount that fails, and on joining the thread when the history it replays
   * ends in a failed run (`followLastRun`), so the failure is still there after a reload. Cleared by
   * the next turn.
   */
  const [runError, setRunError] = useState<string | null>(null);
  // Mount reads and Bot refreshes share one ordering: only the newest read owns the notice.
  const historyReadVersion = useRef(0);
  useEffect(() => {
    if (isReady) openReadyGate.current();
  }, [isReady]);

  /*
   * 交付闭环的卡（接活回执、延期申请、交付卡、被挡回）：这一轮和回放的历史里服务器放的 `delivery.*` 事件。
   * 在下面连上对话的 effect 之前订阅，回放才交得到它。
   */
  const deliveryEvents = useDeliveryChatEvents(agent, channel.threadId);
  /*
   * 外部员工一轮里的进度、改动和中断卡（Task 12）：从代理的事件流里记下 `acp.*` 的 CUSTOM 事件。一个代理一份，
   * 换了对话就重新记。订阅写在加入线程的那个 effect 前面：`connect` 只把它开始时已有的订阅者交给重放。
   */
  const acpTrackerRef = useRef<{
    agent: unknown;
    tracker: AcpCardTracker;
  } | null>(null);
  if (acpTrackerRef.current?.agent !== agent)
    acpTrackerRef.current = { agent, tracker: createAcpCardTracker() };
  const acpTracker = acpTrackerRef.current.tracker;
  useEffect(() => {
    const subscription = agent.subscribe?.(acpTracker.subscriber);
    return () => subscription?.unsubscribe();
  }, [agent, acpTracker]);
  const acpCards = useSyncExternalStore(
    acpTracker.listen,
    acpTracker.cards,
    acpTracker.cards,
  );
  /*
   * 本轮产物事件（服务器每次 run 收尾前插的 `computer.turn_artifacts`）：和上面一样从事件流里记，订阅要在
   * 加入线程之前，重放的历史才听得到；换线程重新记。
   */
  const turnArtifactEvents = useTurnArtifactEvents(agent, channel.threadId);
  /*
   * 这一轮还有几轮问答没落地（WP-3.2 S1a 的按轮累计）。`say()` 在自增/自减 `turnsRef` 的地方同步这里；
   * 单独一个 ref 是因为阶段计时器建在 `turnsRef` 声明之前，闭包不能引用后声明的绑定。
   */
  const turnsInFlightForStage = useRef(0);
  /*
   * A TURN THIS SCREEN LOST SIGHT OF, OR NEVER SAW BEGIN, GOING ON THE SERVER: the connection went while it
   * ran, or it was started on another page. The conversation counts as busy until it is over, so what is
   * typed meanwhile waits for it rather than cutting it off. The thread is joined again, as opening the
   * conversation does, and the rest of the turn is seen as it happens; while it cannot be, the server is
   * asked every few seconds whether it is over, and then what it wrote is read.
   */
  const [following, setFollowing] = useState<Following | null>(null);
  /** The same, for what cannot wait for the next render: a message on its way out. */
  const followingRef = useRef<Following | null>(null);
  /** How many were followed so far. One may begin before the end of the last has been rendered. */
  const [timesFollowed, setTimesFollowed] = useState(0);
  /** The connection went while the turn was being heard here, or looked for, and the server has not answered since. */
  const [cutOff, setCutOff] = useState(false);
  /**
   * The person stopped a turn that was not begun here. A server that no longer answers must not keep the
   * conversation busy for it: a message still in line asks anew, by itself.
   */
  const stoppedElsewhere = useRef(false);
  /** All of the turn followed is here, and it is only made sure that no other has begun behind it. */
  const [ended, setEnded] = useState(false);
  /**
   * The messages that are waited for, and when each was sent. Once none is left that may have arrived, what
   * runs there is another turn.
   */
  const awaited = useRef(new Map<string, number>());
  /** What was drawn when the thread was joined again: the replay starts from an empty conversation. */
  const [held, setHeld] = useState<Message[] | null>(null);
  const shown =
    held && !bringsMore(agent.messages, held) ? held : agent.messages;
  /*
   * 内置员工这一轮走到哪一段（阶段进度）：段是从这一轮本来就有的事件里推出来的（`RUN_STARTED`／
   * `TOOL_CALL_START`／`TOOL_CALL_RESULT`／`TEXT_MESSAGE_START`／收尾，推法见
   * `lib/channels/run-stage.ts`），这里只记现在这一段。一个代理一份，换了对话就重新记。和上面的外部员工
   * 一样，订阅写在加入线程的 effect 前面，`connect` 只把它开始时已有的订阅者交给重放。
   *
   * 推不出段的轮次——早于本改动的存档、没走这条流的通道——一直是 null，对话照旧画「思考中」/
   * 「<员工名> 正在输入」：回落，不空出一格。
   */
  const stageTrackerRef = useRef<{
    agent: unknown;
    tracker: RunStageTracker;
  } | null>(null);
  if (stageTrackerRef.current?.agent !== agent)
    stageTrackerRef.current = {
      agent,
      tracker: createRunStageTracker(
        () => Date.now(),
        // 断了线、还在服务器上跑的一轮也在飞：接回来时历史从头再放，不算它重新开跑。
        () => turnsInFlightForStage.current + (followingRef.current ? 1 : 0),
      ),
    };
  const stageTracker = stageTrackerRef.current.tracker;
  const follow = useCallback(
    (next: Following | null) => {
      if (next === null) {
        awaited.current.clear();
        stoppedElsewhere.current = false;
        setCutOff(false);
        stageTracker.turnClosed();
      } else if (followingRef.current === null)
        setTimesFollowed((count) => count + 1);
      followingRef.current = next;
      setFollowing(next);
    },
    [stageTracker],
  );
  useEffect(() => {
    const subscription = agent.subscribe?.(stageTracker.subscriber);
    return () => subscription?.unsubscribe();
  }, [agent, stageTracker]);
  const runStage = useSyncExternalStore(
    stageTracker.listen,
    stageTracker.stage,
    stageTracker.stage,
  );
  /*
   * 这一轮从被看见起跑了多久（WP-3.2 S1a）：起点由计时器记（RUN_STARTED 或半路看见的第一个事件），
   * 这里只订阅起点、每秒走一格秒针。没轮在跑时起点是 null，秒针不走，回放的历史一个数都不显。
   */
  const runStartedAt = useSyncExternalStore(
    stageTracker.listen,
    stageTracker.startedAt,
    stageTracker.startedAt,
  );
  const runObserved = useSyncExternalStore(
    stageTracker.listen,
    stageTracker.observedStart,
    stageTracker.observedStart,
  );
  const now = useNow(runStartedAt !== null);
  const runElapsedMs =
    runStartedAt === null ? undefined : Math.max(0, now - runStartedAt);
  /*
   * 员工这一轮跑满了步数被强制收尾（期一）：最后一轮的 `CUSTOM step-limit {steps}`，回答末尾给「已用完 N 步 ·
   * 继续」。新一轮开始就清掉，所以回放到最后只剩最后一轮的。和上面一样，订阅写在加入线程的 effect 前面。
   */
  const stepLimitRef = useRef<{
    agent: unknown;
    tracker: StepLimitTracker;
  } | null>(null);
  if (stepLimitRef.current?.agent !== agent)
    stepLimitRef.current = { agent, tracker: createStepLimitTracker() };
  const stepLimitTracker = stepLimitRef.current.tracker;
  useEffect(() => {
    const subscription = agent.subscribe?.(stepLimitTracker.subscriber);
    return () => subscription?.unsubscribe();
  }, [agent, stepLimitTracker]);
  /*
   * 每段思考服务器记下的起止时刻（期三）：从推理事件上读，回放的也一样，刷新后思考块照样说「思考了 N 秒」。
   * 和上面一样，订阅写在加入线程的 effect 前面。
   */
  useEffect(() => {
    const subscription = agent.subscribe?.(reasoningTimesSubscriber);
    return () => subscription?.unsubscribe();
  }, [agent]);
  const stepLimit = useSyncExternalStore(
    stepLimitTracker.listen,
    stepLimitTracker.steps,
    stepLimitTracker.steps,
  );
  /*
   * 服务器在跑这一轮的电脑工具（期九·四）：部署开了就给下面三样新的界面——到点或被打断时的「继续」、实时画面
   * 按事件弹出、「后台进行中」。没开时一样都不给，对话和以前完全一样。
   */
  const serverRuns = useServerRuns();
  const serverRunsRef = useRef(serverRuns);
  serverRunsRef.current = serverRuns;
  /*
   * 到点、工具轮数用完、进程中途没了（`turn-limit`、`turn-interrupted`）：最后一轮停在哪，回答末尾给「继续」。
   * 和上面的步数一样，订阅写在加入线程的 effect 前面；事件没重放时，最后一条回答就是那句说明，也认。
   */
  const turnStopRef = useRef<{
    agent: unknown;
    tracker: TurnStopTracker;
  } | null>(null);
  if (turnStopRef.current?.agent !== agent)
    turnStopRef.current = { agent, tracker: createTurnStopTracker() };
  const turnStopTracker = turnStopRef.current.tracker;
  useEffect(() => {
    const subscription = agent.subscribe?.(turnStopTracker.subscriber);
    return () => subscription?.unsubscribe();
  }, [agent, turnStopTracker]);
  useEffect(() => {
    turnStopTracker.sync(agent.messages);
  }, [agent.messages, turnStopTracker]);
  const turnStop = useSyncExternalStore(
    turnStopTracker.listen,
    turnStopTracker.stop,
    turnStopTracker.stop,
  );
  /*
   * 实时画面按事件弹出（期九·四）：服务器执行电脑工具，页面不再转发，也就没有「转发前报一声」。改听事件流里
   * `computer_*` 工具开始。回放不报：`live()` 在加入线程回放完（或这一轮留给加入线程接着带）之后才调。
   * 部署没开时这一声不发，页面照旧在转发前报。
   */
  const streamActivityRef = useRef<{
    agent: unknown;
    activity: StreamActivity;
  } | null>(null);
  if (streamActivityRef.current?.agent !== agent)
    streamActivityRef.current = {
      agent,
      activity: createStreamActivity(runtimeAgentId, {
        announce: (botId) =>
          serverRunsRef.current ? reportComputerActivity(botId) : 0,
        withdraw: (botId, announcement) => {
          if (announcement > 0) withdrawComputerActivity(botId, announcement);
        },
      }),
    };
  const streamActivity = streamActivityRef.current.activity;
  useEffect(() => {
    const subscription = agent.subscribe?.(streamActivity.subscriber);
    return () => subscription?.unsubscribe();
  }, [agent, streamActivity]);
  /*
   * 「后台进行中 · 已跑 X 分钟」（期九·四）。起点以服务器说的为准，这个页面自己发出这一轮的时刻次之，半路接上时
   * 看见的起点最后；见 `lib/channels/background-run.ts`。半路接上的起点记在那里，侧栏和顶部才读得到。
   */
  useEffect(() => {
    if (!serverRuns) return;
    observeRun(channel.id, runStartedAt);
    return () => observeRun(channel.id, null);
  }, [serverRuns, channel.id, runStartedAt]);
  const background = useBackgroundRun(channel);
  /*
   * 第一次在后台跑时回答下方的一行提示，只出现一次，本机记着。只在这个页面自己看见这一轮在跑的时候画：服务器说的
   * 那一条是读来的，这一轮刚收尾时它还没刷新，不能拿它撑着一句「跑完会通知你」。
   */
  const backgroundHint = useBackgroundHint(
    background !== null && (runStartedAt !== null || agent.isRunning),
  );
  /** 已经按过「重新派」的中断卡（按卡的 `key`）。 */
  const [acpResent, setAcpResent] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  /*
   * A CONNECTION CAN GO WITHOUT A WORD: nothing more comes over it and nothing says so, and this screen would
   * wait on it for good, with the turn long over. So while a run is on the wire and nothing is heard of it, the
   * server is asked as it is for a turn lost sight of (`following`), and at once when the network is back. Told
   * twice in a row that nothing is going on there, this screen lets the connection go: what was missed then
   * comes as it does for any other connection that was lost.
   *
   * Only while it is quiet: a person's asking is limited, and a reply that streams needs none. Subscribed before
   * the thread is joined, as the ones above are.
   */
  const letGo = useRef(false);
  useEffect(() => {
    let heardAt = 0;
    /** The run has got to the server. Before that a message of this screen's own is only on its way there. */
    let begun = false;
    let asking = false;
    let saidOver = 0;
    const heard = () => {
      heardAt = Date.now();
      saidOver = 0;
    };
    const subscription = agent.subscribe?.({
      onRunInitialized: () => {
        begun = false;
        heard();
      },
      onRunStartedEvent: () => {
        begun = true;
      },
      onEvent: heard,
    });
    const ask = async () => {
      if (asking || !agent.isRunning || (turnsRef.current > 0 && !begun))
        return;
      asking = true;
      const answer = await askAfter(channel.id, new Map()).catch(
        () => undefined,
      );
      asking = false;
      if (!answer || !agent.isRunning) return;
      saidOver = answer.idle ? saidOver + 1 : 0;
      if (saidOver < 2) return;
      letGo.current = true;
      void agent.detachActiveRun();
    };
    const timer = setInterval(() => {
      if (Date.now() - heardAt >= FOLLOW_EVERY_MS) void ask();
    }, FOLLOW_EVERY_MS);
    window.addEventListener("online", ask);
    return () => {
      subscription?.unsubscribe();
      clearInterval(timer);
      window.removeEventListener("online", ask);
    };
  }, [agent, channel.id]);

  /*
   * Join the thread: its history is replayed onto the agent, and a turn still going there is streamed in
   * until it is over. What opening the conversation does, and what a screen that lost a turn does again, so
   * that both come to show the same.
   */
  const joinThread = useCallback(
    async (
      answering: () => boolean,
      onAnswering = () => {},
      deadline = JOIN_DEADLINE_MS,
    ) => {
      // Before the connect: it is handed the subscribers the agent has when it starts.
      const lastRun = followLastRun(agent);
      letGo.current = false;
      streamActivity.replaying();
      let joined: "connected" | "deadline" = "deadline";
      try {
        // Bounded, and finished when it returns; `join-thread.ts` has why that matters.
        joined = await joinWithin({
          // A turn too: restoring a thread can run the calls it left unanswered.
          connect: whileObserved(agent, () =>
            copilotCore.connectAgent({ agent }),
          ),
          deadline: afterMs(deadline),
          detach: () => agent.detachActiveRun(),
          /*
           * A Bot still answering keeps the join, which streams the rest of its reply in. Heard from
           * the replay, or from the roster when the replay is slower than the deadline: a step of
           * 20 lookups replays its calls and the answers so far, and ended at the deadline, the 9
           * still running never reached this screen, the composer sent the next message at once,
           * and it went out saying those 9 had been interrupted. The gateway ends the join itself
           * once the thread's run is over, so a roster that is late to clear cannot hold it open.
           */
          answering: () => lastRun.running() || answering(),
          onAnswering: () => {
            onAnswering();
            // 这一轮还在跑，加入线程接着把后面的事件带来：从这里起的工具调用是正在发生的。
            streamActivity.live();
          },
        });
      } catch {
        /*
         * A join that throws is a join that is over. It must not take the gate with it: everything
         * typed afterwards waits on that gate, so a throw here would silence the conversation
         * rather than degrade it. History is restored below either way.
         */
      } finally {
        lastRun.stop();
        // 回放完了：之后自己发的、服务器接着跑的调用都是正在发生的，可以弹出画面了。
        streamActivity.live();
      }
      // It went while it carried a turn: nothing more of that turn will be heard here.
      const lost = joined === "connected" && lastRun.open();
      if (lost) {
        agent.setMessages(withoutMadeUpAnswers(agent.messages));
        stageTracker.lost();
        setCutOff(true);
      }
      /** It did not come to its end, by itself or because it was ended here: what it brought may stop anywhere. */
      const broken = joined === "deadline" || letGo.current || lastRun.broken();
      return {
        lost,
        broken,
        /*
         * The last run failed, so say so again, as the turn did when it failed. Only from a replay
         * that finished: one ended at the deadline may stop short of the run that answered.
         */
        failure: broken ? null : lastRun.failure(),
      };
    },
    [copilotCore, agent, streamActivity, stageTracker],
  );

  // Join the gateway socket, restore durable history, then release the first-message gate.
  useEffect(() => {
    if (!isReady) return;
    let current = true;
    const version = ++historyReadVersion.current;

    void (async () => {
      const joined = await joinThread(
        () => rosterSaysWorking(channel.id),
        () => {
          if (current) setRestoring(false);
        },
      );
      openJoined.current();
      // Not over a turn already waiting to go, which clears it the moment it starts.
      if (joined.failure !== null && current && turnsRef.current === 0) {
        setRunError((shown) => shown ?? joined.failure);
      }
      if (joined.lost && current) follow(followingRef.current ?? "elsewhere");

      try {
        const stored = await readThreadMessages(
          channel.threadId,
          runtimeAgentId,
        );
        // Nor onto a thread being joined again by now: see `pull` below.
        const isCurrent =
          current &&
          !joiningAgain.current &&
          version === historyReadVersion.current;
        if (isCurrent) {
          // The gateway snapshot can lag the store. Keep its valid local rows even when the
          // corresponding stored row is unreadable, while restoring other readable additions.
          // The snapshot's interfaces are read in the A2UI version the agent SDK reads now, as the
          // store's are (thread-messages.ts), or the local copy kept here would not draw.
          const messages = mergeStoredMessages(
            withCurrentA2uiVersions(agent.messages),
            stored.messages,
          );
          if (messages !== agent.messages) agent.setMessages(messages);
        }
        /*
         * Said on screen rather than only counted. A turn the history store holds and this app cannot
         * parse is left out of the transcript, and a record people read back must not have a hole in
         * it that nothing accounts for. Set even when nothing was restored: a thread whose every turn
         * is unreadable is exactly the case where silence would read as "this conversation is empty".
         */
        if (isCurrent) {
          setUnreadable(stored.unreadable);
          setHistoryAvailability(stored.availability);
          // A gateway snapshot may be partial; neither it nor a later send proves this read succeeded.
          setHistoryReadFailed(stored.availability === "unavailable");
          if (stored.availability === "ready") {
            historyMissing.current = null;
            historyWasRead.current = true;
          } else historyMissing.current ??= "unread";
        }
      } finally {
        // Cleared on failure too: placeholders over an empty transcript promise messages that are
        // never coming.
        if (current) setRestoring(false);
        // Release even on join/restore failure; the gate orders messages, not withholds them.
        openJoinGate.current();
      }
    })();

    return () => {
      current = false;
    };
  }, [
    joinThread,
    follow,
    agent,
    isReady,
    channel.id,
    channel.threadId,
    runtimeAgentId,
  ]);

  /*
   * A turn nobody here streamed, surfaced while the channel is open.
   *
   * A relayed handoff answer runs on the server and lands in this thread with no browser attached.
   * The roster hears about it — the activity socket patches the channel-list cache — but this
   * transcript restores history once, on mount, and would show the new turn only after leaving and
   * coming back. So it watches that same cache: when this channel's `lastMessageAt` advances to a
   * moment a Bot authored, the durable history is read again. Riding the roster's own cache rather
   * than a second subscription means "the sidebar updated" and "the transcript refreshes" are the
   * one signal, and cannot drift apart.
   *
   * The same merge as mount places a recovered durable prefix before its shared local anchors,
   * preserving current content and local-only messages in both the transcript and the next run.
   *
   * Retried briefly, because the roster is patched when the turn is on record with the runner and
   * the platform's read of the thread can be a beat behind it.
   */
  /* The read below, for a turn that ends without the roster saying so: see `carryingOn`. */
  /* Says whether the conversation could be read; one that a newer read overtook says what that one says. */
  /* `joined`: the thread has just been joined to its end, so a read that brings nothing new is not a beat behind. */
  const pullHistoryRef = useRef<
    ((joined?: boolean) => Promise<boolean>) | null
  >(null);
  useEffect(() => {
    const authoredActivity = (): ChannelActivitySignature | null => {
      const cache = queryClient.getQueryData<{
        pages: { channels: ChannelSummary[] }[];
      }>(channelKeys.list());
      const summary = cache?.pages
        .flatMap((page) => page.channels)
        .find((row) => row.id === channel.id);
      // Only a Bot's turn is news here; a person's own line arrives through the run that sent it.
      if (
        !summary ||
        summary.lastMessageAgentId === null ||
        summary.lastMessageAt === null ||
        summary.lastMessage === null
      ) {
        return null;
      }
      return {
        agentId: summary.lastMessageAgentId,
        at: summary.lastMessageAt,
        text: summary.lastMessage,
      };
    };

    const initialActivity = authoredActivity();
    let lastSeen = initialActivity;
    let cancelled = false;

    let newest = Promise.resolve(false);
    const pull = (joined = false): Promise<boolean> => {
      const version = ++historyReadVersion.current;
      const isCurrent = () =>
        !cancelled && version === historyReadVersion.current;
      const read = async (): Promise<boolean> => {
        /*
         * NOT BEFORE THE JOIN HAS REPLAYED THE THREAD. The join (above) rebuilds the transcript by
         * replaying the thread's events onto the messages the agent holds when it starts, and a Bot's
         * reply is built there by adding each piece of text to the message of its id. A read merged in
         * first put that reply on the agent whole, so the replay added it again behind itself: "...
         * I'll wait for your answer.I've asked: ... I'll wait for your answer." in one bubble, until a
         * reload. The roster can announce a Bot's turn at any moment, the moment the conversation
         * opens included, so every read waits for the join to be over.
         */
        await joinedPromise;
        if (!isCurrent()) return false;
        // The same goes for a thread being joined again, and it is read when that is over.
        if (joiningAgain.current) return false;
        let sawReady = false;
        for (const delayMs of [0, 750, 1500]) {
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          if (!isCurrent()) return false;
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
          );
          if (!isCurrent() || joiningAgain.current) return false;
          if (stored.availability === "unavailable") {
            // Only an exhausted refresh with no successful read is a failure to announce. Keep the
            // last known ready notice when the store already answered this refresh cycle.
            if (delayMs === 1500 && !sawReady) {
              setHistoryAvailability("unavailable");
              setHistoryReadFailed(true);
              historyMissing.current ??= "unread";
            }
            continue;
          }
          sawReady = true;
          // A ready read owns the notice even when every readable id is already on screen.
          setUnreadable(stored.unreadable);
          setHistoryAvailability("ready");
          setHistoryReadFailed(false);
          historyMissing.current = null;
          historyWasRead.current = true;
          const current = agentRef.current;
          const messages = mergeStoredMessages(
            withCurrentA2uiVersions(current.messages),
            stored.messages,
          );
          if (messages !== current.messages) current.setMessages(messages);
          else if (!joined) continue;
          return true;
        }
        return sawReady;
      };
      const settled: Promise<boolean> = read().then((done) =>
        newest === settled ? done : newest,
      );
      newest = settled;
      return settled;
    };

    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      const activity = authoredActivity();
      if (activity && !sameActivity(activity, lastSeen)) {
        lastSeen = activity;
        if (sameActivity(selfReportedBotActivity.current, activity)) return;
        void pull();
      }
    });
    /*
     * A turn of this channel that outlived the chat it was started in, finished now. Its reply was stored and never
     * streamed here, so it is read: see `turns-finished-away.ts`.
     */
    const offFinishedAway = onTurnFinishedAway(channel.id, () => void pull());
    pullHistoryRef.current = pull;
    void (async () => {
      await joinGatePromise;
      if (
        !cancelled &&
        initialActivity &&
        !sameActivity(selfReportedBotActivity.current, initialActivity)
      ) {
        void pull();
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe();
      offFinishedAway();
      pullHistoryRef.current = null;
    };
  }, [
    channel.id,
    channel.threadId,
    joinGatePromise,
    joinedPromise,
    runtimeAgentId,
  ]);

  // Tool calls from this conversation act on this coworker's own computer.
  useActiveBot(runtimeAgentId);
  // And what they did there is what the Activity pane beside its screen lists, whichever way they ran.
  useConversationActivity(runtimeAgentId, shown);

  const skillCommands = useSkillCommands(runtimeAgentId);
  /*
   * The model this conversation's Bot answers on. Only a Bot that runs inside XiongBao uses XiongBao's
   * model, so only it gets a picker; a Bot on its own framework picks its own model.
   */
  const models = useEveryModel({
    enabled: botProfile?.runsOnXiongBaoModel === true,
    library: botProfile?.builtIn === true && !botProfile.endpoint,
  });
  const runModel = useConversationModel(channel.id, models);
  /*
   * History is the snapshot, the stored thread AND the voice archive. The transcript shows none of
   * it until all three are in, so it lands once at the bottom instead of drawing the conversation
   * and then splicing call cards into it; the notice waits for the same moment, so it appears in
   * the commit that shows the history rather than a render later, shrinking the view under it.
   */
  const voiceWaitedOut = useWaitedOut(
    !restoring && seed === null && voiceArchive.pending,
    channel.id,
  );
  const historyLoading = historyIsLoading({
    restoring,
    seeded: seed !== null,
    voicePending: voiceArchive.pending,
    voiceWaitedOut,
  });
  const historyNotice = channelHistoryNotice({
    restoring: historyLoading,
    messageCount: shown.length,
    lastMessageAt: channel.lastMessageAt,
    historyAvailability,
    historyReadFailed,
    unreadable,
  });

  /**
   * What became of the last `@` dispatch from this conversation (spec B2): accepted, with where the
   * answer will appear, or refused in the server's own words. The reply itself arrives through the
   * authored-activity refresh below, like a relayed handoff.
   */
  const [dispatchStatus, setDispatchStatus] = useState<{
    tone: "status" | "alert";
    text: string;
  } | null>(null);
  const awaitingReply = useRef(false);
  /**
   * WHY THIS TURN ENDED WITHOUT AN ANSWER, KEPT WHERE `deliver` CAN STILL SEE IT — because the one
   * thing that knows is a subscriber, and the one thing that has to act on it is an `await`.
   *
   * `copilotCore.runAgent` DOES NOT REJECT ON A FAILED RUN. The core's `runAgent` catches
   * everything the agent throws, reports it through `emitError` as `AGENT_RUN_FAILED`, and returns
   * `{ result: undefined, newMessages: [] }` — a value indistinguishable from a run that finished
   * with nothing to say. So a gateway 503, a stream that dies, a model that refuses the request:
   * every one of them arrived here as a resolved promise, and `say` reported success for a turn
   * that never reached the server.
   *
   * WHAT THAT COST, WHICH IS THE REASON THIS EXISTS. `say` resolving is what every caller reads as
   * "it went". The composer clears the box and gives up the chips it was riding; the queue empties
   * into a draft nothing retries; `conversation-view.tsx` never runs either of the failure paths it
   * has written for exactly this. The person is left with the failed turn in the transcript and a
   * notice under it, the words unretryable, and the files behind them staged rows that nothing on
   * any screen points at any more. The notice is honest and everything under it was not.
   *
   * READ OFF THE SAME `fail` THE NOTICE IS, and deliberately not from a second subscription of its
   * own. `fail` already answers the one question a separate subscriber would get wrong: a turn the
   * PERSON stopped also reaches `onRunFailed`, with an abort, and `onStop` clears `awaitingReply`
   * before it — so Stop is not a failure here and nothing restores a draft somebody chose to end.
   *
   * ONE SLOT FOR ONE TURN AT A TIME, the same assumption `awaitingReply` beside it already makes.
   * Two overlapping turns — a component button pressed during a composer send — would have the
   * second clear the first's reason, which reports the earlier turn as successful. That is the
   * pre-existing shape of `awaitingReply`, not a new one, and narrowing it means giving a run a
   * handle that `copilotCore.runAgent` does not hand back.
   */
  const turnFailure = useRef<SendFailureError | null>(null);
  const runStartedOnServer = useRef(false);
  /**
   * The sentence on screen for a turn nobody heard the end of, until the server says what became of it.
   * `stranded`: the turn broke between two of its runs, so unless the server is still on it nothing more
   * comes, and the sentence stays.
   */
  const unheardError = useRef<{
    text: string;
    stranded: boolean;
    /** What the Bot had said by then. Something else in the conversation since is the answer it missed. */
    heard: ReadonlySet<string>;
    /** The server has nothing going on any more: only the conversation itself can take the sentence down. */
    settled?: true;
  } | null>(null);
  /**
   * 下一步提示（输入框里的灰字和上方的按钮）欠这一轮一次：本标签页的一轮有了结果（它自己的 RUN_FINISHED），
   * 或者出错收尾。真正去要是在整轮走完、`say` 收尾的时候（见 `offerNextSteps`）：RUN_FINISHED 到的那一刻
   * 这一趟运行还没收尾（`agent.isRunning` 还是真），一轮里用到浏览器的还会再跑下一趟。
   *
   * `runErrored` 记这一轮出没出过错，和步数用完一起决定结束方式（`endingOf`）。`stoppedByPerson` 记人按了
   * 停止：这一轮不出提示，哪怕停止之后还收到这一趟的收尾事件。三个都在这一轮开始时清零。
   */
  const nextStepsOwed = useRef(false);
  const runErrored = useRef(false);
  const stoppedByPerson = useRef(false);
  const offerNextStepsRef = useRef<() => void>(() => {});
  const settleTurnRef = useRef<(turn: WatchedTurn) => Promise<void>>(
    async () => {},
  );
  const assistantMessagesBeforeRun = useRef<Set<string>>(new Set());
  /** The reply this turn last told the roster about, so a later run of the turn says only what's new. */
  const reportedReply = useRef<string | null>(null);
  /** 服务器说过没有问过本人的那几步：补过「没有执行」就到此为止，不再每句话都重问一遍。 */
  const neverAsked = useRef(new Set<string>());

  /*
   * TWO DIFFERENT FACTS ABOUT ONE TURN, AND NEITHER OF THEM IS `agent.isRunning`.
   *
   * `turnsInFlight` counts what a person would call the Bot having the turn: from the moment `say`
   * is entered until the whole thing has come back, browser actions in the middle included. It is
   * what decides whether the next thing typed is sent or parked, and what tells the queue its wait
   * is over.
   *
   * `runsInFlight` counts what Stop can actually reach: the run `copilotCore.runAgent` opens, and
   * nothing before it. A turn can be in flight for a second and a half before that, while `say`
   * waits for the runtime agent, and a Stop drawn in that window aborts a controller nobody has
   * made yet.
   *
   * `agent.isRunning` looks like both and is neither. It reports the run on the wire, and a turn
   * that touches the browser is several runs in a row: the Bot asks for a click, the run ENDS so
   * the browser can answer it, and another run starts carrying the answer. The agent reports itself
   * idle in every one of those gaps — the truth about the wire and a lie about the turn. XiongBao
   * registers every computer tool as a frontend tool, so the gaps open on ordinary work rather than
   * on some edge case, and anything keyed on the turn ending fires in the middle of one instead.
   *
   * Counters rather than booleans because nothing stops a second turn being started from a
   * component button while the first is still going, and two overlapping turns must not have the
   * first one to finish declare the conversation idle.
   */
  const [turnsInFlight, setTurnsInFlight] = useState(0);
  /* Authoritative once this screen unmounts, where `setTurnsInFlight` becomes a no-op. */
  const turnsRef = useRef(0);
  /** How many were begun here so far: what is read after one of them may be the next one's already. */
  const turnsBegun = useRef(0);
  /** Whether this chat is still on screen, for a turn that finishes after it closed. */
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  const [runsInFlight, setRunsInFlight] = useState(0);

  /** Whether a turn has this conversation: one of this screen's own, one it is joined to, or one it follows. */
  const occupied = () =>
    turnsRef.current > 0 ||
    agentRef.current.isRunning ||
    followingRef.current !== null;
  const readAgain = useCallback(
    async (joined = false) => {
      void queryClient.invalidateQueries({
        queryKey: channelKeys.detail(channel.id),
      });
      void queryClient.invalidateQueries({ queryKey: channelKeys.list() });
      return (await pullHistoryRef.current?.(joined)) ?? false;
    },
    [channel.id],
  );
  const looking = useRef(false);
  /** Ask whether the turn the roster speaks of is going in this conversation, and follow it if so. */
  const look = async () => {
    if (looking.current) return;
    looking.current = true;
    try {
      for (const wait of LOOK_AFTER_MS) {
        if (wait > 0) await afterMs(wait);
        const going = () =>
          onScreen.current && !occupied() && rosterTurns(channel.id).length > 0;
        if (!going()) return;
        let cut = false;
        const running = await askAfter(channel.id, new Map()).then(
          ({ idle }) => !idle,
          // Cut off, or asked too often for now: no answer, so the roster is believed until there is one, and
          // what is said meanwhile waits for it. Turned down is an answer: there is nothing here to follow.
          (error) => {
            cut = isUnheard(error);
            return cut || httpStatusOfError(error) === 429;
          },
        );
        if (!going()) return;
        if (running) {
          follow("elsewhere");
          return setCutOff(cut);
        }
      }
    } finally {
      looking.current = false;
    }
  };
  const lookRef = useRef(look);
  lookRef.current = look;
  /** What the Bot said last before the connection went, when it ended there on a step this screen was to take. */
  const [leftOn, setLeftOn] = useState<string | null>(null);
  /**
   * A turn this screen lost sight of is over, and what it wrote has been read. Said of it now is only what
   * is still so: it answered after all, or it stopped on a step that this screen was to take. Nothing is said of
   * a step once the next turn has begun (`begun`: as many as there were when this one ended).
   */
  const afterLost = useCallback(
    async (begun: number) => {
      const unheard = unheardError.current;
      if (
        unheard?.settled &&
        agentRef.current.messages.some(
          ({ id, role }) => role === "assistant" && !unheard.heard.has(id),
        )
      ) {
        unheardError.current = null;
        setRunError((shown) => (shown === unheard.text ? null : shown));
      }
      const movedOn = () =>
        turnsBegun.current !== begun || stoppedByPerson.current;
      const step = openStepOf(agentRef.current.messages);
      if (!step || movedOn()) return;
      // One put to the person has its card, and the server takes it from there.
      const inbox = await queryClient
        .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
        .catch(() => undefined);
      if (
        !inbox ||
        movedOn() ||
        waitingOnPerson(inbox, channel.id, channel.threadId) ||
        inbox.requests.some(({ action }) =>
          step.calls.some(({ id }) => id === action.toolCallId),
        )
      )
        return;
      setLeftOn(step.id);
      if (unheard && unheard === unheardError.current)
        setRunError((shown) => (shown === unheard.text ? null : shown));
    },
    [channel.id, channel.threadId],
  );
  /** The first message, drawn before the agent has it, turned out never to have arrived. */
  const [seedMissing, setSeedMissing] = useState(false);
  /** A message that is not part of the conversation after all: it is on the list of what was not sent. */
  const takeOut = useCallback((ids: readonly string[]) => {
    const gone = new Set(ids);
    const current = agentRef.current;
    const kept = current.messages.filter(({ id }) => !gone.has(id));
    if (kept.length < current.messages.length) current.setMessages(kept);
    setSeedMissing(true);
  }, []);
  const place = useMemo<UnsentPlace | null>(
    () => (accountId ? { accountId, channelId: channel.id } : null),
    [accountId, channel.id],
  );
  /** Ask again now, rather than when the next time comes: see the effect below. */
  const askNow = useRef(() => {});
  /** What the server said of messages nobody had heard back about: see `lib/channels/unsent.ts`. */
  const onSettled = useCallback(
    (settled: Settled) => {
      const now = followingRef.current;
      const answered = [...settled.taken, ...settled.missing];
      const ours =
        awaited.current.size === 0 ||
        answered.some((id) => awaited.current.has(id));
      if (settled.idle || settled.running || answered.length > 0)
        setCutOff(false);
      for (const id of settled.missing) awaited.current.delete(id);
      for (const { id, since } of settled.waiting)
        awaited.current.set(id, since);
      if (settled.running)
        follow(
          settled.taken.length > 0 || now === "taken" ? "taken" : "asking",
        );
      else if (settled.elsewhere) follow(now ?? "elsewhere");
      else if (
        (now === "lost" || now === "asking") &&
        !settled.idle &&
        awaited.current.size === 0
      ) {
        // None of it arrived. What runs there is another turn, followed as any begun elsewhere is.
        follow(null);
        void lookRef.current();
      }
      if (settled.missing.length > 0) takeOut(settled.missing);
      if (settled.idle)
        for (const id of settled.taken) turnWentThrough(channel.id, id);
      if (now !== null) askNow.current();
      else if (settled.idle && settled.taken.length > 0) void readAgain();
      const unheard = unheardError.current;
      if (unheard === null || unheard.settled || answered.length === 0 || !ours)
        return;
      if (unheard.stranded && settled.idle && now === "lost") {
        unheard.settled = true;
        return;
      }
      unheardError.current = null;
      setRunError((shown) => (shown === unheard.text ? null : shown));
    },
    [channel.id, follow, readAgain, takeOut],
  );
  const reportReplyRef = useRef<() => void>(() => {});
  /** Whether the turn followed is one sent from this screen, whose end is this screen's to tell. */
  const lostOurs = useRef(false);
  /** The turn followed is over, and what it came to is here (`joined`), or is read now. */
  const caughtUp = (joined: boolean) => {
    const begun = turnsBegun.current;
    const sentHere = followingRef.current !== "elsewhere";
    follow(null);
    if (lostOurs.current) {
      lostOurs.current = false;
      reportReplyRef.current();
      // Said when the connection went, and likely not heard.
      void setChannelBusy({ channelId: channel.id, busy: false });
    }
    offerNextStepsRef.current();
    void readAgain(joined).then((read) => {
      if (read && sentHere) return afterLost(begun);
    });
    // Another may have begun as this one ended.
    if (rosterTurns(channel.id).length > 0) void look();
  };
  const caughtUpRef = useRef(caughtUp);
  caughtUpRef.current = caughtUp;
  const isFollowing = following !== null;
  /*
   * Asked by the messages themselves, not read off what is kept of them: another window may have heard first,
   * or the person taken the row away, and their turn goes on all the same, to be shown and stopped here.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: `timesFollowed` starts it over for the next turn.
  useEffect(() => {
    if (!isFollowing) return;
    let over = false;
    let wake = () => {};
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    const now = () => wake();
    askNow.current = now;
    window.addEventListener("online", now);

    const joinAgain = async (running: boolean) => {
      const drawn = withoutMadeUpAnswers(agentRef.current.messages);
      joiningAgain.current = true;
      setHeld(drawn);
      const from = Date.now();
      const deadline = running ? JOIN_DEADLINE_MS : CATCH_UP_DEADLINE_MS;
      try {
        const joined = await joinThread(() => running, undefined, deadline);
        // Left alone past the deadline, it was carrying the turn.
        const carried = Date.now() - from >= deadline;
        const { messages } = agentRef.current;
        const brought = bringsMore(messages, drawn);
        const asked = drawn.findLast(({ role }) => role === "user")?.id;
        // Cut short, or brought only the turns before this one: what was drawn stays.
        if (
          running || joined.broken
            ? !brought
            : asked !== undefined && !messages.some(({ id }) => id === asked)
        )
          agentRef.current.setMessages(drawn);
        // How the turn ended, where this brought its end. A sentence of a turn nobody heard the end of is
        // `onSettled`'s to take down.
        if (!over && !joined.broken && (carried || !running)) {
          const { failure } = joined;
          if (failure !== null) {
            unheardError.current = null;
            setRunError(
              begunOn(messages) && !isAccountCutMessage(failure)
                ? begunBeforeItBroke(failure)
                : failure,
            );
          } else if (unheardError.current === null) setRunError(null);
          runErrored.current =
            failure !== null || unheardError.current !== null;
        }
        return { ...joined, carried, brought };
      } finally {
        joiningAgain.current = false;
        setHeld(null);
      }
    };

    void (async () => {
      /** How many times in a row joining has not brought the turn here. */
      let misses = 0;
      /** Whether the thread has gone on since this screen last had all of it. */
      let behind = true;
      /** How many times it would not be joined, with the turn over. */
      let unread = 0;
      /** The server has been asked once more since the turn was over: see `ONCE_MORE_AFTER_MS`. */
      let askedOnceMore = false;
      for (let tries = 0; !over; tries += 1) {
        // A turn of this screen's own is on its way out, or the thread is being joined already.
        const busy = turnsRef.current > 0 || agentRef.current.isRunning;
        const answer = busy
          ? undefined
          : await askAfter(channel.id, awaited.current).catch((error) =>
              // The conversation is gone, or not this person's to read: nothing of it is waited for.
              error instanceof RequestError && error.status === 404
                ? CONVERSATION_GONE
                : undefined,
            );
        if (over) return;
        if (answer) {
          setCutOff(false);
          onSettled(answer);
          if (place) forgetArrived(place, answer.taken);
          if (followingRef.current === null) return;
          if (answer.idle) stoppedElsewhere.current = false;
        } else if (!busy && stoppedElsewhere.current) return follow(null);
        if (answer?.idle) {
          if (behind && answer !== CONVERSATION_GONE) {
            behind = (await joinAgain(false)).broken;
            if (over) return;
          }
          if (
            !behind &&
            !askedOnceMore &&
            followingRef.current === "elsewhere"
          ) {
            askedOnceMore = true;
            setEnded(true);
            await pause(ONCE_MORE_AFTER_MS);
            continue;
          }
          // Not to be joined twice over, though the server answers: it is read then, not waited for.
          if (!behind || answer === CONVERSATION_GONE || ++unread > 1)
            return caughtUpRef.current(!behind);
        } else if (answer) {
          behind = true;
          askedOnceMore = false;
          setEnded(false);
          const elsewhere = followingRef.current === "elsewhere";
          // One that is still on its way has nothing to join yet.
          if (
            followingRef.current !== "asking" &&
            misses < (elsewhere ? JOINS_ELSEWHERE : 1)
          ) {
            const joined = await joinAgain(true);
            if (over) return;
            if (joined.carried) tries = 0;
            if (joined.carried && !joined.lost && !joined.broken)
              stoppedElsewhere.current = false;
            // A turn over in a moment is brought whole, and nothing is carried.
            if (joined.carried || joined.brought) misses = 0;
            if (!joined.broken && !joined.lost) {
              behind = !joined.carried;
              setEnded(joined.carried);
              if (!joined.carried && !joined.brought) misses += 1;
              // Over by now, most likely.
              if (misses < 2) continue;
            }
          }
        }
        await pause(FOLLOW_SOON_MS[tries] ?? FOLLOW_EVERY_MS);
      }
    })();
    return () => {
      over = true;
      wake();
      setEnded(false);
      window.removeEventListener("online", now);
    };
  }, [
    isFollowing,
    timesFollowed,
    channel.id,
    follow,
    onSettled,
    joinThread,
    place,
  ]);

  /*
   * A turn started on another page or device, or by the server itself (a routine, a message from a chat app).
   * The roster hears of it, so this watches the roster's cache, as the refresh above does, and the server
   * says whether the turn is this conversation's to follow.
   */
  useEffect(() => {
    let seen: string[] = [];
    let unsubscribe = () => {};
    let over = false;
    const check = () => {
      const turns = rosterTurns(channel.id);
      if (turns.some((turn) => !seen.includes(turn))) void lookRef.current();
      seen = turns;
    };
    // Opening the conversation joins it, and a turn going on then comes in with that.
    void joinGatePromise.then(() => {
      if (over) return;
      check();
      unsubscribe = queryClient.getQueryCache().subscribe(check);
    });
    const again = () => void lookRef.current();
    window.addEventListener("online", again);
    return () => {
      over = true;
      unsubscribe();
      window.removeEventListener("online", again);
    };
  }, [channel.id, joinGatePromise]);

  /*
   * THE THIRD FACT: THE SERVER HAS THE TURN. When the person answers an approval, the run that asked
   * has already ended here (it stopped on the interrupt), and the server runs the action and carries
   * the conversation on in a turn no browser streams. Neither counter above sees it and neither does
   * `agent.isRunning`, so the conversation sat idle, with no "Thinking" and no Stop, for as long as
   * the Bot went on working: found on the Mac, after Allow once on a Google Maps step.
   *
   * Read from the approval itself, which the server marks `completed` only once that turn has ended,
   * so it is the same record whichever tab or device decided it. Polled faster while it is going, so
   * the conversation stops saying it is working soon after it is done.
   */
  const carryingOn =
    useQuery({
      ...approvalInboxOptions(),
      select: (inbox) => carryingOnAfterApproval(inbox, channel.threadId),
      refetchInterval: (query) =>
        carryingOnAfterApproval(query.state.data, channel.threadId)
          ? 2_000
          : 10_000,
    }).data === true;
  /*
   * When the server's turn ends, what it wrote is read, whether or not the roster says the Bot
   * replied. A turn the person stopped has no reply to announce, and what it said before the Stop
   * would otherwise appear only when the conversation was opened again.
   */
  const wasCarryingOn = useRef(false);
  useEffect(() => {
    if (wasCarryingOn.current && !carryingOn) void pullHistoryRef.current?.();
    wasCarryingOn.current = carryingOn;
  }, [carryingOn]);

  /**
   * Tell the roster what was just said. Failures here must not block the conversation.
   */
  const recordActivity = useMutation(recordChannelActivityMutationOptions());
  const selfReportedBotActivity = useRef<ChannelActivitySignature | null>(null);

  const report = (text: string, agentId: string | null) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const at = new Date().toISOString();
    if (agentId !== null) {
      selfReportedBotActivity.current = { agentId, at, text: trimmed };
    }
    recordActivity.mutate({
      agentId,
      at,
      channelId: channel.id,
      text: trimmed,
    });
  };
  const reportRef = useRef(report);
  reportRef.current = report;
  /** Tell it what the Bot said in this turn: its words, or what it drew when it said nothing. */
  const reportReply = () => {
    const reply = runReply(
      agentRef.current.messages,
      assistantMessagesBeforeRun.current,
      authoredComponents(),
    );
    if (!reply || reply.id === reportedReply.current) return;
    reportedReply.current = reply.id;
    reportRef.current(reply.text, runtimeAgentId);
  };
  reportReplyRef.current = reportReply;

  /**
   * Everything `say` does once it has something worth sending, split out so the counter it is
   * wrapped in covers every way out of here, a throw included.
   */
  const deliver = async (
    trimmed: string,
    attachments: Attachment[],
    /** Watched from here, so its end is seen whether or not this screen is still up. */
    turn: WatchedTurn,
    sent?: Message,
  ) => {
    // Wait briefly for the runtime agent instance before adding the message.
    if (!isReadyRef.current) {
      await Promise.race([
        readyGatePromise,
        afterMs(SEND_WITHOUT_RUNTIME_AFTER_MS),
      ]);
    }

    /*
     * EVERY TURN WAITS FOR THE JOIN, not just the first of a new channel: a message added while the
     * connect is in flight is erased by it either way. Unbounded only in appearance — the join
     * effect bounds itself and opens this gate from a `finally`. If that effect never ran there is
     * no runtime agent, and no connect in flight to wait on.
     */
    if (isReadyRef.current) {
      await joinGatePromise;
    }

    // Every wait is behind us, so this is the agent the screen is actually rendering. Read once and
    // used throughout, so the message, the repair and the run cannot land on two different agents.
    // Give initial voice history time to restore, while keeping ordinary chat usable on failure.
    setVoiceContextNotice(null);
    let voiceHistoryTimer: ReturnType<typeof setTimeout> | undefined;
    const priorCalls = await Promise.race([
      loadVoiceArchive(channel.id),
      new Promise<never>((_resolve, reject) => {
        voiceHistoryTimer = setTimeout(
          () => reject(new Error("Voice history timed out")),
          2000,
        );
      }),
    ])
      .catch(() => {
        setVoiceContextNotice(
          "通话里说过的内容没能带进来，你可能需要再说一遍。",
        );
        return cachedVoiceArchive(channel.id);
      })
      .finally(() => clearTimeout(voiceHistoryTimer));
    const target = agentRef.current;
    /*
     * THE HISTORY THAT COULD NOT BE READ IS READ AGAIN FIRST. The Bot is told what this screen holds, so a
     * message sent without it was answered as the first of a new conversation, long after the server could
     * read the rest. While it still cannot be read, a server that said so takes no message, and none is sent
     * from a screen that never had it; any other failure is this screen's alone, and is no reason to keep
     * somebody from talking.
     */
    if (historyMissing.current) {
      const stored = await readThreadMessages(channel.threadId, runtimeAgentId);
      if (stored.availability === "ready") {
        target.setMessages(
          mergeStoredMessages(
            withCurrentA2uiVersions(target.messages),
            stored.messages,
          ),
        );
        setUnreadable(stored.unreadable);
        setHistoryAvailability("ready");
        setHistoryReadFailed(false);
        historyMissing.current = null;
        historyWasRead.current = true;
      } else if (historyRefused() && !historyWasRead.current) {
        setRunError(HISTORY_UNREAD);
        // It never left this page: whoever sent it offers it again, and nobody is told that it is being done.
        throw new SendFailureError(HISTORY_UNREAD, {
          outcome: "unsent",
          ended: true,
        });
      } else {
        // Whether it takes messages again is the server's to say.
        historyMissing.current = "unread";
      }
    }
    /*
     * A call this screen holds no answer for is answered from the stored thread first, so the repair
     * further down only ever explains a call nothing answered. Before this message is added, so each
     * answer goes in beside its call rather than after the person's words. See `withStoredAnswers`.
     */
    const lacking = unansweredToolCalls(target.messages, neverAsked.current);
    let asked: ReadonlyMap<string, string | null> = new Map();
    if (lacking.size > 0) {
      /*
       * 问过本人的那几步，服务器知道后来怎样了。问不到就都当作还没有结果，只叫员工别重复，下一句话再问。
       * 排在读对话前面：这里说已经了结的一步，对话里该有的答案在后面那一读里一定已经有了。
       */
      const known = await stepAnswers(
        channel.threadId,
        [...lacking],
        ANSWERS_BEFORE_SEND_MS,
      );
      asked = known ?? new Map([...lacking].map((call) => [call, null]));
      if (known)
        for (const call of lacking)
          if (!known.has(call)) neverAsked.current.add(call);
      const stored = await readThreadMessages(
        channel.threadId,
        runtimeAgentId,
      ).catch(() => null);
      if (stored?.availability === "ready") {
        const answered = withStoredAnswers(
          target.messages,
          stored.messages,
          neverAsked.current,
        );
        if (answered !== target.messages) target.setMessages(answered);
      }
    }
    const existingMessageIds = new Set(
      target.messages.map((message) => message.id),
    );

    setRunError(null);
    turnFailure.current = null;
    unheardError.current = null;
    runStartedOnServer.current = false;
    runErrored.current = false;
    nextStepsOwed.current = false;
    stoppedByPerson.current = false;
    reportedReply.current = null;
    assistantMessagesBeforeRun.current = new Set(
      target.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.id),
    );
    awaitingReply.current = true;

    /*
     * A `/` skill is not sent from here. The chip is already the start of `trimmed` as
     * `/<command>`, and the server finds it there and gives the Bot the skill's instructions
     * (server/src/plugins/picked-skill.ts); a system row written here would not be
     * read as an instruction.
     */
    const voiceHistory = voiceArchiveContext(priorCalls);
    // Older development calls used a system row, which built-in agents discard.
    const previousVoiceContextId = `voice-history:${channel.id}`;
    if (
      target.messages.some((message) => message.id === previousVoiceContextId)
    )
      target.setMessages(
        target.messages.filter(
          (message) => message.id !== previousVoiceContextId,
        ),
      );

    const message = sent ?? userMessage(newId(), trimmed, attachments);
    const sentAt = Date.now();
    target.addMessage(message);
    report(trimmed || describeAttachments(attachments), null);

    // Providers reject later turns if prior tool calls have no result; repair before sending.
    const repaired = repairUnansweredToolCalls(target.messages, undefined, {
      asked,
      neverAsked: neverAsked.current,
    });
    if (repaired !== target.messages) {
      target.setMessages(repaired as typeof target.messages);
    }

    // A wait the server already answered must not hold this message back. See the module.
    releaseServerOwnedInterrupts(target);
    /*
     * Whether the run got past the agent's own checks and left the browser. One refused there (an
     * interrupt something else still waits on) never reaches a subscriber's `onRunFailed`, and
     * `copilotCore.runAgent` resolves as if it had answered, so without this the message was counted
     * as sent: the box emptied, and the words were gone on the next reload.
     */
    let started = false;
    /** And past the server's: it began the run, so the message is in the conversation it keeps. */
    let onServer = false;
    /** Something answered, and it was not taken on. */
    let refused = false;
    /*
     * And how the last run of this turn ended, heard here as well as by the effect below: that one goes
     * with the screen, and a turn that broke off after the person had walked to another conversation was
     * counted as sent, its words gone for good.
     */
    let over = true;
    /** The run now under way got to the server. One before it in this turn may have, when this one did not. */
    let arrived = false;
    /** It ended on something that is put to the person. */
    let interrupted = false;
    /** It was called off before its end: by the person's Stop, or for what was said from somewhere else. */
    let calledOff = false;
    let stranded = false;
    let missed: SendFailureError | null = null;
    /** The Bot said or did something in this turn. Not read off the messages: others' arrive meanwhile. */
    let begun = false;
    const watching = target.subscribe({
      onTextMessageStartEvent: () => {
        begun = true;
      },
      onToolCallStartEvent: () => {
        begun = true;
      },
      // A customer's own Bot may hand over the whole conversation at once, and say nothing before that.
      onMessagesSnapshotEvent: ({ event }) => {
        begun ||= event.messages.some(
          (message) =>
            message.role === "assistant" &&
            !existingMessageIds.has(message.id) &&
            (messageText(message) !== "" ||
              (message.toolCalls?.length ?? 0) > 0),
        );
      },
      onRunInitialized: () => {
        started = true;
        arrived = false;
      },
      onRunStartedEvent: () => {
        onServer = true;
        arrived = true;
        over = false;
      },
      onRunFinishedEvent: ({ event }) => {
        over = true;
        const end = (event as { outcome?: { type?: unknown } }).outcome?.type;
        interrupted = end === "interrupt";
        calledOff = end === "cancelled";
      },
      onRunErrorEvent: ({ event }) => {
        over = true;
        refused = NOT_BEGUN.includes(event.code);
        missed = turnFailed(runErrorReason(event), event, onServer, true);
      },
      onRunFailed: ({ error }) => {
        // It had come to its end before the connection went: nothing of it is missing. Unless it ended on a
        // step this screen takes, which it does only after a run that came through whole.
        const finished = arrived && over;
        if (finished && (interrupted || !openStepOf(target.messages))) return;
        // Nor anything more to come: that, or a later run that the server had not begun.
        stranded = finished || (onServer && !arrived);
        over = true;
        const status = httpStatusOfError(error);
        refused = status !== undefined && !PASSED_ON.includes(status);
        const turnedDown =
          stranded && status !== undefined && status !== 401
            ? notCarriedOn(error, status)
            : undefined;
        // The server has the words of a turn it does not carry on: they are not handed back to be sent again.
        missed ??= turnFailed(
          turnedDown ?? stoppedReason(error),
          turnedDown ? undefined : error,
          onServer,
          false,
        );
      },
    });
    const unwatch = turn.watch(target);
    setRunsInFlight((count) => count + 1);
    try {
      await withVoiceContext(copilotCore, target.agentId, voiceHistory, () =>
        whileObserved(target, () => copilotCore.runAgent({ agent: target })),
      );
    } finally {
      watching.unsubscribe();
      unwatch();
      setRunsInFlight((count) => count - 1);
    }
    // The server took nothing of it, so neither is it part of the conversation: sent again, it would be there twice.
    if (historyRefused() && target.messages.at(-1)?.role === "user")
      target.setMessages(target.messages.slice(0, -1));
    // And it is certain that it did not: no need to ask, nor to say that nobody knows.
    if (historyRefused() && !onServer && turnFailure.current !== null)
      turnFailure.current = new SendFailureError(HISTORY_UNREAD, {
        outcome: "unsent",
        ended: true,
      });
    if (!started && turnFailure.current === null && awaitingReply.current) {
      awaitingReply.current = false;
      // It never left this browser, so it is not part of the conversation: the words go back in the box.
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      turnFailure.current = new SendFailureError(NOT_SENT, {
        outcome: "unsent",
        ended: true,
      });
      setRunError(NOT_SENT);
    }
    /*
     * The stream closed with the run still going, and nothing said so: the server, or a proxy, hung up. Or
     * before it had said a word of the run, the first of this turn or a later one: that is how the server ends
     * what is open when a sign-in ends, and the run may be going on there, or never have been begun.
     */
    if (!over || (started && !arrived && missed === null)) {
      stranded = onServer && !arrived;
      missed = turnFailed(CONNECTION_LOST, undefined, onServer, false);
    }
    /*
     * `fail` below hears a connection go in the first run of a turn only, and only while this screen is open.
     * A turn that breaks off later has broken off all the same, unless the person stopped it.
     */
    const unnoticed = missed as SendFailureError | null;
    /** It broke off while the Bot was on it. Not an error: this screen is not hearing it, and joins it again. */
    const cut = arrived && !stranded;
    if (
      unnoticed !== null &&
      turnFailure.current === null &&
      !stoppedByPerson.current
    ) {
      awaitingReply.current = false;
      runErrored.current = true;
      turnFailure.current = unnoticed;
      unheardError.current =
        unnoticed.ended || cut
          ? null
          : {
              text: unnoticed.message,
              stranded,
              heard: saidBy(target.messages),
            };
      if (unnoticed.ended || !cut) setRunError(unnoticed.message);
      if (unnoticed.httpStatus === 401) void checkSession();
    }
    /*
     * Stopped before the server had said a word of it: it may never have left this browser, and then the
     * only place that has the person's words is this screen, until the next reload. Asked after like one
     * whose connection went.
     */
    if (stoppedByPerson.current && !onServer && turnFailure.current === null) {
      turnFailure.current = new SendFailureError(STOPPED_UNHEARD, {
        outcome: "unknown",
      });
      unheardError.current = {
        text: STOPPED_UNHEARD,
        stranded: false,
        heard: saidBy(target.messages),
      };
      setRunError(STOPPED_UNHEARD);
    }

    const failure = turnFailure.current as SendFailureError | null;
    if (failure !== null) {
      // Nobody heard its end: it may be going on there. Before this turn stops counting as busy here, or
      // what waits behind it would go out at once and cut it off.
      if (!failure.ended && failure.outcome === "unknown") {
        awaited.current.set(message.id, sentAt);
        lostOurs.current = true;
        nextStepsOwed.current = true;
        if (cut) {
          target.setMessages(withoutMadeUpAnswers(target.messages));
          stageTracker.lost();
          setCutOff(true);
        }
        follow(followingRef.current ?? "lost");
      }
      // Refused outright: the next turn must not hand it over while the person is told it never went.
      if (failure.outcome === "unsent") takeOut([message.id]);
      /*
       * The words of a turn the server ended with an error go back to where they were sent from, as if
       * they had never left. When the Bot had begun on them, sending them again does the same work
       * twice, so it is said, here and to whoever sent them.
       */
      const told = begun && failure.ended && !failure.accountCut;
      const reason = told
        ? begunBeforeItBroke(failure.message)
        : failure.message;
      if (told)
        setRunError((shown) => (shown === failure.message ? reason : shown));
      const broke = told ? new SendFailureError(reason, failure) : failure;
      heardOf.set(
        broke,
        onServer && !failure.accountCut
          ? null
          : refused || !started || failure.outcome === "unsent"
            ? "unsent"
            : "unknown",
      );
      throw broke;
    }
    if (calledOff && !stoppedByPerson.current)
      turnTakenOver(channel.id, message.id, sentAt);
    else if (sent) turnWentThrough(channel.id, message.id);
    return target.messages
      .filter(
        (message) =>
          message.role === "assistant" && !existingMessageIds.has(message.id),
      )
      .map(messageText)
      .filter(Boolean)
      .join("\n\n");
  };

  /**
   * What became of the last message is not known yet. Nothing else is sent until it is: it may be in the
   * middle of being done, and would be handed over a second time with the next one if it is not.
   */
  const isUnsure = () =>
    followingRef.current === "lost" ||
    followingRef.current === "asking" ||
    isBeingAsked(channel.id);
  /** A turn of this conversation is going: here, or on the server after this screen lost sight of it. */
  const isBusy = () => occupied() || isUnsure();

  /**
   * Send a user turn through the channel, including activity reporting and history repair.
   *
   * Every user turn in this channel goes through here — what the composer sends, the seed from the
   * compose screen, and a button inside a rendered component. That is what makes the counter worth
   * keeping here rather than in the view: the view sees only the turns it started itself, and a
   * queue that drains on the wrong one of those posts a correction into the middle of an answer.
   */
  const say = async (
    text: string,
    attachments: Attachment[] = [],
    /** The message to send for `text`: under an id of the caller's, or more than the words (an answer). */
    sent?: Message,
  ) => {
    const trimmed = text.trim();
    // A pasted screenshot with no caption is still a message to send: `canSendDraft` already
    // unlocks the button for exactly this case, so refusing it here would leave the button
    // enabled and inert.
    if (!trimmed && attachments.length === 0) return "";

    // Voice and typed requests share this turn boundary, including gaps between frontend tools.
    if (isBusy()) {
      throw new SendFailureError(
        isUnsure()
          ? "还没弄清上一句话员工收到没有，这一句先没有发。"
          : "这位员工还在忙。等它做完，或者先让它停下。",
        { outcome: "unsent", ended: true, notNow: true },
      );
    }
    const turn = beginWatchedTurn(channel.threadId);
    turnsRef.current += 1;
    turnsBegun.current += 1;
    turnsInFlightForStage.current = turnsRef.current;
    setTurnsInFlight(turnsRef.current);
    if (turnsRef.current === 1) {
      void setChannelBusy({ channelId: channel.id, busy: true });
      // The clock 「后台进行中」 counts from, until the server's own row says when the turn began.
      beginTurn(channel.id);
    }
    let answered = false;
    try {
      const reply = await deliver(trimmed, attachments, turn, sent);
      answered = true;
      /*
       * The person left while this turn was running (holding control of the Bot's browser, say) and the turn went on
       * without this screen. The run-finished subscription that tells the roster what the Bot said went with it, so the
       * reply is reported here.
       */
      if (!onScreen.current) {
        // A turn that said nothing and drew its answer is reported by what it drew.
        const drawn = runReply(
          agentRef.current.messages,
          assistantMessagesBeforeRun.current,
          authoredComponents(),
        );
        reportRef.current(reply || (drawn?.text ?? ""), runtimeAgentId);
      }
      return reply;
    } finally {
      // Before the composer hears it is idle, so no card offers Continue while the turn is looked at.
      if (turn.over(answered, agentRef.current.messages))
        void settleTurnRef.current(turn);
      turnsRef.current -= 1;
      turnsInFlightForStage.current = turnsRef.current;
      setTurnsInFlight(turnsRef.current);
      // Sent from here rather than from an effect on `turnsInFlight`: this runs after unmount, that
      // does not, and the last turn out is what takes the roster's working indicator down.
      if (turnsRef.current === 0) {
        void setChannelBusy({ channelId: channel.id, busy: false });
        endTurn(channel.id);
        // 最后一轮落地：秒表停在这儿而不是最后一个 RUN_FINISHED——那时这轮还没走完（WP-3.2 S1a）。
        // 断了线的还没完，跟到它完了再停（`follow`）。
        if (!followingRef.current)
          stageTrackerRef.current?.tracker.turnClosed();
        // 同一个道理，下一步提示也等到这儿才要。
        offerNextStepsRef.current();
        // 服务器没让这一句开工，可能是别处的一轮还在跑，这一页还不知道：问一声，在跑就跟上。
        if (turnFailure.current?.ended) void look();
      }
      // And the conversation open now, if the person came back, reads what this turn stored.
      if (!onScreen.current) turnFinishedAway(channel.id);
    }
  };

  useEffect(() => {
    /*
     * `laterRun` is a RUN_ERROR from a run of a turn still going here after its first run has
     * finished. A turn that touches the browser is several runs, and `awaitingReply` comes down when
     * the first one ends on its browser step, so a Bot that failed in the run after it (out of time
     * nine steps into a form) ended the turn with its steps on screen and nothing said. Only a
     * RUN_ERROR counts there: the Bot said it failed, where a Stop ends a run as finished, cancelled.
     */
    const fail = (
      message: string,
      options?: {
        laterRun?: boolean;
        rawError?: unknown;
        /** The server ended the turn and said so, rather than the connection going. */
        saidByServer?: boolean;
      },
    ) => {
      const laterRun = options?.laterRun ?? false;
      if (!awaitingReply.current && !(laterRun && turnsRef.current > 0)) return;
      awaitingReply.current = false;
      // 这一轮出错收尾：下一步提示照样出，按「出错」挑。人自己按的停止走不到这里（见上）。
      runErrored.current = true;
      nextStepsOwed.current = true;
      const failure = turnFailed(
        message,
        options?.rawError,
        runStartedOnServer.current,
        options?.saidByServer ?? false,
      );
      if (failure.httpStatus === 401) void checkSession();
      turnFailure.current = failure;
      // 员工已经开工了，只是这一页听不见了：不算出错，`deliver` 收尾时接着跟。
      const cut = !failure.ended && runStartedOnServer.current;
      unheardError.current =
        failure.ended || cut
          ? null
          : { text: failure.message, stranded: false, heard: new Set() };
      if (!cut) setRunError(failure.message);
    };
    const subscription = agent.subscribe?.({
      onRunStartedEvent: () => {
        runStartedOnServer.current = true;
      },
      // Both surfaces fall back to the same sentence, from the same place, so a person who uses
      // both is not told two different things about the same silence.
      // A quota refusal also opens the guidance dialog (story K4); see `runErrorReason`.
      onRunErrorEvent: ({ event }) => {
        // An old failure, heard again with the history: what it opened then is not opened again.
        if (joiningAgain.current) return;
        fail(runErrorReason(event), {
          laterRun: true,
          rawError: event,
          saidByServer: true,
        });
      },
      onRunFailed: ({ error }) =>
        fail(stoppedReason(error), { rawError: error }),
      /*
       * 这一轮开始前自动压缩了：侧栏的用量和对话里的「已自动压缩」分隔线马上再读。没压成：这一轮照常跑，
       * 同一个对话一天提示一次。只在默认皮肤。
       */
      onCustomEvent: ({ event }) => {
        if (!compactingHere.current) return;
        const outcome = compactionOutcomeOf(event.name);
        if (outcome)
          receiveCompactionOutcome(
            queryClient,
            { threadId: channel.threadId },
            outcome,
            channel.threadId,
          );
      },
      onRunFinishedEvent: ({ event }) => {
        // 对话侧栏的用量、目标和输出内容在这一轮里可能变了：马上再读，不等 15 秒的轮询。
        void invalidateConversationSidebar(queryClient, {
          threadId: channel.threadId,
        });
        /*
         * 服务器说这一轮在后台跑（名册里的 `turn`），跑完了就再读一次：名册里的那一条是读来的，不会自己消失，
         * 不重读，「后台进行中」要挂到下一次轮询。
         */
        if (serverRunsRef.current) {
          void queryClient.invalidateQueries({
            queryKey: channelKeys.detail(channel.id),
          });
          void queryClient.invalidateQueries({ queryKey: channelKeys.list() });
        }
        /*
         * A run the server stopped to ask the person (an app's call XiongBao asks about) draws its
         * card now, not on the inbox's next poll, as a computer step's does.
         */
        if (
          (event as { outcome?: { type?: unknown } } | undefined)?.outcome
            ?.type === "interrupt" ||
          // And a run that ended on a question to the person, the same way.
          askedSinceLastMessage(agent.messages)
        )
          void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        const wasOurs = awaitingReply.current;
        awaitingReply.current = false;
        /*
         * EVERY RUN OF A TURN STILL GOING HERE, not only its first. A turn that touches the browser
         * is several runs: the first ends on the call the browser answers (a click, a card waiting on
         * the person) and has said nothing yet, and the answer comes in a later run of the same turn.
         * Told only about the first, the roster kept the person's message as the last thing said, and
         * a task's list read their own words as its outcome.
         */
        if (!wasOurs && turnsRef.current === 0) return;
        // 本标签页的一轮：整轮走完时要一次下一步提示。别处跑的一轮到不了这里，只读缓存。
        nextStepsOwed.current = true;

        reportReplyRef.current();
      },
    });
    return () => subscription?.unsubscribe();
  }, [agent, channel.threadId, channel.id]);

  /** Stable reference for effects and component callbacks. */
  /*
   * A question the Bot is waiting on in this conversation. While there is one, what the person sends
   * is their answer to it: it goes through the answer path, which closes the question rather than
   * starting a new turn that leaves it open.
   *
   * A question this conversation's own turn asked is answered by its next turn, run HERE like any
   * other: its steps stream as they happen and Stop stops it. It used to be resumed on the server
   * with nothing here attached to it, so the screen said "reading your answer" with no steps and no
   * Stop until the whole turn was over, and then drew every step at once.
   *
   * A question a routine or a goal asked still goes back to the server, which resumes that run's work
   * with its own tools. Then their words are drawn at once under the id the server stores them under,
   * and the Bot's reply arrives as any turn run away from this tab does, through the history read
   * above. So does an answer given while a turn is still going here, which a turn of its own would
   * race.
   */
  const question = useConversationQuestion(channel.id, channel.threadId);
  /*
   * The question a message sent now answers. The inbox above is polled, so a person who answers the
   * moment the Bot asks can be ahead of it: their answer went as a plain message, the question stayed
   * open, and its card and badge came back after the turn it should have closed. So when the
   * transcript shows the Bot asked since the person last spoke, the inbox is read again first.
   *
   * An answer that did not arrive and is sent again (`before`, the ids it went under) still goes to the
   * question it was for. When that one is over, it goes as a message.
   */
  const waitingQuestion = async (before: readonly string[]) => {
    const again = before.some(isAnswerId);
    if (
      !again &&
      (question || !askedSinceLastMessage(agentRef.current.messages))
    )
      return question;
    const inbox = await queryClient
      .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
      .catch(() => undefined);
    return again
      ? questionAnsweredBefore(inbox, channel.id, before)
      : conversationQuestion(inbox, channel.id, channel.threadId);
  };

  /*
   * 下一步提示：一轮走完后，输入框里一句灰字、上方两个按钮，按一下只把字填进输入框，从不发送。
   *
   * 只有本标签页的一轮走完才去要（`POST`，服务器调一次模型）；打开、刷新、别的标签页都只读服务器的缓存
   * （`GET`）。开关关着、新手建议在显示、有问题或待批准的卡片挂着时都不要。
   */
  const preferences = useUserPreferences().data;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const nextStepsOn = preferences?.nextStepSuggestions === true;
  // 新手建议显示的条件，和 `StarterSuggestions` 自己判断的一样（它只画在单人对话里）。
  const starterTour = (settings: UserPreferences | undefined) =>
    settings !== undefined &&
    channel.agentIds.length === 1 &&
    isStarterTourAgent(runtimeAgentId) &&
    showStarterTour(settings, channel.id);
  const starterTourHere = starterTour(preferences);
  const requestNextSteps = useMutation(
    requestNextStepsMutationOptions(queryClient),
  );
  const offerNextSteps = async () => {
    // 断了线、还在跟着的一轮没走完：走完再要（`caughtUp`）。
    if (!nextStepsOwed.current || followingRef.current) return;
    nextStepsOwed.current = false;
    if (stoppedByPerson.current) return;
    const ending = endingOf({
      errored: runErrored.current,
      stepLimited: stepLimitTracker.steps() !== null,
    });
    const settings = preferencesRef.current;
    if (settings?.nextStepSuggestions !== true || !channel.active) return;
    if (starterTour(settings)) return;
    /*
     * 收件箱是轮询的，这一轮刚问出的问题、刚挂上的审批卡可能还没读到，所以现读一次，和 `waitingQuestion`
     * 同一个办法；读不到就用手上的。
     */
    const inbox = await queryClient
      .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
      .catch(() =>
        queryClient.getQueryData<ApprovalInboxData>(
          approvalInboxOptions().queryKey,
        ),
      );
    if (waitingOnPerson(inbox, channel.id, channel.threadId)) return;
    // 读收件箱的这一会儿又开了一轮：这一轮的提示不要了，等那一轮走完。
    if (isBusy()) return;
    /*
     * 回来的结果写进这段对话自己的缓存（`requestNextStepsMutationOptions`），显示只读当前对话的缓存：
     * 请求还在路上就换了对话的，结果不会出现在别的对话里（计划 Review Focus 4）。
     */
    requestNextSteps.mutate({ channelId: channel.id, ending });
  };
  offerNextStepsRef.current = () => {
    void offerNextSteps();
  };
  /*
   * 这一轮正常说完了，再看有没有什么在等他答复，记给对话里的卡片（`lib/channels/turn-end.ts`）：没有，电脑连上以后
   * 卡片才自动替他说「请继续」。收件箱是轮询的，所以现读一次；读不到就当在等，只给按钮。
   */
  settleTurnRef.current = async (turn) => {
    const inbox = await Promise.race([
      queryClient
        .fetchQuery({ ...approvalInboxOptions(), staleTime: 0 })
        .catch(() => undefined),
      afterMs(5_000).then(() => undefined),
    ]);
    turn.settle(
      inbox !== undefined &&
        !waitingOnPerson(inbox, channel.id, channel.threadId),
    );
  };
  const answer = useMutation(answerPersonQuestionMutationOptions(queryClient));
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const answerTo = async (
    text: string,
    asked = question,
    sending?: Sending,
    /** The question is answered and closed, whatever becomes of the turn that carries the answer on. */
    onClosed?: () => void,
  ) => {
    if (!asked) return;
    const sent = answerMessage(asked, text);
    sending?.as(sent.id);
    const idle = !isBusy();
    const continueHere = await answer.mutateAsync({
      id: asked.id,
      response: text,
      inConversation: idle,
    });
    onClosed?.();
    if (continueHere) {
      await say(text, [], sent);
      return;
    }
    setAnsweredId(sent.id);
    agent.setMessages([...agent.messages, sent]);
  };
  // Until a Bot message lands after the answer, the Bot is reading it.
  const answeredAt = answeredId
    ? agent.messages.findIndex((message) => message.id === answeredId)
    : -1;
  const readingAnswer =
    answeredAt !== -1 &&
    !agent.messages
      .slice(answeredAt + 1)
      .some((message) => message.role === "assistant");
  const botName = botProfile?.name ?? channel.name;
  const plan = latestPlan(shown);
  const botSeed = botProfile?.avatarSeed || runtimeAgentId;

  /*
   * 压缩会话（默认皮肤）：分隔线画在被替代的最后一条后面，数据是侧栏那一份（同一个查询，不多读）。
   */
  const sidebarSource = { threadId: channel.threadId };
  const lastCompaction =
    useQuery({
      ...sidebarQueryOptions(sidebarSource),
      enabled: compactionDivider !== undefined,
    }).data?.context.lastCompaction ?? null;
  const compaction =
    compactionDivider && lastCompaction
      ? {
          uptoMessageId: lastCompaction.uptoMessageId ?? null,
          summarizedCount: lastCompaction.summarizedCount,
          divider: compactionDivider(lastCompaction),
        }
      : null;

  /*
   * 绑定模型的显示名在侧栏「环境」里（同一个查询，这里不轮询）。只在员工资料写着绑了模型时读。
   */
  const boundEnvironment = useQuery({
    ...sidebarQueryOptions(sidebarSource),
    enabled: Boolean(
      botProfile?.modelRef ||
        botProfile?.platformModelRef ||
        botProfile?.deploymentModel,
    ),
    refetchInterval: false,
  }).data?.environment;

  const sayRef = useRef(say);
  sayRef.current = say;
  /*
   * Words sent from outside the composer, until it is known what became of them: its own sends are counted
   * in the conversation view. What is typed behind them waits, also while the server is only being asked.
   */
  const [keptInFlight, setKeptInFlight] = useState(0);
  const sendKept = useCallback(
    async (...args: Parameters<typeof sendUnsent>) => {
      setKeptInFlight((count) => count + 1);
      try {
        return await sendUnsent(...args);
      } finally {
        setKeptInFlight((count) => count - 1);
      }
    },
    [],
  );
  /**
   * `say`, for words that came from somewhere other than the composer: kept until they are known to have
   * arrived, as the composer's are, and listed as not sent when they did not. What `say` came to is
   * handed back: the reply, or why there is none, for a caller that has to tell somebody.
   */
  const sayKept = useCallback(
    async (
      text: string,
      attachments: Attachment[] = [],
      kept?: UnsentMessage,
      /**
       * Refused, it throws and the words go back to what sent them, which offers them again itself: asked
       * at that moment, as it may be gone by then.
       */
      { back }: { back?: () => boolean } = {},
    ): Promise<{ reply: string; failed?: unknown }> => {
      const came: { reply: string; failed?: unknown } = { reply: "" };
      const send = async (sending?: Sending) => {
        try {
          came.reply = await sayRef.current(
            text,
            attachments,
            sending && userMessage(sending.id, text, attachments),
          );
        } catch (error) {
          came.failed = error;
          throw error;
        }
      };
      if (place === null) await send();
      else {
        const message = kept ?? newUnsent({ text, attachments });
        await sendKept(place, [message], send, {
          ...(back
            ? {
                box: () =>
                  onScreen.current && back() ? message.id : undefined,
              }
            : {}),
          tell: onSettled,
        });
      }
      return came;
    },
    [onSettled, place, sendKept],
  );
  const stopEpoch = useRef(0);

  const call = useVoiceCall({
    channelId: channel.id,
    disabled: !channel.active,
    context: async () =>
      [
        voiceArchiveContext(await loadVoiceArchive(channel.id)).slice(-6000),
        voiceContext(agentRef.current.messages).slice(-6000),
      ]
        .filter(Boolean)
        .join("\n\n"),
    anchorMessageId: () => agentRef.current.messages.at(-1)?.id ?? null,
    askAgent: async (request, signal) => {
      const started = stopEpoch.current;
      const answer = await askChannelAgent(request, signal, {
        busy: isBusy,
        unsure: isUnsure,
        // Kept as typed words are: a connection that drops takes nothing the person asked for with it.
        // Refused, they go back to the one on the call; once it has hung up nobody would offer them again.
        send: (text) =>
          sayKept(text, [], undefined, { back: () => !signal.aborted }),
      });
      if (started !== stopEpoch.current)
        throw new Error("The user stopped this task before it completed.");
      return answer;
    },
  });
  const stopTask = () => {
    awaitingReply.current = false;
    // 人按了停止：这一轮哪怕前一趟已经有了结果（用到浏览器的一轮是好几趟），也不出下一步提示。
    nextStepsOwed.current = false;
    stoppedByPerson.current = true;
    turnStopped(channel.threadId);
    giveUpWaiting(channel.threadId);
    stopEpoch.current++;
    copilotCore.stopAgent({ agent });
    if (followingRef.current === "elsewhere") {
      stoppedElsewhere.current = true;
      askNow.current();
    }
  };

  /**
   * Component buttons speak as user turns without forcing every transcript card to re-render.
   *
   * The rejection is swallowed HERE rather than left to the void, and that is not a style choice:
   * `say` throws on a failed turn now (see `turnFailure`), and a voided promise with nothing on the
   * end of it is an unhandled rejection — in this repository's test runner, a failure attributed to
   * whichever test happened to be running when it surfaced. There is no box to restore for this
   * caller either way: the words came from a button inside a rendered card. A failed turn is already
   * reported by `runError` under the transcript, and words that never arrived are listed as not sent.
   *
   * A card that wants to hear of it (`failed`) offers its words again itself, so they are not listed as
   * well: one that certainly never reached the server is only taken back out of the transcript, and the
   * card is the latest thing here again, with its button.
   */
  const askFromComponent = useCallback(
    (text: string, failed?: (how: SendFailure) => void) => {
      if (!failed) {
        void sayKept(text).catch(() => undefined);
        return;
      }
      const words = { id: newId(), role: "user" as const, content: text };
      const at = Date.now();
      void sayRef.current(text, [], words).catch((error: Error) => {
        const how = heardOf.has(error)
          ? heardOf.get(error)
          : error instanceof SendFailureError
            ? error.outcome
            : undefined;
        if (how === "unsent") {
          const target = agentRef.current;
          target.setMessages(
            target.messages.filter(({ id }) => id !== words.id),
          );
          failed(how);
          return;
        }
        // It may be at it: asked as of any other message, so that what is typed next waits for that turn.
        void askAfter(channel.id, new Map([[words.id, at]])).then(
          (answer) => {
            if (answer.taken.length + answer.waiting.length > 0)
              onSettled(answer);
            else if (how) failed(how);
          },
          () => {
            if (how) failed(how);
          },
        );
      });
    },
    [channel.id, onSettled, sayKept],
  );

  /**
   * Send the create-channel seed once. No waiting of its own: `say` owns that for every turn, and a
   * second copy of the ordering here was the one that could disagree with it.
   */
  useEffect(() => {
    const pending = seedRef.current;
    if (!pending) return;
    seedRef.current = null;

    // Swallowed for the reason `askFromComponent` above records: `say` throws on a failed turn, and
    // the seed has no box to go back into — it was typed on a screen that has already navigated
    // away. The transcript keeps the seeded message and the notice under it says what happened; one
    // that never arrived is listed as not sent, to be sent again or removed.
    // Kept, and taken back or already being sent by another window since: not this one's to send.
    if (pending.kept && place && !holdUnsent(place, pending.kept.id)) {
      setSeedMissing(true);
      return;
    }
    // A `/` skill is still at the start of its words, where the server finds it.
    // 新对话页上一起发的附件也在这里，已经传进这个对话，和以后带附件的消息走同一条路发出去。
    void sayKept(pending.text, pending.attachments, pending.kept).catch(
      () => undefined,
    );

    // Keep `seed` in state; transcriptMessages gives it up once the agent holds a user turn.
  }, [place, sayKept]);

  /*
   * 下一步提示显示与否。读的是当前对话的缓存，而且只认为对话现在最后一句写的那份（`nextStepsAreCurrent`）。
   * 员工在干活、问题抽屉开着、有待批准的卡片、新手建议在显示时都不出。
   *
   * 输入框一有字就收起，清空也不回来，直到下一轮。记法：员工没在干活时输入框里有过字，就记下对话此刻的
   * 最后一条消息（`typedAfter`）；对话最后一条还是它，提示就不出。所以提示还在路上时打了字又删掉，回来的
   * 提示也不出；有了新的一轮（最后一条换了）才再出。这里收起后不再给 `suggestion`，`Composer` 那边按句子
   * 记的记号也跟着清掉，下一轮同一句话照样能出。在渲染时调整而不是放进 effect，免得有字的那一帧先画出按钮。
   */
  const nextStepsCache = useQuery(
    nextStepsQueryOptions(channel.id, nextStepsOn && channel.active),
  ).data;
  const approvalWaitingHere =
    useQuery({
      ...approvalInboxOptions(),
      select: (inbox) => waitingOnPerson(inbox, channel.id, channel.threadId),
    }).data === true;
  const [composerEmpty, setComposerEmpty] = useState(true);
  const [typedAfter, setTypedAfter] = useState<string | null>(null);
  const composerFill = useRef<ComposerFill>(null);
  /* 还有什么在等他，或者服务器正接着他答复过的那一步往下跑：那一轮就不算正常说完。 */
  const watchedEnd = useTurnEnd(channel.threadId, agent.messages);
  const turnEnd =
    approvalWaitingHere || carryingOn || following !== null
      ? undefined
      : watchedEnd;
  const working =
    agent.isRunning ||
    turnsInFlight > 0 ||
    keptInFlight > 0 ||
    carryingOn ||
    following !== null;
  /** Whether the server speaks of a turn now. Until it has, or while it cannot, there is none to draw or stop. */
  const followed =
    following !== null && following !== "lost" && !cutOff && !ended;
  const followedNote = ended
    ? null
    : followingWords(following, cutOff, botName, stoppedByPerson.current);
  const openStep = leftOn === null ? undefined : openStepOf(agent.messages);
  const left =
    !openStep ||
    openStep.id !== leftOn ||
    working ||
    // The server has a turn of its own going: once they signed in on another page, say.
    channel.work?.some(({ kind }) => kind === "turn")
      ? undefined
      : openStep.calls.some((call) => WAITS_FOR_PERSON.has(call.function.name))
        ? LEFT_TO_PERSON
        : LEFT_ON_A_STEP;
  const lastMessageId = agent.messages.at(-1)?.id ?? "";
  if (!working && !composerEmpty && typedAfter !== lastMessageId)
    setTypedAfter(lastMessageId);
  const nextStepsFor =
    nextStepsOn &&
    channel.active &&
    nextStepsCache &&
    !working &&
    !readingAnswer &&
    !call.active &&
    !question &&
    !approvalWaitingHere &&
    !starterTourHere &&
    nextStepsAreCurrent(agent.messages, nextStepsCache.messageId)
      ? nextStepsCache
      : null;
  const offeredNextSteps =
    nextStepsFor && composerEmpty && typedAfter !== lastMessageId
      ? nextStepsFor.suggestions
      : null;

  return (
    // Activity renderers resolve their agent through this SDK context. It must match useAgent's
    // channel instance so an action continues this thread instead of looking for a default agent.
    <CopilotChatConfigurationProvider
      agentId={localAgentId}
      threadId={channel.threadId}
    >
      <ConversationProvider
        {...(accountId ? { accountId } : {})}
        ask={askFromComponent}
        channelId={channel.id}
        turn={turnEnd}
      >
        <div className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
          <VoiceCallWidget
            call={call}
            name={
              agentProfiles?.find((profile) => profile.id === runtimeAgentId)
                ?.name ?? channel.name
            }
            avatarSeed={
              agentProfiles?.find((profile) => profile.id === runtimeAgentId)
                ?.avatarSeed ?? runtimeAgentId
            }
            agentId={runtimeAgentId}
            taskRunning={agent.isRunning || runsInFlight > 0}
          />
          {/* 员工最后一次写下的计划，钉在对话区顶部（期二）：流式里新的一份一到就换上。 */}
          {plan ? (
            <PinnedPlans>
              <PlanCard items={plan} />
            </PinnedPlans>
          ) : null}
          <ConversationView
            // Remounted per conversation, so opening one puts the caret in its composer once.
            autoFocus
            threadId={channel.threadId}
            acpApprovals
            // These slots are mounted even on an idle channel. Only offer optional
            // notifications after an ordinary reply without another decision.
            notificationBlocked={Boolean(
              !isReady ||
                restoring ||
                !botProfile ||
                botProfile.external ||
                controlMode === "checking" ||
                controlMode === "poll" ||
                voiceArchive.error ||
                dispatchStatus ||
                voiceContextNotice ||
                historyNotice ||
                answer.error,
            )}
            compaction={compaction}
            // 这一轮走到哪一段：工具段画在活跃那一步的上面，回答段顶掉「思考中」那一格的话。
            stage={runStage}
            // 这一轮从被看见起跑了多久（WP-3.2 S1a）：没轮在跑时是 undefined，那一格照旧一个字不多。
            {...(runElapsedMs !== undefined ? { elapsedMs: runElapsedMs } : {})}
            {...(runElapsedMs !== undefined
              ? { elapsedObserved: runObserved }
              : {})}
            /*
             * 跟在消息下面的卡走同一套附注：外部员工的进度、改动、中断卡在前，交付闭环的接活回执、延期申请、
             * 交付卡、被挡回在后。
             */
            notes={[
              ...acpNotes({
                cards: acpCards,
                resent: acpResent,
                /*
                 * 「重新派」：把这一轮派的原话作为新的一轮发出去（规格第 3 节）。按下就记成已派，没发出去
                 * （它还在忙）时退回，卡上写原因。
                 */
                ...(channel.active
                  ? {
                      onResend: (card: { key: string; prompt: string }) => {
                        setAcpResent((shown) => new Set(shown).add(card.key));
                        return sayKept(card.prompt, [], undefined, {
                          back: () => true,
                        }).catch((error: unknown) => {
                          setAcpResent((shown) => {
                            const next = new Set(shown);
                            next.delete(card.key);
                            return next;
                          });
                          throw error;
                        });
                      },
                    }
                  : {}),
              }),
              ...deliveryNotes(deliveryEvents, botName),
              // 本轮存下的文件收在对话末尾成一页清单，不跟着某一条消息走。
              ...turnArtifactNotes({
                botId: runtimeAgentId,
                messages: shown,
                events: turnArtifactEvents,
                channelId: channel.id,
                nameOf: (id) =>
                  id === runtimeAgentId
                    ? botName
                    : agentProfiles?.find((profile) => profile.id === id)?.name,
              }),
              /*
               * 到点、工具轮数用完、被打断的一轮，回答末尾的「到 25 分钟了 · 继续」等：和下面步数用完的
               * 是同一个按钮，按下以你的身份发「继续」。只在服务器跑电脑工具的部署里给。
               */
              ...turnStopNotes({
                stop: serverRuns ? turnStop : null,
                busy: working,
                ...(channel.active
                  ? {
                      onContinue: () =>
                        continueAfterStepLimit(
                          turnStopTracker,
                          async (text) => {
                            await runModel.beforeSend();
                            return sayKept(text, [], undefined, {
                              back: () => true,
                            });
                          },
                        ),
                    }
                  : {}),
              }),
              // 第一次在后台跑时回答下方的一行提示：只出现一次，这一轮跑着时在。
              ...backgroundHintNotes(backgroundHint),
              // 跑满步数被收尾的一轮，回答末尾的「已用完 N 步 · 继续」：按下以你的身份发「继续」。
              ...stepLimitNotes({
                steps: stepLimit,
                busy: working,
                ...(channel.active
                  ? {
                      onContinue: () =>
                        continueAfterStepLimit(
                          stepLimitTracker,
                          async (text) => {
                            await runModel.beforeSend();
                            return sayKept(text, [], undefined, {
                              back: () => true,
                            });
                          },
                        ),
                    }
                  : {}),
              }),
            ]}
            // The clock beside `+`: a routine for the Bot this conversation talks to, posting here.
            // Only once the profile is read: until then nobody knows it is not an external employee.
            routine={
              agentProfiles === undefined
                ? undefined
                : routineTarget(channel, runtimeAgentId, botProfile)
            }
            voiceCall={
              call.available
                ? {
                    active: call.active,
                    supported: call.supported,
                    onStart: call.open,
                  }
                : undefined
            }
            /*
             * In a 1:1 conversation `@` names any coworker this person can see: naming the pinned one is
             * an ordinary message, naming anybody else hands them the work (see `onSubmit`). A Group's
             * members are listed under it and picked as the same coworker, so they take the same path.
             */
            agents={withGroupMembers(
              roster,
              toGroupOptions(wakerGroups, roster),
            )}
            channelId={channel.id}
            {...(accountId ? { accountId } : {})}
            /*
             * 下一步提示出来时不给新手建议。两者本来不会同时该显示（新手建议在显示时下一步提示不出，见
             * `starterTourHere`），不给是为了让 `ConversationView` 按「新手建议、下一步提示」的次序挑得出后者。
             */
            starterSuggestions={
              channel.agentIds.length === 1 && !offeredNextSteps ? (
                <StarterSuggestions
                  agentId={runtimeAgentId}
                  channelId={channel.id}
                  disabled={
                    !channel.active ||
                    historyLoading ||
                    working ||
                    Boolean(question) ||
                    call.active ||
                    runModel.saving
                  }
                  onSelect={async (text) => {
                    await runModel.beforeSend();
                    // The transcript already reports a failed turn through runError.
                    await sayKept(text).catch(() => undefined);
                  }}
                />
              ) : undefined
            }
            nextSteps={
              offeredNextSteps ? (
                <NextStepChips
                  onPick={(text) => composerFill.current?.fill(text)}
                  suggestions={offeredNextSteps.slice(1)}
                />
              ) : undefined
            }
            {...(offeredNextSteps ? { suggestion: offeredNextSteps[0] } : {})}
            fillRef={composerFill}
            onEmptyChange={setComposerEmpty}
            /*
             * 默认皮肤：顶栏已经有员工的头像、名字、可见范围和状态（电脑、接管、名片也在那里），对话开头不再
             * 放一张介绍卡，滚动后也不再折成一条窄条，只在空对话里留一行淡淡的提示。完整资料从「名片」打开。
             */
            empty={
              workbench ? (
                <p
                  className="m-0 pt-2 text-center text-(--wb-muted) text-[13px]"
                  data-conversation-empty-hint=""
                >
                  跟{botName}说点什么吧
                </p>
              ) : undefined
            }
            intro={
              /* From the roster this screen already reads; nothing while it loads. */
              botProfile && !workbench ? (
                <ConversationIntro
                  agent={botProfile}
                  motion={working ? "working" : "idle"}
                />
              ) : undefined
            }
            introBar={
              botProfile && !workbench
                ? (away) => (
                    <ConversationIntroBar
                      agent={botProfile}
                      motion={working ? "working" : "idle"}
                      visible={away}
                    />
                  )
                : undefined
            }
            /*
             * THE TURN, not the run. `say` waits for the runtime agent and the join before a run starts,
             * and `agent.isRunning` alone leaves that gap unmarked — which is the one moment the
             * "Thinking" line exists for. Same value as `pending`, deliberately, but for a turn nobody has
             * heard of since the connection went (`lost`): that waits, and nothing is known to be going on.
             */
            busy={
              agent.isRunning || turnsInFlight > 0 || carryingOn || followed
            }
            // Named in the default skin's 「<员工名> 正在输入」 while that turn waits on the model.
            typist={{ name: botName, agentId: runtimeAgentId }}
            // The `/` menu exposes only skills granted to this Bot.
            commands={skillCommands}
            modelPicker={
              /*
               * 员工绑定了模型时只读显示绑定的那个（服务器照用绑定的，不看这里选的），没绑定时照旧让人选。
               */
              <ComposerModel
                agent={botProfile ?? null}
                boundLabel={boundEnvironment?.model?.label ?? null}
                catalogue={models}
                disabled={!channel.active}
                onChange={runModel.choose}
                saving={runModel.saving}
                value={runModel.value}
              />
            }
            // 输入框上方一行：发给谁、在哪儿执行、相关能力能不能用（§5.7.3）。删掉的员工的对话不画。
            statusLine={
              botProfile && channel.active ? (
                <ComposerStatusLine
                  agent={botProfile}
                  channelId={channel.id}
                  threadId={channel.threadId}
                />
              ) : undefined
            }
            // Readiness is handled by `say`; deletion is the only disabled-chat state.
            disabled={!channel.active}
            messages={withVoiceChats(
              transcriptMessages(shown, seedMissing ? null : seed).map(
                shownAnswer,
              ),
              voiceArchive.entries,
            )}
            attached={
              question && channel.active ? (
                <QuestionNotice
                  avatarSeed={botSeed}
                  botName={botName}
                  onAnswered={async (text) => {
                    if (place === null) return answerTo(text, question);
                    const kept = newUnsent({ text });
                    let closed = false;
                    await sendKept(
                      place,
                      [kept],
                      (sending) =>
                        answerTo(text, question, sending, () => {
                          closed = true;
                        }),
                      {
                        // Refused, the words stay in the drawer, which goes with the question.
                        box: () =>
                          onScreen.current && !closed ? kept.id : undefined,
                        tell: onSettled,
                      },
                    );
                  }}
                  question={question}
                />
              ) : undefined
            }
            notice={
              /*
               * Two things can be worth saying at once — a deleted coworker and a history with holes in
               * it — and they are independent, so neither is an `else` for the other.
               */
              <>
                {/* What the person allowed for this conversation, each with Turn off. */}
                {channel.active ? (
                  <ConversationAllowances threadId={channel.threadId} />
                ) : null}
                <HandoffResumeNotice
                  botId={runtimeAgentId}
                  agent={agent}
                  // An external employee hands nothing over on a computer of ours: no polling it
                  // (on a cloud deployment that would locate, and wake, a cloud computer for it).
                  ready={
                    isReady &&
                    !restoring &&
                    channel.active &&
                    agentProfiles !== undefined &&
                    !botProfile?.external &&
                    controlMode === "poll"
                  }
                  run={async () => {
                    setRunsInFlight((count) => count + 1);
                    try {
                      await whileObserved(agent, () =>
                        copilotCore.runAgent({ agent }),
                      );
                    } finally {
                      setRunsInFlight((count) => count - 1);
                    }
                  }}
                />
                {voiceArchive.error && (
                  <p className="pb-2 text-sm text-destructive" role="alert">
                    语音对话没能加载，请刷新页面。
                  </p>
                )}
                {dispatchStatus && (
                  <p
                    className={
                      dispatchStatus.tone === "alert"
                        ? "pb-2 text-sm text-destructive"
                        : "pb-2 text-sm text-muted-foreground"
                    }
                    role={dispatchStatus.tone}
                  >
                    {dispatchStatus.text}
                  </p>
                )}
                {voiceContextNotice && (
                  <p
                    className="pb-2 text-sm text-muted-foreground"
                    role="status"
                  >
                    {voiceContextNotice}
                  </p>
                )}
                {historyNotice ? (
                  <p
                    className="pb-2 text-sm text-muted-foreground"
                    role="status"
                  >
                    {historyNotice}
                  </p>
                ) : null}
                {answer.error ? (
                  <p className="pb-2 text-sm text-destructive" role="alert">
                    {answer.error.message}
                  </p>
                ) : null}
                {channel.active ? null : (
                  <p
                    className="pb-2 text-sm text-muted-foreground"
                    role="status"
                  >
                    这位员工已被删除，或不再给你用了。对话仍然可以查看，但它不会再回复了。
                  </p>
                )}
                {/*
                 * Story RES2: the project this coworker will work in, beside the input, for a
                 * coworker this person manages. Draws nothing when there is no project to pick.
                 */}
                {channel.active &&
                agentProfiles?.find((profile) => profile.id === runtimeAgentId)
                  ?.canManage ? (
                  <div className="pb-2">
                    <ProjectPicker agentId={runtimeAgentId} compact />
                  </div>
                ) : null}
              </>
            }
            onSettled={onSettled}
            onSubmit={async (draft, sending) => {
              await runModel.beforeSend();
              // `draft.agentId` never re-pins this channel: it is bound to one `runtimeAgentId` for the
              // life of its thread. A mention of that coworker is an ordinary message; a mention of
              // anybody else is handed to them through `/dispatch` (spec B2), and their answer lands in
              // this thread. A conversation with more than one coworker is the group screen.
              //
              // A `/` skill stays at the start of the words as `/<command>`, where the server finds
              // it and gives the Bot its instructions, only if the Bot holds it
              // (server/src/plugins/picked-skill.ts).

              /*
               * An answer is words only: a draft carrying files or a `/` skill is sent as a turn, and
               * so is a message handed to another coworker, which is theirs to answer rather than the
               * question's.
               */
              const handsOff =
                draft.agentId !== null && draft.agentId !== runtimeAgentId;
              const asked =
                draft.attachments.length === 0 &&
                draft.commandIds.length === 0 &&
                !handsOff
                  ? await waitingQuestion(sending.before)
                  : undefined;
              if (asked) {
                await answerTo(draft.text, asked, sending);
                return;
              }

              setDispatchStatus(null);
              try {
                const sent = await sendChannelDraft(draft, {
                  channel,
                  pinnedAgentId: runtimeAgentId,
                  // One id for as long as it takes: the server starts nothing twice under it.
                  newId: () => sending.id,
                  say: () =>
                    say(
                      draft.text,
                      draft.attachments,
                      userMessage(sending.id, draft.text, draft.attachments),
                    ),
                });
                if (sent.kind === "dispatched") {
                  const name =
                    agentProfiles?.find(
                      (profile) => profile.id === sent.agentId,
                    )?.name ?? "这位员工";
                  setDispatchStatus({
                    tone: "status",
                    text: dispatchedNotice(name),
                  });
                }
              } catch (error) {
                // A dispatch refused for quota is a 402 from `/dispatch`: the same guidance (K4).
                reportIfQuotaError(error);
                // Only a refused dispatch is said here; a failed turn has its own line (`runError`).
                if (handsOff && channel.agentIds.length === 1) {
                  setDispatchStatus({
                    tone: "alert",
                    text:
                      error instanceof Error
                        ? error.message
                        : "没能把这条消息派给这位员工。",
                  });
                }
                // Rethrown so the composer gives the words back.
                throw error;
              }
            }}
            /**
             * Stop through the core so the abort signal reaches frontend tools; `say` repairs any
             * unanswered tool call before the next turn.
             */
            onStop={stopTask}
            /*
             * The turn, not the run. A browser action ends one run and starts another, and telling the
             * conversation it is idle in between is what would drain a parked correction into the
             * middle of an answer: a second turn racing the first on one thread, with a fabricated
             * result stitched over a tool call that is still executing.
             */
            pending={working}
            /*
             * A channel outlives its turns, so it is the screen where waiting is worth offering. A
             * correction typed mid-answer is held here, in this tab, and runs as one follow-up turn the
             * moment this one is over — including when it is over because somebody pressed the button
             * above.
             */
            queueWhileBusy
            restoring={historyLoading}
            /*
             * The run, not the turn. Stop reaches a run through the core's abort controller, and that
             * controller does not exist until `say` has finished waiting for the runtime agent — so
             * this is the one place the narrower fact is the honest one to draw a button from.
             */
            /*
             * And a turn this screen lost sight of (`following`): Stop goes to the server by the
             * conversation there, so it reaches that turn with no run of its own here. Without it, a
             * person whose connection dropped could only queue "stop" behind the work they wanted stopped.
             *
             * Not while the server carries the conversation on after an approval: this tab has no
             * run of its own for Stop to reach then, and a Stop that does nothing is worse than none. Nor
             * before the server has answered (`lost`).
             */
            stoppable={agent.isRunning || runsInFlight > 0 || followed}
            /*
             * At the END OF THE TRANSCRIPT rather than above the composer, which is where this used to
             * be. A turn that ends without an answer leaves a gap exactly where the reply was going to
             * appear, and the person is already looking at it; an explanation in the composer area is a
             * different part of the screen from the thing it explains.
             *
             * `runError` carries whatever ended the turn, in that thing's own words. A Bot that stopped
             * streaming says so, because the deployment's stall watchdog writes that sentence into the
             * run before closing it; see server/src/channels/stall-guard.ts.
             */
            stopped={runError ?? left}
            /*
             * What the server says this conversation waits on: a Bot its Bot asked, a routine.
             * Hidden while this tab's own turn is going, which already shows itself and would
             * otherwise draw "Asking Ana…" under the sentence saying it had asked. The composer
             * stays open either way: a person may keep talking while a hop runs, and a relay that
             * finds them mid-turn waits and is tried again.
             */
            working={
              /*
               * Nothing at all when there is nothing waiting: an empty fragment still counts as
               * something drawn, and the transcript would never show an empty conversation's hint.
               */
              agent.isRunning ||
              turnsInFlight > 0 ||
              (!readingAnswer &&
                followedNote === null &&
                !channel.work?.some(
                  (entry) => entry.kind !== "turn",
                )) ? null : (
                <>
                  {followedNote ? (
                    <p
                      className="m-0 text-muted-foreground text-sm"
                      role="status"
                    >
                      {followedNote}
                    </p>
                  ) : null}
                  {readingAnswer ? (
                    <ProgressRow
                      label={`${botName} 正在读你的回答…`}
                      media={<BotOrb name={botName} seed={botSeed} size={20} />}
                    />
                  ) : null}
                  <ChannelWorkRows
                    botOf={(botId) =>
                      agentProfiles?.find((profile) => profile.id === botId)
                    }
                    work={channel.work}
                  />
                </>
              )
            }
          />
        </div>
      </ConversationProvider>
    </CopilotChatConfigurationProvider>
  );
}

/**
 * Where the composer's clock (「设一条定时任务」) points: a routine for the Bot this conversation talks
 * to, posting here. None in an ended conversation, and none for an external employee, which takes no
 * routines yet (外部员工规格「不做」: nobody would be there to answer its permission requests).
 */
export function routineTarget(
  channel: Pick<AgentChannel, "id" | "active">,
  agentId: string,
  profile: Pick<AgentProfile, "external"> | undefined,
): { agentId: string; channelId: string } | undefined {
  return channel.active && takesUnattendedWork(profile ?? {})
    ? { agentId, channelId: channel.id }
    : undefined;
}
