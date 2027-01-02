import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as ReactCoreV2 from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { text } from "prompt-area/helpers";
import type { ReactNode } from "react";
import { Composer } from "@/components/channels/composer/composer";
import {
  clearStashedDraft,
  peekReturnPoint,
  readStashedDraft,
  saveReturnPoint,
  stashDraft,
  takeReturnPoint,
} from "@/components/channels/composer/draft";
import {
  boundModelOf,
  ComposerModel,
} from "@/components/channels/composer/model-picker";
import { ReturnToConversation } from "@/components/channels/composer/return-to-conversation";
import {
  boundModelLabel,
  ComposerStatusLine,
  executionPlaceOf,
} from "@/components/channels/composer/status-line";
import type { AgentProfile } from "@/lib/agents/queries";
import {
  type AgentReadiness,
  agentReadinessQueryOptions,
} from "@/lib/agents/readiness";
import { type AppAccess, botAppsQueryOptions } from "@/lib/app-access/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import {
  type ModelCatalogue,
  modelLibraryQueryOptions,
} from "@/lib/models/queries";
import {
  connectionsQueryOptions,
  type PluginServer,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { sidebarQueryOptions } from "@/lib/threads/sidebar";
import type { SidebarEnvironment } from "../../shared/conversation-sidebar";
import { settleReactWork } from "./settle-react-work";

/*
 * 发送区状态行（settings consolidation §5.7.3、§16.2）：输入框上方写发给谁、在哪儿执行（只读，后面跟「去员工
 * 设置改」）、相关能力的状态点；点「去连接」离开时草稿和附件存下，连接页顶部给「回到原来的对话」；正在运行时
 * 发送按钮旁写「本轮完成后发送」；员工绑定了模型时发送区只读显示绑定的模型。
 *
 * 数据都预先放进 QueryClient（`staleTime: Infinity`），fetch 换成一律 404，什么都不真的请求。
 */

let registeredHere = false;
const realFetch = globalThis.fetch;
const realUseAttachments = ReactCoreV2.useAttachments;
const useAttachmentsSpy = spyOn(ReactCoreV2, "useAttachments");
/** 下一次挂载的输入框上先放着的附件（模拟已经传好的一份文件）；空就是钩子原样。 */
let preloaded: ReactCoreV2.Attachment[] = [];
const mergedFor = new WeakMap<object, ReactCoreV2.Attachment[]>();

beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  useAttachmentsSpy.mockImplementation(
    (config: Parameters<typeof realUseAttachments>[0]) => {
      const hook = realUseAttachments(config);
      if (preloaded.length === 0) return hook;
      // 同一份钩子附件拼出同一个数组，输入框里按附件算的 memo 不会每次都重算。
      let merged = mergedFor.get(hook.attachments);
      if (!merged) {
        merged = [...preloaded, ...hook.attachments];
        mergedFor.set(hook.attachments, merged);
      }
      return { ...hook, attachments: merged };
    },
  );
});
const clients = new Set<QueryClient>();
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  preloaded = [];
  takeReturnPoint();
  clearStashedDraft("c1");
});
afterAll(async () => {
  useAttachmentsSpy.mockRestore();
  globalThis.fetch = realFetch;
  await settleReactWork();
  if (registeredHere) GlobalRegistrator.unregister();
});

const agent = (overrides: Partial<AgentProfile> = {}): AgentProfile =>
  ({
    id: "a1",
    name: "测试员工",
    title: "",
    roleDescription: "",
    avatarSeed: "a1",
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    modelRef: null,
    persona: null,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    mine: true,
    isolated: false,
    isolationActive: false,
    isolationOffReason: null,
    ...overrides,
  }) as AgentProfile;

/** 往编辑器里打字的办法（同 composer-send-failure）：一次纯文本粘贴，落在光标处。 */
function typeInto(container: HTMLElement, words: string) {
  const editor = container.querySelector("[contenteditable]") as HTMLElement;
  editor.focus();
  const caret = document.createRange();
  caret.selectNodeContents(editor);
  caret.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(caret);
  fireEvent.paste(editor, {
    clipboardData: {
      files: [],
      items: [],
      types: ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? words : ""),
    },
  });
}

