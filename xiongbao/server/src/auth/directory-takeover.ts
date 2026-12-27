/**
 * Whether somebody the company's directory (SCIM) is about to create is here already, and who they are.
 *
 * Left alone, the directory only makes new people. One whose address has an account here is answered
 * with 409, for good: the directory never learns of them, and has nobody to deactivate on the day they
 * leave the company. That is everybody who was here before the directory was connected, and whoever
 * left and came back under a new id.
 *
 * They are taken over on the same proof a first sign-in is matched on (`directory-sign-in.ts`), read the
 * other way round: an account they already sign in with, from the directory's own sign-in, carries the
 * id the directory now sends. The same address proves nothing here either. An address passes from one
 * person to the next, and whoever holds an account at it may have typed it in. Whom that shows nothing
 * about, an administrator can settle (`directory-claims.ts`), and is taken over on their word.
 *
 * Being taken over lets nobody back in. An administrator's removal stands, and so that it does, the
 * address it is written under is never changed by this.
 *
 * Nor does the directory's own entry for an account say whose it is for good. Okta looks for one with the
 * same user name before it adds somebody, deletes none, and gives the one it finds the new person's id.
 * So whoever it stopped under one id comes back under another on the same proof as anybody else, and so
 * does the entry of an account that somebody has used change its id. What the entry was is written down
 * by the database (`directory_stops`), whatever version of this server is running.
 */
import { defineRequestState } from "@better-auth/core/context";
import type { SCIMOptions } from "@better-auth/scim";
import { deriveSAMLIdentityProviderEntityID } from "@better-auth/sso";
import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { decodeJwt } from "jose";
import {
  type AuditStore,
  recordPersonAuditEvent,
  recordPlatformAuditEvent,
} from "../audit";
import { removalOf, STOPPED_WITH_ANOTHER } from "./deny-list";
import type { DirectoryClaims, DirectoryPerson } from "./directory-claims";
import { formerlyOf, isAddress, isEntraIssuer } from "./directory-sign-in";

type ResolveUser = NonNullable<
  NonNullable<SCIMOptions["identity"]>["resolveUser"]
>;
type Reads = Pick<DBAdapter, "findOne" | "findMany">;
type Writes = Reads & Pick<DBAdapter, "delete">;
type Statements = NonNullable<Parameters<DirectoryClaims["returns"]>[2]>;

type Account = {
  id: string;
  userId: string;
  accountId: string;
  issuer: string | null;
  idToken: string | null;
};
type Person = { id: string };
type ScimUserRow = {
  id: string;
  externalId: string | null;
  primaryEmail: string;
  userName: string;
  displayName: string;
  active: boolean;
  serializedAttributes: string | null;
};
/** As the plugin hands somebody over, and what is kept of them. */
type Sent = Pick<
  Parameters<ResolveUser>[0]["resource"],
  "primaryEmail" | "userName" | "displayName" | "active"
>;
/** Somebody in the directory, or an id it has deleted, which keeps no address. */
type Listed = Pick<ScimUserRow, "externalId"> &
  Partial<Pick<ScimUserRow, "primaryEmail" | "userName">>;
type Provider = {
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
};

/** How many accounts are looked through at a time, where none can be found by the id. */
const PAGE = 500;

/** A directory asks again for everybody it could not create, several times an hour. Said once a day. */
const REFUSED_AGAIN_MS = 24 * 3_600_000;

const NOT_SHOWN =
  "an account here has this address, and none of its sign-ins shows it is the directory's person: the directory cannot take it over, or stop it when they leave, until an administrator confirms who they are";
const NO_ID =
  "an account here has this address, and the directory sent no id for its person that could be checked: map externalId to the person's id there";
const LOOK_AGAIN =
  "an administrator confirmed which account is this person's, and that no longer counts: the directory has changed what it says of them, a week has gone by, or whoever confirmed it is no administrator now. They have to be confirmed again";
const DECLINED =
  "an administrator found that the account at this address is somebody else's: give this person another address in the directory";
const HAD_ALREADY = "the directory has this person already, under another id";
const STOPPED_AS_ANOTHER =
  "whoever has this account was stopped while the directory had them under another id, or none, and it now says that the person with this one is active: they stay stopped until an administrator confirms that they are the same person";
const ANOTHER_ID =
  "the directory gave the entry of whoever uses this account another id: it keeps the one it had until an administrator confirms that the person with the new one is the same person";
const STOPPED_WITH_ID =
  "whoever has this account was stopped while the directory had them under an id, and it now says they are active without sending one that could be checked: map externalId to the person's id there";

