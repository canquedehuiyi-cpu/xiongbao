import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMoreSidebarOnly } from "@/components/app-sidebar/app-sidebar";
import { SettingsSection } from "@/components/settings/settings-section";
import { useNavigationItems } from "@/lib/navigation";
import {
  ADVANCED_ANCHORS,
  TEAM_ANCHORS,
} from "@/lib/settings/approval-anchors";
import {
  type SectionAudience,
  useSettingsAudience,
} from "@/lib/settings/audience";
import { queryClient } from "@/query-client";
import { Route as SettingsRoute } from "@/routes/_authed/settings/route";
import { Route as SetupRoute } from "@/routes/_authed/settings/setup";
import { clearSkin, setSkin } from "@/skins/store";
import { editRoute } from "./route-sandbox";
import {
  AUDIENCES,
  type AudienceName,
  OfflineWebSocket,
  renderAt,
  spyScrollIntoView,
  stubFetchFor,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 门控（spec §10.2）：先是节组件本身，再是按六种受众锁住的整张矩阵（文件末尾）。
 */

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

/*
 * 读失败照旧重试一次（`QUERY_RETRIES`），只是不等那一秒：unknown-edition 的每次渲染都要等能力接口重试完，
 * 夹具里回 404 的读取也一样，整份矩阵四十来次渲染，光等重试就是几十秒。重试的次数和结果都不变。
 */
const queryDefaults = queryClient.getDefaultOptions();

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
  queryClient.setDefaultOptions({
    ...queryDefaults,
    queries: { ...queryDefaults.queries, retryDelay: 0 },
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  clearSkin();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  queryClient.setDefaultOptions(queryDefaults);
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const ADMIN_NOTE = "只有管理员看得到。改动对所有成员生效。";

function Ready() {
  return useSettingsAudience().ready ? <i data-testid="ready" /> : null;
}

/** 一节受众受限的、一节人人可见的，外加「受众读完」的标记。 */
function Page({ audience }: { audience: SectionAudience }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Ready />
      <SettingsSection id="open" title="人人可见">
        <p>开放内容</p>
      </SettingsSection>
      <SettingsSection
        audience={audience}
        description="说明文字"
        id="gated"
        title="受限的节"
      >
        <p>受限内容</p>
      </SettingsSection>
    </QueryClientProvider>
  );
}

async function readyView(audienceName: AudienceName, section: SectionAudience) {
  stubFetchFor(audienceName);
  const view = render(<Page audience={section} />);
  // 读失败的受众（unknown-edition）要等查询重试用完才算读完。
  await waitFor(() => expect(view.queryByTestId("ready")).not.toBeNull(), {
    timeout: 20000,
  });
  return view;
}

const TEAM_ADMIN: SectionAudience = { who: "team-admin", edition: "both" };

describe("受众不满足时不画", () => {
  test("成员看不到 team-admin 的节，人人可见的节还在", async () => {
    const view = await readyView("team-member", TEAM_ADMIN);
    expect(view.queryByText("受限内容")).toBeNull();
    expect(view.queryByText("受限的节")).toBeNull();
    expect(view.queryByText("开放内容")).not.toBeNull();
  });

  test("管理员看得到", async () => {
    const view = await readyView("team-admin", TEAM_ADMIN);
    expect(view.queryByText("受限内容")).not.toBeNull();
  });

  test("个人版看不到 team-admin 的节（即便是同一个管理员账号）", async () => {
    const view = await readyView("personal", TEAM_ADMIN);
    expect(view.queryByText("受限内容")).toBeNull();
  });

  test("edition 限定：team 的节个人版不画，personal 的节团队版不画", async () => {
    const team = await readyView("team-member", {
      who: "everyone",
      edition: "team",
    });
    expect(team.queryByText("受限内容")).not.toBeNull();
    cleanup();
    queryClient.clear();
    const personal = await readyView("personal", {
      who: "everyone",
      edition: "team",
    });
    expect(personal.queryByText("受限内容")).toBeNull();
    cleanup();
    queryClient.clear();
    const personalOnly = await readyView("personal", {
      who: "everyone",
      edition: "personal",
    });
    expect(personalOnly.queryByText("受限内容")).not.toBeNull();
  });

  test("读不到版本按团队版：管理员仍看得到 team-admin 的节", async () => {
    const view = await readyView("unknown-edition", TEAM_ADMIN);
    expect(view.queryByText("受限内容")).not.toBeNull();
  }, 30000);

  test("读不到版本按团队版：成员看不到 team-admin 的节，团队版的节照画，个人版的节不画", async () => {
    // §10.2：读不到版本「应等同团队版成员或管理员，看角色」。这里是成员那一半。
    const gated = await readyView("unknown-edition-member", TEAM_ADMIN);
    expect(gated.queryByText("受限内容")).toBeNull();
    expect(gated.queryByText("受限的节")).toBeNull();
    expect(gated.queryByText("开放内容")).not.toBeNull();
    cleanup();
    queryClient.clear();
    const team = await readyView("unknown-edition-member", {
      who: "everyone",
      edition: "team",
    });
    expect(team.queryByText("受限内容")).not.toBeNull();
    cleanup();
    queryClient.clear();
    const personal = await readyView("unknown-edition-member", {
      who: "everyone",
      edition: "personal",
    });
    expect(personal.queryByText("受限内容")).toBeNull();
  }, 60000);
});

test("ready 之前受众受限的节不出现，人人可见的节照常画", async () => {
  // 读取一直挂着：受众永远不 ready。
  globalThis.fetch = Object.assign(() => new Promise<Response>(() => {}), {
    preconnect: originalFetch.preconnect,
  });
  const view = render(<Page audience={TEAM_ADMIN} />);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(view.queryByTestId("ready")).toBeNull();
  expect(view.queryByText("受限的节")).toBeNull();
  expect(view.queryByText("受限内容")).toBeNull();
  expect(view.queryByText("开放内容")).not.toBeNull();
});

test("版本读到之前只在团队版的入口不出现（能力、团队 Bot），其余照常画", async () => {
  // 读取一直挂着：版本永远读不到结果。个人版不该看见「能力」「团队 Bot」一闪又消失。
  globalThis.fetch = Object.assign(() => new Promise<Response>(() => {}), {
    preconnect: originalFetch.preconnect,
  });
  function Entries() {
    const ids = [
      ...useNavigationItems().map((item) => item.id),
      ...useMoreSidebarOnly().map((item) => item.id),
    ];
    return <p data-testid="entries">{ids.join(" ")}</p>;
  }
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Entries />
    </QueryClientProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(view.getByTestId("entries").textContent).toBe(
    "bots tasks autonomous reachability connections pipelines plans settings approvals",
  );
});

describe("team-admin 的节描述", () => {
  test("描述前固定加「只有管理员看得到。改动对所有成员生效。」", async () => {
    const view = await readyView("team-admin", TEAM_ADMIN);
    const section = view.container.querySelector("section#gated");
    expect(section?.querySelector("p")?.textContent).toBe(
      `${ADMIN_NOTE}说明文字`,
    );
  });

  test("没有描述时只有这一句；人人可见的节不加", async () => {
    stubFetchFor("team-admin");
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Ready />
        <SettingsSection audience={TEAM_ADMIN} id="bare" title="无描述">
          <p>内容</p>
        </SettingsSection>
        <SettingsSection id="plain" description="普通说明" title="普通">
          <p>内容</p>
        </SettingsSection>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(view.queryByTestId("ready")).not.toBeNull());
    expect(view.container.querySelector("#bare p")?.textContent).toBe(
      ADMIN_NOTE,
    );
    expect(view.container.querySelector("#plain p")?.textContent).toBe(
      "普通说明",
    );
  });
});

test("id 落在节自己的 <section> 上，标题和内容都在它里面", async () => {
  const view = await readyView("team-admin", TEAM_ADMIN);
  const section = view.container.querySelector("section#gated");
  expect(section).not.toBeNull();
  expect(section?.querySelector("h2")?.textContent).toBe("受限的节");
  expect(section?.textContent).toContain("受限内容");
  expect(view.container.querySelectorAll("#gated")).toHaveLength(1);
});

describe("renderAt 夹具", () => {
  test("team-admin 经真实路由树：/plans 落到 /settings/plans", async () => {
    const { finalHref } = await renderAt("/plans", "team-admin");
    expect(finalHref()).toBe("/settings/plans");
  }, 60000);

  /*
   * 同 `settings-setup.test.tsx`：把真的部署设置路由挂到自己的小根上（`update` 原地改单例），用完不还原。从前同一个
   * bun 进程里后跑的文件拿到的就是这样一条路由（Task 29 修复轮：分片 5 里子页用例就卡在这一页）。现在改路由一律经
   * `editRoute`，测试里改的这条测试结束就还原；跨文件的那一半由 `route-sandbox.test.ts` 另起进程守着。
   *
   * 这两条有先后依赖：后一条只有排在前一条之后跑才有意义（用 `-t` 单跑后一条会白过），所以后一条开头先断言
   * 部署设置页又挂回了生成树里的父路由，证明前一条的改动确实还原过，而不是根本没改。
   */
  test("前一条测试改过真路由的接线、没还原……", () => {
    const root = createRootRoute({ component: Outlet });
    const settings = createRoute({
      path: "/settings",
      getParentRoute: () => root,
      component: Outlet,
    });
    const borrowed = editRoute(
      SetupRoute as unknown as { update: (options: unknown) => unknown },
      { id: "/setup", path: "/setup", getParentRoute: () => settings },
    );
    createRouter({
      routeTree: root.addChildren([settings.addChildren([borrowed as never])]),
      history: createMemoryHistory({ initialEntries: ["/settings/setup"] }),
    });
    expect(SetupRoute.options.getParentRoute?.()).toBe(settings as never);
  });

  test("……renderAt 照样走生成的那棵树", async () => {
    expect(SetupRoute.options.getParentRoute?.()).toBe(SettingsRoute);
    const { container, finalHref } = await renderAt(
      "/settings/setup",
      "team-admin",
    );
    expect(finalHref()).toBe("/settings/setup");
    expect(container.querySelector("h1")?.textContent ?? "").toBe("部署设置");
  }, 60000);

  test("角色是读出来的：管理员留在团队管理，成员被送回 /settings", async () => {
    // 管理后台的页都由旧地址表转走了（Task 27），拿只有团队版管理员进得去的团队管理来测。
    const admin = await renderAt("/settings/team", "team-admin");
    expect(admin.finalHref()).toBe("/settings/team");
    cleanup();
    queryClient.clear();
    const member = await renderAt("/settings/team", "team-member");
    expect(member.finalHref()).toBe("/settings");
  }, 60000);
});

/* -------------------- 审批与安全（Task 9，spec §5.3.3 前五项） -------------------- */

describe("审批与安全页", () => {
  test("页标题审批与安全；第一节只有一个选择：什么时候先问你", async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    expect(container.querySelector("h1")?.textContent).toBe("审批与安全");
    const first = container.querySelector(
      "section#my-approvals",
    ) as HTMLElement;
    expect(first.querySelector("h2")?.textContent).toBe("什么时候先问你");
    const important = within(first).getByRole("radio", {
      name: /只在重要的事上问我/,
    }) as HTMLInputElement;
    const everything = within(first).getByRole("radio", {
      name: /改动前先问我/,
    }) as HTMLInputElement;
    // 夹具里的这个人选了「改动前先问我」。
    expect(important.checked).toBe(false);
    expect(everything.checked).toBe(true);
    // 不管选哪个都不变的几件一直写在外面，不收起来。
    expect(first.textContent).toContain("不管选哪个，这几件不会变");
    expect(first.textContent).toContain("付款和账号安全设置的改动");
    // 自动审查、运行命令的档位不在第一眼里。
    expect(first.querySelector('[role="switch"]')).toBeNull();
    expect(first.textContent).not.toContain("自动审查");
    expect(container.textContent).not.toContain("自动审核");
    expect(container.textContent).not.toContain("员工动手之前");
    expect(container.textContent).not.toContain("做任何改动前都先问我");
  }, 60000);

  test("没有「等你处理」，也没有「团队设置……在 管理 → 审批」的提示（D02、D03）", async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    expect(container.textContent).not.toContain("等你处理");
    expect(container.textContent).not.toContain("管理 → 审批");
    expect(container.textContent).not.toContain("团队设置、共享账号申请");
  }, 60000);

  test("高级设置和团队的几节默认收着，点开才看得到", async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    const folded = (id: string) =>
      container.querySelector(`section#${id}`)?.closest("[hidden]") !== null;
    for (const id of ["my-approvals", "granted", "audit"])
      expect({ id, folded: folded(id) }).toEqual({ id, folded: false });
    for (const id of [...ADVANCED_ANCHORS, ...TEAM_ANCHORS]) {
      // 「其他生效的规则」只在有的时候才画。
      if (id === "other-rules") continue;
      expect({ id, folded: folded(id) }).toEqual({ id, folded: true });
    }
    await userEvent.click(
      within(container).getByRole("button", { name: /^高级设置/ }),
    );
    expect(folded("more-approvals")).toBe(false);
    expect(folded("team-approvals")).toBe(true);
  }, 60000);

  test("节的锚点：什么时候先问你、已给的授权、审计记录，再是高级设置里的几节和管理员的团队节", async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    const ids = [...container.querySelectorAll("section[id]")].map(
      (node) => node.id,
    );
    expect(ids).toEqual([
      "my-approvals",
      "granted",
      "audit",
      "more-approvals",
      "my-rules",
      "shared-consents",
      "team-approvals",
      "always-ask",
      "desktop-words",
      "team-rules",
      "boundaries",
      "records",
      "what-if",
    ]);
    expect(container.querySelector("section#my-rules h2")?.textContent).toBe(
      "对所有员工生效的规则",
    );
    expect(container.querySelector("section#audit h2")?.textContent).toBe(
      "审计记录",
    );
  }, 60000);

  test("共享给你的员工只在团队版画（▲）", async () => {
    const member = await renderAt("/settings/approvals", "team-member");
    expect(
      member.container.querySelector("section#shared-consents"),
    ).not.toBeNull();
    cleanup();
    queryClient.clear();
    const personal = await renderAt("/settings/approvals", "personal");
    expect(
      personal.container.querySelector("section#my-approvals"),
    ).not.toBeNull();
    expect(
      personal.container.querySelector("section#shared-consents"),
    ).toBeNull();
    expect(personal.container.textContent).not.toContain("共享给你的员工");
  }, 60000);

  test("审计记录一行：个人版所有人看得到；团队版只有管理员看得到（D11）", async () => {
    const row = (container: HTMLElement) =>
      container.querySelector("section#audit a");
    const personal = await renderAt("/settings/approvals", "personal");
    expect(row(personal.container)?.getAttribute("href")).toBe(
      "/settings/approvals/audit",
    );
    cleanup();
    queryClient.clear();
    const admin = await renderAt("/settings/approvals", "team-admin");
    expect(row(admin.container)?.getAttribute("href")).toBe(
      "/settings/approvals/audit",
    );
    cleanup();
    queryClient.clear();
    const member = await renderAt("/settings/approvals", "team-member");
    expect(
      member.container.querySelector("section#my-approvals"),
    ).not.toBeNull();
    expect(member.container.querySelector("section#audit")).toBeNull();
    expect(member.container.textContent).not.toContain("审计记录");
  }, 120000);

  test("地址里的锚点滚到对应的节，那一节收着时先展开", async () => {
    const { scrolled, restore } = spyScrollIntoView();
    try {
      const { container } = await renderAt(
        "/settings/approvals#my-rules",
        "team-admin",
      );
      await waitFor(() => expect(scrolled).toContain("my-rules"));
      expect(
        container.querySelector("section#my-rules")?.closest("[hidden]"),
      ).toBeNull();
      expect(
        container.querySelector("section#team-rules")?.closest("[hidden]"),
      ).not.toBeNull();
    } finally {
      restore();
    }
  }, 60000);
});

