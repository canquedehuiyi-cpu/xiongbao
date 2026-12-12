import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  FeishuAdminSection,
  FeishuBindingSection,
} from "@/components/settings/feishu-binding";
import { UpdateRoutingSection } from "@/components/settings/update-routing";
import { authKeys } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * 飞书通道前端设置与绑定单测（路线图 T-11 Part 2）：
 * - 部署未开启 `available.feishu` 时两节不渲染、不发任何 `/api/delivery/feishu/*` 请求；
 * - 个人绑定流：生成一次性口令、轮询自动完成、显示绑定人与解绑；
 * - 管理员配置流：普通成员不可见、管理员保存 App ID / App Secret、Webhook 校验、停用、删除；
 * - 通知路由：已绑定飞书时「消息发到哪里」显示飞书开关且 `all` 下默认开启。
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterEach(() => queryClient.clear());
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

type FeishuState = {
  enabled: boolean;
  adminConnection: {
    id: string;
    appId: string;
    appName: string | null;
    receiveMode: "ws" | "webhook";
    status: "connected" | "error" | "disabled";
    lastError: string | null;
    lastConnectedAt: string | null;
    hasEncryptKey?: boolean;
    hasVerificationToken?: boolean;
  } | null;
  bound: { displayName: string | null; boundAt: string } | null;
  routing?: Record<string, unknown>;
};

const requests: string[] = [];
const bodies: { path: string; method: string; body: unknown }[] = [];

function serving(initial: FeishuState) {
  requests.length = 0;
  bodies.length = 0;
  const state: FeishuState = { ...initial };
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(input);
    requests.push(`${method} ${path}`);
    const parsedBody =
      typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (method !== "GET") {
      bodies.push({ path, method, body: parsedBody });
    }

    if (path === "/api/delivery") {
      return Response.json({
        bindings: [],
        devices: [],
        deliveries: [],
        available: {
          slack: false,
          teams: false,
          sms: false,
          push: true,
          wechat: false,
          feishu: state.enabled,
        },
        wechat: null,
      });
    }
    if (path === "/api/delivery/feishu/me" && method === "GET") {
      const active =
        state.enabled &&
        state.adminConnection !== null &&
        state.adminConnection.status !== "disabled";
      return Response.json({
        available: active,
        appName: active ? (state.adminConnection?.appName ?? null) : null,
        bound: active ? state.bound : null,
      });
    }
    if (path === "/api/delivery/feishu/link-code" && method === "POST") {
      return Response.json({
        code: "XB-TEST99",
        expiresAt: "2026-12-11T12:10:00Z",
        command: "绑定 XB-TEST99",
      });
    }
    if (path === "/api/delivery/feishu/me" && method === "DELETE") {
      state.bound = null;
      return new Response(null, { status: 204 });
    }
    if (path === "/api/delivery/feishu/admin" && method === "GET") {
      return Response.json({
        enabled: state.enabled,
        connection: state.adminConnection,
      });
    }
    if (path === "/api/delivery/feishu/admin" && method === "PUT") {
      const body = parsedBody as {
        appId: string;
        receiveMode: "ws" | "webhook";
        encryptKey?: string;
        verificationToken?: string;
      };
      state.adminConnection = {
        id: "conn-1",
        appId: body.appId,
        appName: "企业助理",
        receiveMode: body.receiveMode,
        status: "connected",
        lastError: null,
        lastConnectedAt: "2026-12-11T12:00:00Z",
        hasEncryptKey: Boolean(body.encryptKey),
        hasVerificationToken: Boolean(body.verificationToken),
      };
      return Response.json({
        enabled: true,
        connection: state.adminConnection,
      });
    }
    if (path === "/api/delivery/feishu/admin/disable" && method === "POST") {
      if (state.adminConnection) {
        state.adminConnection = {
          ...state.adminConnection,
          status: "disabled",
        };
      }
      return Response.json({ connection: state.adminConnection });
    }
    if (path === "/api/delivery/feishu/admin" && method === "DELETE") {
      state.adminConnection = null;
      state.bound = null;
      return new Response(null, { status: 204 });
    }
    if (path === "/api/bots/routing" && method === "GET") {
      return Response.json({
        routing: state.routing ?? {
          progress: "all",
          decision: "all",
          question: "all",
          attention: "all",
        },
      });
    }
    if (path.startsWith("/api/bots/routing/") && method === "PUT") {
      return Response.json({ routing: state.routing });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return state;
}

test("部署未开启飞书时，个人绑定与管理员配置两节均不渲染且不请求飞书接口", async () => {
  serving({ enabled: false, adminConnection: null, bound: null });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <FeishuBindingSection />
      <FeishuAdminSection />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(requests).toContain("GET /api/delivery"));
  expect(view.container.textContent).toBe("");
  expect(
    requests.filter((entry) => entry.includes("/api/delivery/feishu")),
  ).toEqual([]);
});

