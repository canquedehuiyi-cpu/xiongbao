import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { eq } from "drizzle-orm";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import { createEnterpriseStore } from "../admin/settings-store";
import { englishName } from "../brand";
import {
  type AuthConfig,
  type MicrosoftAuthConfig,
  namesNoDirectory,
} from "../config";
import type { Database } from "../db/client";
import { sessions } from "../db/schema";
import { OAUTH_REQUEST_TIMEOUT_MS } from "../timeouts";
import { emailDomainAllowed } from "./email-domain";
import { type EntraRefusal, EntraTokenRefusedError } from "./entra-refusal";
import type { AuthService } from "./guards";
import { type createAuth, decideSignInMethod } from "./index";

/**
 * Microsoft Entra on both sides of XiongBao: a person's own app calling XiongBao with their Entra
 * token, and XiongBao calling a company's Entra-protected system as that person.
 *
 * INBOUND. An app that signed somebody in with Entra asks for a token to XiongBao's own API
 * (`MICROSOFT_OAUTH_API_SCOPE`) and sends it as `Authorization: Bearer`. It is checked against the
 * directory's published keys, its issuer, its audience and its expiry, the app it was issued to must
 * be one `MICROSOFT_OAUTH_ALLOWED_CLIENTS` lists, and the request then runs as that person exactly
 * as a signed-in browser does. Somebody XiongBao has not seen before is signed in
 * the way the sign-in screen signs them in, through Better Auth's own Microsoft provider, so the
 * admission, domain and deny rules and the user it creates are the ones every sign-in gets.
 *
 * DOWNSTREAM. A server an admin marked as reached as the signed-in person is called with a token
 * Entra issues for that person through the on-behalf-of exchange (`requested_token_use=on_behalf_of`)
 * with the system's own scope. The assertion is a token to XiongBao's API for the same person: the one
 * their app sent, while it lasts, or one minted from their stored Microsoft sign-in, which is what
 * lets a routine or a check-in nobody is watching reach the system as them. Either way the system
 * sees the real person, with only their access.
 *
 * WHY THE TOKEN ENDPOINT DIRECTLY AND NOT MSAL. MSAL Node keeps its own token cache and never hands
 * a refresh token back, so a rotated one could not be stored back into Better Auth's encrypted row,
 * where the sign-in that minted it keeps it. The two grants are each one form post, written below as
 * Microsoft documents them.
 */

/** Microsoft's global cloud, where every directory's keys and token endpoint live. */
const AUTHORITY = "https://login.microsoftonline.com";

/** A token this close to expiring is not reused, so no call goes out on one that lapses on the way. */
const REUSE_MARGIN_MS = 5 * 60_000;

/** A token from a person's app is used as the assertion only while it has at least this long left. */
const ASSERTION_MARGIN_MS = 60_000;

const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

type Session = {
  user: {
    id: string;
    email: string;
    name?: string | null;
    image?: string | null;
  };
};

type Minted = { token: string; expiresAt: number; refreshToken?: string };

/** How often a store of held tokens drops the ones that have expired. */
const SWEEP_EVERY_MS = 60_000;

type Held = {
  token: string;
  expiresAt: number;
  /** Of the tokens apps sent, which came later: the higher. */
  nth?: number;
};

/**
 * Tokens held by key until they expire.
 *
 * A plain Map here was only ever overwritten, so it held a row for every person and system the
 * process had seen since it started. Each write now drops the expired ones first, at most once a
 * minute, so what is held is bounded by who used XiongBao within one token's lifetime (60 to 90
 * minutes, as Entra issues them) by design. `now` is the clock, a parameter so the rule can be
 * pinned without waiting an hour.
 */
export function heldTokens(now: () => number = Date.now) {
  const held = new Map<string, Held>();
  let sweptAt = now();
  return {
    get: (key: string): Held | undefined => held.get(key),
    set(key: string, value: Held): void {
      const at = now();
      if (at - sweptAt >= SWEEP_EVERY_MS) {
        sweptAt = at;
        for (const [stale, { expiresAt }] of held)
          if (expiresAt <= at) held.delete(stale);
      }
      held.set(key, value);
    },
    delete: (key: string): boolean => held.delete(key),
    keys: (): IterableIterator<string> => held.keys(),
  };
}

