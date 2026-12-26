import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  challengeFor,
  redeemAuthorizationCode,
  sealConnectState,
} from "../src/plugins/oauth";
import { createPluginRoutes } from "../src/plugins/routes";
import {
  isTenantFramed,
  requireTenant,
  runAsTenant,
} from "../src/tenant/context";

/**
 * `GET /oauth/callback`: the request the vendor sends somebody back on.
 *
 * It has no session by design — whose connection this is comes from the state, not from whatever
 * cookie the browser happens to be carrying. That is what makes the state the only thing standing
 * between a consent screen and a live refresh token in this deployment's vault, and it is why what
 * the state says has to be checked against the deployment as it is when the callback LANDS rather
 * than as it was when the flow started ten minutes earlier.
 *
 * So these tests are mostly about what must not be written: a grant for a state this deployment did
 * not seal, for a state old enough to have expired, or for somebody who no longer has access.
 */

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const CALLBACK = "http://t/api/plugins/oauth/callback";

const FAILED = "https://app.example/connections?connected=failed";

function signedIn(): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id: "user-1",
      email: "person@xiongbao.test",
      role: "user",
    } as never);
    await next();
  };
}

/** What `recordConnection` was asked to write, which is the row this endpoint can create. */
type Recorded = {
  serverId: string;
  userId: string;
  refreshToken: string;
  scope: string;
};

function app(input: {
  recorded: Recorded[];
  /** Whether the person named by the state still has access. Present by default. */
  personHasAccess?: (userId: string, since: number) => Promise<boolean>;
  /** What the vault does with the grant. Records it by default; a test may refuse instead. */
  recordConnection?: (connection: Recorded) => Promise<void>;
  /**
   * What the client read does. Answers a dynamic client by default; a test may throw instead.
   *
   * The callback asks it with no session in hand, so a throw here is the one failure on this route
   * that nothing above it was ever going to catch.
   */
  oauthClientFor?: () => Promise<{ clientId: string; clientSecret: string }>;
  /** The row an address resolves to. No row by default. */
  serverAddress?: (serverId: string) => Promise<unknown>;
  /**
   * 换令牌那一条请求带的外发策略。默认不带：这里的行都是团队行，直连。本人行过检查由集成测试
   * `own-apps-outbound` 覆盖。
   */
  oauthOutboundFor?: (serverId: string) => Promise<object>;
  /**
   * 连接写下之后，以本人身份列出应用的工具。默认什么都不列：真实 store 上的行为由集成测试
   * `plugin-connect-lists-tools` 覆盖。
   */
  discoverToolsOnConnect?: (
    serverId: string,
    userId: string,
  ) => Promise<{ tools: number } | null>;
}) {
  const store = {
    // The brokered read the connect handler makes before anything about the consent flow. This
    // deployment has no brokered rows, so it answers nothing and the flow below is untouched.
    serverAddress: input.serverAddress ?? (async () => undefined),
    oauthClientFor:
      input.oauthClientFor ??
      (async () => ({ clientId: "dyn-1", clientSecret: "" })),
    ensureOAuthClient: async () => ({ clientId: "dyn-1", clientSecret: "" }),
    oauthOutboundFor: input.oauthOutboundFor ?? (async () => ({})),
    recordConnection:
      input.recordConnection ??
      (async (connection: Recorded) => {
        input.recorded.push(connection);
      }),
    discoverToolsOnConnect: input.discoverToolsOnConnect ?? (async () => null),
  };
  const routes = createPluginRoutes(
    store as never,
    signedIn(),
    async () => true,
    {
      publicUrl: "https://xiongbao.example",
      appUrl: "https://app.example",
      encryptionKey: KEY,
      personHasAccess: input.personHasAccess ?? (async () => true),
    },
  );
  return new Hono().route("/api/plugins", routes);
}

