import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import {
  createInvitationStore,
  type InvitationStore,
  invitationLink,
  SHELL_INVITER,
} from "../src/auth/invitations";
import { signInPage } from "../src/auth/sign-in-page";
import { SIGN_UP_CLOSED_MESSAGE } from "../src/auth/sign-up-closed";
import { createSignUpGate } from "../src/auth/sign-up-gate";
import type { DeploymentConfig, SignUpMode } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agentProfiles,
  agents,
  auditEvents,
  legalAcceptances,
  revokedAccess,
  sessions,
  signupInvitations,
  ssoProviders,
  subscriptions,
  userRoles,
  users,
} from "../src/db/schema";
import { createLegalConsent, type LegalConsent } from "../src/legal/consent";
import { createConsentRoutes } from "../src/legal/routes";
import {
  CLOSED_ACCOUNT_MESSAGE,
  SELF_CLOSURE,
} from "../src/people/self-closure";
import { createPeopleStore } from "../src/people/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/**
 * Public sign-up closed, asked of Better Auth's own routes rather than of the screen: what has to hold is
 * that a request sent straight to the endpoint is refused, and that everybody who should get in still does.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createInvitationStore(database);
/** The store as the routes and the sign-in handler reach it: inside a frame. */
const invitations: InvitationStore = {
  create: (input) => asPlatform(() => store.create(input)),
  listOpen: () => asPlatform(() => store.listOpen()),
  revoke: (id) => asPlatform(() => store.revoke(id)),
  forCode: (email, code) => asPlatform(() => store.forCode(email, code)),
  forVerifiedAddress: (email) =>
    asPlatform(() => store.forVerifiedAddress(email)),
  claim: (id) => asPlatform(() => store.claim(id)),
  accept: (id, userId) => asPlatform(() => store.accept(id, userId)),
};
const suite = randomUUID().slice(0, 8);
const BASE = "http://127.0.0.1:3000";
const PASSWORD = "a-passphrase-long-enough";
/** Every address here ends the same, so the sweep at the end finds them all. */
const address = (name: string) => `${name}-${suite}@closed.test`;

