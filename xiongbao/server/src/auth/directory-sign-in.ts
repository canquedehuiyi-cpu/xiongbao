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
 * provider can put any value in it, so its word is never taken, and which sign-in it is has to be said
 * (`SCIM_SIGN_IN_PROVIDER`). It is not guessed, not even with one sign-in here: providers are added and
 * removed while people work, and the one left over may be somebody else's.
 *
 * An address the directory manages opens nothing by itself, whoever vouches for it, and makes no
 * second person either. Everybody the directory does not know signs in as they always have.
 */
import { acquireActiveSCIMUserLink } from "@better-auth/scim";
import type { SSOOptions } from "@better-auth/sso";
import type { DBTransactionAdapter } from "better-auth";
import { decodeJwt } from "jose";
import { removalOf, SCIM_REVOKED_BY_PREFIX } from "./deny-list";
import type { DirectoryClaims } from "./directory-claims";

/** Shown when the sign-in is for somebody the directory has deactivated or deleted. */
export const DIRECTORY_INACTIVE_MESSAGE =
  "公司目录里这个人已停用或已删除，不能登录。需要恢复请联系管理员。";

/** Shown when the address is somebody's in the directory, and the sign-in does not prove it is them. */
export const DIRECTORY_UNMATCHED_MESSAGE =
  "这个邮箱由公司目录管理，但这次登录对不上目录里的这个人。请用公司的登录方式；如果用的就是它，请联系管理员。";

/** Shown when an administrator found that the account at the sign-in's address is somebody else's. */
export const DIRECTORY_NOT_THEIRS_MESSAGE =
  "管理员核实过，这个账号属于另一个人，不能用这次登录打开。请联系管理员。";

/** Shown when the account at the sign-in's address turned out to have been two people's address. */
export const DIRECTORY_SHARED_MESSAGE =
  "管理员核实过，这个邮箱不止一个人用过，所以不能凭邮箱用新的登录方式打开这个账号。请用原来的登录方式，或者联系管理员。";

/** Shown when an administrator found their account, and the directory has yet to take it over. */
export const DIRECTORY_PENDING_MESSAGE =
  "管理员已经核实过你的账号，要等公司目录更新以后，才能用公司登录打开它。请稍后再试，或者联系管理员。";

/** Shown when an administrator put somebody out of the account while this sign-in was on its way. */
export const DIRECTORY_AGAIN_MESSAGE =
  "管理员刚刚核实过这个账号，所有登录都退出了。请过几秒再登录一次。";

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

export const isEntraIssuer = (issuer: string): boolean =>
  URL.canParse(issuer) && ENTRA_ISSUERS.has(new URL(issuer).host);

/**
 * How far the database's clock, which a removal is told by, may be from the server's, which a deletion
 * is. Within it a removal counts as the earlier of the two: that keeps somebody out until they are
 * restored, where the other way would let in somebody who never was.
 */
const CLOCKS_APART_MS = 5 * 60_000;

/** An address is nobody's id: those move from one person to the next. */
export const isAddress = (id: string): boolean => id.includes("@");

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
  const id = isEntraIssuer(issuer) ? claims.oid : claims.sub;
  return typeof id === "string" ? id : undefined;
}

/** An account as it is on file, or about to be. */
type AccountOnFile = {
  accountId: string;
  issuer?: string | null | undefined;
  idToken?: string | null | undefined;
};
type NewAccount = AccountOnFile & { providerId: string; userId: string };

/**
 * What the directory would call the person with this account at a company's sign-in. A registered
 * Entra's subject is another in every application; the object id is in the token kept with it.
 */
export function directoryIdOf({
  accountId,
  idToken,
  issuer,
}: AccountOnFile): string {
  const byToken =
    idToken && issuer && isEntraIssuer(issuer)
      ? oidcPersonId(issuer, decodeJwt(idToken))
      : undefined;
  return byToken ?? accountId;
}

/**
 * Whom the directory had this account for before it gave their entry another id, or stopped them. There
 * for as long as nobody has settled that whoever has the entry now is the same person: the database
 * forgets it as soon as they are active under that id again.
 */
export const formerlyOf = (
  userId: string,
  database: Pick<DBTransactionAdapter, "findOne">,
) =>
  database.findOne<{
    /** Empty when it had none for them that says who somebody is. */
    externalId: string;
    /** Null when it had not stopped them. */
    stoppedAt: Date | null;
  }>({
    model: "directoryStop",
    where: [{ field: "id", value: userId }],
  });

