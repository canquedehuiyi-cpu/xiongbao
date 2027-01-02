import { queryOptions } from "@tanstack/react-query";
import { client, tryClient } from "@/lib/client";

/**
 * Where this person is in first-run onboarding.
 *
 * On the user rather than its own query, so the `_authed` gate learns it from the request it
 * already makes. A null `completedAt` sends somebody whose name is unknown to /onboarding.
 */
export type OnboardingStatus = {
  step: number;
  completedAt: string | null;
};

export type AuthenticatedUser = {
  id: string;
  email: string;
  name?: string | null;
  needsName?: boolean;
  image?: string | null;
  role: "admin" | "user";
  /** Null means this deployment does not track onboarding, which reads as nothing to finish. */
  onboarding: OnboardingStatus | null;
  /** The published terms and privacy policy are waiting for this person's agreement. */
  legalConsentDue?: boolean;
  /**
   * The XiongBao release the server runs, such as "v0.3.1", drawn small under this person's name.
   * Not the person's: /api/me carries it beside them, and it rides here so the request the
   * `_authed` gate already makes brings it. Null when the server was built without one.
   */
  xiongbaoVersion?: string | null;
};

/** Whether the account has a name a person gave, rather than none or the address standing in for one. */
export function hasOwnName(user: AuthenticatedUser): boolean {
  return (
    user.needsName !== true &&
    Boolean(user.name?.trim()) &&
    user.name !== user.email
  );
}

/**
 * Whether the gate holds: this person has not been through it, and there is something only they can
 * answer.
 *
 * The one thing it asks is a name. Everything it used to show first (permissions, a model, where the
 * 分身 finds its material) has a safe default or waits for the task that needs it, so somebody whose
 * sign-up or company sign-in already gave a name goes straight to the conversation.
 */
export function needsOnboarding(user: AuthenticatedUser): boolean {
  return (
    user.onboarding !== null &&
    user.onboarding.completedAt === null &&
    !hasOwnName(user)
  );
}

export const authKeys = {
  all: ["auth"] as const,
  currentUser: () => [...authKeys.all, "current-user"] as const,
  providers: () => [...authKeys.all, "providers"] as const,
};

/** An identity provider this deployment can sign somebody in with. */
export type AuthProviderId = "google" | "microsoft" | "okta" | "github";

/** What the sign-in screen may offer, answered by the process that knows. */
export type SignInOptions = {
  providers: AuthProviderId[];
  /**
   * Whether any enterprise identity provider is registered.
   *
   * A boolean, not a list: naming them would tell anybody who loads the sign-in page which companies
   * use this deployment, before they have signed in.
   */
  sso: boolean;
  /** An administrator requires SSO; social sign-in stays only as the administrators' break-glass. */
  ssoRequired: boolean;
  /**
   * Whether a password signs somebody in here.
   *
   * The screen draws the email-and-password card from this and from nothing else, because the answer
   * lives in the process that owns the routes: with an external authority, or with no session secret
   * at all, `/api/auth/sign-up/email` is not there to be posted to.
   */
  emailPassword: boolean;
  /** Whether anybody may register, or only somebody holding an invitation link. */
  openSignUp: boolean;
  /** 能不能用熊宝账号登录；`only` 时别的方式只留给管理员应急。没有就是 null。 */
  xiongbaoAccount: { only: boolean } | null;
};

async function signInOptions(): Promise<SignInOptions> {
  // The whole body, so both fields arrive together. Reading a field off the Response `client`
  // returns without a key quietly yields undefined: the screen would say no provider is configured
  // while the server was saying it has one.
  const body = (await (
    await client("/api/capabilities", { fallback: "无法加载登录方式" })
  ).json()) as {
    authProviders?: AuthProviderId[];
    ssoConfigured?: boolean;
    ssoRequired?: boolean;
    emailPassword?: boolean;
    openSignUp?: boolean;
    xiongbaoAccount?: { only: boolean } | null;
  };

  return {
    providers: body.authProviders ?? [],
    sso: body.ssoConfigured === true,
    ssoRequired: body.ssoRequired === true,
    // Absent means an older server, which never had the password routes.
    emailPassword: body.emailPassword === true,
    openSignUp: body.openSignUp === true,
    xiongbaoAccount: body.xiongbaoAccount ?? null,
  };
}

/**
 * Which providers the sign-in screen may offer.
 *
 * From the server rather than from the build. The image is built once with no deployment
 * environment, so a list compiled into the bundle can only ever describe the build machine.
 */
export function authProvidersQueryOptions() {
  return queryOptions({
    queryKey: authKeys.providers(),
    queryFn: signInOptions,
    // Configuration, not data. It cannot change without the process restarting.
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function currentUser(): Promise<AuthenticatedUser | null> {
  return readCurrentUser();
}

export async function readCurrentUser(
  signal?: AbortSignal,
): Promise<AuthenticatedUser | null> {
  /*
   * `tryClient` rather than `client`: not being signed in is an answer here, not a failure, and it
   * arrives as a 401 that has to be read before anything decides the request went wrong.
   */
  const response = await tryClient("/api/me", { signal });
  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`无法加载当前用户（${response.status}）`);
  }

  const body = (await response.json()) as {
    user: AuthenticatedUser;
    version?: string | null;
  };
  return { ...body.user, xiongbaoVersion: body.version ?? null };
}

export function currentUserQueryOptions() {
  return queryOptions({
    queryKey: authKeys.currentUser(),
    queryFn: currentUser,
    staleTime: 60_000,
  });
}