const realFetch = globalThis.fetch;
let releaseRoleWriter: (() => Promise<void>) | undefined;
let githubPerson = { id: 0, email: "", verified: false };
let microsoftPerson = { id: "", email: "" };
/** A company that registered its own sign-in, by the domain of its addresses. */
const COMPANY = `co-${suite}`;
const IDP = `https://idp-${suite}.example.com`;
let companyPerson = { id: "", email: "" };
/** Its key: like a real one, it signs an ID token for whoever came in, which part of the sign-in may ask for. */
const companyKeys = await generateKeyPair("RS256");
const MICROSOFT_TENANT = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
/** Entra's ID token for `microsoftPerson`. Entra says nothing about the address being verified. */
const microsoftToken = () =>
  [
    { alg: "RS256", typ: "JWT" },
    {
      iss: `https://login.microsoftonline.com/${MICROSOFT_TENANT}/v2.0`,
      aud: "entra-client",
      tid: MICROSOFT_TENANT,
      sub: microsoftPerson.id,
      oid: microsoftPerson.id,
      email: microsoftPerson.email,
      name: "Colleague",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    { signature: "none" },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/login/oauth/access_token")
      return Response.json({
        access_token: `stub-${suite}`,
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    if (url.hostname === "login.microsoftonline.com")
      return Response.json({
        token_type: "Bearer",
        access_token: `stub-${suite}`,
        id_token: microsoftToken(),
      });
    if (url.hostname === "graph.microsoft.com")
      return new Response(null, { status: 404 });
    if (url.origin === IDP && url.pathname === "/token")
      return Response.json({
        access_token: "stub",
        token_type: "Bearer",
        id_token: await new SignJWT({
          email: companyPerson.email,
          email_verified: true,
        })
          .setProtectedHeader({ alg: "RS256", kid: COMPANY })
          .setIssuer(IDP)
          .setAudience("company-client")
          .setSubject(companyPerson.id)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(companyKeys.privateKey),
      });
    if (url.origin === IDP && url.pathname === "/jwks")
      return Response.json({
        keys: [
          {
            ...(await exportJWK(companyKeys.publicKey)),
            kid: COMPANY,
            alg: "RS256",
            use: "sig",
          },
        ],
      });
    if (url.origin === IDP && url.pathname === "/userinfo")
      return Response.json({
        sub: companyPerson.id,
        email: companyPerson.email,
        email_verified: true,
        name: "Colleague",
      });
    if (url.hostname === "api.github.com" && url.pathname === "/user")
      return Response.json({
        id: githubPerson.id,
        login: `octo-${githubPerson.id}`,
        name: "Octo",
        email: null,
      });
    if (url.hostname === "api.github.com" && url.pathname === "/user/emails")
      return Response.json([
        {
          email: githubPerson.email,
          primary: true,
          verified: githubPerson.verified,
        },
      ]);
    return realFetch(input, init);
  }) as typeof fetch;
  await asPlatform(() =>
    database.insert(ssoProviders).values({
      id: COMPANY,
      providerId: COMPANY,
      issuer: IDP,
      domain: `${suite}.company.test`,
      oidcConfig: JSON.stringify({
        issuer: IDP,
        clientId: "company-client",
        clientSecret: "company-secret",
        pkce: false,
        discoveryEndpoint: `${IDP}/.well-known/openid-configuration`,
        authorizationEndpoint: `${IDP}/authorize`,
        tokenEndpoint: `${IDP}/token`,
        userInfoEndpoint: `${IDP}/userinfo`,
        jwksEndpoint: `${IDP}/jwks`,
        scopes: ["openid", "email"],
        tokenEndpointAuthentication: "client_secret_post",
      }),
    }),
  );
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  const mine = `%${suite}%.test`;
  const people = await asPlatform(() =>
    database
      .select({ id: users.id })
      .from(users)
      .where(like(users.email, mine)),
  );
  await asPlatform(() =>
    database.delete(ssoProviders).where(eq(ssoProviders.id, COMPANY)),
  );
  for (const { id } of people) {
    await runAsTenant(id, async () => {
      await database
        .delete(agentProfiles)
        .where(eq(agentProfiles.tenantId, id));
      await database.delete(agents).where(eq(agents.tenantId, id));
      await database
        .delete(subscriptions)
        .where(eq(subscriptions.tenantId, id));
    });
    await asPlatform(async () => {
      await database.delete(accounts).where(eq(accounts.userId, id));
      await database.delete(sessions).where(eq(sessions.userId, id));
      await database.delete(users).where(eq(users.id, id));
    });
  }
  await asPlatform(() =>
    database.delete(revokedAccess).where(like(revokedAccess.email, mine)),
  );
  await releaseRoleWriter?.();
  await database.$client.close();
});

function authWith(
  settings: {
    /** Where the pages are, when that is not where this server is. */
    appUrl?: string;
    signUp?: SignUpMode;
    initialAdminEmails?: string[];
    allowedEmailDomains?: string[];
    microsoft?: { clientId: string; clientSecret: string; tenantId: string };
  } = {},
  legal?: LegalConsent,
  isRevoked: (email: string) => Promise<boolean> = async () => false,
) {
  const { appUrl, ...auth } = settings;
  return createAuth(
    {
      appUrl,
      auth: {
        baseUrl: BASE,
        secret: "x".repeat(40),
        trustedOrigins: [IDP],
        initialAdminEmails: [],
        allowedEmailDomains: [],
        signUp: "invite",
        github: { clientId: "github-client-id", clientSecret: "github-secret" },
        ...auth,
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    isRevoked,
    createAuditStore(database),
    legal ? { legal } : {},
  );
}
const closed = authWith();

/** The same, on a server a company directory is connected to: read when `createAuth` runs. */
function withDirectory<T>(make: () => T): T {
  const before = process.env.SCIM_BEARER_TOKEN;
  process.env.SCIM_BEARER_TOKEN = `directory-${suite}`;
  try {
    return make();
  } finally {
    if (before === undefined) delete process.env.SCIM_BEARER_TOKEN;
    else process.env.SCIM_BEARER_TOKEN = before;
  }
}
type Auth = ReturnType<typeof authWith>;

/** One of Better Auth's endpoints, in the frame `app.ts` runs its handler in. */
const post = (auth: Auth, path: string, body: unknown) =>
  asPlatform(() =>
    auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify(body),
      }),
    ),
  );

const signUp = (
  auth: Auth,
  email: string,
  extra: Record<string, unknown> = {},
) =>
  post(auth, "/sign-up/email", {
    name: "Somebody",
    email,
    password: PASSWORD,
    ...extra,
  });

