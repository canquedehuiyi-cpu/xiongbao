import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { type AppVariables, createRequireUser } from "../src/auth/guards";
import { loadConfig } from "../src/config";
import {
  CONSENT_DUE_CODE,
  CONSENT_DUE_MESSAGE,
  configureConsentGate,
} from "../src/legal/gate";
import { ADMIN_ENDS_WORK, ENDS_WORK, STILL_WAITS } from "./support/ends-work";
import { testEnvironment } from "./support/environment";

const config = loadConfig({
  ...testEnvironment(),
});

const noSessionAuth = {
  handler: () => new Response(null, { status: 204 }),
  api: {
    getSession: async () => null,
  },
};

function authenticatedAs(
  userId: string,
  email = "member@xiongbao.test",
  name = "XiongBao Member",
  image = "https://example.test/member.png",
) {
  return {
    handler: () => new Response(null, { status: 204 }),
    api: {
      getSession: async () => ({ user: { id: userId, email, name, image } }),
    },
  };
}

describe("server authorization", () => {
  test("returns 401 when a protected route has no session", async () => {
    const app = createApp(config, noSessionAuth, {
      rolesForUser: async () => [],
    });

    const response = await app.request("http://xiongbao.local/api/me");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Authentication required.",
    });
  });

  test("denies a signed-in user from an administrator route", async () => {
    const app = createApp(config, authenticatedAs("member"), {
      rolesForUser: async () => ["user"],
    });

    const response = await app.request(
      "http://xiongbao.local/api/admin/status",
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Only an admin can do this.",
    });
  });

  test("returns the authenticated user actor", async () => {
    const app = createApp(config, authenticatedAs("member"), {
      rolesForUser: async () => ["user"],
    });

    const response = await app.request("http://xiongbao.local/api/me");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      user: {
        id: "member",
        email: "member@xiongbao.test",
        name: "XiongBao Member",
        image: "https://example.test/member.png",
        role: "user",
        // No store was passed, so this deployment tracks no onboarding and the app gates nobody.
        onboarding: null,
        // Nothing is published here, so there is nothing to agree to.
        legalConsentDue: false,
      },
      // The release the server runs rides beside the person; this test config sets none.
      version: null,
    });
  });

  test("allows an administrator to reach an administrator route", async () => {
    const app = createApp(config, authenticatedAs("admin"), {
      rolesForUser: async () => ["admin"],
    });

    const response = await app.request(
      "http://xiongbao.local/api/admin/status",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });
});

describe("before the terms in force are agreed to", () => {
  afterEach(() => configureConsentGate(undefined));

  /** A route for everything behind the guard, saying which of them a request got through to. */
  function guarded(userId: string) {
    const reached: string[] = [];
    const bodies: string[] = [];
    const app = new Hono<{ Variables: AppVariables }>();
    app.use(
      "*",
      createRequireUser(authenticatedAs(userId), {
        rolesForUser: async () => ["user"],
      }),
    );
    app.all("*", async (context) => {
      reached.push(`${context.req.method} ${context.req.path}`);
      // The raw request, as some of the routes read it.
      bodies.push(await context.req.raw.text());
      return context.json({ ok: true });
    });
    const ask = (method: string, path: string, body?: unknown) =>
      app.request(`http://xiongbao.local${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
    return { ask, reached, bodies };
  }

  const CHANGES = [
    ["POST", "/api/channels"],
    ["PATCH", "/api/me/preferences"],
    ["PUT", "/api/routines/r-1"],
    ["DELETE", "/api/knowledge/notebooks/n-1"],
    // Only taking a phone off the push list is open, not putting one on it.
    ["POST", "/api/delivery/devices"],
    ["POST", "/api/delivery/devices/d-1"],
    ["DELETE", "/api/delivery/devices/d-1/more"],
    // Only what holds work back is open: what starts something is not.
    ["POST", "/api/devices/d-1/use"],
    ["POST", "/api/bots/b-1/resume"],
    ["POST", "/api/tasks/t-1/reassign"],
    ["POST", "/api/threads/t-1/stopped/again"],
    ["POST", "/api/threads/t-1"],
  ] as const;

  test("a request that changes something is refused with its own code, until they agree", async () => {
    let agreed = false;
    configureConsentGate({
      version: "guards-change",
      contentDigest: "",
      due: async () => !agreed,
    });
    const { ask, reached } = guarded("member");

    for (const [method, path] of CHANGES) {
      const response = await ask(method, path);
      expect([method, path, response.status]).toEqual([method, path, 403]);
      expect(await response.json()).toEqual({
        error: CONSENT_DUE_MESSAGE,
        code: CONSENT_DUE_CODE,
      });
    }
    expect(reached).toEqual([]);

    agreed = true;
    for (const [method, path] of CHANGES)
      expect((await ask(method, path)).status).toBe(200);
    expect(reached).toEqual(
      CHANGES.map(([method, path]) => `${method} ${path}`),
    );
  });

  test("reading, agreeing, closing the account, leaving the push list and holding work back stay possible", async () => {
    configureConsentGate({
      version: "guards-open",
      contentDigest: "",
      due: async () => true,
    });
    const { ask } = guarded("member");

    for (const [method, path] of [
      ["GET", "/api/channels"],
      ["POST", "/api/me/legal-consent"],
      ["POST", "/api/me/closure"],
      ["DELETE", "/api/delivery/devices/d-1"],
      // Refused, what they stopped would be done by their computer once they agree.
      ["POST", "/api/threads/t-1/stopped"],
      ["POST", "/api/devices/cards"],
      ["POST", "/api/bots/b-1/pause"],
      ["POST", "/api/tasks/t-1/cancel"],
    ] as const) {
      const response = await ask(method, path);
      expect([method, path, response.status]).toEqual([method, path, 200]);
    }
  });

  test("ending work or switching it off gets through, and the route still reads what was sent", async () => {
    configureConsentGate({
      version: "guards-ends-work",
      contentDigest: "",
      due: async () => true,
    });
    const { ask, bodies } = guarded("member");
    const asked = [...ENDS_WORK, ...ADMIN_ENDS_WORK];

    for (const [method, path, body] of asked)
      expect([method, path, (await ask(method, path, body)).status]).toEqual([
        method,
        path,
        200,
      ]);
    expect(bodies).toEqual(
      asked.map(([, , body]) =>
        body === undefined ? "" : JSON.stringify(body),
      ),
    );
  });

  test("the same switch the other way, giving work to somebody else and answering a Bot still wait", async () => {
    let agreed = false;
    configureConsentGate({
      version: "guards-still-waits",
      contentDigest: "",
      due: async () => !agreed,
    });
    const { ask, reached } = guarded("member");

    for (const [method, path, body] of STILL_WAITS) {
      const { status } = await ask(method, path, body);
      expect([method, path, body, status]).toEqual([method, path, body, 403]);
    }
    expect(reached).toEqual([]);

    agreed = true;
    for (const [method, path, body] of STILL_WAITS)
      expect((await ask(method, path, body)).status).toBe(200);
  });

  test("one person's agreement still to come refuses nobody else", async () => {
    configureConsentGate({
      version: "guards-other",
      contentDigest: "",
      due: async (id) => id === "member",
    });

    expect((await guarded("member").ask("POST", "/api/channels")).status).toBe(
      403,
    );
    expect(
      (await guarded("colleague").ask("POST", "/api/channels")).status,
    ).toBe(200);
  });
});
