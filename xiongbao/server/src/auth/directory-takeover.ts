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
 * So whoever it stopped under one id comes back under another on the same proof as anybody else. Whom it
 * stopped is written down by the database (`directory_stops`), whatever version of this server is running.
 */
import type { SCIMOptions } from "@better-auth/scim";
import { deriveSAMLIdentityProviderEntityID } from "@better-auth/sso";
import type { BetterAuthPlugin, DBAdapter } from "better-auth";
import { APIError } from "better-auth/api";
import { decodeJwt } from "jose";
import {
  type AuditStore,
  recordPersonAuditEvent,
  recordPlatformAuditEvent,
} from "../audit";
import type { DirectoryClaims, DirectoryPerson } from "./directory-claims";
import {
  isAddress,
  isEntraIssuer,
  stoppedAsAnother,
} from "./directory-sign-in";

type ResolveUser = NonNullable<
  NonNullable<SCIMOptions["identity"]>["resolveUser"]
>;
type Reads = Pick<DBAdapter, "findOne">;
type Writes = Pick<DBAdapter, "findOne" | "delete">;
type Statements = NonNullable<Parameters<DirectoryClaims["settled"]>[1]>;

type Account = {
  userId: string;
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
type Provider = {
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
};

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

/** `directory_stops`, as Better Auth has to be told of a table to read it in its own transaction. */
export const DIRECTORY_STOPS = {
  directoryStop: { fields: { externalId: { type: "string", required: true } } },
} satisfies BetterAuthPlugin["schema"];

/** What the directory has on file for an account, as the change it is making leaves that. */
export type DirectoryEntry = {
  /** Refuses the change when an administrator found that the account is not this person's. */
  isTheirs(statements: Statements): Promise<void>;
  /**
   * Refuses the change unless the person it is about is the one it had stopped. The administrator who
   * said so, when it took one.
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
} {
  const { signInProvider, environment, claims } = options;
  const record = takeoverRecorder(options.auditStore);

  /**
   * Which accounts the directory's sign-in left on file: who issued them, and where they keep the id
   * the directory uses. The name of a provider is not enough, because it can be registered again for
   * another company.
   */
  async function theirs(database: Reads): Promise<{
    issued: (issuer: string) => boolean;
    byObjectId: boolean;
  } | null> {
    if (!signInProvider) return null;
    if (signInProvider === "okta" && environment.okta) {
      const okta = environment.okta.replace(/\/$/, "");
      return { issued: (issuer) => issuer === okta, byObjectId: false };
    }
    if (signInProvider === "microsoft" && environment.microsoft) {
      const tenant = environment.microsoft.trim().toLowerCase();
      return {
        issued: (issuer) =>
          isEntraIssuer(issuer) &&
          new URL(issuer).pathname.split("/")[1]?.toLowerCase() === tenant,
        byObjectId: false,
      };
    }
    const provider = await database.findOne<Provider>({
      model: "ssoProvider",
      where: [{ field: "providerId", value: signInProvider }],
    });
    if (!provider) return null;
    const issuedBy = provider.samlConfig
      ? deriveSAMLIdentityProviderEntityID(JSON.parse(provider.samlConfig))
      : provider.issuer;
    return {
      issued: (issuer) => issuer === issuedBy,
      byObjectId: Boolean(provider.oidcConfig) && isEntraIssuer(issuedBy),
    };
  }

  const at = (address: string, database: Reads) =>
    database.findOne<Person>({
      model: "user",
      where: [{ field: "email", value: address.toLowerCase() }],
    });

  /** The person whose account from the directory's sign-in carries this id. */
  async function holderOf(
    externalId: string,
    addresses: readonly string[],
    database: Reads,
  ): Promise<string | undefined> {
    const sign = await theirs(database);
    if (!sign) return undefined;
    const accountWhere = async (
      field: "accountId" | "userId",
      value: string,
    ) => {
      const account = await database.findOne<Account>({
        model: "account",
        where: [
          { field: "providerId", value: signInProvider ?? "" },
          { field, value },
        ],
      });
      return account?.issuer && sign.issued(account.issuer)
        ? account
        : undefined;
    };
    if (!sign.byObjectId)
      return (await accountWhere("accountId", externalId))?.userId;
    /*
     * A registered Entra's accounts are kept by the token's subject, which is another in every
     * application. The object id is in the ID token kept with the account, checked when it arrived. No
     * account can be found by it, so the address says whose to look at, and the token whether it is them.
     */
    for (const address of addresses) {
      const person = await at(address, database);
      const account = person && (await accountWhere("userId", person.id));
      if (account?.idToken && decodeJwt(account.idToken).oid === externalId)
        return account.userId;
    }
    return undefined;
  }

  async function entryOf(
    userId: string,
    database: Writes,
  ): Promise<DirectoryEntry | undefined> {
    const row = await database.findOne<ScimUserRow>({
      model: "scimUser",
      where: [
        { field: "connectionId", value: options.connectionId },
        { field: "userId", value: userId },
      ],
    });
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
    return {
      async isTheirs(statements) {
        if (!externalId) return;
        const { notTheirs } = await claims.settled(externalId, statements);
        if (notTheirs.includes(userId)) refuse(DECLINED);
      },
      async comesBack(statements) {
        if (!(await stoppedAsAnother(userId, database))) return undefined;
        if (!externalId) return refuse(STOPPED_WITH_ID);
        const addresses = [row.primaryEmail, row.userName];
        const proven =
          (await holderOf(externalId, addresses, database)) === userId;
        const answer = proven
          ? undefined
          : await claims.returns(person(), userId, statements);
        if (typeof answer === "string")
          return refuse(
            answer === "unsettled" ? LOOK_AGAIN : STOPPED_AS_ANOTHER,
          );
        await database.delete({
          model: "directoryStop",
          where: [{ field: "id", value: userId }],
        });
        // An id it had deleted once and has again: nobody signs in with it while it is down as deleted.
        await database.delete({
          model: "scimIdentityTombstone",
          where: [
            { field: "connectionId", value: options.connectionId },
            { field: "externalId", value: externalId },
          ],
        });
        return answer?.by;
      },
    };
  }

  const resolveUser: ResolveUser = async (
    { connectionId, resource },
    { database },
  ) => {
    const { primaryEmail, userName } = resource;
    const externalId = usable(resource.externalId);
    const signedIn = externalId
      ? await holderOf(externalId, [primaryEmail, userName], database)
      : undefined;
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
    const had = await database.findOne({
      model: "scimUser",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "userId", value: userId },
      ],
    });
    await record(
      primaryEmail,
      had
        ? { refused: HAD_ALREADY }
        : { userId, ...(confirmed ? { confirmedBy: confirmed.by } : {}) },
    );
    return {
      action: "link",
      userId,
      // Managed by the directory from now on, unless that would change their address: see above.
      profile: holder?.id === userId ? "manage" : "preserve",
    };
  };

  return { resolveUser, entryOf };
}