async function person(email: string) {
  const [row] = await asPlatform(() =>
    database
      .select({ id: users.id, role: userRoles.role })
      .from(users)
      .leftJoin(userRoles, eq(userRoles.userId, users.id))
      .where(eq(users.email, email)),
  );
  return row;
}

async function invite(email: string, role: "user" | "admin" = "user") {
  const made = await invitations.create({
    email,
    role,
    invitedBy: SHELL_INVITER,
  });
  if (!made.ok) throw new Error(`not invited: ${made.reason}`);
  return made;
}

/** Sign in with a provider, start to callback, and answer where the browser is sent. */
async function through(
  auth: Auth,
  provider: "github" | "microsoft",
  /** Where a refusal is to go. The desktop app's page and the mobile app name nowhere. */
  errorCallbackURL: string | null = `${BASE}/sign`,
): Promise<URL> {
  const start = await post(auth, "/sign-in/social", {
    provider,
    callbackURL: `${BASE}/`,
    ...(errorCallbackURL ? { errorCallbackURL } : {}),
  });
  return landing(auth, start, `/callback/${provider}`);
}

/** The provider sends the browser back: where it ends up. */
async function landing(auth: Auth, start: Response, path: string) {
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";
  const cookie = start.headers
    .getSetCookie()
    .map((one) => one.split(";")[0])
    .join("; ");
  const callback = await asPlatform(() =>
    auth.handler(
      new Request(
        `${BASE}/api/auth${path}?code=stub&state=${encodeURIComponent(state)}`,
        { headers: { cookie, origin: BASE } },
      ),
    ),
  );
  return new URL(callback.headers.get("location") ?? "", BASE);
}

function github(auth: Auth, who: { email: string; verified: boolean }) {
  githubPerson = { id: Math.floor(Math.random() * 1e9), ...who };
  return through(auth, "github");
}

function microsoft(auth: Auth, email: string, id: string = randomUUID()) {
  microsoftPerson = { id, email };
  return through(auth, "microsoft");
}

/** By the company's own sign-in, found by the address, naming no page for a refusal. */
async function company(auth: Auth, email: string, id: string = randomUUID()) {
  companyPerson = { id, email };
  const start = await post(auth, "/sign-in/sso", { email, callbackURL: BASE });
  return landing(auth, start, `/sso/callback/${COMPANY}`);
}

describe("a password sign-up while public sign-up is closed", () => {
  test("is refused when it is sent straight to the endpoint", async () => {
    const response = await signUp(closed, address("stranger"));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "signup_closed",
      message: SIGN_UP_CLOSED_MESSAGE,
    });
    expect(await person(address("stranger"))).toBeUndefined();
  });

  test("answers a taken address exactly as it answers a free one", async () => {
    const email = address("resident");
    expect((await signUp(authWith({ signUp: "open" }), email)).status).toBe(
      200,
    );
    const taken = await signUp(closed, email);
    const free = await signUp(closed, address("nobody"));
    expect(taken.status).toBe(free.status);
    expect(await taken.text()).toBe(await free.text());
  });

  test("leaves an existing account able to sign in", async () => {
    const email = address("veteran");
    await signUp(authWith({ signUp: "open" }), email);
    const response = await post(closed, "/sign-in/email", {
      email,
      password: PASSWORD,
    });
    expect(response.status).toBe(200);
  });

  test("does not take a typed address for proof, whatever list names it", async () => {
    const email = address("typed");
    const listed = authWith({
      initialAdminEmails: [email],
      allowedEmailDomains: ["closed.test"],
    });
    expect((await signUp(listed, email)).status).toBe(403);
    expect(await person(email)).toBeUndefined();
  });

  test("keeps a line in the audit trail, without the password", async () => {
    const email = address("audited");
    await signUp(closed, email, { invitation: "a-guessed-code" });
    const rows = await asPlatform(() =>
      database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "session.refused"),
            sql`${auditEvents.payload} ->> 'email' = ${email}`,
          ),
        ),
    );
    expect(rows).toHaveLength(1);
    const written = JSON.stringify(rows);
    expect(written).not.toContain(PASSWORD);
    expect(written).not.toContain("a-guessed-code");
  });

  test("keeps no more of what was typed than an address can hold", async () => {
    const typed = `${suite}${"x".repeat(100_000)}`;
    expect((await signUp(closed, typed)).status).toBe(403);
    const [row] = await asPlatform(() =>
      database
        .select({ kept: sql<number>`count(*)::int` })
        .from(auditEvents)
        .where(sql`${auditEvents.payload}::text like ${`%${suite}xxxxx%`}`),
    );
    expect(row?.kept).toBe(0);
  });
});

