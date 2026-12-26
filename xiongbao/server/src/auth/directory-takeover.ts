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
 * person to the next, and whoever holds an account at it may have typed it in.
 *
 * Being taken over lets nobody back in. An administrator's removal stands, and so that it does, the
 * address it is written under is never changed by this.
 */
import type { SCIMOptions } from "@better-auth/scim";
import { deriveSAMLIdentityProviderEntityID } from "@better-auth/sso";
import type { DBAdapter } from "better-auth";
import { decodeJwt } from "jose";
import {
  type AuditStore,
  recordPersonAuditEvent,
  recordPlatformAuditEvent,
} from "../audit";
import { isAddress, isEntraIssuer } from "./directory-sign-in";

type ResolveUser = NonNullable<
  NonNullable<SCIMOptions["identity"]>["resolveUser"]
>;
type Reads = Pick<DBAdapter, "findOne">;

type Account = {
  userId: string;
  issuer: string | null;
  idToken: string | null;
};
type Person = { id: string };
type Provider = {
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
};

/** A directory asks again for everybody it could not create, several times an hour. Said once a day. */
const REFUSED_AGAIN_MS = 24 * 3_600_000;

const NOT_SHOWN =
  "an account here has this address, and none of its sign-ins shows it is the directory's person: the directory cannot take it over, or stop it when they leave";
const HAD_ALREADY = "the directory has this person already, under another id";

/** Put on the trail what became of somebody the directory sent who has an account here already. */
function takeoverRecorder(auditStore: AuditStore | undefined) {
  const refused = new Map<string, number>();
  return async (
    email: string,
    /** Whose account it is, when the directory now has them, or why it does not. */
    became: { userId: string } | { refused: string },
  ): Promise<void> => {
    if (!auditStore) return;
    if ("userId" in became) {
      const { userId } = became;
      await recordPersonAuditEvent(auditStore, userId, {
        eventType: "person.provisioned",
        targetType: "person",
        targetId: userId,
        payload: {
          email,
          via: "SCIM",
          note: "They had an account already: their company sign-in carries the directory's id for them.",
        },
      }).catch(() => undefined);
      return;
    }
    const last = refused.get(email);
    if (last !== undefined && Date.now() - last < REFUSED_AGAIN_MS) return;
    if (refused.size >= 10_000) refused.clear();
    refused.set(email, Date.now());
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

export function createDirectoryTakeover(options: {
  /** `SCIM_SIGN_IN_PROVIDER`. Without it no sign-in is the directory's, and nobody is taken over. */
  signInProvider: string | undefined;
  /** The company sign-ins set in the environment: Okta's issuer, and Microsoft's one tenant. */
  environment: { okta?: string | undefined; microsoft?: string | undefined };
  auditStore: AuditStore | undefined;
}): ResolveUser {
  const { signInProvider, environment } = options;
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

  return async ({ connectionId, resource }, { database }) => {
    const { externalId, primaryEmail, userName } = resource;
    const userId =
      externalId?.trim() && !isAddress(externalId)
        ? await holderOf(externalId, [primaryEmail, userName], database)
        : undefined;
    const holder = await at(primaryEmail, database);
    if (!userId) {
      // Refused by the plugin, which says no more than that the address is taken.
      if (holder) await record(primaryEmail, { refused: NOT_SHOWN });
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
    await record(primaryEmail, had ? { refused: HAD_ALREADY } : { userId });
    return {
      action: "link",
      userId,
      // Managed by the directory from now on, unless that would change their address: see above.
      profile: holder?.id === userId ? "manage" : "preserve",
    };
  };
}
