import { describe, expect, test } from "bun:test";
import type { AppAccessFacts } from "../src/plugins/app-access";
import {
  type MarketInput,
  marketActionOf,
  marketCategoryOf,
  marketStatusOf,
  marketTabOf,
} from "../src/plugins/market";

/**
 * 能力市场的分类、动作、状态（规格 5.2、5.3）：纯函数，各规则一条。
 */

/** 团队添加的、免凭据的自定义地址应用：每条用例只改它关心的那几个事实。 */
const facts = (over: Partial<AppAccessFacts> = {}): AppAccessFacts => ({
  provider: "custom",
  present: true,
  composioConfigured: true,
  authScheme: null,
  accountMode: null,
  catalogueAuth: null,
  hasCredential: false,
  granted: false,
  ownerGrants: null,
  mayGiveOwn: true,
  personal: null,
  shared: null,
  sharedAdmitted: null,
  ...over,
});

const userOAuth = {
  kind: "user-oauth",
  authorizationUrl: "https://example.invalid/authorize",
  tokenUrl: "https://example.invalid/token",
  scopes: [],
} as const;

const app = (
  over: Partial<AppAccessFacts> = {},
  rest: Partial<Extract<MarketInput, { kind: "app" }>> = {},
): MarketInput => ({
  kind: "app",
  appKey: "",
  facts: facts(over),
  listed: false,
  isAdmin: false,
  bots: [],
  ...rest,
});

/** 一个团队账号（Shared）的 broker 应用：已连接，管理员没对主人开放。 */
const sharedBroker: Partial<AppAccessFacts> = {
  provider: "composio",
  authScheme: "OAUTH2",
  accountMode: "shared",
  shared: { usable: true },
};

describe("marketCategoryOf", () => {
  test("a builtin catalogue entry is 内置能力", () => {
    expect(
      marketCategoryOf(facts({ catalogueAuth: { kind: "builtin" } })),
    ).toBe("builtin");
  });

  test("a catalogue entry with no auth is 免凭据", () => {
    expect(
      marketCategoryOf(
        facts({ provider: "catalogue", catalogueAuth: { kind: "none" } }),
      ),
    ).toBe("open");
  });

  test("a brokered app with nothing to connect (NO_AUTH) is 第三方应用", () => {
    expect(
      marketCategoryOf(facts({ provider: "composio", authScheme: "NO_AUTH" })),
    ).toBe("brokered");
  });

  test("a custom address with no credential is 自定义", () => {
    expect(marketCategoryOf(facts())).toBe("custom");
  });

  test("a custom address holding a credential is 团队凭据", () => {
    expect(marketCategoryOf(facts({ hasCredential: true }))).toBe("team");
  });

  test("a personal-account app is 个人账号", () => {
    expect(
      marketCategoryOf(
        facts({
          provider: "composio",
          authScheme: "OAUTH2",
          accountMode: "personal",
        }),
      ),
    ).toBe("personal");
    expect(
      marketCategoryOf(
        facts({ provider: "catalogue", catalogueAuth: userOAuth }),
      ),
    ).toBe("personal");
  });

  test("a shared-account app is 团队凭据", () => {
    expect(marketCategoryOf(facts(sharedBroker))).toBe("team");
  });

  test("a catalogue entry with a deployment key is 团队凭据", () => {
    expect(
      marketCategoryOf(
        facts({
          provider: "catalogue",
          catalogueAuth: { kind: "deployment-bearer" },
        }),
      ),
    ).toBe("team");
  });
});

describe("marketTabOf", () => {
  test("plugins, connectors and skills each take their own categories", () => {
    expect(marketTabOf("builtin")).toBe("plugins");
    expect(marketTabOf("open")).toBe("plugins");
    expect(marketTabOf("brokered")).toBe("plugins");
    expect(marketTabOf("custom")).toBe("plugins");
    expect(marketTabOf("personal")).toBe("connectors");
    expect(marketTabOf("team")).toBe("connectors");
    expect(marketTabOf("team-skill")).toBe("skills");
    expect(marketTabOf("my-skill")).toBe("skills");
  });
});

