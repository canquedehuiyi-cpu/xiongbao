import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import type { AuditEventInput } from "../src/audit";
import type { InvitationStore, OpenInvitation } from "../src/auth/invitations";
import { loadConfig } from "../src/config";
import type { PublishedLegal } from "../src/legal/materials";
import type { ClosureStore } from "../src/people/closure";
import { testEnvironment } from "./support/environment";

/**
 * Who comes in and who goes out, asked of the routes as `createApp` mounts them: inviting is an
 * administrator's, the texts are everybody's, and closing an account is its own person's.
 */
const ME = {
  id: "u1",
  email: "Member@team.test",
  name: "A Member",
  image: null,
};

const LEGAL: PublishedLegal = {
  testOnly: false,
  version: "v1",
  effectiveDate: "2026-12-01",
  operator: {
    name: "测试用运营主体",
    creditCode: "secret-looking-code",
    address: "测试用地址",
    contactEmail: "privacy@operator.test",
    contactPhone: null,
  },
  icpNumber: "测试用备案号",
  policeNumber: null,
  privacy: "隐私正文",
  terms: "协议正文",
  contentDigest: "digest",
};

const INVITATION: OpenInvitation = {
  id: "0b0f1c1e-7f0a-4a43-9b57-8d8a4a3f6c11",
  email: "new@team.test",
  role: "user",
  createdAt: "2026-12-25T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z",
};

function invitationStore(
  made: Awaited<ReturnType<InvitationStore["create"]>> = {
    ok: true,
    invitation: INVITATION,
    code: "the-code",
  },
) {
  const asked: unknown[] = [];
  const store: InvitationStore = {
    create: async (input) => {
      asked.push(input);
      return made;
    },
    listOpen: async () => [{ ...INVITATION, invitedBy: "Boss" }],
    revoke: async (id) => (id === INVITATION.id ? INVITATION : undefined),
    forCode: async () => undefined,
    claim: async () => true,
    forVerifiedAddress: async () => undefined,
    accept: async () => undefined,
  };
  return { store, asked };
}

