import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import { ADDRESS_REFUSAL_CODE } from "../src/auth/former-addresses";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agents,
  auditEvents,
  formerAddresses,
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
 * A directory that changes somebody's address leaves the old one free, and an outside provider goes on
 * vouching for it as theirs. It must not get them another account here, nor into the account of whoever
 * is given the address next, nor make anybody an administrator. Through Better Auth's own handler, SCIM
 * and GitHub both, on a real PostgreSQL; only GitHub's three answers are made up.
 */
const BASE = "http://127.0.0.1:3000";
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const suite = `former${randomUUID().slice(0, 8)}`;
const token = `scim-${suite}`;
const PASSWORD = "a-passphrase-long-enough";

const address = (name: string) => `${name}.${suite}@acme.test`;
/** Named in INITIAL_ADMIN_EMAILS. */
const LISTED = ["chief", "heir", "founder", "returns", "back-again"];
const people = createPeopleStore(database, LISTED.map(address));

let auth: ReturnType<typeof createAuth>;
let releaseRoleWriter: (() => Promise<void>) | undefined;
let previousToken: string | undefined;
const realFetch = globalThis.fetch;

/** Who GitHub says is signing in: the address is verified there. */
let githubPerson = { id: 0, email: "" };
const githubId = new Map<string, number>();

/** `microsoftTenant` as the deployment sets it: one company's own, or `common` for anybody's. */
const newAuth = (microsoftTenant: string) =>
  createAuth(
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
          tenantId: microsoftTenant,
        },
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
    auditStore,
  );

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  previousToken = process.env.SCIM_BEARER_TOKEN;
  process.env.SCIM_BEARER_TOKEN = token;
  auth = newAuth("3f2504e0-4f89-41d3-9a0c-0305e82c3301");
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

const signUp = (name: string) =>
  handle(
    new Request(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({
        name: "Somebody",
        email: address(name),
        password: PASSWORD,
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

const verified = (userId: string) =>
  asPlatform(() =>
    database
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.id, userId)),
  );

/**
 * What Better Auth is told when a provider's sign-in is about to be joined to this person by address:
 * the `error` it is refused with, or null. A registered provider comes with no `oauth` (`method` says so).
 */
async function joining(
  using: ReturnType<typeof createAuth>,
  userId: string,
  name: string,
  provider: "github" | "google" | "microsoft" | "okta" | "registered",
) {
  const ask = using.options.user?.validateUserInfo as (
    data: unknown,
  ) => Promise<{ error: string } | undefined>;
  const answer = await asPlatform(() =>
    ask({
      user: { id: userId, email: address(name), emailVerified: true },
      source: {
        action: "link-account",
        ...(provider === "registered"
          ? { method: "sso-oidc", sso: { providerId: "acme", profile: {} } }
          : {
              method: "oauth",
              oauth: { providerId: provider, profile: {} },
            }),
      },
    }),
  );
  return answer?.error ?? null;
}

/** Somebody who came in through the company's own sign-in, and is not in the directory. */
async function colleague(name: string) {
  const { user } = await asPlatform(async () => {
    const context = await auth.$context;
    return context.internalAdapter.createOAuthUser(
      { email: address(name), name: "Colleague", emailVerified: true },
      {
        providerId: "microsoft",
        issuer: "https://microsoft.test",
        accountId: randomUUID(),
      },
    );
  });
  return user.id;
}

const rename = (userId: string, email: string) =>
  asPlatform(() =>
    database.update(users).set({ email }).where(eq(users.id, userId)),
  );

const formerly = async (name: string) =>
  (
    await asPlatform(() =>
      database
        .select({ userId: formerAddresses.userId })
        .from(formerAddresses)
        .where(eq(formerAddresses.email, address(name))),
    )
  ).map(({ userId }) => userId);

describe("the address somebody had before opens no new account", () => {
  test("control: an address nobody had before does", async () => {
    const arrived = await withGithub("nobody-before");
    expect(arrived.error).toBeNull();
    expect(arrived.as).toBe((await userAt(address("nobody-before")))?.id ?? "");
  });

  test("renamed and deactivated in one update", async () => {
    const who = await provision("at-once");
    await who.becomes("at-once-left", false);

    expect(await withGithub("at-once")).toMatchObject(REFUSED);
    expect((await signUp("at-once")).status).toBe(403);
    expect(await userAt(address("at-once"))).toBeUndefined();
  });

  test("renamed first and deactivated much later", async () => {
    const who = await provision("moved-first");
    await who.becomes("moved-first-now", true);
    await who.becomes("moved-first-now", false);

    expect(await withGithub("moved-first")).toMatchObject(REFUSED);
    expect(await userAt(address("moved-first"))).toBeUndefined();
  });

  test("while they still work here too: a second account would outlive their removal", async () => {
    const who = await provision("still-here");
    await who.becomes("still-here-now", true);

    expect(await withGithub("still-here")).toMatchObject(REFUSED);
    expect(await userAt(address("still-here"))).toBeUndefined();
  });

  test("removed by an administrator, then renamed", async () => {
    const who = await provision("removed");
    await asPlatform(() => people.revoke(who.userId, "an-admin"));
    await who.becomes("removed-now", true);

    expect(await withGithub("removed")).toMatchObject(REFUSED);
    expect(await userAt(address("removed"))).toBeUndefined();
  });

  test("every address they have had, not only the last", async () => {
    const who = await provision("first-of-three");
    await who.becomes("second-of-three", true);
    await who.becomes("third-of-three", false);

    expect(await withGithub("first-of-three")).toMatchObject(REFUSED);
    expect(await withGithub("second-of-three")).toMatchObject(REFUSED);
  });

  test("named in INITIAL_ADMIN_EMAILS: refused all the same, and nobody is an administrator", async () => {
    const who = await provision("chief");
    await who.becomes("chief-left", false);

    expect(await withGithub("chief")).toMatchObject(REFUSED);
    expect(await userAt(address("chief"))).toBeUndefined();
  });

  test("the refusal sends them to an administrator and names nobody; the trail keeps it", async () => {
    const who = await provision("asks-why");
    await who.becomes("asks-why-now", true);

    const { said } = await withGithub("asks-why");
    const answer = await (await signUp("asks-why")).text();
    for (const words of [said, answer]) {
      expect(words).toContain("Ask an admin");
      expect(words).not.toContain(address("asks-why-now"));
      expect(words).not.toContain(who.userId);
      expect(words).not.toMatch(/former|belong|before|previous/i);
    }

    const trail = await asPlatform(() =>
      database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "session.refused"),
            sql`${auditEvents.payload} ->> 'email' = ${address("asks-why")}`,
          ),
        ),
    );
    expect(trail).toHaveLength(2);
    expect(JSON.stringify(trail)).not.toContain(who.userId);
  });
});

