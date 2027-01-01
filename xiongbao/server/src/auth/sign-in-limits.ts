import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, like, lte } from "drizzle-orm";
import type { Database } from "../db/client";
import { verifications } from "../db/schema";
import { clientAddress, type NetworkCaller } from "../request-trust";
import { countTry, forgetTries } from "./password-tries";

/**
 * How often somebody may try to get in. Two limits, and neither is enough alone.
 *
 * BY ADDRESS is Better Auth's own: three sign-ins or sign-ups in ten seconds, a hundred of anything
 * else. It counts by `X-Forwarded-For`, which the caller can write, so {@link fromClient} writes that
 * header first, with the address this server knows (`clientAddress`). It is counted in each process.
 *
 * BY ACCOUNT is {@link createSignInTries}: wrong passwords for one email address, wherever they come
 * from, counted in the database. It is what holds when the address says nothing, which this server
 * cannot always know: a proxy that passes on a made-up header looks like one that wrote it.
 */

/** Set by {@link fromClient} alone: the address is, or may be, one that many people come through. */
const SHARED_ADDRESS = "x-xiongbao-shared-address";

/**
 * How many people's worth of tries an address that may be everybody's is given. At one person's worth
 * three typing mistakes keep a whole company from signing in; without any, hashing the passwords of a
 * flood keeps the server from everything else.
 */
const PEOPLE_BEHIND_ONE_ADDRESS = 10;

/** Wrong passwords for one address before it has to wait, and how long from the first of them. */
export const SIGN_IN_TRIES = 10;
export const SIGN_IN_WAIT_MS = 15 * 60_000;

/** The page shows the sentence as it is, so it says how long. */
export const SIGN_IN_WAIT_CODE = "sign_in_wait";
export const signInWaitMessage = (waitMs: number) =>
  `这个邮箱的密码连续输错太多次，请过 ${Math.max(1, Math.ceil(waitMs / 60_000))} 分钟再试。已经登录的设备不受影响。`;

let proxyNoted = false;

/**
 * The request as Better Auth is to see it: `X-Forwarded-For` holding the one address this server knows,
 * whatever it held before. A request with no connection (the app called in-process) is left as it is.
 */
export function fromClient(
  request: Request,
  caller: NetworkCaller | undefined,
  trustedProxies: string[],
): Request {
  if (!caller) return request;
  const { address, shared } = clientAddress(
    request.headers,
    caller,
    trustedProxies,
  );
  if (shared && !proxyNoted) {
    proxyNoted = true;
    // Once: it is the only place that says which address the proxy is seen at.
    console.warn(
      JSON.stringify({
        type: "client-address-unknown",
        connection: caller.address,
        note: "Requests arrive from an address that may be a reverse proxy's, so sign-in limits cannot tell the people behind it apart. If it is your proxy, have it overwrite X-Forwarded-For and name it in TRUSTED_PROXIES. See docs/configuration.md.",
      }),
    );
  }
  const headers = new Headers(request.headers);
  if (address) headers.set("x-forwarded-for", address);
  else headers.delete("x-forwarded-for");
  if (shared) headers.set(SHARED_ADDRESS, "1");
  else headers.delete(SHARED_ADDRESS);
  return new Request(request, { headers });
}

/** Better Auth's limit for this request, times the people who may be behind its address. */
export function addressRule<Rule extends { max: number }>(
  request: Request,
  rule: Rule,
): Rule {
  return request.headers.has(SHARED_ADDRESS)
    ? { ...rule, max: rule.max * PEOPLE_BEHIND_ONE_ADDRESS }
    : rule;
}

/** What the trail says about where a sign-in came from. */
export function addressOf(headers: Headers | undefined): {
  address?: string;
  addressIsProxy?: true;
} {
  const address = headers?.get("x-forwarded-for");
  if (!address) return {};
  return {
    address,
    ...(headers?.has(SHARED_ADDRESS) ? { addressIsProxy: true } : {}),
  };
}