function appWith(
  membership: object,
  {
    role = "user",
    signedIn = true,
    env = {},
  }: {
    role?: "admin" | "user";
    signedIn?: boolean;
    env?: Record<string, string>;
  } = {},
) {
  const audited: AuditEventInput[] = [];
  const args = new Array(createApp.length) as unknown as Parameters<
    typeof createApp
  >;
  args[0] = loadConfig(testEnvironment(env));
  args[1] = {
    handler: () => new Response(null, { status: 204 }),
    api: { getSession: async () => (signedIn ? { user: ME } : null) },
  } as never;
  args[2] = { rolesForUser: async () => [role] };
  // `auditStore`, the thirteenth: a wrong place would leave `audited` empty, which the tests below read.
  args[12] = {
    insert: async (event: AuditEventInput) => {
      audited.push(event);
    },
  } as never;
  // The last one, whose default value keeps it out of `length`.
  args[createApp.length] = membership as never;
  const app = createApp(...args);
  return {
    audited,
    request: async (path: string, init?: RequestInit) =>
      await app.request(`http://xiongbao.test${path}`, init),
  };
}

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("inviting somebody", () => {
  const PATH = "/api/admin/people/invitations";

  test("is an administrator's, reading and writing alike", async () => {
    const { store, asked } = invitationStore();
    const { request } = appWith({ invitations: store });
    expect((await request(PATH)).status).toBe(403);
    expect((await request(PATH, json({ email: "a@b.test" }))).status).toBe(403);
    expect(
      (await request(`${PATH}/${INVITATION.id}`, { method: "DELETE" })).status,
    ).toBe(403);
    expect(asked).toEqual([]);
    const nobody = appWith({ invitations: store }, { signedIn: false });
    expect((await nobody.request(PATH)).status).toBe(401);
  });

  test("answers the link once, always for a member, whatever role the request asks for", async () => {
    const { store, asked } = invitationStore();
    const { request, audited } = appWith(
      { invitations: store },
      { role: "admin" },
    );
    const response = await request(
      PATH,
      json({ email: " new@team.test ", role: "admin" }),
    );
    expect(response.status).toBe(201);
    expect(((await response.json()) as { link: string }).link).toBe(
      "http://localhost:3001/sign?invited=new%40team.test#invitation=the-code",
    );
    expect(asked).toEqual([
      { email: "new@team.test", role: "user", invitedBy: ME.id },
    ]);
    expect(await (await request(PATH)).text()).not.toContain("the-code");
    expect(audited.map((event) => event.eventType)).toEqual(["person.invited"]);
    expect(JSON.stringify(audited)).not.toContain("the-code");
  });

  test("refuses what is not an address, and an address that could not sign in anyway", async () => {
    const { store, asked } = invitationStore();
    const { request } = appWith(
      { invitations: store },
      { role: "admin", env: { SIGNIN_ALLOWED_EMAIL_DOMAINS: "team.test" } },
    );
    for (const email of [
      undefined,
      7,
      "",
      "nobody",
      `${"a".repeat(250)}@b.test`,
    ])
      expect((await request(PATH, json({ email }))).status).toBe(400);
    expect(
      (await request(PATH, json({ email: "x@elsewhere.test" }))).status,
    ).toBe(409);
    expect(asked).toEqual([]);
  });

  test.each(["has_account", "access_removed", "sender_out"] as const)(
    "says why no invitation was sent: %s",
    async (reason) => {
      const { store } = invitationStore({ ok: false, reason });
      const { request } = appWith({ invitations: store }, { role: "admin" });
      const response = await request(PATH, json({ email: "a@team.test" }));
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toBeTruthy();
    },
  );

  const ACCOUNT = "0b0f1c1e-7f0a-4a43-9b57-8d8a4a3f6c22";
  const invitee = async (given: string) =>
    given === ACCOUNT
      ? { ok: true as const, accountId: ACCOUNT, name: "小王" }
      : { ok: false as const, status: 404 as const, message: "没有这个账号" };

  test("invites a 熊宝 account by its number, with a link that lets nobody else in", async () => {
    const { store, asked } = invitationStore();
    const { request, audited } = appWith(
      { invitations: store, invitee },
      { role: "admin" },
    );
    const response = await request(PATH, json({ accountId: ACCOUNT }));
    expect(response.status).toBe(201);
    const body = await response.text();
    expect((JSON.parse(body) as { link: string }).link).toBe(
      "http://localhost:3001/sign",
    );
    expect(body).not.toContain("the-code");
    expect(asked).toEqual([
      {
        email: `xb-${ACCOUNT}@account.xiongbao.invalid`,
        name: "小王",
        role: "user",
        invitedBy: ME.id,
      },
    ]);
    expect(audited.map((event) => event.eventType)).toEqual(["person.invited"]);
    const unknown = await request(PATH, json({ accountId: "nobody" }));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "没有这个账号" });
    // The dedicated address is not one an administrator may type: it would skip asking who the account is.
    expect(
      (
        await request(
          PATH,
          json({ email: `xb-${ACCOUNT}@account.xiongbao.invalid` }),
        )
      ).status,
    ).toBe(400);
    expect(asked).toHaveLength(1);
  });

  test("offers only the account number where nothing else may sign in", async () => {
    const { store, asked } = invitationStore();
    const { request } = appWith(
      { invitations: store, invitee },
      {
        role: "admin",
        env: {
          XIONGBAO_ACCOUNT_URL: "https://aigc.example",
          XIONGBAO_ACCOUNT_SERVICE_KEY: "s".repeat(40),
          XIONGBAO_ACCOUNT_ONLY: "true",
        },
      },
    );
    expect(await (await request(PATH)).json()).toMatchObject({
      byAccount: true,
      accountOnly: true,
    });
    expect((await request(PATH, json({ email: "a@team.test" }))).status).toBe(
      409,
    );
    expect(asked).toEqual([]);
    expect((await request(PATH, json({ accountId: ACCOUNT }))).status).toBe(
      201,
    );
  });

  test("withdraws one, and answers 404 for one that is gone or is no id at all", async () => {
    const { store } = invitationStore();
    const { request } = appWith({ invitations: store }, { role: "admin" });
    const remove = async (id: string) =>
      (await request(`${PATH}/${id}`, { method: "DELETE" })).status;
    expect(await remove(INVITATION.id)).toBe(200);
    expect(await remove("0b0f1c1e-7f0a-4a43-9b57-000000000000")).toBe(404);
    expect(await remove("-".repeat(36))).toBe(404);
  });

  test("has nothing to offer where another system holds the accounts", async () => {
    const { request } = appWith({}, { role: "admin" });
    expect(await (await request(PATH)).json()).toEqual({ available: false });
    expect((await request(PATH, json({ email: "a@b.test" }))).status).toBe(409);
  });

  test("is closed in the personal edition with the rest of the People routes", async () => {
    const { store } = invitationStore();
    const args = new Array(createApp.length) as unknown as Parameters<
      typeof createApp
    >;
    args[0] = loadConfig(
      testEnvironment({
        XIONGBAO_EDITION: "personal",
        XIONGBAO_SINGLE_USER: "true",
        AGENT_COMPUTER_URL: "http://127.0.0.1:4000",
        GOOGLE_OAUTH_CLIENT_ID: undefined,
        GOOGLE_OAUTH_CLIENT_SECRET: undefined,
        BETTER_AUTH_SECRET: undefined,
        BETTER_AUTH_URL: undefined,
        INITIAL_ADMIN_EMAILS: undefined,
      }),
    );
    args[2] = { rolesForUser: async () => ["admin"] };
    args[createApp.length] = { invitations: store } as never;
    const app = createApp(...args);
    expect((await app.request(`http://localhost${PATH}`)).status).toBe(404);
  });
});