describe("a closed account", () => {
  test("is told so at sign-in once the password is right, and the trail blames nobody else", async () => {
    const email = address("gone");
    await signUp(authWith({ signUp: "open" }), email);
    const people = createPeopleStore(database, []);
    const auth = authWith({}, undefined, (each) => people.isRevoked(each));
    const signIn = (password: string) =>
      post(auth, "/sign-in/email", { email, password });
    await asPlatform(() =>
      database.insert(revokedAccess).values({ email, revokedBy: SELF_CLOSURE }),
    );
    const refused = await signIn(PASSWORD);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toBe(
      CLOSED_ACCOUNT_MESSAGE,
    );
    expect(await (await signIn("not-the-password")).text()).not.toContain(
      "注销",
    );
    const id = (await person(email))?.id ?? "";
    const reasons = await runAsTenant(id, () =>
      database
        .select({ reason: sql<string>`${auditEvents.payload} ->> 'reason'` })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "session.refused"),
            eq(auditEvents.targetId, id),
          ),
        ),
    );
    expect(reasons).toEqual([{ reason: "the person closed this account" }]);

    await asPlatform(() =>
      database
        .update(revokedAccess)
        .set({ revokedBy: "an-administrator" })
        .where(eq(revokedAccess.email, email)),
    );
    expect(await (await signIn(PASSWORD)).text()).toContain("been removed");
  });
});

