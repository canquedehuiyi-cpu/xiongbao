import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import {
  type AuditEventType,
  type AuditStore,
  createAuditStore,
} from "../../src/audit";
import { createAuth } from "../../src/auth";
import type { DeploymentConfig } from "../../src/config";
import { createDatabase, type Database } from "../../src/db/client";
import {
  accounts,
  auditEvents,
  revokedAccess,
  scimUsers,
  sessions,
  ssoProviders,
  users,
} from "../../src/db/schema";
import { runAsTenant } from "../../src/tenant/context";
import {
  answerFetchFor,
  type Claims,
  type CompanyIdp,
  createCompanyIdp,
  createGithub,
} from "./company-idp";
import { createCompanySaml } from "./company-saml";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
} from "./database";
import { bindTestRoleWriter } from "./role-writer";

/*
 * A deployment with a company directory, driven from outside: the directory over SCIM, and the
 * identity providers with tokens that are signed and checked. What a test asks is which person the
 * session at the end belongs to.
 */
export const BASE = "http://127.0.0.1:3000";
export const TENANT = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
export const OTHER_TENANT = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
/** Where the app has a refused social sign-in sent back to. */
export const SIGN_IN_PAGE = `${BASE}/sign?next=%2Fchat`;
const SCIM_ENV = [
  "SCIM_BEARER_TOKEN",
  "SCIM_BEARER_TOKEN_NEXT",
  "SCIM_CONNECTION_ID",
  "SCIM_SIGN_IN_PROVIDER",
] as const;

export const acme = await createCompanyIdp("https://idp.acme.test");
export const globex = await createCompanyIdp("https://idp.globex.test");
export const okta = await createCompanyIdp("https://acme.okta.test");
export const entra = await createCompanyIdp(
  "https://login.microsoftonline.com",
  {
    issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tokenPaths: [TENANT, "common"].map((of) => `/${of}/oauth2/v2.0/token`),
  },
);
export const saml = createCompanySaml("https://saml.acme.test/metadata");
export const github = createGithub();
/** Microsoft's profile picture, which nobody here has. */
const graph = {
  answer: async (request: Request) =>
    new URL(request.url).host === "graph.microsoft.com"
      ? new Response(null, { status: 404 })
      : undefined,
};

/** The one database every deployment in the file runs on. */
export let database: Database;
let disposable: DisposableTestDatabase | undefined;
let auditStore: AuditStore;

/** A connection of its own to that database, as one of the tests' roles. */
export const connected = (
  variable:
    | "TEST_DATABASE_URL"
    | "TEST_DATABASE_ADMIN_URL"
    | "TEST_ROLE_WRITER_DATABASE_URL",
) => {
  const url = new URL(process.env[variable] ?? "");
  url.pathname = `/${disposable?.databaseName}`;
  return { url: url.href, client: postgres(url.href, { max: 1 }) };
};

/** Run this while every write to a table waits: what it started goes on once it is over. */
export async function whileWritesWait(
  table: string,
  work: () => Promise<void>,
): Promise<void> {
  const { client: owner } = connected("TEST_DATABASE_ADMIN_URL");
  try {
    await owner.begin(async (transaction) => {
      await transaction.unsafe(`LOCK TABLE ${table} IN SHARE MODE`);
      await work();
    });
  } finally {
    await owner.end({ timeout: 5 });
  }
}

/**
 * Until this many statements wait for a lock, on this table when one is named. In the test's own
 * database: other suites on the same server have theirs waiting too.
 */
export async function somebodyWaits(
  table?: string,
  many = 1,
  atMostMs = Number.POSITIVE_INFINITY,
): Promise<void> {
  const until = Date.now() + atMostMs;
  const waiting = sql`
    select 1 from pg_locks l join pg_stat_activity a using (pid)
     where not l.granted and a.datname = current_database()
       ${table ? sql`and l.relation = ${table}::regclass` : sql``}`;
  while (Date.now() < until && (await database.execute(waiting)).length < many)
    await Bun.sleep(5);
}

/** Run this while the database refuses every write to a table, as its owner has to arrange. */
export async function whileWritesFail(
  table: string,
  work: () => Promise<void>,
): Promise<void> {
  const { client: owner } = connected("TEST_DATABASE_ADMIN_URL");
  try {
    await owner.unsafe(`
      CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$;
      CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION refuse_write();`);
    await work();
  } finally {
    await owner.unsafe("DROP FUNCTION IF EXISTS refuse_write() CASCADE");
    await owner.end({ timeout: 5 });
  }
}