describe("the published texts", () => {
  test("are for anybody, without what only the check needs", async () => {
    const { request } = appWith({ legal: LEGAL }, { signedIn: false });
    const summary = await request("/api/legal");
    expect(summary.status).toBe(200);
    const body = await summary.text();
    expect(body).toContain("测试用备案号");
    expect(body).not.toContain("secret-looking-code");
    expect(await (await request("/api/legal/privacy")).json()).toEqual({
      version: "v1",
      effectiveDate: "2026-12-01",
      text: "隐私正文",
    });
    expect((await request("/api/legal/legal.yaml")).status).toBe(404);
  });

  test("say only that nothing is published until they are complete", async () => {
    const { request } = appWith({}, { signedIn: false });
    expect(await (await request("/api/legal")).json()).toEqual({
      published: false,
    });
    expect((await request("/api/legal/terms")).status).toBe(404);
  });

  test("are agreed to in the version in force, by whoever is signed in", async () => {
    const agreed: string[] = [];
    const consent = {
      refusalOf: (version: unknown) =>
        version === "v1" ? undefined : "请看新的版本。",
      due: async () => true,
      accept: async (userId: string) => {
        agreed.push(userId);
      },
    };
    const { request } = appWith({ legal: LEGAL, consent });
    expect(
      (await request("/api/me/legal-consent", json({ version: "v0" }))).status,
    ).toBe(409);
    expect(agreed).toEqual([]);
    expect(
      (
        await request(
          "/api/me/legal-consent",
          json({ version: "v1", userId: "somebody-else" }),
        )
      ).status,
    ).toBe(200);
    expect(agreed).toEqual([ME.id]);
    const me = (await (await request("/api/me")).json()) as {
      user: { legalConsentDue?: boolean };
    };
    expect(me.user.legalConsentDue).toBe(true);
    const out = appWith({ legal: LEGAL, consent }, { signedIn: false });
    expect(
      (await out.request("/api/me/legal-consent", json({ version: "v1" })))
        .status,
    ).toBe(401);
  });
});