/** Answered to the directory, which shows it to whoever runs it. */
const conflict = (detail: string) =>
  new APIError("CONFLICT", {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    status: "409",
    detail,
    scimType: "uniqueness",
  });
const NOT_GIVEN =
  "their company sign-in shows that they are the directory's person, and it was refused their account all the same: it cannot stop them when they leave";

const usable = (externalId: string | null | undefined): string | undefined =>
  externalId?.trim() && !isAddress(externalId) ? externalId : undefined;

/** What the directory said of somebody it wants created, for whoever has to tell who they are. */
function personSent(externalId: string, resource: Sent): DirectoryPerson {
  const { enterprise, title } = resource as {
    enterprise?: Record<string, unknown>;
    title?: unknown;
  };
  const details = {
    title,
    department: enterprise?.department,
    employeeNumber: enterprise?.employeeNumber,
  };
  return {
    externalId,
    email: resource.primaryEmail,
    userName: resource.userName,
    displayName: resource.displayName,
    active: resource.active,
    details: Object.fromEntries(
      Object.entries(details).filter(
        ([, value]) => typeof value === "string" && value.trim(),
      ),
    ),
  };
}

/** Put on the trail what became of somebody the directory sent who has an account here already. */
function takeoverRecorder(auditStore: AuditStore | undefined) {
  const refused = new Map<string, number>();
  return async (
    email: string,
    /** Whose account it is, when the directory now has them, or why it does not. */
    became: { userId: string; confirmedBy?: string } | { refused: string },
  ): Promise<void> => {
    if (!auditStore) return;
    if ("userId" in became) {
      const { userId, confirmedBy } = became;
      await recordPersonAuditEvent(auditStore, userId, {
        eventType: "person.provisioned",
        targetType: "person",
        targetId: userId,
        payload: {
          email,
          via: "SCIM",
          ...(confirmedBy ? { confirmedBy } : {}),
          note: confirmedBy
            ? "They had an account already: an administrator confirmed they are the directory's person."
            : "They had an account already: their company sign-in carries the directory's id for them.",
        },
      }).catch(() => undefined);
      return;
    }
    const said = `${email} ${became.refused}`;
    const last = refused.get(said);
    if (last !== undefined && Date.now() - last < REFUSED_AGAIN_MS) return;
    if (refused.size >= 10_000) refused.clear();
    refused.set(said, Date.now());
    await recordPlatformAuditEvent(auditStore, {
      eventType: "person.provision_refused",
      targetType: "person",
      payload: {
        email,
        via: "SCIM",
        reason: became.refused,
      },
    }).catch(() => undefined);
  };
}

/** What is read of these tables in Better Auth's own transactions, which has to be told of them for that. */
export const DIRECTORY_TABLES = {
  directoryStop: {
    fields: {
      externalId: { type: "string", required: true },
      stoppedAt: { type: "date", required: false },
    },
  },
  directoryClaim: {
    fields: {
      connectionId: { type: "string", required: true },
      externalId: { type: "string", required: true },
      userId: { type: "string", required: true },
      decision: { type: "string", required: false },
      notTheirs: { type: "string[]", required: true },
      lastAskedAt: { type: "date", required: true },
    },
  },
} satisfies BetterAuthPlugin["schema"];

/** What the directory has on file for an account, as the change it is making leaves that. */
export type DirectoryEntry = {
  /** Refuses the change when an administrator found that the account is not this person's. */
  isTheirs(): Promise<void>;
  /**
   * Refuses the change unless the person it is about is the one it had stopped, or had the entry for.
   * The administrator who said so, when it took one.
   */
  comesBack(statements: Statements): Promise<string | undefined>;
};