const readiness = (
  overrides: Partial<AgentReadiness> = {},
): AgentReadiness => ({
  agentId: "a1",
  kind: "built_in",
  model: "deepseek/deepseek-chat",
  source: "conversation",
  deploymentDefault: "deepseek/deepseek-chat",
  lastTest: null,
  verdict: "ready",
  reason: null,
  ...overrides,
});

const app = (overrides: Partial<AppAccess> = {}): AppAccess => ({
  key: "team:baidu",
  displayName: "百度网盘",
  logo: null,
  provider: "catalogue",
  account: "personal",
  connect: "oauth",
  authScheme: null,
  accountMode: "personal",
  state: "ready",
  unavailable: null,
  accountHolder: "you",
  asksFirst: false,
  granted: true,
  ownerGrants: "any",
  givenByOwner: false,
  needsConnect: false,
  connectedAt: null,
  requestKind: null,
  request: null,
  ...overrides,
});

const baiduServer = {
  id: "team:baidu",
  title: "百度网盘",
  tools: [
    {
      name: "list_files",
      ref: "baidu/list_files",
      effect: "read",
      grantedTo: ["a1"],
    },
  ],
} as unknown as PluginServer;

/** 一份放好了数据的 QueryClient：成员、团队版，员工的 readiness 和应用。 */
function seededClient(input: {
  readiness?: AgentReadiness;
  apps?: AppAccess[];
  connected?: string[];
  /** 对话 t1 侧栏的「环境」；不给就是云端，给 null 就不放，侧栏读取走 404（读不到侧栏）。 */
  environment?: SidebarEnvironment | null;
  /** 你的模型库；不给就不放，读取走 404。 */
  library?: {
    models: { id: string; label: string | null; modelName: string }[];
    pool: { id: string; label: string | null; modelName: string }[];
  };
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.add(client);
  client.setQueryData(currentUserQueryOptions().queryKey, {
    id: "u1",
    role: "member",
  } as never);
  client.setQueryData(deploymentCapabilitiesQueryOptions().queryKey, {
    generativeUi: false,
    selfHostBanner: false,
    localEvaluation: false,
    edition: "team",
  });
  client.setQueryData(
    agentReadinessQueryOptions("a1").queryKey,
    input.readiness ?? readiness(),
  );
  client.setQueryData(botAppsQueryOptions("a1").queryKey, input.apps ?? []);
  client.setQueryData(connectionsQueryOptions().queryKey, {
    connections: (input.connected ?? []).map((serverId) => ({ serverId })),
    redirectUri: null,
  } as never);
  client.setQueryData(pluginsPageQueryOptions().queryKey, {
    catalogue: [],
    servers: [baiduServer],
    skills: [],
    botsMayCallBack: true,
  } as never);
  const environment =
    input.environment === undefined ? onCloud : input.environment;
  if (environment)
    client.setQueryData(sidebarQueryOptions({ threadId: "t1" }).queryKey, {
      environment,
    } as never);
  if (input.library)
    client.setQueryData(modelLibraryQueryOptions().queryKey, {
      ...input.library,
      templates: [],
      customModels: true,
    } as never);
  return client;
}

const onCloud: SidebarEnvironment = { kind: "cloud", model: null };

const onLaptop: SidebarEnvironment = {
  kind: "device",
  deviceName: "演示笔记本",
  online: true,
  project: { id: "p1", name: "门店报表" },
  model: { label: "DeepSeek 推理" },
};

/**
 * 一个小路由：对话页画输入框（带状态行），连接页、员工设置页、技能与应用页各画一个能认出来的标记，连接页
 * 顶部再画「回到原来的对话」。
 */
function drawRoutes(client: QueryClient, conversation: () => ReactNode) {
  const root = createRootRoute();
  const page = (path: string, component: () => ReactNode) =>
    createRoute({ getParentRoute: () => root, path, component } as never);
  const router = createRouter({
    context: {},
    history: createMemoryHistory({ initialEntries: ["/channel/c1"] }),
    routeTree: root.addChildren([
      page("/channel/$channelId", conversation),
      page("/settings/connections/apps", () => (
        <div data-testid="apps-page">
          <ReturnToConversation />
        </div>
      )),
      page("/bots/$agentId/setup", () => <div data-testid="setup-page" />),
      page("/bots/$agentId/access", () => <div data-testid="access-page" />),
    ]),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, view };
}

function statusOnly(client: QueryClient, profile = agent()) {
  return drawRoutes(client, () => (
    <ComposerStatusLine agent={profile} channelId="c1" threadId="t1" />
  ));
}

describe("发送区状态行", () => {
  test("状态行写收件员工、执行环境（只读）和「去员工设置改」链接", async () => {
    const { view } = statusOnly(seededClient({}));
    const line = await view.findByText("员工云端工作区");
    const status = line.closest("[data-slot=composer-status]") as HTMLElement;
    expect(status.textContent).toContain("发给测试员工");
    // 只读：执行环境是一段字，不是能改的控件。
    expect(line.tagName).toBe("SPAN");
    expect(within(status).queryByRole("combobox")).toBeNull();
    const change = within(status).getByRole("link", { name: "去员工设置改" });
    expect(change.getAttribute("href")).toBe("/bots/a1/setup");
  });

  test("不能管这位员工的人看不到「去员工设置改」", async () => {
    const { view } = statusOnly(seededClient({}), agent({ canManage: false }));
    await view.findByText("员工云端工作区");
    expect(view.queryByRole("link", { name: "去员工设置改" })).toBeNull();
  });

  test("执行环境按员工在哪儿跑写：云端工作区、配对的电脑、连接的电脑", () => {
    expect(executionPlaceOf({ builtIn: true })).toBe("员工云端工作区");
    expect(executionPlaceOf({ builtIn: true }, { kind: "cloud" })).toBe(
      "员工云端工作区",
    );
    // 云端部署下主人自己的员工：另外能用他配对的那台电脑，接着写是哪台、在不在线；没配对就只写云端。
    const own = (online: boolean): SidebarEnvironment => ({
      ...onCloud,
      ownComputer: { name: "演示笔记本", online },
    });
    expect(executionPlaceOf({ builtIn: true }, own(true))).toBe(
      "员工云端工作区，可用你的电脑：演示笔记本",
    );
    expect(executionPlaceOf({ builtIn: true }, own(false))).toBe(
      "员工云端工作区，可用你的电脑：演示笔记本（不在线）",
    );
    expect(
      executionPlaceOf({ builtIn: true }, { ...onCloud, ownComputer: null }),
    ).toBe("员工云端工作区");
    // 设备模式：内置员工的动作落在配对的电脑上，读得到电脑名就写上，不在线也写明。
    expect(executionPlaceOf({ builtIn: true }, onLaptop)).toBe(
      "已配对电脑：演示笔记本",
    );
    expect(
      executionPlaceOf({ builtIn: true }, { ...onLaptop, online: false }),
    ).toBe("已配对电脑：演示笔记本（不在线）");
    expect(executionPlaceOf({ builtIn: true }, { kind: "device" })).toBe(
      "已配对电脑",
    );
    expect(
      executionPlaceOf({ builtIn: true }, { kind: "device", unpaired: true }),
    ).toBe("未连接");
    // 按地址接入的员工：和建员工对话框同一个说法。侧栏怎么说都不看。
    expect(executionPlaceOf({ builtIn: false })).toBe("连接的电脑");
    expect(executionPlaceOf({ builtIn: false }, onLaptop)).toBe("连接的电脑");
    expect(
      executionPlaceOf(
        {
          builtIn: false,
          external: {
            harness: "claude-code",
            deviceId: "d1",
            workdirRef: "fld_1",
            rules: {} as never,
          },
        },
        onLaptop,
      ),
    ).toBe("已配对电脑：演示笔记本");
    expect(
      executionPlaceOf({
        builtIn: false,
        external: {
          harness: "claude-code",
          deviceId: "d1",
          workdirRef: "fld_1",
          rules: {} as never,
        },
      }),
    ).toBe("已配对电脑");
    expect(
      executionPlaceOf({
        builtIn: false,
        external: {
          harness: "claude-code",
          deviceId: "d1",
          workdirRef: "fld_1",
          rules: {} as never,
          runtime: "cloud",
        },
      }),
    ).toBe("员工云端工作区");
  });

  test("在配对电脑上干活时（选了设备或项目的那种部署），状态行写已配对电脑和电脑名", async () => {
    const { view } = statusOnly(seededClient({ environment: onLaptop }));
    const place = await view.findByText("已配对电脑：演示笔记本");
    expect(place.getAttribute("data-slot")).toBe("composer-place");
    expect(view.queryByText("员工云端工作区")).toBeNull();
  });

  test("侧栏读不到时，不写执行环境", async () => {
    // 设备部署下东西落在配对的电脑上，读不到侧栏时回落成「员工云端工作区」就写错了地方：这一段干脆不画。
    const client = seededClient({ environment: null });
    const { view } = statusOnly(client);
    await waitFor(() =>
      expect(
        client.getQueryState(sidebarQueryOptions({ threadId: "t1" }).queryKey)
          ?.status,
      ).toBe("error"),
    );
    const status = view.container.querySelector(
      "[data-slot=composer-status]",
    ) as HTMLElement;
    expect(status.textContent).toContain("发给测试员工");
    expect(
      view.container.querySelector("[data-slot=composer-place]"),
    ).toBeNull();
    expect(view.queryByText("员工云端工作区")).toBeNull();
    expect(view.queryByText(/已配对电脑/)).toBeNull();
    // 其余照常：链接和状态点都在。
    expect(
      within(status).getByRole("link", { name: "去员工设置改" }),
    ).toBeTruthy();
    expect(
      within(status).getByRole("button", { name: /^模型：/ }),
    ).toBeTruthy();
  });

  test("侧栏之前读到过、这次重读出错时，照之前读到的写", async () => {
    const client = seededClient({ environment: onLaptop });
    const { view } = statusOnly(client);
    await view.findByText("已配对电脑：演示笔记本");
    await act(async () => {
      await client
        .refetchQueries({
          queryKey: sidebarQueryOptions({ threadId: "t1" }).queryKey,
        })
        .catch(() => undefined);
    });
    expect(
      client.getQueryState(sidebarQueryOptions({ threadId: "t1" }).queryKey)
        ?.status,
    ).toBe("error");
    expect(view.getByText("已配对电脑：演示笔记本")).toBeTruthy();
  });

  test("按地址接入的员工写「连接的电脑」", async () => {
    const { view } = statusOnly(
      seededClient({
        readiness: readiness({
          kind: "remote",
          model: null,
          source: "remote",
          verdict: "remote",
        }),
      }),
      agent({ builtIn: false, endpoint: "https://agent.example.test/ag-ui" }),
    );
    expect(await view.findByText("连接的电脑")).toBeTruthy();
    expect(view.queryByText("仅对话")).toBeNull();
  });

  test("云端部署下主人自己的员工：链接去「电脑与设备」，不再指去员工设置", async () => {
    const paired = statusOnly(
      seededClient({
        environment: {
          ...onCloud,
          ownComputer: { name: "演示笔记本", online: true },
        },
      }),
    ).view;
    const manage = await paired.findByRole("link", { name: "管理电脑" });
    expect(manage.getAttribute("href")).toBe("/settings/devices");
    expect(paired.queryByRole("link", { name: "去员工设置改" })).toBeNull();
    cleanup();

    const unpaired = statusOnly(
      seededClient({ environment: { ...onCloud, ownComputer: null } }),
    ).view;
    const connect = await unpaired.findByRole("link", {
      name: "连接你的电脑",
    });
    expect(connect.getAttribute("href")).toBe("/settings/devices");
  });

  test("点「去员工设置改」不记返回点", async () => {
    const { view } = statusOnly(seededClient({}));
    const change = await view.findByRole("link", { name: "去员工设置改" });
    await act(async () => {
      fireEvent.click(change);
    });
    await view.findByTestId("setup-page");
    expect(peekReturnPoint()).toBeNull();
  });

  test("绑定模型的状态点写模型的显示名", async () => {
    const { view } = statusOnly(
      seededClient({
        readiness: readiness({
          model: "deepseek/deepseek-reasoner",
          source: "model_library",
          lastTest: {
            at: "2026-11-30T00:00:00Z",
            ok: true,
            status: 200,
            reason: null,
          },
        }),
        environment: onLaptop,
      }),
    );
    const dot = await view.findByRole("button", { name: /^模型：/ });
    expect(dot.getAttribute("aria-label")).toContain("DeepSeek 推理");
    expect(dot.getAttribute("aria-label")).not.toContain("deepseek/");
  });

  test("相关应用未授予时，状态点写「<员工名>还不能用<应用>」", async () => {
    const { view } = statusOnly(
      seededClient({ apps: [app({ state: "not_granted", granted: false })] }),
    );
    const dot = await view.findByRole("button", {
      name: "百度网盘：测试员工还不能用百度网盘",
    });
    expect(dot.getAttribute("data-tone")).toBe("warn");
    // 选中才展开。
    expect(view.queryByText("测试员工还不能用百度网盘")).toBeNull();
    fireEvent.click(dot);
    expect(dot.getAttribute("aria-expanded")).toBe("true");
    const detail = view.container.querySelector(
      "[data-slot=composer-status-detail]",
    ) as HTMLElement;
    expect(detail.textContent).toContain("测试员工还不能用百度网盘");
    expect(detail.textContent).toContain(
      "数据范围：用你的账号，只能看到你能看到的内容。",
    );
    // 成员申请授权：去员工的「技能与应用」页，那里有申请的按钮。
    const ask = within(detail).getByRole("link", { name: "申请管理员授权" });
    expect(ask.getAttribute("href")).toBe("/bots/a1/access");
  });

  test("F03：部署没有模型密钥时，模型点不是绿的，写「还没接入模型」，展开有去接入的链接", async () => {
    const { view } = statusOnly(
      seededClient({
        readiness: readiness({ verdict: "blocked", reason: "no_credential" }),
      }),
    );
    const dot = await view.findByRole("button", { name: /^模型：/ });
    expect(dot.getAttribute("data-tone")).toBe("blocked");
    expect(dot.getAttribute("aria-label")).toBe("模型：还没接入模型");
    expect(view.container.textContent).not.toContain("可以派活");
    fireEvent.click(dot);
    const detail = view.container.querySelector(
      "[data-slot=composer-status-detail]",
    ) as HTMLElement;
    expect(detail.textContent).toContain("还没接入模型");
    const go = within(detail).getByRole("link", { name: "去接入模型" });
    expect(go.getAttribute("href")).toBe("/settings/models#model-library");
  });

  test("卡住的能力排在前面，能用的展开写权限", async () => {
    const { view } = statusOnly(
      seededClient({
        readiness: readiness({
          source: "model_library",
          lastTest: {
            at: "2026-11-30T00:00:00Z",
            ok: false,
            status: 503,
            reason: null,
          },
          verdict: "blocked",
          reason: "provider_unavailable",
        }),
        apps: [app()],
      }),
    );
    await view.findByRole("button", { name: /^百度网盘：/ });
    const dots = [
      ...view.container.querySelectorAll("[data-capability]"),
    ] as HTMLElement[];
    expect(dots.map((dot) => dot.getAttribute("data-capability"))).toEqual([
      "model",
      "app:team:baidu",
    ]);
    expect(dots[0]?.getAttribute("data-tone")).toBe("blocked");
    fireEvent.click(dots[1] as HTMLElement);
    const detail = view.container.querySelector(
      "[data-slot=composer-status-detail]",
    ) as HTMLElement;
    expect(detail.textContent).toContain("可以读取百度网盘");
    expect(detail.textContent).toContain("权限：只能读取，不会改动内容。");
  });

  test("点「去连接」后，连接页顶部有「回到原来的对话」，回来后草稿和附件都在", async () => {
    preloaded = [
      {
        id: "att-1",
        type: "document",
        filename: "季度报表.xlsx",
        size: 1024,
        status: "ready",
        source: { type: "url", value: "/api/attachments/row-1/content" },
        metadata: { attachmentId: "row-1" },
      } as ReactCoreV2.Attachment,
    ];
    const client = seededClient({
      apps: [app({ state: "not_connected", granted: true })],
    });
    const { router, view } = drawRoutes(client, () => (
      <Composer
        channelId="c1"
        compact
        initialValue="帮我整理网盘里的报表"
        onSubmit={() => undefined}
        statusLine={<ComposerStatusLine agent={agent()} channelId="c1" />}
      />
    ));
    await view.findByText("季度报表.xlsx");
    // 挂载以后又打了几个字：存下的要是屏幕上最后的样子，不是挂载那一刻的。
    typeInto(view.container, "，按门店拆开");
    await waitFor(() =>
      expect(
        view.container.querySelector("[contenteditable]")?.textContent,
      ).toContain("按门店拆开"),
    );
    fireEvent.click(
      await view.findByRole("button", { name: "百度网盘：百度网盘尚未连接" }),
    );
    const connect = view.getByRole("link", { name: "去连接" });
    expect(connect.getAttribute("href")).toBe("/settings/connections/apps");
    // 离开以后，这次挂载的上传钩子不再带着那份附件：回来能看到它，只能是存下的草稿带回来的。
    preloaded = [];
    await act(async () => {
      fireEvent.click(connect);
    });
    await view.findByTestId("apps-page");
    const back = (await view.findByText("回到原来的对话")).closest(
      "a",
    ) as HTMLAnchorElement;
    expect(back.getAttribute("href")).toBe("/channel/c1");

    await act(async () => {
      fireEvent.click(back);
    });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/channel/c1"),
    );
    const editor = (await waitFor(() => {
      const found = view.container.querySelector("[contenteditable]");
      if (!found) throw new Error("no editor yet");
      return found;
    })) as HTMLElement;
    expect(editor.textContent).toContain("帮我整理网盘里的报表");
    expect(editor.textContent).toContain("按门店拆开");
    expect(await view.findByText("季度报表.xlsx")).toBeTruthy();
    // 回来了，返回点和存下的草稿都清掉。
    expect(takeReturnPoint()).toBeNull();
  });

  test("去了设置又打开别的对话，设置就不再说「你是从一段对话过来的」；原来那段的草稿还在", async () => {
    saveReturnPoint("c1");
    stashDraft("c1", { segments: [text("写到一半")], attachments: [] });
    const { view } = drawRoutes(seededClient({ apps: [] }), () => (
      <Composer channelId="c2" compact onSubmit={() => undefined} />
    ));
    await waitFor(() =>
      expect(view.container.querySelector("[contenteditable]")).toBeTruthy(),
    );
    expect(peekReturnPoint()).toBeNull();
    expect(readStashedDraft("c1")).not.toBeNull();
    clearStashedDraft("c1");
  });

  test("打开另一段对话只清当前账号和工作区的返回点，原草稿保留", async () => {
    const here = { accountId: "a", workspaceId: "one" };
    const elsewhere = [
      { accountId: "b", workspaceId: "one" },
      { accountId: "a", workspaceId: "two" },
    ];
    for (const scope of [here, ...elsewhere]) saveReturnPoint("c1", scope);
    stashDraft("c1", { segments: [text("写到一半")], attachments: [] }, here);
    try {
      const { view } = drawRoutes(seededClient({ apps: [] }), () => (
        <Composer {...here} channelId="c2" compact onSubmit={() => undefined} />
      ));
      await waitFor(() => expect(peekReturnPoint(here)).toBeNull());
      expect(view.container.textContent).not.toContain("写到一半");
      expect(readStashedDraft("c1", here)).not.toBeNull();
      for (const scope of elsewhere) {
        expect(peekReturnPoint(scope)).toEqual({ channelId: "c1" });
      }
    } finally {
      for (const scope of [here, ...elsewhere]) takeReturnPoint(scope);
      clearStashedDraft("c1", here);
    }
  });

  test("切到别的对话再回来，没发出的字和附件都在（交付前审计 F10）", async () => {
    preloaded = [
      {
        id: "att-1",
        type: "document",
        filename: "季度报表.xlsx",
        size: 1024,
        status: "ready",
        source: { type: "url", value: "/api/attachments/row-1/content" },
        metadata: { attachmentId: "row-1" },
      } as ReactCoreV2.Attachment,
    ];
    function Conversation() {
      const { channelId } = useParams({ strict: false }) as {
        channelId: string;
      };
      return (
        <Composer
          channelId={channelId}
          compact
          key={channelId}
          onSubmit={() => undefined}
        />
      );
    }
    const { router, view } = drawRoutes(seededClient({}), Conversation);
    await view.findByText("季度报表.xlsx");
    typeInto(view.container, "按门店拆开");
    await waitFor(() =>
      expect(
        view.container.querySelector("[contenteditable]")?.textContent,
      ).toContain("按门店拆开"),
    );
    preloaded = [];
    await act(async () => {
      await router.navigate({ to: "/channel/c2" } as never);
    });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/channel/c2"),
    );
    await waitFor(() =>
      expect(
        view.container.querySelector("[contenteditable]")?.textContent ?? "",
      ).not.toContain("按门店拆开"),
    );
    expect(view.queryByText("季度报表.xlsx")).toBeNull();
    // 没去连接，也不记返回点。
    expect(peekReturnPoint()).toBeNull();

    await act(async () => {
      await router.navigate({ to: "/channel/c1" } as never);
    });
    await waitFor(() =>
      expect(
        view.container.querySelector("[contenteditable]")?.textContent,
      ).toContain("按门店拆开"),
    );
    expect(await view.findByText("季度报表.xlsx")).toBeTruthy();
    clearStashedDraft("c2");
  });

  test("390 宽时状态行折行，不出横向滚动", async () => {
    // happy-dom 不排版，这里查的是折行靠的那几样：一行可折、每段可缩、名字可断。真实宽度见截图。
    const { view } = statusOnly(
      seededClient({ apps: [app({ state: "not_granted", granted: false })] }),
      agent({ name: "一位名字很长很长很长很长很长很长的测试员工" }),
    );
    const place = await view.findByText("员工云端工作区");
    const row = place.parentElement as HTMLElement;
    expect(row.className).toContain("flex-wrap");
    expect(row.className).toContain("min-w-0");
    const status = row.closest("[data-slot=composer-status]") as HTMLElement;
    expect(status.className).toContain("min-w-0");
    const name = within(row).getByText(
      "一位名字很长很长很长很长很长很长的测试员工",
    ).parentElement as HTMLElement;
    expect(name.className).toContain("break-words");
    for (const dot of row.querySelectorAll("[data-capability]"))
      expect((dot as HTMLElement).className).toContain("max-w-full");
  });
});

