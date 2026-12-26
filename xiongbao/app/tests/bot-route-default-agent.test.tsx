import "./bot-route-default-agent.fixture";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  CopilotKitContext as ChatRuntimeContext,
  type CopilotKitContextValue as ChatRuntimeValue,
} from "@copilotkit/react-core/v2/context";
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
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { queryClient as appQueryClient } from "@/query-client";
import { Route as BotRoute } from "@/routes/_authed/_app/bot";
import { editRoute } from "./route-sandbox";

let originalRect: typeof HTMLElement.prototype.getBoundingClientRect;
beforeAll(() => {
  GlobalRegistrator.register();
  originalRect = HTMLElement.prototype.getBoundingClientRect;
});

const originalFetch = global.fetch;

afterEach(() => {
  cleanup();
  // The computer panel reads the signed-in person through the app's own client, not the one drawn
  // here, and this file's fetch stand-ins answer it with no person. Left there, every later file
  // that reads the signed-in person got that empty person, cached for a minute.
  appQueryClient.clear();
  global.fetch = originalFetch;
  HTMLElement.prototype.getBoundingClientRect = originalRect;
});

afterAll(() => GlobalRegistrator.unregister());

function agent(
  overrides: Partial<AgentProfile> & { id: string },
): AgentProfile {
  return {
    avatarSeed: "seed",
    builtIn: true,
    canManage: true,
    endpoint: null,
    modelRef: null,
    persona: null,
    hasAuth: false,
    hasCallbackToken: false,
    isolated: false,
    isolationActive: false,
    isolationOffReason: null,
    hidden: false,
    pinned: false,
    mine: true,
    name: "Agent",
    roleDescription: "Role",
    systemOwned: false,
    title: "Title",
    visibility: "private",
    ...overrides,
  };
}