/** A vendor that would happily hand over a refresh token, so only our own checks can refuse. */
async function withWillingVendor<T>(
  run: (asked: { params: URLSearchParams }[]) => Promise<T>,
): Promise<T> {
  const asked: { params: URLSearchParams }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    asked.push({ params: new URLSearchParams(String(init?.body)) });
    return new Response(
      JSON.stringify({ refresh_token: "rt-1", scope: "read" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  try {
    return await run(asked);
  } finally {
    globalThis.fetch = realFetch;
  }
}

function callbackUrl(state: string): string {
  return `${CALLBACK}?code=code-1&state=${encodeURIComponent(state)}`;
}

describe("a consent that came back the way it left", () => {
  test("the state minted by connect is the state the callback reads", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });

    const started = await hono.request(
      "http://t/api/plugins/servers/notion/connect",
      { method: "POST" },
    );
    const { authorizationUrl } = (await started.json()) as {
      authorizationUrl: string;
    };
    const authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get("state") ?? "";

    const asked = await withWillingVendor(async (asked) => {
      const response = await hono.request(callbackUrl(state));
      expect(response.headers.get("location")).toBe(
        "https://app.example/connections/notion",
      );
      return asked;
    });

    expect(recorded).toEqual([
      {
        serverId: "notion",
        userId: "user-1",
        refreshToken: "rt-1",
        scope: "read",
      },
    ]);
    /*
     * The verifier survived the round trip, and it survived it INSIDE the state rather than beside
     * it: the code challenge the vendor was shown is the S256 of the verifier the callback redeemed
     * with. That is the property the sealed state has to keep — it is unreadable, not lossy.
     */
    const verifier = asked[0]?.params.get("code_verifier") ?? "";
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    const challenge = authorization.searchParams.get("code_challenge");
    if (challenge === null)
      throw new Error("the authorization URL carried no code challenge");
    expect(challengeFor(verifier)).toBe(challenge);
    // And it was never on the callback URL in a form anybody reading that URL could use.
    expect(state).not.toContain(verifier);
  });
});

/**
 * A consent started from a curated row's `team:<key>` id (G01-E).
 *
 * The sealed state carries the address the person connected with, and the callback has to find the
 * same catalogue entry connect found: the row's `catalogue_key`, not its id. Read off the id,
 * `team:notion` named no entry and the person was sent back with a failure after consenting.
 */
describe("a consent started from a team row id", () => {
  const teamNotion = async (serverId: string) =>
    serverId === "team:notion"
      ? {
          id: "team:notion",
          catalogueKey: "notion",
          title: "Notion",
          url: "https://mcp.notion.com/mcp",
          authScheme: null,
        }
      : undefined;

  test("connect and callback agree on the entry, and the connection is recorded", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded, serverAddress: teamNotion });

    const started = await hono.request(
      "http://t/api/plugins/servers/team%3Anotion/connect",
      { method: "POST" },
    );
    expect(started.status).toBe(200);
    const { authorizationUrl } = (await started.json()) as {
      authorizationUrl: string;
    };
    const state = new URL(authorizationUrl).searchParams.get("state") ?? "";

    await withWillingVendor(async () => {
      const response = await hono.request(callbackUrl(state));
      expect(response.headers.get("location")).toBe(
        "https://app.example/connections/team%3Anotion",
      );
    });
    expect(recorded).toEqual([
      {
        serverId: "team:notion",
        userId: "user-1",
        refreshToken: "rt-1",
        scope: "read",
      },
    ]);
  });

  test("a state sealed with the team id is redeemed, not refused", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded, serverAddress: teamNotion });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "team:notion", verifier: "v-1" },
      KEY,
    );

    const requests = await withWillingVendor(async (requests) => {
      const response = await hono.request(callbackUrl(state));
      expect(response.headers.get("location")).not.toBe(FAILED);
      return requests;
    });
    expect(requests.length).toBe(1);
    expect(recorded.map((connection) => connection.serverId)).toEqual([
      "team:notion",
    ]);
  });
});

