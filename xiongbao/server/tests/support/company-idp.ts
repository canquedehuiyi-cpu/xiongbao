import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

/** What an identity provider says about whoever is signing in: its own ID token claims. */
export type Claims = { sub: string } & Record<string, unknown>;

/**
 * A company's OpenID Connect provider, answered from `fetch` rather than a network.
 *
 * Real where it matters to the sign-in: a discovery document, a key set, and ID tokens signed with the
 * key in it. Nobody signs in at it: a test names who arrived with `arrives` and follows the redirect
 * back with the code it answers.
 */
export async function createCompanyIdp(
  origin: string,
  options: {
    /** What its ID tokens say of who issued them. Its own origin, unless it is Microsoft. */
    issuer?: string;
    /** Where it answers for tokens; the first is the one it advertises. */
    tokenPaths?: string[];
  } = {},
) {
  const issuer = options.issuer ?? origin;
  const tokenPaths = options.tokenPaths ?? ["/token"];
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const kid = randomUUID();
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid,
    alg: "RS256",
    use: "sig",
  };
  const arrivals = new Map<
    string,
    { claims: Claims; signed: Claims; clientId: string; nonce?: string }
  >();
  const issued = new Map<string, Claims>();

  const accessToken = (claims: Claims) => {
    const token = randomUUID();
    issued.set(token, claims);
    return token;
  };

  const idToken = (claims: Claims, clientId: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  return {
    origin,
    issuer,
    idToken,
    /** One it gave out for this person, to whichever application they were using. */
    accessToken,
    /**
     * Somebody has just signed in at this provider: the code it sends their browser back with.
     *
     * `authorizeUrl` is where this server sent them. A provider puts the `nonce` in it into the ID
     * token, and a sign-in that asked for one refuses a token without it. `signed` is what the ID
     * token says, where that is not what the userinfo endpoint does.
     */
    arrives(claims: Claims, authorizeUrl: string, signed = claims): string {
      const code = randomUUID();
      const asked = new URL(authorizeUrl).searchParams;
      arrivals.set(code, {
        claims,
        signed,
        clientId: asked.get("client_id") ?? "client",
        nonce: asked.get("nonce") ?? undefined,
      });
      return code;
    },
    /** The provider's answer to a request this server makes, or undefined for somebody else's host. */
    async answer(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (url.origin !== origin) return undefined;
      const path = url.pathname;
      if (path.endsWith("/.well-known/openid-configuration"))
        return Response.json({
          issuer,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}${tokenPaths[0]}`,
          jwks_uri: `${origin}/jwks`,
          userinfo_endpoint: `${origin}/userinfo`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      if (path === "/jwks") return Response.json({ keys: [jwk] });
      if (tokenPaths.includes(path)) {
        const code =
          new URLSearchParams(await request.text()).get("code") ?? "";
        const arrival = arrivals.get(code);
        if (!arrival)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        arrivals.delete(code);
        return Response.json({
          access_token: accessToken(arrival.claims),
          token_type: "Bearer",
          expires_in: 300,
          scope: "openid email profile",
          id_token: await idToken(
            arrival.nonce
              ? { ...arrival.signed, nonce: arrival.nonce }
              : arrival.signed,
            arrival.clientId,
          ),
        });
      }
      if (path === "/userinfo") {
        const token = request.headers
          .get("authorization")
          ?.replace(/^Bearer /, "");
        const claims = issued.get(token ?? "");
        return claims
          ? Response.json(claims)
          : new Response("no", { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
  };
}

export type CompanyIdp = Awaited<ReturnType<typeof createCompanyIdp>>;

/** Send this process's requests for these hosts to them, and every other to the network as before. */
export function answerFetchFor(
  ...answerers: { answer(request: Request): Promise<Response | undefined> }[]
): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (/^https?:/.test(url)) {
      const request = new Request(input, init);
      for (const answerer of answerers) {
        const answer = await answerer.answer(request.clone());
        if (answer) return answer;
      }
    }
    return real(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

/**
 * GitHub, as far as a sign-in asks it: a code for a token, then the profile and its addresses. The
 * address is one GitHub has verified, which is the strongest thing it can say about somebody.
 */
export function createGithub() {
  const arrivals = new Map<string, Claims>();
  const issued = new Map<string, Claims>();
  return {
    arrives(claims: Claims, _authorizeUrl: string): string {
      const code = randomUUID();
      arrivals.set(code, claims);
      return code;
    },
    async answer(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (url.host === "github.com") {
        const code =
          new URLSearchParams(await request.text()).get("code") ?? "";
        const claims = arrivals.get(code);
        if (!claims) return Response.json({ error: "bad_verification_code" });
        const accessToken = randomUUID();
        issued.set(accessToken, claims);
        return Response.json({
          access_token: accessToken,
          token_type: "bearer",
          scope: "read:user,user:email",
        });
      }
      if (url.host !== "api.github.com") return undefined;
      const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
      const claims = issued.get(token);
      if (!claims) return new Response("no", { status: 401 });
      if (url.pathname === "/user/emails")
        return Response.json([
          { email: claims.email, primary: true, verified: true },
        ]);
      return Response.json({
        id: claims.sub,
        login: "newcomer",
        name: claims.name,
        email: claims.email,
      });
    },
  };
}