describe("运行中发送", () => {
  test("运行中发送按钮旁写「本轮完成后发送」，不画「补充本轮」", async () => {
    const view = render(
      <Composer
        compact
        initialValue="再补一句"
        onQueue={() => undefined}
        onSubmit={() => undefined}
        pending
      />,
    );
    expect(view.getByText("本轮完成后发送")).toBeTruthy();
    expect(view.getByLabelText("排队发送")).toBeTruthy();
    expect(view.queryByText("补充本轮")).toBeNull();
  });

  test("没在运行时不写", () => {
    const view = render(
      <Composer
        compact
        initialValue="你好"
        onQueue={() => undefined}
        onSubmit={() => undefined}
      />,
    );
    expect(view.queryByText("本轮完成后发送")).toBeNull();
  });
});

describe("发送区的模型", () => {
  const catalogue: ModelCatalogue = {
    provider: "openai",
    source: "deployment" as never,
    exposure: "all" as never,
    default: "m1",
    models: [{ id: "m1", label: "Model One" }],
    choosable: true,
  };

  function drawModel(
    client: QueryClient,
    profile = agent({ modelRef: "model-1" }),
    boundLabel?: string | null,
  ) {
    return drawRoutes(client, () => (
      <ComposerModel
        agent={profile}
        catalogue={catalogue}
        {...(boundLabel !== undefined ? { boundLabel } : {})}
        onChange={() => undefined}
        value={{ model: "m1", effort: null }}
      />
    ));
  }

  test("员工绑定了模型库里的模型时，只读显示模型名，链接去员工设置改", async () => {
    const { view } = drawModel(
      seededClient({
        readiness: readiness({
          model: "deepseek/deepseek-reasoner",
          source: "model_library",
          lastTest: {
            at: "2026-11-30T00:00:00Z",
            ok: true,
            status: 200,
            reason: null,
          },
        }),
      }),
    );
    const bound = await view.findByText("deepseek/deepseek-reasoner");
    const link = bound.closest("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/bots/a1/setup");
    expect(link.getAttribute("aria-label")).toContain("在这里不能改");
    // 没有能选的那个按钮。
    expect(
      view.container.querySelector("[data-slot=composer-model]"),
    ).toBeNull();
    // 点它去员工设置，不记返回点。
    await act(async () => {
      fireEvent.click(link);
    });
    await view.findByTestId("setup-page");
    expect(peekReturnPoint()).toBeNull();
  });

  const boundLibrary = readiness({
    model: "deepseek/deepseek-reasoner",
    source: "model_library",
  });

  test("绑定模型显示显示名：调用方给的（侧栏读到的）优先", async () => {
    const { view } = drawModel(
      seededClient({ readiness: boundLibrary }),
      agent({ modelRef: "model-1" }),
      "DeepSeek 推理",
    );
    expect(await view.findByText("DeepSeek 推理")).toBeTruthy();
    expect(view.queryByText("deepseek/deepseek-reasoner")).toBeNull();
  });

  test("调用方没给时到你的模型库里找显示名，没有显示名用模型名", async () => {
    const { view } = drawModel(
      seededClient({
        readiness: boundLibrary,
        library: {
          models: [
            {
              id: "model-1",
              label: "推理用的 DeepSeek",
              modelName: "deepseek-reasoner",
            },
          ],
          pool: [],
        },
      }),
    );
    expect(await view.findByText("推理用的 DeepSeek")).toBeTruthy();
    cleanup();
    const pool = drawModel(
      seededClient({
        readiness: readiness({ source: "platform_pool" }),
        library: {
          models: [],
          pool: [{ id: "pool-1", label: null, modelName: "glm-4.6" }],
        },
      }),
      agent({ platformModelRef: "pool-1" }),
    );
    expect(await pool.view.findByText("glm-4.6")).toBeTruthy();
  });

  test("员工设置里选了部署的某个模型：和绑定一样只读，写那个模型", async () => {
    const { view } = drawModel(
      seededClient({
        readiness: readiness({
          model: "deepseek/deepseek-flash",
          source: "deployment_model",
        }),
      }),
      agent({ deploymentModel: "deepseek-flash" }),
    );
    expect(await view.findByText("deepseek-flash")).toBeTruthy();
    expect(
      view.container.querySelector("[data-slot=composer-model]"),
    ).toBeNull();
  });

  test("哪里都找不到显示名时才写模型标识", () => {
    expect(boundModelLabel(boundLibrary, onLaptop)).toBe("DeepSeek 推理");
    expect(boundModelLabel(boundLibrary, { model: null })).toBeNull();
    expect(boundModelLabel(boundLibrary, null)).toBeNull();
    // 没绑定：侧栏的模型名是部署默认的，不算。
    expect(
      boundModelLabel(readiness({ source: "conversation" }), onLaptop),
    ).toBeNull();
  });

  test("不能管这位员工的人只看到模型名，没有链接", async () => {
    const { view } = drawModel(
      seededClient({ readiness: readiness({ source: "platform_pool" }) }),
      agent({ canManage: false, platformModelRef: "pool-1" }),
    );
    const bound = await view.findByText("deepseek/deepseek-chat");
    expect(bound.closest("a")).toBeNull();
    expect(
      view.container.querySelector("[data-slot=composer-model]"),
    ).toBeNull();
  });

  test("员工资料里没绑模型时照旧是选择器，不等 readiness", async () => {
    // readiness 即使说绑了也不看：资料里没绑，服务器照用这次对话选的。
    const { view } = drawModel(
      seededClient({ readiness: readiness({ source: "model_library" }) }),
      agent(),
    );
    expect(
      view.container.querySelector("[data-slot=composer-model-bound]"),
    ).toBeNull();
  });

  test("资料里绑了但 readiness 说绑定已失效时照旧是选择器", async () => {
    const { view } = drawModel(
      seededClient({ readiness: readiness({ source: "deployment_default" }) }),
    );
    await waitFor(() =>
      expect(
        view.container.querySelector("[data-slot=composer-model]"),
      ).not.toBeNull(),
    );
    expect(
      view.container.querySelector("[data-slot=composer-model-bound]"),
    ).toBeNull();
  });

  test("只有模型库和平台体验模型的绑定算数", () => {
    expect(boundModelOf(readiness({ source: "model_library" }))).toBe(
      "deepseek/deepseek-chat",
    );
    expect(boundModelOf(readiness({ source: "platform_pool" }))).toBe(
      "deepseek/deepseek-chat",
    );
    expect(
      boundModelOf(readiness({ source: "deployment_default" })),
    ).toBeNull();
    expect(boundModelOf(readiness({ source: "conversation" }))).toBeNull();
    expect(
      boundModelOf(
        readiness({ kind: "remote", model: null, source: "remote" }),
      ),
    ).toBeNull();
    expect(
      boundModelOf(readiness({ source: "model_library", model: null })),
    ).toBeNull();
    expect(boundModelOf(undefined)).toBeNull();
  });
});