/* -------------------- §10.2 门控矩阵：六种受众全部锁住（Task 29） -------------------- */

/*
 * 每种受众各三条：入口（设置侧栏、我 菜单、工作台列表、首页磁贴，外加经典皮肤的侧栏和账户菜单）、七个话题页
 * 各有哪些节、每个子页打开或被送回哪里。期望值按设计稿 §5.2、§5.3 的 ★◆▲ 写成表，不从实现里抄。
 * 「不出现」都靠整列比较：先确认页面画完（标题或导航在），再拿整份清单去比，多一项少一项都会失败。
 * 读不到版本按团队版（§3.3），所以 unknown-edition（管理员账号）的期望就是团队版管理员的期望，
 * unknown-edition-member（成员账号）的期望就是团队版成员的期望（§10.2「看角色」）。
 */

const isTeamAdmin = (audience: AudienceName) =>
  audience === "team-admin" || audience === "unknown-edition";
const isPersonal = (audience: AudienceName) => audience === "personal";

const linksIn = (root: Element | null | undefined): string[] =>
  [...(root?.querySelectorAll("a") ?? [])].map(
    (link) => link.getAttribute("href") ?? "",
  );
const sectionIds = (container: Element): string[] =>
  [...container.querySelectorAll("section[id]")].map((node) => node.id);
