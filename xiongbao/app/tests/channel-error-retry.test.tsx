import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "@/components/theme-provider";
import { CopilotProvider } from "@/lib/copilot/provider";
import { Route as ChannelDetail } from "@/routes/_authed/_app/channel/$channelId";
import { addressOf } from "./i18n-route-table";
import { editRoute } from "./route-sandbox";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
let originalOnLineDesc: PropertyDescriptor | undefined;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalOnLineDesc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(window.navigator),
    "onLine",
  );
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  if (originalOnLineDesc) {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      get: originalOnLineDesc.get,
    });
  } else {
    delete (window.navigator as { onLine?: boolean }).onLine;
  }
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value,
  });
}

function renderChannel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const root = createRootRoute({
    component: () => (
      <CopilotProvider>
        <Outlet />
      </CopilotProvider>
    ),
  });
  const file = "_authed/_app/channel/$channelId.tsx";
  const router = createRouter({
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/channel/chn-err"] }),
    routeTree: root.addChildren([
      editRoute(
        ChannelDetail as unknown as { update: (options: unknown) => never },
        {
          getParentRoute: () => root,
          id: `/${file.replace(/\.tsx$/, "").replace(/\./g, "/")}`,
          path: addressOf(file),
        } as never,
      ),
    ]),
  });
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <RouterProvider router={router as never} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function mockServer(
  channelHandler: () => Promise<Response> | Response,
): () => void {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
          status,
        });
      if (path === "/api/channels/chn-err") return channelHandler();
      if (path === "/api/me") {
        return json({
          user: {
            id: "usr-err",
            email: "err@example.com",
            name: "测试",
            role: "user",
            onboarding: null,
          },
          version: null,
        });
      }
      if (path === "/api/agents") return json({ agents: [] });
      if (path === "/api/channels")
        return json({ channels: [], nextCursor: null });
      if (path === "/api/runtime/info")
        return json({ version: "test", agents: {} });
      if (path === "/api/voice/sessions")
        return json({ sessions: [], nextCursor: null });
      if (path === "/api/runtime/threads/thr-err/messages")
        return json({ messages: [] });
      if (path === "/api/threads/thr-err/sidebar") {
        return json({
          environment: { kind: "cloud", model: null, members: [] },
          goal: null,
          context: { lastCompaction: null },
          outputs: { items: [], total: 0 },
        });
      }
      if (path === "/api/settings/preferences")
        return json({ preferences: {} });
      if (path === "/api/settings/instructions")
        return json({ instructions: "" });
      if (path === "/api/tasks") return json({ tasks: [] });
      if (path === "/api/approvals")
        return json({ requests: [], rules: [], teamRules: [], questions: [] });
      if (path.startsWith("/api/approvals/employees/")) {
        return json({
          botId: "agt-err",
          editable: false,
          ownedByAnother: false,
          modes: [],
          teamRules: [],
          security: {
            dangerousCommands: "ask",
            sensitivePaths: "ask",
            extraSensitivePaths: [],
            disabledDefaultPaths: [],
          },
          defaultSensitivePaths: [],
          enforceDangerousCommands: false,
          customRulesEnabled: false,
        });
      }
      if (path === "/api/plugins/access-requests") return json([]);
      if (path === "/api/plugins") {
        return json({
          catalogue: [],
          servers: [],
          plugins: [],
          skills: [],
          total: 0,
          botsMayCallBack: false,
          redirectUri: null,
          teams: [],
        });
      }
      return json({});
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

const okChannel = () =>
  new Response(
    JSON.stringify({
      channel: {
        id: "chn-err",
        name: "恢复的会话",
        agentIds: ["agt-err"],
        threadId: "thr-err",
        active: true,
        lastMessageAt: null,
      },
    }),
    { headers: { "content-type": "application/json" }, status: 200 },
  );

test("offline channel load explains offline state without claiming deletion and retries into the chat", async () => {
  setOnline(false);
  let offline = true;
  mockServer(() => {
    if (offline) throw new TypeError("Failed to fetch");
    return okChannel();
  });
  const view = renderChannel();
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("离线");
  expect(view.container.textContent).not.toContain("可能已被删除");
  const retry = view.getByRole("button", { name: "重试" });
  offline = false;
  setOnline(true);
  await user.click(retry);
  await waitFor(() => expect(view.getByText("恢复的会话")).toBeTruthy());
});

test("network failure while online does not claim deletion and retries cleanly", async () => {
  setOnline(true);
  let failing = true;
  mockServer(() => {
    if (failing) throw new TypeError("Failed to fetch");
    return okChannel();
  });
  const view = renderChannel();
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("连不上服务器");
  expect(view.container.textContent).not.toContain("可能已被删除");
  const retry = view.getByRole("button", { name: "重试" });
  failing = false;
  await user.click(retry);
  await waitFor(() => expect(view.getByText("恢复的会话")).toBeTruthy());
});

test("HTTP 500 channel load does not claim deletion and offers retry", async () => {
  setOnline(true);
  let failing = true;
  mockServer(() => {
    if (failing) return new Response("", { status: 500 });
    return okChannel();
  });
  const view = renderChannel();
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("暂时读不到");
  expect(view.container.textContent).not.toContain("可能已被删除");
  const retry = view.getByRole("button", { name: "重试" });
  failing = false;
  await user.click(retry);
  await waitFor(() => expect(view.getByText("恢复的会话")).toBeTruthy());
});

test("HTTP 404 channel load reports missing or deleted with reload option", async () => {
  setOnline(true);
  mockServer(
    () =>
      new Response(JSON.stringify({ error: "not found" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      }),
  );
  const view = renderChannel();
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("找不到这段会话");
  expect(view.container.textContent).toContain("可能已被删除");
  expect(view.getByRole("button", { name: "重新加载" })).toBeTruthy();
});
