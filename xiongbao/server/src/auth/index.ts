import {
  getCurrentAdapter,
  runWithTransaction,
} from "@better-auth/core/context";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { electron } from "@better-auth/electron";
import { expo } from "@better-auth/expo";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { LEGACY_NATIVE_APP_SCHEME } from "@xiongbao/shared/legacy-names";
import { betterAuth, type DBAdapter } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { genericOAuth, okta } from "better-auth/plugins";
import { eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import { createEnterpriseStore } from "../admin/settings-store";
import type { AuditEventInput, AuditStore } from "../audit";
import { recordPersonAuditEvent, recordPlatformAuditEvent } from "../audit";
import { englishName } from "../brand";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import {
  accounts,
  directoryClaims,
  directoryStops,
  revokedAccess,
  scimConnectionBindings,
  scimGroupMembers,
  scimGroups,
  scimIdentityTombstones,
  scimProjectionGrants,
  scimSubjects,
  scimUsers,
  sessions,
  ssoProviders,
  users,
  verifications,
} from "../db/schema";
import type { LegalConsent } from "../legal/consent";
import {
  ACCESS_REMOVED_CODE,
  CLOSED_ACCOUNT_CODE,
  CLOSED_ACCOUNT_MESSAGE,
  closedBySelf,
} from "../people/self-closure";
import { isAccessRevoked } from "../tenant/access";
import { provisionTenant } from "../tenant/provisioning";
import {
  carryDesktopSignIn,
  desktopSignIn,
} from "../xiongbao-account/desktop-sign-in";
import {
  ACCOUNT_ONLY_CODE,
  ACCOUNT_ONLY_MESSAGE,
  ACCOUNT_RESERVED_MESSAGE,
  isAccountEmail,
  isAccountProvisioner,
  isAccountSignIn,
} from "../xiongbao-account/identity";
import { noteEmergencySignIn } from "../xiongbao-account/only";
import {
  ACCOUNT_METHOD,
  accountSignInPlugin,
} from "../xiongbao-account/session";
import { markSession } from "../xiongbao-account/sign-in";
import { denyListTable } from "./deny-list";
import { createDirectoryClaims } from "./directory-claims";
import { directoryRefusals } from "./directory-refusal";
import {
  createDirectorySignIn,
  DIRECTORY_AGAIN_MESSAGE,
  type DirectoryArrival,
  type DirectoryRefusal,
} from "./directory-sign-in";
import {
  DOMAIN_REFUSAL_CODE,
  DOMAIN_REFUSAL_MESSAGE,
  emailDomainAllowed,
} from "./email-domain";
import { encryptSsoConfig } from "./encrypt-sso-config";
import {
  ADDRESS_REFUSAL_CODE,
  ADDRESS_REFUSAL_MESSAGE,
  wasSomebodyElses,
} from "./former-addresses";
import { createInvitationStore, type InvitationGrant } from "./invitations";
import {
  applyConfiguredAdmin,
  isConfiguredAdmin,
  seedRole,
  setRole,
} from "./roles";
import {
  keepAddress,
  recordProvisioned,
  scimOptions,
  scimStatus,
  withDirectoryChanges,
} from "./scim";
import {
  addressOf,
  addressRule,
  createSignInTries,
  SIGN_IN_WAIT_CODE,
  signInWaitMessage,
} from "./sign-in-limits";
import { signInPage } from "./sign-in-page";
import { SIGN_UP_CLOSED_CODE, SIGN_UP_CLOSED_MESSAGE } from "./sign-up-closed";
import { createSignUpGate, type SignUpArrival } from "./sign-up-gate";

/** Answered when a provider sign-in would join an unverified password account with the same address. */
export const LINK_REFUSAL_MESSAGE =
  "该邮箱已有一个未验证的密码账号，不能直接用第三方登录接管。请用密码登录，或联系管理员处理。";

/**
 * Answered when an outside sign-in would join the account of whoever has the address now, and it was
 * somebody else's before. The code is Better Auth's own for an address that is taken.
 */
const FORMER_LINK_REFUSAL = {
  error: "account_not_linked",
  errorDescription:
    "This sign-in isn't connected to the account with this email address. Sign in the way you usually do, or ask an admin.",
};

/** What a person sees when SSO is required and they tried another way in. */
/**
 * The native app's custom scheme (mobile/app.config.ts), plus the legacy one earlier builds registered with
 * the phone. Such a build is installed on somebody's phone and cannot be changed from here, so its
 * sign-in return stays accepted for good rather than until a release (shared/legacy-names.ts).
 */
/** How long one uninvited account stays quiet in the audit after a row about it, where a program may keep asking. */
const REFUSAL_AGAIN_MS = 3_600_000;
/**
 * Rows an hour that whoever finds the sign-in page can add to the trail by typing into it. Nobody can
 * delete a row, so a flood must not fill the trail; past this, one row says the rest are not listed.
 */
const TYPED_ROWS = 200;
const TYPED_ROWS_MS = 3_600_000;
/** The cookie that gives a browser somebody signed in with before tries of its own (`sign-in-limits.ts`). */
const KNOWN_BROWSER = "known_browser";
const KNOWN_BROWSER_SECONDS = 180 * 24 * 3600;
const NATIVE_APP_ORIGINS = ["xiongbao://", LEGACY_NATIVE_APP_SCHEME];

export const SSO_REQUIRED_MESSAGE =
  "This deployment requires signing in through your company's identity provider. Enter your work email to continue.";

/**
 * SSO-required mode, decided on every sign-in, account link and account creation.
 *
 * Better Auth's `validateUserInfo` is told how the identity arrived (`oauth` for Google, Microsoft
 * and Okta-by-OAuth; `sso-oidc` / `sso-saml` for a registered enterprise provider; `scim` for a
 * directory). While `sso_required` is on, only the last three are admitted. Where only 熊宝 accounts
 * may sign in (`accountOnly`), a company's own provider is one more way in that is closed; a directory
 * only keeps the list of people and signs nobody in.
 *
 * BREAK-GLASS: an address in INITIAL_ADMIN_EMAILS may still sign in another way, so a broken or
 * misconfigured identity provider cannot lock every administrator out. Each such sign-in is written
 * as `session.break_glass`. Fails closed: settings that cannot be read refuse the sign-in.
 */
export async function decideSignInMethod(input: {
  method: string;
  email: string | undefined;
  accountOnly: boolean;
  ssoRequired: () => Promise<boolean>;
  initialAdminEmails: readonly string[];
}): Promise<"allow" | "break_glass" | "refuse"> {
  if (["scim", ACCOUNT_METHOD].includes(input.method)) return "allow";
  if (!input.accountOnly) {
    if (["sso-oidc", "sso-saml"].includes(input.method)) return "allow";
    const required = await input.ssoRequired().catch(() => true);
    if (!required) return "allow";
  }
  if (input.email && isConfiguredAdmin(input.email, input.initialAdminEmails)) {
    return "break_glass";
  }
  return "refuse";
}

/**
 * Write a row about a sign-in, and never let the writing of it stop one.
 *
 * These run inside Better Auth's own hooks, where a thrown error becomes a refused sign-in. A trail
 * that is briefly unavailable must not lock everybody out of the deployment, so the failure is
 * logged where an operator will see it and the sign-in continues.
 *
 * Every row says whose it is (G01). `person` is the user id of the account Better Auth itself
 * resolved (a session's `userId`), and the row goes in that person's trail. Without one — a refusal
 * before any account is proven, keyed only on the address somebody typed — the row is the
 * deployment's, `platform`. Unframed, these were all `system`, so every tenant's trail listed every
 * refused sign-in in the deployment, address included.
 */
async function record(
  auditStore: AuditStore | undefined,
  event: AuditEventInput,
  person?: string,
): Promise<void> {
  if (!auditStore) return;
  try {
    if (person === undefined) await recordPlatformAuditEvent(auditStore, event);
    else await recordPersonAuditEvent(auditStore, person, event);
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "sign-in-audit-write-failed",
        eventType: event.eventType,
        error: String(error),
      }),
    );
  }
}

