/**
 * 组合验证：公司登录（企业单点登录）和「只留熊宝账号登录」、公司目录、停用合在一起。只给组合验证分支用，不合并。
 *
 * 走 Better Auth 自己的登录和回调接口；公司的身份服务是本机起的假的一个，签的是真的 id_token。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  revokedAccess,
  sessions,
  ssoProviders,
  users,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { asPlatform } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people = createPeopleStore(database, []);
const suite = `cosso${randomUUID().slice(0, 8)}`;
const providerId = `${suite}-idp`;
const token = `scim-${suite}`;
const ORIGIN = "http://127.0.0.1:3000";
const address = (name: string) => `${name}.${suite}@acme.test`;

const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
/** 这一次在公司那边登录的是谁。 */
let arriving = { sub: "", email: "" };
const idp = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/jwks") return Response.json({ keys: [jwk] });
    if (pathname !== "/token") return new Response(null, { status: 404 });
    const issuer = `http://127.0.0.1:${idp.port}`;
    return Response.json({
      access_token: "at",
      token_type: "Bearer",
      expires_in: 300,
      id_token: await new SignJWT({ email: arriving.email, name: "公司同事" })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setSubject(arriving.sub)
        .setIssuer(issuer)
        .setAudience("client")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey),
    });
  },
});
const issuer = `http://127.0.0.1:${idp.port}`;

const authFor = (only: boolean) =>
  createAuth(
    {
      auth: {
        baseUrl: ORIGIN,
        secret: "x".repeat(40),
        trustedOrigins: [issuer],
        initialAdminEmails: [],
        allowedEmailDomains: [],
        signUp: "invite",
        google: { clientId: "id", clientSecret: "secret" },
      },
      ...(only ? { xiongbaoAccount: { only: true } } : {}),
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
    createAuditStore(database),
  );
let auth: ReturnType<typeof createAuth>;
let accountOnly: ReturnType<typeof createAuth>;
let releaseRoleWriter: (() => Promise<void>) | undefined;
const before = {
  token: process.env.SCIM_BEARER_TOKEN,
  provider: process.env.SCIM_SIGN_IN_PROVIDER,
};
/** 把这个环境变量放回原样。 */
const putBack = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  process.env.SCIM_BEARER_TOKEN = token;
  process.env.SCIM_SIGN_IN_PROVIDER = providerId;
  auth = authFor(false);
  accountOnly = authFor(true);
  await asPlatform(() =>
    database.insert(ssoProviders).values({
      id: providerId,
      providerId,
      issuer,
      domain: "acme.test",
      oidcConfig: JSON.stringify({
        issuer,
        clientId: "client",
        clientSecret: "secret",
        authorizationEndpoint: `${issuer}/authorize`,
        tokenEndpoint: `${issuer}/token`,
        jwksEndpoint: `${issuer}/jwks`,
        discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
        pkce: true,
      }),
    }),
  );
});
afterAll(async () => {
  putBack("SCIM_BEARER_TOKEN", before.token);
  putBack("SCIM_SIGN_IN_PROVIDER", before.provider);
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`));
    await database.delete(users).where(like(users.email, `%${suite}%`));
    await database.delete(ssoProviders).where(eq(ssoProviders.id, providerId));
  });
  await releaseRoleWriter?.();
  idp.stop(true);
  await database.$client.end({ timeout: 5 });
});

/** 走完一次公司登录。答的是落到哪里、开没开出登录。 */
async function companySignIn(by: typeof auth, sub: string, email: string) {
  const start = await asPlatform(() =>
    by.handler(
      new Request(`${ORIGIN}/api/auth/sign-in/sso`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ providerId, callbackURL: "/" }),
      }),
    ),
  );
  const { url } = (await start.clone().json()) as { url?: string };
  if (!url) return { to: `${start.status} ${await start.text()}`, in: false };
  arriving = { sub, email };
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const state = new URL(url).searchParams.get("state") ?? "";
  const back = await asPlatform(() =>
    by.handler(
      new Request(
        `${ORIGIN}/api/auth/sso/callback/${providerId}?code=c&state=${encodeURIComponent(state)}`,
        { headers: { cookie } },
      ),
    ),
  );
  return {
    to: back.headers.get("location") ?? String(back.status),
    in: back.headers
      .getSetCookie()
      .some((value) => /session_token=[^;]/.test(value)),
  };
}
const row = async (email: string) =>
  (
    await asPlatform(() =>
      database.select().from(users).where(eq(users.email, email)),
    )
  )[0];

/** 以前就用公司登录进来过的人。 */
async function colleague(name: string) {
  const id = `${suite}-${name}`;
  await asPlatform(async () => {
    await database.insert(users).values({ id, email: address(name) });
    await database.insert(accounts).values({
      id: randomUUID(),
      accountId: name,
      providerId,
      userId: id,
      issuer,
    } as typeof accounts.$inferInsert);
  });
  return id;
}
const sessionsOf = (id: string) =>
  asPlatform(() =>
    database
      .select({ id: sessions.id })
      .from(sessions)
      .where(inArray(sessions.userId, [id])),
  );

test("平常：公司登录进得来", async () => {
  const id = await colleague("usual");
  const landed = await companySignIn(auth, "usual", address("usual"));
  expect(landed).toEqual({ to: "/", in: true });
  expect(await sessionsOf(id)).toHaveLength(1);
});

test("只留熊宝账号登录时，公司登录也进不来", async () => {
  const id = await colleague("only");
  const landed = await companySignIn(accountOnly, "only", address("only"));
  expect({
    进来了: landed.in,
    登录: (await sessionsOf(id)).length,
  }).toEqual({ 进来了: false, 登录: 0 });
});

test("停用的人，公司登录进不来", async () => {
  const id = await colleague("banned");
  await asPlatform(() =>
    database
      .insert(revokedAccess)
      .values({ email: address("banned"), revokedBy: "boss" }),
  );
  const landed = await companySignIn(auth, "banned", address("banned"));
  expect(landed.in).toBe(false);
  expect(await sessionsOf(id)).toHaveLength(0);
});

test("公司那边换了一个人、报的是同一个邮箱，认不到已有的人头上", async () => {
  const victim = await colleague("victim");
  await companySignIn(auth, "stranger", address("victim"));
  expect(await sessionsOf(victim)).toHaveLength(0);
});

test("目录建的人，第一次用公司登录进得来，还是目录建的那个账户", async () => {
  const email = address("fresh");
  const created = await asPlatform(() =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth/scim/v2/Users`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/scim+json",
        },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: email,
          externalId: "fresh",
          name: { givenName: "Fresh", familyName: "Person" },
          emails: [{ value: email, primary: true, type: "work" }],
          active: true,
        }),
      }),
    ),
  );
  expect(created.status).toBe(201);
  const before = await row(email);
  const landed = await companySignIn(auth, "fresh", email);
  expect(landed).toEqual({ to: "/", in: true });
  expect((await row(email))?.id).toBe(before?.id ?? "");
});
