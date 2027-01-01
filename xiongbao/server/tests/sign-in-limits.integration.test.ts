import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import {
  createSignInTries,
  SIGN_IN_TRIES,
  SIGN_IN_WAIT_MS,
} from "../src/auth/sign-in-limits";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agentProfiles,
  agents,
  auditEvents,
  sessions,
  subscriptions,
  users,
  verifications,
} from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * Guessing passwords, sent to the app the way `http-server.ts` sends it a request: with the address of
 * the connection beside it. What has to hold is that a header the caller writes buys no more guesses,
 * and that neither limit turns into a way to keep somebody else from signing in.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const BASE = "http://127.0.0.1:3000";
const PASSWORD = "a-passphrase-long-enough";
const WRONG = "not-the-passphrase-at-all";
const address = (name: string) => `${name}-${suite}@limits.test`;

/** One server process. Better Auth counts by address only in production, so that is switched on here. */
async function server(environment: Record<string, string> = {}) {
  const config = loadConfig(
    testEnvironment({
      BETTER_AUTH_URL: BASE,
      TRUSTED_ORIGINS: BASE,
      INITIAL_ADMIN_EMAILS: "admin@limits.test",
      SIGNUP_MODE: "open",
      ...environment,
    }),
  );
  const auth = createAuth(
    config,
    database,
    async () => false,
    createAuditStore(database),
  );
  (await auth.$context).rateLimit.enabled = true;
  const app = createApp(config, auth);
  return async (
    path: string,
    body: unknown,
    from: {
      /** Where the connection comes from. */
      peer: string;
      forwarded?: string;
      cookie?: string;
      headers?: Record<string, string>;
    },
  ) => {
    const response = await app.request(
      `${BASE}/api/auth${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin: BASE,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(from.forwarded ? { "x-forwarded-for": from.forwarded } : {}),
          ...(from.cookie ? { cookie: from.cookie } : {}),
          ...from.headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { server: null, caller: { address: from.peer } },
    );
    const text = await response.text();
    return {
      status: response.status,
      text,
      message: (JSON.parse(text || "null") as { message?: string } | null)
        ?.message,
      retryAfter: response.headers.get("retry-after"),
      cookie: response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
    };
  };
}
type Server = Awaited<ReturnType<typeof server>>;

/** Every test comes from addresses of its own: Better Auth's count by address outlives the test. */
let hosts = 0;
const publicAddress = () => {
  hosts += 1;
  return `203.0.${hosts >> 8}.${hosts & 255}`;
};
const signIn = (
  ask: Server,
  email: string,
  password: string,
  from: Parameters<Server>[2],
) => ask("/sign-in/email", { email, password }, from);
const signUp = (ask: Server, email: string) =>
  ask(
    "/sign-up/email",
    { name: "Somebody", email, password: PASSWORD },
    { peer: publicAddress() },
  );
/** Wrong passwords sent together, each from an address of its own, and the answers, refusals to try last. */
async function guess(ask: Server, email: string, count: number) {
  const answers = await Promise.all(
    Array.from({ length: count }, () =>
      signIn(ask, email, WRONG, { peer: publicAddress() }),
    ),
  );
  return answers.map(({ status }) => status).sort((a, b) => a - b);
}
/** The same count without the passwords, which take a tenth of a second each to hash. */
async function useUp(email: string, count: number) {
  // The cookie is null, so the bucket is by address and the marker key is never used.
  for (let i = 0; i < count; i += 1)
    await asPlatform(() =>
      createSignInTries(database, "unused-for-an-address-bucket").count(
        email,
        null,
      ),
    );
}
const times = (status: number, count: number) =>
  new Array<number>(count).fill(status);
const onlyKnownBrowser = (cookie: string) =>
  cookie
    .split("; ")
    .filter((part) => part.includes("known_browser"))
    .join("; ");
const refusalsOf = (email: string) =>
  asPlatform(() =>
    database
      .select({
        tenantId: auditEvents.tenantId,
        createdAt: auditEvents.createdAt,
        payload: auditEvents.payload,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "session.refused"),
          sql`${auditEvents.payload}->>'email' = ${email}`,
        ),
      )
      .orderBy(auditEvents.createdAt),
  );

let releaseRoleWriter: (() => Promise<void>) | undefined;
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
});
afterAll(async () => {
  const people = await asPlatform(() =>
    database
      .select({ id: users.id })
      .from(users)
      .where(like(users.email, `%${suite}@limits.test`)),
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
    database
      .delete(verifications)
      .where(like(verifications.identifier, "sign-in-tries:%")),
  );
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

describe("wrong passwords for one address", () => {
  test("stop after a few, wherever they come from, and the wait is said in words", async () => {
    const ask = await server();
    const email = address("guessed");
    expect((await signUp(ask, email)).status).toBe(200);
    expect(await guess(ask, email, SIGN_IN_TRIES + 3)).toEqual([
      ...times(401, SIGN_IN_TRIES),
      ...times(429, 3),
    ]);
    // The right password does not get past it either, or the answer would say that it was right.
    const right = await signIn(ask, email, PASSWORD, { peer: publicAddress() });
    expect(right.status).toBe(429);
    expect(right.message).toBe(
      "这个邮箱的密码连续输错太多次，请过 15 分钟再试。已经登录的设备不受影响。",
    );
    expect(Number(right.retryAfter)).toBeGreaterThan(14 * 60);
  });

  test("are counted once for every process, and a restart forgets none", async () => {
    const [first, second] = [await server(), await server()];
    const email = address("replicas");
    expect(await guess(first, email, 6)).toEqual(times(401, 6));
    expect(await guess(second, email, 5)).toEqual([...times(401, 4), 429]);
    expect(await guess(await server(), email, 1)).toEqual([429]);
  });

  test("are answered the same for an address nobody has", async () => {
    const ask = await server();
    const [somebody, nobody] = [address("somebody"), address("nobody")];
    await signUp(ask, somebody);
    const answers = async (email: string) => {
      const from = { peer: publicAddress() };
      const first = await signIn(ask, email, WRONG, from);
      await useUp(email, SIGN_IN_TRIES - 1);
      const last = await signIn(ask, email, WRONG, from);
      return [first, last].map(({ status, text }) => `${status} ${text}`);
    };
    const said = await answers(somebody);
    expect(said.map((answer) => answer.slice(0, 3))).toEqual(["401", "429"]);
    expect(await answers(nobody)).toEqual(said);
  });

  test("are forgotten after the right one", async () => {
    const ask = await server();
    const email = address("typo");
    await signUp(ask, email);
    await useUp(email, SIGN_IN_TRIES - 1);
    expect(
      (await signIn(ask, email, PASSWORD, { peer: publicAddress() })).status,
    ).toBe(200);
    await useUp(email, SIGN_IN_TRIES - 1);
    expect(await guess(ask, email, 1)).toEqual([401]);
  });

  test("end their wait on time, however often somebody goes on trying", async () => {
    const ask = await server();
    const email = address("waits");
    await signUp(ask, email);
    await useUp(email, SIGN_IN_TRIES);
    const waiting = () =>
      asPlatform(() =>
        database
          .select({ expiresAt: verifications.expiresAt })
          .from(verifications)
          .where(like(verifications.identifier, "sign-in-tries:address:%"))
          .orderBy(sql`${verifications.createdAt} desc`)
          .limit(1),
      );
    const before = await waiting();
    await guess(ask, email, 5);
    expect(await waiting()).toEqual(before);
    // The quarter of an hour goes by.
    await asPlatform(() =>
      database
        .update(verifications)
        .set({
          expiresAt: sql`${verifications.expiresAt} - ${`${SIGN_IN_WAIT_MS} milliseconds`}::interval`,
        })
        .where(like(verifications.identifier, "sign-in-tries:%")),
    );
    expect(
      (await signIn(ask, email, PASSWORD, { peer: publicAddress() })).status,
    ).toBe(200);
  });

  test("leave no row behind once their wait is over", async () => {
    const ask = await server();
    for (let i = 0; i < 5; i += 1) await guess(ask, address(`made-up-${i}`), 1);
    await asPlatform(() =>
      database
        .update(verifications)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(like(verifications.identifier, "sign-in-tries:%")),
    );
    await guess(ask, address("the-next"), 1);
    const left = await asPlatform(() =>
      database
        .select({ id: verifications.id })
        .from(verifications)
        .where(like(verifications.identifier, "sign-in-tries:%")),
    );
    expect(left).toHaveLength(1);
  });
});

describe("somebody else typing wrong passwords for a person", () => {
  test("does not sign them out, or keep them from a browser they have used", async () => {
    const ask = await server();
    const email = address("target");
    const here = await signUp(ask, email);
    await useUp(email, SIGN_IN_TRIES + 5);

    const session = await ask("/get-session", undefined, {
      peer: publicAddress(),
      cookie: here.cookie,
    });
    expect(session.text).toContain(email);

    const again = await signIn(ask, email, PASSWORD, {
      peer: publicAddress(),
      cookie: onlyKnownBrowser(here.cookie),
    });
    expect(again.status).toBe(200);
    // Theirs to use did not clear what the stranger has used up.
    expect(await guess(ask, email, 1)).toEqual([429]);
  });

  test("gets no further with a browser of their own, or a cookie they made up", async () => {
    const ask = await server();
    const [email, stranger] = [address("victim"), address("stranger")];
    await signUp(ask, email);
    const theirs = await signUp(ask, stranger);
    await useUp(email, SIGN_IN_TRIES);
    const known = onlyKnownBrowser(theirs.cookie);
    expect(known).toContain("known_browser=");
    for (const cookie of [
      known,
      known.replace(/=.*/, `=${"a".repeat(32)}.${"b".repeat(64)}`),
      known.replace("=", "=f"),
    ])
      expect(
        (await signIn(ask, email, WRONG, { peer: publicAddress(), cookie }))
          .status,
      ).toBe(429);
  });

  /*
   * And no further with a value this server itself signed for something else. The desktop sign-in
   * endpoint hands anybody, signed in or not, a cookie signed with the same secret over a
   * `code_challenge` they chose; a made-up marker of the right shape could likewise be wrapped in the
   * server's cookie signature. Neither is a marker: the first is not even the right shape, and the
   * second's tag is a plain hash, not the keyed one only this deployment can make. So both leave the
   * tries counted by address, and the address is already out of them.
   */
  test("gets no further with a value this server signed for something else", async () => {
    const ask = await server();
    const email = address("forged");
    await signUp(ask, email);
    await useUp(email, SIGN_IN_TRIES);
    const secret = testEnvironment().BETTER_AUTH_SECRET as string;

    // The genuine desktop-transfer signature, over a value whose split would, before this fix, land on
    // a tag the caller can work out for themselves.
    const tag = "t";
    const prefix = `{"client_id":"xiongbao-desktop","code_challenge":"${tag}`;
    const named = createHash("sha256")
      .update(`${prefix}:${email}`)
      .digest("hex");
    const challenge = encodeURIComponent(`${tag}.${named}`);
    const handed = await ask(
      `/sign-in/social?client_id=xiongbao-desktop&code_challenge=${challenge}&state=s`,
      { provider: "nobody-has-it" },
      { peer: publicAddress() },
    );
    const transfer = handed.cookie
      .split("; ")
      .find((part) => part.includes("transfer_token="));
    expect(transfer).toBeDefined();
    const fromTransfer = `better-auth.known_browser=${transfer?.slice(
      (transfer?.indexOf("=") ?? 0) + 1,
    )}`;

    // A marker of the right shape, its tag a plain hash, wrapped in the server's own cookie signature.
    const browser = "0".repeat(32);
    const plain = createHash("sha256")
      .update(`${browser}:${email}`)
      .digest("hex");
    const value = `${browser}.${plain}`;
    const signature = createHmac("sha256", secret)
      .update(value)
      .digest("base64");
    const madeUp = `better-auth.known_browser=${encodeURIComponent(`${value}.${signature}`)}`;

    for (const cookie of [fromTransfer, madeUp])
      expect(
        (await signIn(ask, email, WRONG, { peer: publicAddress(), cookie }))
          .status,
      ).toBe(429);
  });

  test("a browser used before has tries of its own, and not without end", async () => {
    const ask = await server();
    const email = address("borrowed");
    const cookie = onlyKnownBrowser((await signUp(ask, email)).cookie);
    const answers = await Promise.all(
      Array.from({ length: SIGN_IN_TRIES + 1 }, () =>
        signIn(ask, email, WRONG, { peer: publicAddress(), cookie }),
      ),
    );
    expect(answers.filter(({ status }) => status === 401)).toHaveLength(
      SIGN_IN_TRIES,
    );
    // And it is that browser's alone: the person gets in from another.
    expect(
      (await signIn(ask, email, PASSWORD, { peer: publicAddress() })).status,
    ).toBe(200);
  });
});