describe("whoever is given the address next", () => {
  test("the directory gives it to a newcomer: an account of their own, with nothing of the old one", async () => {
    const before = await provision("handed-on");
    await before.becomes("handed-on-left", false);

    const next = await provision("handed-on", `${suite}-handed-on-next`);

    expect(next.userId).not.toBe(before.userId);
    expect(await roleAfterSignIn(next.userId)).toEqual(["user"]);
    const employees = await runAsTenant(next.userId, () =>
      database
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.tenantId, next.userId)),
    );
    expect(employees).toEqual([{ id: `avatar-${next.userId}` }]);
  });

  test("the one who had it does not get into their account", async () => {
    const before = await provision("lent");
    await before.becomes("lent-left", false);
    const next = await colleague("lent-next");
    await rename(next, address("lent"));

    const { as, error, said } = await withGithub("lent");

    expect(as).toBeNull();
    expect(error).toBe("account_not_linked");
    const joined = await asPlatform(() =>
      database
        .select({ provider: accounts.providerId })
        .from(accounts)
        .where(eq(accounts.userId, next)),
    );
    expect(joined).toEqual([{ provider: "microsoft" }]);
    const trail = await asPlatform(() =>
      database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "session.refused"),
            eq(auditEvents.targetId, next),
          ),
        ),
    );
    expect(trail).toEqual([
      {
        payload: expect.objectContaining({
          email: address("lent"),
          provider: "github",
        }),
      },
    ]);
    for (const words of [said, JSON.stringify(trail)]) {
      expect(words).not.toContain(before.userId);
      expect(words).not.toContain(address("lent-left"));
    }
    expect(said).not.toMatch(/former|belong|before|previous|somebody/i);
  });

  test("only the company's own word on who has it now is good", async () => {
    const before = await provision("vouched");
    await before.becomes("vouched-left", false);
    const next = await colleague("vouched-next");
    await rename(next, address("vouched"));
    const own = (provider: Parameters<typeof joining>[3]) =>
      joining(auth, next, "vouched", provider);

    expect(await own("okta")).toBeNull();
    expect(await own("registered")).toBeNull();
    expect(await own("microsoft")).toBeNull();
    expect(await own("google")).toBe("account_not_linked");
    expect(await own("github")).toBe("account_not_linked");
    // Open to every tenant, Microsoft is no longer this company's own.
    expect(await joining(newAuth("common"), next, "vouched", "microsoft")).toBe(
      "account_not_linked",
    );
  });

  test("control: at an address nobody had before, GitHub is joined to the account", async () => {
    const who = await colleague("only-ever");
    expect(await withGithub("only-ever")).toMatchObject({
      as: who,
      error: null,
    });
  });

  test("INITIAL_ADMIN_EMAILS names the address, not them", async () => {
    const before = await provision("heir");
    await verified(before.userId);
    expect(await roleAfterSignIn(before.userId)).toEqual(["admin"]);
    await before.becomes("heir-left", false);
    const next = await provision("heir", `${suite}-heir-next`);
    await verified(next.userId);

    expect(await roleAfterSignIn(next.userId)).toEqual(["user"]);

    // So the People page may change their role, and whoever an administrator promotes stays one.
    expect(
      (await asPlatform(() => people.find(next.userId)))?.configuredAdmin,
    ).toBe(false);
    await asPlatform(() => people.setRole(next.userId, "admin"));
    expect(await roleAfterSignIn(next.userId)).toEqual(["admin"]);
  });

  test("control: a listed address nobody had before still makes an administrator", async () => {
    const who = await provision("founder");
    await verified(who.userId);
    expect(await roleAfterSignIn(who.userId)).toEqual(["admin"]);
    expect(
      (await asPlatform(() => people.find(who.userId)))?.configuredAdmin,
    ).toBe(true);
  });
});

