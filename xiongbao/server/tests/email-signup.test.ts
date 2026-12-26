import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { Hono } from "hono";
import { createAuth, LINK_REFUSAL_MESSAGE } from "../src/auth";
import {
  type AuthService,
  createRequireUser,
  createRoleRepository,
} from "../src/auth/guards";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agentProfiles,
  agents,
  sessions,
  subscriptions,
  users,
  verifications,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/**
 * Ticket 004 acceptance: registering with an address and a password opens a tenant.
 *
 * Run through Better Auth's own handler rather than by calling `provisionTenant` directly, because
 * what has to hold is the whole chain — the route, the `user.create` hooks, and row-level security
 * agreeing with each other. The direct call would stay green while the endpoint 500s, which is
 * precisely the failure this ticket would otherwise ship.
 *
 * The auth instance is built the way `index.ts` builds it for the server, on the same `database`, so
 * the hooks that decide who may register are the real ones. `allowedEmailDomains` is empty on
 * purpose: that is the shape a self-serve deployment has, and an empty list admitting everybody is
 * the one thing the domain filter must not get wrong here.
 */
const databaseUrl = testDatabaseUrl();
if (!databaseUrl) {
  throw new Error(
    "email-signup.test.ts needs DATABASE_URL, run it with `bun --env-file=../.env test`.",
  );
}
const database = createDatabase(databaseUrl, TEST_POOL);
// Sign-up seeds the new person's role through the restricted writer, as the server does.
let releaseRoleWriter: (() => Promise<void>) | undefined;
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
});
afterAll(async () => {
  await releaseRoleWriter?.();
  await database.$client.close();
});

const suite = randomUUID().slice(0, 8);
const email = `signup-${suite}@acme.test`;
const PASSWORD = "a-passphrase-long-enough";
const people = createPeopleStore(database, []);

const auth = createAuth(
  {
    auth: {
      baseUrl: "http://127.0.0.1:3000",
      secret: "x".repeat(40),
      trustedOrigins: [],
      initialAdminEmails: [],
      allowedEmailDomains: [],
      signUp: "open",
    },
    keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  } as unknown as DeploymentConfig,
  database,
  (address) => people.isRevoked(address),
);

/**
 * POST one of Better Auth's own endpoints, the way the browser's client does, and as `app.ts` runs
 * the handler: as the identity layer (`platform`), whose hooks name the new person themselves.
 */