describe("a consent that outlived the person's access", () => {
  /*
   * THE HOLE THIS CLOSES. Removing somebody deny-lists their address, deletes their sessions and
   * retires the credentials they had already granted — and none of that reaches a consent already in
   * flight at the vendor, because a state is good for ten minutes and the callback has no session to
   * check. Completed, that consent used to write a fresh, live refresh token belonging to somebody
   * who no longer has access, which nothing downstream would ever revoke because nothing knew it
   * existed.
   */
  test("writes nothing, and does not even ask the vendor", async () => {
    const recorded: Recorded[] = [];
    const asked: [string, number][] = [];
    const hono = app({
      recorded,
      personHasAccess: async (userId, since) => {
        asked.push([userId, since]);
        return false;
      },
    });
    // Asked since when it started: they may have been taken out and let back in on the way.
    const startedAt = Date.now() - 60_000;
    const state = await sealConnectState(
      { userId: "removed-user", serverId: "notion", verifier: "v-1" },
      KEY,
      startedAt,
    );

    const requests = await withWillingVendor(async (requests) => {
      const response = await hono.request(callbackUrl(state));
      expect(response.headers.get("location")).toBe(FAILED);
      return requests;
    });

    expect(recorded).toEqual([]);
    expect(asked).toEqual([["removed-user", startedAt]]);
    // Refused before the code was redeemed, so the deployment never even holds the token it would
    // have had to throw away.
    expect(requests).toEqual([]);
  });

  test("a user id that names nobody is the same refusal", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded, personHasAccess: async () => false });
    const state = await sealConnectState(
      { userId: "never-existed", serverId: "notion", verifier: "v-1" },
      KEY,
    );

    await withWillingVendor(async () => {
      const response = await hono.request(callbackUrl(state));
      expect(response.headers.get("location")).toBe(FAILED);
    });
    expect(recorded).toEqual([]);
  });
});

describe("whose frame the callback writes in (G01)", () => {
  /*
   * The callback has no session, so no guard opens a tenant frame for it. Without one every read and
   * write ran as the legacy `system` tenant, which filed a person's refresh token where every tenant
   * can read it. The sealed state's person is the only trusted claim on this route, so every store
   * call runs as them — and arriving in somebody else's frame decides nothing.
   */
  test("the access check, the client read and the grant all run as the state's person", async () => {
    const frames: string[] = [];
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      personHasAccess: async (userId) => {
        frames.push(`access:${userId}:${requireTenant()}`);
        return true;
      },
      oauthClientFor: async () => {
        frames.push(`client:${requireTenant()}`);
        return { clientId: "dyn-1", clientSecret: "" };
      },
      oauthOutboundFor: async () => {
        frames.push(`outbound:${requireTenant()}`);
        return {};
      },
      recordConnection: async (connection) => {
        frames.push(`record:${connection.userId}:${requireTenant()}`);
        recorded.push(connection);
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );

    await withWillingVendor(async () => {
      const response = await runAsTenant("user-2", () =>
        hono.request(callbackUrl(state)),
      );
      expect(response.headers.get("location")).toBe(
        "https://app.example/connections/notion",
      );
    });
    expect(frames).toEqual([
      "access:user-1:user-1",
      "client:user-1",
      "outbound:user-1",
      "record:user-1:user-1",
    ]);
    expect(recorded.map((connection) => connection.userId)).toEqual(["user-1"]);
  });

  test("a state naming nobody's tenant is refused before anything is read, asked or written", async () => {
    for (const userId of ["system", "platform"]) {
      const recorded: Recorded[] = [];
      const touched: string[] = [];
      const hono = app({
        recorded,
        personHasAccess: async () => {
          touched.push(`access:${isTenantFramed()}`);
          return true;
        },
        oauthClientFor: async () => {
          touched.push("client");
          return { clientId: "dyn-1", clientSecret: "" };
        },
      });
      const state = await sealConnectState(
        { userId, serverId: "notion", verifier: "v-1" },
        KEY,
      );
      const requests = await withWillingVendor(async (requests) => {
        const response = await hono.request(callbackUrl(state));
        expect(response.headers.get("location")).toBe(FAILED);
        return requests;
      });
      expect(touched).toEqual([]);
      expect(recorded).toEqual([]);
      expect(requests).toEqual([]);
    }
  });
});

