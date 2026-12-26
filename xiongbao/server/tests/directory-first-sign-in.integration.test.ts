import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { type AuditStore, createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase, type Database } from "../src/db/client";
import {
  accounts,
  auditEvents,
  revokedAccess,
  scimUsers,
  sessions,
  ssoProviders,
  users,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  answerFetchFor,
  type Claims,
  type CompanyIdp,
  createCompanyIdp,
  createGithub,
} from "./support/company-idp";
import { createCompanySaml } from "./support/company-saml";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
} from "./support/database";
import { test } from "./support/platform-frame";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * Somebody the company's directory created signs in for the first time, through the company's own
 * sign-in. Driven end to end: the directory over SCIM, the identity provider's tokens signed and
 * checked, and what counts is which person the session it answers belongs to.
 *
 * A database of its own, because which sign-in is the directory's depends on every provider this
 * deployment has registered, and a row another suite left would be one of them.
 */
const BASE = "http://127.0.0.1:3000";
const TENANT = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const OTHER_TENANT = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const SCIM_ENV = [
  "SCIM_BEARER_TOKEN",
  "SCIM_BEARER_TOKEN_NEXT",
  "SCIM_CONNECTION_ID",
  "SCIM_SIGN_IN_PROVIDER",
] as const;

const acme = await createCompanyIdp("https://idp.acme.test");
const globex = await createCompanyIdp("https://idp.globex.test");
const okta = await createCompanyIdp("https://acme.okta.test");
const entra = await createCompanyIdp("https://login.microsoftonline.com", {
  issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  tokenPath: `/${TENANT}/oauth2/v2.0/token`,
});
const saml = createCompanySaml("https://saml.acme.test/metadata");
const github = createGithub();
/** Microsoft's profile picture, which nobody here has. */
const graph = {
  answer: async (request: Request) =>
    new URL(request.url).host === "graph.microsoft.com"
      ? new Response(null, { status: 404 })
      : undefined,
};

let disposable: DisposableTestDatabase;
let database: Database;
let auditStore: AuditStore;
let releaseRoleWriter: (() => Promise<void>) | undefined;
let answerNetwork: () => void;

beforeAll(async () => {
  disposable = await createDisposableTestDatabase();
  database = createDatabase(disposable.url, { max: 4 });
  auditStore = createAuditStore(database);
  releaseRoleWriter = await bindTestRoleWriter(
    database,
    disposable.databaseName,
  );
  answerNetwork = answerFetchFor(acme, globex, okta, entra, graph, github);
});

afterAll(async () => {
  answerNetwork?.();
  await releaseRoleWriter?.();
  await database?.$client.end({ timeout: 5 });
  await disposable?.drop();
}, DISPOSABLE_DROP_TIMEOUT_MS);

afterEach(async () => {
  await runAsTenant("platform", () => database.delete(ssoProviders));
});