describe("marketActionOf", () => {
  test("a skill installs as a skill, for a member and an administrator alike", () => {
    expect(marketActionOf({ kind: "skill", isAdmin: false, bots: [] })).toEqual(
      {
        kind: "install",
        via: "skill",
      },
    );
    expect(marketActionOf({ kind: "skill", isAdmin: true, bots: [] })).toEqual({
      kind: "install",
      via: "skill",
    });
  });

  test("an unlisted team-account app for a member is a grant request; an administrator installs it", () => {
    const shared = { ...sharedBroker, ownerGrants: "admin" as const };
    expect(marketActionOf(app(shared))).toEqual({
      kind: "request",
      requestKind: "grant",
    });
    expect(marketActionOf(app(shared, { isAdmin: true }))).toEqual({
      kind: "install",
      via: "admin",
    });
  });

  test("a listed app installs as listed", () => {
    expect(marketActionOf(app({}, { listed: true }))).toEqual({
      kind: "install",
      via: "listed",
    });
  });

  test("a listed personal-account app the member has not connected asks them to connect first", () => {
    // 规格 5.3：「个人账号应用，你还没连账号 → 先连接账号」不分上不上架。
    const personal = {
      provider: "composio" as const,
      authScheme: "OAUTH2",
      accountMode: "personal" as const,
    };
    expect(
      marketActionOf(
        app(
          { ...personal, personal: { usable: false } },
          { listed: true, appKey: "composio-gmail" },
        ),
      ),
    ).toEqual({ kind: "connect-first", appKey: "composio-gmail" });
    expect(
      marketActionOf(
        app(
          { ...personal, personal: null },
          { listed: true, appKey: "composio-gmail" },
        ),
      ),
    ).toEqual({ kind: "connect-first", appKey: "composio-gmail" });
    expect(
      marketActionOf(
        app({ ...personal, personal: { usable: true } }, { listed: true }),
      ),
    ).toEqual({ kind: "install", via: "listed" });
  });

  test("an owner-grantable personal app the member has connected is given", () => {
    const personal = {
      provider: "composio" as const,
      authScheme: "OAUTH2",
      accountMode: "personal" as const,
      personal: { usable: true },
    };
    expect(marketActionOf(app(personal))).toEqual({
      kind: "install",
      via: "give",
    });
  });

  test("a builtin app is given", () => {
    expect(marketActionOf(app({ catalogueAuth: { kind: "builtin" } }))).toEqual(
      { kind: "install", via: "give" },
    );
  });

  test("a personal app the member has not connected asks them to connect first", () => {
    expect(
      marketActionOf(
        app({
          provider: "catalogue",
          catalogueAuth: userOAuth,
          hasCredential: true,
          personal: null,
        }),
      ),
    ).toEqual({ kind: "connect-first", appKey: "" });
    expect(
      marketActionOf(
        app(
          {
            provider: "composio",
            authScheme: "OAUTH2",
            accountMode: "personal",
            personal: { usable: false },
          },
          { appKey: "composio-gmail" },
        ),
      ),
    ).toEqual({ kind: "connect-first", appKey: "composio-gmail" });
  });

  test("an owner-grantable app is requested when the administrator closed giving", () => {
    expect(
      marketActionOf(
        app({ catalogueAuth: { kind: "builtin" }, mayGiveOwn: false }),
      ),
    ).toEqual({ kind: "request", requestKind: "grant" });
  });

  test("an app missing its credential or failing is unavailable, with the reason", () => {
    const missing = marketActionOf(
      app({
        provider: "catalogue",
        catalogueAuth: { kind: "deployment-bearer" },
        hasCredential: false,
      }),
    );
    expect(missing).toEqual({
      kind: "unavailable",
      reason: "它还没设置好，请联系管理员。",
    });
    const failing = marketActionOf(
      app({ ...sharedBroker, composioConfigured: false }),
    );
    expect(failing.kind).toBe("unavailable");
  });

  test("an unavailable reason never names what only the admin sets up", () => {
    // 写给成员的原因不说内部词（xiongbao-copy）：部署、OAuth、客户端、密钥、凭据。
    const reasons = [
      app({ ...sharedBroker, composioConfigured: false }),
      app({ provider: "composio", authScheme: null, accountMode: null }),
      app({
        provider: "catalogue",
        catalogueAuth: userOAuth,
        hasCredential: false,
      }),
      app({
        provider: "catalogue",
        catalogueAuth: { kind: "deployment-bearer" },
        hasCredential: false,
      }),
    ].map((input) => {
      const action = marketActionOf(input);
      expect(action.kind).toBe("unavailable");
      return action.kind === "unavailable" ? action.reason : "";
    });
    for (const reason of reasons)
      expect(reason).not.toMatch(/部署|OAuth|客户端|密钥|凭据/);
  });

  test("an app the team has not added is an enable request for a member, and add-it-first for an administrator", () => {
    const absent = {
      provider: "catalogue" as const,
      present: false,
      catalogueAuth: { kind: "none" as const },
    };
    expect(marketActionOf(app(absent))).toEqual({
      kind: "request",
      requestKind: "enable",
    });
    expect(marketActionOf(app(absent, { listed: true }))).toEqual({
      kind: "request",
      requestKind: "enable",
    });
    expect(
      marketActionOf(app(absent, { isAdmin: true, appKey: "parallel" })),
    ).toEqual({ kind: "add-first", appKey: "parallel" });
  });
});

