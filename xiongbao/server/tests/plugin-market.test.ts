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
  holder: "preset",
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

  test("a catalogue entry nobody added is add-first for a member", () => {
    // 规格 §5.6：站点没有预置、本人也没加的目录条目，谁都先添加到「我的应用」，不再请管理员。
    const absent = {
      provider: "catalogue" as const,
      present: false,
      catalogueAuth: { kind: "none" as const },
    };
    expect(
      marketActionOf(app(absent, { holder: "absent", appKey: "parallel" })),
    ).toEqual({ kind: "add-first", appKey: "parallel" });
    expect(
      marketActionOf(
        app(absent, { holder: "absent", appKey: "parallel", isAdmin: true }),
      ),
    ).toEqual({ kind: "add-first", appKey: "parallel" });
  });

  test("with ownerApps closed, a member is told so instead of adding first", () => {
    // 被关掉自己添加应用的人，先添加也走不通，目录条目直接写原话；管理员照旧先添加。
    const absent = {
      provider: "catalogue" as const,
      present: false,
      catalogueAuth: { kind: "none" as const },
      mayGiveOwn: false,
    };
    expect(
      marketActionOf(app(absent, { holder: "absent", appKey: "parallel" })),
    ).toEqual({
      kind: "unavailable",
      reason: "管理员关掉了你自己添加和安装应用。",
    });
    expect(
      marketActionOf(
        app(absent, { holder: "absent", appKey: "parallel", isAdmin: true }),
      ),
    ).toEqual({ kind: "add-first", appKey: "parallel" });
    // 他以前加过、还缺令牌的应用也一样。
    expect(
      marketActionOf(
        app(
          {
            provider: "catalogue",
            catalogueAuth: { kind: "deployment-bearer" },
            mayGiveOwn: false,
          },
          { holder: "own" },
        ),
      ),
    ).toEqual({
      kind: "unavailable",
      reason: "管理员关掉了你自己添加和安装应用。",
    });
  });

  test("a preset on the site's account is add-first for a member: they add their own copy", () => {
    // 用户 2026-12-04 定：成员装不上用站点账号的预置，就先加自己的一份。
    expect(
      marketActionOf(app(sharedBroker, { appKey: "composio-desk" })),
    ).toEqual({
      kind: "add-first",
      appKey: "composio-desk",
      besideSitePreset: true,
    });
    // 站点存了令牌的预置也是站点的账号。
    expect(
      marketActionOf(
        app(
          {
            provider: "catalogue",
            catalogueAuth: { kind: "deployment-bearer" },
            hasCredential: true,
          },
          { appKey: "notion" },
        ),
      ),
    ).toEqual({ kind: "add-first", appKey: "notion", besideSitePreset: true });
    // 管理员装给自己的员工。
    expect(marketActionOf(app(sharedBroker, { isAdmin: true }))).toEqual({
      kind: "install",
      via: "admin",
    });
  });

  test("a member's own app holding its own token installs", () => {
    // 他自己的令牌是他自己的，不是站点的账号。
    expect(
      marketActionOf(
        app(
          {
            provider: "catalogue",
            catalogueAuth: { kind: "deployment-bearer" },
            hasCredential: true,
          },
          { holder: "own" },
        ),
      ),
    ).toEqual({ kind: "install", via: "give" });
  });

  test("a preset that needs no site account installs for a member, whatever owner_grants says", () => {
    // `owner_grants` 不再拦装预置（规格 §5.2）。
    expect(marketActionOf(app({ ownerGrants: "admin" }))).toEqual({
      kind: "install",
      via: "give",
    });
    expect(marketActionOf(app({ catalogueAuth: { kind: "builtin" } }))).toEqual(
      { kind: "install", via: "give" },
    );
  });

  test("a personal-account app the member has not connected asks them to connect first", () => {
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
          { appKey: "composio-gmail", holder: "own" },
        ),
      ),
    ).toEqual({ kind: "connect-first", appKey: "composio-gmail" });
    expect(
      marketActionOf(
        app({
          provider: "composio",
          authScheme: "OAUTH2",
          accountMode: "personal",
          personal: { usable: true },
        }),
      ),
    ).toEqual({ kind: "install", via: "give" });
  });

  test("when the admin closed adding and installing, the member is told so", () => {
    expect(
      marketActionOf(
        app({ catalogueAuth: { kind: "builtin" }, mayGiveOwn: false }),
      ),
    ).toEqual({
      kind: "unavailable",
      reason: "管理员关掉了你自己添加和安装应用。",
    });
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
    // 自己添加的应用缺的那一步归他自己补。
    expect(
      marketActionOf(
        app(
          {
            provider: "catalogue",
            catalogueAuth: { kind: "deployment-bearer" },
            hasCredential: false,
          },
          { holder: "own" },
        ),
      ),
    ).toEqual({
      kind: "unavailable",
      reason: "它还没设置好。到这个应用的页面补上要填的东西。",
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
      app({ mayGiveOwn: false }),
    ].map((input) => {
      const action = marketActionOf(input);
      expect(action.kind).toBe("unavailable");
      return action.kind === "unavailable" ? action.reason : "";
    });
    for (const reason of reasons)
      expect(reason).not.toMatch(/部署|OAuth|客户端|密钥|凭据/);
  });

  test("nothing asks an admin any more: no input yields a request", () => {
    const inputs: MarketInput[] = [];
    for (const holder of ["own", "preset", "absent"] as const)
      for (const isAdmin of [false, true])
        for (const over of [
          {},
          sharedBroker,
          { ownerGrants: "admin" as const },
          { mayGiveOwn: false },
          { present: false },
          {
            provider: "catalogue" as const,
            catalogueAuth: { kind: "deployment-bearer" as const },
          },
        ])
          inputs.push(app(over, { holder, isAdmin }));
    for (const input of inputs)
      expect([
        "install",
        "connect-first",
        "add-first",
        "unavailable",
      ]).toContain(marketActionOf(input).kind);
  });
});

describe("marketStatusOf", () => {
  const bot = (
    over: Partial<{
      installed: boolean;
      state: MarketInput["bots"][number]["state"];
    }> = {},
  ) => ({ installed: false, state: null, ...over });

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
        // 共用账号的预置只在管理员的员工上能用（规格 §5.2），所以这一格是管理员的。
        app(sharedBroker, {
          isAdmin: true,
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

  test("a shared-account preset installed on a member's bot is 连接异常; on an admin's it reads as usual", () => {
    const installed = [bot({ installed: true, state: "ready" })];
    expect(marketStatusOf(app(sharedBroker, { bots: installed }))).toBe(
      "连接异常",
    );
    expect(
      marketStatusOf(app(sharedBroker, { bots: installed, isAdmin: true })),
    ).toBe("已安装");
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