/** A password sign-up as the request typed it: an address nobody verified, and perhaps a code. */
function passwordArrival(body: unknown): SignUpArrival {
  const { email, invitation } = (body ?? {}) as {
    email?: unknown;
    invitation?: unknown;
  };
  return {
    method: "email-password",
    email: typeof email === "string" ? email : undefined,
    emailVerified: false,
    invitationCode:
      typeof invitation === "string" && invitation ? invitation : undefined,
  };
}

/** The address in a password request, as typed. */
function typedEmail(body: unknown): string | undefined {
  const { email } = (body ?? {}) as { email?: unknown };
  return typeof email === "string" ? email : undefined;
}

/** What this browser was left with by the last sign-in here, when this server wrote it. */
async function knownBrowser(context: {
  context: {
    createAuthCookie: (name: string) => { name: string };
    secret: string;
  };
  getSignedCookie: (
    name: string,
    secret: string,
  ) => Promise<string | false | null>;
}): Promise<string | null> {
  const { name } = context.context.createAuthCookie(KNOWN_BROWSER);
  return (await context.getSignedCookie(name, context.context.secret)) || null;
}

export async function stampSignIn(
  database: Database,
  userId: string,
  at: Date,
): Promise<void> {
  try {
    await database
      .update(users)
      .set({
        lastSignedInAt: sql`greatest(coalesce(${users.lastSignedInAt}, ${at}), ${at})`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "sign-in-stamp-write-failed",
        userId,
        error: String(error),
      }),
    );
  }
}

/**
 * An address for somebody arriving from Entra, whatever claim it turned up in.
 *
 * Entra does not always send `email`. Microsoft return it only when the profile carries an email
 * attribute, and for a multi-tenant application optional claims may not arrive at all, because an
 * external user's token is minted by their own tenant and does not inherit this application's claim
 * configuration. `common`, the default tenant here, is multi-tenant.
 *
 * Better Auth maps `email` straight through with no fallback, so on those deployments it is
 * undefined. That matters more here than in most products: every authorization decision XiongBao
 * makes about a person is keyed on their address. `INITIAL_ADMIN_EMAILS`, the role, the deny list
 * and the People screen all read it, so an absent address is not a cosmetic gap. Somebody would
 * sign in successfully, match no administrator, and land as a plain user with nothing on any screen
 * explaining why.
 *
 * `upn` first because it is the directory's own name for the account, then `preferred_username`,
 * which the OIDC spec explicitly does not promise is an address but which Entra populates with the
 * UPN in practice. Returning nothing when neither is present is deliberate: Better Auth then
 * refuses the sign-in, and being refused is a far better answer than being quietly admitted as
 * somebody the deployment cannot recognise.
 */
export function mapEntraProfile(profile: Record<string, unknown>) {
  const claim = (name: string) => {
    const value = profile[name];
    return typeof value === "string" && value.includes("@") ? value : undefined;
  };

  const email = claim("email") ?? claim("upn") ?? claim("preferred_username");
  if (!email) {
    console.error(
      JSON.stringify({
        type: "entra-profile-missing-email",
        note: "Entra returned no email, upn or preferred_username claim, so this person cannot be identified. Add `email` as an optional claim on the app registration, or use a single-tenant MICROSOFT_OAUTH_TENANT_ID.",
        claims: Object.keys(profile),
      }),
    );
    return {};
  }

  return { email };
}

type AccountKey = { issuer: string; accountId: string };

/** What `joinDirectoryPerson` needs of Better Auth's context. */
type Storage = {
  adapter: DBAdapter;
  internalAdapter: {
    findAccountByKey(key: AccountKey): Promise<unknown>;
    createAccount(
      account: AccountKey & { providerId: string; userId: string },
    ): Promise<unknown>;
  };
};

/** What Okta or Microsoft calls whoever signed in, in the form a directory sends it. */
function personIdOf(
  providerId: string | undefined,
  profile: Record<string, unknown> | undefined,
): string | undefined {
  const id = providerId === "microsoft" ? profile?.oid : profile?.sub;
  return typeof id === "string" ? id : undefined;
}

