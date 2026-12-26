import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AdvancedApprovalSettings,
  ApprovalSettings,
} from "@/components/approvals/settings";
import { TeamApprovalSection } from "@/components/approvals/team-settings";
import { queryClient as appQueryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * 审批与安全页上成员自己的审批设置：「什么时候先问你」（`ApprovalSettings`）、「更多检查」和「对所有员工生效的
 * 规则」（`AdvancedApprovalSettings`，页面上收在「高级设置」里），还有团队的
 * 「强制危险命令审批」开关。这些原来在 `/approvals` 收件箱里测（approvals-rules.test.tsx），收件箱只剩待办后
 * 搬到这里，对着现在唯一的写入点。
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  appQueryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
let role: "user" | "admin" = "user";
let team: Record<string, unknown> = {};
const sent: { path: string; method: string; body: unknown }[] = [];

function inbox() {
  return {
    enabled: false,
    requests: [],
    rules: [
      {
        id: "mine",
        botId: "*",
        toolRef: "mcp/gmail/*",
        effect: "*",
        scope: "*",
        behaviour: "allow",
      },
    ],
    teamRules: [
      {
        id: "locked",
        botId: "*",
        toolRef: "mcp/drive/share",
        effect: "*",
        scope: "*",
        behaviour: "ask",
      },
    ],
    preferences: { enabled: false, autoReview: false, hostCommands: "allow" },
    team: {
      enforceAutoReview: true,
      customRulesEnabled: true,
      hostCommandsCap: "ask",
      enforceDangerousCommands: false,
      ...team,
    },
    hostCommands: "ask",
    questions: [],
  };
}

beforeEach(() => {
  sent.length = 0;
  role = "user";
  team = {};
  global.fetch = Object.assign(
    async (path: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(path);
      if (init?.method && init.method !== "GET") {
        sent.push({
          path: url,
          method: init.method,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true });
      }
      if (url === "/api/approvals") return Response.json(inbox());
      if (url.startsWith("/api/agents")) return Response.json({ agents: [] });
      if (url === "/api/me")
        return Response.json({
          user: { id: "me", email: "me@example.test", role },
        });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  global.fetch = originalFetch;
});

function draw(
  ui = (
    <>
      <ApprovalSettings />
      <AdvancedApprovalSettings />
    </>
  ),
) {
  const root = createRootRoute({ component: () => ui });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("team rules are shown locked to a member, with the admin's notes beside the switches", async () => {
  team = { hostCommandsCap: "ask" };
  const view = draw();
  await view.findByText("做之前先问（团队规则）");
  expect(view.getByText("已锁定")).toBeTruthy();
  const review = view.getByRole("switch", { name: "自动审查" });
  expect(review.getAttribute("aria-checked")).toBe("true");
  expect(
    review.hasAttribute("disabled") ||
      review.getAttribute("data-disabled") !== null,
  ).toBe(true);
  expect(view.getByText(/管理员要求开启/)).toBeTruthy();
  expect(view.getByText(/管理员把这一项限定为「每次都问」/)).toBeTruthy();
});

test("the one choice: asking about what matters is the recommended default, and asking before every change is a click", async () => {
  const view = draw(<ApprovalSettings />);
  const important = (await view.findByRole("radio", {
    name: "只在重要的事上问我",
  })) as HTMLInputElement;
  await waitFor(() => expect(important.checked).toBe(true));
  expect(important.closest("label")?.textContent).toContain("推荐");
  // What always asks is said whichever is chosen.
  expect(view.getByText(/删除、发送、分享或发布内容之前/)).toBeTruthy();
  await userEvent
    .setup({ document })
    .click(view.getByRole("radio", { name: "改动前先问我" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/preferences",
      method: "PATCH",
      body: { enabled: true },
    }),
  );
});

test("a member changes a saved rule in place", async () => {
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(
    await view.findByRole("combobox", {
      name: "「Gmail 上的任何操作」的处理方式",
    }),
  );
  await user.click(await view.findByRole("option", { name: "交给你来做" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/rules/mine",
      method: "PATCH",
      body: { behaviour: "hand_off" },
    }),
  );
  // The team's rule is not theirs to change.
  expect(
    view.queryByRole("combobox", { name: "「mcp/drive/share」的处理方式" }),
  ).toBeNull();
});

test("a member can choose 禁用 for a rule of their own", async () => {
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(
    await view.findByRole("combobox", {
      name: "「Gmail 上的任何操作」的处理方式",
    }),
  );
  await user.click(await view.findByRole("option", { name: "禁用" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/rules/mine",
      method: "PATCH",
      body: { behaviour: "deny" },
    }),
  );
});

test("a member adds a rule with one of the four behaviours", async () => {
  const view = draw();
  const user = userEvent.setup({ document });
  await user.click(await view.findByRole("button", { name: /添加规则/ }));
  await user.type(
    view.getByRole("textbox", { name: "工具或应用" }),
    "mcp/slack/*",
  );
  await user.click(view.getByRole("combobox", { name: "处理方式" }));
  await user.click(await view.findByRole("option", { name: "预先批准过才做" }));
  await user.click(view.getByRole("button", { name: "保存规则" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/rules",
      method: "POST",
      body: {
        botId: "*",
        toolRef: "mcp/slack/*",
        effect: "*",
        scope: "*",
        behaviour: "pre_approved",
      },
    }),
  );
});

test("an administrator's 强制危险命令审批 switch sends its PATCH", async () => {
  role = "admin";
  const view = draw(<TeamApprovalSection />);
  const toggle = await view.findByRole("switch", { name: "强制危险命令审批" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  const user = userEvent.setup({ document });
  await user.click(toggle);
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { enforceDangerousCommands: true },
    }),
  );
});
