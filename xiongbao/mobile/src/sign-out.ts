import { authClient } from "./auth";
import { dropPushToken, unregisterPush } from "./notifications";

/**
 * Takes this phone off the push list, then signs out. When the server refuses the first or can't be
 * reached, the phone gives up its own push token instead, so what is meant for this person stops
 * arriving here, and signing out goes on either way.
 */
export async function signOut() {
  try {
    await unregisterPush();
  } catch {
    await dropPushToken().catch(() => undefined);
  }
  const result = await authClient.signOut();
  if (result.error)
    throw new Error(result.error.message ?? "Could not sign out.");
}
