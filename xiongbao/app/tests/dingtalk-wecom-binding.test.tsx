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
  DingTalkAdminSection,
  DingTalkBindingSection,
  WeComAdminSection,
  WeComBindingSection,
} from "@/components/settings/dingtalk-wecom-binding";
import { UpdateRoutingSection } from "@/components/settings/update-routing";
import { authKeys } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * 钉钉 Stream 与企业微信原生 IM 前端设置、绑定与通知路由单测（路线图 T-12 Part 2）：
 * - 部署未开启 `available.dingtalk` / `available.wecom` 时四节均不渲染、零后台请求；
 * - 个人一次性口令绑定、解绑以及「消息发到哪里」路由开关联动；
 * - 管理员应用配置：非管理员不可见、字段校验、可选字段显式清除、企业微信回调地址展示、绝不回显密钥、停用与删除。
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

type DingTalkConn = {
  id: string;
  appId: string;
  appName: string | null;
  receiveMode: "ws" | "webhook";
  status: "connected" | "error" | "disabled";
  lastError: string | null;
  lastConnectedAt: string | null;
  robotCode?: string | null;
  hasCardTemplateId?: boolean;
};

type WeComConn = {
  id: string;
  corpId: string;
  agentId: number | null;
  appName: string | null;
  receiveMode: "ws" | "webhook";
  status: "connected" | "error" | "disabled";
  lastError: string | null;
  lastConnectedAt: string | null;
  hasCallbackConfig?: boolean;
};

type BoundInfo = { displayName: string | null; boundAt: string } | null;

type ImState = {
  dingtalkEnabled: boolean;
  dingtalkAdmin: DingTalkConn | null;
  dingtalkBound: BoundInfo;
  wecomEnabled: boolean;
  wecomAdmin: WeComConn | null;
  wecomBound: BoundInfo;
  routing?: Record<string, unknown>;
};

const VALID_AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

const requests: string[] = [];
const bodies: { path: string; method: string; body: unknown }[] = [];

