import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { agentKeys } from "@/lib/agents/queries";
import { atOnce } from "@/lib/at-once";
import {
  checkSession,
  currentPageUserId,
  ensurePageSession,
  SESSION_ACCOUNT_CHANGED_CODE,
} from "@/lib/auth/session-watch";
import { client, RequestError } from "@/lib/client";

/** A published Team Bot as this person sees it. Audience fields only for its owner and admins. */
export type TeamBot = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  mine: boolean;
  audience: "team" | "people";
  publishedAt: string;
  /** An administrator put it in this person's sidebar; they cannot hide it. */
  assigned: boolean;
  /** False while its name or description would leave teammates unable to see it. */
  visibleToTeam: boolean;
  people?: string[];
  groups?: string[];
  assignments?: string[];
};
export type TeamBotsData = {
  teamBots: TeamBot[];
  /** This person's own Bots that are not published yet. */
  publishable: { id: string; name: string; title: string }[];
};

export const teamBotKeys = { all: ["team-bots"] as const };

export function teamBotsQueryOptions() {
  return queryOptions({
    queryKey: teamBotKeys.all,
    queryFn: async (): Promise<TeamBotsData> => {
      const response = await client("/api/team-bots", {
        fallback: "读不到团队 Bot。",
      });
      return (await response.json()) as TeamBotsData;
    },
  });
}

/** Where a teammate starts a private chat with a Team Bot; what "Copy link" copies. */
export function teamBotLink(botId: string, origin = window.location.origin) {
  return `${origin}/channel/new?agent=${encodeURIComponent(botId)}`;
}

const path = (botId: string, rest = "") =>
  `/api/team-bots/${encodeURIComponent(botId)}${rest}`;

/** Any change to who can see a Bot changes the roster too. */
const refresh = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: teamBotKeys.all }),
    queryClient.invalidateQueries({ queryKey: agentKeys.all }),
  ]);

export function publishTeamBotMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: {
      botId: string;
      audience: "team" | "people";
      emails: string[];
      groups: string[];
    }) => {
      const { botId, ...body } = input;
      await client(path(botId, "/publication"), {
        method: "PUT",
        body,
        fallback: "这位员工没能发布。",
      });
    },
    onSettled: () => refresh(queryClient),
  });
}

export function unpublishTeamBotMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (botId: string) => {
      await client(path(botId, "/publication"), {
        method: "DELETE",
        fallback: "这位员工没能取消发布。",
      });
    },
    onSettled: () => refresh(queryClient),
  });
}

export function assignTeamBotMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: {
      botId: string;
      group: string;
      remove?: boolean;
    }) => {
      await client(
        input.remove
          ? path(input.botId, `/assignments/${encodeURIComponent(input.group)}`)
          : path(input.botId, "/assignments"),
        {
          method: input.remove ? "DELETE" : "POST",
          ...(input.remove ? {} : { body: { group: input.group } }),
          fallback: "分配没能保存。",
        },
      );
    },
    onSettled: () => refresh(queryClient),
  });
}

export type TeamBotConsentDecision =
  | "allow_once"
  | "allow_always"
  | "allow_all_team_bots";

export function teamBotConsentMutationOptions() {
  return mutationOptions({
    ...atOnce(
      async (input: {
        botId: string;
        serverId: string;
        decision: TeamBotConsentDecision;
      }) => {
        await client(path(input.botId, "/consents"), {
          method: "POST",
          body: { serverId: input.serverId, decision: input.decision },
          fallback: "你的回答没能保存。",
        });
      },
    ),
  });
}

/** What this person lets shared employees use: one line per answer that still stands. */
export type TeamBotConsents = {
  consents: { botId: string; serverId: string; decision: "always" | "once" }[];
  /** Apps every shared employee may use the person's own account on. */
  everyBot: string[];
};

export const teamBotConsentKeys = {
  // Apart from `teamBotKeys.all`: an answer on a card in a conversation changes only this list.
  all: ["team-bot-consents"] as const,
};

