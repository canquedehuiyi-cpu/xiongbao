import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import {
  type DirectoryAnswer,
  type DirectoryBasis,
  directoryClaimKeys,
} from "./queries";

export type DirectoryClaimInput = {
  /** Of the claim the answer was given to. The server refuses it for any other. */
  version: string;
  decision: DirectoryAnswer;
  basis: DirectoryBasis;
  note: string;
};

const decisionOf = (id: string) =>
  `/api/admin/people/directory-claims/${id}/decision`;

/** Refused as well as done: a refusal means the list on screen is not up to date. */
const invalidateDirectoryClaims = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: directoryClaimKeys.all });

export function answerDirectoryClaimMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async ({
      id,
      input,
    }: {
      id: string;
      input: DirectoryClaimInput;
    }): Promise<void> => {
      await client(decisionOf(id), {
        method: "PUT",
        body: input,
        fallback: "没能保存核实结论。",
      });
    },
    onSettled: () => invalidateDirectoryClaims(queryClient),
  });
}

export function reopenDirectoryClaimMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async ({
      id,
      version,
    }: {
      id: string;
      /** Of the claim with the answer to take back. Not one a colleague has given since. */
      version: string;
    }): Promise<void> => {
      await client(`${decisionOf(id)}?version=${encodeURIComponent(version)}`, {
        method: "DELETE",
        fallback: "没能撤回核实结论。",
      });
    },
    onSettled: () => invalidateDirectoryClaims(queryClient),
  });
}