describe("closing an account", () => {
  const PATH = "/api/me/closure";
  function closureStore(overrides: Partial<ClosureStore> = {}) {
    const closed: string[] = [];
    const tried: string[] = [];
    const retired: string[] = [];
    const store: ClosureStore = {
      status: async () => ({ refusal: null, needsPassword: true }),
      passwordMatches: async (_userId, password) => {
        tried.push(password);
        return password === "right";
      },
      close: async (userId) => {
        closed.push(userId);
        return null;
      },
      retire: async (userId) => {
        retired.push(userId);
      },
      ...overrides,
    };
    return { store, closed, tried, retired };
  }

  test("takes the person's own address and password, and closes only them", async () => {
    const { store, closed, retired } = closureStore();
    const { request, audited } = appWith({ closure: store });
    expect(await (await request(PATH)).json()).toEqual({
      available: true,
      needsPassword: true,
      refusal: null,
    });
    for (const body of [
      {},
      { password: "right" },
      { email: "other@team.test", password: "right" },
    ])
      expect((await request(PATH, json(body))).status).toBe(400);
    expect(
      (await request(PATH, json({ email: ME.email, password: "wrong" })))
        .status,
    ).toBe(403);
    expect((await request(PATH, json({ email: ME.email }))).status).toBe(403);
    expect(closed).toEqual([]);
    expect(
      (
        await request(
          PATH,
          json({
            email: "member@team.test",
            password: "right",
            userId: "somebody-else",
          }),
        )
      ).status,
    ).toBe(200);
    expect([closed, retired]).toEqual([[ME.id], [ME.id]]);
    expect(audited.map((event) => event.eventType)).toEqual([
      "person.closed_account",
    ]);
    expect(JSON.stringify(audited)).not.toContain("right");
  });

  test("stops asking after five wrong passwords, the right one included", async () => {
    const { store, closed, tried } = closureStore();
    const { request } = appWith({ closure: store });
    const attempt = async (password: string) =>
      (await request(PATH, json({ email: ME.email, password }))).status;
    for (let miss = 0; miss < 5; miss += 1)
      expect(await attempt("wrong")).toBe(403);
    expect(await attempt("right")).toBe(429);
    expect(tried).toHaveLength(5);
    expect(closed).toEqual([]);
  });

  test("counts wrong passwords sent all at once the same way", async () => {
    const { store, closed, tried } = closureStore();
    const { request } = appWith({ closure: store });
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, one) =>
        request(
          PATH,
          json({ email: ME.email, password: one === 29 ? "right" : "wrong" }),
        ),
      ),
    );
    expect(tried).toHaveLength(5);
    expect(answers.filter((one) => one.status === 429)).toHaveLength(25);
    expect(closed).toEqual([]);
  });

  test("stands when something the person had connected cannot be disconnected", async () => {
    const { store, closed } = closureStore({
      retire: async () => {
        throw new Error("the provider did not answer");
      },
    });
    const { request, audited } = appWith({ closure: store });
    expect(
      (await request(PATH, json({ email: ME.email, password: "right" })))
        .status,
    ).toBe(200);
    expect(closed).toEqual([ME.id]);
    expect(audited).toHaveLength(1);
  });

  test.each(["configured_admin", "last_admin"] as const)(
    "refuses one the deployment would be left without: %s",
    async (refusal) => {
      const { store, closed } = closureStore({
        status: async () => ({ refusal, needsPassword: true }),
      });
      const { request } = appWith({ closure: store });
      const status = (await (await request(PATH)).json()) as {
        refusal: string | null;
      };
      expect(status.refusal).toBeTruthy();
      expect(
        (await request(PATH, json({ email: ME.email, password: "right" })))
          .status,
      ).toBe(409);
      expect(closed).toEqual([]);
    },
  );

  test("says so when the last other administrator left in the meantime", async () => {
    const { store } = closureStore({ close: async () => "last_admin" });
    const { request } = appWith({ closure: store });
    expect(
      (await request(PATH, json({ email: ME.email, password: "right" })))
        .status,
    ).toBe(409);
  });

  test("needs somebody signed in, and an account this deployment holds", async () => {
    const { store, closed } = closureStore();
    const out = appWith({ closure: store }, { signedIn: false });
    expect(
      (await out.request(PATH, json({ email: ME.email, password: "right" })))
        .status,
    ).toBe(401);
    expect(closed).toEqual([]);
    const { request } = appWith({});
    expect(await (await request(PATH)).json()).toEqual({ available: false });
    expect((await request(PATH, json({ email: ME.email }))).status).toBe(409);
  });
});