const h1Of = (container: Element) =>
  container.querySelector("h1")?.textContent?.trim() ?? "";

/** 经典皮肤：账户里存的皮肤是经典，浏览器的那份缓存也先换成经典。 */
const CLASSIC = {
  reads: {
    "/api/settings/preferences": {
      preferences: {
        messageListEmphasis: "thread",
        selfHostBannerDismissed: true,
        skin: "classic",
        proactive: "on",
        nextStepSuggestions: true,
      },
    },
  },
};

type Entrances = {
  settingsSidebar: string[];
  /** 侧栏里挂部署设置待办数的那一项（§5.2）。 */
  setupBadgeOn: string[];
  workCommon: string[];
  workMore: string[];
  tiles: string[];
  meMenu: string[];
  meList: string[];
  classicPrimary: string[];
  classicMore: string[];
  classicAccount: string[];
};

async function entrancesFor(audience: AudienceName): Promise<Entrances> {
  const settings = await renderAt("/settings", audience);
  expect(h1Of(settings.container)).toBe("账户与外观");
  const sidebar = settings.container.querySelector('[aria-label="设置导航"]');
  const settingsSidebar = linksIn(sidebar);
  const setupBadgeOn = [...(sidebar?.querySelectorAll("a") ?? [])]
    .filter((link) => link.textContent?.includes("项待设置"))
    .map((link) => link.getAttribute("href") ?? "");
  cleanup();
  queryClient.clear();

  const workbench = await renderAt("/workbench", audience);
  const workNav = workbench.container.querySelector('nav[aria-label="工作台"]');
  expect(workNav).not.toBeNull();
  const apps = workbench.container.querySelector(
    '[aria-labelledby="workbench-apps-title"]',
  );
  expect(apps).not.toBeNull();
  const workCommon = linksIn(
    workNav?.querySelector('[aria-labelledby="workbench-list-common"]'),
  );
  const workMore = linksIn(
    workNav?.querySelector('[aria-labelledby="workbench-list-more"]'),
  );
  const tiles = linksIn(apps);
  cleanup();
  queryClient.clear();

  const me = await renderAt("/me", audience);
  const mePage = me.container.querySelector("[data-me-page]");
  expect(mePage).not.toBeNull();
  const meMenu = linksIn(mePage);
  const meList = linksIn(me.container.querySelector('nav[aria-label="我"]'));
  cleanup();
  queryClient.clear();

  setSkin("classic");
  const classic = await renderAt("/pipelines", audience, CLASSIC);
  const primary = classic.container.querySelector('nav[aria-label="主导航"]');
  expect(primary).not.toBeNull();
  const classicPrimary = linksIn(primary);
  // 打开的是 /pipelines，「更多」那一折自己展开。
  const classicMore = linksIn(
    classic.container.querySelector('nav[aria-label="更多入口"]'),
  );
  const view = within(classic.container);
  await userEvent.click(await view.findByRole("button", { name: /^账户：/ }));
  const menu = await within(document.body).findByRole("menu");
  const classicAccount = within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent?.trim() ?? "");
  clearSkin();

  return {
    settingsSidebar,
    setupBadgeOn,
    workCommon,
    workMore,
    tiles,
    meMenu,
    meList,
    classicPrimary,
    classicMore,
    classicAccount,
  };
}

