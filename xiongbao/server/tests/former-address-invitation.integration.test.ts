import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import { ADDRESS_REFUSAL_CODE } from "../src/auth/former-addresses";
import { createInvitationStore } from "../src/auth/invitations";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  agents,
  revokedAccess,
  scimIdentityTombstones,
  userRoles,
  users,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * An address somebody had here before is given to somebody new by an administrator's invitation, where
 * no directory does it: to whoever opens its link, not to whoever a provider still knows by the address.
 */
const BASE = "http://127.0.0.1:3000";
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const suite = `invited${randomUUID().slice(0, 8)}`;
const token = `scim-${suite}`;
const PASSWORD = "a-passphrase-long-enough";

const address = (name: string) => `${name}.${suite}@acme.test`;
/** Named in INITIAL_ADMIN_EMAILS. */
const LISTED = ["chief", "heir", "founder", "returns"];
const people = createPeopleStore(database, LISTED.map(address));

let auth: ReturnType<typeof createAuth>;
let releaseRoleWriter: (() => Promise<void>) | undefined;
let previousToken: string | undefined;
const realFetch = globalThis.fetch;

/** Who GitHub says is signing in: the address is verified there. */
let githubPerson = { id: 0, email: "" };
const githubId = new Map<string, number>();

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  previousToken = process.env.SCIM_BEARER_TOKEN;
  process.env.SCIM_BEARER_TOKEN = token;
  auth = createAuth(
    {
      auth: {
        baseUrl: BASE,
        secret: "x".repeat(40),
        trustedOrigins: [],
        initialAdminEmails: LISTED.map(address),
        allowedEmailDomains: ["acme.test"],
        // Whoever comes is let in, so that what refuses them here is the address and nothing else.
        signUp: "open",
        github: { clientId: "id", clientSecret: "secret" },
        microsoft: {
          clientId: "id",
          clientSecret: "secret",
          tenantId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
        },
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
    auditStore,
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith("github.com")) return realFetch(input, init);
    if (url.pathname === "/login/oauth/access_token")
      return Response.json({ access_token: "stub", token_type: "bearer" });
    if (url.pathname === "/user")
      return Response.json({
        id: githubPerson.id,
        login: `octo-${githubPerson.id}`,
        name: "Octo",
        email: null,
      });
    return Response.json([
      { email: githubPerson.email, primary: true, verified: true },
    ]);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (previousToken === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = previousToken;
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`));
    await database
      .delete(scimIdentityTombstones)
      .where(like(scimIdentityTombstones.externalId, `${suite}%`));
    await database.delete(users).where(like(users.email, `%${suite}%`));
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

const handle = (request: Request) => asPlatform(() => auth.handler(request));

/** The directory's own words about somebody. */
const resource = (email: string, externalId: string, active: boolean) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
  userName: email,
  externalId,
  name: { givenName: "Scim", familyName: "Person" },
  emails: [{ value: email, primary: true, type: "work" }],
  active,
});

async function scim(method: string, path: string, body: unknown) {
  const response = await handle(
    new Request(`${BASE}/api/auth/scim/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/scim+json",
      },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json()) as { id: string };
}

async function userAt(email: string) {
  const [row] = await asPlatform(() =>
    database.select().from(users).where(eq(users.email, email)),
  );
  return row;
}

/** Somebody the directory gave this address. */
async function provision(name: string, externalId = `${suite}-${name}`) {
  const { id } = await scim(
    "POST",
    "/Users",
    resource(address(name), externalId, true),
  );
  const userId = (await userAt(address(name)))?.id ?? "";
  expect(userId).not.toBe("");
  return {
    userId,
    /** What the directory says now: their address, and whether they are still there. */
    becomes: (to: string, active: boolean) =>
      scim("PUT", `/Users/${id}`, resource(address(to), externalId, active)),
  };
}

/** Sign in through GitHub as a browser does, as whoever GitHub knows by this address. */
async function withGithub(name: string) {
  const email = address(name);
  const id = githubId.get(email) ?? githubId.size + 4_000_000;
  githubId.set(email, id);
  githubPerson = { id, email };
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
  const start = await handle(
    new Request(`${BASE}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "github", callbackURL: `${BASE}/` }),
    }),
  );
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const back = await handle(
    new Request(
      `${BASE}/api/auth/callback/github?code=stub&state=${encodeURIComponent(state ?? "")}`,
      { headers: { cookie: cookies(start), origin: BASE } },
    ),
  );
  const cookie = cookies(back);
  const session = cookie
    ? await asPlatform(() =>
        auth.api.getSession({ headers: new Headers({ cookie }) }),
      )
    : null;
  const location = back.headers.get("location");
  return {
    as: session?.user.id ?? null,
    error: location ? new URL(location, BASE).searchParams.get("error") : null,
    said: location ? decodeURIComponent(location.replaceAll("+", " ")) : "",
  };
}

const REFUSED = { as: null, error: ADDRESS_REFUSAL_CODE };

const invitations = createInvitationStore(database);

const signUp = (name: string, invitation?: string) =>
  handle(
    new Request(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({
        name: "Somebody",
        email: address(name),
        password: PASSWORD,
        ...(invitation ? { invitation } : {}),
      }),
    }),
  );

/** Better Auth's last step of every sign-in, and what role they hold after it. */
async function roleAfterSignIn(userId: string) {
  await asPlatform(async () => {
    const context = await auth.$context;
    await context.internalAdapter.createSession(userId);
  });
  const roles = await asPlatform(() =>
    database
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.userId, userId)),
  );
  return roles.map(({ role }) => role);
}

const invite = async (name: string) => {
  const sent = await asPlatform(() =>
    invitations.create({
      email: address(name),
      role: "user",
      invitedBy: "server-shell",
    }),
  );
  if (!sent.ok) throw new Error(sent.reason);
  return { id: sent.invitation.id, code: sent.code };
};

const left = async (name: string) => {
  const who = await provision(name);
  await who.becomes(`${name}-left`, false);
  return who;
};

test("whoever opens the invitation's link gets an account of their own, as an ordinary member", async () => {
  const before = await left("chief");
  const { code } = await invite("chief");

  expect((await signUp("chief", code)).status).toBe(200);

  const next = await userAt(address("chief"));
  expect(next?.id).not.toBe(before.userId);
  expect(await roleAfterSignIn(next?.id ?? "")).toEqual(["user"]);
  expect(
    await runAsTenant(next?.id ?? "", () =>
      database
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.tenantId, next?.id ?? "")),
    ),
  ).toEqual([{ id: `avatar-${next?.id}` }]);
  // And the one before does not follow them in.
  expect((await withGithub("chief")).as).toBeNull();
});

test("the invitation is not for the one who had the address, whose GitHub still verifies it", async () => {
  await left("not-theirs");
  const { code } = await invite("not-theirs");

  expect(await withGithub("not-theirs")).toMatchObject(REFUSED);
  expect((await signUp("not-theirs")).status).toBe(403);
  expect((await signUp("not-theirs", "made-up")).status).toBe(403);

  // Nor used up by their trying.
  expect((await signUp("not-theirs", code)).status).toBe(200);
});

test("an invitation taken back lets nobody in at such an address", async () => {
  await left("taken-back");
  const { id, code } = await invite("taken-back");
  await asPlatform(() => invitations.revoke(id));
  expect((await signUp("taken-back", code)).status).toBe(403);
  expect(await userAt(address("taken-back"))).toBeUndefined();
});

test("control: an invited address nobody had before opens by the provider's word too", async () => {
  await invite("never-had");
  expect((await withGithub("never-had")).error).toBeNull();
});