describe("an invitation", () => {
  test("lets the invited address register once, as a member", async () => {
    const email = address("guest");
    const { code, invitation } = await invite(email);
    expect((await signUp(closed, email, { invitation: code })).status).toBe(
      200,
    );
    expect((await person(email))?.role).toBe("user");
    const [row] = await asPlatform(() =>
      database
        .select()
        .from(signupInvitations)
        .where(eq(signupInvitations.id, invitation.id)),
    );
    expect(row?.acceptedAt).toBeInstanceOf(Date);
    expect(row?.acceptedUserId).toBe((await person(email))?.id ?? "");
    // Used: it opens nothing a second time.
    expect(await invitations.forCode(email, code)).toBeUndefined();
  });

  test("is asked for its code: the invited address alone does not register", async () => {
    const email = address("guessed");
    await invite(email);
    expect((await signUp(closed, email)).status).toBe(403);
    expect((await signUp(closed, email, { invitation: "no" })).status).toBe(
      403,
    );
    expect((await signUp(closed, email, { invitation: 7 })).status).toBe(403);
  });

  test("opens for its own address and no other", async () => {
    const { code } = await invite(address("named"));
    const other = await signUp(closed, address("other"), { invitation: code });
    expect(other.status).toBe(403);
  });

  test("stops working when it is withdrawn, replaced or out of date", async () => {
    const email = address("late");
    const first = await invite(email);
    const second = await invite(email);
    expect(
      (await signUp(closed, email, { invitation: first.code })).status,
    ).toBe(403);
    await asPlatform(() =>
      database
        .update(signupInvitations)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(signupInvitations.id, second.invitation.id)),
    );
    expect(
      (await signUp(closed, email, { invitation: second.code })).status,
    ).toBe(403);
    const third = await invite(email);
    expect(await invitations.revoke(third.invitation.id)).toBeDefined();
    expect(
      (await signUp(closed, email, { invitation: third.code })).status,
    ).toBe(403);
    expect(await person(email)).toBeUndefined();
  });

  test("makes one account when two sign-ups race on one link", async () => {
    const email = address("racer");
    const { code } = await invite(email);
    const answers = await Promise.all(
      [1, 2, 3].map(() => signUp(closed, email, { invitation: code })),
    );
    expect(answers.filter((one) => one.status === 200)).toHaveLength(1);
  });

  test("is refused for somebody who has an account, or whose access was removed", async () => {
    const email = address("removed");
    await asPlatform(() =>
      database.insert(revokedAccess).values({ email, revokedBy: "admin" }),
    );
    expect(
      await invitations.create({ email, role: "user", invitedBy: "admin" }),
    ).toEqual({ ok: false, reason: "access_removed" });
    const here = address("here");
    await signUp(authWith({ signUp: "open" }), here);
    expect(
      await invitations.create({
        email: here.toUpperCase(),
        role: "user",
        invitedBy: "admin",
      }),
    ).toEqual({ ok: false, reason: "has_account" });
    // Removing or closing an account keeps its row, and "just sign in" would then be wrong.
    await asPlatform(() =>
      database.insert(revokedAccess).values({ email: here, revokedBy: "x" }),
    );
    expect(
      await invitations.create({ email: here, role: "user", invitedBy: "x" }),
    ).toEqual({ ok: false, reason: "access_removed" });
  });

  test("makes no account when it is withdrawn while its sign-up is on the way", async () => {
    // The last question before the row is written, asked after the invitation was found good.
    const during = async (mode: SignUpMode, name: string) => {
      const email = address(name);
      const { code, invitation } = await invite(email, "admin");
      const withdrawn: unknown[] = [];
      const auth = authWith({ signUp: mode }, undefined, async () => {
        withdrawn.push(await invitations.revoke(invitation.id));
        return false;
      });
      const answer = await signUp(auth, email, { invitation: code });
      expect(withdrawn[0]).toMatchObject({ id: invitation.id });
      return {
        status: answer.status,
        role: (await person(email))?.role ?? null,
      };
    };
    expect(await during("invite", "crossed")).toEqual({
      status: 403,
      role: null,
    });
    // Where anybody may register they still do, as anybody: not as the administrator it named.
    expect(await during("open", "crossed-open")).toEqual({
      status: 200,
      role: "user",
    });
  });

  test("is taken once, and not after it was withdrawn", async () => {
    const taken = await invite(address("taken"));
    expect(await invitations.claim(taken.invitation.id)).toBe(true);
    expect(await invitations.claim(taken.invitation.id)).toBe(false);
    expect(await invitations.revoke(taken.invitation.id)).toBeUndefined();
    const withdrawn = await invite(address("withdrawn"));
    await invitations.revoke(withdrawn.invitation.id);
    expect(await invitations.claim(withdrawn.invitation.id)).toBe(false);
  });

  test("is stored as a digest, and its code travels in the part of a link no server sees", async () => {
    const { code, invitation } = await invite(address("digest"));
    const rows = await asPlatform(() =>
      database
        .select()
        .from(signupInvitations)
        .where(eq(signupInvitations.id, invitation.id)),
    );
    expect(JSON.stringify(rows)).not.toContain(code);
    const link = new URL(invitationLink(BASE, invitation, code));
    expect(link.pathname).toBe("/sign");
    expect(link.search).not.toContain(code);
    expect(link.hash).toBe(`#invitation=${code}`);
  });

  test("from the server's shell makes the first administrator", async () => {
    const email = address("first-admin");
    const { code } = await invite(email, "admin");
    expect((await signUp(closed, email, { invitation: code })).status).toBe(
      200,
    );
    expect((await person(email))?.role).toBe("admin");
  });
});