export function createDirectoryTakeover(options: {
  /** The SCIM connection this deployment has (`SCIM_CONNECTION_ID`). */
  connectionId: string;
  /** `SCIM_SIGN_IN_PROVIDER`. Without it no sign-in is the directory's, and nobody is taken over. */
  signInProvider: string | undefined;
  /** The company sign-ins set in the environment: Okta's issuer, and Microsoft's one tenant. */
  environment: { okta?: string | undefined; microsoft?: string | undefined };
  /** What administrators have settled about the people no sign-in shows. */
  claims: Pick<DirectoryClaims, "ask" | "proves" | "returns" | "settled">;
  auditStore: AuditStore | undefined;
}): {
  resolveUser: ResolveUser;
  entryOf(
    userId: string,
    database: Writes,
  ): Promise<DirectoryEntry | undefined>;
  /** Writes down whom it was given, once that is certain. */
  recorder: BetterAuthPlugin;
  alsoTheirs(
    state: { userId: string; active: boolean },
    database: Reads & Pick<DBAdapter, "update">,
    hold?: (userId: string) => Promise<unknown>,
  ): Promise<string[]>;
} {
  const { connectionId, signInProvider, environment, claims } = options;
  const record = takeoverRecorder(options.auditStore);

  /**
   * How to read the directory's id from an account its sign-in left on file, or null when no sign-in
   * is the directory's. The name of a provider is not enough to be that sign-in's, because it can be
   * registered again for another company: who issued the account decides.
   */
  async function theirs(database: Reads): Promise<{
    idIn: (account: Account) => string | undefined;
    /** Whether that id is what the account is kept by, so that one can be found by it. */
    keptById: boolean;
  } | null> {
    if (!signInProvider) return null;
    const byAccountId = (issued: (issuer: string) => boolean) => ({
      idIn: ({ issuer, accountId }: Account) =>
        issuer && issued(issuer) ? accountId : undefined,
      keptById: true,
    });
    if (signInProvider === "okta" && environment.okta) {
      const okta = environment.okta.replace(/\/$/, "");
      return byAccountId((issuer) => issuer === okta);
    }
    if (signInProvider === "microsoft" && environment.microsoft) {
      const tenant = environment.microsoft.trim().toLowerCase();
      return byAccountId(
        (issuer) =>
          isEntraIssuer(issuer) &&
          new URL(issuer).pathname.split("/")[1]?.toLowerCase() === tenant,
      );
    }
    const provider = await database.findOne<Provider>({
      model: "ssoProvider",
      where: [{ field: "providerId", value: signInProvider }],
    });
    if (!provider) return null;
    const issuedBy = provider.samlConfig
      ? deriveSAMLIdentityProviderEntityID(JSON.parse(provider.samlConfig))
      : provider.issuer;
    if (!provider.oidcConfig || !isEntraIssuer(issuedBy))
      return byAccountId((issuer) => issuer === issuedBy);
    /*
     * A registered Entra's accounts are kept by the token's subject, which is another in every
     * application. The object id is in the ID token kept with the account, checked when it arrived.
     */
    return {
      idIn: ({ issuer, idToken }) => {
        if (issuer !== issuedBy || !idToken) return undefined;
        try {
          const { oid } = decodeJwt(idToken);
          return typeof oid === "string" ? oid : undefined;
        } catch {
          // One that cannot be read is nobody's, and does not hide the accounts after it.
          return undefined;
        }
      },
      keptById: false,
    };
  }

  const at = (address: string, database: Reads) =>
    database.findOne<Person>({
      model: "user",
      where: [{ field: "email", value: address.toLowerCase() }],
    });

  /** Accounts the directory's sign-in may have left: whether it did, `theirs` says. */
  const accountsOf = (
    database: Reads,
    by:
      | { field: "accountId" | "userId"; value: string }
      | { field: "id"; operator: "gt"; value: string },
  ) =>
    database.findMany<Account>({
      model: "account",
      where: [{ field: "providerId", value: signInProvider ?? "" }, by],
      sortBy: { field: "id", direction: "asc" },
      limit: PAGE,
    });

  /**
   * Whose accounts from the directory's sign-in carry this id. `addresses` are the ones the directory has
   * for them, or null when it has deleted them and none is left. It is one person, who can have two here:
   * a registered Entra whose application was replaced finds nobody's account, and is given another.
   */
  async function holdersOf(
    externalId: string,
    addresses: readonly string[] | null,
    database: Reads,
  ): Promise<string[]> {
    const sign = await theirs(database);
    if (!sign) return [];
    const among = (accounts: Account[]) =>
      accounts
        .filter((account) => sign.idIn(account) === externalId)
        .map(({ userId }) => userId);
    if (sign.keptById)
      return among(
        await accountsOf(database, { field: "accountId", value: externalId }),
      );
    /*
     * No account can be found by the id, so the address says whose to look at, and the account whether it
     * is them. Without one every account is looked at. That is only when somebody is deleted: a full
     * sync of the directory would otherwise read them all once for each person in it.
     */
    const holders: string[] = [];
    for (const address of addresses ?? []) {
      const person = await at(address, database);
      if (person)
        holders.push(
          ...among(
            await accountsOf(database, { field: "userId", value: person.id }),
          ),
        );
    }
    let read = addresses ? undefined : "";
    while (read !== undefined) {
      const page = await accountsOf(database, {
        field: "id",
        operator: "gt",
        value: read,
      });
      holders.push(...among(page));
      read = page.length < PAGE ? undefined : page.at(-1)?.id;
    }
    return holders;
  }

  const rowOf = (userId: string, database: Reads) =>
    database.findOne<ScimUserRow>({
      model: "scimUser",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "userId", value: userId },
      ],
    });

  async function entryOf(
    userId: string,
    database: Writes,
  ): Promise<DirectoryEntry | undefined> {
    const row = await rowOf(userId, database);
    if (!row) return undefined;
    const externalId = usable(row.externalId);
    const person = () =>
      personSent(externalId ?? "", {
        ...(row.serializedAttributes
          ? JSON.parse(row.serializedAttributes)
          : {}),
        primaryEmail: row.primaryEmail,
        userName: row.userName,
        displayName: row.displayName,
        active: row.active,
      });
    /*
     * The question is put down once the directory's transaction is over: it names the person, whose row
     * that transaction may be holding, and would be undone with it.
     */
    const refuse = (reason: string): never => {
      setTimeout(() => {
        void (async () => {
          if (externalId) await claims.ask(person(), userId, row.id);
          await record(row.primaryEmail, { refused: reason });
        })().catch((error) =>
          console.error(
            JSON.stringify({
              type: "directory-claim-not-recorded",
              error: String(error),
            }),
          ),
        );
      }, 0);
      throw conflict(
        "An administrator has to confirm that this User is the person who has the account",
      );
    };
    /** An id it had deleted this account with once: nobody signs in with one that is down as deleted. */
    const usedAgain = async () => {
      if (externalId)
        await database.delete({
          model: "scimIdentityTombstone",
          where: [
            { field: "connectionId", value: connectionId },
            { field: "externalId", value: externalId },
            { field: "userId", value: userId },
          ],
        });
    };
    return {
      async isTheirs() {
        if (!externalId) return;
        const { notTheirs } = await claims.settled(externalId, database);
        if (notTheirs.includes(userId)) refuse(DECLINED);
      },
      async comesBack(statements) {
        const former = await formerlyOf(userId, database);
        if (!former) {
          await usedAgain();
          return undefined;
        }
        if (!externalId) return refuse(STOPPED_WITH_ID);
        const addresses = [row.primaryEmail, row.userName];
        const proven = (
          await holdersOf(externalId, addresses, database)
        ).includes(userId);
        const answer = proven
          ? undefined
          : await claims.returns(person(), userId, statements);
        if (typeof answer === "string")
          return refuse(
            answer === "unsettled"
              ? LOOK_AGAIN
              : former.stoppedAt
                ? STOPPED_AS_ANOTHER
                : ANOTHER_ID,
          );
        await database.delete({
          model: "directoryStop",
          where: [{ field: "id", value: userId }],
        });
        await usedAgain();
        return answer?.by;
      },
    };
  }

  /** Whether the directory has somebody active under one of the ids this person signs in with. */
  async function activeByAnotherId(
    userId: string,
    database: Reads,
  ): Promise<boolean> {
    const sign = await theirs(database);
    if (!sign) return false;
    const accounts = await accountsOf(database, {
      field: "userId",
      value: userId,
    });
    for (const externalId of accounts.map(sign.idIn)) {
      if (!externalId) continue;
      const listed = await database.findOne<{ active: boolean }>({
        model: "scimUser",
        where: [
          { field: "connectionId", value: connectionId },
          { field: "externalId", value: externalId },
        ],
      });
      if (listed?.active) return true;
    }
    return false;
  }

  const deletedEntriesOf = (userId: string, database: Reads) =>
    database.findMany<Listed>({
      model: "scimIdentityTombstone",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "userId", value: userId },
      ],
    });

  /**
   * The accounts that are this person's too, and that become active or inactive with them: their own
   * company sign-in opens them, and the directory has another here under the same id. It made that one
   * before `SCIM_SIGN_IN_PROVIDER` said which sign-in is its own, when it could recognise nobody. What it
   * says of somebody holds for all they have here.
   *
   * Not an account it has under an id of its own. It speaks for that one by that id. Nor is one stopped
   * by an id somebody no longer uses, while it has them active under another that opens the same
   * account. And one it had and deleted is not let back in by this: that is for an administrator, and
   * once they have, it lets in again only whom it stopped since. Nor is it one that an administrator found
   * to be somebody else's.
   */
  async function alsoTheirs(
    { userId, active }: { userId: string; active: boolean },
    database: Reads & Pick<DBAdapter, "update">,
    /** Taken before their row is, as whoever lets them back in at this moment does (`lockAccess`). */
    hold?: (userId: string) => Promise<unknown>,
  ): Promise<string[]> {
    const entry = await rowOf(userId, database);
    const known = entry ? [entry] : await deletedEntriesOf(userId, database);
    const others = new Set<string>();
    for (const { primaryEmail, userName, ...listed } of known) {
      const externalId = usable(listed.externalId);
      const addresses =
        entry && [primaryEmail, userName].filter((at) => at !== undefined);
      if (!externalId) continue;
      const holders = await holdersOf(externalId, addresses, database);
      for (const holder of new Set(holders.sort())) {
        if (holder === userId || (await rowOf(holder, database))) continue;
        await hold?.(holder);
        // Their row is kept until this is done, so that a change to another of their ids at this moment
        // waits, and is then judged by what this one has become. Judged side by side, neither sees the other.
        // So whatever is asked of them is asked after the wait, an entry of their own once more. Asked only
        // then, two people whose ids the directory has mixed up would each wait for the other, and one fail.
        await database.update({
          model: "user",
          where: [{ field: "id", value: holder }],
          update: { updatedAt: new Date() },
        });
        if (await rowOf(holder, database)) continue;
        const { notTheirs } = await claims.settled(externalId, database);
        if (notTheirs.includes(holder)) continue;
        const asItWas = active
          ? (await deletedEntriesOf(holder, database)).length > 0 &&
            (await removalOf(holder, database))?.revokedBy !==
              STOPPED_WITH_ANOTHER
          : await activeByAnotherId(holder, database);
        if (!asItWas) others.add(holder);
      }
    }
    return [...others];
  }

  /** Whose account this request of the directory's is about to be given. */
  const matched = defineRequestState<{
    email: string;
    userId: string;
    /** The administrator who said that it is theirs, when it took one. */
    confirmedBy?: string;
  } | null>(() => null);

  const resolveUser: ResolveUser = async ({ resource }, { database }) => {
    const { primaryEmail, userName } = resource;
    const externalId = usable(resource.externalId);
    const [signedIn] = externalId
      ? await holdersOf(externalId, [primaryEmail, userName], database)
      : [];
    // Unless an administrator found that this very account is somebody else's.
    const proven =
      externalId && signedIn && (await claims.proves(externalId, signedIn))
        ? signedIn
        : undefined;
    const holder = await at(primaryEmail, database);
    const settled =
      externalId && !proven
        ? await claims.ask(personSent(externalId, resource), holder?.id)
        : "unknown";
    if (settled === "unsettled" && !holder) {
      // Nobody has the address any more, and they are not somebody new either.
      await record(primaryEmail, { refused: LOOK_AGAIN });
      throw conflict("An administrator has to confirm who this User is again");
    }
    const confirmed = typeof settled === "object" ? settled : undefined;
    const userId = proven ?? confirmed?.userId;
    if (!userId) {
      // Refused by the plugin, which says no more than that the address is taken.
      if (holder)
        await record(primaryEmail, {
          refused: !externalId
            ? NO_ID
            : settled === "unsettled"
              ? LOOK_AGAIN
              : settled === "declined"
                ? DECLINED
                : NOT_SHOWN,
        });
      return { action: "create" };
    }
    // Somebody the directory has already, under another id. The plugin refuses to have them twice.
    if (await rowOf(userId, database))
      await record(primaryEmail, { refused: HAD_ALREADY });
    else
      await matched.set({
        email: primaryEmail,
        userId,
        ...(confirmed ? { confirmedBy: confirmed.by } : {}),
      });
    return {
      action: "link",
      userId,
      // Managed by the directory from now on, unless that would change their address: see above.
      profile: holder?.id === userId ? "manage" : "preserve",
    };
  };

  /**
   * Puts whom `resolveUser` matched on the trail, once the directory has been answered. Not before: it can
   * still be refused them, and a trail that says they were taken over would say that it can stop them.
   */
  const recorder = {
    id: "directory-takeover",
    hooks: {
      after: [
        {
          matcher: ({ path }) => path === "/scim/v2/Users",
          handler: createAuthMiddleware(async (context) => {
            const found = await matched.get();
            if (!found) return;
            const { email, ...given } = found;
            const { returned, adapter } = context.context;
            if (!isAPIError(returned)) await record(email, given);
            // It has them all the same when it asked several times at once: one of those was not refused.
            else if (!(await rowOf(given.userId, adapter)))
              await record(email, {
                refused: `${NOT_GIVEN} (${returned.body?.detail ?? returned.message})`,
              });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;

  return { resolveUser, entryOf, alsoTheirs, recorder };
}