describe("marketStatusOf", () => {
  const bot = (
    over: Partial<{
      installed: boolean;
      pending: boolean;
      state: MarketInput["bots"][number]["state"];
    }> = {},
  ) => ({ installed: false, pending: false, state: null, ...over });

  test("nothing installed is 未安装", () => {
    expect(marketStatusOf(app({}, { bots: [bot(), bot()] }))).toBe("未安装");
    expect(marketStatusOf({ kind: "skill", isAdmin: false, bots: [] })).toBe(
      "未安装",
    );
  });

  test("a skill on any bot is 已安装", () => {
    expect(
      marketStatusOf({
        kind: "skill",
        isAdmin: false,
        bots: [bot(), bot({ installed: true })],
      }),
    ).toBe("已安装");
  });

  // 用户 2026-12-04：人人独立，市场不做申请与审批。旧的待批申请不改状态，状态照装没装、能不能用算。
  test("a pending request leaves the status as installed or not", () => {
    expect(
      marketStatusOf(app({}, { bots: [bot({ pending: true }), bot()] })),
    ).toBe("未安装");
    expect(
      marketStatusOf(
        app(
          {},
          {
            bots: [
              bot({ installed: true, state: "ready" }),
              bot({ pending: true }),
            ],
          },
        ),
      ),
    ).toBe("已安装");
  });

  test("a ready deployment app on a bot is 已安装", () => {
    expect(
      marketStatusOf(
        app({}, { bots: [bot({ installed: true, state: "ready" })] }),
      ),
    ).toBe("已安装");
  });

  test("a ready personal-account app is 已授权, one waiting for its account is 待授权", () => {
    const personal = {
      provider: "composio" as const,
      authScheme: "OAUTH2",
      accountMode: "personal" as const,
    };
    expect(
      marketStatusOf(
        app(personal, { bots: [bot({ installed: true, state: "ready" })] }),
      ),
    ).toBe("已授权");
    expect(
      marketStatusOf(
        app(personal, {
          bots: [bot({ installed: true, state: "not_connected" })],
        }),
      ),
    ).toBe("待授权");
    expect(
      marketStatusOf(
        app(sharedBroker, {
          bots: [bot({ installed: true, state: "shared_not_approved" })],
        }),
      ),
    ).toBe("待授权");
  });

  test("an account that has to be reconnected is 连接异常", () => {
    expect(
      marketStatusOf(
        app(
          {
            provider: "composio",
            authScheme: "OAUTH2",
            accountMode: "personal",
          },
          { bots: [bot({ installed: true, state: "reconnect" })] },
        ),
      ),
    ).toBe("连接异常");
    expect(
      marketStatusOf(
        app(sharedBroker, {
          bots: [bot({ installed: true, state: "shared_not_connected" })],
        }),
      ),
    ).toBe("连接异常");
  });

  test("a missing credential is 缺少凭据 and an unreadable broker app is 连接异常, whatever is installed", () => {
    expect(
      marketStatusOf(
        app(
          {
            provider: "catalogue",
            catalogueAuth: { kind: "deployment-bearer" },
          },
          { bots: [bot({ installed: true, state: "disabled" })] },
        ),
      ),
    ).toBe("缺少凭据");
    expect(
      marketStatusOf(
        app({ provider: "composio", authScheme: null, accountMode: "shared" }),
      ),
    ).toBe("连接异常");
  });
});
