import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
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
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { NewCustomAppPage } from "@/components/settings/new-custom-app-page";
import { OwnAppsSection } from "@/components/settings/own-apps-section";
import { authKeys } from "@/lib/auth/queries";
import type { PluginServer, PluginsPage } from "@/lib/plugins/queries";

/**
 * 团队版普通用户在 设置 › 连接与技能 › 应用 上看到的两节（规格 §5.6）：「我的应用」能添加、设置、删除自己的
 * 应用；「站点预置」是管理员加的，连自己的账号、装给员工。
 *
 * 同 `plugin-curated-row-key.test.tsx` 的做法：`GlobalRegistrator`、`cleanup`、不重试的 `QueryClient`、
 * 换掉 `fetch`，请求一个都不出进程。能力接口答 404，按团队版读。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

const OWN_ID = "own-7f1c2d9e";

function server(overrides: Partial<PluginServer>): PluginServer {
  return {
    id: "x",
    title: "x",
    logo: null,
    vendor: "example.com",
    url: "https://example.com/mcp",
    summary: "",
    docsUrl: "",
    provenance: "first-party",
    hasCredential: true,
    toolsRefreshedAt: null,
    lastError: null,
    addedBy: "someone@example.com",
    dynamicClient: false,
    adminConnectOnly: false,
    authScheme: null,
    tools: [],
    withdrawn: [],
    ...overrides,
  };
}

const own = server({
  id: OWN_ID,
  title: "我的笔记",
  summary: "读写你的笔记。",
  provenance: "custom",
  mine: true,
});

const preset = server({
  id: "team:cloudflare-docs",
  title: "Cloudflare 文档",
  summary: "查 Cloudflare 的文档。",
  mine: false,
});

let page: PluginsPage;
let requests: { method: string; path: string; body: unknown }[] = [];
/** 下一次写请求的答复；null 时照常成功。 */
let nextWrite: { status: number; error: string } | null = null;
/** 存令牌还要失败几次。 */
let tokenFailures = 0;
const originalFetch = global.fetch;