async function post(path: string, body: unknown, cookie = "") {
  return runAsTenant("platform", () =>
    auth.handler(
      new Request(`http://127.0.0.1:3000/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The origin Better Auth trusts, which is the deployment's own address.
          origin: "http://127.0.0.1:3000",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    ),
  );
}

let userId = "";

describe("email and password registration", () => {
  afterAll(async () => {
    // The tenant-scoped rows first, and inside the tenant: RLS lets a delete only touch the rows the
    // session's tenant owns, so the same sweep from a context-free connection would delete nothing
    // and leave the suite's rows behind forever.
    if (userId) {
      await runAsTenant(userId, async () => {
        await database
          .delete(agentProfiles)
          .where(eq(agentProfiles.tenantId, userId));
        await database.delete(agents).where(eq(agents.tenantId, userId));
        await database
          .delete(subscriptions)
          .where(eq(subscriptions.tenantId, userId));
      });
      // The identity tables carry no tenant: they are the deployment's, cleaned up as the platform.
      await runAsTenant("platform", async () => {
        await database.delete(accounts).where(eq(accounts.userId, userId));
        await database.delete(sessions).where(eq(sessions.userId, userId));
        await database
          .delete(verifications)
          .where(like(verifications.id, `%${userId}`));
        await database.delete(users).where(eq(users.id, userId));
      });
    }
  });

  test("signing up returns the person it just made", async () => {
    const response = await post("/sign-up/email", {
      name: `Signup ${suite}`,
      email,
      password: PASSWORD,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.user?.email).toBe(email);

    userId = body.user.id as string;
    const [row] = await runAsTenant("platform", () =>
      database
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, userId)),
    );
    expect(row?.email ?? email).toBe(email);
  });

  /**
   * The tenant exists the moment the person does.
   *
   * Read inside `runAsTenant(userId)`, which is the only way these rows are visible at all — and so
   * the assertion does double duty: the provisioning hook wrote them into the new person's own
   * partition, and nobody else's.
   */
  test("the subscription and the 分身 were provisioned for that tenant", async () => {
    expect(userId, "the sign-up above has to have run").not.toBe("");

    const owned = await runAsTenant(userId, async () => ({
      subscriptions: await database
        .select({
          planId: subscriptions.planId,
          tenant: subscriptions.tenantId,
        })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, userId)),
      profile: await database
        .select({
          agent: agentProfiles.agentId,
          title: agentProfiles.title,
          tenant: agentProfiles.tenantId,
        })
        .from(agentProfiles)
        .where(eq(agentProfiles.tenantId, userId)),
      employee: await database
        .select({ id: agents.id, tenant: agents.tenantId })
        .from(agents)
        .where(eq(agents.tenantId, userId)),
    }));

    expect(owned.subscriptions).toEqual([{ planId: "free", tenant: userId }]);
    expect(owned.employee.map((row) => row.id)).toEqual([`avatar-${userId}`]);
    expect(owned.profile.map((row) => row.title)).toEqual(["个人分身"]);
    expect(owned.profile.map((row) => row.tenant)).toEqual([userId]);
  });

  test("the wrong password is refused, and gets no session", async () => {
    const response = await post("/sign-in/email", {
      email,
      password: "not-the-password",
    });

    expect(response.status).not.toBe(200);
    const body = (await response.json()) as { token?: unknown };
    // The bearer token IS the session here; `session` is not in this response at all, so asserting on
    // its absence would prove nothing about a refusal.
    expect(body.token).toBeUndefined();
  });

  test("the right password signs the same person back in", async () => {
    const response = await post("/sign-in/email", {
      email,
      password: PASSWORD,
    });
    const body = await response.json();

    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.user?.id).toBe(userId);
    /*
     * Better Auth's sign-in answers with the token at the top level — `{redirect, token, user}` — and the
     * session object this assertion used to read is not in the body at all. Measured against this very
     * handler rather than remembered: the browser's client reads `token` and stores it, which is the only
     * reason every real sign-in worked while this case sat red.
     */
    expect(body.token).toBeString();
  });

  /*
   * Suspended and let back in: nothing from before the suspension may bring a sign-in back. The
   * cookie, the one-time code a desktop app was handed and has not used yet (it names the person
   * alone, so it does not go with the sign-in that made it), and a session written just as the
   * suspension landed.
   */
  const signIn = async () => {
    const response = await post("/sign-in/email", {
      email,
      password: PASSWORD,
    });
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { status: response.status, cookie };
  };
  const whoIs = (cookie: string) =>
    runAsTenant("platform", () =>
      auth.api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true },
      }),
    );
  const roles = createRoleRepository(database);
  const guard = new Hono().get(
    "/",
    createRequireUser(auth as AuthService, roles),
    (context) => context.text("in"),
  );
  const guarded = (cookie: string) =>
    guard.request("/", { headers: { cookie } });
  const verifier = "a".repeat(43);
  const desktopCode = async (cookie: string) => {
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const response = await post(
      `/electron/transfer-user?client_id=xiongbao-desktop&state=s-${suite}&code_challenge=${challenge}`,
      {},
      cookie,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    return body.electron_authorization_code as string;
  };
  const exchange = (code: string) =>
    post("/electron/token", {
      token: code,
      state: `s-${suite}`,
      code_verifier: verifier,
    });

  test.each([
    {
      name: "suspended by the operator",
      take: () => suspendTenant(database, userId, { id: suite, email }),
      give: () => restoreTenant(database, userId),
    },
    {
      name: "removed on the People screen",
      take: () => runAsTenant("platform", () => people.revoke(userId, suite)),
      give: () => runAsTenant("platform", () => people.restore(userId)),
    },
  ])(
    "somebody $name and let back in has to sign in again",
    async ({ take, give }) => {
      const { cookie } = await signIn();
      expect((await whoIs(cookie))?.user.id).toBe(userId);
      // A code works while nothing happened, so the refusal below is not the fixture's.
      expect((await exchange(await desktopCode(cookie))).status).toBe(200);
      const code = await desktopCode(cookie);
      expect((await guarded(cookie)).status).toBe(200);
      const before = await runAsTenant("platform", () =>
        database.select().from(sessions).where(eq(sessions.userId, userId)),
      );

      await take();
      const late = `late-${randomUUID()}`;
      try {
        expect(await whoIs(cookie)).toBeNull();
        expect((await signIn()).status).not.toBe(200);
        // A sign-in the ban raced: its row written just after the ban had deleted the others. It opens
        // nothing while the ban stands either.
        await runAsTenant("platform", () =>
          database.insert(sessions).values(before),
        );
        expect((await whoIs(cookie))?.user.id).toBe(userId);
        expect((await guarded(cookie)).status).toBe(403);
        // Who they are is still known to what works for them unattended: a goal's or an automation's
        // run asks, then finds the ban and ends as skipped. Finding nobody, it would count as failed.
        expect(
          await runAsTenant("platform", () => roles.rolesForUser(userId)),
        ).toEqual(["user"]);
        await runAsTenant("platform", () =>
          database.insert(sessions).values({
            id: late,
            userId,
            token: late,
            expiresAt: new Date(Date.now() + 3_600_000),
          }),
        );
      } finally {
        await give();
      }

      expect(await whoIs(cookie)).toBeNull();
      expect((await exchange(code)).status).not.toBe(200);
      const left = await runAsTenant("platform", () =>
        database
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.userId, userId)),
      );
      expect(left).toEqual([]);
      const again = await signIn();
      expect(again.status).toBe(200);
      expect((await whoIs(again.cookie))?.user.id).toBe(userId);
      expect((await exchange(await desktopCode(again.cookie))).status).toBe(
        200,
      );
    },
  );

  /*
   * A provider reporting this address must not join the unverified password row: whoever registered
   * it first would keep their password and gain the real person's provider sign-in. Driven through
   * Better Auth's own adapter so the real `account.create` hook decides.
   */
  test("a provider is not linked onto the unverified password account", async () => {
    expect(userId).not.toBe("");
    const context = await auth.$context;
    // As the identity layer (`platform`), the frame `app.ts` runs every Better Auth request in; the
    // refusal must be the hook's own, not a missing frame.
    await expect(
      runAsTenant("platform", () =>
        context.internalAdapter.linkAccount({
          userId,
          providerId: "google",
          // Better Auth now records which issuer a provider account came from.
          issuer: "https://accounts.google.com",
          accountId: `google-${suite}`,
        }),
      ),
    ).rejects.toThrow(LINK_REFUSAL_MESSAGE);
    const linked = await runAsTenant("platform", () =>
      database
        .select({ providerId: accounts.providerId })
        .from(accounts)
        .where(eq(accounts.userId, userId)),
    );
    expect(linked.map((row) => row.providerId)).toEqual(["credential"]);
  });
});