describe("the trail", () => {
  test("says whose address, from where and when, and nothing of the password", async () => {
    const ask = await server();
    const email = address("trail");
    await signUp(ask, email);
    const peer = publicAddress();
    const started = Date.now();
    await signIn(ask, email, WRONG, { peer, forwarded: "198.51.100.7" });
    const [row, ...rest] = await refusalsOf(email);
    expect(rest).toEqual([]);
    expect(row?.tenantId).toBe("platform");
    expect(row?.createdAt.getTime()).toBeGreaterThanOrEqual(started - 1000);
    expect(row?.payload).toEqual({
      email,
      provider: "password",
      address: peer,
      // It came with a forwarding header from nobody named as a proxy.
      addressIsProxy: true,
      refusal: "wrong_password",
      reason: "wrong password, or nobody here has this address",
    });
    expect(JSON.stringify(row)).not.toContain(WRONG);
  });

  test("has one row for a wait, and none for each try during it", async () => {
    const ask = await server();
    const email = address("row-per-wait");
    await guess(ask, email, SIGN_IN_TRIES + 20);
    const refusals = (await refusalsOf(email)).map(
      ({ payload }) => payload.refusal,
    );
    expect(refusals.sort()).toEqual([
      "too_many_tries",
      ...new Array(SIGN_IN_TRIES).fill("wrong_password"),
    ]);
  });

  test("is not filled by a flood of made-up addresses, and says it stopped listing", async () => {
    const ask = await server({ SIGNUP_MODE: "invite" });
    const count = () =>
      asPlatform(() =>
        database
          .select({
            rows: sql<number>`count(*)::int`,
            stopped: sql<number>`(count(*) filter (where ${auditEvents.payload}->>'refusal' = 'more_not_listed'))::int`,
          })
          .from(auditEvents)
          .where(eq(auditEvents.eventType, "session.refused")),
      ).then(([row]) => row ?? { rows: 0, stopped: 0 });
    const before = await count();
    await guess(ask, address("flood"), 2);
    // Nobody's password is hashed for a sign-up that is closed, so these are quick.
    for (let i = 0; i < 230; i += 1) await signUp(ask, address(`flood-${i}`));
    await guess(ask, address("after-the-flood"), 2);
    const after = await count();
    expect(after.rows - before.rows).toBe(201);
    expect(after.stopped - before.stopped).toBe(1);
  });
});

