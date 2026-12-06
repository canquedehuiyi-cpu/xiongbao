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
import { agentKeys } from "@/lib/agents/queries";
import { Route as AuditRoute } from "@/routes/_authed/settings/approvals/audit";
import { seedAuditPage } from "./seed-audit-page";

beforeAll(() => GlobalRegistrator.register());

const realFetch = globalThis.fetch;
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
});

afterAll(() => GlobalRegistrator.unregister());

const visited = (id: string, at: string, url: string) => ({
  id,
  actorUserId: null,
  initiatorKind: "person",
  initiatorId: null,
  eventType: "computer.action_allowed",
  targetType: "computer",
  targetId: "bot-a",
  payload: { bot: "bot-a", action: "computer_navigate", element: url },
  createdAt: at,
});

const EVENTS = [
  visited("evt-1", "2026-12-06T08:04:00Z", "https://xbqa-unique.test/report"),
  visited("evt-2", "2026-12-06T08:03:00Z", "https://unrelated.test/notes"),
  visited("evt-3", "2026-12-06T08:02:00Z", "https://xbqa-unique.test/backup"),
  visited("evt-4", "2026-12-06T08:01:00Z", "https://another.test/"),
];

/** The Audit page over `EVENTS`, with every download caught: what was asked for and what was saved. */
async function openAudit(
  nextCursor?: string,
  { recordFails = false }: { recordFails?: boolean } = {},
) {
  const asked: string[] = [];
  const recorded: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    if (url.endsWith("/api/admin/audit-events/exports")) {
      if (recordFails)
        return Response.json({ error: "审计记录写不进去" }, { status: 503 });
      recorded.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    return new Response("id\n", { headers: { "content-type": "text/csv" } });
  }) as unknown as typeof fetch;
  const saved: Blob[] = [];
  URL.createObjectURL = ((blob: Blob) => {
    saved.push(blob);
    return "blob:audit";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = () => {};
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  seedAuditPage(queryClient, "", {
    events: EVENTS,
    ...(nextCursor ? { nextCursor } : {}),
  });
  queryClient.setQueryData(agentKeys.list(false), []);
  const router = createRouter({
    routeTree: createRootRoute({ component: AuditRoute.options.component }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("导出 CSV");
  return { view, asked, saved, recorded };
}

const csvIds = async (blob: Blob) =>
  (await blob.text())
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.split(",")[0]);

// Acceptance report v0.2.21 case 16: a search narrowed the table to 2 rows and the file held 878.
test("a search that narrows the table exports only the rows it shows", async () => {
  const { view, asked, saved, recorded } = await openAudit("older");
  fireEvent.change(view.getByLabelText("搜索事件"), {
    target: { value: "xbqa-unique" },
  });
  const button = await view.findByText("导出显示的 2 条");
  fireEvent.click(button);
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(await csvIds(saved[0] as Blob)).toEqual(["evt-1", "evt-3"]);
  // The rows are on the page already; the server's whole-view export is not asked for.
  expect(asked.some((url) => url.includes("format=csv"))).toBe(false);
  // Taking them out is still on the trail: recorded with how many and what narrowed them.
  expect(recorded).toEqual([
    { view: "", rows: 2, search: "xbqa-unique", facets: {} },
  ]);
  // Older rows were not searched, and the page says so rather than reading as the whole trail.
  expect(view.getByText(/只在已加载的 4 条里搜索/)).toBeTruthy();
});

test("with nothing narrowing the table, the export is still the whole view from the server", async () => {
  const { view, asked } = await openAudit();
  fireEvent.click(view.getByText("导出 CSV"));
  await waitFor(() =>
    expect(asked.some((url) => url.includes("format=csv"))).toBe(true),
  );
});

// Codex review on #47: a search that matches every loaded row still narrows what the file may hold,
// because older rows it would not match are still to load. The whole-view export would bring them in.
test("a search matching every loaded row still exports only those rows", async () => {
  const { view, asked, saved } = await openAudit("older");
  fireEvent.change(view.getByLabelText("搜索事件"), {
    target: { value: ".test" },
  });
  fireEvent.click(await view.findByText("导出显示的 4 条"));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(await csvIds(saved[0] as Blob)).toEqual([
    "evt-1",
    "evt-2",
    "evt-3",
    "evt-4",
  ]);
  expect(asked.some((url) => url.includes("format=csv"))).toBe(false);
});

test("a narrowed export whose record cannot be kept hands over no file", async () => {
  const { view, saved } = await openAudit(undefined, { recordFails: true });
  fireEvent.change(view.getByLabelText("搜索事件"), {
    target: { value: "xbqa-unique" },
  });
  fireEvent.click(await view.findByText("导出显示的 2 条"));
  expect((await view.findByRole("alert")).textContent).toContain(
    "审计记录写不进去",
  );
  expect(saved).toHaveLength(0);
});