function queryClientWithAgents(agents: AgentProfile[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(agentKeys.list(false), agents);
  return queryClient;
}

function queryClientWithAgentsAndFetchedAgent(
  agents: AgentProfile[],
  agentId: string,
  response: Response,
) {
  global.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === `/api/agents/${agentId}`) return response.clone();
      throw new Error(`Unexpected fetch: ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );
  return queryClientWithAgents(agents);
}

function queryClientWithFailingAgents() {
  global.fetch = Object.assign(
    async () => new Response(null, { status: 500 }),
    { preconnect: originalFetch.preconnect },
  );
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

const rootRoute = createRootRoute({ component: Outlet });
const authedRoute = createRoute({
  id: "/_authed",
  getParentRoute: () => rootRoute,
  component: Outlet,
});
const appRoute = createRoute({
  id: "/_app",
  getParentRoute: () => authedRoute,
  component: Outlet,
});
type TestFileRouteWiring = Parameters<typeof BotRoute.update>[0] & {
  id: string;
  path: string;
  getParentRoute: () => typeof appRoute;
};

/*
 * TanStack's generated route tree wires file routes with update({ id, path, getParentRoute })
 * (app/src/routeTree.gen.ts), and the memory-router docs use an explicit test tree. The
 * createFileRoute update type exposed to tests does not include those generated wiring fields,
 * so this cast is confined to the file-route attachment point; the rendered component, router,
 * query data, and assertions stay typed.
 */
const testBotRoute = editRoute(BotRoute, {
  id: "/bot",
  path: "/bot",
  getParentRoute: () => appRoute,
} as TestFileRouteWiring);
const routeTree = rootRoute.addChildren([
  authedRoute.addChildren([appRoute.addChildren([testBotRoute])]),
]);

/** Which agents were told to end their turn. The packaged chat itself is a stand-in here. */
const stoppedAgents: string[] = [];
const runtime = {
  copilotkit: {
    subscribe: () => ({ unsubscribe: () => undefined }),
    getAgent: (agentId: string) => ({ agentId }),
    stopAgent: ({ agent }: { agent: { agentId: string } }) =>
      stoppedAgents.push(agent.agentId),
  },
} as unknown as ChatRuntimeValue;

function renderBot(queryClient: QueryClient, initialEntry = "/bot") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  return render(
    <ChatRuntimeContext.Provider value={runtime}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ChatRuntimeContext.Provider>,
  );
}

const GENERAL_ASSISTANT = agent({
  id: "general-assistant",
  name: "General Assistant",
  title: "Everyday work",
});

const PICKED_HARNESS = agent({
  builtIn: false,
  endpoint: "http://127.0.0.1:4201",
  id: "picked-harness",
  name: "LangGraph",
  title: "LangGraph",
});

test("/bot defaults to the picked harness when this setup selected one", async () => {
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, PICKED_HARNESS]),
  );

  expect(await view.findByRole("heading", { name: "LangGraph" })).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "picked-harness",
  );
});

test("/bot with an empty agent query uses the normal default Bot", async () => {
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, PICKED_HARNESS]),
    "/bot?agent=",
  );

  expect(await view.findByRole("heading", { name: "LangGraph" })).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "picked-harness",
  );
  expect(view.queryByText("这个部署没有叫「」的员工。")).toBeNull();
  expect(view.queryByText("这个部署还没有员工。")).toBeNull();
});

test("/bot reports a failed initial roster load instead of claiming there are no Bots", async () => {
  const view = renderBot(queryClientWithFailingAgents());

  expect(await view.findByText("读不到员工列表。")).toBeTruthy();
  expect(view.queryByText("这个部署还没有员工。")).toBeNull();
});

test("/bot preserves an explicit agent, including the built-in first agent", async () => {
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, PICKED_HARNESS]),
    "/bot?agent=general-assistant",
  );

  expect(
    await view.findByRole("heading", { name: "General Assistant" }),
  ).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "general-assistant",
  );
});

test("/bot preserves an explicit unknown agent as a clear missing-bot state", async () => {
  const view = renderBot(
    queryClientWithAgentsAndFetchedAgent(
      [GENERAL_ASSISTANT, PICKED_HARNESS],
      "missing-agent",
      new Response(null, { status: 404 }),
    ),
    "/bot?agent=missing-agent",
  );

  expect(
    await view.findByText("这个部署没有叫「missing-agent」的员工。"),
  ).toBeTruthy();
  expect(view.queryByTestId("copilot-chat")).toBeNull();
});

test("/bot loads a hidden explicit agent from the detail endpoint", async () => {
  const hiddenBot = agent({
    hidden: true,
    id: "hidden-bot",
    name: "Hidden Bot",
    title: "Hidden Bot",
  });
  const view = renderBot(
    queryClientWithAgentsAndFetchedAgent(
      [GENERAL_ASSISTANT],
      "hidden-bot",
      Response.json({ agent: hiddenBot }),
    ),
    "/bot?agent=hidden-bot",
  );

  expect(await view.findByRole("heading", { name: "Hidden Bot" })).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe("hidden-bot");
  expect(view.queryByText("这个部署没有叫「hidden-bot」的员工。")).toBeNull();
});

test("/bot hidden lookup does not collide with the shared agent detail cache", async () => {
  const hiddenBot = agent({
    hidden: true,
    id: "hidden-bot",
    name: "Hidden Bot",
    title: "Hidden Bot",
  });
  const queryClient = queryClientWithAgentsAndFetchedAgent(
    [GENERAL_ASSISTANT],
    "hidden-bot",
    Response.json({ agent: hiddenBot }),
  );
  queryClient.setQueryData(agentKeys.detail("hidden-bot"), hiddenBot);
  const view = renderBot(queryClient, "/bot?agent=hidden-bot");

  expect(await view.findByRole("heading", { name: "Hidden Bot" })).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe("hidden-bot");
  expect(view.queryByText("这个部署没有叫「hidden-bot」的员工。")).toBeNull();
});

test("/bot reports an explicit agent detail load failure", async () => {
  const view = renderBot(
    queryClientWithAgentsAndFetchedAgent(
      [GENERAL_ASSISTANT],
      "error-bot",
      Response.json({ error: "detail exploded" }, { status: 500 }),
    ),
    "/bot?agent=error-bot",
  );

  expect((await view.findByRole("alert")).textContent).toBe("读不到这位员工。");
  expect(view.queryByTestId("copilot-chat")).toBeNull();
});

test("/bot still falls back to the first agent when no picked harness exists", async () => {
  const otherAgent = agent({ id: "researcher", name: "Researcher" });
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, otherAgent]),
  );

  expect(
    await view.findByRole("heading", { name: "General Assistant" }),
  ).toBeTruthy();
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "general-assistant",
  );
});

/** 这一页的停止和对话页一样：停下这一轮，还要告诉服务器，这段对话里等电脑上线的不用做了。 */
test("/bot Stop ends the turn and tells the server what it left waiting is off", async () => {
  const told: unknown[] = [];
  global.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/stopped")) {
        told.push([init?.method, url, JSON.parse(String(init?.body))]);
        return new Response(null, { status: 204 });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  stoppedAgents.length = 0;
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, PICKED_HARNESS]),
    "/bot?agent=general-assistant",
  );
  fireEvent.click(await view.findByRole("button", { name: "停止员工" }));
  expect(stoppedAgents).toEqual(["general-assistant"]);
  await waitFor(() =>
    expect(told).toEqual([
      [
        "POST",
        "/api/threads/thread-general-assistant-0/stopped",
        { ago: expect.any(Number) },
      ],
    ]),
  );
});

test("/bot opens a live Computer sidebar with ownership controls and preserves the chat", async () => {
  HTMLElement.prototype.getBoundingClientRect = () =>
    new DOMRect(0, 0, 1200, 800);
  global.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/control"))
        return Response.json({
          holder: "bot",
          since: "2026-09-26",
          requested: false,
          transitioning: false,
          resumeSnapshotRequired: false,
          recoveryRequired: false,
        });
      return Response.json({ error: "No frame yet" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT, PICKED_HARNESS]),
    "/bot?agent=general-assistant",
  );
  const toggle = await view.findByRole("button", { name: "打开电脑" });
  await waitFor(() =>
    expect(
      view.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  const chat = view.getByTestId("copilot-chat");
  fireEvent.change(view.getByRole("textbox", { name: "Chat draft" }), {
    target: { value: "Keep this conversation" },
  });
  fireEvent.click(toggle);
  const sidebarElement = await view.findByRole("region", {
    name: "电脑侧栏",
  });
  const sidebar = within(sidebarElement);
  expect(
    sidebar.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
  ).toBe(false);
  expect(
    sidebar.getByRole("button", {
      name: "全屏打开员工的屏幕",
    }),
  ).toBeTruthy();
  expect(sidebar.getByRole("heading", { name: "动态" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "关闭电脑" }));
  // Poll a boolean: Bun serializes the entire Happy DOM tree when a pending
  // element is compared with null, starving the navigation this wait observes.
  await waitFor(() => expect(sidebarElement.isConnected).toBe(false));
  expect(view.getByTestId("copilot-chat")).toBe(chat);
  expect(chat.dataset.agentId).toBe("general-assistant");
  expect(view.getByDisplayValue("Keep this conversation")).toBeTruthy();
  expect(view.getByRole("button", { name: "打开电脑" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "新对话" }));
  await waitFor(() =>
    expect(view.getByTestId("copilot-chat").dataset.threadId).not.toBe(
      chat.dataset.threadId,
    ),
  );
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "general-assistant",
  );
});

test("/bot?watch=true restores the live Computer panel on reload", async () => {
  HTMLElement.prototype.getBoundingClientRect = () =>
    new DOMRect(0, 0, 1200, 800);
  global.fetch = Object.assign(
    async () =>
      Response.json({
        holder: "bot",
        since: "2026-09-26",
        requested: false,
        transitioning: false,
        resumeSnapshotRequired: false,
        recoveryRequired: false,
      }),
    { preconnect: originalFetch.preconnect },
  );
  const view = renderBot(
    queryClientWithAgents([GENERAL_ASSISTANT]),
    "/bot?agent=general-assistant&watch=true",
  );
  const sidebar = within(await view.findByRole("region", { name: "电脑侧栏" }));
  await waitFor(() =>
    expect(
      sidebar.getByRole("button", { name: "接管" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(view.getByTestId("copilot-chat").dataset.agentId).toBe(
    "general-assistant",
  );
});