describe("the company's own sign-in", () => {
  const rules = {
    mode: "invite" as const,
    initialAdminEmails: [] as string[],
    allowedEmailDomains: [] as string[],
    directoryProviders: ["microsoft", "okta"],
    vouchingProviders: ["microsoft"],
    directoryConnected: false,
    invitations,
  };
  const gate = createSignUpGate(rules);

  test("comes in without an invitation, and uses the one it has", async () => {
    const email = address("directory");
    const unverified = { email, emailVerified: false };
    const arrivals = [
      { method: "oauth", providerId: "microsoft" },
      { method: "sso-oidc" },
      { method: "sso-saml" },
      { method: "scim" },
    ];
    for (const arrival of arrivals)
      expect(await gate.admit({ ...arrival, ...unverified })).toEqual({
        allowed: true,
      });
    const { invitation } = await invite(email, "admin");
    for (const arrival of arrivals)
      expect(await gate.admit({ ...arrival, ...unverified })).toEqual({
        allowed: true,
        invitation: { id: invitation.id, role: "admin" },
      });
    // Okta says whether an address is verified, so its silence is not taken for a yes.
    expect(
      await gate.admit({ method: "oauth", providerId: "okta", ...unverified }),
    ).toEqual({ allowed: true });
    expect(
      await gate.admit({
        method: "oauth",
        providerId: "github",
        ...unverified,
      }),
    ).toEqual({ allowed: false });
  });

  describe("where a directory is connected", () => {
    const company = [
      { method: "oauth", providerId: "microsoft" },
      { method: "oauth", providerId: "okta" },
      { method: "sso-oidc" },
      { method: "sso-saml" },
    ];
    const connected = { ...rules, directoryConnected: true };

    test("opens nothing for somebody the directory does not have, whatever their domain", async () => {
      const strict = createSignUpGate({
        ...connected,
        allowedEmailDomains: ["closed.test"],
      });
      const email = address("not-listed");
      for (const arrival of [
        ...company,
        { method: "oauth", providerId: "github" },
      ])
        for (const emailVerified of [false, true])
          expect(
            await strict.admit({ ...arrival, email, emailVerified }),
          ).toEqual({ allowed: false });
      expect(
        await strict.admit({ method: "scim", email, emailVerified: false }),
      ).toEqual({ allowed: true });
      const open = createSignUpGate({ ...connected, mode: "open" });
      for (const arrival of company)
        expect(
          await open.admit({ ...arrival, email, emailVerified: false }),
        ).toEqual({ allowed: true });
    });

    test("admits the invited and the configured first administrator", async () => {
      const guest = address("directory-guest");
      const { invitation } = await invite(guest);
      const admin = address("directory-admin");
      const strict = createSignUpGate({
        ...connected,
        initialAdminEmails: [admin],
      });
      for (const arrival of company) {
        // Okta says whether an address is verified, so it has to say so.
        const emailVerified = arrival.providerId === "okta";
        expect(
          await strict.admit({ ...arrival, email: guest, emailVerified }),
        ).toEqual({
          allowed: true,
          invitation: { id: invitation.id, role: "user" },
        });
        expect(
          await strict.admit({ ...arrival, email: admin, emailVerified }),
        ).toEqual({ allowed: true });
      }
      expect(
        await strict.admit({
          method: "oauth",
          providerId: "okta",
          email: admin,
          emailVerified: false,
        }),
      ).toEqual({ allowed: false });
    });

    test("holds for a real sign-in, and leaves somebody with an account alone", async () => {
      const entra = {
        clientId: "entra-client",
        clientSecret: "entra-secret",
        tenantId: MICROSOFT_TENANT,
      };
      const without = authWith({ microsoft: entra });
      const colleague = { email: address("entra-colleague"), id: randomUUID() };
      await microsoft(without, colleague.email, colleague.id);
      const before = await person(colleague.email);
      expect(before?.role).toBe("user");

      const connected = withDirectory(() => authWith({ microsoft: entra }));
      const stranger = address("entra-stranger");
      const refused = await microsoft(connected, stranger);
      expect(refused.pathname).toBe("/sign");
      expect(refused.searchParams.get("error")).toBe("signup_closed");
      expect(await person(stranger)).toBeUndefined();
      // A company app brings the same person again on every call: one row an hour is enough.
      await microsoft(connected, stranger);
      const rows = await asPlatform(() =>
        database
          .select({ id: auditEvents.id })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.eventType, "session.refused"),
              sql`${auditEvents.payload} ->> 'email' = ${stranger}`,
            ),
          ),
      );
      expect(rows).toHaveLength(1);

      const again = await microsoft(connected, colleague.email, colleague.id);
      expect(again.searchParams.get("error")).toBeNull();
      expect(await person(colleague.email)).toEqual(before as never);

      const guest = address("entra-guest");
      await invite(guest);
      const landed = await microsoft(connected, guest);
      expect(landed.searchParams.get("error")).toBeNull();
      expect((await person(guest))?.role).toBe("user");
    });
  });
});

