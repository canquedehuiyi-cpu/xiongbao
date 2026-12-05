import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { type ProjectWikiStatus, projectWikiKeys } from "./queries";

/**
 * 生成 / 更新说明书: one of the person's own Bots writes the project's wiki on its machine, in the
 * background. The server answers 202 with the new status, or refuses with a sentence a person reads
 * (403 not their Bot, 409 already running or not synced yet).
 */
export function runProjectWikiMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      projectId: string;
      agentId: string;
    }): Promise<ProjectWikiStatus> =>
      client<ProjectWikiStatus>(
        `/api/project-wiki/projects/${encodeURIComponent(variables.projectId)}/run`,
        "status",
        {
          method: "POST",
          body: { agentId: variables.agentId },
          fallback: "说明书没能开始生成。",
        },
      ),
    onSuccess: (_status, variables) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: projectWikiKeys.status(variables.projectId),
        }),
        queryClient.invalidateQueries({ queryKey: knowledgeKeys.notebooks() }),
      ]),
  });
}