function expectedEntrances(audience: AudienceName): Entrances {
  const admin = isTeamAdmin(audience);
  const personal = isPersonal(audience);
  return {
    // §5.2 设置侧栏：团队管理只给团队版管理员。
    settingsSidebar: [
      "/",
      "/settings",
      "/settings/models",
      "/settings/approvals",
      "/settings/connections",
      "/settings/devices",
      "/settings/notifications",
      ...(admin ? ["/settings/team"] : []),
    ],
    // 部署设置的待办数：团队版管理员挂在团队管理上；个人版和 localEvaluation 的成员挂在账户与外观上。
    setupBadgeOn: admin
      ? ["/settings/team"]
      : personal || audience === "team-member-local"
        ? ["/settings"]
        : [],
    // §5.2 工作台列表栏：个人版去掉「能力」（A04）和「团队 Bot」（A07）。
    workCommon: [
      "/tasks",
      "/autonomous",
      "/reachability",
      ...(personal ? [] : ["/capabilities"]),
      "/settings/connections/apps",
    ],
    workMore: ["/pipelines", ...(personal ? [] : ["/team-bots"]), "/approvals"],
    // §5.2 工作台首页：个人版不显示能力（A12）和团队 Bot（A14）；管理磁贴只给团队版管理员（A16–A18）。
    tiles: [
      "/tasks",
      "/autonomous",
      "/reachability",
      "/bots",
      ...(personal ? [] : ["/capabilities"]),
      "/settings/connections/apps",
      "/pipelines",
      ...(personal ? [] : ["/team-bots"]),
      "/approvals",
      ...(admin
        ? [
            "/settings/models#team-models",
            "/settings/approvals/audit",
            "/settings/team/platform",
          ]
        : []),
    ],
    // §5.2「我」页面：人人一样，没有「管理」（A27）。
    meMenu: [
      "/settings#about-you",
      "/bots/agent-avatar",
      "/settings/devices",
      "/settings/approvals",
      "/settings/notifications",
      "/settings/plans",
      "/settings#appearance",
      "/settings",
    ],
    // 列表栏里的「我」：个人资料、外观是设置页某一段的捷径，只在页面上列。
    meList: [
      "/me",
      "/bots/agent-avatar",
      "/settings/devices",
      "/settings/approvals",
      "/settings/notifications",
      "/settings/plans",
      "/settings",
    ],
    // A29：经典皮肤跟随同一份 `NAVIGATION`。
    classicPrimary: [
      "/tasks",
      "/autonomous",
      "/reachability",
      "/bots",
      ...(personal ? [] : ["/capabilities"]),
      "/settings/connections/apps",
    ],
    classicMore: [
      "/pipelines",
      ...(personal ? [] : ["/team-bots"]),
      "/approvals",
    ],
    // A31、A32：经典皮肤账户菜单人人一样，没有「管理」。「退出登录」只在明确不是本机试用（能力接口说
    // localEvaluation 为 false）时给：localEvaluation 的成员和读不到能力接口的都没有，这不归版本门控管。
    classicAccount: [
      "我的分身",
      "套餐与用量Team",
      "设置",
      "主题",
      "语言",
      ...(audience === "team-member-local" ||
      audience === "unknown-edition" ||
      audience === "unknown-edition-member"
        ? []
        : ["退出登录"]),
    ],
  };
}