describe("a consent this deployment did not start", () => {
  test("a state altered on the way back is refused, and nothing is written", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });
    const sealed = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const at = Math.floor(sealed.length / 2);
    const tampered = `${sealed.slice(0, at)}${sealed[at] === "A" ? "B" : "A"}${sealed.slice(at + 1)}`;

    await withWillingVendor(async () => {
      const response = await hono.request(callbackUrl(tampered));
      expect(response.headers.get("location")).toBe(FAILED);
    });
    expect(recorded).toEqual([]);
  });

  test("a state left in a tab too long is refused, and nothing is written", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });
    // Sealed as if the flow had started half an hour ago: the expiry rides inside the state, so this
    // is the same value the browser would still be holding.
    const stale = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
      Date.now() - 30 * 60_000,
    );

    await withWillingVendor(async () => {
      const response = await hono.request(callbackUrl(stale));
      expect(response.headers.get("location")).toBe(FAILED);
    });
    expect(recorded).toEqual([]);
  });
});

/**
 * The vendor answered the consent screen and then could not be reached for the redemption.
 *
 * Every other refusal here is one of our own checks saying no before the network is touched, which
 * is why nothing caught this: the vendor in these tests is either willing or never asked. A vendor
 * that is reachable enough to send somebody back and unreachable a moment later is the ordinary
 * shape of an outage, and it lands on somebody who has just consented.
 */
describe("a vendor that could not be reached for the redemption", () => {
  async function sealed(): Promise<string> {
    return await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
  }

  /**
   * The signal is inspected rather than ignored, which is the difference between proving the catch
   * runs and proving it runs on the failure it was written for. A real timeout rejects because the
   * request was already on the wire when `AbortSignal.timeout` fired, so a stub that never looked at
   * `init.signal` would pass just as happily against code that had forgotten to pass one.
   *
   * What is still not exercised is the fifteen seconds themselves: the deadline is a literal in the
   * source, and waiting it out is not a test anybody would run. The signal being present and unfired
   * at the moment of the call is the part that can be checked here.
   */
  async function withUnreachableVendor(
    reject: () => never,
    run: () => Promise<void>,
    seen?: { signals: (AbortSignal | undefined)[] },
  ): Promise<void> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen?.signals.push(init?.signal ?? undefined);
      return reject();
    }) as unknown as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test("a connection failure ends at Settings, not on a 500", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });
    const state = await sealed();

    await withUnreachableVendor(
      () => {
        throw new TypeError(
          "Unable to connect. Is the computer able to access the url?",
        );
      },
      async () => {
        const response = await hono.request(callbackUrl(state));
        // Both halves of the promise the handler makes, and the status is the half that was broken:
        // a throw out of the redemption left Hono answering 500 with no Location at all.
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(FAILED);
      },
    );
    expect(recorded).toEqual([]);
  });

  test("a token endpoint that never answers ends the same way", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });
    const state = await sealed();
    const seen = { signals: [] as (AbortSignal | undefined)[] };

    await withUnreachableVendor(
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      async () => {
        const response = await hono.request(callbackUrl(state));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(FAILED);
      },
      seen,
    );

    // The deadline was armed and had not fired when the request went out, which is what makes this
    // a timeout rather than a rejection that happened to arrive first.
    expect(seen.signals[0]).toBeInstanceOf(AbortSignal);
    expect(seen.signals[0]?.aborted).toBe(false);
    expect(recorded).toEqual([]);
  });

  /**
   * Quiet to the person, not quiet to the deployment.
   *
   * The redirect above is deliberately the same one every other refusal produces, which is what
   * makes this test necessary: from the outside a vendor that is down and a vendor that said no are
   * now indistinguishable, so the only place the difference survives is the log. Before the refusal
   * was caught at all, the framework's own handler printed it on the way to a 500; catching it
   * without putting a line back would have paid for the redirect with the outage nobody can see.
   */
  test("the deployment is told, even though the person is only sent back", async () => {
    const recorded: Recorded[] = [];
    const hono = app({ recorded });
    const state = await sealed();
    const said: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    };

    try {
      await withUnreachableVendor(
        () => {
          throw new TypeError("Unable to connect.");
        },
        async () => {
          const response = await hono.request(callbackUrl(state));
          expect(response.status).toBe(302);
          expect(response.headers.get("location")).toBe(FAILED);
        },
      );
    } finally {
      console.error = realError;
    }

    const line = said.find((said) =>
      said.includes("oauth-token-endpoint-unreachable"),
    );
    expect(line).toBeDefined();
    // Which vendor, so an operator reading this knows where to look, and the cause.
    expect(line).toContain("mcp.notion.com");
    expect(line).toContain("Unable to connect.");
    expect(recorded).toEqual([]);
  });
});

