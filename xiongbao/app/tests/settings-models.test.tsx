import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { ALL_CAPABILITY_TABS } from "@/components/resources/resource-tabs";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import type { AgentReadiness } from "@/lib/agents/readiness";
import { queryClient } from "@/query-client";
import {
  type AudienceName,
  OfflineWebSocket,
  renderAt,
  settingKeysIn,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 员工与模型 `/settings/models`（spec §5.3.2、§5.5、§16.1，O11–O13、P07、P08、N28–N31、A54）：
 * 员工能不能跑、模型库、★ 团队的模型。同一套路由树、同一份 parity 夹具，按受众渲染；每位员工的 readiness
 * 和模型库的测试结果由各用例自己回答。
 */

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const TEST_MS = 60000;
const DEFAULT_MODEL = "openai/gpt-5.6-terra";

const readiness = (
  over: Partial<AgentReadiness> & Pick<AgentReadiness, "agentId">,
): AgentReadiness => ({
  kind: "built_in",
  model: DEFAULT_MODEL,
  source: "conversation",
  deploymentDefault: DEFAULT_MODEL,
  lastTest: null,
  verdict: "ready",
  reason: null,
  ...over,
});

/** parity 夹具里本人的五位员工（行业研究员是别人的，不列）。 */
const READINESS: Record<string, AgentReadiness> = {
  // 绑了模型库里的 DeepSeek（`modelRef: model-deepseek`），上次测试服务商限流。
  "agent-analyst": readiness({
    agentId: "agent-analyst",
    model: "deepseek-chat",
    source: "model_library",
    lastTest: {
      at: "2026-11-07T04:00:00.000Z",
      ok: false,
      status: 503,
      reason: "HTTP 503：上游限流",
    },
    verdict: "blocked",
    reason: "provider_unavailable",
  }),
  "agent-support": readiness({ agentId: "agent-support" }),
  "agent-writer": readiness({
    agentId: "agent-writer",
    verdict: "blocked",
    reason: "not_allowed",
  }),
  "agent-ops": readiness({
    agentId: "agent-ops",
    kind: "remote",
    model: null,
    source: "remote",
    verdict: "remote",
  }),
  "agent-avatar": readiness({
    agentId: "agent-avatar",
    model: "glm-4-plus",
    source: "model_library",
    lastTest: {
      at: "2026-11-07T04:00:00.000Z",
      ok: false,
      status: 401,
      reason: "HTTP 401",
    },
    verdict: "blocked",
    reason: "key_rejected",
  }),
};

const READS: Record<string, unknown> = Object.fromEntries(
  Object.entries(READINESS).map(([id, body]) => [
    `/api/agents/${id}/readiness`,
    body,
  ]),
);

/** 模型库：DeepSeek 上次测试密钥不对，GLM 从没测过。 */
const LIBRARY = {
  models: [
    {
      id: "model-deepseek",
      provider: "deepseek",
      baseUrl: null,
      modelName: "deepseek-chat",
      label: "DeepSeek 通用",
      enabled: true,
      updatedAt: "2026-11-07T04:00:00.000Z",
      coworkers: 1,
      contextWindow: 128000,
      lastTest: {
        at: "2026-11-07T04:00:00.000Z",
        ok: false,
        status: 401,
        reason: "HTTP 401：密钥无效",
      },
    },
    {
      id: "model-glm",
      provider: "zhipu",
      baseUrl: null,
      modelName: "glm-4-plus",
      label: null,
      enabled: true,
      updatedAt: "2026-11-07T04:00:00.000Z",
      coworkers: 0,
      lastTest: null,
    },
  ],
  templates: [
    { id: "deepseek", label: "DeepSeek", allowsBaseUrl: false, probe: "chat" },
  ],
  pool: [
    {
      id: "pool-qwen",
      provider: "custom",
      modelName: "qwen-max",
      label: "通义千问 Max",
      coworkers: 2,
      available: true,
    },
  ],
  customModels: true,
};

function rowOf(section: HTMLElement, name: string): HTMLElement {
  const title = within(section).getByText(name);
  const row = title.closest("[data-slot=item]");
  if (!row) throw new Error(`${name} 没有自己的一行`);
  return row as HTMLElement;
}

function subHeadings(section: Element): string[] {
  return [...section.querySelectorAll("h3")].map((h) => h.textContent ?? "");
}

describe("员工能不能跑", () => {
  test(
    "员工能不能跑：每位员工一行，写模型、来源和状态；不能派活的写原因和下一步",
    async () => {
      const { container } = await renderAt("/settings/models", "team-member", {
        reads: READS,
      });
      expect(container.querySelector("h1")?.textContent).toBe("员工与模型");
      const section = container.querySelector(
        "section#model-status",
      ) as HTMLElement;
      expect(section.querySelector("h2")?.textContent).toBe("员工能不能跑");
      const status = within(section);

      // 本人的五位员工各一行；别人的员工（行业研究员）不列。
      for (const name of [
        "数据分析员",
        "客服小熊",
        "文案助理",
        "运维巡检员",
        "我的分身",
      ]) {
        await status.findByText(name);
      }
      expect(status.queryByText("行业研究员")).toBeNull();

      // 可以派活：模型、来源一句话写全；内置员工没绑模型时来源带上部署默认的名字（§16.1）。
      expect(rowOf(section, "客服小熊").textContent).toContain(
        `可以派活 · ${DEFAULT_MODEL} · 来自随对话里选的模型；没选时用部署默认（当前：${DEFAULT_MODEL}）`,
      );
      // 不能派活：模型和来源，再写原因；限流那一行带上次测试的原因和「再测一次」。
      const analyst = rowOf(section, "数据分析员");
      expect(analyst.textContent).toContain(
        "deepseek-chat · 来自我的模型库 · 模型服务商暂时没回应",
      );
      expect(analyst.textContent).toContain("HTTP 503：上游限流");
      expect(
        within(analyst).getByRole("button", { name: "再测一次" }),
      ).toBeTruthy();
      // 成员：密钥不对去告诉管理员，没被允许就换一个允许的模型（去员工设置）。
      const avatar = rowOf(section, "我的分身");
      expect(avatar.textContent).toContain("模型服务商不认这把密钥");
      expect(avatar.textContent).toContain("告诉管理员");
      const writer = rowOf(section, "文案助理");
      expect(writer.textContent).toContain("管理员没有允许这个模型");
      expect(
        within(writer)
          .getByRole("link", { name: "换一个允许的模型" })
          .getAttribute("href"),
      ).toBe("/bots/agent-writer/setup");
      // 远程员工：由对方自己选，不声称可派发。
      const ops = rowOf(section, "运维巡检员");
      expect(ops.textContent).toContain("由对方自己选择，运行时才知道");
      expect(ops.textContent).not.toContain("可以派活");

      // 点员工去它自己的模型设置（不搬）。
      expect(
        status.getByRole("link", { name: "数据分析员" }).getAttribute("href"),
      ).toBe("/bots/agent-analyst/setup");

      // 末行只读：部署默认模型。
      const last = rowOf(section, "部署默认模型");
      expect(last.textContent).toContain(DEFAULT_MODEL);
      expect(last.querySelector("a, button")).toBeNull();
    },
    TEST_MS,
  );

  test(
    "管理员的下一步：密钥不对去模型库改密钥，没被允许去团队的模型允许它",
    async () => {
      const { container } = await renderAt("/settings/models", "team-admin", {
        reads: READS,
      });
      const section = container.querySelector(
        "section#model-status",
      ) as HTMLElement;
      await within(section).findByText("我的分身");
      expect(
        within(rowOf(section, "我的分身"))
          .getByRole("link", { name: "改密钥" })
          .getAttribute("href"),
      ).toBe("/settings/models#model-library");
      expect(
        within(rowOf(section, "文案助理"))
          .getByRole("link", { name: "去允许" })
          .getAttribute("href"),
      ).toBe("/settings/models#team-models");
    },
    TEST_MS,
  );

  test(
    "读不到某位员工：那一行写读不到，别的行照常",
    async () => {
      const reads = {
        ...READS,
        "/api/agents/agent-writer/readiness": () =>
          new Response("boom", { status: 500 }),
      };
      const { container } = await renderAt("/settings/models", "team-member", {
        reads,
      });
      const section = container.querySelector(
        "section#model-status",
      ) as HTMLElement;
      await within(section).findByText("客服小熊");
      expect(rowOf(section, "文案助理").textContent).toContain(
        "读不到这位员工现在能不能派活",
      );
      expect(rowOf(section, "客服小熊").textContent).toContain("可以派活");
    },
    TEST_MS,
  );
});

describe("模型库", () => {
  test(
    "模型库从能力页搬来：平台体验模型只读，模型可接入、测试、停用、移除、改上下文长度",
    async () => {
      const seen: string[] = [];
      const { container } = await renderAt("/settings/models", "team-member", {
        reads: { ...READS, "/api/models": LIBRARY },
        seen,
      });
      const section = container.querySelector(
        "section#model-library",
      ) as HTMLElement;
      expect(section.querySelector("h2")?.textContent).toBe("模型库");
      const library = within(section);

      // 平台体验模型：只读，一行一个，没有按钮。
      const pool = rowOf(section, "通义千问 Max · 自定义端点");
      expect(pool.textContent).toContain("有 2 位员工在它上面回答");
      expect(pool.querySelector("button")).toBeNull();

      // 模型：接入（models.library 只在这一个控制上），每行测试、停用、移除或查看谁在用、上下文长度。
      const connect = library.getByRole("button", { name: "接入" });
      expect(connect.getAttribute("data-setting-key")).toBe("models.library");
      expect(settingKeysIn(section)).toEqual(["models.library"]);
      const deepseek = rowOf(section, "DeepSeek 通用 · DeepSeek");
      const glm = rowOf(section, "glm-4-plus · 智谱 GLM");
      expect(
        within(deepseek).getByRole("button", { name: "停用" }),
      ).toBeTruthy();
      expect(
        within(deepseek).getByRole("button", { name: "使用中——查看" }),
      ).toBeTruthy();
      expect(within(glm).getByRole("button", { name: "移除" })).toBeTruthy();
      expect(deepseek.textContent).toContain("上下文长度 128k");
      expect(
        within(glm).getByRole("button", { name: "改上下文长度" }),
      ).toBeTruthy();

      fireEvent.click(connect);
      expect(await library.findByText("接入一个模型")).toBeTruthy();
      fireEvent.click(within(deepseek).getByRole("button", { name: "停用" }));
      await waitFor(() =>
        expect(seen).toContain("PATCH /api/models/model-deepseek"),
      );
    },
    TEST_MS,
  );

  test(
    "没测过的模型显示「未测」和「测试」按钮；打开页面不发测试请求",
    async () => {
      const seen: string[] = [];
      const { container } = await renderAt("/settings/models", "team-member", {
        reads: { ...READS, "/api/models": LIBRARY },
        seen,
      });
      const section = container.querySelector(
        "section#model-library",
      ) as HTMLElement;
      const glm = rowOf(section, "glm-4-plus · 智谱 GLM");
      expect(glm.textContent).toContain("未测");
      expect(within(glm).getByRole("button", { name: "测试" })).toBeTruthy();
      // 测过的那一行用有效状态的原因词，带上次测试留下的原因。
      const deepseek = rowOf(section, "DeepSeek 通用 · DeepSeek");
      expect(deepseek.textContent).toContain("模型服务商不认这把密钥");
      expect(deepseek.textContent).toContain("HTTP 401：密钥无效");

      // 打开页面：不发任何测试；每位员工的 readiness 读一次，不轮询。
      expect(seen.filter((line) => line.endsWith("/test"))).toEqual([]);
      for (const id of Object.keys(READINESS)) {
        expect(
          seen.filter((line) => line === `GET /api/agents/${id}/readiness`),
        ).toHaveLength(1);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen.filter((line) => line.endsWith("/readiness")).length).toBe(
        Object.keys(READINESS).length,
      );

      // 点「测试」才测，测完重读模型库（结果记在服务器上）。
      const libraryReads = () =>
        seen.filter((line) => line === "GET /api/models").length;
      const before = libraryReads();
      fireEvent.click(within(glm).getByRole("button", { name: "测试" }));
      await waitFor(() =>
        expect(seen).toContain("POST /api/models/model-glm/test"),
      );
      await waitFor(() => expect(libraryReads()).toBeGreaterThan(before));
    },
    TEST_MS,
  );

  test(
    "读不到模型库：两块各自报错带重试，员工能不能跑照常",
    async () => {
      const { container } = await renderAt("/settings/models", "team-member", {
        reads: {
          ...READS,
          "/api/models": () => new Response("boom", { status: 500 }),
        },
      });
      const section = container.querySelector(
        "section#model-library",
      ) as HTMLElement;
      const alerts = await within(section).findAllByRole("alert");
      const texts = alerts.map((alert) => alert.textContent ?? "");
      expect(texts.some((text) => text.includes("读不到模型库"))).toBe(true);
      expect(texts.some((text) => text.includes("读不到平台体验模型"))).toBe(
        true,
      );
      const status = container.querySelector(
        "section#model-status",
      ) as HTMLElement;
      expect(rowOf(status, "客服小熊").textContent).toContain("可以派活");
    },
    TEST_MS,
  );
});

describe("★ 团队的模型", () => {
  for (const audience of ["team-admin", "unknown-edition"] as const) {
    test(
      `团队版管理员看到团队的模型：提供方、对话中可选的模型、只用允许的模型、用量（${audience}）`,
      async () => {
        const { container } = await renderAt("/settings/models", audience, {
          reads: READS,
        });
        const section = container.querySelector(
          "section#team-models",
        ) as HTMLElement;
        expect(section.querySelector("h2")?.textContent).toBe("团队的模型");
        expect(
          section
            .querySelector(":scope > p")
            ?.textContent?.startsWith(TEAM_ADMIN_NOTE),
        ).toBe(true);
        const team = within(section);
        await team.findByText("OpenAI");
        expect(subHeadings(section)).toEqual([
          "提供方",
          "对话中可选的模型",
          "允许的模型",
          "用量",
        ]);
        expect(section.textContent).toContain(
          "默认 gpt-5.6-terra · 列出了 2 个模型",
        );
        expect(section.textContent).toContain("还没有允许任何模型");
        // 唯一的白名单开关，和打开允许的模型对话框的那一行。
        const only = team.getByRole("switch", { name: "只用允许的模型" });
        expect(only.getAttribute("data-setting-key")).toBe(
          "enterprise.modelAllowlist",
        );
        const allowed = team.getByRole("button", { name: /允许的模型/ });
        expect(allowed.getAttribute("data-setting-key")).toBe(
          "enterprise.modelAllowlist.models",
        );
        expect(settingKeysIn(section).sort()).toEqual([
          "enterprise.modelAllowlist",
          "enterprise.modelAllowlist.models",
        ]);
        // 用量：来源写中文。
        await team.findByText("openai/gpt-5.6-terra");
        expect(section.textContent).toContain(
          "2 人运行了 14 次 · 1 次不在允许列表中 · 部署配置",
        );
        fireEvent.click(allowed);
        expect(await within(document.body).findByRole("dialog")).toBeTruthy();
      },
      TEST_MS,
    );
  }

  for (const audience of [
    "team-member",
    "team-member-local",
    "personal",
  ] as AudienceName[]) {
    test(
      `${audience} 没有团队的模型`,
      async () => {
        const { container } = await renderAt("/settings/models", audience, {
          reads: READS,
        });
        expect(container.querySelector("#team-models")).toBeNull();
        expect(container.textContent).not.toContain("只用允许的模型");
        expect(container.querySelector("#model-status")).not.toBeNull();
        expect(container.querySelector("#model-library")).not.toBeNull();
      },
      TEST_MS,
    );
  }
});

test(
  "企业管控已拆散（U57 转到团队管理），那里没有模型白名单；enterprise.modelAllowlist 只渲染一处",
  async () => {
    const enterprise = await renderAt("/admin/enterprise", "team-admin");
    expect(enterprise.finalHref()).toBe("/settings/team#sign-in");
    expect(enterprise.container.querySelector("h1")?.textContent).toBe(
      "团队管理",
    );
    await within(enterprise.container).findByText("强制 SSO");
    const text = enterprise.container.textContent ?? "";
    for (const gone of ["模型白名单", "允许的模型", "最近 30 天"]) {
      expect(text).not.toContain(gone);
    }
    const enterpriseKeys = settingKeysIn(enterprise.container);
    cleanup();
    queryClient.clear();
    const models = await renderAt("/settings/models", "team-admin", {
      reads: READS,
    });
    const keys = [...enterpriseKeys, ...settingKeysIn(models.container)];
    expect(keys.filter((key) => key === "enterprise.modelAllowlist")).toEqual([
      "enterprise.modelAllowlist",
    ]);
  },
  TEST_MS,
);

test(
  "能力页签没有模型库；旧地址 /capabilities/models 落到模型库一节",
  async () => {
    expect(ALL_CAPABILITY_TABS.map((tab) => tab.label)).not.toContain("模型库");
    expect(ALL_CAPABILITY_TABS.map((tab) => tab.to as string)).not.toContain(
      "/capabilities/models",
    );
    const { finalHref, container } = await renderAt(
      "/capabilities/models",
      "team-member",
      { reads: READS },
    );
    expect(finalHref()).toBe("/settings/models#model-library");
    expect(container.querySelector("section#model-library")).not.toBeNull();
  },
  TEST_MS,
);

test(
  "没绑模型库条目的员工不画点不动的「再测一次」，整行仍去员工设置",
  async () => {
    const reads = {
      ...READS,
      // 客服小熊没有 `modelRef`：没有可测的条目。
      "/api/agents/agent-support/readiness": readiness({
        agentId: "agent-support",
        source: "model_library",
        verdict: "blocked",
        reason: "provider_unavailable",
      }),
    };
    const { container } = await renderAt("/settings/models", "team-member", {
      reads,
    });
    const section = container.querySelector(
      "section#model-status",
    ) as HTMLElement;
    await within(section).findByText("客服小熊");
    const support = rowOf(section, "客服小熊");
    expect(support.textContent).toContain("模型服务商暂时没回应");
    expect(support.querySelector("button")).toBeNull();
    expect(support.textContent).not.toContain("再测一次");
    expect(
      within(support)
        .getByRole("link", { name: "客服小熊" })
        .getAttribute("href"),
    ).toBe("/bots/agent-support/setup");
  },
  TEST_MS,
);

test(
  "夹具：reads 盖不掉受众（成员写了管理员的 /api/me 也还是成员）",
  async () => {
    const { container } = await renderAt("/settings/models", "team-member", {
      reads: {
        ...READS,
        "/api/me": {
          user: {
            id: "x",
            email: "x@example.com",
            name: "x",
            role: "admin",
            image: null,
            onboarding: null,
          },
        },
      },
    });
    expect(container.querySelector("#model-status")).not.toBeNull();
    expect(container.querySelector("#team-models")).toBeNull();
  },
  TEST_MS,
);
