import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { client } from "@/lib/client";
import { peopleKeys } from "./queries";

export type DirectoryAnswer = "same" | "different";
export type DirectoryBasis = "in_person" | "hr_record" | "known_contact";

/**
 * Somebody the company's directory sent whose address has an account here that nothing shows to be
 * theirs, as the server compares the two (`server/src/auth/directory-claims.ts`).
 */
export type DirectoryClaim = {
  id: string;
  /** Of what is on screen. The server refuses an answer to anything else. */
  version: string;
  firstAskedAt: string;
  lastAskedAt: string;
  directory: {
    externalId: string;
    email: string;
    userName: string;
    displayName: string;
    active: boolean;
    details: { title?: string; department?: string; employeeNumber?: string };
  };
  account: {
    userId: string;
    email: string;
    name: string | null;
    createdAt: string;
    lastSignedInAt: string | null;
    emailVerified: boolean;
    admin: boolean;
    providers: string[];
    revokedBy: "directory" | "administrator" | null;
    formerIds: string[];
  };
  /** The directory still has this account under another id, and cannot have it twice. */
  held: { externalId: string | null; active: boolean } | null;
  decision: {
    answer: DirectoryAnswer;
    by: { id: string; name: string | null };
    at: string;
    basis: DirectoryBasis;
    note: string;
    until: string | null;
    lapsed: "changed" | "expired" | null;
  } | null;
};

/** Whether somebody still has to look: nobody has, or what they found no longer counts. */
export const isOpen = (claim: DirectoryClaim): boolean =>
  !claim.decision || claim.decision.lapsed !== null;

const PATH = "/api/admin/people/directory-claims";

export function directoryClaimsQueryOptions() {
  return queryOptions({
    queryKey: [...peopleKeys.all, "directory-claims"] as const,
    queryFn: (): Promise<{ claims: DirectoryClaim[]; more: boolean }> =>
      client(PATH, { fallback: "读不到目录认不出的人。" }).then((response) =>
        response.json(),
      ),
  });
}

/** Refused or not, the list is read again: a refusal means it was not up to date. */
const readAgain = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: peopleKeys.all });

export function answerDirectoryClaimMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: ({
      id,
      ...body
    }: {
      id: string;
      version: string;
      decision: DirectoryAnswer;
      basis: DirectoryBasis;
      note: string;
    }) =>
      client(`${PATH}/${id}/decision`, {
        method: "PUT",
        body,
        fallback: "没能保存核实结论。",
      }),
    onSettled: () => readAgain(queryClient),
  });
}

export function reopenDirectoryClaimMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) =>
      client(`${PATH}/${id}/decision`, {
        method: "DELETE",
        fallback: "没能撤回核实结论。",
      }),
    onSettled: () => readAgain(queryClient),
  });
}
