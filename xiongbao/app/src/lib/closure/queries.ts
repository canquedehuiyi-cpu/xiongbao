import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/** Whether this person can close their own account here, and what the server asks for first. */
export type ClosureStatus =
  | { available: false }
  | {
      available: true;
      /** An account that signs in with a password has to type it. */
      needsPassword: boolean;
      /** Why not now, in words to show; null when nothing is in the way. */
      refusal: string | null;
    };

export const closureKeys = {
  all: ["closure"] as const,
  status: () => ["closure", "status"] as const,
};

export function closureStatusQueryOptions() {
  return queryOptions({
    queryKey: closureKeys.status(),
    queryFn: async (): Promise<ClosureStatus> =>
      (
        await client("/api/me/closure", { fallback: "读不到注销账号的状态。" })
      ).json() as Promise<ClosureStatus>,
  });
}
