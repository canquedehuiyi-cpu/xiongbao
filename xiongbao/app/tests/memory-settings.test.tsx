import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryList, RememberFact } from "@/components/memory/memories";
import { MemoryScreen } from "@/components/memory/memory-screen";
import { settleReactWork } from "./settle-react-work";

/**
 * 记忆列表与「记住一条事实」（`components/memory/memories.tsx`，中文化后保留）：员工知道你的什么，
 * 以及是哪位员工记下的。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const memory = (overrides: Record<string, unknown>) => ({
  id: "m1",
  content: "I prefer mornings.",
  provenance: "You told a Bot",
  sourceId: null,
  enabled: true,
  reviewState: "confirmed",
  formedBy: "person",
  formedByAgentId: null,
  sourceApp: null,
  sourceLink: null,
  observedAt: null,
  updatedAt: "2026-10-09T10:00:00Z",
  ...overrides,
});

const writes: { request: string; body: unknown }[] = [];
/** A refusal the server gives the next write, or none. */
let refuseWrite: string | null = null;
function serving() {
  writes.length = 0;
  refuseWrite = null;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({
        request: `${method} ${url}`,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      if (refuseWrite) {
        const error = refuseWrite;
        refuseWrite = null;
        return Response.json({ error }, { status: 400 });
      }
      return Response.json({ ok: true });
    }
    if (url.startsWith("/api/agents")) {
      return Response.json({
        agents: [{ id: "expenses", name: "Expenses", mine: true }],
      });
    }
    return Response.json({
      memories: [
        memory({}),
        memory({
          id: "m2",
          content: "Receipts go to finance@.",
          formedBy: "bot",
          formedByAgentId: "expenses",
          sourceApp: "Gmail",
          reviewState: "unreviewed",
        }),
      ],
    });
  }) as unknown as typeof fetch;
}

function draw(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  );
}

test("员工记下的记忆写明是哪位员工记下的", async () => {
  serving();
  const view = draw(<MemoryList />);
  expect(await view.findByText(/由 Expenses 记下/)).toBeTruthy();
});

test("记住一条事实会保存它", async () => {
  serving();
  const view = draw(<RememberFact />);
  const user = userEvent.setup({ document });
  // The form lives in a dialog behind the page's action, not on the page.
  fireEvent.click(view.getByRole("button", { name: "记住一条事实" }));
  await user.type(
    await view.findByRole("textbox", {
      name: "你希望员工知道的事",
    }),
    "I work from Lisbon.",
  );
  fireEvent.click(view.getByRole("button", { name: "记住" }));
  await waitFor(() =>
    expect(writes).toContainEqual({
      request: "POST /api/memory",
      body: { content: "I work from Lisbon." },
    }),
  );
});

test("每条记忆的开关以它开关的那条记忆命名", async () => {
  serving();
  const view = draw(<MemoryList />);
  expect(
    await view.findByRole("switch", {
      name: "使用这条记忆：I prefer mornings.",
    }),
  ).toBeTruthy();
  expect(
    view.getByRole("switch", {
      name: "使用这条记忆：Receipts go to finance@.",
    }),
  ).toBeTruthy();
});

test("失败后重新打开「记住一条事实」是干净的", async () => {
  serving();
  refuseWrite = "Memory is full.";
  const view = draw(<RememberFact />);
  const user = userEvent.setup({ document });
  await user.click(view.getByRole("button", { name: "记住一条事实" }));
  await user.type(
    await view.findByRole("textbox", {
      name: "你希望员工知道的事",
    }),
    "I work from Lisbon.",
  );
  await user.click(view.getByRole("button", { name: "记住" }));
  expect((await view.findByRole("alert")).textContent).toBe("Memory is full.");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  await user.click(view.getByRole("button", { name: "记住一条事实" }));
  const field = (await view.findByRole("textbox", {
    name: "你希望员工知道的事",
  })) as HTMLTextAreaElement;
  expect(field.value).toBe("");
  expect(view.queryByRole("alert")).toBeNull();
});

test("记忆与信息源不再有主动巡检全员列表", async () => {
  serving();
  // P11：全员的主动巡检在 自主工作 里，每位员工的在它自己的页上；主动与通知链过去。
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <MemoryScreen onQuery={() => {}} query="" />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  expect(
    await view.findByRole("heading", { level: 2, name: "你记住的内容" }),
  ).toBeTruthy();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(view.queryByRole("heading", { name: "主动巡检" })).toBeNull();
  expect(view.queryByRole("button", { name: /开启主动巡检/ })).toBeNull();
  expect(view.queryByText("还没有主动巡检")).toBeNull();
});