/** A deployment with these settings, on the one database: `createAuth` as `index.ts` calls it. */
function deployment(
  options: {
    /** Off, there is no directory at all. */
    scim?: boolean;
    /** SCIM_SIGN_IN_PROVIDER. */
    signInProvider?: string;
    okta?: boolean;
    microsoft?: string;
    initialAdminEmails?: string[];
  } = {},
) {
  const token = "directory-token";
  const before = SCIM_ENV.map((name) => [name, process.env[name]] as const);
  for (const name of SCIM_ENV) delete process.env[name];
  if (options.scim !== false) process.env.SCIM_BEARER_TOKEN = token;
  if (options.signInProvider)
    process.env.SCIM_SIGN_IN_PROVIDER = options.signInProvider;
  const revoked = async (email: string) => {
    const rows = await database
      .select({ email: revokedAccess.email })
      .from(revokedAccess)
      .where(eq(revokedAccess.email, email.toLowerCase()));
    return rows.length > 0;
  };
  const auth = (() => {
    try {
      return createAuth(
        {
          auth: {
            baseUrl: BASE,
            secret: "x".repeat(40),
            trustedOrigins: [
              acme.origin,
              globex.origin,
              okta.origin,
              entra.origin,
              new URL(saml.entityId).origin,
            ],
            initialAdminEmails: options.initialAdminEmails ?? [],
            allowedEmailDomains: [],
            github: { clientId: "client", clientSecret: "secret" },
            ...(options.okta
              ? {
                  okta: {
                    clientId: "client",
                    clientSecret: "secret",
                    issuer: okta.origin,
                  },
                }
              : {}),
            ...(options.microsoft
              ? {
                  microsoft: {
                    clientId: "client",
                    clientSecret: "secret",
                    tenantId: options.microsoft,
                  },
                }
              : {}),
          },
          keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        } as unknown as DeploymentConfig,
        database,
        revoked,
        auditStore,
      );
    } finally {
      for (const [name, value] of before)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  })();

  const post = (path: string, body: unknown, headers = {}) =>
    auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );

  /** Who the browser is signed in as after this answer, or the refusal it was sent back with. */
  async function outcome(response: Response) {
    const location = response.headers.get("location");
    const error = location
      ? new URL(location, BASE).searchParams.get("error")
      : null;
    const cookie = cookiesOf(response);
    const session = cookie
      ? await auth.api.getSession({ headers: new Headers({ cookie }) })
      : null;
    return {
      userId: session?.user.id ?? null,
      error:
        error ?? (response.status >= 400 ? `http ${response.status}` : null),
    };
  }

  /** Follow a sign-in to the provider and back, as this person there. */
  async function through(
    start: Response,
    callback: string,
    idp: Pick<CompanyIdp, "arrives">,
    claims: Claims,
  ) {
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    const query = new URLSearchParams({
      code: idp.arrives(claims, url),
      state,
    });
    return outcome(
      await auth.handler(
        new Request(`${BASE}/api/auth${callback}?${query}`, {
          headers: { cookie: cookiesOf(start), origin: BASE },
        }),
      ),
    );
  }

  const scim = (method: string, path: string, body?: unknown) =>
    auth.handler(
      new Request(`${BASE}/api/auth/scim/v2${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/scim+json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );

  return {
    auth,
    /** An administrator adds a company's OIDC sign-in, in the running product. */
    async registers(idp: CompanyIdp, providerId: string) {
      const admin = await post("/sign-up/email", {
        name: "Admin",
        email: `admin-${randomUUID()}@xiongbao.test`,
        password: "a-passphrase-long-enough",
      });
      const response = await post(
        "/sso/register",
        {
          providerId,
          issuer: idp.issuer,
          domain: `${providerId}.test`,
          oidcConfig: {
            clientId: "client",
            clientSecret: "secret",
            discoveryEndpoint: `${idp.issuer}/.well-known/openid-configuration`,
          },
        },
        { cookie: cookiesOf(admin) },
      );
      expect(response.status, await response.clone().text()).toBe(200);
    },
    async registersSaml(providerId: string) {
      const admin = await post("/sign-up/email", {
        name: "Admin",
        email: `admin-${randomUUID()}@xiongbao.test`,
        password: "a-passphrase-long-enough",
      });
      const response = await post(
        "/sso/register",
        {
          providerId,
          issuer: saml.entityId,
          domain: `${providerId}.test`,
          samlConfig: saml.config(BASE, providerId),
        },
        { cookie: cookiesOf(admin) },
      );
      expect(response.status, await response.clone().text()).toBe(200);
    },
    async sso(providerId: string, idp: CompanyIdp, claims: Claims) {
      return through(
        await post("/sign-in/sso", { providerId, callbackURL: `${BASE}/` }),
        `/sso/callback/${providerId}`,
        idp,
        claims,
      );
    },
    async samlSignIn(
      providerId: string,
      person: { nameId: string; email: string },
    ) {
      const start = await post("/sign-in/sso", {
        providerId,
        callbackURL: `${BASE}/`,
      });
      const { url } = (await start.json()) as { url: string };
      const answer = saml.answers(url, BASE, providerId, person);
      return outcome(
        await auth.handler(
          new Request(`${BASE}/api/auth/sso/saml2/sp/acs/${providerId}`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              cookie: cookiesOf(start),
              origin: new URL(saml.entityId).origin,
            },
            body: new URLSearchParams(answer),
          }),
        ),
      );
    },
    async social(
      provider: "okta" | "microsoft" | "github",
      idp: Pick<CompanyIdp, "arrives">,
      claims: Claims,
    ) {
      return through(
        await post("/sign-in/social", { provider, callbackURL: `${BASE}/` }),
        `/callback/${provider}`,
        idp,
        claims,
      );
    },
    /** The directory creates somebody. Answers the directory's own id for them, and their user id. */
    async directoryCreates(person: {
      email: string;
      externalId?: string;
      userName?: string;
      active?: boolean;
    }) {
      const response = await scim("POST", "/Users", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName: person.userName ?? person.email,
        ...(person.externalId ? { externalId: person.externalId } : {}),
        emails: [{ value: person.email, primary: true, type: "work" }],
        active: person.active ?? true,
      });
      const body = (await response.json()) as { id: string };
      expect(response.status, JSON.stringify(body)).toBe(201);
      const [row] = await database
        .select({ userId: scimUsers.userId })
        .from(scimUsers)
        .where(eq(scimUsers.id, body.id));
      return { scimId: body.id, userId: row?.userId ?? "" };
    },
    async directoryGroups(displayName: string, members: string[]) {
      const response = await scim("POST", "/Groups", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
        displayName,
        members: members.map((value) => ({ value })),
      });
      expect(response.status, await response.text()).toBe(201);
    },
    async directorySetsActive(scimId: string, active: boolean) {
      const response = await scim("PATCH", `/Users/${scimId}`, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value: active }],
      });
      expect(response.status).toBeLessThan(300);
    },
    async directoryDeletes(scimId: string) {
      expect((await scim("DELETE", `/Users/${scimId}`)).status).toBe(204);
    },
  };
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const person = (name = "newcomer") => {
  const id = randomUUID();
  return { email: `${name}-${id.slice(0, 8)}@acme.test`, id };
};
const claimsOf = (who: { email: string; id: string }): Claims => ({
  sub: who.id,
  email: who.email,
  email_verified: true,
  name: "Newcomer",
});

const usersAt = (email: string) =>
  database.select().from(users).where(eq(users.email, email));
const accountsOf = (userId: string) =>
  database
    .select({
      providerId: accounts.providerId,
      issuer: accounts.issuer,
      accountId: accounts.accountId,
    })
    .from(accounts)
    .where(eq(accounts.userId, userId));
const sessionsOf = (userId: string) =>
  database.select().from(sessions).where(eq(sessions.userId, userId));
const refusalsAt = async (email: string) =>
  (
    await database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "session.refused"),
          sql`${auditEvents.payload}->>'email' = ${email}`,
        ),
      )
  ).map((row) => (row.payload as { reason?: string }).reason ?? "");

/** Nothing of theirs was attached to anybody, and no second person was made of them. */
async function expectNobodyJoined(userId: string, email: string) {
  expect(await accountsOf(userId)).toEqual([]);
  expect(await sessionsOf(userId)).toEqual([]);
  const holders = await usersAt(email);
  expect(holders.filter((holder) => holder.id !== userId)).toEqual([]);
}

describe("a company sign-in an administrator registered", () => {
  test("lets somebody nobody has seen in, with and without a directory", async () => {
    for (const scim of [false, true]) {
      const app = deployment({ scim });
      await app.registers(acme, "acme");
      const who = person("anybody");
      const first = await app.sso("acme", acme, claimsOf(who));
      expect(first.error).toBeNull();
      expect(first.userId).not.toBeNull();
      expect(await app.sso("acme", acme, claimsOf(who))).toEqual(first);
      await database.delete(ssoProviders);
    }
  });

  test("lets in by SAML", async () => {
    const app = deployment();
    await app.registersSaml("acme-saml");
    const who = person("anybody");
    const first = await app.samlSignIn("acme-saml", {
      nameId: who.id,
      email: who.email,
    });
    expect(first.error).toBeNull();
    expect(first.userId).not.toBeNull();
  });
});

describe("somebody the directory created", () => {
  test("signs in as the person the directory made, with the groups it gave them", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryGroups(`finance-${who.id}`, [made.scimId]);

    const arrived = await app.sso("acme", acme, claimsOf(who));

    expect(arrived).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "acme", issuer: acme.issuer, accountId: who.id },
    ]);
    const [row, ...others] = await usersAt(who.email);
    expect(others).toEqual([]);
    expect(row?.groups).toEqual([`finance-${who.id}`]);
    // The directory's name for them stays: a sign-in is not a profile update.
    expect(row?.name).not.toBe("Newcomer");
    // And the next time, by the account now on file.
    expect(await app.sso("acme", acme, claimsOf(who))).toEqual(arrived);
  });

  test("signs in by SAML when the NameID is the directory's id", async () => {
    const app = deployment();
    await app.registersSaml("acme-saml");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(
      await app.samlSignIn("acme-saml", { nameId: who.id, email: who.email }),
    ).toEqual({ userId: made.userId, error: null });
  });

  test("signs in with a registered Entra by its object id, which is not the token's subject", async () => {
    const app = deployment();
    await app.registers(entra, "entra");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const subject = `pairwise-${who.id}`;
    expect(
      await app.sso("entra", entra, {
        ...claimsOf(who),
        sub: subject,
        oid: who.id,
        tid: TENANT,
      }),
    ).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "entra", issuer: entra.issuer, accountId: subject },
    ]);
  });

  test("an `oid` from anybody but Entra is not the directory's id", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: randomUUID(),
      oid: who.id,
      tid: TENANT,
    });
    expect(arrived.userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });

  test("signs in with Okta set in the environment", async () => {
    const app = deployment({ okta: true });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.social("okta", okta, claimsOf(who));
    expect(arrived).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "okta", issuer: okta.issuer, accountId: who.id },
    ]);
    expect(await app.social("okta", okta, claimsOf(who))).toEqual(arrived);
  });

  test("signs in with Microsoft limited to the company's own tenant", async () => {
    const app = deployment({ microsoft: TENANT });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const claims = {
      sub: `pairwise-${who.id}`,
      oid: who.id,
      tid: TENANT,
      name: "Newcomer",
      preferred_username: who.email,
    };
    expect(await app.social("microsoft", entra, claims)).toEqual({
      userId: made.userId,
      error: null,
    });
  });

  test("is not let in by Microsoft open to every tenant", async () => {
    const app = deployment({
      microsoft: "common",
      signInProvider: "microsoft",
    });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.social("microsoft", entra, {
      sub: `pairwise-${who.id}`,
      oid: who.id,
      tid: OTHER_TENANT,
      email: who.email,
      email_verified: true,
      name: "Newcomer",
    });
    expect(arrived.userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });
});

describe("the same address is not the same person", () => {
  test("another id at the company's sign-in is refused, and says why on the trail", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: randomUUID(),
    });
    expect(arrived).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    await expectNobodyJoined(made.userId, who.email);
    expect(await refusalsAt(who.email)).toHaveLength(1);
  });

  test("an address is not an id, even where the directory and the sign-in both send it as one", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.email,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: who.email,
    });
    expect(arrived.error).toBe("directory_person_not_matched");
    await expectNobodyJoined(made.userId, who.email);
  });

  test("the directory's user name is theirs too, so no second person is made of it", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const userName = `upn-${who.id}@acme.test`;
    await app.directoryCreates({
      email: who.email,
      userName,
      externalId: "a-nickname",
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      email: userName.toUpperCase(),
    });
    expect(arrived.error).toBe("directory_person_not_matched");
    expect(await usersAt(userName)).toEqual([]);
  });

  test("GitHub vouching for the address does not let anybody in as them, before or after", async () => {
    const app = deployment({ okta: true });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(
      (await app.social("github", github, claimsOf(who))).userId,
    ).toBeNull();
    await expectNobodyJoined(made.userId, who.email);

    // Okta says the address is verified, and from then on the row says so too.
    expect((await app.social("okta", okta, claimsOf(who))).userId).toBe(
      made.userId,
    );
    expect((await usersAt(who.email))[0]?.emailVerified).toBe(true);
    const arrived = await app.social("github", github, claimsOf(who));
    expect(arrived).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect(await accountsOf(made.userId)).toHaveLength(1);
  });

  test("another Okta account given the same address later is not them", async () => {
    const app = deployment({ okta: true });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.social("okta", okta, claimsOf(who));
    const arrived = await app.social("okta", okta, {
      ...claimsOf(who),
      sub: randomUUID(),
    });
    expect(arrived.userId).toBeNull();
    expect(await accountsOf(made.userId)).toHaveLength(1);
  });

  test("somebody who registered the address with a password first keeps their account, and only theirs", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const squatter = (await (
      await app.auth.handler(
        new Request(`${BASE}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: BASE },
          body: JSON.stringify({
            name: "Squatter",
            email: who.email,
            password: "a-passphrase-long-enough",
          }),
        }),
      )
    ).json()) as { user: { id: string } };
    const arrived = await app.sso("acme", acme, claimsOf(who));
    expect(arrived.userId).toBeNull();
    expect(
      (await accountsOf(squatter.user.id)).map((row) => row.providerId),
    ).toEqual(["credential"]);
  });
});

