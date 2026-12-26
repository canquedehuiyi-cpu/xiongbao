/**
 * Whose account a company sign-in opens, when the company's directory (SCIM, `scim.ts`) made one.
 *
 * The directory creates the person before they have ever signed in, so their first sign-in has nothing
 * on file to match. Better Auth would match it by address, and rightly does not: the directory's
 * address was never verified here, a registered provider's is never taken as verified, and an address
 * is handed to somebody else when a person leaves. So the two are matched the one way that names a
 * person: the id the directory gave them there (`externalId`) is the id the sign-in carries.
 *
 * That id means something only from the sign-in that belongs to the directory. Another company's
 * provider can put any value in it, so its word is never taken: see `isTheirs`.
 *
 * An address the directory manages opens nothing by itself, whoever vouches for it, and makes no
 * second person either. Everybody the directory does not know signs in as they always have.
 */
import { acquireActiveSCIMUserLink } from "@better-auth/scim";
import type { SSOOptions } from "@better-auth/sso";
import type { DBTransactionAdapter } from "better-auth";

/** Shown when the sign-in is for somebody the directory has deactivated or deleted. */
export const DIRECTORY_INACTIVE_MESSAGE =
  "公司目录里这个人已停用或已删除，不能登录。需要恢复请联系管理员。";

/** Shown when the address is somebody's in the directory, and the sign-in does not prove it is them. */
export const DIRECTORY_UNMATCHED_MESSAGE =
  "这个邮箱由公司目录管理，但这次登录对不上目录里的这个人。请用公司的登录方式；如果用的就是它，请联系管理员。";

/** A sign-in as its provider has already proven it. */
export type DirectoryArrival = {
  /** `registered`: added by an administrator (SAML or OIDC). `oauth`: set in the environment. */
  via: "registered" | "oauth";
  providerId: string;
  email: string | undefined;
  /** What the provider calls this person, in the form the directory would send it. */
  personId: string | undefined;
};

export type DirectoryRefusal = {
  code: "directory_person_inactive" | "directory_person_not_matched";
  message: string;
  /** For the trail, where an administrator reads why. */
  reason: string;
};

type ResolveUser = NonNullable<SSOOptions["resolveUser"]>;

/** Where Microsoft Entra issues tokens: worldwide, US Government and China, v2.0 and v1.0. */
const ENTRA_ISSUERS = new Set([
  "login.microsoftonline.com",
  "login.microsoftonline.us",
  "login.partner.microsoftonline.cn",
  "sts.windows.net",
  "sts.chinacloudapi.cn",
]);

/**
 * The directory's own id for whoever this OIDC sign-in is about.
 *
 * The subject, except from Entra, whose subject is different in every application: there it is the
 * object id. `oid` from anybody else is a claim with that name and nothing more.
 */
export function oidcPersonId(
  issuer: string,
  claims: Record<string, unknown>,
): string | undefined {
  const host = URL.canParse(issuer) ? new URL(issuer).host : "";
  const id = ENTRA_ISSUERS.has(host) ? claims.oid : claims.sub;
  return typeof id === "string" ? id : undefined;
}

