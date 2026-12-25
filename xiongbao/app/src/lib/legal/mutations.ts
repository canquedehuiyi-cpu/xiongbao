import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { authKeys } from "@/lib/auth/queries";
import { client } from "@/lib/client";
import { legalKeys } from "./queries";

/** Agree to the version that was on screen; the server refuses any other. */
export function acceptLegalMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (version: string): Promise<void> => {
      await client("/api/me/legal-consent", {
        method: "POST",
        body: { version },
        fallback: "没能记下你的同意，请再试一次。",
      });
    },
    // Whether anything is still due rides on the person, which is what the `_authed` gate reads.
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: authKeys.currentUser(),
        refetchType: "all",
      }),
    // Refused because a newer version is in force: the page shows that one.
    onError: () => queryClient.invalidateQueries({ queryKey: legalKeys.all }),
  });
}