/**
 * Give the test file a database of its own, and answer its requests to the providers above. Of its own
 * because which sign-in is the directory's depends on every provider this deployment has registered,
 * and a row another suite left would be one of them. They are cleared between tests for that reason.
 */
export function useDirectoryDeployments(pool: { max?: number } = { max: 4 }) {
  let releaseRoleWriter: (() => Promise<void>) | undefined;
  let answerNetwork: (() => void) | undefined;

  beforeAll(async () => {
    disposable = await createDisposableTestDatabase();
    database = createDatabase(disposable.url, pool);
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
}

type DirectoryPerson = {
  email: string;
  externalId?: string;
  userName?: string;
  active?: boolean;
  displayName?: string;
  title?: string;
  department?: string;
  employeeNumber?: string;
};

const ENTERPRISE = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const PASSWORD = "a-passphrase-long-enough";

/** A deployment with these settings, on the one database: `createAuth` as `index.ts` calls it. */
export function deployment(
  options: {
    /** Off, there is no directory at all. */
    scim?: boolean;
    /** SCIM_SIGN_IN_PROVIDER. Unset, no sign-in is the directory's. */
    signInProvider?: string;
    /** SCIM_CONNECTION_ID. */
    connectionId?: string;
    okta?: boolean;
    microsoft?: string;
    initialAdminEmails?: string[];
    /** SIGNUP_MODE, where the version under test has one. Open, so it is never what refuses. */
    signUp?: "open" | "invite";
    auth?: Parameters<typeof createAuth>[4];
  } = {},
) {
  const token = "directory-token";
  const before = SCIM_ENV.map((name) => [name, process.env[name]] as const);
  for (const name of SCIM_ENV) delete process.env[name];
  if (options.scim !== false) process.env.SCIM_BEARER_TOKEN = token;
  if (options.signInProvider)
    process.env.SCIM_SIGN_IN_PROVIDER = options.signInProvider;
  if (options.connectionId)
    process.env.SCIM_CONNECTION_ID = options.connectionId;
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
            signUp: options.signUp ?? "open",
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
        options.auth,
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

  /** What the last sign-in that was refused was told, and where the browser was sent with it. */
  let told: { page: string; code: string | null; message: string | null };

  /** Who the browser is signed in as after this answer, or the refusal it was sent back with. */
  async function outcome(response: Response) {
    const location = response.headers.get("location");
    const back = location ? new URL(location, BASE) : null;
    const error = back?.searchParams.get("error") ?? null;
    if (back && error) {
      const message = back.searchParams.get("error_description");
      back.searchParams.delete("error");
      back.searchParams.delete("error_description");
      told = { page: back.href, code: error, message };
    } else if (response.status >= 400) {
      const { code = null, message = null } = await response
        .clone()
        .json()
        .catch(() => ({}));
      told = { page: "", code, message };
    }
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
    signed?: Claims,
  ) {
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    const query = new URLSearchParams({
      code: idp.arrives(claims, url, signed),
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
    /** Somebody registers with an address nobody checks and a password. Their user id. */
    async signsUp(email: string) {
      const response = await post("/sign-up/email", {
        name: "Regular",
        email,
        password: PASSWORD,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return ((await response.json()) as { user: { id: string } }).user.id;
    },
    async withPassword(email: string) {
      return outcome(
        await post("/sign-in/email", { email, password: PASSWORD }),
      );
    },
    told: () => told,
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
    /** `signed` is what the ID token says, where it is not what the userinfo endpoint does. */
    async sso(
      providerId: string,
      idp: CompanyIdp,
      claims: Claims,
      signed?: Claims,
    ) {
      return through(
        await post("/sign-in/sso", { providerId, callbackURL: `${BASE}/` }),
        `/sso/callback/${providerId}`,
        idp,
        claims,
        signed,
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
      signed?: Claims,
    ) {
      return through(
        await post("/sign-in/social", {
          provider,
          callbackURL: `${BASE}/`,
          errorCallbackURL: SIGN_IN_PAGE,
        }),
        `/callback/${provider}`,
        idp,
        claims,
        signed,
      );
    },
    /** A sign-in with tokens the caller already holds, which no browser went anywhere for. */
    async withTokens(
      provider: "okta",
      tokens: { token: string; accessToken: string },
    ) {
      return outcome(
        await post("/sign-in/social", { provider, idToken: tokens }),
      );
    },
    /** The directory sends somebody new, and is answered: their ids, or why not. */
    async directoryTries(person: DirectoryPerson) {
      const { displayName, title, department, employeeNumber } = person;
      const enterprise = department || employeeNumber;
      const response = await scim("POST", "/Users", {
        schemas: [
          "urn:ietf:params:scim:schemas:core:2.0:User",
          ...(enterprise ? [ENTERPRISE] : []),
        ],
        userName: person.userName ?? person.email,
        ...(displayName ? { displayName } : {}),
        ...(title ? { title } : {}),
        ...(enterprise ? { [ENTERPRISE]: { department, employeeNumber } } : {}),
        ...(person.externalId ? { externalId: person.externalId } : {}),
        emails: [{ value: person.email, primary: true, type: "work" }],
        active: person.active ?? true,
      });
      const { id = "", detail } = (await response.json()) as {
        id?: string;
        detail?: string;
      };
      const [row] = await database
        .select({ userId: scimUsers.userId })
        .from(scimUsers)
        .where(eq(scimUsers.id, id));
      return {
        status: response.status,
        detail,
        scimId: id,
        userId: row?.userId ?? "",
      };
    },
    /** The same, where nothing stands in its way. */
    async directoryCreates(person: DirectoryPerson) {
      const { status, detail, scimId, userId } =
        await this.directoryTries(person);
      expect(status, detail).toBe(201);
      return { scimId, userId };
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
    /** The directory sends an entry it has again, whole, as Okta does for every change. */
    async directoryResends(
      scimId: string,
      person: {
        email: string;
        externalId?: string;
        displayName?: string;
        title?: string;
        active: boolean;
      },
    ) {
      const response = await scim("PUT", `/Users/${scimId}`, {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName: person.email,
        ...(person.externalId ? { externalId: person.externalId } : {}),
        ...(person.displayName ? { displayName: person.displayName } : {}),
        ...(person.title ? { title: person.title } : {}),
        emails: [{ value: person.email, primary: true, type: "work" }],
        active: person.active,
      });
      return { status: response.status, answer: await response.text() };
    },
    /** The same, where nothing stands in its way. */
    async directorySends(
      scimId: string,
      person: { email: string; externalId: string; active: boolean },
    ) {
      const { status, answer } = await this.directoryResends(scimId, person);
      expect(status, answer).toBe(200);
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

export const person = (name = "newcomer") => {
  const id = randomUUID();
  return { email: `${name}-${id.slice(0, 8)}@acme.test`, id };
};
export const claimsOf = (who: { email: string; id: string }): Claims => ({
  sub: who.id,
  email: who.email,
  email_verified: true,
  name: "Newcomer",
});

export const usersAt = (email: string) =>
  database.select().from(users).where(eq(users.email, email));
export const accountsOf = (userId: string) =>
  database
    .select({
      providerId: accounts.providerId,
      issuer: accounts.issuer,
      accountId: accounts.accountId,
    })
    .from(accounts)
    .where(eq(accounts.userId, userId));
export const sessionsOf = (userId: string) =>
  database.select().from(sessions).where(eq(sessions.userId, userId));
/** What the trail has of this kind about an address: the reason given, where it gives one. */
export const eventsAt = async (email: string, eventType: AuditEventType) =>
  (
    await database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, eventType),
          sql`${auditEvents.payload}->>'email' = ${email}`,
        ),
      )
  ).map((row) => (row.payload as { reason?: string }).reason ?? "");

/** The directory gives an entry another id, and has it active, where a version before 0021 answers it. */
export const givenByOlder = (scimId: string, externalId: string) =>
  database
    .update(scimUsers)
    .set({
      externalId,
      externalIdKey: createHash("sha256")
        .update(
          JSON.stringify(["scim-user-external-id", "directory", externalId]),
        )
        .digest("base64url"),
      active: true,
    })
    .where(eq(scimUsers.id, scimId));

export const refusalsAt = (email: string) => eventsAt(email, "session.refused");

/** Nothing of theirs was attached to anybody, and no second person was made of them. */
export async function expectNobodyJoined(userId: string, email: string) {
  expect(await accountsOf(userId)).toEqual([]);
  expect(await sessionsOf(userId)).toEqual([]);
  const holders = await usersAt(email);
  expect(holders.filter((holder) => holder.id !== userId)).toEqual([]);
}
