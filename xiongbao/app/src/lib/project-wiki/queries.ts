import { queryOptions } from "@tanstack/react-query";
import { client, RequestError, tryClient } from "@/lib/client";
import type { ProjectWikiStatus } from "../../../../shared/project-wiki";

export type {
  ProjectWikiBook,
  ProjectWikiProvenance,
  ProjectWikiState,
  ProjectWikiStatus,
} from "../../../../shared/project-wiki";

/**
 * A project's wiki (项目说明书), as `/api/project-wiki` answers for the project's owner: how far it
 * is, which of their Bots may write it, and (in `mutations.ts`) starting a run.
 *
 * The routes exist only on a device-mode XiongBao Work. Elsewhere the status read answers 404, and
 * `projectWikiStatusQueryOptions` turns that into `null`: a screen draws no wiki block at all rather
 * than an error about a feature that is not there.
 */

/** The Bots that may write a project's wiki, and the one that works in it on its machine. */
export type ProjectWikiWriters = {
  agents: { id: string; name: string }[];
  defaultAgentId: string | null;
};

export const projectWikiKeys = {
  all: ["project-wiki"] as const,
  status: (projectId: string) => ["project-wiki", "status", projectId] as const,
  writers: (projectId: string) =>
    ["project-wiki", "writers", projectId] as const,
};

const projectPath = (projectId: string) =>
  `/api/project-wiki/projects/${encodeURIComponent(projectId)}`;

const STATUS_FALLBACK = "读不到说明书的进度。";

/** Whether a run is under way, so the status is read again until it ends. */
export const projectWikiBusy = (status: ProjectWikiStatus | null | undefined) =>
  status?.state === "queued" || status?.state === "running";

export function projectWikiStatusQueryOptions(projectId: string) {
  return queryOptions({
    queryKey: projectWikiKeys.status(projectId),
    queryFn: async (): Promise<ProjectWikiStatus | null> => {
      const response = await tryClient(projectPath(projectId));
      // No wiki routes here (not device mode), or no such project: nothing to show.
      if (response.status === 404) return null;
      const body = (await response.json().catch(() => null)) as {
        status?: ProjectWikiStatus;
        error?: unknown;
      } | null;
      if (!response.ok || !body?.status)
        throw new RequestError(
          typeof body?.error === "string" ? body.error : STATUS_FALLBACK,
          response.status,
        );
      return body.status;
    },
    refetchInterval: (query) =>
      projectWikiBusy(query.state.data) ? 5000 : false,
  });
}

export function projectWikiWritersQueryOptions(projectId: string) {
  return queryOptions({
    queryKey: projectWikiKeys.writers(projectId),
    queryFn: async (): Promise<ProjectWikiWriters> => {
      const response = await client(`${projectPath(projectId)}/writers`, {
        fallback: "读不到能写说明书的员工。",
      });
      const body = (await response
        .json()
        .catch(() => null)) as Partial<ProjectWikiWriters> | null;
      return {
        agents: body?.agents ?? [],
        defaultAgentId: body?.defaultAgentId ?? null,
      };
    },
  });
}
