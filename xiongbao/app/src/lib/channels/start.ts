import type { Attachment } from "@copilotkit/react-core/v2";
import {
  MutationObserver,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { uploadForFirstMessage } from "@/components/channels/composer/attachments";
import { stashFirstMessage } from "@/components/channels/transcript-messages";
import { currentPageUserId } from "@/lib/auth/session-watch";
import {
  createGroupMutationOptions,
  sendGroupMessageMutationOptions,
} from "@/lib/groups";
import { saveConversationModel } from "@/lib/models/mutations";
import type { ConversationModel } from "@/lib/models/queries";
import { newId } from "@/lib/new-id";
import { retireCrewMutationOptions } from "@/lib/waker-groups/mutations";
import {
  createChannelMutationOptions,
  deleteChannelMutationOptions,
} from "./mutations";
import { pendingStartPath, settlePendingStart } from "./pending-start";
import { channelKeys } from "./queries";
import { routeMessage } from "./route";
import { sendUnsent } from "./unsent";
import {
  keepStart,
  mustBeTheirs,
  startFailed,
  startOpened,
  stillTheirs,
} from "./unstarted";

/**
 * Start a channel with a coworker the person chose themselves, and say so first.
 *
 * A conversation that was routed has a `channel.routed` row saying where it went and why; one whose
 * coworker the person picked must have one too, or the trail reads as if the row failed to write.
 * The home composer told the server about an `@` choice; a coworker picked in the To: field of
 * `/channel/new` — the sidebar's +, a coworker's card, its profile — was never told to anybody. The
 * two screens now share this one sequence: record, then start.
 *
 * The record is sent before the channel is asked for, the way the routed path records before a
 * channel is pinned, and its answer is thrown away: the person already decided and nothing here may
 * change that. Failing to write the row must not stop the conversation, so a rejection is swallowed
 * whole. And because nothing waits on its answer, nothing waits on it at all: it used to be awaited,
 * which put a whole round trip between send and the conversation opening for a row nobody reads.
 * Pure so the sequence can be tested; the hook below binds it to the real calls.
 */
export async function startWithChosen(input: {
  agentId: string;
  text: string;
  record: (text: string, agentId: string) => Promise<unknown>;
  start: (agentId: string, text: string) => Promise<void>;
}): Promise<void> {
  void input.record(input.text, input.agentId).catch(() => undefined);
  await input.start(input.agentId, input.text);
}

/**
 * Start a group from a just-submitted first message: create it with the Bots in the order they were
 * picked, give it the message, then open it. Pure so the order can be tested; nothing is sent or
 * opened when the group could not be made.
 *
 * A group exists to hold that first message, so one whose message did not send is discarded rather
 * than left in everybody's roster as an empty conversation. A group with a `wakerGroupId` is
 * dissolved through the group (which takes its chat with it); one without is just a channel. The send's own error is what the caller
 * sees (the composer keeps the draft for another try); a failed discard is swallowed, because the
 * person's problem is the message, and an empty group is the lesser leftover.
 */
export async function startGroupWith(input: {
  agentIds: string[];
  text: string;
  create: (
    agentIds: string[],
  ) => Promise<{ id: string; wakerGroupId?: string }>;
  send: (channelId: string, text: string) => Promise<void>;
  discard: (group: { id: string; wakerGroupId?: string }) => Promise<void>;
  open: (channelId: string) => Promise<void>;
}): Promise<void> {
  const group = await input.create(input.agentIds);
  try {
    await input.send(group.id, input.text);
  } catch (error) {
    await input
      .discard({ id: group.id, wakerGroupId: group.wakerGroupId })
      .catch(() => undefined);
    throw error;
  }
  await input.open(group.id);
}

/**
 * Create a conversation, save the model and thinking effort picked for it, upload the files picked
 * for its first message, then open it with that message.
 *
 * The pick is saved before the conversation opens, because opening it is what sends the first
 * message, and that message must not run on a model or effort other than the one picked. A pick
 * that cannot be saved discards the conversation, which exists only to hold that message, and the
 * save's own error is what the caller sees, so the composer keeps the draft. Pure so the order can
 * be tested.
 *
 * 附件同理：上传接口要求对话已经存在，所以排在建对话之后；打开就是发出第一条消息，所以排在打开之前。
 * 有一个传不上去，就把刚建的对话删掉（服务器上已经传好的那几个随对话一起删），什么都不打开，抛出的错说
 * 对话没有开始。新对话页照旧把字和附件留在输入框里，可以直接重试。
 */
export async function startWithModel<A = Attachment>(input: {
  /** Null, or both halves null, when everything is the default and nothing needs saving. */
  pick: ConversationModel | null;
  create: () => Promise<{ id: string }>;
  save: (channelId: string, pick: ConversationModel) => Promise<unknown>;
  discard: (channelId: string) => Promise<void>;
  /** 第一条消息要带的文件，还没上传。没有就不上传。 */
  files?: readonly File[];
  /** 把这些文件传进刚建好的对话，按原顺序交回传好的附件。有 `files` 时才调。 */
  upload?: (channelId: string, files: readonly File[]) => Promise<A[]>;
  open: (channelId: string, attachments: A[]) => Promise<void>;
}): Promise<void> {
  const files = input.files ?? [];
  const { upload } = input;
  // 先查再建：建好之后才发现没法上传，就已经留下一个空对话了。
  if (files.length > 0 && !upload)
    throw new Error("Files were given with nowhere to upload them.");
  const channel = await input.create();
  const { pick } = input;
  if (pick && (pick.model !== null || pick.effort !== null)) {
    try {
      await input.save(channel.id, pick);
    } catch (error) {
      await input.discard(channel.id).catch(() => undefined);
      throw error;
    }
  }
  let attachments: A[] = [];
  if (files.length > 0 && upload) {
    try {
      attachments = await upload(channel.id, files);
    } catch (error) {
      await input.discard(channel.id).catch(() => undefined);
      throw new Error(uploadFailed(error));
    }
  }
  await input.open(channel.id, attachments);
}

function reasonOf(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : "对话没能开始。";
}

/** 附件没传上去时给人看的那句话：先说对话没有开始，再说是哪个文件、为什么。 */
function uploadFailed(error: unknown): string {
  const reason =
    error instanceof Error && error.message.trim() ? error.message : "请重试。";
  return `附件没能上传，对话没有开始。${reason}`;
}

/**
 * 对话建好之前先画出来的那一条。带附件时附件还在上传，没有地方可指，所以只用一句话说明；对话打开后换成
 * 真正的那一条，附件在里面。新对话页和首页的占位页（`/start/$startId`）都用它。
 */
export function firstMessagePreview(
  text: string,
  files: readonly File[],
): string {
  if (files.length === 0) return text;
  const uploading =
    files.length === 1
      ? `正在上传附件：${files[0]?.name ?? ""}`
      : `正在上传 ${files.length} 个附件`;
  return text ? `${text}\n\n${uploading}` : uploading;
}

/** One step of a start: taken only while whoever pressed send is still the one signed in here. */
const asTheirs =
  <A extends unknown[], R>(
    startId: string,
    step: (...args: A) => Promise<R>,
  ): ((...args: A) => Promise<R>) =>
  async (...args) => {
    mustBeTheirs(startId);
    return step(...args);
  };

/**
 * Start a channel from a just-submitted first message, then navigate there.
 *
 * Ordering matters: create, seed the channel cache, stash the first message, then navigate. That
 * keeps the first message visible while the channel thread joins.
 *
 * Started from a placeholder (`pendingId`, see `pending-start.ts`), the conversation replaces the
 * placeholder only while the person is still looking at it. Somebody who went elsewhere while it
 * was being made is not pulled back; the conversation is in their sidebar, and its first message
 * stays stashed until they open it, which is when it is sent. Going back to the placeholder opens
 * it too (`settlePendingStart`).
 */
export function useStartChannel() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const createChannel = useMutation(createChannelMutationOptions(queryClient));
  const createGroup = useMutation(createGroupMutationOptions(queryClient));
  const deleteChannel = useMutation(deleteChannelMutationOptions(queryClient));
  const retireCrew = useMutation(retireCrewMutationOptions(queryClient));
  const discardFailedStart = useMutation(
    deleteChannelMutationOptions(queryClient, true),
  );

  const start = (
    agentId: string,
    text: string,
    /** A model and effort picked before the conversation existed, saved before its first message runs. */
    pick?: ConversationModel | null,
    /** The placeholder this was started behind, if any; see the hook's own comment. */
    pendingId?: string,
    /** 第一条消息带的文件，还没上传（新对话页上先放在本地的附件）。 */
    files: readonly File[] = [],
  ) => {
    // 从首页来的一按发送就记下了（`beginPendingStart`），这里不会再记第二遍。
    const startId = pendingId ?? newId();
    if (stillTheirs(startId))
      keepStart(startId, { text, to: [agentId], files });
    return startWithModel({
      pick: pick ?? null,
      files,
      upload: asTheirs(startId, uploadForFirstMessage),
      create: asTheirs(startId, async () => {
        const channel = await createChannel.mutateAsync([agentId]);
        queryClient.setQueryData(channelKeys.detail(channel.id), channel);
        return channel;
      }),
      save: asTheirs(startId, saveConversationModel),
      discard: asTheirs(startId, async (channelId: string) => {
        await discardFailedStart.mutateAsync(channelId);
      }),
      open: asTheirs(
        startId,
        async (channelId: string, attachments: Attachment[]) => {
          const away =
            pendingId !== undefined &&
            router.state.location.pathname !== pendingStartPath(pendingId);
          stashFirstMessage(
            channelId,
            text,
            attachments,
            startOpened(startId, channelId, attachments, { away }),
          );
          // Remembered whether or not they are looking, so coming back to the placeholder opens it.
          if (pendingId !== undefined) settlePendingStart(pendingId, channelId);
          if (away) return;
          await navigate({
            params: { channelId },
            replace: true,
            to: "/channel/$channelId",
          });
        },
      ),
    }).catch((error: unknown) => {
      // Behind a placeholder the box is gone, and home is given the words back; here they never left it.
      startFailed(startId, reasonOf(error), { inBox: pendingId === undefined });
      throw error;
    });
  };

  const startGroup = (
    agentIds: string[],
    text: string,
    /** The one Bot the first message is addressed to with `@`, or null for every Bot in turn. */
    agentId: string | null = null,
  ) => {
    const startId = newId();
    keepStart(startId, { text, agentId, to: agentIds });
    return startGroupWith({
      agentIds,
      text,
      create: asTheirs(startId, async (ids: string[]) => {
        const channel = await createGroup.mutateAsync(ids);
        queryClient.setQueryData(channelKeys.detail(channel.id), channel);
        return channel;
      }),
      // The group's id only exists once it is made, so the send's factory is bound here, per
      // group, and run through an observer rather than a hook created ahead of time.
      /*
       * Kept the way every later message of the group is (`unsent.ts`). Refused, it throws and the group
       * is discarded. Nobody heard the answer, or the account was cut: the group stays and is opened,
       * with the message in it saying so, because discarding it could take away work already begun.
       */
      send: asTheirs(startId, async (channelId: string, message: string) => {
        const post = (id: string) =>
          new MutationObserver(
            queryClient,
            sendGroupMessageMutationOptions(queryClient, channelId),
          ).mutate({ id, text: message, agentId });
        const kept = startOpened(startId, channelId, []);
        const accountId = currentPageUserId();
        if (!kept || !accountId) return post(newId());
        try {
          await sendUnsent(
            { accountId, channelId },
            [kept],
            ({ id }) => post(id),
            {
              // Refused after its person has signed out, it stays on their list: the box is gone.
              box: () => (stillTheirs(startId) ? kept.id : undefined),
              sameId: true,
            },
          );
        } catch (error) {
          keepStart(startId, { text, agentId, to: agentIds });
          throw error;
        }
      }),
      discard: asTheirs(
        startId,
        async (group: { id: string; wakerGroupId?: string }) => {
          if (group.wakerGroupId)
            await retireCrew.mutateAsync(group.wakerGroupId);
          else await deleteChannel.mutateAsync(group.id);
        },
      ),
      open: asTheirs(startId, (channelId: string) =>
        navigate({
          params: { channelId },
          replace: true,
          to: "/group/$channelId",
        }),
      ),
    }).catch((error: unknown) => {
      startFailed(startId, reasonOf(error), { inBox: true });
      throw error;
    });
  };

  return {
    pending: createChannel.isPending || createGroup.isPending,
    /** Two or more Bots: a group, answering in the order given. */
    startGroup,
    start,
    /** `start`, for a coworker the person chose: the choice is recorded first. */
    startChosen: (
      agentId: string,
      text: string,
      pick?: ConversationModel | null,
      pendingId?: string,
      files?: readonly File[],
    ) =>
      startWithChosen({
        agentId,
        text,
        record: routeMessage,
        start: (id, message) => start(id, message, pick, pendingId, files),
      }),
  };
}
