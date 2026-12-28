import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import { forgetSession } from "@/lib/session-memory";
import { clearSkin } from "@/skins/store";
import { authKeys } from "./queries";
import { notifySessionChanged } from "./session-watch";

async function signOut() {
  await client("/api/auth/sign-out", {
    method: "POST",
    // What a refused sign-out means whoever answers it (Better Auth puts its sentence where `client` does not read).
    fallback: "没能退出登录，请再试一次。",
  });
}

/** What leaving takes with it in this browser: everything kept for the person who was here. */
export function forgetPerson(queryClient: QueryClient) {
  forgetSession();
  clearSkin();
  // Drop every cached account resource (not only `auth`), and cancel in-flight reads so
  // the departing account's responses cannot repopulate the cache for whoever signs in next.
  void queryClient.cancelQueries();
  queryClient.removeQueries();
  // Ask other same-origin tabs to re-verify `/api/me` promptly without carrying identity data.
  notifySessionChanged();
}

/**
 * Every way out of XiongBao signs out through here, the skins' own menus included.
 *
 * The skin is the account's, and this browser only caches it to paint before the preferences load.
 * Clearing it here means the next person on a shared machine starts from the default rather than
 * from the last person's skin.
 */
export function signOutMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: signOut,
    onSuccess: () => forgetPerson(queryClient),
  });
}

/** Saves the person's display name, then refreshes who they are. */
export function updateProfileNameMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (name: string) =>
      client("/api/me/profile", "profile", {
        method: "PATCH",
        body: { name },
        fallback: "名字没能保存",
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: authKeys.currentUser(),
        refetchType: "all",
      }),
  });
}
