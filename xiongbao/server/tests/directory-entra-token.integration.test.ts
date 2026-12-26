import { afterAll, beforeAll, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createEntra } from "../src/auth/entra";
import { EntraTokenRefusedError } from "../src/auth/entra-refusal";
import { revokedAccess } from "../src/db/schema";
import {
  database,
  deployment,
  entra,
  person,
  sessionsOf,
  TENANT,
  useDirectoryDeployments,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * Somebody whose app calls with their Microsoft token (`auth/entra.ts`), where the company has a
 * directory. The token is a sign-in like any other, so whom the directory has stopped it opens nothing
 * for. No sign-in screen is involved, and nothing here ends when a session does.
 */
useDirectoryDeployments();

const APP_ID = "0a0a0a0a-0000-4000-8000-00000000abcd";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k", use: "sig" };

/** Microsoft's keys, and its token endpoint, which gives whoever asks a token for the other system. */
let real: typeof fetch;
beforeAll(() => {
  real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/discovery/v2.0/keys"))
      return Response.json({ keys: [jwk] });
    if (String(init?.body).includes("on_behalf_of"))
      return Response.json({ access_token: "for-hr", expires_in: 3_600 });
    return real(input, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = real;
});

type Who = { id: string; email: string; verified?: boolean };
const claimsOf = (who: Who) => ({
  sub: `pairwise-${who.id}`,
  oid: who.id,
  tid: TENANT,
  email: who.email,
  ...(who.verified ? { email_verified: true } : {}),
  name: "Regular",
});

function withTokens(signInProvider?: string) {
  let service: ReturnType<typeof createEntra> | undefined;
  const app = deployment({
    microsoft: TENANT,
    ...(signInProvider ? { signInProvider } : {}),
    auth: {
      vouchesForMicrosoftToken: (token) => service?.vouches(token) ?? false,
    },
  });
  const tokens = createEntra({
    microsoft: {
      clientId: "client",
      clientSecret: "secret",
      tenantId: TENANT,
      apiScope: "api://client/access_as_user",
      allowedClients: [APP_ID],
    },
    authConfig: {
      initialAdminEmails: [],
      allowedEmailDomains: [],
    } as unknown as Parameters<typeof createEntra>[0]["authConfig"],
    auth: app.auth,
    database,
    isRevoked: async (email) =>
      (
        await database
          .select()
          .from(revokedAccess)
          .where(eq(revokedAccess.email, email.toLowerCase()))
      ).length > 0,
  });
  service = tokens;
  return {
    app,
    signsIn: (who: Who) => app.social("microsoft", entra, claimsOf(who)),
    /** Whom a request with this person's token is taken for. */
    async calls(who: Who) {
      const token = await new SignJWT({
        ...claimsOf(who),
        scp: "access_as_user",
        azp: APP_ID,
      })
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuer(entra.issuer)
        .setAudience("client")
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(keys.privateKey);
      const session = await tokens.sessionFrom(
        new Headers({ authorization: `Bearer ${token}` }),
      );
      return session?.user.id ?? null;
    },
    /** What XiongBao then takes to another of the company's systems as them, a routine's run included. */
    reaches: (userId: string) =>
      tokens.tokenFor(userId, "api://hr/.default").catch(() => null),
    /** Why it does not, as whoever set the routine up is told. */
    refusedAs: (userId: string) =>
      tokens.tokenFor(userId, "api://hr/.default").then(
        () => null,
        (error) =>
          error instanceof EntraTokenRefusedError ? error.reason : error,
      ),
  };
}

test("an id the directory deleted before its sign-in is named opens nothing by token either", async () => {
  const before = withTokens();
  const who = person("early");
  const { userId } = await before.signsIn(who);
  if (!userId) throw new Error("not signed in");
  const alias = `alias-${who.email}`;
  const made = await before.app.directoryCreates({
    email: alias,
    externalId: who.id,
  });
  await before.app.directoryDeletes(made.scimId);

  const { calls, reaches } = withTokens("microsoft");
  expect(await reaches(userId)).toBeNull();
  expect(await calls(who)).toBeNull();
  await database.delete(revokedAccess).where(eq(revokedAccess.email, alias));
  expect(await calls(who)).toBe(userId);
  expect(await reaches(userId)).toBe("for-hr");
});

test("somebody who came back is let through by the id they have now", async () => {
  const before = withTokens();
  const old = { ...person("back"), verified: true };
  const now = { ...old, id: crypto.randomUUID() };
  const { userId } = await before.signsIn(old);
  if (!userId) throw new Error("not signed in");
  expect((await before.signsIn(now)).userId).toBe(userId);
  const left = await before.app.directoryCreates({
    email: `left-${old.email}`,
    externalId: old.id,
  });
  const { app, calls, reaches } = withTokens("microsoft");
  await app.directorySetsActive(left.scimId, false);
  await database
    .delete(revokedAccess)
    .where(eq(revokedAccess.email, old.email));
  const own = await app.directoryCreates({
    email: old.email,
    externalId: now.id,
  });
  expect(own.userId).toBe(userId);
  expect(await calls(old)).toBeNull();
  expect(await calls(now)).toBe(userId);
  expect(await reaches(userId)).toBe("for-hr");
  await app.directorySetsActive(own.scimId, false);
  expect(await calls(now)).toBeNull();
  expect(await reaches(userId)).toBeNull();
});

test("somebody the directory made who has not signed in with Microsoft is told so, not that they are out", async () => {
  const { app, refusedAs } = withTokens("microsoft");
  const who = person();
  const made = await app.directoryCreates({
    email: who.email,
    externalId: who.id,
  });
  expect(await refusedAs(made.userId)).toBe("no-sign-in");
  await app.directorySetsActive(made.scimId, false);
  expect(await refusedAs(made.userId)).toBe("not-admitted");
});

test("somebody the directory created arrives with a token first, until it stops them", async () => {
  const { app, calls } = withTokens("microsoft");
  const who = person();
  const made = await app.directoryCreates({
    email: who.email,
    externalId: who.id,
  });
  expect(await calls(who)).toBe(made.userId);
  await app.directorySetsActive(made.scimId, false);
  expect(await calls(who)).toBeNull();
  await app.directorySetsActive(made.scimId, true);
  expect(await calls(who)).toBe(made.userId);
});

for (const named of [true, false])
  test(`an id the directory stops ${named ? "once" : "before"} its sign-in is named opens nothing by token either`, async () => {
    // They had an account, and the directory made a second person of them while nothing said which
    // sign-in is its own.
    const before = withTokens();
    const who = person("early");
    const { userId } = await before.signsIn(who);
    if (!userId) throw new Error("not signed in");
    const made = await before.app.directoryCreates({
      email: `alias-${who.email}`,
      externalId: who.id,
    });
    expect(made.userId).not.toBe(userId);

    const { app, calls, signsIn, reaches } = withTokens("microsoft");
    expect(await calls(who)).toBe(userId);
    expect(await reaches(userId)).toBe("for-hr");
    await (named ? app : before.app).directorySetsActive(made.scimId, false);
    if (named) expect(await sessionsOf(userId)).toEqual([]);
    expect((await signsIn(who)).error).toBe("directory_person_inactive");
    expect(await reaches(userId)).toBeNull();
    expect(await calls(who)).toBeNull();

    await app.directorySetsActive(made.scimId, true);
    expect(await calls(who)).toBe(userId);
    expect(await reaches(userId)).toBe("for-hr");
  });