test("个人绑定流程：未接入时提示管理员未配置；接入后可签发口令、解绑并出现在路由开关", async () => {
  serving({ enabled: true, adminConnection: null, bound: null });
  const unconfigured = render(
    <QueryClientProvider client={queryClient}>
      <FeishuBindingSection />
    </QueryClientProvider>,
  );
  expect(
    await unconfigured.findByText(/管理员还没有接入飞书应用/),
  ).toBeTruthy();
  expect(unconfigured.queryByRole("button", { name: "绑定飞书" })).toBeNull();
  cleanup();
  queryClient.clear();

  serving({
    enabled: true,
    adminConnection: {
      id: "conn-1",
      appId: "cli_abc",
      appName: "企业助理",
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
    },
    bound: null,
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <FeishuBindingSection />
    </QueryClientProvider>,
  );
  fireEvent.click(await view.findByRole("button", { name: "绑定飞书" }));
  const dialog = await view.findByRole("dialog");
  expect(await within(dialog).findByText("绑定 XB-TEST99")).toBeTruthy();
  expect(requests).toContain("POST /api/delivery/feishu/link-code");
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  cleanup();
  queryClient.clear();

  // 已绑定时显示飞书姓名、支持解绑，并在「消息发到哪里」默认开启飞书开关
  serving({
    enabled: true,
    adminConnection: {
      id: "conn-1",
      appId: "cli_abc",
      appName: "企业助理",
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
    },
    bound: { displayName: "张三", boundAt: "2026-12-11T08:00:00Z" },
  });
  const boundView = render(
    <QueryClientProvider client={queryClient}>
      <FeishuBindingSection />
      <UpdateRoutingSection />
    </QueryClientProvider>,
  );
  expect(await boundView.findByText(/已绑定 · 张三/)).toBeTruthy();
  const feishuSwitch = await boundView.findByRole("switch", {
    name: "进展：飞书",
  });
  expect(feishuSwitch.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(feishuSwitch);
  await waitFor(() =>
    expect(
      bodies.some((entry) => entry.path === "/api/bots/routing/progress"),
    ).toBe(true),
  );
  const routingWrite = bodies.find(
    (entry) => entry.path === "/api/bots/routing/progress",
  );
  expect(routingWrite?.body).toEqual({
    transports: ["push", "slack", "teams", "sms", "dingtalk", "wecom"],
  });

  fireEvent.click(boundView.getByRole("button", { name: "解绑" }));
  const confirm = await boundView.findByRole("dialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "确认解绑" }));
  await waitFor(() =>
    expect(requests).toContain("DELETE /api/delivery/feishu/me"),
  );
});

test("管理员配置流程：普通成员不可见；管理员可接入、停用与删除且不回显密钥", async () => {
  serving({ enabled: true, adminConnection: null, bound: null });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "member-1",
    role: "member",
  });
  const memberView = render(
    <QueryClientProvider client={queryClient}>
      <FeishuAdminSection />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(requests).toContain("GET /api/delivery"));
  expect(memberView.container.textContent).toBe("");
  expect(
    requests.filter((entry) => entry.includes("/api/delivery/feishu/admin")),
  ).toEqual([]);
  cleanup();
  queryClient.clear();

  serving({ enabled: true, adminConnection: null, bound: null });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const adminView = render(
    <QueryClientProvider client={queryClient}>
      <FeishuAdminSection />
    </QueryClientProvider>,
  );
  fireEvent.click(await adminView.findByRole("button", { name: "接入飞书" }));
  const dialog = await adminView.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("应用标识（App ID）"), {
    target: { value: "cli_live_001" },
  });
  fireEvent.change(within(dialog).getByLabelText("应用密钥（App Secret）"), {
    target: { value: "sec_super_secret_001" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "校验并保存" }));

  await waitFor(() =>
    expect(requests).toContain("PUT /api/delivery/feishu/admin"),
  );
  expect(await adminView.findByText(/企业助理（cli_live_001）/)).toBeTruthy();
  expect(adminView.container.textContent).not.toContain("sec_super_secret_001");

  fireEvent.click(adminView.getByRole("button", { name: "停用" }));
  await waitFor(() =>
    expect(requests).toContain("POST /api/delivery/feishu/admin/disable"),
  );
  expect(await adminView.findByText(/已停用/)).toBeTruthy();

  fireEvent.click(adminView.getByRole("button", { name: "删除连接" }));
  const delDialog = await adminView.findByRole("dialog");
  fireEvent.click(within(delDialog).getByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(requests).toContain("DELETE /api/delivery/feishu/admin"),
  );
});

test("事件回调模式支持显式清除已保存加密密钥，且清空全部验签项时拦截提交", async () => {
  serving({
    enabled: true,
    adminConnection: {
      id: "conn-wh",
      appId: "cli_wh_001",
      appName: "回调飞书",
      receiveMode: "webhook",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
      hasEncryptKey: true,
      hasVerificationToken: true,
    },
    bound: null,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <FeishuAdminSection />
    </QueryClientProvider>,
  );

  fireEvent.click(await view.findByRole("button", { name: "修改配置" }));
  const dialog = await view.findByRole("dialog");

  // 同时清除加密密钥和校验令牌：前端校验拦截，不发出 PUT
  fireEvent.click(within(dialog).getByRole("button", { name: "清除加密密钥" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "清除校验令牌" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "校验并保存" }));
  expect(
    await within(dialog).findByText(/请至少填写加密密钥或校验令牌/),
  ).toBeTruthy();
  expect(
    bodies.filter((entry) => entry.path === "/api/delivery/feishu/admin"),
  ).toHaveLength(0);

  // 撤销清除校验令牌、仅清除加密密钥：提交时必须显式带 encryptKey: "" 并省略 verificationToken
  fireEvent.click(
    within(dialog).getByRole("button", { name: "撤销清除校验令牌" }),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "校验并保存" }));
  await waitFor(() =>
    expect(
      bodies.some((entry) => entry.path === "/api/delivery/feishu/admin"),
    ).toBe(true),
  );
  const putBody = bodies.find(
    (entry) => entry.path === "/api/delivery/feishu/admin",
  )?.body as Record<string, unknown>;
  expect(putBody).toEqual({
    appId: "cli_wh_001",
    receiveMode: "webhook",
    encryptKey: "",
  });
});