type TopicPage = {
  href: string;
  sections: string[];
  /** 账户与外观 › 关于 里有没有「部署设置」一行（§5.3.1）。 */
  setupRow?: boolean;
  /** 连接与技能 › 密钥的节名（§5.3.4：◆ 你的密钥，★ 团队的密钥）。 */
  keysTitle?: string | null;
};

const TOPIC_PAGES = [
  "/settings",
  "/settings/models",
  "/settings/approvals",
  "/settings/connections",
  "/settings/devices",
  "/settings/notifications",
  "/settings/team",
] as const;

async function topicPageFor(
  path: (typeof TOPIC_PAGES)[number],
  audience: AudienceName,
): Promise<TopicPage> {
  const { container, finalHref } = await renderAt(path, audience);
  expect(h1Of(container)).not.toBe("");
  const page: TopicPage = {
    href: finalHref(),
    sections: sectionIds(container),
  };
  if (path === "/settings") {
    page.setupRow =
      container.querySelector('section#about a[href="/settings/setup"]') !==
      null;
  }
  if (path === "/settings/connections") {
    page.keysTitle =
      container.querySelector("section#keys h2")?.textContent ?? null;
  }
  return page;
}

const ACCOUNT_SECTIONS = [
  "about-you",
  "appearance",
  "hotkeys",
  "plan",
  "about",
];

