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
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { ApprovalInbox } from "@/components/approvals/inbox";
import type { ApprovalInboxData } from "@/lib/approvals";
import { Route as ApprovalsRoute } from "@/routes/_authed/_app/approvals";
import { networkOf } from "./network";
import { editRoute } from "./route-sandbox";
import { settleReactWork } from "./settle-react-work";

/**
 * Landing on the one approval a group line is stopped on.
 *
 * A line in a group that waits on a person links to `/approvals?focus=<id>`; the page
 * hands that id down and the row it names is the one marked as arrived-at, so a person coming from
 * the line does not have to look for it among everything else waiting. A focus that names nothing
 * waiting -- already decided, or another person's -- marks nothing rather than pointing at a
 * neighbour.
 *
 * The inbox is played at the HTTP boundary; ApprovalInbox is the real component.
 */

const ADA = "agent-ada";

function waiting(
  id: string,
  reason: string,
): ApprovalInboxData["requests"][number] {
  return {
    id,
    status: "pending",
    createdAt: new Date().toISOString(),
    action: {
      botId: ADA,
      toolRef: "computer_run_command",
      effect: "write",
      scope: "computer",
      threadId: "thread-1",
      args: { command: "rm -rf ./dist" },
      target: { kind: "computer" },
      policy: { behaviour: "ask", source: "policy", reason },
    },
  };
}