describe("tries from one address", () => {
  /** Starting a sign-in that leads nowhere: held to the same count as a password, with none to hash. */
  const spray = async (
    ask: Server,
    count: number,
    from: (i: number) => Parameters<Server>[2],
  ) => {
    const answers: Awaited<ReturnType<Server>>[] = [];
    for (let i = 0; i < count; i += 1)
      answers.push(
        await ask("/sign-in/social", { provider: "nobody-has-it" }, from(i)),
      );
    return answers;
  };
  const allowed = (answers: { status: number }[]) =>
    answers.filter(({ status }) => status !== 429).length;

  test("a caller connected directly gets three, and the wait is said in words", async () => {
    const ask = await server();
    const peer = publicAddress();
    const answers = await spray(ask, 5, () => ({ peer }));
    expect(answers.map(({ status }) => status)).toEqual([
      404, 404, 404, 429, 429,
    ]);
    expect(answers[4]?.message).toMatch(/^操作太频繁了，请过 \d+ 秒再试。$/);
    expect(Number(answers[4]?.retryAfter)).toBeGreaterThan(0);
    // Somebody else, connected from elsewhere, is not kept waiting for it.
    expect(
      allowed(await spray(ask, 1, () => ({ peer: publicAddress() }))),
    ).toBe(1);
  });

  test("a made-up X-Forwarded-For buys no more of them, and neither do headers of our own", async () => {
    const ask = await server();
    const peer = publicAddress();
    const answers = await spray(ask, 40, (i) => ({
      peer,
      forwarded: `198.51.100.${i}`,
      headers: { "x-real-ip": `198.51.100.${i}` },
    }));
    expect(allowed(answers)).toBe(30);
    const plain = publicAddress();
    expect(
      allowed(
        await spray(ask, 5, () => ({
          peer: plain,
          headers: { "x-xiongbao-shared-address": "1" },
        })),
      ),
    ).toBe(3);
  });

  test("a proxy nobody named is a company's worth: a few typing mistakes lock nobody else out", async () => {
    const ask = await server();
    // Nginx in front of the container, as our own document had it: every connection is the gateway's.
    const peer = "::ffff:172.18.0.1";
    expect(allowed(await spray(ask, 20, () => ({ peer })))).toBe(20);
    expect(
      allowed(
        await spray(ask, 40, (i) => ({ peer, forwarded: `198.51.100.${i}` })),
      ),
    ).toBe(10);
  });

  test("behind a proxy that was named, each person has their own, read from the end of the chain", async () => {
    const ask = await server({
      TRUSTED_PROXIES: "172.18.0.1, 10.42.0.0/16",
    });
    const person = publicAddress();
    // What nginx's $proxy_add_x_forwarded_for passes on when the caller wrote a header of their own.
    const answers = await spray(ask, 5, (i) => ({
      peer: "172.18.0.1",
      forwarded: `198.51.100.${i}, ${person}`,
    }));
    expect(answers.map(({ status }) => status)).toEqual([
      404, 404, 404, 429, 429,
    ]);
    // Through a second proxy, also named, it is still the same person.
    expect(
      allowed(
        await spray(ask, 1, () => ({
          peer: "172.18.0.1",
          forwarded: `${person}, 10.42.3.4`,
        })),
      ),
    ).toBe(0);
    expect(
      allowed(
        await spray(ask, 3, () => ({
          peer: "172.18.0.1",
          forwarded: publicAddress(),
        })),
      ),
    ).toBe(3);
    // Somebody who got past the proxy is not believed.
    const around = publicAddress();
    expect(
      allowed(
        await spray(ask, 40, (i) => ({
          peer: around,
          forwarded: `198.51.100.${i}`,
        })),
      ),
    ).toBe(30);
  });

  test("the trail has the person's own address behind a proxy that was named", async () => {
    const ask = await server({ TRUSTED_PROXIES: "172.18.0.1" });
    const email = address("behind-nginx");
    const person = publicAddress();
    await signIn(ask, email, WRONG, {
      peer: "172.18.0.1",
      forwarded: `198.51.100.9, ${person}`,
    });
    const [row] = await refusalsOf(email);
    expect(row?.payload.address).toBe(person);
    expect(row?.payload).not.toHaveProperty("addressIsProxy");
  });
});

test("sign-up is held to the same address, and a header changes nothing", async () => {
  const ask = await server({ SIGNUP_MODE: "invite" });
  const peer = publicAddress();
  const statuses: number[] = [];
  for (let i = 0; i < 5; i += 1)
    statuses.push(
      (
        await ask(
          "/sign-up/email",
          { name: "A", email: address(`up-${i}`), password: PASSWORD },
          { peer },
        )
      ).status,
    );
  expect(statuses).toEqual([403, 403, 403, 429, 429]);
});
