import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import { authKeys } from "@/lib/auth/queries";
import { capabilitiesRouter } from "./capabilities-router";
import { settleReactWork } from "./settle-react-work";

/**
 * 能力市场的页签（设计 §5.1）：能力页的页签依次是 插件、技能、连接器、知识库、WakerFlow、公开项目，
 * `/capabilities` 默认打开插件，`/capabilities/skills` 是技能页签；12-02 的「能力市场」三格已去掉；
 * 个人版没有市场，旧的去向不变。
 */
let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});
afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function draw(at: string, edition: "team" | "personal" = "team") {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/api/capabilities") return Response.json({ edition });
    return Response.json({ error: "unknown" }, { status: 404 });
  }) as typeof fetch;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user-me",
    email: "me@example.com",
    role: "user",
    onboarding: null,
  });
  const router = capabilitiesRouter({ at, queryClient });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { view, router };
}

const TABS = ["插件", "技能", "连接器", "知识库", "WakerFlow", "公开项目"];

test("团队版成员进 /capabilities 落在 /capabilities/plugins，插件是当前页签", async () => {
  const { view, router } = draw("/capabilities");
  const nav = await view.findByRole("navigation", { name: "能力" });
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/capabilities/plugins"),
  );
  expect(
    within(nav)
      .getByRole("link", { name: "插件" })
      .getAttribute("aria-current"),
  ).toBe("page");
});

test("页签依次为 插件、技能、连接器、知识库、WakerFlow、公开项目", async () => {
  const { view } = draw("/capabilities/plugins");
  const nav = await view.findByRole("navigation", { name: "能力" });
  const row = nav.querySelector("[data-slot='resource-entry-cards']");
  expect(
    within(row as HTMLElement)
      .getAllByRole("link")
      .map(
        (link) =>
          link.querySelector("[data-slot='entry-label']")?.textContent ?? "",
      ),
  ).toEqual(TABS);
});

test("/capabilities/skills 打开技能页签，技能是当前页签，别的不是", async () => {
  const { view, router } = draw("/capabilities/skills");
  const nav = await view.findByRole("navigation", { name: "能力" });
  expect(router.state.location.pathname).toBe("/capabilities/skills");
  const current = within(nav)
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "page");
  expect(
    current.map(
      (link) => link.querySelector("[data-slot='entry-label']")?.textContent,
    ),
  ).toEqual(["技能"]);
  // 市场不再画只写页签名的占位标题（Task 6）；页签内容是以页签名命名的那一块。
  expect(view.getByRole("region", { name: "技能" })).toBeTruthy();
});

test("/capabilities/connectors 是连接器页签", async () => {
  const { view } = draw("/capabilities/connectors");
  const nav = await view.findByRole("navigation", { name: "能力" });
  expect(
    within(nav)
      .getByRole("link", { name: "连接器" })
      .getAttribute("aria-current"),
  ).toBe("page");
});

test("没有「能力市场」三格，也没有去设置的入口", async () => {
  const { view } = draw("/capabilities/plugins");
  await view.findByRole("navigation", { name: "能力" });
  expect(view.queryByRole("navigation", { name: "能力市场" })).toBeNull();
  expect(document.querySelector("[data-slot='capability-market']")).toBeNull();
  expect(document.querySelector("a[href^='/settings/connections']")).toBeNull();
});

test("个人版没有市场：/capabilities 仍打开知识库，市场页签的旧地址仍去设置", async () => {
  const home = draw("/capabilities", "personal");
  await waitFor(() =>
    expect(home.router.state.location.pathname).toBe("/capabilities/knowledge"),
  );
  cleanup();
  const skills = draw("/capabilities/skills", "personal");
  await waitFor(() =>
    expect(skills.router.state.location.pathname).toBe(
      "/settings/connections/skills",
    ),
  );
  cleanup();
  const plugins = draw("/capabilities/plugins?q=x", "personal");
  await waitFor(() =>
    expect(plugins.router.state.location.pathname).toBe(
      "/settings/connections/apps",
    ),
  );
});
