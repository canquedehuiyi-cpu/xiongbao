import type { ComputerGateway } from "../computer/gateway";
import {
  type AppGrant,
  type AppSocketData,
  createForwarder,
  type SocketUpgrade,
} from "./forward";
import { SECURITY_HEADERS, serveStatic } from "./static";
import {
  bornOf,
  type ContentGrant,
  hostCodeOf,
  issuePathToken,
  issueSessionToken,
  OPEN_TOKEN_TTL_MS,
  readExpiredPathToken,
  readOpenToken,
  readPathToken,
  readSessionToken,
  renewedWithinCap,
} from "./token";

/**
 * The content server: the origin an employee's web pages are shown from.
 *
 * It is a separate origin on purpose (another port, or a subdomain of its own), so a page written by
 * an employee never runs as the application. What it checks, in order of how much each is trusted:
 *
 * - ONE COOKIE, `xb_content`. Browsers do not keep cookies apart by port, so on a shared host the
 *   application's own session cookie arrives here too. It is never read, never forwarded and never
 *   answered with; a request that carries only other cookies is a request with no credential.
 * - EVERY CREDENTIAL IS A SIGNED GRANT (token.ts), and each kind has its own label so none can be
 *   passed off as another: the link a person clicks (`/__open/<token>`, thirty minutes, becomes the
 *   cookie), the cookie (`content-session`, the only thing read from `xb_content`) and the token in
 *   a page's own path (`/u/<token>/...`, `content-path`, the only thing read there). The path token
 *   is visible in the address bar and the history; were it also a cookie, copying it would renew it.
 * - THE PATH TOKEN EXISTS BECAUSE OF THE SANDBOX. Every page is served inside a sandbox with no
 *   `allow-same-origin` (static.ts), so its own stylesheets and images are fetched without the
 *   cookie. They load through the `/u/<token>/` folder the page was redirected to.
 * - RENEWAL IS CAPPED. A grant carries the time it was first issued; renewals keep an active session
 *   going but stop `MAX_SESSION_AGE_MS` (twelve hours) after that, whatever the clock of use.
 * - NOTHING IS KEPT HERE, BUT NOTHING IS TRUSTED FOR LONG. Every request, by cookie or by path
 *   token, asks `stillAllowed` (still a member, still the employee, still a card that person sees).
 *   The answer, allowed or refused, is remembered for a minute by what the grant says (never by the
 *   token text), and concurrent askers share one lookup. So somebody removed from a conversation
 *   loses access within about a minute, and a page's many files cost one lookup, not one each. A
 *   "no" is a 404 and the cookie is cleared.
 * - AN EXPIRED PAGE CAN BE CONTINUED. A page's path token lasts thirty minutes and cannot be
 *   renewed in place. A document navigation to an expired path token, made with a valid cookie for
 *   the very same target, is sent on to a fresh path token, so reloading an old tab works.
 * - IN DOMAIN MODE THE HOST IS PART OF THE GRANT. The subdomain must be the one the grant's target
 *   hashes to (`hostCodeOf`), so a token for one site is useless on another's subdomain, and the
 *   cookie (host-only, no Domain) is not sent to any other subdomain at all.
 */

/** The only cookie this server reads or writes. */
export const CONTENT_COOKIE = "xb_content";

/** A cookie is reissued when less than this is left. */
const RENEW_BELOW_MS = OPEN_TOKEN_TTL_MS / 2;

/** How long an answer of `stillAllowed` is reused, and how many are kept. */
export const ALLOWED_CACHE_MS = 60_000;
const ALLOWED_CACHE_MAX = 1000;

export type ContentServerDeps = {
  /** The deployment's encryption key (`config.keyEncryptionKey`): what every token is signed with. */
  key: string;
  gateway: Pick<ComputerGateway, "serveFile"> &
    Partial<Pick<ComputerGateway, "forwardHttp" | "forwardSocket">>;
  /**
   * Whether this grant may still be used: the person is still a member, the employee still exists,
   * the card is still visible to them. Asked on every request; this server reuses an answer for
   * {@link ALLOWED_CACHE_MS}.
   */
  stillAllowed(grant: ContentGrant): Promise<boolean>;
  /** The content domain, in domain mode: pages are served from `<code>.<domain>`. Absent: port mode. */
  domain?: string;
  /** The clock, for tests. Epoch milliseconds. */
  now?: () => number;
  /** How often an open program socket asks `stillAllowed` again (default one minute); for tests. */
  socketRecheckMs?: number;
};

