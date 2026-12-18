import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { NextSteps } from "@xiongbao/shared/next-steps";
import { client } from "@/lib/client";
import { hasServerTurn, serverTurnSince, TURN_POLL_MS } from "./server-turn";

/**
 * A channel as the browser sees it.
 *
 * `threadId` is what makes two channels with the same coworker independent conversations, and
 * `active` is false once a linked coworker has been deleted: the transcript stays readable, but
 * nothing more can be said in it.
 */
export type AgentChannel = {
  id: string;
  name: string;
  agentIds: string[];
  threadId: string;
  active: boolean;
  /**
   * ISO-8601 when something was last said here, or null for a conversation nobody has used.
   *
   * The conversation screen needs this to tell two silences apart: a new conversation with no
   * history, and one whose history this deployment cannot reach. See `channel-chat.tsx`.
   */
  lastMessageAt: string | null;
  /**
   * What this conversation is waiting on right now, oldest first. See `ChannelWork`.
   *
   * Read with the channel and replaced whole by every busy event, so a reload shows the same thing
   * the socket last said. Absent from a server that predates it, which reads as nothing.
   */
  work?: ChannelWork[];
  /**
   * When the server read `work`, from the socket event that last set it. Absent on a fetched read.
   * Kept so an older event arriving late does not put back a list that has moved on.
   */
  workAt?: string;
};

/**
 * Something a conversation is waiting on that nobody's browser is running: a Bot its Bot asked,
 * answering out of sight, or a routine firing into it.
 *
 * The server reads it from the hop queue and the routine runs, so it holds for as long as the work
 * does, across reloads and replicas. `since` is when it started, for the timer a person watches.
 */
export type ChannelWork =
  | {
      kind: "handoff";
      key: string;
      /** The Bot that was asked. */
      botId: string;
      /** Its name when it was asked, or null. Prefer the roster's name when the person has one. */
      botName: string | null;
      /** ISO-8601. */
      since: string;
    }
  | {
      kind: "routine";
      key: string;
      routineId: string;
      /** The Bot the routine runs as. */
      botId: string;
      botName: string | null;
      /** ISO-8601. */
      since: string;
    }
  | {
      /**
       * The Bot's own turn in this conversation, running on the server (期九·四): the page may be
       * closed, and the roster still says it is going. Only where the server runs a chat's computer.
       */
      kind: "turn";
      key: string;
      botId: string;
      botName: string | null;
      /** ISO-8601: when the turn began, which is what 「已跑 X 分钟」 counts from. */
      since: string;
    };

/** A channel plus what the roster renders about it. */
export type ChannelSummary = AgentChannel & {
  /**
   * What the conversation is called, or null: the name its owner gave it, else a few words the
   * server wrote about it. The roster falls back to `opening`, then `name`.
   */
  summary: string | null;
  /**
   * The person's first words in the conversation, as one plain line, or null. What it is called
   * until `summary` names it. Absent from a server that predates it, which reads as null.
   */
  opening?: string | null;
  lastMessage: string | null;
  lastMessageAgentId: string | null;
  /**
   * 最后说话的员工的名字，读者自己的员工名单里查不到它时才有：别人招进这个群的外部员工（外部员工 Task 12）。
   */
  lastMessageAgentName?: string;
  /** ISO-8601. Ordering falls back to this, so a channel just created sorts to the top. */
  createdAt: string;
  /** Whether this member pinned the channel. Pinned channels sort first in the roster. */
  pinned: boolean;
  /** ISO-8601 when this member last had the channel open, or null for never. The caller's, only. */
  lastReadAt: string | null;
  /**
   * Whether this member started the conversation and so may rename it. The server's answer, which
   * it enforces too. Absent from a server that predates renaming, which reads as no.
   */
  canRename?: boolean;
  /**
   * Whether a turn is running in this channel right now.
   *
   * Mostly socket-only and transient: a person's own run is announced and never stored, so a
   * refetch drops it. The roster returns it true for a channel with `work`, which is stored, so a
   * conversation a Bot is still answering in stays lit across a reload. A headless turn — a handoff
   * hop, a relay — sets it, which is how the roster shows work the browser never streamed.
   */
  busy?: boolean;
  /**
   * Whether this is a task's own conversation, which holds one piece of work started from a
   * check-in. Absent from a server that predates tasks, which reads as not one.
   */
  task?: boolean;
  /**
   * Whether this is an automation's own conversation, now or before it moved to another employee.
   * Clicking the employee never opens it (`latestDirectChannel`). Absent from an older server.
   */
  automation?: boolean;
  /**
   * Whether this is a chat app group thread's own conversation (a Feishu group someone @-mentioned
   * XiongBao in), whose replies go back to that group. Clicking the employee never opens it, as with
   * an automation's. Absent from an older server.
   */
  imThread?: boolean;
};

