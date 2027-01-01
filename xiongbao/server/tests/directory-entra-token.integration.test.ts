import { afterAll, beforeAll, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createEntra } from "../src/auth/entra";
import { EntraTokenRefusedError } from "../src/auth/entra-refusal";
import { accounts, revokedAccess } from "../src/db/schema";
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

/** A token to XiongBao's own API, as one of this company's apps gets for this person. */
const apiToken = (claims: Record<string, unknown>, lasts = "1h") =>
  new SignJWT({ ...claims, scp: "access_as_user", azp: APP_ID })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(entra.issuer)
    .setAudience("client")
    .setIssuedAt()
    .setExpirationTime(lasts)
    .sign(keys.privateKey);

/**
 * Microsoft's keys, and its token endpoint: a sign-in can be refreshed, and whoever asks for a token to
 * the other system is given one that says whom it is for.
 */
let real: typeof fetch;
/** Kept waiting until this is over, when a test sets it. */
let answers: Promise<void> = Promise.resolve();
let asked = 0;
beforeAll(() => {
  real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/discovery/v2.0/keys"))
      return Response.json({ keys: [jwk] });
    const form = new URLSearchParams(
      init?.body instanceof URLSearchParams ? init.body : undefined,
    );
    if (form.get("requested_token_use") === "on_behalf_of") {
      asked++;
      await answers;
      return Response.json({
        access_token: `for-hr-as-${decodeJwt(form.get("assertion") ?? "").oid}`,
        expires_in: 3_600,
      });
    }
    const refreshed = form.get("refresh_token");
    if (refreshed)
      return Response.json({
        access_token: await apiToken({ oid: refreshed, tid: TENANT }),
        expires_in: 3_600,
      });
    const response = await real(input, init);
    if (!url.endsWith("/oauth2/v2.0/token") || !response.ok) return response;
    const body = (await response.json()) as { id_token: string };
    return Response.json({
      ...body,
      refresh_token: decodeJwt(body.id_token).oid,
    });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = real;
});

type Who = { id: string; email: string; verified?: boolean };
const as = (who: Who) => `for-hr-as-${who.id}`;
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
    async calls(who: Who, lasts?: string) {
      const token = await apiToken(claimsOf(who), lasts);
      const session = await tokens.sessionFrom(
        new Headers({ authorization: `Bearer ${token}` }),
      );
      return session?.user.id ?? null;
    },
    /** What XiongBao then takes to another of the company's systems as them, a routine's run included. */
    reaches: (userId: string, scope = "api://hr/.default") =>
      tokens.tokenFor(userId, scope).catch(() => null),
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
  expect(await reaches(userId)).toBe(as(who));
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
  expect(await reaches(userId)).toBe(as(now));
  await app.directorySetsActive(own.scimId, false);
  expect(await calls(now)).toBeNull();
  expect(await reaches(userId)).toBeNull();
});

/** Their one account is opened by two Microsoft ids, and the directory has an entry for each. */
async function withTwoIds() {
  const before = withTokens();
  const now = { ...person("back"), verified: true };
  const old = { ...now, id: crypto.randomUUID() };
  const { userId } = await before.signsIn(now);
  if (!userId) throw new Error("not signed in");
  // The one they used last, so whatever is newest is this one's.
  expect((await before.signsIn(old)).userId).toBe(userId);
  const left = await before.app.directoryCreates({
    email: `left-${old.email}`,
    externalId: old.id,
  });
  const here = await before.app.directoryCreates({
    email: `here-${old.email}`,
    externalId: now.id,
  });
  return { userId, old, now, left, here, ...withTokens("microsoft") };
}

for (const gone of ["deactivated", "deleted"] as const)
  test(`nothing is reached as the id that was ${gone}, by their stored sign-in`, async () => {
    const { app, userId, old, now, left, calls, reaches } = await withTwoIds();
    expect(await reaches(userId)).toBe(as(old));
    expect(await calls(old)).toBe(userId);
    if (gone === "deleted") await app.directoryDeletes(left.scimId);
    else await app.directorySetsActive(left.scimId, false);
    expect(await reaches(userId)).toBe(as(now));
    expect(await reaches(userId, "api://crm/.default")).toBe(as(now));
  });