/** What a program's socket carries once accepted, and the handlers a listener needs to serve it. */
export type ContentSockets = {
  isSocket(data: unknown): data is AppSocketData;
  open(ws: import("bun").ServerWebSocket<AppSocketData>): void;
  message(
    ws: import("bun").ServerWebSocket<AppSocketData>,
    raw: string | Buffer,
  ): void;
  close(
    ws: import("bun").ServerWebSocket<AppSocketData>,
    code: number,
    reason: string,
  ): void;
};

export type { AppSocketData, SocketUpgrade };

const plain = (status: number, body: string | null, extra?: HeadersInit) =>
  new Response(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      ...(extra as Record<string, string> | undefined),
    },
  });

const notFound = (method: string) =>
  plain(404, method === "HEAD" ? null : "Not found");

/** The host a request was addressed to, lowercased and without port or trailing dot; null if unreadable. */
function hostOf(request: Request): string | null {
  try {
    return new URL(request.url).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
}

/** The values of every `xb_content` cookie of the request, and of no other cookie. */
export function contentCookies(request: Request): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const found: string[] = [];
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== CONTENT_COOKIE) continue;
    found.push(part.slice(at + 1).trim());
  }
  return found;
}

/** The cookie as a `Set-Cookie` value. Host-only (no `Domain`), HttpOnly, and `Secure` over HTTPS. */
function cookieHeader(value: string, maxAgeSeconds: number, secure: boolean) {
  return `${CONTENT_COOKIE}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** How many path levels (the root included) a clearing goes up and down; a deeper path is cut there. */
const CLEAR_PATH_LEVELS = 8;

/** `/`, then each leading part of the path: `/a/b/c` gives `/`, `/a`, `/a/b`, `/a/b/c`. */
function pathPrefixes(pathname: string): string[] {
  const found = ["/"];
  let walked = "";
  for (const part of pathname.split("/").filter((one) => one !== "")) {
    walked = `${walked}/${part}`;
    // A path with `;` or a control character cannot be written into a `Set-Cookie`.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    if (/[;\u0000-\u0020\u007f]/.test(walked)) break;
    found.push(walked);
    if (found.length >= CLEAR_PATH_LEVELS) break;
  }
  return found;
}

/**
 * What clears the content cookie however it was written: host-only, with `Domain` the request's own
 * host, and in domain mode with `Domain` the content domain too (a sibling subdomain's script may have
 * written the cookie for the whole domain, which the browser then sends here). Each spelling is sent
 * for every `Path` that would still match the request, since a cookie written for `/api` is cleared
 * only by a line that names `/api`.
 */
function clearingEverywhere(
  request: Request,
  domain: string | undefined,
  secure: boolean,
): string[] {
  const host = hostOf(request);
  const domains: (string | null)[] = [null];
  if (host !== null) domains.push(host);
  if (domain !== undefined) domains.push(domain);
  const lines: string[] = [];
  for (const path of pathPrefixes(new URL(request.url).pathname)) {
    for (const scope of domains) {
      lines.push(
        `${CONTENT_COOKIE}=; Max-Age=0; Path=${path}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}${scope === null ? "" : `; Domain=${scope}`}`,
      );
    }
  }
  return lines;
}

/** The same response with one more header; a response a handler made may have frozen headers. */
function withHeader(response: Response, name: string, value: string) {
  const headers = new Headers(response.headers);
  headers.append(name, value);
  return new Response(response.body, { status: response.status, headers });
}

function withoutHeader(response: Response, name: string) {
  const headers = new Headers(response.headers);
  headers.delete(name);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Where an app target's root is on this origin: its path when that is a plain absolute one, else `/`.
 * Only a path starting with one `/` is taken; a protocol-relative one (`//host`), a backslash, a control
 * character or anything not starting with a single slash would let a link leave this origin.
 */
export function appLocation(path: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\\\u0000-\u0020\u007f]/.test(path)) return "/";
  return path.startsWith("/") && !path.startsWith("//") ? path : "/";
}

