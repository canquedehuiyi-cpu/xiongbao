import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { directoryClaimKeys } from "@/lib/directory-claims/queries";
import { type Invitation, type Person, peopleKeys } from "./queries";

const FALLBACK = "没能改动这个人";

/** And who the directory cannot place: an answer counts only while its giver is an administrator. */
function invalidatePeople(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
    queryClient.invalidateQueries({ queryKey: directoryClaimKeys.all }),
  ]);
}

export function setPersonRoleMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      userId: string;
      role: "admin" | "user";
    }): Promise<Person> =>
      client(`/api/admin/people/${variables.userId}/role`, "person", {
        method: "POST",
        body: { role: variables.role },
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidatePeople(queryClient),
  });
}

/**
 * Remove somebody's access, or give it back.
 *
 * One mutation rather than two, because the row is a single decision with two directions and the
 * screen renders the same control either way.
 */
export function setPersonAccessMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: {
      userId: string;
      revoked: boolean;
    }): Promise<Person> =>
      client(`/api/admin/people/${variables.userId}/access`, "person", {
        method: "POST",
        body: { revoked: variables.revoked },
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidatePeople(queryClient),
  });
}

/**
 * Invite one address, or one 熊宝 account by its number. An address's link comes back this once and is
 * kept nowhere; an account's is only the sign-in page.
 */
export function invitePersonMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (
      whom: { email: string } | { accountId: string },
    ): Promise<{ invitation: Omit<Invitation, "invitedBy">; link: string }> =>
      (
        await client("/api/admin/people/invitations", {
          method: "POST",
          body: whom,
          fallback: "没能生成邀请链接。",
        })
      ).json() as Promise<{
        invitation: Omit<Invitation, "invitedBy">;
        link: string;
      }>,
    onSuccess: () => invalidatePeople(queryClient),
  });
}

export function revokeInvitationMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (invitationId: string): Promise<void> => {
      await client(`/api/admin/people/invitations/${invitationId}`, {
        method: "DELETE",
        fallback: "没能撤回邀请。",
      });
    },
    // Refused means somebody else got there first, which the list then shows.
    onSettled: () => invalidatePeople(queryClient),
  });
}
