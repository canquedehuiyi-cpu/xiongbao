import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRouter,
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  type RouterHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateAgentDialog } from "@/components/agents/create-agent-dialog";
import type { AgentProfile } from "@/lib/agents/queries";
import type { AgentReadiness } from "@/lib/agents/readiness";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { settleReactWork } from "./settle-react-work";

/**
 * 建员工对话框（settings consolidation §5.7.2、T04）：名字和谁能看到它在第一步最上面；角色由模板预填，
 * 选了模板直接往下走不报必填；运行位置用任务语言「自己的云端工作区」「连接的电脑」，取值不变；建好以后
 * 留在成功页，主按钮「选模型并开始对话」去员工设置，分开写「已选模型」和「运行检查」（readiness 的词）。
 *
 * 写法同 `create-agent-from-template.test.tsx`：打桩的 `fetch` 记下每次写入，真对话框放在只有一条路由的
 * 路由器里。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
let writes: { request: string; body: Record<string, unknown> }[] = [];
/** `GET /api/agents/agent_new/readiness` 的回答；null 表示读失败（500），"hang" 表示一直在读。 */
let readiness: AgentReadiness | null | "hang" = null;
/** `POST /api/agents` 回的新员工。 */
let createdAgent: AgentProfile;

const OWN = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "后端工程师",
  profile: {
    identity: {
      title: "后端工程师",
      roleDescription: "按需求写实现、跑测试。",
    },
    persona: { tone: "", principles: "", habits: "" },
    bible: "",
  },
  version: 1,
  updatedAt: "2026-11-04T00:00:00.000Z",
  official: false,
};
/** 自己存的模板，没写角色说明。 */
const BARE = {
  ...OWN,
  id: "33333333-3333-4333-8333-333333333333",
  name: "值班助理",
  profile: {
    ...OWN.profile,
    identity: { title: "", roleDescription: "" },
  },
};

const CREATED: AgentProfile = {
  id: "agent_new",
  name: "小后",
  title: "后端工程师",
  roleDescription: "按需求写实现、跑测试。",
  avatarSeed: "agent_new",
  visibility: "private",
  endpoint: null,
  builtIn: true,
  modelRef: null,
  persona: null,
  hasAuth: false,
  hasCallbackToken: false,
  hidden: false,
  pinned: false,
  systemOwned: false,
  canManage: true,
  mine: true,
  isolated: false,
  isolationActive: false,
  isolationOffReason: null,
};

const NO_MODEL: AgentReadiness = {
  agentId: "agent_new",
  kind: "built_in",
  model: null,
  source: "conversation",
  deploymentDefault: null,
  lastTest: null,
  verdict: "blocked",
  reason: "no_model",
};