const sameTarget = (a: ContentGrant, b: ContentGrant): boolean =>
  a.person === b.person &&
  a.bot === b.bot &&
  a.seat === b.seat &&
  JSON.stringify(a.target) === JSON.stringify(b.target);

/** What a grant is, for remembering an answer about it: its content, never the token it came in. */
const grantKey = (grant: ContentGrant): string =>
  JSON.stringify([
    grant.person,
    grant.bot,
    grant.seat,
    grant.channel ?? null,
    grant.run ?? null,
    grant.task ?? null,
    grant.target,
    // 断开登录以后，之前打开的和重新登录后打开的，答案不一样。
    bornOf(grant),
  ]);

export function createContentServer(deps: ContentServerDeps): {
  /**
   * Answers one request. A listener that can accept WebSockets passes its `upgrade`, and a socket
   * request to a program is then answered with `undefined` once the upgrade has been taken.
   */
  fetch(request: Request): Promise<Response>;
  fetch(
    request: Request,
    upgrade: SocketUpgrade | undefined,
    /**
     * Called just before a request is forwarded to a program, so the listener can lift its own idle
     * timeout: the computer's forwarder has its own limits (60 s for the first byte, 120 s between
     * chunks), and the listener's default 10 s would cut a slow API or a quiet event stream first.
     */
    forwardingToProgram?: () => void,
  ): Promise<Response | undefined>;
  /** The handlers for the sockets `fetch` upgrades, for the listener's `websocket`. */
  sockets: ContentSockets;
} {
  const now = deps.now ?? Date.now;
  const domain = deps.domain?.toLowerCase();

  /** In domain mode, whether the request's host is the one this grant is served from. */
  const hostFits = (request: Request, grant: ContentGrant): boolean => {
    if (domain === undefined) return true;
    const host = hostOf(request);
    const suffix = `.${domain}`;
    return (
      host?.endsWith(suffix) === true &&
      host.slice(0, -suffix.length) === hostCodeOf(grant)
    );
  };

  const secureFor = (request: Request) =>
    domain !== undefined || new URL(request.url).protocol === "https:";

  const clearing = (request: Request) =>
    cookieHeader("", 0, secureFor(request));

  /*
   * `stillAllowed`, remembered for a minute per grant content, allowed and refused alike, with
   * concurrent askers sharing one lookup. Oldest-first eviction keeps the table bounded. A lookup that
   * fails is not remembered and fails every request waiting on it.
   */
  const remembered = new Map<string, { until: number; value: boolean }>();
  const asking = new Map<string, Promise<boolean>>();
  async function allowed(grant: ContentGrant): Promise<boolean> {
    const key = grantKey(grant);
    const hit = remembered.get(key);
    if (hit && hit.until > now()) return hit.value;
    const pending = asking.get(key);
    if (pending) return pending;
    const lookup = deps
      .stillAllowed(grant)
      .then((value) => {
        remembered.delete(key);
        remembered.set(key, { until: now() + ALLOWED_CACHE_MS, value });
        while (remembered.size > ALLOWED_CACHE_MAX) {
          const oldest = remembered.keys().next().value;
          if (oldest === undefined) break;
          remembered.delete(oldest);
        }
        return value;
      })
      .finally(() => asking.delete(key));
    asking.set(key, lookup);
    return lookup;
  }

  const missingForwarding = () => {
    throw new Error("This deployment cannot forward to programs.");
  };
  const forwarding = createForwarder({
    gateway: {
      forwardHttp: deps.gateway.forwardHttp ?? missingForwarding,
      forwardSocket: deps.gateway.forwardSocket ?? missingForwarding,
    },
    allowed,
    recheck: (grant) => deps.stillAllowed(grant),
    domainMode: domain !== undefined,
    now,
    contentCookie: CONTENT_COOKIE,
    ...(deps.socketRecheckMs !== undefined
      ? { recheckMs: deps.socketRecheckMs }
      : {}),
  });

  /**
   * Serve one request of a grant that has been read from a credential (not yet trusted to be current).
   * `fromCookie` says the grant came from the cookie: only then is it renewed or cleared. `undefined`
   * is a socket that was upgraded.
   */
  async function serveGrant(
    request: Request,
    grant: ContentGrant,
    rel: string,
    fromCookie: boolean,
    upgrade?: SocketUpgrade,
    forwardingToProgram?: () => void,
  ): Promise<Response | undefined> {
    if (!hostFits(request, grant)) return notFound(request.method);
    const refused = () => {
      const gone = notFound(request.method);
      return fromCookie
        ? withHeader(gone, "Set-Cookie", clearing(request))
        : gone;
    };
    if (!(await allowed(grant))) return refused();
    let renewal: string | undefined;
    if (fromCookie && grant.exp - now() < RENEW_BELOW_MS) {
      const next = renewedWithinCap(grant, now());
      if (next === null) return refused();
      renewal = cookieHeader(
        issueSessionToken(next, deps.key),
        Math.max(1, Math.floor((next.exp - now()) / 1000)),
        secureFor(request),
      );
    }
    if (grant.target.kind === "app") {
      // A program is reached by the cookie alone; a path token is only ever made for a folder.
      if (!fromCookie) return notFound(request.method);
      forwardingToProgram?.();
      const answered = await forwarding.forwardToApp(
        { ...grant, target: grant.target } as AppGrant,
        request,
        upgrade,
      );
      return answered && renewal
        ? withHeader(answered, "Set-Cookie", renewal)
        : answered;
    }
    const served = await serveStatic(
      { ...grant, target: grant.target },
      rel,
      deps.gateway,
      request.signal,
      request.method,
    );
    return renewal ? withHeader(served, "Set-Cookie", renewal) : served;
  }

  /**
   * The request's session grant, or null. Only a request with exactly one `xb_content` cookie has one:
   * browsers keep cookies by host and path, not by who wrote them, so a second one is somebody else's
   * (a page on another port of the same host, or a sibling subdomain, writing a cookie of its own to
   * stand in front of the real one), and which of two a browser lists first is not something to rely on.
   * `handle` refuses such a request before anything reads a cookie.
   */
  function sessionOf(request: Request): ContentGrant | null {
    const values = contentCookies(request);
    const only = values.length === 1 ? values[0] : undefined;
    return only === undefined ? null : readSessionToken(only, deps.key, now());
  }

  async function open(request: Request, token: string): Promise<Response> {
    if (request.method !== "GET") {
      return plain(405, null, { Allow: "GET" });
    }
    const grant = readOpenToken(token, deps.key, now());
    if (grant === null || !hostFits(request, grant)) return notFound("GET");
    // Asked at the door too: a link kept for a while is not a standing right.
    if (!(await allowed(grant))) return notFound("GET");
    const next = renewedWithinCap(grant, now());
    if (next === null) return notFound("GET");
    const session = issueSessionToken(next, deps.key);
    const location =
      next.target.kind === "dir"
        ? `/u/${issuePathToken(next, deps.key)}/`
        : appLocation(next.target.path);
    return new Response(null, {
      status: 302,
      headers: {
        ...SECURITY_HEADERS,
        Location: location,
        "Set-Cookie": cookieHeader(
          session,
          Math.max(1, Math.floor((next.exp - now()) / 1000)),
          secureFor(request),
        ),
      },
    });
  }

  /**
   * A page whose path token has run out, reloaded by a browser that still holds the cookie of the
   * same target: sent on to a fresh path token for the same file. Only for a document navigation (a
   * script's or an image's fetch gets a plain 404), only while the cookie grant is itself good and
   * inside its absolute lifetime. The stale token proves which page this was and nothing more.
   */
  async function continuePage(
    request: Request,
    stale: ContentGrant,
    rest: string,
  ): Promise<Response> {
    const dest = request.headers.get("sec-fetch-dest");
    if (
      request.method !== "GET" ||
      (dest !== "document" && dest !== "iframe")
    ) {
      return notFound(request.method);
    }
    const session = sessionOf(request);
    if (
      session === null ||
      !sameTarget(session, stale) ||
      !hostFits(request, session) ||
      !(await allowed(session))
    ) {
      return notFound(request.method);
    }
    const next = renewedWithinCap(session, now());
    if (next === null) return notFound(request.method);
    return new Response(null, {
      status: 302,
      headers: {
        ...SECURITY_HEADERS,
        Location: `/u/${issuePathToken(next, deps.key)}/${rest}`,
      },
    });
  }

  async function handle(
    request: Request,
    upgrade: SocketUpgrade | undefined,
    forwardingToProgram?: () => void,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const { pathname } = url;

    // No worker script of this origin is ever answered, whichever path it is asked for.
    if (request.headers.has("service-worker")) {
      return plain(403, request.method === "HEAD" ? null : "Forbidden");
    }

    if (contentCookies(request).length > 1) {
      const refusal = notFound(request.method);
      for (const line of clearingEverywhere(
        request,
        domain,
        secureFor(request),
      )) {
        refusal.headers.append("Set-Cookie", line);
      }
      return refusal;
    }

    const opening = /^\/__open\/([^/]+)$/.exec(pathname);
    if (opening) return open(request, opening[1] ?? "");
    if (pathname === "/__open" || pathname.startsWith("/__open/")) {
      return notFound(request.method);
    }

    // A page's own files, under the token the page was opened with: it decides, the cookie does not.
    const pathed = /^\/u\/([^/]+)\/(.*)$/s.exec(pathname);
    if (pathed) {
      const grant = readPathToken(pathed[1], deps.key, now());
      if (grant !== null) {
        return serveGrant(request, grant, pathed[2] ?? "", false);
      }
      const stale = readExpiredPathToken(pathed[1], deps.key);
      if (stale !== null) {
        return continuePage(request, stale, `${pathed[2] ?? ""}${url.search}`);
      }
      // Not a path token: for a program, `/u/...` is one of its own routes.
      if (sessionOf(request)?.target.kind !== "app") {
        return notFound(request.method);
      }
    } else if (
      (pathname === "/u" || pathname.startsWith("/u/")) &&
      sessionOf(request)?.target.kind !== "app"
    ) {
      return notFound(request.method);
    }

    /*
     * A program is the cookie's whole target: everything the page asks for (its scripts, styles,
     * fetches and sockets) has to reach it, so none of the folder rule below applies. That rule exists
     * because a folder's files are fetched by pages that are sandboxed, and this is not one.
     */
    const session = sessionOf(request);
    if (session?.target.kind === "app") {
      return serveGrant(
        request,
        session,
        pathname.slice(1),
        true,
        upgrade,
        forwardingToProgram,
      );
    }

    /*
     * Everything else is the browser's current folder, from the one cookie this server knows, and
     * only for a page being opened. A sandboxed page of another tab may still make the browser send
     * this cookie with a script, style or image request; answering those would hand that page the
     * files of whatever the cookie points at (a script include reads cross-origin JavaScript). So only
     * `Sec-Fetch-Dest: document` or `iframe` is answered. A browser too old to send the header is
     * answered for GET and HEAD alone and treated as a navigation: refusing it would break it
     * entirely, and the files of a current page are what it would have been shown anyway.
     */
    const dest = request.headers.get("sec-fetch-dest");
    const navigation =
      dest === null
        ? request.method === "GET" || request.method === "HEAD"
        : dest === "document" || dest === "iframe";
    if (!navigation) return notFound(request.method);
    if (contentCookies(request).length === 0) return notFound(request.method);
    if (session !== null) {
      return serveGrant(request, session, pathname.slice(1), true);
    }
    // A cookie that is expired or forged is cleared rather than kept being sent.
    return withHeader(
      notFound(request.method),
      "Set-Cookie",
      clearing(request),
    );
  }

  return {
    sockets: forwarding.socket,
    async fetch(
      request: Request,
      upgrade?: SocketUpgrade,
      forwardingToProgram?: () => void,
    ) {
      try {
        const answered = await handle(request, upgrade, forwardingToProgram);
        // No answer of this origin, a program's included, may widen where a service worker could be
        // registered.
        return answered?.headers.has("service-worker-allowed")
          ? withoutHeader(answered, "service-worker-allowed")
          : answered;
      } catch {
        // Nothing about why: a fault here is not for the page's visitor to read.
        return plain(502, request.method === "HEAD" ? null : "Unavailable");
      }
    },
  } as ReturnType<typeof createContentServer>;
}