describe("which sign-in is the directory's", () => {
  test("with two companies' sign-ins and none named, nobody new is joined", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    await app.registers(globex, "globex");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    for (const [providerId, idp] of [
      ["acme", acme],
      ["globex", globex],
    ] as const) {
      const arrived = await app.sso(providerId, idp, claimsOf(who));
      expect(arrived).toEqual({
        userId: null,
        error: "directory_person_not_matched",
      });
    }
    await expectNobodyJoined(made.userId, who.email);
    expect((await refusalsAt(who.email)).join()).toContain(
      "SCIM_SIGN_IN_PROVIDER",
    );
  });

  test("the other company's sign-in cannot say it is somebody in this directory", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    await app.registers(globex, "globex");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });

    // The same id and the same address, signed by a provider whose word is not this directory's.
    expect(await app.sso("globex", globex, claimsOf(who))).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    await expectNobodyJoined(made.userId, who.email);
    // With an address of its own it is somebody else, and gets an account of their own.
    const elsewhere = person("elsewhere");
    const other = await app.sso("globex", globex, {
      ...claimsOf(elsewhere),
      sub: who.id,
    });
    expect(other.error).toBeNull();
    expect(other.userId).not.toBe(made.userId);

    expect(await app.sso("acme", acme, claimsOf(who))).toEqual({
      userId: made.userId,
      error: null,
    });
  });

  test("naming one settles it between Okta in the environment and a registered provider", async () => {
    for (const named of ["acme", "okta"] as const) {
      const app = deployment({ okta: true, signInProvider: named });
      await app.registers(acme, "acme");
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      const arrive = {
        acme: () => app.sso("acme", acme, claimsOf(who)),
        okta: () => app.social("okta", okta, claimsOf(who)),
      };
      const other = named === "acme" ? "okta" : "acme";
      expect((await arrive[other]()).userId).toBeNull();
      await expectNobodyJoined(made.userId, who.email);
      expect(await arrive[named]()).toEqual({
        userId: made.userId,
        error: null,
      });
      await database.delete(ssoProviders);
    }
  });

  test("a name that is no company sign-in here joins nobody", async () => {
    const app = deployment({ signInProvider: "misspelt" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });

  test("two people the directory made each get their own account and groups", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const one = person("one");
    const two = person("two");
    const madeOne = await app.directoryCreates({
      email: one.email,
      externalId: one.id,
    });
    const madeTwo = await app.directoryCreates({
      email: two.email,
      externalId: two.id,
    });
    await app.directoryGroups(`only-one-${one.id}`, [madeOne.scimId]);
    expect((await app.sso("acme", acme, claimsOf(two))).userId).toBe(
      madeTwo.userId,
    );
    expect((await app.sso("acme", acme, claimsOf(one))).userId).toBe(
      madeOne.userId,
    );
    expect((await usersAt(two.email))[0]?.groups ?? []).toEqual([]);
  });

  test("somebody who already signs in keeps doing so after the provider is registered again", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person("regular");
    const first = await app.sso("acme", acme, claimsOf(who));
    await database.delete(ssoProviders);
    await app.registers(acme, "acme-again");
    expect(await app.sso("acme-again", acme, claimsOf(who))).toEqual(first);
    expect(await accountsOf(first.userId ?? "")).toEqual([
      { providerId: "acme-again", issuer: acme.issuer, accountId: who.id },
    ]);
  });
});