function expectedTopicPage(
  path: (typeof TOPIC_PAGES)[number],
  audience: AudienceName,
): TopicPage {
  const admin = isTeamAdmin(audience);
  const personal = isPersonal(audience);
  switch (path) {
    case "/settings":
      return {
        href: path,
        sections: ACCOUNT_SECTIONS,
        // 部署设置一行只在个人版，或 maySetUp 的非管理员（团队版管理员从团队管理进）。
        setupRow: personal || audience === "team-member-local",
      };
    case "/settings/models":
      return {
        href: path,
        sections: [
          "model-status",
          "model-library",
          "components",
          ...(admin ? ["team-models"] : []),
        ],
      };
    case "/settings/approvals":
      return {
        href: path,
        sections: [
          "my-approvals",
          "granted",
          // 个人版所有人看自己的；团队版只有管理员看到这一行。
          ...(personal || admin ? ["audit"] : []),
          "more-approvals",
          "my-rules",
          // ▲ 只在团队版。
          ...(personal ? [] : ["shared-consents"]),
          ...(admin
            ? [
                "team-approvals",
                "always-ask",
                "desktop-words",
                "team-rules",
                "boundaries",
                "records",
                "what-if",
              ]
            : []),
        ],
      };
    case "/settings/connections":
      return {
        href: path,
        sections: [
          "apps",
          "app-status",
          "skills",
          "learning",
          "logins",
          // ◆ 个人版本人的一节，★ 团队版管理员的一节；团队版成员没有。
          ...(personal || admin ? ["keys"] : []),
        ],
        keysTitle: personal ? "你的密钥" : admin ? "团队的密钥" : null,
      };
    case "/settings/devices":
      return {
        href: path,
        sections: [
          "my-devices",
          ...(personal ? ["this-computer", "this-computer-folders"] : []),
          ...(admin ? ["team-computers", "network", "idle"] : []),
        ],
      };
    case "/settings/notifications":
      return {
        href: path,
        sections: ["check-ins", ...(admin ? ["team-check-ins"] : [])],
      };
    case "/settings/team":
      // 只团队版管理员；别人被送回账户与外观。
      return admin
        ? {
            href: path,
            sections: [
              "people",
              "permissions",
              "app-quota",
              "sign-in",
              "identity-providers",
              "platform",
              "setup",
            ],
          }
        : { href: "/settings", sections: ACCOUNT_SECTIONS };
  }
}

type Subpage = {
  href: string;
  /** 子页里受众受限的内容（§5.3 子页的 ★▲）。 */
  sections?: string[];
  playground?: boolean;
  connectorsForBots?: boolean;
  skillsTitle?: string | null;
};

const SUBPAGES = [
  "/settings/plans",
  "/settings/about",
  "/settings/setup",
  "/settings/models/components",
  "/settings/models/components/weekly-report",
  "/settings/models/playground",
  "/settings/approvals/audit",
  "/settings/approvals/guidance",
  "/settings/approvals/describe",
  "/settings/approvals/boundaries",
  "/settings/approvals/boundaries/new",
  "/settings/approvals/boundaries/0",
  "/settings/approvals/what-if",
  "/settings/connections/apps",
  "/settings/connections/apps/notion",
  "/settings/connections/apps/notion/tools/search",
  "/settings/connections/apps/notion/bots/agent-analyst",
  "/settings/connections/apps/browse/composio",
  "/settings/connections/apps/browse/arcade",
  "/settings/connections/skills",
  "/settings/connections/skills/new",
  "/settings/connections/skills/triage",
  "/settings/connections/logins",
  "/settings/connections/keys",
  "/settings/connections/keys/new",
  "/settings/team/people",
  "/settings/team/permissions/describe",
  "/settings/team/platform",
  "/team-bots",
  "/capabilities",
  "/capabilities/knowledge",
] as const;

type SubpagePath = (typeof SUBPAGES)[number];

async function subpageFor(
  path: SubpagePath,
  audience: AudienceName,
): Promise<Subpage> {
  const { container, finalHref } = await renderAt(path, audience);
  expect([path, h1Of(container)]).not.toEqual([path, ""]);
  const page: Subpage = { href: finalHref() };
  if (path === "/settings/models/components") {
    page.playground =
      container.querySelector('a[href="/settings/models/playground"]') !== null;
  }
  if (path === "/settings/models/components/weekly-report") {
    page.sections = sectionIds(container);
  }
  if (path === "/settings/connections/apps") {
    page.sections = sectionIds(container);
    page.connectorsForBots = [...container.querySelectorAll("h2")].some(
      (node) => node.textContent === "员工可用的连接器",
    );
  }
  if (path === "/settings/connections/skills") {
    page.skillsTitle =
      container.querySelector("section#team-skills h2")?.textContent ?? null;
  }
  return page;
}