export function createAuth(
  config: DeploymentConfig,
  database: Database,
  /**
   * Whether an administrator has removed this address.
   *
   * Checked here rather than only in the request guard, because a removed person whose sign-in
   * still succeeds gets a session, a user row and a place in the list: the removal would read as
   * having worked while quietly not having.
   */
  isRevoked?: (email: string) => Promise<boolean>,
  /**
   * Where getting in, and being turned away, are written down.
   *
   * Sign-in was the one thing this deployment did that left no trace. Two questions could not be
   * answered at all: who granted themselves the administrator role by editing the configuration, and
   * whether a person somebody has just removed had ever been here, because removing them deletes the
   * sessions that were the only evidence.
   *
   * Optional and never fatal. A trail that is unavailable must not stop somebody signing in, so every
   * write below is guarded and its failure is logged rather than raised.
   */
  auditStore?: AuditStore,
  options: {
    /**
     * Whether `auth/entra.ts` has just verified this Entra token, for the one sign-in it starts with
     * one: somebody arriving from their app's token whom XiongBao has not seen before.
     *
     * Better Auth's own check of a Microsoft token cannot pass against Entra's real keys, which
     * publish no `alg`, so its id-token sign-in is answered here instead. Only a token verified a
     * moment ago on that path passes: `/sign-in/social` with a token from anywhere else is refused,
     * as it always has been.
     */
    vouchesForMicrosoftToken?: (token: string) => boolean;
    /**
     * The terms and the privacy policy this deployment has published, when it has: a password
     * sign-up then has to say which version it agrees to, and the agreement is kept. Absent, there is
     * nothing to agree to.
     */
    legal?: LegalConsent;
    /** Told once somebody has signed in, whichever way. Not waited for. */
    signedIn?: (userId: string) => void;
  } = {},
) {
  const authConfig = config.auth;
  if (!authConfig) {
    throw new Error("No identity provider is configured.");
  }

  /*
   * Okta goes through the generic OAuth plugin, the other two do not.
   *
   * Google and Entra are named providers that Better Auth knows the endpoints of. Okta is not one
   * place: every customer has their own issuer, so it is OIDC discovery against a URL rather than a
   * provider with a fixed address. The plugin is only registered when Okta is configured, so a
   * deployment that does not use it carries no extra routes.
   *
   * They converge again at the browser: `signIn.social({ provider })` starts every one of them, so
   * the sign-in screen has one code path and does not need to know which kind each provider is.
   */
  const scimDeps = {
    database,
    initialAdminEmails: authConfig.initialAdminEmails,
    ...(auditStore ? { auditStore } : {}),
    signIns: {
      okta: authConfig.okta?.issuer,
      microsoft: authConfig.microsoft?.tenantId,
    },
  };
  const claims = createDirectoryClaims(
    database,
    scimStatus(process.env).connectionId,
  );
  const scimPlugins = scimOptions({
    ...scimDeps,
    claims,
  });
  const adapterDatabase = scimPlugins
    ? withDirectoryChanges(database)
    : database;
  const enterpriseStore = createEnterpriseStore(database);
  /** 只留熊宝账号登录时，别的登录方式全挡住，公司的单点登录也是；管理员应急登录照样放行并留痕。 */
  const accountOnly = config.xiongbaoAccount?.only === true;
  const ssoRequired = async () =>
    (await enterpriseStore.settings()).ssoRequired;
  const closedMessage = accountOnly
    ? ACCOUNT_ONLY_MESSAGE
    : SSO_REQUIRED_MESSAGE;
  const closedReason = accountOnly
    ? "Only XiongBao accounts may sign in on this deployment"
    : "SSO is required on this deployment";
  const breakGlassReason = accountOnly
    ? "Only XiongBao accounts may sign in"
    : "SSO is required";
  /** 熊宝账号的用户用的是保留域名的地址，不归邮箱域名名单管。 */
  const domainAdmits = (email: string) =>
    isAccountEmail(email) ||
    emailDomainAllowed(email, authConfig.allowedEmailDomains);

  /**
   * Does this request come through the password form?
   *
   * `validateUserInfo`, which is where the SSO-required rule normally lives, is only called for
   * provider identities — Better Auth's own option type says as much ("Non-provider returning
   * sign-ins are not re-validated"). A password sign-up or sign-in never reaches it, so the rule has
   * to be re-applied on these two paths or switching SSO-required on would leave the side door open
   * now that email and password are enabled.
   */
  const isPasswordPath = (context: { path?: string } | null) =>
    context?.path === "/sign-up/email" || context?.path === "/sign-in/email";

  /**
   * Refuse a password sign-in that an SSO-required deployment does not admit.
   *
   * The same answer, and the same trail, as the OAuth path gives: an address named in
   * INITIAL_ADMIN_EMAILS still gets in (break-glass, recorded), and anybody else is refused and
   * recorded. Fails closed for the same reason `decideSignInMethod` does.
   */
  const refusePasswordSignInUnderSso = async (
    email: string | undefined,
    action: "sign-up" | "sign-in",
  ): Promise<void> => {
    const verdict = await decideSignInMethod({
      method: "password",
      email,
      accountOnly,
      ssoRequired,
      initialAdminEmails: authConfig.initialAdminEmails,
    });
    if (verdict === "allow") return;

    if (verdict === "break_glass") {
      await record(auditStore, {
        eventType: "session.break_glass",
        targetType: "person",
        payload: {
          email,
          provider: "password",
          action,
          reason: `${breakGlassReason}, and this address is named in INITIAL_ADMIN_EMAILS, so it was let in with a password`,
        },
      });
      return;
    }

    await record(auditStore, {
      eventType: "session.refused",
      targetType: "person",
      payload: {
        email,
        provider: "password",
        action,
        reason: closedReason,
      },
    });
    throw new APIError("FORBIDDEN", { message: closedMessage });
  };

  /*
   * Providers whose address the configured administrator list may trust without a verified flag.
   *
   * Entra omits `email_verified` by default, so on an Entra-only deployment the list would otherwise
   * promote nobody and leave nobody able to promote anyone. A single-tenant directory is the
   * deployment's own, so its address is its administrator's word; `common`, `organizations` and
   * `consumers` admit any tenant, whose administrator can write any address, so they are not.
   * Providers registered through the SSO plugin are trusted in `applyConfiguredAdmin` itself.
   */
  const microsoftTenant = authConfig.microsoft?.tenantId.trim().toLowerCase();
  const addressVouchingProviders: string[] =
    microsoftTenant &&
    !["common", "organizations", "consumers"].includes(microsoftTenant)
      ? ["microsoft"]
      : [];

  /**
   * Better Auth's own storage, once it exists: `joinDirectoryPerson` writes through the same hooks
   * every other account is written through.
   */
  let storage: () => Promise<Storage>;

  const recordDirectoryRefusal = (
    arrival: DirectoryArrival,
    refusal: DirectoryRefusal,
  ) =>
    record(auditStore, {
      eventType: "session.refused",
      targetType: "person",
      payload: {
        email: arrival.email,
        provider: arrival.providerId,
        reason: refusal.reason,
      },
    });

  /** Whose account a sign-in opens when the directory made one, on a deployment that has one. */
  const directory = scimPlugins
    ? createDirectorySignIn({
        ...scimStatus(process.env),
        companyProviders: [
          ...(authConfig.okta ? ["okta"] : []),
          ...addressVouchingProviders,
        ],
        claims,
        onRefused: recordDirectoryRefusal,
      })
    : undefined;
  const refusals = directory && directoryRefusals();

  /**
   * The same for the company sign-ins set in the environment, Okta and Microsoft.
   *
   * Better Auth's social sign-in has no `resolveUser`: it signs in whoever the account on file belongs
   * to. So the account is put on file first, from the profile the provider has just proven, and
   * nothing else about the sign-in changes. Without a match nothing is written, and the sign-in is
   * refused by the rules for an address that is taken, or in `validateUserInfo` below.
   *
   * A match that fails is no match. It is not the end either: `refusal` finds the person by the same
   * id, so nobody new is made of them, and if that cannot be asked the sign-in goes no further.
   */
  const joinDirectoryPerson = async (
    providerId: string,
    issuer: unknown,
    accountId: unknown,
    email: unknown,
  ): Promise<void> => {
    if (!directory) return;
    if (typeof issuer !== "string" || typeof accountId !== "string") return;
    const arrival: DirectoryArrival = {
      via: "oauth",
      providerId,
      personId: accountId,
      email: typeof email === "string" ? email : undefined,
    };
    const { adapter, internalAdapter } = await storage();
    const key = { issuer, accountId };
    if (await internalAdapter.findAccountByKey(key)) return;
    try {
      // In one transaction: once recognised, nobody else is given their entry before that shows here.
      const joined = await runWithTransaction(adapter, async () => {
        const userId = await directory.personOf(
          arrival,
          await getCurrentAdapter(adapter),
        );
        if (userId)
          await internalAdapter.createAccount({ ...key, providerId, userId });
        return userId;
      });
      if (joined) return;
    } catch (error) {
      // Said here because the refusal itself will not say why.
      console.error(
        JSON.stringify({
          type: "directory-sign-in-join-failed",
          provider: providerId,
          error: String(error),
        }),
      );
    }
    // Arriving twice at once, the other of the two has just put their account on file.
    if (await internalAdapter.findAccountByKey(key)) return;
    const refusal = await directory.refusal(arrival, adapter);
    if (!refusal) return;
    await refusals?.remember(refusal);
    await recordDirectoryRefusal(arrival, refusal);
  };

  /**
   * Okta, whose person is the one its signed ID token names.
   *
   * Better Auth checks that token, and then, when it carries no address, takes the whole profile from
   * the userinfo endpoint, by the access token, without checking that the two are about one person. The
   * access token can be the caller's to choose (`/sign-in/social` with an `idToken`), so somebody else's
   * from any application in the same Okta would open that person's account. OpenID Connect Core 5.3.2
   * has the subjects compared, and the answer thrown away when they differ.
   */
  const oktaPerson = (provider: ReturnType<typeof okta>) => ({
    ...provider,
    accountSubject: async ({
      tokens,
      profile,
    }: {
      tokens: { idToken?: string | undefined };
      profile: Record<string, unknown>;
    }) => {
      const { sub, email } = profile;
      if (typeof sub !== "string" || !sub)
        throw new Error("Okta did not say who signed in");
      if (tokens.idToken && decodeJwt(tokens.idToken).sub !== sub)
        throw new Error("Okta's ID token and userinfo are about two people");
      await joinDirectoryPerson("okta", provider.accountIssuer, sub, email);
      return sub;
    },
  });

  /*
   * The native app signs in through its custom scheme, and the Expo plugin appends the session cookie
   * to that redirect. Any Android app can register the same scheme, so the scheme is trusted only on
   * a deployment that runs the native app (EXPO_PROJECT_ID, as for push). Elsewhere a sign-in can
   * never be sent there.
   */
  const nativeApp = Boolean(process.env.EXPO_PROJECT_ID?.trim());
  const plugins = [
    ...(nativeApp ? [expo()] : []),
    /*
     * SCIM 2.0 at /api/auth/scim/v2, only when SCIM_BEARER_TOKEN is set. See scim.ts.
     */
    ...(scimPlugins
      ? [scim(scimPlugins.options), scimPlugins.catchUp, scimPlugins.recorder]
      : []),
    ...(refusals ? [refusals.plugin, denyListTable] : []),
    ...(config.xiongbaoAccount ? [accountSignInPlugin()] : []),
    electron({ clientID: "xiongbao-desktop", codeExpiresIn: 120 }),
    ...(authConfig.okta
      ? [
          genericOAuth({
            config: [
              oktaPerson(
                okta({
                  clientId: authConfig.okta.clientId,
                  clientSecret: authConfig.okta.clientSecret,
                  issuer: authConfig.okta.issuer,
                }),
              ),
            ],
          }),
        ]
      : []),
    /*
     * Identity providers a company registers while this is running, by SAML or OIDC.
     *
     * Always on, unlike the three above, because it has nothing to configure: what it can do
     * depends entirely on what an administrator has registered, and an empty table means it offers
     * nothing. Turning it on and off would only mean a deployment could hold a registered IdP that
     * silently stopped working.
     *
     * `provisionUser` runs when somebody arrives through one of them. Their role has to be written
     * here or they land with no role at all and the request guard refuses them with a 403, which
     * reads as a broken deployment rather than a first sign-in.
     *
     * Only a role, never the administrator one: this hook can run for a row that already existed
     * and was linked to, which may hold a password somebody else set. A listed address is promoted
     * by `applyConfiguredAdmin` at the session instead, which checks that and trusts an identity
     * provider an administrator registered even when SAML reports no verified flag.
     */
    sso({
      // Asked only with a directory: it needs the native transactions that SCIM switches on below.
      ...(directory ? { resolveUser: directory.resolveUser } : {}),
      provisionUser: async ({ user }) => {
        await seedRole(
          database,
          user.id,
          user.email,
          false,
          authConfig.initialAdminEmails,
        );
      },
    }),
  ];

  const invitations = createInvitationStore(database);
  const signUpGate = createSignUpGate({
    mode: authConfig.signUp,
    initialAdminEmails: authConfig.initialAdminEmails,
    allowedEmailDomains: authConfig.allowedEmailDomains,
    directoryProviders: [...addressVouchingProviders, "okta"],
    vouchingProviders: addressVouchingProviders,
    directoryConnected: Boolean(scimPlugins),
    invitations,
  });
  /**
   * The invitation an account being created came in on, from the check before it exists to the hook
   * after. Keyed on the endpoint context, which is one object from one to the other.
   */
  const arrivingOn = new WeakMap<
    object,
    { invitation: InvitationGrant; arrival: SignUpArrival }
  >();

  /**
   * When an account nobody invited was last recorded as refused, for the two that a program brings: a
   * 熊宝 account through the phone service, and a Microsoft one through a company app's token. Both ask
   * again on every call, and one row an hour says as much as a hundred would.
   */
  const refusedAccounts = new Map<string, number>();
  const refusedLately = ({
    method,
    providerId,
    email,
  }: SignUpArrival): boolean => {
    if (method !== ACCOUNT_METHOD && providerId !== "microsoft") return false;
    if (!email) return false;
    const last = refusedAccounts.get(email) ?? 0;
    if (Date.now() - last < REFUSAL_AGAIN_MS) return true;
    if (refusedAccounts.size >= 10_000) refusedAccounts.clear();
    refusedAccounts.set(email, Date.now());
    return false;
  };

  let typed = { rows: 0, until: 0 };
  /** A refusal of something anybody can type: {@link TYPED_ROWS} an hour, and a word when that is used up. */
  const recordTyped = async (
    email: string | undefined,
    refusal: Record<string, unknown>,
  ) => {
    const now = Date.now();
    if (now >= typed.until) typed = { rows: 0, until: now + TYPED_ROWS_MS };
    typed.rows += 1;
    if (typed.rows > TYPED_ROWS) return;
    const { until } = typed;
    const last = typed.rows === TYPED_ROWS;
    await record(auditStore, {
      eventType: "session.refused",
      targetType: "person",
      payload: {
        // Typed by anybody, before anything has checked it: a row nobody can delete holds no more of it
        // than an address can be long.
        email: email && email.length <= 254 ? email : undefined,
        ...refusal,
      },
    });
    if (last)
      await record(auditStore, {
        eventType: "session.refused",
        targetType: "person",
        payload: {
          refusal: "more_not_listed",
          until: new Date(until).toISOString(),
          reason: `${TYPED_ROWS} sign-ins and sign-ups were refused within an hour; more of them before this time are not listed`,
        },
      });
  };

  /** The one refusal for a sign-up nobody let in, said the same whether or not the address has an account. */
  const recordSignUpRefusal = async (arrival: SignUpArrival) => {
    if (refusedLately(arrival)) return;
    await recordTyped(arrival.email, {
      provider: arrival.providerId ?? arrival.method,
      reason:
        "public sign-up is closed, and this address was not invited or arrived without its invitation",
    });
  };

  const signInTries = createSignInTries(database, config.keyEncryptionKey);

  const auth = betterAuth({
    hooks: {
      /*
       * A password sign-up is answered before Better Auth looks the address up. Its own answer to a
       * taken address differs from its answer to a free one, so refused only at creation, a closed
       * sign-up would still tell anybody which addresses have accounts here.
       */
      before: createAuthMiddleware(async (context) => {
        if (context.path === "/sign-in/email") {
          const email = typedEmail(context.body);
          if (email === undefined) return;
          const wait = await signInTries.count(
            email,
            await knownBrowser(context),
          );
          if (!wait) return;
          if (wait.first)
            await recordTyped(email, {
              provider: "password",
              ...addressOf(context.headers),
              refusal: "too_many_tries",
              reason:
                "too many wrong passwords in a row for this address; until the wait is over it can only be signed in to from a browser used before",
            });
          throw new APIError(
            "TOO_MANY_REQUESTS",
            {
              code: SIGN_IN_WAIT_CODE,
              message: signInWaitMessage(wait.waitMs),
            },
            { "retry-after": String(Math.ceil(wait.waitMs / 1000)) },
          );
        }
        if (context.path !== "/sign-up/email") return;
        const arrival = passwordArrival(context.body);
        if (!(await signUpGate.admit(arrival)).allowed) {
          await recordSignUpRefusal(arrival);
          throw new APIError("FORBIDDEN", {
            code: SIGN_UP_CLOSED_CODE,
            message: SIGN_UP_CLOSED_MESSAGE,
          });
        }
        const refusal = options.legal?.refusalOf(
          (context.body as { legalVersion?: unknown } | undefined)
            ?.legalVersion,
        );
        if (refusal)
          throw new APIError("BAD_REQUEST", {
            code: "legal_consent_required",
            message: refusal,
          });
      }),
      after: createAuthMiddleware(async (context) => {
        if (!isPasswordPath(context)) return;
        const email = typedEmail(context.body);
        if (email === undefined) return;
        if (context.context.newSession) {
          if (context.path === "/sign-in/email")
            await signInTries.forget(email, await knownBrowser(context));
          const { name, attributes } = context.context.createAuthCookie(
            KNOWN_BROWSER,
            { maxAge: KNOWN_BROWSER_SECONDS },
          );
          await context.setSignedCookie(
            name,
            signInTries.browserCookie(email),
            context.context.secret,
            attributes,
          );
          return;
        }
        const { returned } = context.context;
        if (
          context.path === "/sign-in/email" &&
          returned instanceof APIError &&
          returned.status === "UNAUTHORIZED"
        )
          await recordTyped(email, {
            provider: "password",
            ...addressOf(context.headers),
            refusal: "wrong_password",
            reason: "wrong password, or nobody here has this address",
          });
      }),
    },
    user: {
      additionalFields: {
        preferences: {
          type: "json",
          required: false,
          // Settings validates and patches this field for both SSO and single-user mode.
          input: false,
        },
        /*
         * Directory groups, written by SCIM's projection (scim.ts) and read by the per-group
         * capability switches and network policies. Never accepted from a sign-in request.
         */
        groups: {
          type: "string[]",
          required: false,
          input: false,
        },
      },
      validateUserInfo: async ({ user, source }, context) => {
        /*
         * Better Auth joins an outside sign-in to whoever has its address now. When that address was
         * another person's here, Google or GitHub may still know it as theirs, so only the company's
         * own sign-ins are joined. Asked about the address the provider gave: the account's own can be
         * another by the time the account row is written.
         */
        if (
          source.action === "link-account" &&
          source.oauth &&
          !["okta", ...addressVouchingProviders].includes(
            source.oauth.providerId,
          ) &&
          typeof user.email === "string" &&
          typeof user.id === "string" &&
          (await wasSomebodyElses(database, user.email, user.id))
        ) {
          await record(auditStore, {
            eventType: "session.refused",
            targetType: "person",
            targetId: user.id,
            payload: {
              email: user.email,
              provider: source.oauth.providerId,
              reason:
                "this address was somebody else's here before; the provider was not linked to the account that has it now",
            },
          });
          return FORMER_LINK_REFUSAL;
        }
        /*
         * An outside sign-in about to join an account by its address, or to make one. Google and
         * GitHub verify an address, and that is not enough to be somebody the directory manages. One
         * that has an account already is only asked whether the directory has stopped them.
         */
        if (directory && source.method === "oauth") {
          const { providerId, profile } = source.oauth ?? {};
          const arrival: DirectoryArrival = {
            via: "oauth",
            providerId: providerId ?? "",
            personId: personIdOf(providerId, profile),
            email: typeof user.email === "string" ? user.email : undefined,
          };
          const known = source.action === "sign-in";
          const { adapter } = await storage();
          const refusal = known
            ? await directory.stopped(
                arrival,
                adapter,
                typeof user.id === "string" ? user.id : undefined,
              )
            : await directory.refusal(arrival, adapter);
          if (refusal) {
            // The company's own were recorded when the account was looked for, before this.
            if (known || (providerId !== "okta" && providerId !== "microsoft"))
              await recordDirectoryRefusal(arrival, refusal);
            return { error: refusal.code, errorDescription: refusal.message };
          }
        }
        const verdict = await decideSignInMethod({
          method: source.method,
          email: typeof user.email === "string" ? user.email : undefined,
          accountOnly,
          ssoRequired,
          initialAdminEmails: authConfig.initialAdminEmails,
        });
        // A way in that is closed to everybody is said first: an invitation would not open it.
        if (source.action === "create-user" && verdict !== "refuse") {
          arrivingOn.delete(context);
          const arrival: SignUpArrival =
            source.method === "email-password"
              ? passwordArrival(context.body)
              : {
                  method: source.method,
                  providerId: source.oauth?.providerId,
                  email:
                    typeof user.email === "string" ? user.email : undefined,
                  emailVerified: user.emailVerified === true,
                };
          const admitted = await signUpGate.admit(arrival);
          if (!admitted.allowed) {
            await recordSignUpRefusal(arrival);
            return {
              error: SIGN_UP_CLOSED_CODE,
              errorDescription: SIGN_UP_CLOSED_MESSAGE,
            };
          }
          if (admitted.invitation)
            arrivingOn.set(context, {
              invitation: admitted.invitation,
              arrival,
            });
        }
        if (verdict === "allow") return;
        const provider = source.oauth?.providerId ?? source.method;
        if (verdict === "break_glass") {
          await record(auditStore, {
            eventType: "session.break_glass",
            targetType: "person",
            payload: {
              email: user.email,
              provider,
              action: source.action,
              reason: `${breakGlassReason}, and this address is named in INITIAL_ADMIN_EMAILS, so it was let in another way`,
            },
          });
          return;
        }
        await record(auditStore, {
          eventType: "session.refused",
          targetType: "person",
          payload: {
            email: user.email,
            provider,
            reason: closedReason,
          },
        });
        return {
          error: accountOnly ? ACCOUNT_ONLY_CODE : "sso_required",
          errorDescription: closedMessage,
        };
      },
    },
    /*
     * Better Auth reads a hundred rows when a query names no limit, and does not say that it left some
     * out. The SCIM plugin names none where it reads a group's members and people's memberships, so
     * people past the hundredth row lost groups they are in, or kept one that was deleted.
     */
    advanced: { database: { defaultFindManyLimit: 100_000 } },
    baseURL: authConfig.baseUrl,
    /*
     * Nothing here takes a sign-in off an account or joins one to it on request. Left open, somebody in
     * an account that is not theirs could take the owner's off, or their own, by which what they set
     * up there is told from the owner's when they are put out (`directory-eviction.ts`).
     */
    disabledPaths: ["/unlink-account", "/link-social"],
    onAPIError: { errorURL: signInPage(config, authConfig.baseUrl) },
    secret: authConfig.secret,
    rateLimit: {
      customRules: { "/**": (request, rule) => addressRule(request, rule) },
    },
    trustedOrigins: [
      ...authConfig.trustedOrigins,
      ...(nativeApp ? NATIVE_APP_ORIGINS : []),
    ],
    /*
     * Wrapped, so a company's client secret is ciphertext in the column.
     *
     * The SSO plugin writes `oidc_config` and `saml_config` as plaintext JSON, and the client secret
     * for a customer's directory is inside them. Every other secret this deployment keeps goes
     * through `KEY_ENCRYPTION_KEY`; these two were the exception. See encrypt-sso-config.ts.
     */
    database: encryptSsoConfig(
      drizzleAdapter(adapterDatabase, {
        provider: "pg",
        usePlural: true,
        schema: {
          users,
          sessions,
          accounts,
          verifications,
          ssoProviders,
          scimConnectionBindings,
          scimIdentityTombstones,
          scimSubjects,
          scimUsers,
          directoryStops,
          // Read inside its transactions, as is the deny list below.
          directoryClaims,
          scimProjectionGrants,
          scimGroups,
          scimGroupMembers,
          // Read inside its transactions (`deny-list.ts`).
          removals: revokedAccess,
        },
        // The SCIM plugin needs interactive transactions; nothing else here asked for them.
        transaction: Boolean(scimPlugins),
      }),
      config.keyEncryptionKey,
    ),
    account: {
      /*
       * The provider's access and refresh tokens, encrypted at rest.
       *
       * Better Auth's own mechanism, which uses `BETTER_AUTH_SECRET` rather than
       * `KEY_ENCRYPTION_KEY`. Deliberately theirs: it encrypts on the way into storage and decrypts
       * on the way out, in the one place that knows every path a token takes, and hand-rolling that
       * inside somebody else's storage layer is how rows become permanently unreadable. It also
       * tolerates the plaintext already in the column, so switching it on does not invalidate the
       * accounts of everybody who has already signed in.
       */
      encryptOAuthTokens: true,
    },
    /*
     * Email and password, on top of whatever providers this deployment has.
     *
     * This product's own front door (ticket 004): a person arrives with nothing but an address and a
     * password — and, unless SIGNUP_MODE is `open`, an invitation (`sign-up-gate.ts`, asked in the
     * hook above) — and the `user.create` hook below gives them a Free subscription and a 分身 the
     * same way an OAuth arrival does. This path came late, which is why everything
     * here assumes a provider vouched for the address first — see the SSO-required refusal inside the
     * create hook, which is what keeps `ssoRequired` a wall rather than a suggestion once this is on.
     *
     * Better Auth 1.7's option is `emailAndPassword`, and it is a top-level option rather than a
     * plugin: the routes (`/api/auth/sign-up/email`, `/sign-in/email`) are then served by
     * `auth.handler`, so `app.ts` needs no new mounting.
     */
    emailAndPassword: { enabled: true },
    plugins,
    socialProviders: {
      ...(authConfig.google ? { google: authConfig.google } : {}),
      ...(authConfig.microsoft
        ? {
            microsoft: {
              clientId: authConfig.microsoft.clientId,
              clientSecret: authConfig.microsoft.clientSecret,
              tenantId: authConfig.microsoft.tenantId,
              mapProfileToUser: async (profile: Record<string, unknown>) => {
                const mapped = mapEntraProfile(profile);
                await joinDirectoryPerson(
                  "microsoft",
                  profile.iss,
                  profile.oid,
                  mapped.email,
                );
                return mapped;
              },
              verifyIdToken: async (token: string) =>
                options.vouchesForMicrosoftToken?.(token) ?? false,
            },
          }
        : {}),
      /*
       * GitHub, as Google is: a named provider with fixed endpoints and nothing to map.
       *
       * Better Auth asks GitHub for `user:email` and takes `emailVerified` from GitHub's own
       * `verified` flag on that address (false when GitHub does not vouch for it). It is not added to
       * any trusted-provider list, so an unverified GitHub address is never linked onto an existing
       * account. Nor is a verified one linked onto a row whose own address is unverified, which is
       * every password sign-up: Better Auth's `requireLocalEmailVerified` is on by default and is not
       * turned off here. Both refusals are generic to every social provider, not GitHub's own.
       */
      ...(authConfig.github ? { github: authConfig.github } : {}),
    },
    databaseHooks: {
      verification: {
        create: {
          after: (verification, context) =>
            carryDesktopSignIn(database, verification, context),
        },
      },
      account: {
        create: {
          /*
           * Refuse to attach a provider to a row somebody else may hold the password to.
           *
           * Better Auth links a provider that reports a verified address onto the existing row with
           * that address. Sign-up does not verify email, so the row may have been registered with
           * a password by whoever typed the address first; linking would hand the real person's
           * provider sign-in the squatter's account and leave the squatter's password working. A
           * row whose address nobody verified and which holds a password is therefore not joined:
           * the person signs in with the password they set, or an administrator removes the row, or
           * confirms whose it is when the company's directory asks (`directory-claims.ts`).
           */
          before: async (account) => {
            if (account.providerId === "credential") return;
            // Where it is being written: a second connection, asked for with one in hand, may never come.
            const { adapter } = await storage();
            const rows = await getCurrentAdapter(adapter);
            const holder = await rows.findOne<{
              email: string;
              emailVerified: boolean;
            }>({
              model: "user",
              where: [{ field: "id", value: account.userId }],
            });
            if (!holder || holder.emailVerified === true) return;
            const password = await rows.findOne({
              model: "account",
              where: [
                { field: "userId", value: account.userId },
                { field: "providerId", value: "credential" },
              ],
            });
            if (!password) return;
            // Unless an administrator has made sure of who that is, and this is the sign-in they meant.
            if (await directory?.confirmed(account, rows)) return;
            const recorded = record(auditStore, {
              eventType: "session.refused",
              targetType: "person",
              targetId: account.userId,
              payload: {
                email: holder.email,
                provider: account.providerId,
                reason:
                  "an unverified password account already holds this address; the provider was not linked to it",
              },
            });
            // That is a second connection too, and stays on the trail although this is rolled back.
            if (rows === adapter) await recorded;
            throw new APIError("FORBIDDEN", {
              message: LINK_REFUSAL_MESSAGE,
            });
          },
        },
      },
      user: {
        create: {
          /*
           * Refuse before the account exists.
           *
           * Somebody removed and then signing in again would otherwise arrive as a brand-new person
           * with a fresh id, no role and no memory of having been removed, which is why the deny
           * list is keyed on the address rather than the id.
           */
          before: async (user, context) => {
            /*
             * Asked before the deny list because it needs no query, and before the account exists
             * because an address this deployment does not admit must not leave a user row behind.
             */
            // 熊宝账号专用的地址，只有账号服务那条路能建（`xiongbao-account/service.ts`）。
            if (isAccountEmail(user.email) && !isAccountProvisioner()) {
              throw new APIError("FORBIDDEN", {
                message: ACCOUNT_RESERVED_MESSAGE,
              });
            }
            if (!domainAdmits(user.email)) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: {
                  email: user.email,
                  reason: "email domain not admitted by this deployment",
                },
              });
              throw new APIError("FORBIDDEN", {
                code: DOMAIN_REFUSAL_CODE,
                message: DOMAIN_REFUSAL_MESSAGE,
              });
            }
            /*
             * And before the row is written, so an SSO-required deployment gains no password account
             * to be locked out of later. Skipped for a provider, whose arrival already answered this
             * in `validateUserInfo`.
             */
            if (isPasswordPath(context)) {
              await refusePasswordSignInUnderSso(user.email, "sign-up");
            }
            if (await isRevoked?.(user.email)) {
              // The row a removed person coming back produces. Nothing else records the attempt:
              // no user row is written and no session exists to look at afterwards.
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: {
                  email: user.email,
                  reason: "access removed by an administrator",
                },
              });
              throw new APIError("FORBIDDEN", {
                code: ACCESS_REMOVED_CODE,
                message: `Your access to ${englishName()} has been removed.`,
              });
            }
            /*
             * The deny list has the address a person has now, and this may be one they had before. It
             * is the company directory that gives an address to somebody new, so it may, and so may an
             * administrator who sends them an invitation: whoever opened its link was given it. That a
             * provider verified the address says nothing, the person before may still have it there.
             * Whether that person is still here makes no difference: a second account of theirs would
             * outlive the first being stopped.
             */
            const arriving = context ? arrivingOn.get(context) : undefined;
            const former =
              !context?.path?.startsWith("/scim") &&
              (await wasSomebodyElses(database, user.email));
            if (former && !arriving?.arrival.invitationCode) {
              await record(auditStore, {
                eventType: "session.refused",
                targetType: "person",
                payload: {
                  email: user.email,
                  reason:
                    "this address was somebody else's here before; only the company directory or the link of an invitation can give it to somebody new",
                },
              });
              throw new APIError("FORBIDDEN", {
                code: ADDRESS_REFUSAL_CODE,
                message: ADDRESS_REFUSAL_MESSAGE,
              });
            }
            // Last, with nothing left that could refuse: from here the invitation is used.
            if (
              context &&
              arriving &&
              !(await invitations.claim(arriving.invitation.id))
            ) {
              arrivingOn.delete(context);
              if (former || !signUpGate.admitsUninvited(arriving.arrival)) {
                await recordSignUpRefusal(arriving.arrival);
                throw new APIError("FORBIDDEN", {
                  code: SIGN_UP_CLOSED_CODE,
                  message: SIGN_UP_CLOSED_MESSAGE,
                });
              }
            }
            return { data: user };
          },
          after: async (user, context) => {
            /*
             * Who is an administrator is decided by email, not by which provider signed them in. A
             * deployment mid-migration has the same person arriving through Entra one week and
             * Okta the next, and they are the same person to this list. Only a verified address
             * counts: a password sign-up is unverified, so naming its address grants nothing.
             */
            await seedRole(
              database,
              user.id,
              user.email,
              user.emailVerified === true,
              authConfig.initialAdminEmails,
            );
            // Every arrival path gets its tenant: a Free subscription and its 分身.
            await provisionTenant(database, user, { withStaffing: true });
            const invitation = context
              ? arrivingOn.get(context)?.invitation
              : undefined;
            if (invitation) {
              const { role } = invitation;
              await invitations.accept(invitation.id, user.id);
              // Only the server's own shell writes an administrator invitation (`grant-admin.ts`).
              if (role === "admin") await setRole(database, user.id, "admin");
              await record(
                auditStore,
                {
                  eventType: "person.invitation_accepted",
                  targetType: "person",
                  targetId: user.id,
                  actorUserId: user.id,
                  payload: {
                    email: user.email,
                    invitationId: invitation.id,
                    role,
                  },
                },
                user.id,
              );
            }
            // Checked before the account existed, by the hook at the top.
            if (isPasswordPath(context)) await options.legal?.accept(user.id);
            if (context?.path?.startsWith("/scim")) {
              await recordProvisioned(scimDeps, user);
            }
          },
        },
        update: { before: () => keepAddress() },
      },
      session: {
        create: {
          /*
           * And again for somebody who already has an account. The user hook above only fires for a
           * new one, so without this a removed person signs straight back in.
           */
          before: async (session, context) => {
            const [user] = await database
              .select({ email: users.email })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);
            /*
             * And again for an account that already exists, for the reason the deny list is checked
             * twice: the user hook fires only for a new one, so a domain later removed from the
             * list would otherwise keep admitting everybody who had already signed in once.
             */
            if (user && !domainAdmits(user.email)) {
              await record(
                auditStore,
                {
                  eventType: "session.refused",
                  targetType: "person",
                  targetId: session.userId,
                  actorUserId: session.userId,
                  payload: {
                    email: user.email,
                    reason: "email domain not admitted by this deployment",
                  },
                },
                session.userId,
              );
              throw new APIError("FORBIDDEN", {
                code: DOMAIN_REFUSAL_CODE,
                message: DOMAIN_REFUSAL_MESSAGE,
              });
            }
            if (user && (await isRevoked?.(user.email))) {
              // Whoever closed their own account is told so: nobody removed them.
              const closed = await closedBySelf(database, user.email);
              await record(
                auditStore,
                {
                  eventType: "session.refused",
                  targetType: "person",
                  targetId: session.userId,
                  actorUserId: session.userId,
                  payload: {
                    email: user.email,
                    reason: closed
                      ? "the person closed this account"
                      : "access removed by an administrator",
                  },
                },
                session.userId,
              );
              // With a code, a provider's sign-in ends on the page that says it in words.
              throw new APIError("FORBIDDEN", {
                code: closed ? CLOSED_ACCOUNT_CODE : ACCESS_REMOVED_CODE,
                message: closed
                  ? CLOSED_ACCOUNT_MESSAGE
                  : `Your access to ${englishName()} has been removed.`,
              });
            }
            /*
             * The password sign-in of somebody who already had an account.
             *
             * Only this path, and only here: the account was created before an administrator switched
             * SSO on, so nothing else would notice. A provider's session already passed
             * `validateUserInfo`, and `isPasswordPath` is what keeps this from re-asking.
             */
            if (isPasswordPath(context)) {
              await refusePasswordSignInUnderSso(user?.email, "sign-in");
            }
            return { data: session };
          },
          after: async (session, context) => {
            /*
             * Asked again now that the row exists. Access taken away while this sign-in was on its way
             * ends the sessions there are, and this one may not have been there yet. And by person, not
             * by address: the company directory can change that in the same moment.
             */
            if (await isAccessRevoked(database, session.userId)) {
              await database
                .delete(sessions)
                .where(eq(sessions.id, session.id));
              throw new APIError("FORBIDDEN", {
                code: ACCESS_REMOVED_CODE,
                message: `Your access to ${englishName()} has been removed.`,
              });
            }

            if (directory && (await claims.overtaken(session)))
              throw new APIError("FORBIDDEN", {
                message: DIRECTORY_AGAIN_MESSAGE,
              });
            const by = isAccountSignIn()
              ? "xiongbao"
              : await desktopSignIn(database, context);
            // While only 熊宝 accounts sign in, whoever still comes in another way does so as an
            // emergency. The desktop app's exchange is as the browser it came from was.
            if (accountOnly && by !== "xiongbao")
              await noteEmergencySignIn(database, session.createdAt);
            await stampSignIn(database, session.userId, session.createdAt);
            await markSession(database, session, by);

            /*
             * The configured floor, re-applied on every sign-in. Editing the list has to mean
             * something for people already in the table, or adding yourself after you first signed
             * in silently does nothing. Only promotes, and only verified addresses the list names:
             * everybody else's role belongs to the admin screen.
             */
            const promoted = await applyConfiguredAdmin(
              database,
              session.userId,
              authConfig.initialAdminEmails,
              addressVouchingProviders,
            );

            const [user] = await database
              .select({ email: users.email })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1);

            /*
             * The promotion, on the trail.
             *
             * The floor is applied silently by design, which meant anybody who could edit
             * `INITIAL_ADMIN_EMAILS` made themselves an administrator and nothing anywhere said so.
             * Written only when the role actually changed, so a returning administrator does not
             * produce one of these on every sign-in.
             */
            if (promoted) {
              await record(
                auditStore,
                {
                  eventType: "person.admin_by_configuration",
                  targetType: "person",
                  targetId: session.userId,
                  actorUserId: session.userId,
                  payload: {
                    email: user?.email,
                    reason:
                      "this address is named in INITIAL_ADMIN_EMAILS, so the configuration granted it",
                  },
                },
                session.userId,
              );
            }

            await record(
              auditStore,
              {
                eventType: "session.signed_in",
                targetType: "person",
                targetId: session.userId,
                actorUserId: session.userId,
                payload: { email: user?.email },
              },
              session.userId,
            );
            options.signedIn?.(session.userId);
          },
        },
      },
    },
  });

  // Typed by what is needed of it: the context's own type repeats every option above.
  storage = async () => (await auth.$context) as unknown as Storage;
  return Object.assign(auth, {
    /**
     * Whether the company's directory has stopped the person a provider set in the environment calls
     * `personId`, or this account is not theirs. For whoever takes that provider's word outside a sign-in here (`entra.ts`).
     */
    async directoryStopped(
      providerId: string,
      personId: string,
      userId: string,
    ): Promise<boolean> {
      if (!directory) return false;
      const { adapter } = await storage();
      const refusal = await directory.stopped(
        { via: "oauth", providerId, personId, email: undefined },
        adapter,
        userId,
      );
      return refusal !== undefined;
    },
  });
}