test("nor by the token an app sent before, and the other id's is kept when that one comes again", async () => {
  const { app, userId, old, now, left, here, calls, reaches, refusedAs } =
    await withTwoIds();
  await database
    .update(accounts)
    .set({ refreshToken: null })
    .where(eq(accounts.userId, userId));
  expect(await calls(old)).toBe(userId);
  expect(await reaches(userId)).toBe(as(old));
  await app.directorySetsActive(left.scimId, false);
  expect(await refusedAs(userId)).toBe("no-sign-in");
  expect(await calls(now)).toBe(userId);
  expect(await reaches(userId)).toBe(as(now));
  const before = asked;
  expect(await calls(old)).toBeNull();
  expect(await reaches(userId)).toBe(as(now));
  expect(asked).toBe(before);
  expect(await reaches(userId, "api://crm/.default")).toBe(as(now));

  // What was refused is not kept for the day that id is active again.
  await app.directorySetsActive(left.scimId, true);
  await app.directorySetsActive(here.scimId, false);
  expect(await calls(now)).toBeNull();
  expect(await refusedAs(userId)).toBe("no-sign-in");
  await app.directorySetsActive(here.scimId, true);
  expect(await refusedAs(userId)).toBe("no-sign-in");
});

test("the one whose app has just called is who the system is called as", async () => {
  const { userId, old, now, calls, reaches } = await withTwoIds();
  expect(await calls(old)).toBe(userId);
  expect(await calls(now)).toBe(userId);
  expect(await reaches(userId)).toBe(as(now));
  expect(await calls(old)).toBe(userId);
  expect(await reaches(userId, "api://crm/.default")).toBe(as(old));
});

for (const over of ["stopped", "lapsed"] as const)
  test(`the other one's token is still good when that of the last to call is ${over}`, async () => {
    const { app, userId, old, now, left, calls, reaches } = await withTwoIds();
    await database
      .update(accounts)
      .set({ refreshToken: null })
      .where(eq(accounts.userId, userId));
    expect(await calls(now)).toBe(userId);
    expect(await calls(old, "10m")).toBe(userId);
    expect(await reaches(userId, "api://crm/.default")).toBe(as(old));
    try {
      if (over === "stopped") await app.directorySetsActive(left.scimId, false);
      else setSystemTime(Date.now() + 15 * 60_000);
      expect(await reaches(userId)).toBe(as(now));
    } finally {
      setSystemTime();
    }
  });

test("a call waits for the one under way, also when the token that one was made with is about to lapse", async () => {
  const { signsIn, calls, reaches } = withTokens();
  const who = person();
  const { userId } = await signsIn(who);
  if (!userId) throw new Error("not signed in");
  await database
    .update(accounts)
    .set({ refreshToken: null })
    .where(eq(accounts.userId, userId));
  expect(await calls(who)).toBe(userId);
  const answer = Promise.withResolvers<void>();
  answers = answer.promise;
  const before = asked;
  try {
    const first = reaches(userId);
    while (asked === before) await Bun.sleep(5);
    setSystemTime(Date.now() + 3_570_000);
    const second = reaches(userId);
    await Bun.sleep(200);
    answer.resolve();
    expect(await Promise.all([first, second])).toEqual([as(who), as(who)]);
    // And what came of it is good for the next one, not for another system.
    expect(await reaches(userId)).toBe(as(who));
    expect(await reaches(userId, "api://crm/.default")).toBeNull();
    expect(asked).toBe(before + 1);
  } finally {
    answer.resolve();
    setSystemTime();
  }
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

    const { app, calls, signsIn, reaches, refusedAs } = withTokens("microsoft");
    expect(await calls(who)).toBe(userId);
    expect(await reaches(userId)).toBe(as(who));
    await (named ? app : before.app).directorySetsActive(made.scimId, false);
    if (named) expect(await sessionsOf(userId)).toEqual([]);
    expect((await signsIn(who)).error).toBe("directory_person_inactive");
    expect(await refusedAs(userId)).toBe("not-admitted");
    expect(await calls(who)).toBeNull();

    await app.directorySetsActive(made.scimId, true);
    expect(await calls(who)).toBe(userId);
    expect(await reaches(userId)).toBe(as(who));
  });