describe("somebody the directory has stopped", () => {
  test("is refused while inactive, by any address, and gets in once active", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
      active: false,
    });
    const elsewhere = person("elsewhere").email;
    for (const email of [who.email, elsewhere]) {
      expect(await app.sso("acme", acme, { ...claimsOf(who), email })).toEqual({
        userId: null,
        error: "directory_person_inactive",
      });
    }
    await expectNobodyJoined(made.userId, who.email);
    expect(await usersAt(elsewhere)).toEqual([]);

    await app.directorySetsActive(made.scimId, true);
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBe(
      made.userId,
    );
  });

  test("is refused after being deleted there, and is not made anew at another address", async () => {
    for (const via of ["acme", "okta"] as const) {
      const app = deployment({ okta: via === "okta" });
      if (via === "acme") await app.registers(acme, "acme");
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      await app.directoryDeletes(made.scimId);
      const elsewhere = person("elsewhere").email;
      for (const email of [who.email, elsewhere]) {
        const claims = { ...claimsOf(who), email };
        const arrived =
          via === "acme"
            ? await app.sso("acme", acme, claims)
            : await app.social("okta", okta, claims);
        expect(arrived.userId).toBeNull();
      }
      await expectNobodyJoined(made.userId, who.email);
      expect(await usersAt(elsewhere)).toEqual([]);
      await database.delete(ssoProviders);
    }
  });

  test("stays out once they have signed in and the directory deactivates them", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBe(
      made.userId,
    );
    await app.directorySetsActive(made.scimId, false);
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    expect(await sessionsOf(made.userId)).toEqual([]);
  });

  test("an administrator's removal holds against a first sign-in", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await database
      .insert(revokedAccess)
      .values({ email: who.email, revokedBy: "an-administrator" });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });
});
