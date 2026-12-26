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
import { BotResponsibilities } from "@/components/responsibilities/responsibilities";
import { settleReactWork } from "./settle-react-work";

/** A Bot's Goals page: its own goals, and a new one that needs no Bot picked. */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  runs = [];
});

const goal = (id: string, agentId: string, title: string) => ({
  id,
  agentId,
  channelId: `channel-${agentId}`,
  threadId: "thread",
  title,
  instruction: "Do it.",
  successCriteria: "Done.",
  status: "active",
  progress: "",
  lastResult: null,
  subscriptions: [],
  updatedAt: "2026-10-09T10:00:00Z",
});

const channel = (id: string, name: string, agentIds: string[]) => ({
  id,
  name,
  agentIds,
  active: true,
  summary: null,
  lastMessage: null,
  lastMessageAgentId: null,
  createdAt: "2026-10-09T10:00:00Z",
  pinned: false,
  lastReadAt: null,
});

/** What the goals' run history answers. */
let runs: object[] = [];
const writes: { request: string; body: unknown }[] = [];
const twoGoals = () => [
  goal("g1", "expenses", "Reconcile receipts"),
  goal("g2", "knowledge", "Keep the wiki fresh"),
];
function serving(goals: ReturnType<typeof goal>[] = twoGoals()) {
  writes.length = 0;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({
        request: `${method} ${url}`,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({ ok: true });
    }
    if (url === "/api/responsibilities") {
      return Response.json({ responsibilities: goals });
    }
    if (url.startsWith("/api/channels")) {
      return Response.json({
        channels: [
          channel("channel-expenses", "Finance desk", ["expenses"]),
          channel("channel-knowledge", "Docs desk", ["knowledge"]),
        ],
        nextCursor: null,
      });
    }
    if (url.startsWith("/api/agents")) {
      return Response.json({
        agents: [
          { id: "expenses", name: "Expenses" },
          { id: "knowledge", name: "Knowledge" },
        ],
      });
    }
    return Response.json({ runs, triggers: [], requests: [] });
  }) as unknown as typeof fetch;
}

function draw() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({
      component: () => <BotResponsibilities agentId="expenses" />,
    }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("only this Bot's goals are listed", async () => {
  serving();
  const view = draw();
  expect(await view.findByText("Reconcile receipts")).toBeTruthy();
  expect(view.queryByText("Keep the wiki fresh")).toBeNull();
});

test("a new goal needs no Bot picked, and offers only this Bot's conversations", async () => {
  serving();
  const view = draw();
  await view.findByText("Reconcile receipts");
  const user = userEvent.setup({ document });
  await user.click(view.getByRole("button", { name: /新建长期职责/ }));
  expect(view.queryByRole("combobox", { name: /^员工/ })).toBeNull();
  await user.click(view.getByRole("combobox", { name: /^对话/ }));
  const options = (await view.findAllByRole("option")).map(
    (option) => option.textContent,
  );
  expect(options).toContain("Finance desk");
  expect(options).not.toContain("Docs desk");

  await user.click(view.getByRole("option", { name: "Finance desk" }));
  await user.type(view.getByLabelText("标题"), "Close the month");
  await user.type(view.getByLabelText("指令"), "Close it.");
  await user.type(view.getByLabelText("成功标准"), "Closed.");
  fireEvent.submit(
    (view.getByRole("button", { name: /创建/ }) as HTMLButtonElement)
      .form as HTMLFormElement,
  );
  await waitFor(() =>
    expect(writes.map((write) => write.body)).toContainEqual(
      expect.objectContaining({
        agentId: "expenses",
        channelId: "channel-expenses",
        title: "Close the month",
      }),
    ),
  );
});

test("the section, its buttons, its empty state and its dialog all call it a goal", async () => {
  serving([]);
  const view = draw();
  expect(await view.findByText("还没有长期职责")).toBeTruthy();
  expect(view.getByText("长期职责")).toBeTruthy();
  const buttons = view.getAllByRole("button", { name: "新建长期职责" });
  expect(buttons).toHaveLength(2);
  const user = userEvent.setup({ document });
  await user.click(buttons[0] as HTMLElement);
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("新建长期职责");
  expect(view.getByRole("button", { name: "创建长期职责" })).toBeTruthy();
  // One word for one thing: 长期职责 everywhere, never 目标 or an English word for it.
  expect(document.body.textContent).not.toMatch(/responsibilit|goal|目标/i);
});

test("a run that ended while it waited for its person no longer asks them", async () => {
  const run = (id: string, status: string, error: string | null) => ({
    id,
    status,
    error,
    waiting: { kind: "computer_sign_in", signInRequestId: id },
    replyText: null,
    createdAt: "2026-10-09T10:00:00Z",
  });
  runs = [run("r1", "waiting", null), run("r2", "skipped", "熊宝账号停用了")];
  serving();
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByText("Reconcile receipts"));
  await user.click(await view.findByRole("button", { name: "查看运行记录" }));
  expect(await view.findByText("熊宝账号停用了")).toBeTruthy();
  expect(view.getAllByText(/^在等你/)).toHaveLength(1);
});