export function teamBotConsentsQueryOptions() {
  return queryOptions({
    queryKey: teamBotConsentKeys.all,
    queryFn: async (): Promise<TeamBotConsents> => {
      const response = await client("/api/team-bots/consents", {
        fallback: "读不到你给共享员工的授权。",
      });
      return (await response.json()) as TeamBotConsents;
    },
  });
}

/** Mirrors `EXPECTED_USER_HEADER` in server/src/team-bots/routes.ts. */
const EXPECTED_USER_HEADER = "x-xiongbao-expected-user-id";

async function writeConsentChange(
  url: string,
  options: Parameters<typeof client>[1],
): Promise<void> {
  const expectedUserId = currentPageUserId();
  await ensurePageSession();
  try {
    await client(url, {
      ...options,
      ...(expectedUserId
        ? {
            headers: {
              ...options?.headers,
              [EXPECTED_USER_HEADER]: expectedUserId,
            },
          }
        : {}),
    });
  } catch (error) {
    if (
      error instanceof RequestError &&
      error.status === 409 &&
      error.code === SESSION_ACCOUNT_CHANGED_CODE
    ) {
      void checkSession();
    }
    throw error;
  }
}

function refreshConsentsIfSameSession(
  queryClient: QueryClient,
  error: unknown,
) {
  if (
    error instanceof RequestError &&
    error.code === SESSION_ACCOUNT_CHANGED_CODE
  )
    return;
  return queryClient.invalidateQueries({ queryKey: teamBotConsentKeys.all });
}

/**
 * Take back one answer; with no `botId`, the one given to every shared employee. The other kind, where
 * the person gave both, still stands: {@link revokeAppConsentsMutationOptions} takes back both.
 */
export function revokeTeamBotConsentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    ...atOnce(async (input: { serverId: string; botId?: string }) => {
      await writeConsentChange("/api/team-bots/consents/revoke", {
        method: "POST",
        body: input,
        fallback: "没能撤销，请再试一次。",
      });
    }),
    onSettled: (_data, error) =>
      refreshConsentsIfSameSession(queryClient, error),
  });
}

/** Take back every answer for an app at once, an unused "once" too: all of them or, when it fails, none. */
export function revokeAppConsentsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    ...atOnce(async (serverIds: readonly string[]) => {
      await writeConsentChange("/api/team-bots/consents/revoke-app", {
        method: "POST",
        body: { serverIds },
        fallback: "没能撤销，这些授权都还有效。请再试一次。",
      });
    }),
    onSettled: (_data, error) =>
      refreshConsentsIfSameSession(queryClient, error),
  });
}

export function clearTeamBotConsentsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    ...atOnce(async () => {
      await writeConsentChange("/api/team-bots/consents", {
        method: "DELETE",
        fallback: "你给共享员工的授权没能清除。",
      });
    }),
    onSettled: (_data, error) =>
      refreshConsentsIfSameSession(queryClient, error),
  });
}

/** Mirrors `TEAM_BOT_CONSENT_MARKER` in server/src/team-bots/team-bots.ts. */
export const TEAM_BOT_CONSENT_MARKER = "[team-bot-consent]";

/** A consent refusal's card data, or null for any other tool result. */
export function readTeamBotConsent(text: string | undefined): {
  botId: string;
  serverId: string;
  /** The app's own name. Absent from a refusal written before the server said it. */
  title?: string;
  message: string;
} | null {
  if (!text?.startsWith(TEAM_BOT_CONSENT_MARKER)) return null;
  const rest = text.slice(TEAM_BOT_CONSENT_MARKER.length);
  const end = rest.indexOf("}");
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(rest.slice(0, end + 1)) as {
      botId?: unknown;
      serverId?: unknown;
      title?: unknown;
    };
    if (typeof parsed.botId !== "string" || typeof parsed.serverId !== "string")
      return null;
    return {
      botId: parsed.botId,
      serverId: parsed.serverId,
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      message: rest.slice(end + 1).trim(),
    };
  } catch {
    return null;
  }
}
