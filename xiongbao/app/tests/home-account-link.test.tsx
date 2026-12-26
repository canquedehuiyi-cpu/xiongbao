/*
 * 绑定熊宝账号的那句提示，以前在引导的每一步上。引导现在只剩一个可以跳过的名字，名字已知的人根本不经过它，
 * 所以挪到新人的首页：还没有对话、又绑得了的人看得到，点了就到设置里那一节。
 */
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
import { cleanup, render, waitFor } from "@testing-library/react";
import { AccountLinkGuide } from "@/components/onboarding/account-link-guide";
import { authKeys } from "@/lib/auth/queries";
import type { AccountLink } from "@/lib/xiongbao-account/queries";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const unlinked: AccountLink = {
  account: null,
  native: false,
  password: true,
  ssoRequired: false,
  pending: null,
};

function draw(offered: { only: boolean } | null, link: AccountLink) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return String(input).endsWith("/api/capabilities")
      ? Response.json({ xiongbaoAccount: offered })
      : Response.json({ link });
  }) as typeof fetch;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/",
        component: AccountLinkGuide,
      }),
      createRoute({ getParentRoute: () => root, path: "/settings" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { asked, queryClient, view };
}

test("还没绑的人看得到，点了到设置里那一节", async () => {
  const { view } = draw({ only: false }, unlinked);
  const link = await view.findByRole("link", { name: "去绑定" });
  expect(link.getAttribute("href")).toBe("/settings#xiongbao-account");
  expect(view.container.textContent).toContain("已经有熊宝账号？");
});

test.each([
  ["部署没有接熊宝账号", null, unlinked],
  ["本来就是用熊宝账号建的", { only: false }, { ...unlinked, native: true }],
  [
    "已经绑好了",
    { only: false },
    {
      ...unlinked,
      account: { userName: "小王", disabled: false, closed: false },
    },
  ],
  ["组织要求单点登录", { only: false }, { ...unlinked, ssoRequired: true }],
])("%s，不提绑定", async (_label, offered, link) => {
  const { asked, queryClient, view } = draw(offered, link);
  // 读到了才算数，不然没画出来也说明不了什么。
  await waitFor(() => {
    expect(queryClient.getQueryData(authKeys.providers())).toBeDefined();
    expect(asked).toHaveLength(offered ? 2 : 1);
  });
  await settleReactWork();
  expect(view.container.textContent).toBe("");
});