/**
 * The last thing that can fail, and the one the redemption fix did not reach.
 *
 * Everything before this point answers a failure with the same redirect. Writing the grant did not:
 * a vault that will not take it threw past the handler, and the person who had just consented got
 * the same bare 500 that an unreachable vendor used to give them. It is the identical shape one step
 * later, so it gets the identical answer.
 */
describe("a grant the vault would not take", () => {
  test("a refused write ends at Settings, and no half-connection is claimed", async () => {
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      recordConnection: async () => {
        throw new Error("could not reach the database");
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const said: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    };

    try {
      await withWillingVendor(async () => {
        const response = await hono.request(callbackUrl(state));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(FAILED);
      });
    } finally {
      console.error = realError;
    }

    expect(recorded).toEqual([]);
    // Told, for the same reason the unreachable vendor is: this one is the deployment's own fault,
    // and the person is being handed the sentence that says nothing about which.
    expect(
      said.find((line) => line.includes("oauth-connection-not-recorded")),
    ).toBeDefined();
  });
});

/**
 * A pinned endpoint that is not an address.
 *
 * `fetch` refuses a malformed URL by throwing the same kind of error a refused connection does, so
 * the catch that made the vendor's outage quiet would make this quiet in exactly the same words.
 * The person still gets the ordinary refusal, because there is nothing else to give them, but the
 * log has to say which of the two it was: one is somebody else's outage and the other is this
 * deployment's own catalogue, and only one of them is worth waking up for.
 */
describe("a token endpoint that is not a usable address", () => {
  test("is refused like any other, and named as ours in the log", async () => {
    const said: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    };

    try {
      expect(
        await redeemAuthorizationCode({
          tokenUrl: "not a url",
          clientId: "dyn-1",
          clientSecret: "",
          code: "code-1",
          redirectUri: "https://xiongbao.example/api/plugins/oauth/callback",
          verifier: "v-1",
        }),
      ).toBeNull();
    } finally {
      console.error = realError;
    }

    expect(
      said.find((line) => line.includes("oauth-token-endpoint-unusable")),
    ).toBeDefined();
    expect(
      said.find((line) => line.includes("oauth-token-endpoint-unreachable")),
    ).toBeUndefined();
  });
});

/**
 * A check on this route that raised instead of answering.
 *
 * CRITERION. Every way out of `GET /oauth/callback` is a redirect. There is no request to this
 * endpoint that ends without a `Location`.
 *
 * REASON. The route's own header says every failure ends the same way — back at Settings with a
 * word about what happened, and nothing written — and it was true of every failure the handler
 * ASKED for and of none of the failures its questions could raise. `personHasAccess` reaches the
 * people store and `oauthClientFor` reaches the vault, and either throwing put the person who had
 * just consented at another company on a bodyless 500 with no `Location` at all: no page, no
 * notice, nothing to press, and a browser left on this API's origin, which locally serves no pages
 * whatsoever. It is the exact answer this route was written to make impossible, and
 * `redeemAuthorizationCode`'s own guard against the same thing names it in as many words.
 */
