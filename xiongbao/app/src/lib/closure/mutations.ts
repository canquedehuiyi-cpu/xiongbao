import { mutationOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

export type ClosureInput = { email: string; password?: string };

/**
 * Close this person's own account.
 *
 * Clears nothing by itself: the dialog that asked still has to say it is done, and dropping who is signed in
 * would take the page away under it. It leaves the way signing out does (`forgetPerson`).
 */
export function closeAccountMutationOptions() {
  return mutationOptions({
    mutationFn: async (input: ClosureInput): Promise<void> => {
      await client("/api/me/closure", {
        method: "POST",
        body: input,
        fallback: "没能注销账号，请再试一次。",
      });
    },
  });
}