let requests: ApprovalInboxData["requests"] = [];
let questions: ApprovalInboxData["questions"] = [];
let approvalsFail = false;
let originalFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    _init?: RequestInit,
  ) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    if (url.pathname === "/api/approvals" && approvalsFail)
      return Response.json({ error: "boom" }, { status: 500 });
    if (url.pathname === "/api/approvals/approval-1")
      return Response.json(waiting("approval-1", "Detail"));
    if (url.pathname === "/api/approvals")
      return Response.json({
        enabled: true,
        requests,
        rules: [],
        teamRules: [],
        questions,
      });
    if (url.pathname === "/api/me")
      return Response.json({
        user: { id: "me", role: "user", email: "me@example.test" },
      });
    if (url.pathname === "/api/agents")
      return Response.json({
        agents: [{ id: ADA, name: "Ada", avatarSeed: ADA }],
      });
    if (url.pathname === "/api/computers/host-access")
      return Response.json({ folders: [] });
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  }) as typeof fetch;
});
afterEach(() => {
  cleanup();
  requests = [];
  questions = [];
  approvalsFail = false;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

function inbox(focus?: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ApprovalInbox focus={focus} />
    </QueryClientProvider>,
  );
}

test("the approval a line linked here for is marked as the one to decide", async () => {
  requests = [
    waiting("approval-first", "First, unrelated"),
    waiting("approval-target", "The one"),
  ];
  const { container } = inbox("approval-target");
  await waitFor(() => {
    expect(container.querySelectorAll("[data-focus]")).toHaveLength(1);
  });
  expect(container.querySelector("[data-focus]")?.id).toBe(
    "approval-approval-target",
  );
});

test("allowed with no network, the page says so at once, and nothing is sent once there is one", async () => {
  requests = [waiting("approval-first", "First")];
  const reads = globalThis.fetch;
  const network = networkOf(reads);
  globalThis.fetch = network.fetch;
  try {
    const view = inbox();
    const allow = await view.findByRole("button", { name: "允许一次" });
    await network.goes();
    fireEvent.click(allow);
    await view.findAllByText(/没有连上服务器，什么都没有改/);
    await network.isBack();
    expect(network.posts).toEqual([]);
  } finally {
    await network.restore();
    globalThis.fetch = reads;
  }
});

test("a question answered with no network keeps the words and says so, and nothing is sent once there is one", async () => {
  questions = [
    {
      id: "q-1",
      botId: ADA,
      threadId: "thread-1",
      question: "Which city?",
      createdAt: new Date().toISOString(),
    },
  ];
  const reads = globalThis.fetch;
  const network = networkOf(reads);
  globalThis.fetch = network.fetch;
  try {
    const view = inbox();
    const box = await view.findByRole("textbox", { name: "你的回答" });
    fireEvent.change(box, { target: { value: "Chicago" } });
    await network.goes();
    fireEvent.click(view.getByRole("button", { name: "发送回答" }));
    await view.findByText(/没有连上服务器，什么都没有改/);
    expect(box).toHaveProperty("value", "Chicago");
    await network.isBack();
    expect(network.posts).toEqual([]);
  } finally {
    await network.restore();
    globalThis.fetch = reads;
  }
});

test("without an id nothing is marked", async () => {
  requests = [waiting("approval-first", "First")];
  const { container } = inbox();
  await waitFor(() => {
    expect(container.querySelector("#approval-approval-first")).not.toBeNull();
  });
  expect(container.querySelector("[data-focus]")).toBeNull();
});

test("an id naming nothing waiting marks no other row", async () => {
  // Decided since the line was read, or never this person's to decide: the page still lists what
  // waits, and points at none of it as the arrival.
  requests = [waiting("approval-first", "First")];
  const { container } = inbox("approval-gone");
  await waitFor(() => {
    expect(container.querySelector("#approval-approval-first")).not.toBeNull();
  });
  expect(container.querySelector("[data-focus]")).toBeNull();
});

function page(entry: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const route = editRoute(ApprovalsRoute, {
    id: "/approvals",
    path: "/approvals",
    getParentRoute: () => rootRoute,
  } as Parameters<typeof ApprovalsRoute.update>[0]);
  const router = createRouter({
    routeTree: rootRoute.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

test("/approvals?focus=<id> marks that row on the page itself", async () => {
  requests = [
    waiting("approval-first", "First, unrelated"),
    waiting("approval-target", "The one"),
  ];
  const { container } = page("/approvals?focus=approval-target");
  await waitFor(() => {
    expect(container.querySelectorAll("[data-focus]")).toHaveLength(1);
  });
  expect(container.querySelector("[data-focus]")?.id).toBe(
    "approval-approval-target",
  );
});

test("/approvals is titled 待审批 and has no settings, rules or team settings", async () => {
  requests = [waiting("approval-first", "First")];
  const view = page("/approvals");
  expect(
    await view.findByRole("heading", { level: 1, name: "待审批" }),
  ).toBeTruthy();
  await view.findByRole("heading", { name: "等你处理" });
  for (const gone of ["你的设置", "规则", "团队设置"])
    expect(view.queryByRole("heading", { name: gone })).toBeNull();
  expect(view.queryByRole("switch")).toBeNull();
  expect(view.queryByText("还没有规则")).toBeNull();
});

test("/approvals?id=<id> still opens the phone approval detail (R07)", async () => {
  const view = page("/approvals?id=approval-1");
  expect(
    await view.findByRole("heading", { level: 1, name: "等你确认" }),
  ).toBeTruthy();
  expect(view.container.querySelector("[data-approval-detail]")).not.toBeNull();
  expect(
    view.container.querySelector(
      'section[aria-labelledby="approvals-waiting"]',
    ),
  ).toBeNull();
});

test("after data has loaded, a failed refetch keeps the rows", async () => {
  requests = [waiting("approval-first", "First")];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <ApprovalInbox />
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(container.querySelector("#approval-approval-first")).not.toBeNull();
  });
  approvalsFail = true;
  await queryClient.invalidateQueries({ queryKey: ["approvals"] });
  await waitFor(() => {
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
  expect(container.querySelector("#approval-approval-first")).not.toBeNull();
  expect(container.textContent).toContain("1 项");
});

test("an inbox that cannot be read says so, and does not claim nothing is waiting", async () => {
  approvalsFail = true;
  const view = page("/approvals");
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.queryByText("没有需要你批准的动作。")).toBeNull();
});