function serving(initial: ImState) {
  requests.length = 0;
  bodies.length = 0;
  const state: ImState = { ...initial };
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
          feishu: false,
          dingtalk: state.dingtalkEnabled,
          wecom: state.wecomEnabled,
        },
        wechat: null,
      });
    }

    if (path === "/api/delivery/dingtalk/me" && method === "GET") {
      const active =
        state.dingtalkEnabled &&
        state.dingtalkAdmin !== null &&
        state.dingtalkAdmin.status !== "disabled";
      return Response.json({
        available: active,
        appName: active ? (state.dingtalkAdmin?.appName ?? null) : null,
        bound: active ? state.dingtalkBound : null,
      });
    }
    if (path === "/api/delivery/dingtalk/link-code" && method === "POST") {
      return Response.json({
        code: "XB-DT88",
        expiresAt: "2026-12-11T12:10:00Z",
        command: "绑定 XB-DT88",
      });
    }
    if (path === "/api/delivery/dingtalk/me" && method === "DELETE") {
      state.dingtalkBound = null;
      return new Response(null, { status: 204 });
    }
    if (path === "/api/delivery/dingtalk/admin" && method === "GET") {
      return Response.json({
        enabled: state.dingtalkEnabled,
        connection: state.dingtalkAdmin,
      });
    }
    if (path === "/api/delivery/dingtalk/admin" && method === "PUT") {
      const body = parsedBody as {
        appId: string;
        robotCode?: string;
        cardTemplateId?: string;
      };
      const prev = state.dingtalkAdmin;
      const nextRobot =
        body.robotCode !== undefined
          ? body.robotCode || null
          : (prev?.robotCode ?? null);
      const nextHasCard =
        body.cardTemplateId !== undefined
          ? Boolean(body.cardTemplateId)
          : Boolean(prev?.hasCardTemplateId);
      state.dingtalkAdmin = {
        id: "dt-conn-1",
        appId: body.appId,
        appName: "研发钉钉助手",
        receiveMode: "ws",
        status: "connected",
        lastError: null,
        lastConnectedAt: "2026-12-11T12:00:00Z",
        robotCode: nextRobot,
        hasCardTemplateId: nextHasCard,
      };
      return Response.json({
        enabled: true,
        connection: state.dingtalkAdmin,
      });
    }
    if (path === "/api/delivery/dingtalk/admin/disable" && method === "POST") {
      if (state.dingtalkAdmin) {
        state.dingtalkAdmin = { ...state.dingtalkAdmin, status: "disabled" };
      }
      return Response.json({
        enabled: state.dingtalkEnabled,
        connection: state.dingtalkAdmin,
      });
    }
    if (path === "/api/delivery/dingtalk/admin" && method === "DELETE") {
      state.dingtalkAdmin = null;
      state.dingtalkBound = null;
      return new Response(null, { status: 204 });
    }

    if (path === "/api/delivery/wecom/me" && method === "GET") {
      const active =
        state.wecomEnabled &&
        state.wecomAdmin !== null &&
        state.wecomAdmin.status !== "disabled";
      return Response.json({
        available: active,
        appName: active ? (state.wecomAdmin?.appName ?? null) : null,
        bound: active ? state.wecomBound : null,
      });
    }
    if (path === "/api/delivery/wecom/link-code" && method === "POST") {
      return Response.json({
        code: "XB-WC66",
        expiresAt: "2026-12-11T12:10:00Z",
        command: "绑定 XB-WC66",
      });
    }
    if (path === "/api/delivery/wecom/me" && method === "DELETE") {
      state.wecomBound = null;
      return new Response(null, { status: 204 });
    }
    if (path === "/api/delivery/wecom/admin" && method === "GET") {
      return Response.json({
        enabled: state.wecomEnabled,
        connection: state.wecomAdmin,
      });
    }
    if (path === "/api/delivery/wecom/admin" && method === "PUT") {
      const body = parsedBody as { corpId: string; agentId: number };
      state.wecomAdmin = {
        id: "wc-conn-1",
        corpId: body.corpId,
        agentId: body.agentId,
        appName: "企微办公助手",
        receiveMode: "webhook",
        status: "connected",
        lastError: null,
        lastConnectedAt: "2026-12-11T12:00:00Z",
        hasCallbackConfig: true,
      };
      return Response.json({
        enabled: true,
        connection: state.wecomAdmin,
      });
    }
    if (path === "/api/delivery/wecom/admin/disable" && method === "POST") {
      if (state.wecomAdmin) {
        state.wecomAdmin = { ...state.wecomAdmin, status: "disabled" };
      }
      return Response.json({
        enabled: state.wecomEnabled,
        connection: state.wecomAdmin,
      });
    }
    if (path === "/api/delivery/wecom/admin" && method === "DELETE") {
      state.wecomAdmin = null;
      state.wecomBound = null;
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

test("未开启钉钉与企业微信时，四节均不渲染且不发出任何通道接口请求", async () => {
  serving({
    dingtalkEnabled: false,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkBindingSection />
      <WeComBindingSection />
      <DingTalkAdminSection />
      <WeComAdminSection />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(requests).toContain("GET /api/delivery"));
  expect(view.container.textContent).toBe("");
  expect(
    requests.filter(
      (entry) =>
        entry.includes("/api/delivery/dingtalk") ||
        entry.includes("/api/delivery/wecom"),
    ),
  ).toEqual([]);
});

test("钉钉个人绑定与路由开关联动：未接入提示、口令签发、默认开启开关及解绑", async () => {
  serving({
    dingtalkEnabled: true,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  const unconfigured = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkBindingSection />
    </QueryClientProvider>,
  );
  expect(
    await unconfigured.findByText(/管理员还没有接入钉钉应用/),
  ).toBeTruthy();
  expect(unconfigured.queryByRole("button", { name: "绑定钉钉" })).toBeNull();
  cleanup();
  queryClient.clear();

  serving({
    dingtalkEnabled: true,
    dingtalkAdmin: {
      id: "dt-conn-1",
      appId: "ding_app_01",
      appName: "研发钉钉助手",
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
    },
    dingtalkBound: null,
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkBindingSection />
    </QueryClientProvider>,
  );
  fireEvent.click(await view.findByRole("button", { name: "绑定钉钉" }));
  const dialog = await view.findByRole("dialog");
  expect(await within(dialog).findByText("绑定 XB-DT88")).toBeTruthy();
  expect(requests).toContain("POST /api/delivery/dingtalk/link-code");
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  cleanup();
  queryClient.clear();

  serving({
    dingtalkEnabled: true,
    dingtalkAdmin: {
      id: "dt-conn-1",
      appId: "ding_app_01",
      appName: "研发钉钉助手",
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
    },
    dingtalkBound: { displayName: "李四", boundAt: "2026-12-11T09:00:00Z" },
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  const boundView = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkBindingSection />
      <UpdateRoutingSection />
    </QueryClientProvider>,
  );
  expect(await boundView.findByText(/已绑定 · 李四/)).toBeTruthy();
  const dtSwitch = await boundView.findByRole("switch", { name: "进展：钉钉" });
  expect(dtSwitch.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(dtSwitch);
  await waitFor(() =>
    expect(
      bodies.some((entry) => entry.path === "/api/bots/routing/progress"),
    ).toBe(true),
  );
  expect(
    bodies.find((entry) => entry.path === "/api/bots/routing/progress")?.body,
  ).toEqual({
    transports: ["push", "slack", "teams", "sms", "feishu", "wecom"],
  });

  fireEvent.click(boundView.getByRole("button", { name: "解绑" }));
  const confirm = await boundView.findByRole("dialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "确认解绑" }));
  await waitFor(() =>
    expect(requests).toContain("DELETE /api/delivery/dingtalk/me"),
  );
});

test("钉钉管理员配置：普通成员不可见；管理员接入、清除可选字段、停用与删除且不回显密钥", async () => {
  serving({
    dingtalkEnabled: true,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "member-1",
    role: "member",
  });
  const memberView = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkAdminSection />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(requests).toContain("GET /api/delivery"));
  expect(memberView.container.textContent).toBe("");
  expect(
    requests.filter((entry) => entry.includes("/api/delivery/dingtalk/admin")),
  ).toEqual([]);
  cleanup();
  queryClient.clear();

  serving({
    dingtalkEnabled: true,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: false,
    wecomAdmin: null,
    wecomBound: null,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const adminView = render(
    <QueryClientProvider client={queryClient}>
      <DingTalkAdminSection />
    </QueryClientProvider>,
  );
  fireEvent.click(await adminView.findByRole("button", { name: "接入钉钉" }));
  const dialog = await adminView.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Client ID（AppKey）"), {
    target: { value: "ding_live_001" },
  });
  fireEvent.change(within(dialog).getByLabelText("Client Secret（应用密钥）"), {
    target: { value: "dt_secret_xyz" },
  });
  fireEvent.change(
    within(dialog).getByLabelText("机器人编码（RobotCode，可选）"),
    { target: { value: "ding_robot_001" } },
  );
  fireEvent.change(within(dialog).getByLabelText("交互卡片模板编号（可选）"), {
    target: { value: "tpl_card_001.schema" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "检测连接并保存" }),
  );

  await waitFor(() =>
    expect(requests).toContain("PUT /api/delivery/dingtalk/admin"),
  );
  expect(
    await adminView.findByText(/研发钉钉助手（ding_live_001）/),
  ).toBeTruthy();
  expect(adminView.container.textContent).not.toContain("dt_secret_xyz");

  // 打开修改配置：点「清除已保存编码」再点「取消清除」必须恢复原值而非静默清空
  fireEvent.click(adminView.getByRole("button", { name: "修改配置" }));
  const cancelDialog = await adminView.findByRole("dialog");
  const robotInput = within(cancelDialog).getByLabelText(
    "机器人编码（RobotCode，可选）",
  ) as HTMLInputElement;
  expect(robotInput.value).toBe("ding_robot_001");
  fireEvent.click(
    within(cancelDialog).getByRole("button", { name: "清除已保存编码" }),
  );
  expect(robotInput.value).toBe("");
  fireEvent.click(
    within(cancelDialog).getByRole("button", { name: "取消清除" }),
  );
  expect(robotInput.value).toBe("ding_robot_001");
  fireEvent.click(
    within(cancelDialog).getByRole("button", { name: "检测连接并保存" }),
  );
  await waitFor(() =>
    expect(
      bodies.filter((entry) => entry.path === "/api/delivery/dingtalk/admin"),
    ).toHaveLength(2),
  );
  expect(
    bodies.filter((entry) => entry.path === "/api/delivery/dingtalk/admin")[1]
      ?.body,
  ).toEqual({
    appId: "ding_live_001",
    robotCode: "ding_robot_001",
  });

  // 再次打开修改配置并显式清除机器人编码和卡片模板编号
  fireEvent.click(adminView.getByRole("button", { name: "修改配置" }));
  const editDialog = await adminView.findByRole("dialog");
  fireEvent.click(
    within(editDialog).getByRole("button", { name: "清除已保存编码" }),
  );
  fireEvent.click(
    within(editDialog).getByRole("button", { name: "清除已保存模板" }),
  );
  fireEvent.click(
    within(editDialog).getByRole("button", { name: "检测连接并保存" }),
  );
  await waitFor(() =>
    expect(
      bodies.filter((entry) => entry.path === "/api/delivery/dingtalk/admin"),
    ).toHaveLength(3),
  );
  expect(
    bodies.filter((entry) => entry.path === "/api/delivery/dingtalk/admin")[2]
      ?.body,
  ).toEqual({
    appId: "ding_live_001",
    robotCode: "",
    cardTemplateId: "",
  });

  fireEvent.click(adminView.getByRole("button", { name: "停用" }));
  await waitFor(() =>
    expect(requests).toContain("POST /api/delivery/dingtalk/admin/disable"),
  );
  expect(await adminView.findByText(/已停用/)).toBeTruthy();

  fireEvent.click(adminView.getByRole("button", { name: "删除连接" }));
  const delDialog = await adminView.findByRole("dialog");
  fireEvent.click(within(delDialog).getByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(requests).toContain("DELETE /api/delivery/dingtalk/admin"),
  );
});

test("企业微信管理员配置与个人绑定：回调地址展示、43 位密钥校验、绝不回显密钥与路由联动", async () => {
  serving({
    dingtalkEnabled: false,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: true,
    wecomAdmin: null,
    wecomBound: null,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    role: "admin",
  });
  const adminView = render(
    <QueryClientProvider client={queryClient}>
      <WeComAdminSection />
    </QueryClientProvider>,
  );
  fireEvent.click(
    await adminView.findByRole("button", { name: "接入企业微信" }),
  );
  const dialog = await adminView.findByRole("dialog");
  expect(
    within(dialog).getByText("http://localhost/api/delivery/webhooks/wecom"),
  ).toBeTruthy();

  fireEvent.change(within(dialog).getByLabelText("企业编号（CorpID）"), {
    target: { value: "ww1234567890" },
  });
  fireEvent.change(within(dialog).getByLabelText("应用编号（AgentId）"), {
    target: { value: "1000002" },
  });
  fireEvent.change(within(dialog).getByLabelText("应用密钥（Secret）"), {
    target: { value: "wc_secret_999" },
  });
  fireEvent.change(within(dialog).getByLabelText("接收消息回调 Token"), {
    target: { value: "wc_token_999" },
  });
  // 错误长度的 EncodingAESKey 应在前端拦截，不发 PUT
  fireEvent.change(
    within(dialog).getByLabelText("消息加密密钥（EncodingAESKey）"),
    { target: { value: "too-short" } },
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: "检测连接并保存" }),
  );
  expect(
    await within(dialog).findByText(/EncodingAESKey 格式无效/),
  ).toBeTruthy();
  expect(
    bodies.filter((entry) => entry.path === "/api/delivery/wecom/admin"),
  ).toHaveLength(0);

  // 填入合法 43 位 EncodingAESKey 后保存成功
  fireEvent.change(
    within(dialog).getByLabelText("消息加密密钥（EncodingAESKey）"),
    { target: { value: VALID_AES_KEY } },
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: "检测连接并保存" }),
  );
  await waitFor(() =>
    expect(requests).toContain("PUT /api/delivery/wecom/admin"),
  );
  expect(
    await adminView.findByText(/企微办公助手（ww1234567890 \/ 1000002）/),
  ).toBeTruthy();
  expect(adminView.container.textContent).not.toContain("wc_secret_999");
  expect(adminView.container.textContent).not.toContain("wc_token_999");
  expect(adminView.container.textContent).not.toContain(VALID_AES_KEY);
  cleanup();
  queryClient.clear();

  // 已绑定企业微信时，个人绑定卡片显示姓名并在路由开关中默认开启
  serving({
    dingtalkEnabled: false,
    dingtalkAdmin: null,
    dingtalkBound: null,
    wecomEnabled: true,
    wecomAdmin: {
      id: "wc-conn-1",
      corpId: "ww1234567890",
      agentId: 1000002,
      appName: "企微办公助手",
      receiveMode: "webhook",
      status: "connected",
      lastError: null,
      lastConnectedAt: "2026-12-11T12:00:00Z",
      hasCallbackConfig: true,
    },
    wecomBound: { displayName: "王五", boundAt: "2026-12-11T10:00:00Z" },
  });
  const boundView = render(
    <QueryClientProvider client={queryClient}>
      <WeComBindingSection />
      <UpdateRoutingSection />
    </QueryClientProvider>,
  );
  expect(await boundView.findByText(/已绑定 · 王五/)).toBeTruthy();
  const wcSwitch = await boundView.findByRole("switch", {
    name: "进展：企业微信",
  });
  expect(wcSwitch.getAttribute("aria-checked")).toBe("true");
});
