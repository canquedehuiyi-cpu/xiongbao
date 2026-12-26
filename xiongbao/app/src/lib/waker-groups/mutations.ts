import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { type AgentChannel, channelKeys } from "@/lib/channels/queries";
import { client, noticeConsent, RequestError } from "@/lib/client";
import { groupKeys } from "@/lib/groups";
import {
  CrewRequestError,
  type MemberStep,
  OWNER_GONE,
  type WakerGroup,
  wakerGroupKeys,
} from "./queries";

export { CrewRequestError, type MemberStep, OWNER_GONE };

/**
 * Crews are written by name and by roster. A group is a chat, so the chat's title is the truth:
 * 改名走 PATCH，频道名是真相 (the title and the group's name change together).
 */

/**
 * A group write changes the group and its chat's mirror, so both families are read again. The open
 * conversation (`["groups", channelId]`) too: its `bots` are the composer's @ options, an idle chat
 * does not poll, and the server emits no activity event for a roster write.
 */
function invalidateGroups(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: wakerGroupKeys.all }),
    queryClient.invalidateQueries({ queryKey: channelKeys.all }),
    queryClient.invalidateQueries({ queryKey: groupKeys.all }),
  ]);
}

/** What a 404 from a group endpoint says, whatever English the server wrote: the group is gone. */
const GROUP_NOT_FOUND = "找不到这个群组。";

/**
 * The group endpoints' request: the JSON body on success, a `CrewRequestError` on a refusal, with
 * the `code` and `done` the shared client would drop.
 */
async function crewRequest<T>(
  path: string,
  options: {
    method: string;
    body?: unknown;
    fallback: string;
    /** A 404 on this path is not "no such group" (making one has no group yet): keep the server's. */
    keepNotFound?: boolean;
  },
): Promise<T> {
  const response = noticeConsent(
    await fetch(path, {
      method: options.method,
      credentials: "include",
      headers:
        options.body === undefined
          ? undefined
          : { "content-type": "application/json" },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    const record =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    throw new CrewRequestError(
      response.status === 404 && !options.keepNotFound
        ? GROUP_NOT_FOUND
        : typeof record.error === "string"
          ? record.error
          : options.fallback,
      response.status,
      {
        code: typeof record.code === "string" ? record.code : undefined,
        done: Array.isArray(record.done)
          ? (record.done as MemberStep[])
          : undefined,
      },
    );
  }
  const body = (await response.json().catch(() => null)) as T | null;
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error(options.fallback);
  return body;
}

/** Make a group and its chat in one request. */
export function createGroupWithChatMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: {
      name: string;
      description?: string;
      agentIds: string[];
    }) =>
      crewRequest<{ group: WakerGroup; channel: AgentChannel }>(
        "/api/waker-groups",
        {
          method: "POST",
          body: input,
          fallback: "群组没能建好，请再试一次。",
          keepNotFound: true,
        },
      ),
    onSuccess: () => invalidateGroups(queryClient),
  });
}

/**
 * Replace the roster in one write: a crew is edited as a set, and a half-applied edit is wrong.
 *
 * A 200 can still carry `chatError`: the roster is saved but the chat did not start, so the caller
 * must show it. A 409 (part-way with `done`, or owner-gone) comes after the roster may have changed
 * and the chat's truth is already mirrored, so the lists are read again whether or not it finished.
 */
export function setCrewMembersMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: { groupId: string; agentIds: string[] }) =>
      crewRequest<{ group: WakerGroup; chatError?: string }>(
        `/api/waker-groups/${input.groupId}/members`,
        {
          method: "PUT",
          body: { agentIds: input.agentIds },
          fallback: "没能保存群组的成员，请再试一次。",
        },
      ),
    onSuccess: () => invalidateGroups(queryClient),
    onError: (error) => {
      // Any 409 comes after the roster may have changed: part-way (`done`), or owner-gone, which is
      // raised once the translation has already run.
      if (error instanceof CrewRequestError && error.status === 409)
        return invalidateGroups(queryClient);
    },
  });
}

/** Rename or re-describe a group; a 403 means the person no longer started its chat. */
export function renameCrewMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: {
      groupId: string;
      name?: string;
      description?: string;
    }) => {
      const { groupId, ...body } = input;
      return crewRequest<{ group: WakerGroup }>(
        `/api/waker-groups/${groupId}`,
        { method: "PATCH", body, fallback: "没能保存群组的名称。" },
      );
    },
    onSuccess: () => invalidateGroups(queryClient),
  });
}

/** Start the chat of a group that has its roster but no chat yet. */
export function startCrewChatMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (groupId: string) =>
      crewRequest<{ group: WakerGroup; channel: AgentChannel }>(
        `/api/waker-groups/${groupId}/chat`,
        { method: "POST", fallback: "聊天没能开始，请稍后再试。" },
      ),
    onSuccess: () => invalidateGroups(queryClient),
  });
}

/** The group behind a group chat; 404 for a chat that is not one, or that cannot be read. */
export function crewForChannelMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (channelId: string) =>
      crewRequest<{ group: WakerGroup }>(
        `/api/waker-groups/for-channel/${encodeURIComponent(channelId)}`,
        { method: "POST", fallback: "读不到这个群组的设置。" },
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: wakerGroupKeys.all }),
        queryClient.invalidateQueries({ queryKey: channelKeys.all }),
      ]),
  });
}

/**
 * Dissolve a group. `onRetired` runs once the server has said yes, before the lists are read again:
 * that refresh drops the sidebar row and its dialog, and a callback given to `mutate` goes with it.
 */
export function retireCrewMutationOptions(
  queryClient: QueryClient,
  onRetired?: () => void,
) {
  return mutationOptions({
    mutationFn: async (groupId: string) => {
      try {
        return await client(`/api/waker-groups/${groupId}`, "ok", {
          method: "DELETE",
          fallback: "没能解散这个群组，请再试一次。",
        });
      } catch (error) {
        if (error instanceof RequestError && error.status === 404)
          throw new RequestError(GROUP_NOT_FOUND, 404);
        throw error;
      }
    },
    onSuccess: () => {
      onRetired?.();
      return invalidateGroups(queryClient);
    },
  });
}