describe("a sign-in through GitHub while public sign-up is closed", () => {
  test("makes no account for a stranger, and says so in the app", async () => {
    const email = address("octo-stranger");
    const landed = await github(closed, { email, verified: true });
    expect(landed.pathname).toBe("/sign");
    expect(landed.searchParams.get("error")).toBe("signup_closed");
    expect(await person(email)).toBeUndefined();
  });

  test("admits an invited address GitHub verified, and nobody it did not", async () => {
    const unverified = address("octo-unverified");
    await invite(unverified);
    await github(closed, { email: unverified, verified: false });
    expect(await person(unverified)).toBeUndefined();

    const email = address("octo-guest");
    const { invitation } = await invite(email);
    const landed = await github(closed, { email, verified: true });
    expect(landed.searchParams.get("error")).toBeNull();
    const [row] = await asPlatform(() =>
      database
        .select({ by: signupInvitations.acceptedUserId })
        .from(signupInvitations)
        .where(eq(signupInvitations.id, invitation.id)),
    );
    expect(row?.by).toBe((await person(email))?.id ?? "");
  });

  test("admits the configured first administrator and an allowed domain, both verified", async () => {
    const admin = address("octo-admin");
    await github(authWith({ initialAdminEmails: [admin] }), {
      email: admin,
      verified: true,
    });
    expect((await person(admin))?.role).toBe("admin");
    const colleague = address("octo-colleague");
    await github(authWith({ allowedEmailDomains: ["closed.test"] }), {
      email: colleague,
      verified: true,
    });
    expect((await person(colleague))?.role).toBe("user");
  });
});

describe("a refusal whose sign-in named no page for it", () => {
  const companyAddress = (name: string) => `${name}@${suite}.company.test`;
  const people = createPeopleStore(database, []);
  const guarded = () =>
    authWith({}, undefined, (email) => people.isRevoked(email));

  test("comes back to our own sign-in page: a stranger by the desktop app's page, or by the company's sign-in", async () => {
    githubPerson = { id: 91, email: address("desk"), verified: true };
    const byDesktop = await through(closed, "github", null);
    const connected = withDirectory(guarded);
    const byCompany = await company(connected, companyAddress("stranger"));
    for (const landed of [byDesktop, byCompany]) {
      expect(landed.origin + landed.pathname).toBe(`${BASE}/sign`);
      expect(landed.searchParams.get("error")).toBe("signup_closed");
    }
    expect(await person(address("desk"))).toBeUndefined();
    expect(await person(companyAddress("stranger"))).toBeUndefined();
  });

  test("is always an address that can be opened, whatever was written for the app's own", () => {
    const base = "https://work.example.com";
    const own = `${base}/sign`;
    expect(signInPage({}, base)).toBe(own);
    expect(signInPage({ appUrl: "https://app.example.com" }, base)).toBe(
      "https://app.example.com/sign",
    );
    // Its own pages, whatever else is trusted: a provider's address stands in the same list.
    expect(
      signInPage({ appDistDir: "/app", appUrl: "https://acme.okta.com" }, base),
    ).toBe(own);
    for (const appUrl of [
      "work.example.com",
      "localhost:3010",
      "*.example.com",
      "https://*.example.com",
      "xiongbao://",
      "https://",
    ])
      expect(signInPage({ appUrl }, base)).toBe(own);
    expect(() => authWith({ appUrl: "work.example.com" })).not.toThrow();
  });

  test("goes to where the pages are, when that is not this server", async () => {
    const apart = authWith({ appUrl: "http://localhost:3010" });
    githubPerson = { id: 92, email: address("apart"), verified: true };
    const landed = await through(apart, "github", null);
    expect(landed.href).toStartWith(
      "http://localhost:3010/sign?error=signup_closed",
    );
  });

  test("says so for an address this deployment does not accept, new or known", async () => {
    const known = { email: address("moved"), verified: true };
    await invite(known.email);
    expect((await github(closed, known)).search).toBe("");
    const { id } = githubPerson;
    const narrowed = authWith({ allowedEmailDomains: ["elsewhere.test"] });
    githubPerson = { id, ...known };
    const back = await through(narrowed, "github");
    const outsider = address("outsider");
    await invite(outsider);
    const fresh = await github(narrowed, { email: outsider, verified: true });
    for (const landed of [back, fresh]) {
      expect(landed.pathname).toBe("/sign");
      expect(landed.searchParams.get("error")).toBe("email_domain_refused");
    }
    expect(await person(outsider)).toBeUndefined();
  });

  test("says which it is for somebody who had an account: closed by them, or stopped", async () => {
    const email = companyAddress("veteran");
    const id = randomUUID();
    const connected = withDirectory(guarded);
    await invite(email);
    expect((await company(connected, email, id)).search).toBe("");
    for (const [revokedBy, error] of [
      [SELF_CLOSURE, "account_closed"],
      ["an-administrator", "access_removed"],
    ] as const) {
      await asPlatform(() =>
        database.insert(revokedAccess).values({ email, revokedBy }),
      );
      const landed = await company(connected, email, id);
      expect(landed.origin + landed.pathname).toBe(`${BASE}/sign`);
      expect(landed.searchParams.get("error")).toBe(error);
      await asPlatform(() =>
        database.delete(revokedAccess).where(eq(revokedAccess.email, email)),
      );
    }
    expect((await company(connected, email, id)).search).toBe("");
  });
});

