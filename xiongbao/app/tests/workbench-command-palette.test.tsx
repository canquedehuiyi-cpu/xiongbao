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
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { ThemeProvider } from "@/components/theme-provider";
import { agentKeys } from "@/lib/agents/queries";
import { type ChannelSummary, channelKeys } from "@/lib/channels/queries";
import {
  CommandPalette,
  openCommandPalette,
} from "@/skins/xiongbao/command-palette";
import { EmployeeCardContext } from "@/skins/xiongbao/employee-card";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

function makeChannel(overrides: Partial<ChannelSummary>): ChannelSummary {
  return {
    id: "c1",
    name: "周报整理",
    agentIds: ["a1"],
    threadId: "t1",
    active: true,
    lastMessageAt: "2026-11-14T08:00:00.000Z",
    summary: "已汇总本周数据",
    lastMessage: "发好了",
    lastMessageAgentId: "a1",
    createdAt: "2026-11-13T08:00:00.000Z",
    pinned: false,
    lastReadAt: "2026-11-14T07:00:00.000Z",
    ...overrides,
  };
}

function mountPalette() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(channelKeys.list(), {
    pages: [
      {
        channels: [makeChannel({ id: "c1", name: "周报整理" })],
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });
  queryClient.setQueryData(agentKeys.list(), [
    {
      id: "a1",
      name: "墨宝",
      title: "主程工程师",
      roleDescription: "负责代码与架构",
      avatarSeed: "a1",
      hidden: false,
    },
  ]);

  const openedCards: string[] = [];

  const root = createRootRoute({
    component: () => (
      <ThemeProvider>
        <EmployeeCardContext.Provider
          value={{ openEmployeeCard: (id) => openedCards.push(id) }}
        >
          <Outlet />
          <CommandPalette />
        </EmployeeCardContext.Provider>
      </ThemeProvider>
    ),
  });

  const indexRoute = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <div>首页</div>,
  });
  const tasksRoute = createRoute({
    getParentRoute: () => root,
    path: "/tasks",
    component: () => <div>任务看板页</div>,
  });
  const channelRoute = createRoute({
    getParentRoute: () => root,
    path: "/channel/$channelId",
    component: () => <div>对话详情页</div>,
  });

  const router = createRouter({
    routeTree: root.addChildren([indexRoute, tasksRoute, channelRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { view, router, openedCards };
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.classList.remove("dark");
  globalThis.fetch = Object.assign(
    async () => Response.json({ portraits: [], agents: [] }),
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
});

describe("CommandPalette", () => {
  test("⌘K / Ctrl+K 打开命令面板，Escape 关闭", async () => {
    const { view } = mountPalette();
    await view.findByText("首页");
    expect(view.queryByRole("dialog", { name: "命令面板" })).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await view.findByRole("dialog", { name: "命令面板" });
    expect(dialog).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(view.queryByRole("dialog", { name: "命令面板" })).toBeNull();
    });
  });

  test("搜索并回车直达任务看板", async () => {
    const { view, router } = mountPalette();
    await view.findByText("首页");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await view.findByLabelText("搜索命令、页面、会话或员工");
    fireEvent.change(input, { target: { value: "任务看板" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await view.findByText("任务看板页");
    expect(router.state.location.pathname).toBe("/tasks");
  });

  test("通过 openCommandPalette 检索并打开员工名片", async () => {
    const { view, openedCards } = mountPalette();
    await view.findByText("首页");

    openCommandPalette();
    const input = await view.findByLabelText("搜索命令、页面、会话或员工");
    fireEvent.change(input, { target: { value: "墨宝" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(openedCards).toEqual(["a1"]);
      expect(view.queryByRole("dialog", { name: "命令面板" })).toBeNull();
    });
  });

  test("在命令面板中可切换深色与浅色主题", async () => {
    const { view } = mountPalette();
    await view.findByText("首页");
    // 没选过主题时默认深色，切换一次变成浅色。
    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true);
    });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await view.findByLabelText("搜索命令、页面、会话或员工");
    fireEvent.change(input, { target: { value: "外观" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });
  });
  test("输入法还在拼字时的回车是选字，不执行命令", async () => {
    const { view, router } = mountPalette();
    await view.findByText("首页");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await view.findByLabelText("搜索命令、页面、会话或员工");
    fireEvent.change(input, { target: { value: "任务看板" } });
    // Chromium 标 isComposing；WebKit 在 compositionend 之后补发、只带 keyCode 229。
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    await settleReactWork();
    expect(router.state.location.pathname).toBe("/");
    expect(view.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
    // 拼完字再按回车才执行。
    fireEvent.keyDown(input, { key: "Enter" });
    await view.findByText("任务看板页");
  });
});
