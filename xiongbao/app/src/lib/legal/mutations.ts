import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { authKeys } from "@/lib/auth/queries";
import { client } from "@/lib/client";
import { legalKeys } from "./queries";

/** Agree to what was on screen, by its `revision`; the server refuses any other. */
export function acceptLegalMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (revision: string): Promise<void> => {
      await client("/api/me/legal-consent", {
        method: "POST",
        body: { version: revision },
        fallback: "没能记下你的同意，请再试一次。",
      });
    },
    // Whether anything is still due rides on the person, which is what the `_authed` gate reads.
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: legalKeys.consent() });
      return queryClient.invalidateQueries({
        queryKey: authKeys.currentUser(),
        refetchType: "all",
      });
    },
    // Refused because a newer version is in force: the page shows that one.
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: legalKeys.consent() });
      return queryClient.invalidateQueries({ queryKey: legalKeys.all });
    },
  });
}