export function createDirectorySignIn(options: {
  /** The SCIM connection this deployment has (`SCIM_CONNECTION_ID`). */
  connectionId: string;
  /** `SCIM_SIGN_IN_PROVIDER`: which sign-in is the directory's. Without it nobody is matched. */
  signInProvider: string | undefined;
  /** The sign-ins set in the environment that are one company's own: Okta, single-tenant Microsoft. */
  companyProviders: readonly string[];
  /** What administrators have settled about the people no sign-in shows (`directory-claims.ts`). */
  claims: Pick<DirectoryClaims, "settled" | "contested" | "confirmed">;
  /** Told of each refusal at a registered provider, to put it on the trail. */
  onRefused: (
    arrival: DirectoryArrival,
    refusal: DirectoryRefusal,
  ) => Promise<void>;
}) {
  const { connectionId, signInProvider, claims } = options;

  /** An environment sign-in's id is never a registered provider's too: Better Auth reserves it. */
  const theirKind =
    signInProvider && options.companyProviders.includes(signInProvider)
      ? "oauth"
      : "registered";

  /** Is this arrival's provider the one the directory's people sign in with? If not, why, for the trail. */
  function isTheirs(arrival: DirectoryArrival): true | string {
    if (!signInProvider)
      return "SCIM_SIGN_IN_PROVIDER does not say which company sign-in is the directory's";
    if (arrival.via !== theirKind || arrival.providerId !== signInProvider)
      return `SCIM_SIGN_IN_PROVIDER is ${signInProvider}, and this is not that company's own sign-in`;
    return true;
  }

  /** Whether it is a company's at all, whose id for somebody may be the directory's. */
  const isCompanys = (arrival: DirectoryArrival): boolean =>
    arrival.via === "registered" ||
    options.companyProviders.includes(arrival.providerId);

  /** Whether it is theirs, or could be, for as long as nothing says which one is. */
  const mayBeTheirs = (arrival: DirectoryArrival): boolean =>
    signInProvider ? isTheirs(arrival) === true : isCompanys(arrival);

  const usableId = (arrival: DirectoryArrival) =>
    arrival.personId?.trim() && !isAddress(arrival.personId)
      ? arrival.personId
      : undefined;

  /**
   * What the directory says of the person with this very id. Asked to turn somebody away, never to let
   * them in, so an id that is an address counts here.
   *
   * `passed on`: it has given them the entry of somebody else, and nobody has confirmed that they are
   * one person. Only an older version of this server lets it (`catchUp`, scim.ts).
   */
  async function standing(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<"active" | "passed on" | "inactive" | "deleted" | undefined> {
    if (!arrival.personId?.trim()) return undefined;
    const where = [
      { field: "connectionId", value: connectionId },
      { field: "externalId", value: arrival.personId },
    ];
    const listed = await database.findOne<{ active: boolean; userId: string }>({
      model: "scimUser",
      where,
    });
    if (listed && !listed.active) return "inactive";
    if (listed)
      return (await formerlyOf(listed.userId, database))
        ? "passed on"
        : "active";
    const deleted = await database.findOne({
      model: "scimIdentityTombstone",
      where,
    });
    return deleted ? "deleted" : undefined;
  }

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

  /**
   * Whether the directory made this person, whatever has become of them there since. One it deleted
   * without an id left nothing there, but was put down as stopped.
   */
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
    return (await formerlyOf(userId, database)) !== null;
  }

  /** Whom the directory had under this very id when it deleted them, and when that was. */
  const deletedUnder = async (
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ) =>
    (await standing(arrival, database)) === "deleted"
      ? await database.findOne<{ userId: string; deletedAt: Date }>({
          model: "scimIdentityTombstone",
          where: [
            { field: "connectionId", value: connectionId },
            { field: "externalId", value: arrival.personId ?? "" },
          ],
        })
      : null;

  /**
   * Whoever was deleted under this id, once an administrator has let them back in: they are the
   * administrator's to stop from then on, and have no other way in to come back by. Not somebody the
   * directory has under another id. That one is theirs now, and this one is given up. Nor whoever it had
   * passed a stopped person's entry on to before it deleted that: the account is the other's.
   */
  async function letBackIn(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<string | undefined> {
    const userId = (await deletedUnder(arrival, database))?.userId;
    if (!userId) return undefined;
    const former = await formerlyOf(userId, database);
    if (former && former.externalId !== arrival.personId) return undefined;
    const anew = await database.findOne({
      model: "scimUser",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "userId", value: userId },
      ],
    });
    return anew || (await removalOf(userId, database)) ? undefined : userId;
  }

  /**
   * The person the directory made whom this sign-in is, or undefined. Somebody active there: the
   * plugin's own lookup, by the exact connection and id, which a change to the same person at that
   * moment makes fail rather than miss. Or somebody it deleted who may be here all the same.
   */
  async function personOf(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<string | undefined> {
    const externalId = usableId(arrival);
    if (!externalId || isTheirs(arrival) !== true) return undefined;
    const link = await acquireActiveSCIMUserLink(
      { connectionId, externalId },
      { database },
    );
    const found = link
      ? (await formerlyOf(link.userId, database))
        ? undefined
        : link.userId
      : await letBackIn(arrival, database);
    if (!found) return undefined;
    const { notTheirs } = await claims.settled(externalId, database);
    return notTheirs.includes(found) ? undefined : found;
  }

  const inactive: DirectoryRefusal = {
    code: "directory_person_inactive",
    message: DIRECTORY_INACTIVE_MESSAGE,
    reason: "the directory has deactivated or deleted this person",
  };

  const notTheirs: DirectoryRefusal = {
    code: "directory_person_not_matched",
    message: DIRECTORY_NOT_THEIRS_MESSAGE,
    reason: "an administrator found that this account is somebody else's",
  };

  /**
   * An administrator has looked at the person with this id and at an account here, and found two people:
   * a provider vouching for the address must not join them after all, or the directory would take the
   * account over on the strength of it. That holds for any company's sign-in, since one can be
   * registered again under another name. Or found one, and until the directory has acted on that, the
   * directory's sign-in with another address must not make a second one of them.
   *
   * Nor does any other sign-in join an account by an address that two people have had. A GitHub or Google
   * account of whoever was put out vouches for it as well as the owner's would, and goes on doing so
   * when the directory has another address for them.
   */
  async function settledOtherwise(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<DirectoryRefusal | undefined> {
    const externalId = isCompanys(arrival) ? usableId(arrival) : undefined;
    const found = externalId
      ? await claims.settled(externalId, database)
      : undefined;
    const holder = arrival.email
      ? await database.findOne<{ id: string }>({
          model: "user",
          where: [{ field: "email", value: arrival.email.toLowerCase() }],
        })
      : null;
    if (holder && found?.notTheirs.includes(holder.id)) return notTheirs;
    if (found?.theirs && mayBeTheirs(arrival))
      return holder?.id === found.theirs
        ? undefined
        : {
            code: "directory_person_not_matched",
            message: DIRECTORY_PENDING_MESSAGE,
            reason:
              "an administrator confirmed which account is this person's, and the directory has not taken it over yet",
          };
    return holder && (await claims.contested(holder.id, database))
      ? {
          code: "directory_person_not_matched",
          message: DIRECTORY_SHARED_MESSAGE,
          reason:
            "an administrator found that two people have had this address, so it does not show whose sign-in this is",
        }
      : undefined;
  }

  /**
   * Why this sign-in may neither join an account nor make one, or undefined when the directory has no
   * say in it. For one that no account is on file for and `personOf` did not match.
   *
   * Both the id and the address are asked about. By the address alone, somebody the directory stopped,
   * or could not be matched at this moment, would become somebody new here by arriving with another.
   */
  async function refusal(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
  ): Promise<DirectoryRefusal | undefined> {
    const theirs = isTheirs(arrival);
    const known = mayBeTheirs(arrival)
      ? await standing(arrival, database)
      : undefined;
    if (known === "inactive" || known === "deleted") return inactive;
    if (
      !known &&
      !(arrival.email && (await managedAt(arrival.email, database)))
    )
      return settledOtherwise(arrival, database);
    const why =
      theirs !== true
        ? theirs
        : known === "passed on"
          ? "it gave them the entry of somebody else, and an administrator has yet to confirm that they are one person"
          : known
            ? usableId(arrival)
              ? "the directory was changing them at that moment, or its connection is closed"
              : "it names them by an address, which is not an id"
            : "its id for them is not the externalId the directory sent";
    return {
      code: "directory_person_not_matched",
      message: DIRECTORY_UNMATCHED_MESSAGE,
      reason: `the directory manages this person, and the sign-in did not prove it is them: ${why}`,
    };
  }

  /**
   * Why somebody with an account on file may not use it: the directory has stopped them. By their id,
   * because the deny list is by address, and the directory can change that, or know them here under
   * another one than they first signed in with.
   *
   * Somebody deleted there is no longer the directory's to stop, and an administrator may let them back
   * in. Until one does they are out of every account their sign-in opens, whichever of them the
   * directory had: it has nothing more to say about a deleted id, so nothing would put them out later.
   * Once one has, a removal that comes after is an administrator's, of the account it names and no other.
   *
   * Nor is an id it deleted good for somebody who came back under another: that one is theirs then, and the
   * deny list is lifted for it, not for the old one. The same goes for an id it took from their entry once
   * they were stopped, whoever that is for now.
   *
   * Nor an account that an administrator found to be somebody else's, however they came to be joined to it.
   */
  async function stopped(
    arrival: DirectoryArrival,
    database: DBTransactionAdapter,
    /** Whose account is on file for this sign-in. */
    userId: string | undefined,
  ): Promise<DirectoryRefusal | undefined> {
    const externalId = usableId(arrival);
    if (
      userId &&
      externalId &&
      isCompanys(arrival) &&
      (await claims.settled(externalId, database)).notTheirs.includes(userId)
    )
      return notTheirs;
    if (isTheirs(arrival) !== true) return undefined;
    const known = await standing(arrival, database);
    if (known === "inactive") return inactive;
    const deleted = await deletedUnder(arrival, database);
    const former =
      known === undefined && userId
        ? await formerlyOf(userId, database)
        : undefined;
    const old =
      former?.stoppedAt && former.externalId === externalId
        ? userId
        : deleted?.userId;
    if (!old) return undefined;
    const anew = await database.findOne({
      model: "scimUser",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "userId", value: old },
      ],
    });
    if (anew)
      return {
        ...inactive,
        reason: known
          ? "the directory deleted this id, and has them under another"
          : "the directory stopped them under this id, and has their account under another",
      };
    const removal = await removalOf(old, database);
    const sinceThen =
      removal &&
      (!deleted ||
        removal.revokedBy.startsWith(SCIM_REVOKED_BY_PREFIX) ||
        +removal.revokedAt - +deleted.deletedAt <= CLOCKS_APART_MS);
    return sinceThen
      ? {
          ...inactive,
          reason: `the directory deleted this person, and nobody has restored ${removal.email} since`,
        }
      : undefined;
  }

  /**
   * Whether this new account is the directory's sign-in of somebody an administrator has confirmed the
   * account it joins to be. Somebody who only had a password has nothing else to show it by.
   */
  async function confirmed(
    account: NewAccount,
    database: Parameters<typeof claims.confirmed>[2],
  ): Promise<boolean> {
    if (!signInProvider || account.providerId !== signInProvider) return false;
    return claims.confirmed(account.userId, directoryIdOf(account), database);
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
    const known = await database.findOne<{
      id: string;
      providerId: string;
      userId: string;
    }>({
      model: "account",
      where: [
        { field: "issuer", value: issuer },
        { field: "accountId", value: accountId },
      ],
    });
    const arrival: DirectoryArrival = {
      via: "registered",
      providerId: input.providerId,
      email: input.providerUser.email,
      personId:
        input.protocol === "oidc"
          ? oidcPersonId(issuer, input.verifiedIdTokenClaims)
          : accountId,
    };
    const refuse = async (refused: DirectoryRefusal) => {
      await options.onRefused(arrival, refused);
      return {
        action: "reject",
        code: refused.code,
        message: refused.message,
      } as const;
    };
    if (known) {
      const refused = await stopped(arrival, database, known.userId);
      if (refused) return refuse(refused);
      if (known.providerId !== input.providerId)
        await database.update({
          model: "account",
          where: [{ field: "id", value: known.id }],
          update: { providerId: input.providerId },
        });
      return { action: "continue" };
    }
    const userId = await personOf(arrival, database);
    if (userId) return { action: "link", userId, profile: "preserve" };
    const refused = await refusal(arrival, database);
    return refused ? refuse(refused) : { action: "continue" };
  };

  return { personOf, refusal, stopped, confirmed, resolveUser };
}

export type DirectorySignIn = ReturnType<typeof createDirectorySignIn>;
