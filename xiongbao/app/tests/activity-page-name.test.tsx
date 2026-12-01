import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { withoutXiongBaoWorking } from "@/components/manage/audit-page";
import { agentKeys } from "@/lib/agents/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { managePaths } from "@/lib/manage-paths";
import { Route as AuditRoute } from "@/routes/_authed/settings/approvals/audit";
import { seedAuditPage } from "./seed-audit-page";
import { settleReactWork } from "./settle-react-work";

/*
 * The trail is called one thing, on its page and wherever a page sends a person to it: 审计记录，
 * 两个版本同一个名字（审批与安全的子页，Task 11）。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(() => cleanup());
afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

async function renderAs(
  Page: ComponentType,
  edition: "team" | "personal" = "team",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: false,
    edition,
  });
  // Admin asks for everything; the personal edition leaves out XiongBao's own working.
  seedAuditPage(
    queryClient,
    edition === "personal" ? withoutXiongBaoWorking("") : "",
    {
      events: [],
    },
  );
  queryClient.setQueryData(agentKeys.list(false), []);
  queryClient.setQueryData(agentKeys.list(true), []);
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <Page /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("这个筛选下还没有事件。");
  return view;
}

test("团队版和个人版的记录页都叫审计记录", async () => {
  for (const edition of ["team", "personal"] as const) {
    const view = await renderAs(
      AuditRoute.options.component as ComponentType,
      edition,
    );
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(
      "审计记录",
    );
    cleanup();
  }
});

test("pages that send a person to the trail call it what the trail is called", async () => {
  for (const edition of ["team", "personal"] as const) {
    const view = await renderAs(
      AuditRoute.options.component as ComponentType,
      edition,
    );
    expect(managePaths(edition).auditLabel).toBe(
      view.getByRole("heading", { level: 1 }).textContent ?? "no heading",
    );
    cleanup();
  }
});