function expectedSubpage(path: SubpagePath, audience: AudienceName): Subpage {
  const admin = isTeamAdmin(audience);
  const personal = isPersonal(audience);
  const stays = { href: path };
  /** ★ 团队版管理员的子页：个人版一律回 /settings，团队版成员回话题页。 */
  const teamAdminPage = (fallback: string) =>
    admin ? stays : { href: personal ? "/settings" : fallback };
  /** 个人版人人进得去，团队版只有管理员。 */
  const adminOrPersonal = (fallback: string) =>
    admin || personal ? stays : { href: fallback };
  switch (path) {
    case "/settings/plans":
    case "/settings/about":
    case "/settings/connections/apps/notion":
    case "/settings/connections/logins":
    case "/capabilities/knowledge":
      return stays;
    case "/settings/setup":
      // 管理员（个人版那一个人也是管理员）或 localEvaluation；别人回账户与外观。
      return admin || personal || audience === "team-member-local"
        ? stays
        : { href: "/settings" };
    case "/settings/models/components":
      // ★ 试验台按钮只在团队版管理员的列表页上。
      return { ...stays, playground: admin };
    case "/settings/models/components/weekly-report":
      // ★ 详情页的「配置」一节。
      return { ...stays, sections: admin ? ["config"] : [] };
    case "/settings/models/playground":
      return teamAdminPage("/settings/models");
    case "/settings/approvals/audit":
      return adminOrPersonal("/settings/approvals");
    case "/settings/approvals/guidance":
    case "/settings/approvals/describe":
    case "/settings/approvals/boundaries":
    case "/settings/approvals/boundaries/new":
    case "/settings/approvals/boundaries/0":
    case "/settings/approvals/what-if":
      return teamAdminPage("/settings/approvals");
    case "/settings/connections/apps":
      return {
        ...stays,
        // ▲ 我的应用（`#own-apps`）、给成员看的站点预置（`#site-presets`，管理员在管理那一节里看）、员工
        // 可用的连接器（`#connectors`）；★ 站点预置的管理、只用已批准的 MCP 服务器。
        sections: [
          ...(personal ? [] : ["own-apps"]),
          ...(personal || admin ? [] : ["site-presets"]),
          ...(personal ? [] : ["connectors"]),
          ...(admin ? ["team-apps", "mcp-servers"] : []),
        ],
        connectorsForBots: !personal,
      };
    case "/settings/connections/apps/notion/tools/search":
    case "/settings/connections/apps/notion/bots/agent-analyst":
      // U06、U07：团队版管理员画这一页，别人回这个应用自己的页。
      return admin ? stays : { href: "/settings/connections/apps/notion" };
    case "/settings/connections/apps/browse/composio":
      // 人人都能进：添加的应用进看的人自己的「我的应用」（own-apps 规格 §5.6）。
      return stays;
    case "/settings/connections/apps/browse/arcade":
      // 夹具里 Arcade 没接入：进得去的人被页面自己送回连接，团队版落在站点预置那一节的锚点上。
      return {
        href: personal
          ? "/settings/connections/apps"
          : "/settings/connections/apps#team-apps",
      };
    case "/settings/connections/skills":
      // ★ 团队的技能；个人版这一节叫「技能管理」，给那一个人。
      return {
        ...stays,
        skillsTitle: admin ? "团队的技能" : personal ? "技能管理" : null,
      };
    case "/settings/connections/skills/new":
    case "/settings/connections/skills/triage":
      return adminOrPersonal("/settings/connections/skills");
    case "/settings/connections/keys":
    case "/settings/connections/keys/new":
      return adminOrPersonal("/settings/connections");
    case "/settings/team/people":
    case "/settings/team/permissions/describe":
    case "/settings/team/platform":
      // 成员先被送到团队管理，再从那里被送回账户与外观。
      return admin ? stays : { href: "/settings" };
    case "/team-bots":
      // U63、R08：个人版没有团队 Bot（`teamBots` 固定关）。
      return personal ? { href: "/bots" } : stays;
    case "/capabilities":
      // P01：团队版默认页签是插件（能力市场，设计 §5.1）；个人版没有市场，仍是知识库（U61）。
      return {
        href: personal ? "/capabilities/knowledge" : "/capabilities/plugins",
      };
  }
}

/**
 * 矩阵各条用例实际量到的结果，按受众存下，「unknown-edition 等同团队版管理员」「unknown-edition-member 等同
 * 团队版成员」直接拿来比，不再渲染一遍。
 * 单独跑那一条（`-t`）时这里是空的，它就自己量。
 */
type Measured = {
  entrances: Entrances;
  topics: Record<string, TopicPage>;
  subpages: Record<string, Subpage>;
};
const measured = new Map<AudienceName, Partial<Measured>>();