/** Better Auth's refusal by address is in English and keeps the wait in a header the page does not read. */
export function inWords(answer: Response): Response {
  const seconds = answer.headers.get("x-retry-after");
  if (answer.status !== 429 || !seconds) return answer;
  return Response.json(
    {
      code: "too_many_requests",
      message: `操作太频繁了，请过 ${seconds} 秒再试。`,
    },
    { status: 429, headers: { "retry-after": seconds } },
  );
}

const TRIES = "sign-in-tries:";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/**
 * The shape of a marker this server wrote: a 16-byte browser id and, after it, the tag below, both as
 * hex. Anything else — a session token, one of the signed cookies the sign-in endpoints hand out over
 * content the caller chose — is not a marker, however this server signed it.
 */
const MARKER = /^([0-9a-f]{32})\.([0-9a-f]{64})$/;

/**
 * Wrong passwords counted by the address typed, whether or not it has an account: the answer and the
 * wait are the same, so they do not say which addresses are people here.
 *
 * Anybody can type somebody else's address wrong ten times, and must not keep them out with it. Whoever
 * is signed in stays so: this is asked only when a password is typed. And a browser somebody signed in
 * with before has tries of its own, which no one outside can use up. It is told by a cookie this server
 * writes at a successful sign-in, recognised only in {@link MARKER}'s own shape and with its second
 * half an HMAC under a key of this deployment's, so a signed value the server made for anything else is
 * not a marker and nobody without that key can make one that is.
 */
export function createSignInTries(database: Database, markerSecret: string) {
  /*
   * The tag that binds a marker to one browser and one address. An HMAC, not a plain hash: the browser
   * id and the address are both in the clear, so a hash of them is something anybody could write. The
   * key is derived from KEY_ENCRYPTION_KEY, not the cookie-signing secret (BETTER_AUTH_SECRET): the
   * sign-in endpoints sign values the caller partly chooses (the desktop and native-app transfer
   * cookies) with that secret, and a marker must stay worth nothing even to somebody holding one of
   * those signatures. Nothing signs with this derived key, so its tags cannot be had that way.
   */
  const markerKey = createHmac("sha256", markerSecret)
    .update("sign-in-known-browser")
    .digest();
  const own = (browser: string, email: string) =>
    createHmac("sha256", markerKey)
      .update(`${browser}:${email.toLowerCase()}`)
      .digest("hex");

  const keyOf = (email: string, cookie: string | null | undefined) => {
    const [, browser, named] = MARKER.exec(cookie || "") ?? [];
    return browser && named === own(browser, email)
      ? `${TRIES}browser:${named}`
      : `${TRIES}address:${digest(email.toLowerCase())}`;
  };

  return {
    /** Count one, before the password is looked at. Answers how long to wait, when there have been too many. */
    async count(email: string, cookie: string | null | undefined) {
      const now = new Date();
      const { count, until } = await countTry(
        database,
        keyOf(email, cookie),
        SIGN_IN_WAIT_MS,
        now,
      );
      // Addresses nobody has leave rows nobody comes back to.
      if (count === 1)
        await database
          .delete(verifications)
          .where(
            and(
              like(verifications.identifier, `${TRIES}%`),
              lte(verifications.expiresAt, now),
            ),
          );
      return count <= SIGN_IN_TRIES
        ? undefined
        : {
            waitMs: until.getTime() - now.getTime(),
            first: count === SIGN_IN_TRIES + 1,
          };
    },

    /** The password was right. */
    forget: (email: string, cookie: string | null | undefined) =>
      forgetTries(database, keyOf(email, cookie)),

    /** What to leave in the browser somebody has just signed in with. */
    browserCookie(email: string): string {
      const browser = randomBytes(16).toString("hex");
      return `${browser}.${own(browser, email)}`;
    },
  };
}