export const channelKeys = {
  all: ["channels"] as const,
  list: () => ["channels", "list"] as const,
  /** Every channel read by id, to refetch them together. */
  details: () => ["channels", "detail"] as const,
  detail: (channelId: string) => ["channels", "detail", channelId] as const,
  /** Deliberately not under `detail`: a turn's end invalidates every detail key, and this must survive it. */
  nextSteps: (channelId: string) =>
    ["channels", "next-steps", channelId] as const,
};

/** One page of channels, and where the next one starts. */
export type ChannelPage = {
  channels: ChannelSummary[];
  nextCursor: string | null;
};

/**
 * The sidebar's channels, a page at a time.
 *
 * It used to ask for every channel this person has, one row per channel-agent pair, on every render.
 * Nothing removes a channel, so somebody who talks to their Bot daily accumulates thousands and the
 * query grows monotonically for as long as they use the product.
 *
 * The pages are flattened for the caller, so the sidebar and the socket that patches it both see one
 * array in recency order and neither has to know this is paged.
 */
export function channelListQueryOptions() {
  return infiniteQueryOptions({
    queryKey: channelKeys.list(),
    initialPageParam: "",
    queryFn: async ({ pageParam }): Promise<ChannelPage> => {
      const suffix = pageParam
        ? `?cursor=${encodeURIComponent(pageParam as string)}`
        : "";
      const response = await client(`/api/channels${suffix}`, {
        fallback: "无法加载会话列表",
      });
      return (await response.json()) as ChannelPage;
    },
    getNextPageParam: (page: ChannelPage) => page.nextCursor ?? undefined,
    select: (data): ChannelSummary[] =>
      data.pages.flatMap((page) => page.channels),
    /*
     * While some conversation has a turn running on the server (期九·四), ask again every so often: what the
     * server says about it is read, and nothing tells a page that was not there when it ended. Never
     * on a deployment that does not run chat turns on the server, which sends no such entry.
     */
    refetchInterval: (query) =>
      hasServerTurn(
        query.state.data?.pages?.flatMap((page) => page?.channels ?? []) ?? [],
      )
        ? TURN_POLL_MS
        : false,
  });
}

export function channelQueryOptions(channelId: string) {
  return queryOptions({
    queryKey: channelKeys.detail(channelId),
    queryFn: async (): Promise<AgentChannel> => {
      return client(`/api/channels/${channelId}`, "channel", {
        fallback: "无法加载这段会话",
      });
    },
    // The same reason as the roster's: a turn the server says is running has to be asked about again.
    refetchInterval: (query) =>
      serverTurnSince(query.state.data?.work) !== null ? TURN_POLL_MS : false,
  });
}

/**
 * What the input box offers to say next, if the server has written it. Read only while the person
 * has the suggestions on; they are written once per turn, so a read never goes stale on its own.
 */
export function nextStepsQueryOptions(channelId: string, enabled: boolean) {
  return queryOptions({
    queryKey: channelKeys.nextSteps(channelId),
    queryFn: async (): Promise<NextSteps | null> =>
      client(`/api/channels/${channelId}/next-steps`, "nextSteps", {
        fallback: "无法加载下一步提示",
      }),
    enabled,
    staleTime: Infinity,
  });
}