beforeEach(() => {
  writes = [];
  readiness = NO_MODEL;
  createdAgent = CREATED;
  globalThis.fetch = Object.assign(
    async (
      path: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        writes.push({
          request: `${method} ${path}`,
          body:
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
      }
      if (path === "/api/agents/capabilities") {
        return Response.json({
          capabilities: { builtInAvailable: true, isolationAvailable: true },
        });
      }
      if (path === "/api/admin/enterprise/me") {
        return Response.json({ capabilities: { isolatedComputers: true } });
      }
      if (path === "/api/role-templates") {
        return Response.json({ templates: [OWN, BARE], official: [] });
      }
      if (path === "/api/agents" && method === "POST") {
        return Response.json({ agent: createdAgent }, { status: 201 });
      }
      if (path === "/api/agents/agent_new/readiness") {
        if (readiness === "hang") return new Promise<Response>(() => {});
        return readiness
          ? Response.json(readiness)
          : Response.json({ error: "出错了" }, { status: 500 });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

type TestRouter = AnyRouter;

function draw(
  options: {
    role?: "admin" | "user";
    onCreated?: (id: string, router: TestRouter) => void;
    setupHistory?: "replace" | "push";
    /** 不给就用内存历史。 */
    history?: () => RouterHistory;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), { edition: "team" });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "owner",
    email: "owner@example.test",
    role: options.role ?? "user",
  });
  const router = createRouter({
    history:
      options.history?.() ?? createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({
      component: () => (
        <CreateAgentDialog
          onClose={() => {}}
          onCreated={(id) => options.onCreated?.(id, router)}
          open
          setupHistory={options.setupHistory}
        />
      ),
    }),
  });
  return Object.assign(
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
    { router },
  );
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

type View = ReturnType<typeof draw>;

/** 第一步写名字，第二步选模板，到第三步选「自己的云端工作区」。 */
async function toWhereItWorks(view: View) {
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(await view.findByLabelText("名字"), "小后");
  await user.click(view.getByRole("button", { name: "下一步" }));
  await view.findByText("第 2 步，共 3 步");
  await user.selectOptions(await view.findByLabelText("从模板开始"), OWN.id);
  await user.click(view.getByRole("button", { name: "下一步" }));
  await view.findByText("第 3 步，共 3 步");
  return user;
}

async function create(view: View) {
  const user = await toWhereItWorks(view);
  await user.click(view.getByRole("radio", { name: /自己的云端工作区/ }));
  await user.click(view.getByRole("button", { name: "创建员工" }));
  await settle();
  return user;
}

/** 成功页一行的全部文字：行名所在的那一行。 */
function row(view: View, title: string): string {
  const cell = view.getByText(title);
  const item = cell.closest('[data-slot="item"]');
  if (!item) throw new Error(`no row for ${title}`);
  return item.textContent ?? "";
}

test("名字和谁能看到它在第一步最上面，角色在第二步", async () => {
  const view = draw();
  const name = await view.findByLabelText("名字");
  expect(view.getByText("第 1 步，共 3 步")).toBeTruthy();
  const choices = view.getAllByRole("radio");
  expect(choices.map((choice) => choice.getAttribute("value"))).toEqual([
    "private",
    "public",
  ]);
  // 名字在前，可见范围紧跟着。
  expect(
    name.compareDocumentPosition(choices[0] as Node) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(view.queryByLabelText("角色")).toBeNull();
  expect(view.queryByLabelText("从模板开始")).toBeNull();
});

test("选了模板，角色说明已预填，直接提交不报必填", async () => {
  const view = draw();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(await view.findByLabelText("名字"), "小后");
  await user.click(view.getByRole("button", { name: "下一步" }));
  await view.findByText("第 2 步，共 3 步");

  // 模板里没写角色说明，也给填上，不留空。
  await user.selectOptions(await view.findByLabelText("从模板开始"), BARE.id);
  expect(
    (view.getByLabelText("角色") as HTMLTextAreaElement).value.trim(),
  ).not.toBe("");

  await user.selectOptions(view.getByLabelText("从模板开始"), OWN.id);
  expect((view.getByLabelText("角色") as HTMLTextAreaElement).value).toBe(
    "按需求写实现、跑测试。",
  );
  await user.click(view.getByRole("button", { name: "下一步" }));
  expect(await view.findByText("第 3 步，共 3 步")).toBeTruthy();
  expect(view.queryByText("角色说明为必填项。")).toBeNull();

  await user.click(view.getByRole("radio", { name: /自己的云端工作区/ }));
  await user.click(view.getByRole("button", { name: "创建员工" }));
  await settle();
  expect(writes.map((write) => write.request)).toEqual(["POST /api/agents"]);
  expect(writes[0]?.body).toMatchObject({
    name: "小后",
    roleDescription: "按需求写实现、跑测试。",
    visibility: "private",
    roleTemplate: { id: OWN.id, version: 1 },
  });
});

test("运行位置写「自己的云端工作区」「连接的电脑」", async () => {
  const view = draw();
  const body = view.container.ownerDocument.body;
  await view.findByLabelText("名字");
  // 对话框普通成员也能打开：三步里都不出现「部署」。
  expect(body.textContent).not.toContain("部署");
  const user = await toWhereItWorks(view);
  expect(body.textContent).not.toContain("部署");

  expect(view.getByText("它在哪里工作？")).toBeTruthy();
  const cloud = view.getByRole("radio", { name: /自己的云端工作区/ });
  const computer = view.getByRole("radio", { name: /连接的电脑/ });
  // 只改文字，取值不变。
  expect(cloud.getAttribute("value")).toBe("builtin");
  expect(computer.getAttribute("value")).toBe("managed");
  expect(view.queryByText("内置")).toBeNull();
  expect(view.queryByText("自托管")).toBeNull();

  await user.click(computer);
  expect(view.getByLabelText("员工地址")).toBeTruthy();
  expect(body.textContent).not.toContain("部署");
  await user.click(view.getByRole("button", { name: "创建员工" }));
  expect(
    await view.findByText("选了连接的电脑，就要填写员工地址。"),
  ).toBeTruthy();
  expect(writes).toEqual([]);
});

test("成功页主按钮「选模型并开始对话」，有「已选模型」和「运行检查」两行", async () => {
  const created: string[] = [];
  const view = draw({ onCreated: (id) => created.push(id) });
  const user = await create(view);

  const primary = await view.findByRole("link", { name: "选模型并开始对话" });
  expect(primary.getAttribute("href")).toBe("/bots/agent_new/setup");
  expect(row(view, "已选模型")).toContain("还没选");
  expect(row(view, "运行检查")).toContain("这位员工还没选模型");
  expect(view.getByText("给它选好模型，就能开始对话。")).toBeTruthy();
  const pick = view.getByRole("link", { name: "选模型" });
  expect(pick.getAttribute("href")).toBe("/bots/agent_new/setup");
  // 建好了不马上走：调用方的 onCreated 等人点「完成」。
  expect(created).toEqual([]);

  await user.click(view.getByRole("button", { name: "完成" }));
  expect(created).toEqual(["agent_new"]);
});

test("运行检查用 readiness 的原话；读不到写「读不到」", async () => {
  readiness = {
    ...NO_MODEL,
    model: "示例模型",
    deploymentDefault: "示例模型",
    verdict: "ready",
    reason: null,
  };
  const ready = draw();
  await create(ready);
  await ready.findByRole("link", { name: "选模型并开始对话" });
  await settle();
  expect(row(ready, "运行检查")).toContain("可以派活 · 示例模型");
  // 员工自己没绑模型，还是「还没选」。
  expect(row(ready, "已选模型")).toContain("还没选");
  // 副标题跟着状态：能派活时不再说「选好模型才能开始」。
  expect(ready.getByText("它现在就能派活，也可以另选一个模型。")).toBeTruthy();
  expect(ready.queryByText("给它选好模型，就能开始对话。")).toBeNull();
  cleanup();
  writes = [];

  readiness = null;
  const broken = draw();
  await create(broken);
  await broken.findByRole("link", { name: "选模型并开始对话" });
  await settle();
  expect(row(broken, "运行检查")).toContain("读不到");
  // 服务器原话（可能是英文）不照搬，写中文的下一步。
  expect(row(broken, "运行检查")).not.toContain("出错了");
  expect(row(broken, "运行检查")).toContain("稍后可以在员工设置里再看。");
});

test("管理员和成员看到的下一步不同，照 status-words", async () => {
  readiness = { ...NO_MODEL, reason: "key_rejected" };
  const member = draw({ role: "user" });
  await create(member);
  await settle();
  expect(row(member, "运行检查")).toContain("模型服务商不认这把密钥");
  expect(row(member, "运行检查")).toContain("告诉管理员");
  cleanup();
  writes = [];

  const admin = draw({ role: "admin" });
  await create(admin);
  await settle();
  expect(admin.getByRole("link", { name: "改密钥" })).toBeTruthy();
});

test("新对话页（push）：点主按钮先调 onCreated 放进收件人，再新开一条历史去员工设置", async () => {
  const created: string[] = [];
  const view = draw({
    setupHistory: "push",
    // 同新对话页：建好的员工写进这条草稿的地址。
    onCreated: (id, router) => {
      created.push(id);
      // 测试路由树只有根路由，类型按全局注册的路由算，`agent` 不在 `/` 的查询参数里，所以转一下。
      void router.navigate({
        replace: true,
        search: { agent: id } as never,
        to: "/",
      });
    },
  });
  const user = await create(view);
  expect(view.router.history.length).toBe(1);
  await user.click(await view.findByRole("link", { name: "选模型并开始对话" }));
  await settle();
  expect(created).toEqual(["agent_new"]);
  expect(view.router.state.location.pathname).toBe("/bots/agent_new/setup");
  expect(view.router.history.length).toBe(2);
  // 返回回到草稿，新员工在地址里。
  await act(async () => view.router.history.back());
  await settle();
  expect(view.router.state.location.pathname).toBe("/");
  expect(view.router.state.location.search).toEqual({ agent: "agent_new" });
});

test("新对话页（push）在浏览器里：调用方写进当前这条的先交给浏览器，主按钮再另开一条（终审 #17）", async () => {
  // 浏览器历史把同一轮里的 replace 和 push 合成一次 push，replace 写的东西就丢了；按浏览器收到的调用核对。
  window.history.replaceState(null, "", "/");
  const view = draw({
    setupHistory: "push",
    history: () => createBrowserHistory(),
    onCreated: (id, router) => {
      void router.navigate({
        replace: true,
        search: { agent: id } as never,
        to: "/",
      });
    },
  });
  const user = await create(view);
  const calls: string[] = [];
  const push = spyOn(window.history, "pushState").mockImplementation(function (
    this: History,
    ...args
  ) {
    calls.push(`push ${String(args[2])}`);
  });
  const replace = spyOn(window.history, "replaceState").mockImplementation(
    function (this: History, ...args) {
      calls.push(`replace ${String(args[2])}`);
    },
  );
  try {
    await user.click(
      await view.findByRole("link", { name: "选模型并开始对话" }),
    );
    await settle();
  } finally {
    push.mockRestore();
    replace.mockRestore();
    view.unmount();
    view.router.history.destroy();
  }
  expect(calls).toEqual([
    "replace /?agent=agent_new",
    "push /bots/agent_new/setup",
  ]);
});

test("员工页（默认 replace）：点主按钮顶掉打开向导的那条，不调 onCreated", async () => {
  const created: string[] = [];
  const view = draw({ onCreated: (id) => created.push(id) });
  const user = await create(view);
  await user.click(await view.findByRole("link", { name: "选模型并开始对话" }));
  await settle();
  expect(view.router.state.location.pathname).toBe("/bots/agent_new/setup");
  expect(view.router.history.length).toBe(1);
  expect(created).toEqual([]);
});

test("成功页上按 Esc 也算建好，交给 onCreated", async () => {
  const created: string[] = [];
  const view = draw({ onCreated: (id) => created.push(id) });
  const user = await create(view);
  await view.findByRole("link", { name: "选模型并开始对话" });
  await user.keyboard("{Escape}");
  await settle();
  expect(created).toEqual(["agent_new"]);
});

test("成功页上点右上角关闭也算建好，交给 onCreated", async () => {
  const created: string[] = [];
  const view = draw({ onCreated: (id) => created.push(id) });
  const user = await create(view);
  await view.findByRole("link", { name: "选模型并开始对话" });
  await user.click(view.getByRole("button", { name: "关闭" }));
  await settle();
  expect(created).toEqual(["agent_new"]);
});

test("连接的电脑上的员工：成功页不叫人选模型，主按钮打开员工设置", async () => {
  createdAgent = {
    ...CREATED,
    endpoint: "https://agent.example.test/ag-ui",
    builtIn: false,
  };
  readiness = {
    ...NO_MODEL,
    kind: "remote",
    source: "remote",
    verdict: "remote",
    reason: null,
  };
  const view = draw();
  const user = await toWhereItWorks(view);
  await user.click(view.getByRole("radio", { name: /连接的电脑/ }));
  await user.type(
    view.getByLabelText("员工地址"),
    "https://agent.example.test/ag-ui",
  );
  await user.click(view.getByRole("button", { name: "创建员工" }));
  await settle();
  expect(writes[0]?.body).toMatchObject({
    endpoint: "https://agent.example.test/ag-ui",
  });

  const primary = await view.findByRole("link", { name: "打开员工设置" });
  expect(primary.getAttribute("href")).toBe("/bots/agent_new/setup");
  expect(view.queryByRole("link", { name: "选模型并开始对话" })).toBeNull();
  expect(
    view.getByText("它用自己选的模型。打开员工设置可以查看它的地址和连接。"),
  ).toBeTruthy();
  expect(view.queryByText("给它选好模型，就能开始对话。")).toBeNull();
  expect(row(view, "已选模型")).toContain("由对方自己选择");
  expect(row(view, "运行检查")).toContain("由对方自己选择，运行时才知道");
});

test("员工绑了模型、运行检查还在读时，已选模型不留空", async () => {
  createdAgent = {
    ...CREATED,
    modelRef: "44444444-4444-4444-8444-444444444444",
  };
  readiness = "hang";
  const view = draw();
  await create(view);
  await view.findByRole("link", { name: "选模型并开始对话" });
  expect(row(view, "已选模型")).toContain("正在读取…");
  expect(row(view, "运行检查")).toContain("正在检查…");
});