function remember<K extends keyof Measured>(
  audience: AudienceName,
  kind: K,
  value: Measured[K],
): Measured[K] {
  measured.set(audience, { ...measured.get(audience), [kind]: value });
  return value;
}

async function measureEntrances(audience: AudienceName): Promise<Entrances> {
  const entrances = await entrancesFor(audience);
  cleanup();
  queryClient.clear();
  return remember(audience, "entrances", entrances);
}

async function measureTopics(
  audience: AudienceName,
): Promise<Record<string, TopicPage>> {
  const seen: Record<string, TopicPage> = {};
  for (const path of TOPIC_PAGES) {
    seen[path] = await topicPageFor(path, audience);
    cleanup();
    queryClient.clear();
  }
  return remember(audience, "topics", seen);
}

async function measureSubpages(
  audience: AudienceName,
): Promise<Record<string, Subpage>> {
  const seen: Record<string, Subpage> = {};
  for (const path of SUBPAGES) {
    seen[path] = await subpageFor(path, audience);
    cleanup();
    queryClient.clear();
  }
  return remember(audience, "subpages", seen);
}

describe("§10.2 门控矩阵", () => {
  for (const audience of AUDIENCES) {
    test(`${audience}：侧栏、我 菜单、工作台列表、首页磁贴`, async () => {
      expect(await measureEntrances(audience)).toEqual(
        expectedEntrances(audience),
      );
    }, 120000);

    test(`${audience}：七个话题页各有哪些节（按 §5.3 ★◆▲）`, async () => {
      const want: Record<string, TopicPage> = {};
      for (const path of TOPIC_PAGES) {
        want[path] = expectedTopicPage(path, audience);
      }
      expect(await measureTopics(audience)).toEqual(want);
    }, 180000);

    test(`${audience}：每个子页打开或被送回哪里`, async () => {
      const want: Record<string, Subpage> = {};
      for (const path of SUBPAGES) {
        want[path] = expectedSubpage(path, audience);
      }
      expect(await measureSubpages(audience)).toEqual(want);
    }, 300000);
  }

  test("unknown-edition 等同团队版管理员", async () => {
    // 读不到版本按团队版（§3.3）：同一个管理员账号，能力接口 500 时量到的和团队版管理员完全一样。比的是上面矩阵
    // 实际量到的结果（期望表里两者本来就是同一份，那样比不出东西）。
    const of = (audience: AudienceName) => measured.get(audience) ?? {};
    const admin =
      of("team-admin").entrances ?? (await measureEntrances("team-admin"));
    const unknown =
      of("unknown-edition").entrances ??
      (await measureEntrances("unknown-edition"));
    const { classicAccount: adminAccount, ...adminRest } = admin;
    const { classicAccount: unknownAccount, ...unknownRest } = unknown;
    expect(unknownRest).toEqual(adminRest);
    // 唯一的差别不是版本门控：读不到能力接口就不知道是不是本机试用，「退出登录」不给（`useSignOutOffered`）。
    expect(adminAccount).toContain("退出登录");
    expect(unknownAccount).toEqual(
      adminAccount.filter((item) => item !== "退出登录"),
    );
    expect(unknown.settingsSidebar).toContain("/settings/team");
    expect(
      of("unknown-edition").topics ?? (await measureTopics("unknown-edition")),
    ).toEqual(of("team-admin").topics ?? (await measureTopics("team-admin")));
    expect(
      of("unknown-edition").subpages ??
        (await measureSubpages("unknown-edition")),
    ).toEqual(
      of("team-admin").subpages ?? (await measureSubpages("team-admin")),
    );
  }, 600000);

  test("unknown-edition-member 等同团队版成员", async () => {
    // §10.2：读不到版本「应等同团队版成员或管理员，看角色」。同一个成员账号，能力接口 500 时量到的和团队版成员
    // 完全一样；比的是矩阵实际量到的结果。
    const of = (audience: AudienceName) => measured.get(audience) ?? {};
    const member =
      of("team-member").entrances ?? (await measureEntrances("team-member"));
    const unknown =
      of("unknown-edition-member").entrances ??
      (await measureEntrances("unknown-edition-member"));
    const { classicAccount: memberAccount, ...memberRest } = member;
    const { classicAccount: unknownAccount, ...unknownRest } = unknown;
    expect(unknownRest).toEqual(memberRest);
    // 同管理员那一条：唯一的差别是读不到能力接口就不给「退出登录」，不归版本门控管。
    expect(memberAccount).toContain("退出登录");
    expect(unknownAccount).toEqual(
      memberAccount.filter((item) => item !== "退出登录"),
    );
    expect(unknown.settingsSidebar).not.toContain("/settings/team");
    expect(
      of("unknown-edition-member").topics ??
        (await measureTopics("unknown-edition-member")),
    ).toEqual(of("team-member").topics ?? (await measureTopics("team-member")));
    expect(
      of("unknown-edition-member").subpages ??
        (await measureSubpages("unknown-edition-member")),
    ).toEqual(
      of("team-member").subpages ?? (await measureSubpages("team-member")),
    );
  }, 600000);
});