beforeEach(() => {
  requests = [];
  nextWrite = null;
  tokenFailures = 0;
  page = {
    catalogue: [
      {
        key: "linear",
        title: "Linear",
        vendor: "linear.app",
        summary: "读写 Linear 的事项。",
        docsUrl: "",
        auth: "user-oauth",
        perInstance: false,
      },
      {
        key: "cloudflare-docs",
        title: "Cloudflare 文档",
        vendor: "cloudflare.com",
        summary: "查 Cloudflare 的文档。",
        docsUrl: "",
        auth: "none",
        perInstance: false,
      },
    ],
    servers: [own, preset],
    skills: [],
    botsMayCallBack: true,
    redirectUri: null,
    composioConfigured: false,
  } as PluginsPage;
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input).split("?")[0] ?? "";
      const method = init?.method ?? "GET";
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method !== "GET") {
        requests.push({
          method,
          path,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (nextWrite)
          return json({ error: nextWrite.error }, nextWrite.status);
        if (path.endsWith("/token") && tokenFailures > 0) {
          tokenFailures -= 1;
          return json({ error: "令牌没存上。" }, 500);
        }
        if (method === "DELETE") {
          page = {
            ...page,
            servers: page.servers.filter(
              (row) =>
                `/api/plugins/servers/${encodeURIComponent(row.id)}` !== path,
            ),
          };
          return json({ ok: true });
        }
        return json({ server: own });
      }
      if (path === "/api/plugins") return json(page);
      if (path === "/api/plugins/connections") {
        return json({ connections: [], redirectUri: null });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
});

function renderAsMember(
  at = "/settings/connections/apps/",
  target: "own" | "preset" = "own",
) {
  const rootRoute = createRootRoute({ component: Outlet });
  const list = createRoute({
    path: "/settings/connections/apps/",
    getParentRoute: () => rootRoute,
    component: OwnAppsSection,
  });
  const app = createRoute({
    path: "/settings/connections/apps/$key",
    getParentRoute: () => rootRoute,
    component: () => null,
  });
  const add = createRoute({
    path: "/settings/connections/apps/new",
    getParentRoute: () => rootRoute,
    component: () => <NewCustomAppPage target={target} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([list, app, add]),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(authKeys.currentUser(), {
    id: "member-1",
    email: "member@example.com",
    role: "member",
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** 一节：按锚点找，再确认标题，免得找到同名的另一节。 */
async function sectionOf(
  view: ReturnType<typeof render>,
  id: string,
  title: string,
): Promise<HTMLElement> {
  const section = await waitFor(() => {
    const found = view.container.querySelector<HTMLElement>(`section#${id}`);
    if (!found) throw new Error(`no section #${id}`);
    return found;
  });
  expect(within(section).getByRole("heading", { level: 2 }).textContent).toBe(
    title,
  );
  return section;
}

test("a member sees 我的应用 and 站点预置 and can open the add dialog", async () => {
  const view = renderAsMember();

  const mine = await sectionOf(view, "own-apps", "我的应用");
  const presets = await sectionOf(view, "site-presets", "站点预置");
  expect(within(mine).getByText("我的笔记")).toBeTruthy();
  expect(within(mine).queryByText("Cloudflare 文档")).toBeNull();
  expect(within(presets).getByText("Cloudflare 文档")).toBeTruthy();
  expect(within(presets).queryByText("我的笔记")).toBeNull();
  // 自己的应用打开它自己的那一行，不是目录键。
  expect(
    within(mine)
      .getByRole("link", { name: "设置 我的笔记" })
      .getAttribute("href"),
  ).toBe(`/settings/connections/apps/${OWN_ID}`);
  // 给普通用户看的话里没有内部词。
  expect(view.container.textContent).not.toMatch(/部署|OAuth|租户/);

  fireEvent.click(within(mine).getByRole("button", { name: "添加应用" }));
  const dialog = await view.findByRole("dialog");
  // 从目录：站点已经提供了的不再列，自己加过的也不列。
  expect(within(dialog).getByText("Linear")).toBeTruthy();
  expect(within(dialog).queryByText("Cloudflare 文档")).toBeNull();
  // 按地址添加是单独一页，不在对话框里填。
  expect(
    within(dialog)
      .getByRole("link", { name: /^按地址添加/ })
      .getAttribute("href"),
  ).toBe("/settings/connections/apps/new");
});

test("a preset on the site's own account does not keep its entry out of the add dialog", async () => {
  // 用户 2026-12-04 定：成员装不上用站点账号的预置，可以另加自己的一份。
  page = {
    ...page,
    servers: [
      own,
      { ...preset, catalogueKey: "cloudflare-docs", siteAccount: true },
    ],
  };
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  fireEvent.click(within(mine).getByRole("button", { name: "添加应用" }));
  const dialog = await view.findByRole("dialog");
  expect(within(dialog).getByText("Cloudflare 文档")).toBeTruthy();
});

test("a vendor's refusal on an own app reads as Chinese", async () => {
  // 服务器记下的厂商拒绝是英文（模型和日志读原文），行上画中文。
  page = {
    ...page,
    servers: [
      {
        ...own,
        lastError:
          "The vendor rejected this credential (401). For a connector reached as the person asking, reconnecting the account is the usual fix; if it persists, the scopes it was granted may not cover this server.",
      },
      preset,
    ],
  };
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  expect(within(mine).getByTestId(`own-app-${OWN_ID}`).textContent).toContain(
    "对方不接受你的账号或访问令牌（401）。",
  );
  expect(mine.textContent).not.toContain("The vendor");
});

test("a preset on the site's account tells a member they can add their own", async () => {
  page = {
    ...page,
    servers: [own, { ...preset, siteAccount: true, canConnect: false }],
  };
  const view = renderAsMember();
  const presets = await sectionOf(view, "site-presets", "站点预置");
  const row = within(presets).getByTestId("preset-team:cloudflare-docs");
  expect(row.textContent).toContain("只给管理员的员工用");
  expect(row.textContent).toContain("加一份你自己的");
  // 直接落到应用页上加自己那一份的地方。
  expect(row.getAttribute("href")).toBe(
    "/settings/connections/apps/team%3Acloudflare-docs#app-settings",
  );
});

test("a member adds a catalogue entry to their own apps", async () => {
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  fireEvent.click(within(mine).getByRole("button", { name: "添加应用" }));
  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "添加 Linear" }));

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    method: "POST",
    path: "/api/plugins/servers",
    body: { key: "linear", target: "own" },
  });
});

test("a member adds an app by its address on its own page, then goes back to the list", async () => {
  const view = renderAsMember("/settings/connections/apps/new");
  expect((await view.findByRole("heading", { level: 1 })).textContent).toBe(
    "按地址添加",
  );
  // 取消是回列表的链接（按钮的样子）。
  expect(view.getByText("取消").closest("a")?.getAttribute("href")).toBe(
    "/settings/connections/apps#own-apps",
  );
  fireEvent.change(view.getByLabelText("名称"), {
    target: { value: "我的服务" },
  });
  fireEvent.change(view.getByLabelText("地址"), {
    target: { value: "https://mcp.example.com/mcp" },
  });
  fireEvent.click(view.getByRole("button", { name: "添加" }));

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.path).toBe("/api/plugins/servers/custom");
  expect(requests[0]?.body).toMatchObject({
    title: "我的服务",
    url: "https://mcp.example.com/mcp",
    target: "own",
  });
  // 加好回到列表。
  await sectionOf(view, "own-apps", "我的应用");
});