export function createDirectorySignIn(options: {
  /** The SCIM connection this deployment has (`SCIM_CONNECTION_ID`). */
  connectionId: string;
  /** `SCIM_SIGN_IN_PROVIDER`: which sign-in is the directory's, for a deployment with several. */
  signInProvider: string | undefined;
  /** The sign-ins set in the environment that are one company's own: Okta, single-tenant Microsoft. */
  companyProviders: readonly string[];
  /** Told of each refusal at a registered provider, to put it on the trail. */
  onRefused: (
    arrival: DirectoryArrival,
    refusal: DirectoryRefusal,
  ) => Promise<void>;
}) {
  const { connectionId, signInProvider } = options;

  /**
   * Is this arrival's provider the one the directory's people sign in with?
   *
   * It is when it is the only company sign-in there is, or when the deployment named it. With several
   * and none named there is no telling, so nobody is matched rather than somebody by a guess. Answers
   * why not, for the trail.
   */
  async function isTheirs(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<true | string> {
    const registered = await database.findMany<{ providerId: string }>({
      model: "ssoProvider",
      select: ["providerId"],
      ...(signInProvider
        ? { where: [{ field: "providerId", value: signInProvider }] }
        : {}),
    });
    const all = [
      ...options.companyProviders.map((id) => ({ via: "oauth", id })),
      ...registered.map((row) => ({ via: "registered", id: row.providerId })),
    ];
    const theirs = signInProvider
      ? all.filter(({ id }) => id === signInProvider)
      : all;
    const [only, another] = theirs;
    if (!only)
      return signInProvider
        ? `SCIM_SIGN_IN_PROVIDER names ${signInProvider}, which is no company sign-in here`
        : "this deployment has no company sign-in for the directory's people";
    if (another)
      return "several company sign-ins could be the directory's; set SCIM_SIGN_IN_PROVIDER to the one that is";
    if (only.via !== arrival.via || only.id !== arrival.providerId)
      return `the directory's people sign in with ${only.id}`;
    return true;
  }

  /** The id to match on, unless it is an address: those move from one person to the next. */
  const usableId = (arrival: DirectoryArrival) =>
    arrival.personId?.trim() && !arrival.personId.includes("@")
      ? arrival.personId
      : undefined;

  /** The person here whose address, or name in the directory, this is, when the directory made them. */
  async function managedAt(
    email: string,
    database: DBTransactionAdapter,
  ): Promise<boolean> {
    const ours = { field: "connectionId", value: connectionId };
    const named = await database.findOne({
      model: "scimUser",
      where: [ours, { field: "userName", value: email, mode: "insensitive" }],
    });
    if (named) return true;
    const holder = await database.findOne<{ id: string }>({
      model: "user",
      where: [{ field: "email", value: email.toLowerCase() }],
    });
    return holder ? await manages(holder.id, database) : false;
  }

  /** Whether the directory made this person, whatever has become of them there since. */
  async function manages(
    userId: string,
    database: DBTransactionAdapter,
  ): Promise<boolean> {
    for (const model of ["scimUser", "scimIdentityTombstone"]) {
      const row = await database.findOne({
        model,
        where: [
          { field: "connectionId", value: connectionId },
          { field: "userId", value: userId },
        ],
      });
      if (row) return true;
    }
    return false;
  }

  /**
   * The person the directory made whom this sign-in is, or undefined. Only somebody active there: the
   * plugin's own lookup, by the exact connection and id, which a change to the same person at that
   * moment makes fail rather than miss.
   */
  async function personOf(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<string | undefined> {
    const externalId = usableId(arrival);
    if (!externalId || (await isTheirs(arrival, database)) !== true)
      return undefined;
    const link = await acquireActiveSCIMUserLink(
      { connectionId, externalId },
      { database },
    );
    return link?.userId;
  }

  /**
   * Why this sign-in may neither join an account nor make one, or undefined when the directory has no
   * say in it. For one that no account is on file for and `personOf` did not match.
   */
  async function refusal(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<DirectoryRefusal | undefined> {
    const externalId = usableId(arrival);
    const theirs = await isTheirs(arrival, database);
    if (externalId && theirs === true) {
      const where = [
        { field: "connectionId", value: connectionId },
        { field: "externalId", value: externalId },
      ];
      const stopped =
        (await database.findOne({
          model: "scimUser",
          where: [...where, { field: "active", value: false }],
        })) ??
        (await database.findOne({ model: "scimIdentityTombstone", where }));
      // At whatever address they arrive: a new one there must not make them somebody new here.
      if (stopped)
        return {
          code: "directory_person_inactive",
          message: DIRECTORY_INACTIVE_MESSAGE,
          reason: "the directory has deactivated or deleted this person",
        };
    }
    if (!arrival.email || !(await managedAt(arrival.email, database)))
      return undefined;
    const why =
      theirs !== true
        ? theirs
        : externalId
          ? "its id for them is not the externalId the directory sent"
          : "it names them by an address, which is not an id";
    return {
      code: "directory_person_not_matched",
      message: DIRECTORY_UNMATCHED_MESSAGE,
      reason: `the directory manages this address, and the sign-in did not prove it is that person: ${why}`,
    };
  }

  /**
   * For every sign-in at a registered provider, inside the transaction that signs them in.
   *
   * An account already on file is theirs as it is. Its provider is brought up to date first, for a
   * company registered again under another name: Better Auth does that by itself until it is given
   * this function, and then refuses instead.
   */
  const resolveUser: ResolveUser = async (input, { database }) => {
    const { issuer, accountId } = input.accountKey;
    const known = await database.findOne<{ id: string; providerId: string }>({
      model: "account",
      where: [
        { field: "issuer", value: issuer },
        { field: "accountId", value: accountId },
      ],
    });
    if (known) {
      if (known.providerId !== input.providerId)
        await database.update({
          model: "account",
          where: [{ field: "id", value: known.id }],
          update: { providerId: input.providerId },
        });
      return { action: "continue" };
    }
    const arrival: DirectoryArrival = {
      via: "registered",
      providerId: input.providerId,
      email: input.providerUser.email,
      personId:
        input.protocol === "oidc"
          ? oidcPersonId(issuer, input.verifiedIdTokenClaims)
          : accountId,
    };
    const userId = await personOf(arrival, database);
    if (userId) return { action: "link", userId, profile: "preserve" };
    const refused = await refusal(arrival, database);
    if (!refused) return { action: "continue" };
    await options.onRefused(arrival, refused);
    return { action: "reject", code: refused.code, message: refused.message };
  };

  return { personOf, refusal, resolveUser };
}

export type DirectorySignIn = ReturnType<typeof createDirectorySignIn>;