test("somebody given their own old address back is held up by nothing", async () => {
  const who = await colleague("returns");
  await rename(who, address("returns-away"));
  await rename(who, address("returns"));

  expect(await withGithub("returns")).toMatchObject({ as: who, error: null });
  expect(await roleAfterSignIn(who)).toEqual(["admin"]);
  // Only the one they have left again is closed.
  expect(await withGithub("returns-away")).toMatchObject(REFUSED);
  // And they may leave the same one a second time.
  await rename(who, address("returns-away"));
  expect(await formerly("returns")).toEqual([who]);
});

test("and not by another person having had it in between", async () => {
  const who = await colleague("back-again");
  expect(await withGithub("back-again")).toMatchObject({ as: who });
  await rename(who, address("back-again-away"));
  const between = await colleague("between");
  await rename(between, address("back-again"));
  expect(await roleAfterSignIn(between)).toEqual(["user"]);
  await rename(between, address("between"));
  await rename(who, address("back-again"));

  expect(await roleAfterSignIn(who)).toEqual(["admin"]);
  expect((await asPlatform(() => people.find(who)))?.configuredAdmin).toBe(
    true,
  );
  expect(await withGithub("back-again")).toMatchObject({ as: who });

  // Nor does having had it for a while make the other one an administrator.
  await rename(who, address("back-again-away"));
  await rename(between, address("back-again"));
  expect(await roleAfterSignIn(between)).toEqual(["user"]);
});

describe("what is kept", () => {
  test("every change of address, whoever makes it, and none that changes only the case", async () => {
    const who = await provision("kept");
    await rename(who.userId, address("kept").toUpperCase());
    expect(await formerly("kept")).toEqual([]);

    await rename(who.userId, address("kept-now"));
    expect(await formerly("kept")).toEqual([who.userId]);
    expect(await formerly("kept-now")).toEqual([]);

    // It goes when the account itself is deleted.
    await asPlatform(() =>
      database.delete(users).where(eq(users.id, who.userId)),
    );
    expect(await formerly("kept")).toEqual([]);
  });

  test("the application can read it and nothing else", async () => {
    const who = await provision("read-only");
    await who.becomes("read-only-now", true);
    for (const statement of [
      sql`insert into former_addresses (email, user_id) values ('x@acme.test', ${who.userId})`,
      sql`update former_addresses set had_at = now()`,
      sql`delete from former_addresses`,
    ])
      await expect(
        asPlatform(async () => {
          await database.execute(statement);
        }),
      ).rejects.toThrow();
    expect(await formerly("read-only")).toEqual([who.userId]);
  });
});