test("an admin adding a preset by its address names it and goes back to the presets", async () => {
  const view = renderAsMember("/settings/connections/apps/new", "preset");
  expect((await view.findByRole("heading", { level: 1 })).textContent).toBe(
    "按地址添加站点预置",
  );
  expect(view.getByText("取消").closest("a")?.getAttribute("href")).toBe(
    "/settings/connections/apps#team-apps",
  );
  fireEvent.change(view.getByLabelText("名称"), {
    target: { value: "账本" },
  });
  fireEvent.change(view.getByLabelText("英文名字"), {
    target: { value: "ledger" },
  });
  fireEvent.change(view.getByLabelText("地址"), {
    target: { value: "https://ledger.example.com/mcp" },
  });
  fireEvent.click(view.getByRole("button", { name: "添加" }));

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.body).toEqual({
    id: "ledger",
    title: "账本",
    url: "https://ledger.example.com/mcp",
    target: "preset",
  });
});

test("when the token is not stored, trying again only stores the token", async () => {
  tokenFailures = 1;
  const view = renderAsMember("/settings/connections/apps/new");
  fireEvent.change(await view.findByLabelText("名称"), {
    target: { value: "我的服务" },
  });
  fireEvent.change(view.getByLabelText("地址"), {
    target: { value: "https://mcp.example.com/mcp" },
  });
  fireEvent.change(view.getByLabelText("访问令牌（可选）"), {
    target: { value: "sk-mine" },
  });
  fireEvent.click(view.getByRole("button", { name: "添加" }));
  expect((await view.findByRole("alert")).textContent).toBe(
    "应用已经加上了，令牌没存上。再按一次「添加」只补令牌。",
  );

  fireEvent.click(view.getByRole("button", { name: "添加" }));
  await sectionOf(view, "own-apps", "我的应用");
  expect(requests.map(({ path }) => path)).toEqual([
    "/api/plugins/servers/custom",
    `/api/plugins/servers/${OWN_ID}/token`,
    `/api/plugins/servers/${OWN_ID}/token`,
  ]);
});

test("a member removes their own app", async () => {
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  fireEvent.click(within(mine).getByRole("button", { name: "删除 我的笔记" }));
  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

  await waitFor(() =>
    expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "DELETE", path: `/api/plugins/servers/${OWN_ID}` },
    ]),
  );
  await waitFor(() => expect(within(mine).queryByText("我的笔记")).toBeNull());
});

test("a 404 shows 找不到这个应用。", async () => {
  nextWrite = { status: 404, error: "找不到这个应用。" };
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  fireEvent.click(within(mine).getByRole("button", { name: "删除 我的笔记" }));
  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

  expect((await view.findByRole("alert")).textContent).toBe("找不到这个应用。");
});

test("a 409 shows the preset sentence", async () => {
  nextWrite = {
    status: 409,
    error: "站点已经提供了这个应用，直接装给员工就行。",
  };
  const view = renderAsMember();
  const mine = await sectionOf(view, "own-apps", "我的应用");
  fireEvent.click(within(mine).getByRole("button", { name: "添加应用" }));
  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "添加 Linear" }));

  expect((await within(dialog).findByRole("alert")).textContent).toBe(
    "站点已经提供了这个应用，直接装给员工就行。",
  );
});
