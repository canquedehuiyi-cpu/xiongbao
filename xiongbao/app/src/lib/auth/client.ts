import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/react";
import type { AuthProviderId } from "./queries";
import { passwordRefusal } from "./sign-in-refusal";

export const authClient = createAuthClient({ plugins: [ssoClient()] });

/** What each provider is called on the button, since none of them are called by their id. */
const PROVIDER_NAMES: Record<AuthProviderId, string> = {
  google: "Google",
  microsoft: "Microsoft",
  okta: "Okta",
  github: "GitHub",
};

export function providerName(provider: AuthProviderId): string {
  return PROVIDER_NAMES[provider];
}

/** What a sign-in attempt came back with, which is either nothing or a reason. */
type SocialResult = { error?: { message?: string } | null };

/**
 * Start sign-in with one provider.
 *
 * One call for all three, including Okta. Okta is served by the generic OAuth plugin rather than as
 * a named provider, but the plugin registers under a provider id like any other, so the browser does
 * not need to know which kind it is asking for. Keeping that distinction on the server is the point:
 * a deployment can gain a provider without the app being rebuilt.
 *
 * `start` is injectable because Better Auth's client is a proxy, so a test cannot replace the method
 * on it. Named so it cannot shadow anything it defaults to.
 */
export async function signInWith(
  provider: AuthProviderId,
  start: (input: {
    provider: string;
    callbackURL: string;
    errorCallbackURL: string;
  }) => Promise<SocialResult> = (input) =>
    authClient.signIn.social(input as never) as Promise<SocialResult>,
  // Where the browser returns to. Defaults to the origin, which is what every caller without
  // somewhere particular to resume has always got. Same origin as the app, so Better Auth's
  // trusted-origin check treats it as it treated the bare origin.
  callbackURL: string = window.location.origin,
  // A refusal comes back to the sign-in screen, which says it in words (`sign-in-refusal.ts`).
  // Without this it lands on Better Auth's own error page.
  errorCallbackURL: string = new URL("/sign", callbackURL).toString(),
) {
  const result = await start({ provider, callbackURL, errorCallbackURL });

  if (result.error) {
    // Naming the provider matters more with three buttons than it did with one: "Could not start
    // sign-in" leaves somebody looking at three of them with no idea which one refused.
    throw new Error(
      result.error.message || `无法开始 ${providerName(provider)} 登录。`,
    );
  }
}

/**
 * Start sign-in through whichever identity provider covers this address.
 *
 * The email is not a credential here and no password is asked for: only the part after the @ is
 * used, to decide which registered provider to hand somebody to. A company with two IdPs mid-merger
 * has two domains, and this is how somebody reaches theirs without being asked which one they are.
 *
 * Injectable for the same reason as `signInWith`: the Better Auth client is a proxy.
 */
export async function signInWithEmailDomain(
  email: string,
  start: (input: {
    email: string;
    callbackURL: string;
    errorCallbackURL: string;
  }) => Promise<SocialResult> = (input) =>
    (
      authClient as unknown as {
        signIn: { sso: (i: unknown) => Promise<SocialResult> };
      }
    ).signIn.sso(input),
  callbackURL: string = window.location.origin,
  // As in `signInWith`: whoever is turned away is told why.
  errorCallbackURL: string = new URL("/sign", callbackURL).toString(),
) {
  const result = await start({ email, callbackURL, errorCallbackURL });

  if (result.error) {
    throw new Error(
      result.error.message || "这个邮箱地址没有登记任何身份提供方。",
    );
  }
}

/** What the password endpoints answer with: a session, or a reason there is none. */
type EmailResult = {
  error?: { code?: string; message?: string; status?: number } | null;
};

/**
 * Sign in with an address and a password.
 *
 * Different from every other way in on this screen in one respect that matters to the caller: there
 * is no redirect to wait for. Better Auth writes the session cookie and answers the request, so the
 * page itself decides where the person goes next — see `sign.tsx`, which clears the cached
 * "nobody is signed in" and heads for the app.
 *
 * Injectable for the same reason as the two above: the Better Auth client is a proxy, so a test
 * cannot replace the method on it.
 */
export async function signInWithEmail(
  email: string,
  password: string,
  start: (input: {
    email: string;
    password: string;
  }) => Promise<EmailResult> = (input) =>
    authClient.signIn.email(input) as Promise<EmailResult>,
): Promise<void> {
  const result = await start({ email, password });

  if (result.error) {
    throw new Error(
      passwordRefusal(
        result.error,
        "没能登录。请再试一次，还是不行就联系管理员。",
      ),
    );
  }
}

export type SignUpInput = {
  name: string;
  email: string;
  password: string;
  /** The code from the invitation link, where registering needs one. */
  invitation?: string;
  /** The version of the terms and the privacy policy this person has just agreed to. */
  legalVersion?: string;
};

/**
 * Create the account, and sign into it in the same breath.
 *
 * `autoSignIn` is Better Auth's own default, so a successful call leaves a session cookie set and the
 * caller only has to navigate. What the server does with the new person — a Free subscription and a
 * 分身, in its `user.create` hook — is not this screen's business, but it is why registering and
 * signing in are the same card rather than two forms: both end with a session.
 */
export async function signUpWithEmail(
  input: SignUpInput,
  start: (input: SignUpInput) => Promise<EmailResult> = (body) =>
    authClient.signUp.email(body) as Promise<EmailResult>,
): Promise<void> {
  const result = await start(input);

  if (result.error) {
    throw new Error(
      passwordRefusal(
        result.error,
        "没能创建账号。请再试一次，还是不行就联系管理员。",
      ),
    );
  }
}
