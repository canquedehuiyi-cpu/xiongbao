/**
 * Why the directory refused a sign-in that is set in the environment (Okta, Microsoft), said to the
 * person it refused.
 *
 * Better Auth turns away a sign-in whose address belongs to an account that is not theirs with
 * `account_not_linked`, before it asks anything here. The address of somebody the directory made always
 * does. They would read that they have to sign in the way they did before, and there is no such way: they
 * never have. So the directory's own reason, found while the sign-in was looked at, takes its place.
 *
 * Only the reason is changed. Whoever was refused stays refused.
 */
import { defineRequestState } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import type { DirectoryRefusal } from "./directory-sign-in";

/** How Better Auth sends a browser back, with nothing after it, and what it answers an app. */
const NOT_LINKED = "error=account_not_linked";
const NOT_LINKED_CODE = "OAUTH_LINK_ERROR";

export function directoryRefusals() {
  const found = defineRequestState<DirectoryRefusal | null>(() => null);
  return {
    /** Remember why this request's sign-in is refused. */
    remember: (refusal: DirectoryRefusal) => found.set(refusal),
    plugin: {
      id: "directory-refusal",
      hooks: {
        after: [
          {
            matcher: ({ path }) =>
              path === "/callback/:id" || path === "/sign-in/social",
            handler: createAuthMiddleware(async (context) => {
              const refusal = await found.get();
              const { returned } = context.context;
              if (!refusal || !isAPIError(returned)) return;
              const { code, message } = refusal;
              // Answered with the status it had: a hook cannot change that.
              if (returned.body?.code === NOT_LINKED_CODE)
                throw new APIError("UNAUTHORIZED", { code, message });
              const back = new Headers(returned.headers).get("location");
              if (!back?.endsWith(NOT_LINKED)) return;
              const said = new URLSearchParams({
                error: code,
                error_description: message,
              });
              throw context.redirect(
                `${back.slice(0, -NOT_LINKED.length)}${said}`,
              );
            }),
          },
        ],
      },
    } satisfies BetterAuthPlugin,
  };
}