/** `api://hr-api/.default` gives `api://hr-api`: the resource a scope names, and its tokens' audience. */
function resourceOf(scope: string): string {
  const slash = scope.lastIndexOf("/");
  return slash > "api://".length ? scope.slice(0, slash) : scope;
}

/** A bearer token shaped like a JWT, or nothing. Other bearer tokens here are not Entra's to read. */
export function bearerJwt(headers: Headers): string | null {
  const match = headers
    .get("authorization")
    ?.match(/^Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)$/i);
  return match?.[1] ?? null;
}

export function createEntra(options: {
  microsoft: MicrosoftAuthConfig;
  authConfig: AuthConfig;
  auth: ReturnType<typeof createAuth>;
  database: Database;
  isRevoked?: (email: string) => Promise<boolean>;
  /** Only 熊宝 accounts may sign in, and a Microsoft token is not one. */
  accountOnly?: boolean;
}) {
  const { microsoft, authConfig, auth } = options;
  const enterprise = createEnterpriseStore(options.database);
  const tenant = microsoft.tenantId;

  /*
   * Only a deployment that names its directory takes tokens from apps.
   *
   * The issuer is how a token says which directory vouches for the person, and `common`,
   * `organizations` and `consumers` name none, so there would be nothing to check it against. The
   * downstream exchange still works on such a deployment, from each person's stored sign-in.
   */
  const acceptsInbound = !namesNoDirectory(tenant);
  const issuer = `${AUTHORITY}/${tenant}/v2.0`;
  const audiences = [microsoft.clientId, resourceOf(microsoft.apiScope)];
  /** The apps whose tokens are taken, by client id; see `sessionFrom`. */
  const allowedClients = new Set(microsoft.allowedClients);
  const keys = createRemoteJWKSet(
    new URL(`${AUTHORITY}/${tenant}/discovery/v2.0/keys`),
  );

  /*
   * By person and Microsoft id, because one person can have two: somebody who left and came back opens
   * their one account here with both. The directory stops an id, and no token of that one is used then.
   */
  /** The last token an app sent of each, kept so their run's calls can be exchanged on it. */
  const inbound = heldTokens();
  let arrived = 0;
  /** Tokens Entra issued, by scope as well, until shortly before they expire. */
  const issued = heldTokens();
  /** One request to Entra at a time for each of those, so a burst of calls shares one token. */
  const pending = new Map<string, Promise<string>>();
  const keyOf = (userId: string, oid: string, scope = "") =>
    `${userId}\n${oid}\n${scope}`;
  /** Tokens verified here and being signed in with right now; see `vouchesForMicrosoftToken`. */
  const vouched = new Set<string>();

  /*
   * Better Auth's own context, as its token helpers take it. Typed by the helper rather than by this
   * instance: the instance's options are narrower than the general shape the helpers accept, and
   * TypeScript cannot see that one is the other.
   */
  async function context() {
    return (await auth.$context) as unknown as Parameters<
      typeof decryptOAuthToken
    >[1];
  }

  /**
   * The rules every sign-in is held to, asked again on every request a token arrives with.
   *
   * A browser's session is checked once, when it is created, and ended when the person is removed.
   * A token has no session for a removal to end, so the same three questions are asked of each
   * request instead: whether this way in is closed, whether the address's domain is admitted, and whether
   * an admin removed the person.
   */
  async function admits(email: string): Promise<boolean> {
    const verdict = await decideSignInMethod({
      method: "oauth",
      email,
      accountOnly: options.accountOnly === true,
      ssoRequired: async () => (await enterprise.settings()).ssoRequired,
      initialAdminEmails: authConfig.initialAdminEmails,
    });
    if (verdict === "refuse") return false;
    if (!emailDomainAllowed(email, authConfig.allowedEmailDomains))
      return false;
    return !(await options.isRevoked?.(email));
  }

  /**
   * Whether the company's directory has stopped the person with this Microsoft id. The deny list `admits`
   * asks is by address, and the directory may know them by another one than their account here has.
   */
  const stopped = (oid: string, userId: string): Promise<boolean> =>
    auth.directoryStopped("microsoft", oid, userId);

  /** The person a Microsoft account belongs to, looked up by the key Better Auth signs them in by. */
  async function owner(claims: { iss: string; oid: string }) {
    const found = await (await context()).internalAdapter.findAccountOwnerByKey(
      {
        issuer: claims.iss,
        accountId: claims.oid,
      },
    );
    return found?.kind === "owned" ? found.user : null;
  }

  const microsoftAccountsOf = async (userId: string) =>
    (await (await context()).internalAdapter.findAccounts(userId)).filter(
      (account) => account.providerId === "microsoft",
    );

  async function sessionFrom(headers: Headers): Promise<Session | null> {
    const token = acceptsInbound ? bearerJwt(headers) : null;
    if (!token) return null;
    /*
     * Read unverified first, only to see whose it claims to be. A bearer token of some other kind
     * that happens to be a JWT is not Entra's, and never sends this to fetch Microsoft's keys.
     */
    try {
      if (decodeJwt(token).iss !== issuer) return null;
    } catch {
      return null;
    }

    let claims: { iss: string; oid: string; exp: number };
    let client: string;
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: audiences,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "oid", "scp"],
      });
      /*
       * `scp` is what makes it a person's token: the scopes they consented to. An app's own token,
       * from the client credentials grant, carries roles instead and has no person to run as.
       */
      if (typeof payload.oid !== "string" || typeof payload.scp !== "string")
        return null;
      claims = { iss: issuer, oid: payload.oid, exp: payload.exp as number };
      client = typeof payload.azp === "string" ? payload.azp.toLowerCase() : "";
    } catch {
      return null;
    }

    /*
     * And the app it was issued to must be one this company listed.
     *
     * Entra issues a token for XiongBao's API to any app a person or an admin consents to, multi-
     * tenant apps included, so a valid token says who the person is and nothing about whether the
     * app holding it is one this company meant to let act as them. `azp` names that app. It is the
     * v2.0 claim (v1.0 tokens carry `appid` instead), and the issuer pinned above admits v2.0 tokens
     * only, so `azp` is the one to read. Missing is refused like unlisted.
     */
    if (!allowedClients.has(client)) {
      console.warn(
        JSON.stringify({
          type: "entra-token-client-not-allowed",
          note: "A valid Entra token arrived from an app MICROSOFT_OAUTH_ALLOWED_CLIENTS does not list, and was refused.",
          client: client || null,
        }),
      );
      return null;
    }

    let user = await owner(claims);
    if (user) {
      if (!(await admits(user.email))) {
        forget(user.id);
        return null;
      }
      if (await stopped(claims.oid, user.id)) {
        forget(user.id, claims.oid);
        return null;
      }
    } else {
      /*
       * Somebody XiongBao has not seen before, signed in by Better Auth's own Microsoft provider from
       * this token, as the sign-in screen does with the one Entra hands a browser. Everything a
       * sign-in decides is decided there, by the same hooks: SSO, the domain list, the deny list,
       * the user row and its role. A refusal is a request with nobody signed in.
       */
      vouched.add(token);
      let signedIn: Awaited<ReturnType<typeof auth.api.signInSocial>>;
      try {
        signedIn = await auth.api.signInSocial({
          body: { provider: "microsoft", idToken: { token } },
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            type: "entra-token-sign-in-refused",
            note: `A valid Entra token arrived for somebody ${englishName()} has not seen, and signing them in was refused.`,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return null;
      } finally {
        vouched.delete(token);
      }
      /*
       * The sign-in made a session, as a browser's does, and nothing will ever use it: the token
       * stands in for a session on every request it arrives with, and the session's own token was
       * handed to nobody. So it goes now, by its token, rather than one being left behind for every
       * first arrival. Deleted directly by its token. The sign-in itself stays on the trail, as
       * `session.signed_in`.
       */
      if ("token" in signedIn && typeof signedIn.token === "string") {
        await options.database
          .delete(sessions)
          .where(eq(sessions.token, signedIn.token));
      }
      user = await owner(claims);
      if (!user) return null;
    }

    inbound.set(keyOf(user.id, claims.oid), {
      token,
      expiresAt: claims.exp * 1_000,
      nth: ++arrived,
    });
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        image: user.image ?? null,
      },
    };
  }

  /** One token from the directory's token endpoint, or the refusal that says why not. */
  async function requestToken(
    directory: string,
    params: Record<string, string>,
    step: "sign-in" | "on-behalf-of",
  ): Promise<Minted> {
    const response = await fetch(
      `${AUTHORITY}/${encodeURIComponent(directory)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: microsoft.clientId,
          client_secret: microsoft.clientSecret,
          ...params,
        }),
        // The body carries the client secret and somebody's token; a redirect is a refusal.
        redirect: "manual",
        signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
      },
    );
    const body = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
      error_codes?: unknown;
      suberror?: unknown;
    } | null;

    if (!response.ok) {
      const error = typeof body?.error === "string" ? body.error : null;
      const codes = Array.isArray(body?.error_codes) ? body.error_codes : [];
      // The codes reach the operator; the description and its trace ids stay with Microsoft.
      console.warn(
        JSON.stringify({
          type: "entra-token-refused",
          step,
          status: response.status,
          error,
          errorCodes: codes,
          suberror: typeof body?.suberror === "string" ? body.suberror : null,
        }),
      );
      /*
       * Missing consent is answered the same way at both steps, and means a different thing at
       * each. At the on-behalf-of step it is the system's: nobody granted XiongBao access to it. At
       * the sign-in step, the refresh grant for XiongBao's own API, it is XiongBao's API itself, and
       * telling the person an admin never granted access to the system would send that admin to
       * the wrong place.
       */
      const consent =
        codes.includes(65001) || body?.suberror === "consent_required";
      const reason: EntraRefusal = consent
        ? step === "sign-in"
          ? "no-api-consent"
          : "no-consent"
        : step === "sign-in" &&
            (codes.includes(500011) || error === "invalid_resource")
          ? "no-api"
          : error === "invalid_grant" || error === "interaction_required"
            ? "sign-in-expired"
            : "refused";
      throw new EntraTokenRefusedError(
        reason,
        `Microsoft would not issue the token (${response.status}${error ? `, ${error}` : ""}).`,
      );
    }
    if (typeof body?.access_token !== "string" || !body.access_token) {
      throw new EntraTokenRefusedError(
        "refused",
        "Microsoft answered with no token.",
      );
    }
    return {
      token: body.access_token,
      expiresAt:
        Date.now() +
        (typeof body.expires_in === "number" ? body.expires_in : 3_600) * 1_000,
      ...(typeof body.refresh_token === "string" && body.refresh_token
        ? { refreshToken: body.refresh_token }
        : {}),
    };
  }

  /** What Entra issued under this key, unless it is about to lapse. */
  function issuedStill(key: string): Held | undefined {
    const held = issued.get(key);
    return held && held.expiresAt - REUSE_MARGIN_MS > Date.now()
      ? held
      : undefined;
  }

  /** A token from `issued`, or a new one from `mint`, shared by every call that asks meanwhile. */
  async function reused(
    key: string,
    mint: () => Promise<Minted>,
  ): Promise<string> {
    const held = issuedStill(key);
    if (held) return held.token;
    const waiting = pending.get(key);
    if (waiting) return await waiting;
    const minting = mint().then(({ token, expiresAt }) => {
      issued.set(key, { token, expiresAt });
      return token;
    });
    pending.set(key, minting);
    try {
      return await minting;
    } finally {
      pending.delete(key);
    }
  }

  /** The last token an app sent of this person with this Microsoft id, unless it is about to lapse. */
  function sentOf(userId: string, oid: string): Held | undefined {
    const sent = inbound.get(keyOf(userId, oid));
    return sent && sent.expiresAt - ASSERTION_MARGIN_MS > Date.now()
      ? sent
      : undefined;
  }

  /**
   * A token to XiongBao's own API for this person: what the on-behalf-of exchange takes as its
   * assertion.
   *
   * The token their app sent comes first, because that is the token this request arrived on. With
   * none, or one about to lapse, it is minted from their stored Microsoft sign-in with the refresh
   * grant, read and written through Better Auth so the row stays encrypted the way Better Auth wrote
   * it. Entra rotates the refresh token as it goes, and the new one is stored back.
   */
  async function assertionFor(userId: string, oid: string): Promise<string> {
    const sent = sentOf(userId, oid);
    if (sent) return sent.token;

    return await reused(keyOf(userId, oid, microsoft.apiScope), async () => {
      const ctx = await context();
      const account = (await microsoftAccountsOf(userId)).find(
        (row) => row.accountId === oid,
      );
      if (!account?.refreshToken) {
        throw new EntraTokenRefusedError(
          "no-sign-in",
          "This person has no Microsoft sign-in stored.",
        );
      }
      const refreshToken = await decryptOAuthToken(account.refreshToken, ctx);
      const minted = await requestToken(
        tenant,
        {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          scope: microsoft.apiScope,
        },
        "sign-in",
      );
      if (minted.refreshToken && minted.refreshToken !== refreshToken) {
        await ctx.internalAdapter.updateAccount(account.id, {
          refreshToken: await setTokenUtil(minted.refreshToken, ctx),
        });
      }
      return minted;
    });
  }

  /**
   * Which of these Microsoft ids of theirs to call the system as: the one an app last sent a token of that
   * is still good, then one the system's token is here for or on its way, then the one they last signed in
   * with.
   */
  function idToCallAs(
    userId: string,
    scope: string,
    accounts: Awaited<ReturnType<typeof microsoftAccountsOf>>,
  ): string | undefined {
    const sent = ({ accountId }: { accountId: string }) =>
      sentOf(userId, accountId)?.nth ?? 0;
    const latest = accounts.toSorted(
      (a, b) =>
        sent(b) - sent(a) || +new Date(b.updatedAt) - +new Date(a.updatedAt),
    );
    const one =
      latest.find(sent) ??
      latest.find(({ accountId }) => {
        const key = keyOf(userId, accountId, scope);
        return pending.has(key) || issuedStill(key);
      }) ??
      latest.find(({ refreshToken }) => refreshToken);
    return one?.accountId;
  }

  /** Every token held for this person, or for one Microsoft id of theirs: sent by an app, or issued. */
  function forget(userId: string, oid?: string): void {
    const theirs = oid ? keyOf(userId, oid) : `${userId}\n`;
    for (const held of [inbound, issued])
      for (const key of held.keys())
        if (key.startsWith(theirs)) held.delete(key);
  }

  async function tokenFor(userId: string, scope: string): Promise<string> {
    /*
     * The rules every sign-in is held to, asked again before any token goes out, held or new.
     *
     * A request arriving with a token is asked them in `sessionFrom`, but a routine or a check-in
     * arrives with none: it runs as its owner, and nothing on that path asks whether an admin has
     * since removed them. Without this, somebody removed kept reaching the system as themselves,
     * on a token held here until it expired and then on fresh ones minted from their stored sign-in,
     * for as long as Entra still honoured it. Removal in XiongBao has to mean XiongBao stops acting as
     * them, whatever Entra thinks of the person.
     */
    const { internalAdapter } = await context();
    const person = await internalAdapter.findUserById(userId);
    const theirs = await microsoftAccountsOf(userId);
    const out = await Promise.all(
      theirs.map((account) => stopped(account.accountId, userId)),
    );
    const usable = theirs.filter((_, at) => !out[at]);
    const allStopped = theirs.length > 0 && usable.length === 0;
    if (!person || !(await admits(person.email)) || allStopped) {
      forget(userId);
      throw new EntraTokenRefusedError(
        "not-admitted",
        `This person may no longer use ${englishName()}.`,
      );
    }
    const oid = idToCallAs(userId, scope, usable);
    if (!oid) {
      throw new EntraTokenRefusedError(
        "no-sign-in",
        "This person has no Microsoft sign-in stored.",
      );
    }
    return await reused(keyOf(userId, oid, scope), async () => {
      const assertion = await assertionFor(userId, oid);
      /*
       * At the person's own directory, which the assertion names. On a deployment that names its
       * directory that is the same one; on a multi-tenant one it is the person's, where the system's
       * consent was granted.
       */
      const { tid } = decodeJwt(assertion);
      return await requestToken(
        typeof tid === "string" && tid ? tid : tenant,
        {
          grant_type: JWT_BEARER,
          assertion,
          scope,
          requested_token_use: "on_behalf_of",
        },
        "on-behalf-of",
      );
    });
  }

  return {
    sessionFrom,
    tokenFor,
    vouches: (token: string) => vouched.has(token),
  };
}

/**
 * The deployment's sign-in, answering a request that carries a person's Entra token as that person.
 *
 * Only `getSession` changes, and only when the token checks out: every other request, and every
 * other route Better Auth serves, is exactly what it was.
 */
export function withEntraBearer(
  auth: AuthService,
  entra: Pick<ReturnType<typeof createEntra>, "sessionFrom">,
): AuthService {
  return {
    handler: (request) => auth.handler(request),
    api: {
      getSession: async (input) =>
        (await entra.sessionFrom(input.headers)) ??
        (await auth.api.getSession(input)),
    },
  };
}