describe("agreeing to the published texts", () => {
  const legal = createLegalConsent(database, {
    version: `v-${suite}`,
    contentDigest: "d".repeat(64),
  });
  const { revision } = legal;
  const auth = authWith({ signUp: "open" }, legal);

  test("a password sign-up is refused until it names the version in force", async () => {
    const email = address("reader");
    const silent = await signUp(auth, email);
    expect(silent.status).toBe(400);
    expect(((await silent.json()) as { code: string }).code).toBe(
      "legal_consent_required",
    );
    expect((await signUp(auth, email, { legalVersion: "old" })).status).toBe(
      400,
    );
    expect(await person(email)).toBeUndefined();

    // The version alone does not say which texts were on screen.
    expect(
      (await signUp(auth, email, { legalVersion: `v-${suite}` })).status,
    ).toBe(400);

    const agreed = await signUp(auth, email, { legalVersion: revision });
    expect(agreed.status).toBe(200);
    const id = (await person(email))?.id ?? "";
    expect(await legal.due(id)).toBe(false);
    const kept = await runAsTenant(id, () =>
      database.select().from(legalAcceptances),
    );
    expect(kept).toEqual([
      {
        id: expect.any(String),
        tenantId: id,
        version: `v-${suite}`,
        contentDigest: "d".repeat(64),
        acceptedVia: "web",
        acceptedAt: expect.any(Date),
        reportedAccountId: null,
        reportedRequestId: null,
        reportedAt: null,
      },
    ]);
  });

  test("somebody from before the texts still signs in, and is asked once", async () => {
    const email = address("earlier");
    await signUp(authWith({ signUp: "open" }), email);
    const id = (await person(email))?.id ?? "";
    expect(
      (await post(auth, "/sign-in/email", { email, password: PASSWORD }))
        .status,
    ).toBe(200);
    expect(await legal.due(id)).toBe(true);
    const first = await legal.accept(id);
    expect(await legal.accept(id)).toEqual(first);
    expect(first).not.toBeNull();
    expect(await legal.history(id)).toEqual(first ? [first] : []);
    expect(await legal.due(id)).toBe(false);
  });

  test("agreeing over HTTP takes the version shown, and keeps where it was done", async () => {
    const email = address("over-http");
    await signUp(authWith({ signUp: "open" }), email);
    const id = (await person(email))?.id ?? "";
    const routes = createConsentRoutes(async (context, next) => {
      context.set("actor", { id } as never);
      await next();
    }, legal);
    const agree = (body: unknown) =>
      routes.request("/", { method: "POST", body: JSON.stringify(body) });
    expect((await agree({ version: "old", via: "app" })).status).toBe(409);
    expect((await agree({})).status).toBe(409);
    expect(await legal.due(id)).toBe(true);
    expect((await agree({ version: `v-${suite}`, via: "app" })).status).toBe(
      409,
    );
    expect((await agree({ version: revision, via: "app" })).status).toBe(200);
    const kept = await runAsTenant(id, () =>
      database.select().from(legalAcceptances),
    );
    expect(kept).toMatchObject([{ version: `v-${suite}`, acceptedVia: "app" }]);
  });

  test("an agreement cannot be changed or taken back by the application itself", async () => {
    const email = address("signed");
    await signUp(auth, email, { legalVersion: revision });
    const id = (await person(email))?.id ?? "";
    const own = eq(legalAcceptances.tenantId, id);
    await expect(
      runAsTenant(id, async () => {
        await database
          .update(legalAcceptances)
          .set({ version: "v0" })
          .where(own);
      }),
    ).rejects.toThrow();
    await expect(
      runAsTenant(id, async () => {
        await database.delete(legalAcceptances).where(own);
      }),
    ).rejects.toThrow();
    expect(await legal.due(id)).toBe(false);
  });
});
