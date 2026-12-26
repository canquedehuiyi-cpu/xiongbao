import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DesktopWordsSection } from "@/components/approvals/team-settings";
import { queryClient as appQueryClient } from "@/query-client";
import {
  ENTERPRISE,
  OfflineWebSocket,
  renderAt,
  SERVER_CAPABILITIES,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/**
 * 团队的设置：
 * - 审批与安全 › 桌面逐次审批（`#desktop-words`）的词: the words that make clicking a control on a member's
 *   computer ask every time. The box shows the shared default words until the team saves its own.
 * - 团队管理 `/settings/team`（spec §5.3.7，Task 27）：成员、权限、登录、身份提供方、平台、部署设置。经真实
 *   路由树按受众打开（`settings-audience-kit`）。
 */

const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  appQueryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
const sent: { path: string; method: string; body: unknown }[] = [];

import { DEFAULT_DESKTOP_ACTION_WORDS } from "@xiongbao/shared/desktop-control";

let saved: string[] | null = null;
const inbox = () => ({
  enabled: false,
  requests: [],
  rules: [],
  teamRules: [],
  preferences: { enabled: false, autoReview: false, hostCommands: "allow" },
  team: {
    enforceAutoReview: true,
    customRulesEnabled: true,
    hostCommandsCap: "ask",
    desktopActionWords: saved,
  },
  hostCommands: "ask",
  questions: [],
});

beforeEach(() => {
  sent.length = 0;
  saved = null;
  global.fetch = Object.assign(
    async (path: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(path);
      if (init?.method && init.method !== "GET") {
        sent.push({
          path: url,
          method: init.method,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true });
      }
      if (url === "/api/approvals") return Response.json(inbox());
      if (url === "/api/plugins/shared-use")
        return Response.json({ requests: [] });
      if (url === "/api/me")
        return Response.json({
          user: { id: "me", email: "me@example.test", role: "admin" },
        });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  global.fetch = originalFetch;
});

function draw() {
  const root = createRootRoute({ component: DesktopWordsSection });
  const describe = createRoute({
    path: "/settings/approvals/describe",
    getParentRoute: () => root,
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([describe]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("the box shows the default words when none is saved, and 恢复默认 sends null", async () => {
  const view = draw();
  const box = (await view.findByRole("textbox", {
    name: "桌面逐次审批的词",
  })) as HTMLTextAreaElement;
  expect(box.value).toBe(DEFAULT_DESKTOP_ACTION_WORDS.join("\n"));
  expect(
    view.getByText("员工在电脑上点击名字含这些词的按钮时，每次都要你批准。"),
  ).toBeTruthy();

  const user = userEvent.setup({ document });
  await user.clear(box);
  await user.type(box, "归档");
  await user.click(view.getByRole("button", { name: "恢复默认" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { desktopActionWords: null },
    }),
  );
  // The box is rebuilt once the server has answered, so read it afresh.
  await waitFor(() =>
    expect(
      (
        view.getByRole("textbox", {
          name: "桌面逐次审批的词",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe(DEFAULT_DESKTOP_ACTION_WORDS.join("\n")),
  );
});

test("saving sends the lines trimmed, blank lines dropped", async () => {
  saved = ["归档"];
  const view = draw();
  const box = (await view.findByRole("textbox", {
    name: "桌面逐次审批的词",
  })) as HTMLTextAreaElement;
  expect(box.value).toBe("归档");

  const user = userEvent.setup({ document });
  await user.clear(box);
  await user.type(box, "  归档 {Enter}{Enter}   {Enter}发送");
  await user.click(view.getByRole("button", { name: "保存词表" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { desktopActionWords: ["归档", "发送"] },
    }),
  );
});

test("saving the default list untouched sends null, not the list", async () => {
  const view = draw();
  await view.findByRole("textbox", { name: "桌面逐次审批的词" });
  const user = userEvent.setup({ document });
  await user.click(view.getByRole("button", { name: "保存词表" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { desktopActionWords: null },
    }),
  );
});

test("saving an emptied box shows the default words again, which still apply", async () => {
  const view = draw();
  const box = (await view.findByRole("textbox", {
    name: "桌面逐次审批的词",
  })) as HTMLTextAreaElement;
  const user = userEvent.setup({ document });
  await user.clear(box);
  await user.click(view.getByRole("button", { name: "保存词表" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { desktopActionWords: [] },
    }),
  );
  // The server stores an empty list as no list, so the default words are what applies.
  await waitFor(() =>
    expect(
      (
        view.getByRole("textbox", {
          name: "桌面逐次审批的词",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe(DEFAULT_DESKTOP_ACTION_WORDS.join("\n")),
  );
});

/* -------------------- 团队管理 /settings/team（Task 27，spec §5.3.7） -------------------- */

describe("团队管理", () => {
  const TEST_MS = 60000;

  /** §5.8 的中文名，按服务器给的顺序（能力 id 的顺序）。 */
  const NAMES = [
    "使用员工",
    "员工电脑上的浏览器",
    "员工电脑联网",
    "员工电脑",
    "访问本人的电脑",
    "成员可以保存个人规则",
    "保存登录信息",
    "把员工加进 Slack 和 Teams",
    "发布团队 Bot",
    "把自己连接的应用给自己的员工",
    "独立运行",
    "主动巡检",
  ];

  test(
    "节按 §5.3.7 排：成员、权限、第三方应用额度、登录、身份提供方、平台、部署设置",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/team",
        "team-admin",
      );
      expect(finalHref()).toBe("/settings/team");
      expect(container.querySelector("h1")?.textContent).toBe("团队管理");
      expect(
        [...container.querySelectorAll("section[id]")].map(
          (section) => section.id,
        ),
      ).toEqual([
        "people",
        "permissions",
        "app-quota",
        "sign-in",
        "identity-providers",
        "platform",
        "setup",
      ]);
    },
    TEST_MS,
  );

  test(
    "权限里 12 个开关按 §5.8 的中文名，页面上没有 Use Bots 等英文名",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>(
        "section#permissions",
      );
      if (!section) throw new Error("没有 #permissions 一节");
      expect(section.querySelector("h2")?.textContent).toBe("权限");
      const switches = [...section.querySelectorAll('[role="switch"]')];
      expect(switches.map((node) => node.getAttribute("aria-label"))).toEqual(
        NAMES,
      );
      expect(
        switches.map((node) => node.getAttribute("data-setting-key")),
      ).toEqual(
        SERVER_CAPABILITIES.map((row) => `capability.${row.capability}`),
      );
      // 成员可以保存个人规则的描述点名审批与安全里的那个开关（§5.4：两处描述互相点名）。
      const customRules = switches[5]?.closest("[data-slot=item]");
      expect(customRules?.textContent).toContain(
        "审批与安全 › 成员的个人规则可以放宽审批",
      );
      const overrides = section.querySelector<HTMLElement>(
        '[data-setting-key="capability.overrides"]',
      );
      if (!overrides) throw new Error("没有按角色和用户组例外设置那一行");
      expect(overrides.textContent).toContain("按角色和用户组例外设置");
      expect(
        within(section)
          .getByRole("link", { name: /用一句话描述/ })
          .getAttribute("href"),
      ).toBe("/settings/team/permissions/describe");

      fireEvent.click(overrides);
      const dialog = await within(document.body).findByRole("dialog");
      expect(
        within(dialog).getByRole("heading", { name: "按角色和用户组例外设置" }),
      ).toBeTruthy();
      expect(dialog.textContent).toContain("员工电脑上的浏览器");
      const useBots = within(dialog).getByRole("combobox", {
        name: "管理员的使用员工",
      });
      // 下拉框里显示选项的中文，不是它的值。
      expect(useBots.textContent).toContain("沿用");
      expect(dialog.textContent).not.toContain("inherit");

      const text = document.body.textContent ?? "";
      for (const row of SERVER_CAPABILITIES) {
        expect(text).not.toContain(row.title);
        expect(text).not.toContain(row.description);
      }
    },
    TEST_MS,
  );

  test(
    "成员打开 /settings/team 被送回 /settings；个人版也送回 /settings",
    async () => {
      for (const audience of [
        "team-member",
        "team-member-local",
        "personal",
      ] as const) {
        for (const page of [
          "/settings/team",
          "/settings/team/people",
          "/settings/team/platform",
          "/settings/team/permissions/describe",
        ]) {
          const { finalHref } = await renderAt(page, audience);
          expect(`${audience} ${page} → ${finalHref()}`).toBe(
            `${audience} ${page} → /settings`,
          );
          cleanup();
          appQueryClient.clear();
        }
      }
    },
    TEST_MS * 4,
  );

  test(
    "成员一行是人数摘要，进 /settings/team/people",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>("section#people");
      if (!section) throw new Error("没有 #people 一节");
      const row = within(section).getByRole("link", { name: /成员/ });
      expect(row.getAttribute("href")).toBe("/settings/team/people");
      expect(row.textContent).toContain("6 位成员");
    },
    TEST_MS,
  );

  test(
    "登录：开了 SCIM 却没写目录的人用哪个公司登录，就提醒；写了就不提醒",
    async () => {
      for (const signInProvider of [undefined, "okta"]) {
        const { container } = await renderAt("/settings/team", "team-admin", {
          reads: {
            "/api/admin/enterprise": {
              ...ENTERPRISE,
              scim: { ...ENTERPRISE.scim, configured: true, signInProvider },
            },
          },
        });
        const text = container.querySelector("section#sign-in")?.textContent;
        expect(text).toContain("已开启");
        expect(text?.includes("SCIM_SIGN_IN_PROVIDER")).toBe(!signInProvider);
        cleanup();
        appQueryClient.clear();
      }
    },
    TEST_MS,
  );

  test(
    "登录：强制 SSO 是开关，SCIM 自动开通只读，描述写紧急入口",
    async () => {
      const seen: string[] = [];
      const { container } = await renderAt("/settings/team", "team-admin", {
        seen,
      });
      const section = container.querySelector<HTMLElement>("section#sign-in");
      if (!section) throw new Error("没有 #sign-in 一节");
      expect(section.querySelector("h2")?.textContent).toBe("登录");
      expect(section.textContent).toContain("INITIAL_ADMIN_EMAILS");
      const sso = within(section).getByRole("switch", { name: "强制 SSO" });
      expect(sso.getAttribute("data-setting-key")).toBe(
        "enterprise.ssoRequired",
      );
      const scim = within(section)
        .getByText("SCIM 自动开通")
        .closest("[data-slot=item]");
      expect(scim?.querySelector('[role="switch"]')).toBeNull();
      expect(scim?.querySelector("[data-setting-key]")).toBeNull();
      // 只读状态写全，不是单个「开」「关」字。
      expect(scim?.querySelector("[data-slot=item-actions]")?.textContent).toBe(
        "已关闭",
      );
      fireEvent.click(sso);
      await waitFor(() =>
        expect(seen).toContain(
          "PUT /api/admin/enterprise/settings/ssoRequired",
        ),
      );
    },
    TEST_MS,
  );

  test(
    "身份提供方原样内联：已登记的列表，添加按钮打开对话框",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>(
        "section#identity-providers",
      );
      if (!section) throw new Error("没有 #identity-providers 一节");
      expect(section.querySelector("h2")?.textContent).toBe("身份提供方");
      expect(section.textContent).toContain("retail-okta");
      expect(section.textContent).toContain("group-entra");
      const add = within(section).getByRole("button", {
        name: "添加身份提供方",
      });
      expect(add.getAttribute("data-setting-key")).toBe("identityProviders");
      fireEvent.click(add);
      const dialog = await within(document.body).findByRole("dialog");
      expect(
        within(dialog).getByRole("heading", { name: "添加一个身份提供方" }),
      ).toBeTruthy();
    },
    TEST_MS,
  );

  test(
    "身份提供方一行写全签发方网址，不截断",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>(
        "section#identity-providers",
      );
      const row = within(section as HTMLElement)
        .getByText("group-entra")
        .closest("[data-slot=item]");
      const description = row?.querySelector("[data-slot=item-description]");
      expect(description?.textContent).toContain(
        "https://login.microsoftonline.com/7f1c…/v2.0",
      );
      // 不按两行截断（手机宽度下会把网址截成省略号）。
      expect(description?.className).toContain("line-clamp-none");
    },
    TEST_MS,
  );

  test(
    "平台管理：租户和用量是行列表，每行写全套餐、员工数、定时任务、状态和调用次数（手机上不再只剩一列）",
    async () => {
      const { container } = await renderAt(
        "/settings/team/platform",
        "team-admin",
      );
      expect(container.querySelector("table")).toBeNull();
      const tenants = [
        ...(container
          .querySelector<HTMLElement>("section")
          ?.querySelectorAll<HTMLElement>("[data-slot=item]") ?? []),
      ];
      expect(tenants.length).toBeGreaterThan(0);
      for (const row of tenants) {
        expect(row.textContent).toMatch(/位员工/);
        expect(row.textContent).toMatch(/个定时任务/);
        expect(row.textContent).toMatch(/正常|已暂停|已停用/);
        expect(
          within(row).getByRole("button", { name: /^(暂停|恢复)$/ }),
        ).toBeTruthy();
      }
    },
    TEST_MS,
  );

  test(
    "熊宝账号或公司目录停着的人：写明是谁停的，这里不给恢复，仍能移除或暂停",
    async () => {
      const buttons = (view: HTMLElement, name: string) => {
        const row = within(view).getByText(name).closest("[data-slot=item]");
        return {
          text: row?.textContent ?? "",
          names: within(row as HTMLElement)
            .getAllByRole("button")
            .map((button) => button.textContent?.trim()),
        };
      };
      const people = (await renderAt("/settings/team/people", "team-admin"))
        .container;
      const held = buttons(people, "熊宝用户");
      expect(held.text).toContain("熊宝账号已停用");
      expect(held.names).toContain("移除");
      expect(held.names).not.toContain("恢复");
      expect(buttons(people, "赵磊").names).toContain("恢复");
      cleanup();
      appQueryClient.clear();

      const platform = (await renderAt("/settings/team/platform", "team-admin"))
        .container;
      const left = buttons(platform, "已离职的同事");
      expect(left.text).toContain("公司目录已停用");
      expect(left.names).toEqual(["暂停"]);
    },
    TEST_MS,
  );

  test(
    "平台一行进 /settings/team/platform",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>("section#platform");
      if (!section) throw new Error("没有 #platform 一节");
      expect(
        within(section)
          .getByRole("link", { name: /平台管理/ })
          .getAttribute("href"),
      ).toBe("/settings/team/platform");
    },
    TEST_MS,
  );

  test(
    "部署设置一行摘要是待办数，进 /settings/setup",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin");
      const section = container.querySelector<HTMLElement>("section#setup");
      if (!section) throw new Error("没有 #setup 一节");
      const row = within(section).getByRole("link", { name: /部署设置/ });
      expect(row.getAttribute("href")).toBe("/settings/setup");
      expect(row.textContent).toContain("2 项待设置");
    },
    TEST_MS,
  );

  test(
    "部署设置读不到时说读不到，不说都已就绪",
    async () => {
      const { container } = await renderAt("/settings/team", "team-admin", {
        reads: {
          "/api/setup": () => Response.json({ error: "boom" }, { status: 500 }),
        },
      });
      const row = within(
        container.querySelector<HTMLElement>("section#setup") as HTMLElement,
      ).getByRole("link", { name: /部署设置/ });
      expect(row.textContent).toContain("读不到部署设置");
      expect(row.textContent).not.toContain("都已就绪");
    },
    TEST_MS,
  );

  /**
   * 记下每次 `scrollIntoView` 滚到哪一节、当时那一节和它上面的内容画出来没有。补丁打法同
   * `settings-audience-kit` 的 `spyScrollIntoView`（打在当前文档元素原型链上自带该方法的那一层）。
   */
  function spyScrollWithContent(): { seen: string[]; restore: () => void } {
    const seen: string[] = [];
    let proto: object | null = document.body;
    while (proto && !Object.hasOwn(proto, "scrollIntoView")) {
      proto = Object.getPrototypeOf(proto);
    }
    const holder = (proto ?? Element.prototype) as {
      scrollIntoView: (this: Element) => void;
    };
    const original = holder.scrollIntoView;
    holder.scrollIntoView = function (this: Element) {
      const switches = document.querySelectorAll(
        'section#permissions [role="switch"]',
      ).length;
      const own = this.querySelectorAll("[data-slot=item]").length;
      seen.push(`${this.id} · 权限 ${switches} 个开关 · 本节 ${own} 行`);
    };
    return {
      seen,
      restore: () => {
        holder.scrollIntoView = original;
      },
    };
  }

  test(
    "从旧地址带锚点进来：等上面各节的内容画出来再滚到目标节，不在空页上先滚",
    async () => {
      for (const [from, id, rows] of [
        ["/admin/enterprise", "sign-in", 2],
        ["/admin/identity-providers", "identity-providers", 2],
        ["/admin/permissions", "permissions", 14],
      ] as const) {
        const spy = spyScrollWithContent();
        try {
          const { finalHref } = await renderAt(from, "team-admin");
          expect(finalHref()).toBe(`/settings/team#${id}`);
          // 路由自己（TanStack 的 hash 滚动）在页面一挂上时就滚一次，那时各节还是空的。最后一次滚动必须发生在
          // 权限的 12 行和目标节自己的行都画出来之后：之后不会再有内容从上面挤进来把目标推下去。
          expect(spy.seen.at(-1)).toBe(
            `${id} · 权限 12 个开关 · 本节 ${rows} 行`,
          );
        } finally {
          spy.restore();
        }
        cleanup();
        appQueryClient.clear();
      }
    },
    TEST_MS * 2,
  );

  test(
    "部署设置页的返回按钮：团队版管理员回团队管理，本机评估的成员和个人版回账户与外观的关于",
    async () => {
      for (const [audience, label, href] of [
        ["team-admin", "团队管理", "/settings/team#setup"],
        ["team-member-local", "账户与外观", "/settings#about"],
        ["personal", "账户与外观", "/settings#about"],
      ] as const) {
        const { container, finalHref } = await renderAt(
          "/settings/setup",
          audience,
        );
        expect(finalHref()).toBe("/settings/setup");
        const back = [...container.querySelectorAll("a")].filter(
          (a) =>
            a.textContent?.trim() === label &&
            (a.getAttribute("href") ?? "").includes("#"),
        );
        expect(back.map((a) => a.getAttribute("href"))).toEqual([href]);
        cleanup();
        appQueryClient.clear();
      }
    },
    TEST_MS * 2,
  );

  test(
    "子页的返回按钮回团队管理的对应一节",
    async () => {
      for (const [page, hash, title] of [
        ["/settings/team/people", "people", "成员"],
        ["/settings/team/platform", "platform", "平台管理"],
        [
          "/settings/team/permissions/describe",
          "permissions",
          "用一句话描述谁能做什么",
        ],
      ] as const) {
        const { container, finalHref } = await renderAt(page, "team-admin");
        expect(finalHref()).toBe(page);
        expect(container.querySelector("h1")?.textContent).toBe(title);
        // 返回按钮是页头上文字为「团队管理」、带锚点的那个链接（侧栏里同名的话题链接不带锚点）。
        const back = [...container.querySelectorAll("a")].filter(
          (a) =>
            a.textContent?.trim() === "团队管理" &&
            (a.getAttribute("href") ?? "").includes("#"),
        );
        expect(back.map((a) => a.getAttribute("href"))).toEqual([
          `/settings/team#${hash}`,
        ]);
        cleanup();
        appQueryClient.clear();
      }
    },
    TEST_MS * 2,
  );
});