describe("a callback whose own checks failed", () => {
  test("an access check that raised still ends at Settings", async () => {
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      personHasAccess: async () => {
        throw new Error("could not reach the people store");
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const said: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    };

    try {
      await withWillingVendor(async (asked) => {
        const response = await hono.request(callbackUrl(state));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(FAILED);
        // Refused before the code was redeemed, exactly as a deny-listed person is: a check that
        // could not be made is not a check that passed.
        expect(asked).toEqual([]);
      });
    } finally {
      console.error = realError;
    }

    expect(recorded).toEqual([]);
    // Told, for the reason the refused vault write is told: this one is the deployment's own fault
    // and the person is being handed a sentence that deliberately says nothing about which.
    expect(
      said.find((line) => line.includes("oauth-callback-failed")),
    ).toBeDefined();
  });

  test("a vault that would not answer for the client ends the same way", async () => {
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      oauthClientFor: async () => {
        throw new Error("could not reach the vault");
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const realError = console.error;
    console.error = () => {};

    try {
      await withWillingVendor(async () => {
        const response = await hono.request(callbackUrl(state));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(FAILED);
      });
    } finally {
      console.error = realError;
    }

    expect(recorded).toEqual([]);
  });
});

/**
 * 连接写下之后，以刚连接的这个人的身份问应用有哪些工具。
 *
 * 只能按个人凭据列出工具的应用，添加时谁都还没连接，所以一个工具也没有；连接回调是第一个有人
 * 可以代表的时刻。问的结果不影响连接本身：连接已经写下，列工具失败只记日志。
 */
describe("listing the app's tools as the person who just connected", () => {
  test("asks once, after the connection is recorded, as the state's person", async () => {
    const order: string[] = [];
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      recordConnection: async (connection) => {
        order.push(`record:${requireTenant()}`);
        recorded.push(connection);
      },
      discoverToolsOnConnect: async (serverId, userId) => {
        order.push(`discover:${serverId}:${userId}:${requireTenant()}`);
        return { tools: 2 };
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );

    await withWillingVendor(async () => {
      const response = await runAsTenant("user-2", () =>
        hono.request(callbackUrl(state)),
      );
      expect(response.headers.get("location")).toBe(
        "https://app.example/connections/notion",
      );
    });
    expect(order).toEqual(["record:user-1", "discover:notion:user-1:user-1"]);
  });

  test("a listing that throws leaves the recorded connection a success, and is logged", async () => {
    const recorded: Recorded[] = [];
    const hono = app({
      recorded,
      discoverToolsOnConnect: async () => {
        throw new Error("the vendor would not list");
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const said: string[] = [];
    const realError = console.error;
    console.error = (line: unknown) => {
      said.push(String(line));
    };
    try {
      await withWillingVendor(async () => {
        const response = await hono.request(callbackUrl(state));
        expect(response.headers.get("location")).toBe(
          "https://app.example/connections/notion",
        );
      });
    } finally {
      console.error = realError;
    }
    expect(recorded.map((connection) => connection.userId)).toEqual(["user-1"]);
    expect(
      said.find((line) => line.includes("oauth-connection-tools-not-listed")),
    ).toBeDefined();
  });

  test("a connection that could not be recorded lists nothing", async () => {
    const asked: string[] = [];
    const hono = app({
      recorded: [],
      recordConnection: async () => {
        throw new Error("the vault would not take it");
      },
      discoverToolsOnConnect: async (serverId) => {
        asked.push(serverId);
        return null;
      },
    });
    const state = await sealConnectState(
      { userId: "user-1", serverId: "notion", verifier: "v-1" },
      KEY,
    );
    const realError = console.error;
    console.error = () => {};
    try {
      await withWillingVendor(async () => {
        const response = await hono.request(callbackUrl(state));
        expect(response.headers.get("location")).toBe(FAILED);
      });
    } finally {
      console.error = realError;
    }
    expect(asked).toEqual([]);
  });
});
