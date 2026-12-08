import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
import { cleanup, render, within } from "@testing-library/react";
import { CapabilitiesShell } from "@/components/capabilities/capabilities-shell";
import { deploymentKeys } from "@/lib/deployment/queries";
import { queryClient } from "@/query-client";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

function draw(edition: "team" | "personal", at: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: edition === "personal",
    edition,
  });
  const root = createRootRoute({ component: Outlet });
  const page = (path: string) =>
    createRoute({
      getParentRoute: () => root,
      path,
      component: () => <CapabilitiesShell>body</CapabilitiesShell>,
    });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [at] }),
    routeTree: root.addChildren([
      page("/capabilities/knowledge"),
      page("/capabilities/memory"),
    ]),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

// 技能搬进了 设置 › 连接与技能 › 技能（A53，Task 24），不再画能力的外壳；这里拿知识库量。
test("in the personal edition, a capability tab is its own page that goes back to 人才市场", async () => {
  const view = draw("personal", "/capabilities/knowledge");
  expect(await view.findByRole("heading", { name: "知识库" })).toBeTruthy();
  expect(
    view.getByRole("button", { name: /人才市场/ }).getAttribute("href"),
  ).toBe("/bots");
  expect(view.queryByRole("navigation", { name: "能力" })).toBeNull();
});

test("the team edition keeps the 能力 page and its tabs", async () => {
  const view = draw("team", "/capabilities/knowledge");
  expect(await view.findByRole("heading", { name: "能力" })).toBeTruthy();
  const tabs = view.getByRole("navigation", { name: "能力" });
  expect(
    within(tabs)
      .getByRole("link", { name: "知识库" })
      .getAttribute("aria-current"),
  ).toBe("page");
  // 技能回到能力里成了市场的页签（设计 §5.1）。
  expect(within(tabs).getByRole("link", { name: "技能" })).toBeTruthy();
});

test("个人版 /team-bots 去 /bots；/capabilities 去知识库", async () => {
  // U63、R08：个人版 `teamBots` 固定关，团队 Bot 页不画，送去员工页。
  const teamBots = await renderAt("/team-bots", "personal");
  expect(teamBots.finalHref()).toBe("/bots");
  // 落在人才市场上，团队 Bot 页没有画。
  const headings = [...teamBots.container.querySelectorAll("h1")].map(
    (node) => node.textContent,
  );
  expect(headings).toContain("人才市场");
  expect(headings).not.toContain("团队 Bot");
  cleanup();
  queryClient.clear();
  // 团队版照旧是团队 Bot 页。
  const team = await renderAt("/team-bots", "team-member");
  expect(team.finalHref()).toBe("/team-bots");
  expect(team.container.querySelector("h1")?.textContent).toBe("团队 Bot");
  cleanup();
  queryClient.clear();
  // U61、P01：能力的默认页签是知识库；个人版那一页是单独的知识库页。
  const capabilities = await renderAt("/capabilities", "personal");
  expect(capabilities.finalHref()).toBe("/capabilities/knowledge");
  expect(capabilities.container.querySelector("h1")?.textContent).toBe(
    "知识库",
  );
}, 60000);
