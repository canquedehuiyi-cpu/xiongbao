import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { CHECK_INS_ON, CheckInsSection } from "@/components/settings/check-ins";
import { ProactiveResearchSettings } from "@/components/suggestions/proactive-panel";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { queryClient } from "@/query-client";
import {
  type AudienceName,
  OfflineWebSocket,
  renderAt,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * The person's own switch for every Bot's check-ins, in Settings, Notifications, and what it says
 * when an admin turned check-ins off for them. Each Bot's own check-ins (on its Memory page, or on
 * What it can do in the personal edition) say the same, since none of them runs while either is off.
 *
 * 文件末尾经真实路由树打开整页 `/settings/notifications`（spec §5.3.6）：页标题「主动与通知」（C01），
 * `#check-ins` 多一行「各位员工的巡检」去 `/autonomous`（C05），团队版管理员在页尾多「团队的主动巡检」。
 */

const originalWebSocket = globalThis.WebSocket;
beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

let proactive: "on" | "off" = "on";
let allowed = true;
const writes: { request: string; body: unknown }[] = [];

function serving() {
  writes.length = 0;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const preferences = () => ({
      messageListEmphasis: "thread",
      selfHostBannerDismissed: true,
      skin: "xiongbao",
      proactive,
    });
    if (path === "/api/settings/preferences" && method === "PATCH") {
      const body = JSON.parse(String(init?.body));
      writes.push({ request: `${method} ${path}`, body });
      proactive = body.proactive;
      return Response.json({ preferences: preferences() });
    }
    if (path === "/api/settings/preferences")
      return Response.json({ preferences: preferences() });
    if (path === "/api/proactive/settings")
      return Response.json({
        settings: [
          {
            id: "p1",
            agentId: "expenses",
            channelId: "c1",
            focus: "",
            enabled: true,
            intervalMinutes: 60,
            nextRunAt: "2026-10-30T12:00:00Z",
            lastRunAt: null,
            lastStatus: "idle",
            lastError: null,
          },
        ],
        allowed,
      });
    if (path.startsWith("/api/agents"))
      return Response.json({ agents: [{ id: "expenses", name: "Expenses" }] });
    return Response.json({ error: "not served" }, { status: 404 });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  proactive = "on";
  allowed = true;
  // A save writes the stored preferences into the app's one cache, so the switch draws from it.
  queryClient.clear();
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "alice",
    email: "alice@example.com",
    name: "Alice",
    role: "user",
  });
});

async function draw(node: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => node }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("turning check-ins off for all Bots saves it and says so", async () => {
  serving();
  const view = await draw(<CheckInsSection />);
  const toggle = await view.findByRole("switch", {
    name: "为你的所有员工开启主动巡检",
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(view.getByText(CHECK_INS_ON)).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(writes).toEqual([
      {
        request: "PATCH /api/settings/preferences",
        body: { proactive: "off" },
      },
    ]),
  );
  expect(
    await view.findByText("已关闭。你的员工都不会为你巡检。"),
  ).toBeTruthy();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
});

test("the personal edition says the same sentence, naming no page it does not have", async () => {
  serving();
  // No memory there, so no Memory page: see `offersMemory`.
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: true,
    edition: "personal",
  });
  const view = await draw(<CheckInsSection />);
  expect(
    await view.findByText(
      "已开启。每位员工的巡检还可以在它自己的页面上单独设置。",
    ),
  ).toBeTruthy();
  expect(view.queryByText(/「记忆」|「能力」/)).toBeNull();
});

test("turned off by an admin, the switch says who and can't be turned back on", async () => {
  allowed = false;
  serving();
  const view = await draw(<CheckInsSection />);
  expect(await view.findByText("已被管理员关闭。")).toBeTruthy();
  const toggle = view.getByRole("switch", {
    name: "为你的所有员工开启主动巡检",
  });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.hasAttribute("data-disabled")).toBe(true);
});

test("a Bot's own check-ins say they are off for all your Bots, and won't run now", async () => {
  proactive = "off";
  serving();
  const view = await draw(<ProactiveResearchSettings agentId="expenses" />);
  expect(await view.findByText(/你已为所有员工关掉了主动巡检/)).toBeTruthy();
  expect(view.getByText("每小时 · 已为所有员工关闭")).toBeTruthy();
  // 开关在设置的「主动与通知」页（C01 改名）：这句话链过去，链接文字跟着页名。
  const link = view.getByRole("link", { name: "主动与通知" });
  expect(link.getAttribute("href")).toBe("/settings/notifications#check-ins");
});

test("a Bot's own check-ins say an admin turned them off", async () => {
  allowed = false;
  serving();
  const view = await draw(<ProactiveResearchSettings agentId="expenses" />);
  expect(await view.findByText("管理员为你关掉了主动巡检。")).toBeTruthy();
  expect(view.getByText("每小时 · 管理员已关闭")).toBeTruthy();
});

/* ---------- 整页：主动与通知（Task 26，C01、C05、C12） ---------- */

const PAGE_MS = 60000;

test(
  "页标题主动与通知，#check-ins 里有一行「各位员工的巡检」去 /autonomous",
  async () => {
    // 上面 beforeEach 预置的当前用户只为单独画节用；整页按受众经 `/api/me` 读出来。
    queryClient.clear();
    for (const audience of ["team-member", "personal"] as const) {
      const { container } = await renderAt("/settings/notifications", audience);
      expect(container.querySelector("h1")?.textContent).toBe("主动与通知");
      const section = container.querySelector<HTMLElement>("section#check-ins");
      expect(section?.querySelector("h2")?.textContent).toBe("主动巡检");
      const row = [...(section?.querySelectorAll("a") ?? [])].find((link) =>
        link.textContent?.includes("各位员工的巡检"),
      );
      expect(`${audience} ${row?.getAttribute("href")}`).toBe(
        `${audience} /autonomous`,
      );
      cleanup();
      queryClient.clear();
    }
  },
  PAGE_MS * 2,
);

test(
  "团队的主动巡检只有团队版管理员有，排在页尾；别人不读企业设置",
  async () => {
    const cases: [AudienceName, boolean][] = [
      ["team-admin", true],
      ["team-member", false],
      ["personal", false],
    ];
    queryClient.clear();
    for (const [audience, shown] of cases) {
      const seen: string[] = [];
      const { container } = await renderAt(
        "/settings/notifications",
        audience,
        {
          seen,
        },
      );
      const ids = [...container.querySelectorAll("section[id]")].map(
        (node) => node.id,
      );
      expect(`${audience} ${ids.at(-1)}`).toBe(
        `${audience} ${shown ? "team-check-ins" : "check-ins"}`,
      );
      expect(`${audience} ${ids.includes("team-check-ins")}`).toBe(
        `${audience} ${shown}`,
      );
      expect(`${audience} ${seen.includes("GET /api/admin/enterprise")}`).toBe(
        `${audience} ${shown}`,
      );
      cleanup();
      queryClient.clear();
    }
  },
  PAGE_MS * 3,
);
