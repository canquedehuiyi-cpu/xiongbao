import { expect } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { render, waitFor } from "@testing-library/react";
import { queryClient } from "@/query-client";
import { routeTree } from "@/routeTree.gen";
import { type FixtureAudience, resolveFixture } from "./parity/fixtures";

/*
 * 设置整理的测试夹具：同一套路由树、同一份 parity 数据，按「谁在看」换受众。
 * 用的测试文件自己负责 happy-dom 的注册与清理（`GlobalRegistrator`、`cleanup`、`queryClient.clear()`），
 * 并在 `beforeAll` 里把 `globalThis.WebSocket` 换成 `OfflineWebSocket`。
 */

export type AudienceName =
  | "team-admin"
  | "team-member"
  | "team-member-local"
  | "personal"
  | "unknown-edition"
  | "unknown-edition-member";

export const AUDIENCES: readonly AudienceName[] = [
  "team-admin",
  "team-member",
  "team-member-local",
  "personal",
  "unknown-edition",
  "unknown-edition-member",
];

/**
 * 受众名 → parity 夹具的受众。`team-member-local` 和两个 `unknown-edition*` 在 `stubFetchFor` 里再改。
 *
 * 读不到版本（能力接口失败）分管理员和成员两种：设计 §10.2 说它「应等同团队版成员或管理员，看角色」，两头都要锁住。
 */
const FIXTURE_AUDIENCE: Record<AudienceName, FixtureAudience> = {
  "team-admin": "admin",
  "team-member": "member",
  "team-member-local": "member",
  personal: "personal",
  "unknown-edition": "admin",
  "unknown-edition-member": "member",
};

/** parity 夹具没有的两个读取：套餐与用量、部署设置清单（两行待设置）。另见下面的 `EXTRA_READS`。 */
const QUOTA = {
  plan: { id: "team", name: "Team" },
  limits: { wakers: 10, tasksPerMonth: 100, devices: 5, customModels: true },
  usage: { period: "2026-11", wakers: 2, tasks: 7, devices: 1, models: 0 },
  tokens: {
    period: "2026-11",
    scope: "coworker-calls",
    calls: 0,
    reportedCalls: 0,
    partialCalls: 0,
    unknownUsageCalls: 0,
    unsettledCalls: 0,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    complete: true,
  },
};

const NEEDS_SETUP = {
  scope: "deployment",
  required: false,
  status: "needs_setup",
  ready: false,
  detail: "还没设置。",
  fix: { kind: "page", label: "去设置", path: "/settings/memory" },
};
const SETUP_CHECKLIST = {
  audience: "admin",
  rows: [
    { id: "model", title: "模型", ...NEEDS_SETUP },
    { id: "computer", title: "电脑", ...NEEDS_SETUP },
  ],
};

/** parity 夹具没有的三个读取：电脑列表、这台电脑上的文件夹、企业管控（网络策略与闲置天数）。 */
const FLEET = {
  isolation: "shared",
  computers: [
    {
      computer: "person:dev-local-user",
      kind: "person",
      personId: "dev-local-user",
      person: { name: "dev@xiongbao.local", email: "dev@xiongbao.local" },
      botId: "agent-analyst",
      running: true,
      startedAt: "2026-11-07T04:21:42.051Z",
      egress: "network policy filter",
    },
  ],
};
const HOST_ACCESS = {
  connected: false,
  desktop: true,
  grants: [],
  pending: [],
};
const POLICY = {
  mode: "defaults_plus_allowlist",
  rules: [{ type: "domain", value: "example.com" }],
  locked: false,
  updatedBy: null,
  updatedAt: "2026-11-07T04:21:42.051Z",
};
/**
 * 服务器给的 12 个能力开关，标题和描述照 `server/src/admin/capabilities.ts` 的英文原样（团队管理 › 权限
 * 不显示它们，按能力 id 取中文名，见 `lib/settings/capability-names.ts`）。
 */
export const SERVER_CAPABILITIES = [
  [
    "useBots",
    "Use Bots",
    "Talk to Bots and let them run work in this person's name.",
  ],
  [
    "cloudBrowser",
    "Cloud browser use",
    "Bots may drive the browser on their cloud computer.",
  ],
  [
    "cloudNetwork",
    "Cloud network access",
    "Bot computers may reach the internet, within the network policy.",
  ],
  [
    "cloudComputer",
    "Cloud computer use",
    "Bots may run commands and read and write files on their computer.",
  ],
  [
    "localComputer",
    "Local computer access",
    "Bots may use folders and commands on this person's own machine.",
  ],
  [
    "customRules",
    "Custom rules",
    "People may save their own always-allow and ask-first rules.",
  ],
  [
    "passwordManager",
    "Password manager",
    "People may save logins and hand sign-ins to a Bot's browser.",
  ],
  [
    "slackTeams",
    "Add Bots to Slack and Teams",
    "People may connect a Bot to a Slack or Teams conversation.",
  ],
  [
    "teamBots",
    "Team Bots",
    "People may publish a Bot for the whole team to use.",
  ],
  [
    "ownerApps",
    "Give apps to their own Bots",
    "People may let Bots they own use apps they connected themselves.",
  ],
  [
    "isolatedComputers",
    "Isolated Bots",
    "People may give a Bot a computer of its own instead of sharing theirs.",
  ],
  [
    "proactive",
    "Check-ins",
    "Bots check people's apps in the background and tell them when something needs them.",
  ],
].map(([capability, title, description]) => ({
  capability,
  title,
  description,
  default: true,
  organization: null,
  roles: {},
  groups: {},
}));

export const ENTERPRISE = {
  capabilities: SERVER_CAPABILITIES,
  settings: {
    ssoRequired: false,
    actionRecording: false,
    inactiveComputerDays: 7,
    modelAllowlist: { enabled: false, models: [] },
    mcpAllowlist: { enabled: false, servers: [] },
    proactiveDailyRuns: 24,
    modelSelection: false,
  },
  groups: ["sales"],
  network: [
    { scopeKind: "organization", scopeId: "", ...POLICY },
    { scopeKind: "group", scopeId: "sales", ...POLICY },
  ],
  defaultDestinations: ["github.com", "npmjs.org", "pypi.org", "bun.sh", "x.y"],
  mcpServers: [],
  builtInModel: null,
  scim: { configured: false, connectionId: "", baseUrl: null, rotating: false },
  otel: { configured: false },
  actionRecordRetentionDays: 30,
};
/** 受众读的两条：按 `AudienceName` 回答，`StubOptions.reads` 盖不掉。 */
const AUDIENCE_READS = new Set(["/api/me", "/api/capabilities"]);

/** 员工与模型 › 团队的模型读的两样：提供方列出的模型（团队版：管理员从中允许）、最近 30 天的用量。 */
const AVAILABLE_MODELS = {
  provider: "openai",
  source: "openai",
  exposure: "allowed",
  default: "gpt-5.6-terra",
  listed: true,
  models: [
    { id: "gpt-6-sol", label: "GPT-6 Sol", vendor: "openai" },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", vendor: "openai" },
  ],
};
const MODEL_USAGE = {
  days: 30,
  summary: [
    {
      model: "openai/gpt-5.6-terra",
      source: "configured",
      runs: 14,
      refused: 1,
      people: 2,
      lastUsedAt: "2026-11-07T04:21:42.051Z",
    },
  ],
  recent: [],
};
const EXTRA_READS: Record<string, unknown> = {
  "/api/computers/fleet": FLEET,
  "/api/host-access": HOST_ACCESS,
  "/api/admin/enterprise": ENTERPRISE,
  "/api/model-catalogue/available": AVAILABLE_MODELS,
  "/api/admin/enterprise/models/usage": MODEL_USAGE,
};

/**
 * 单个测试自己加的回答和记账：`reads` 按路径名回答 GET（先于夹具；值是函数时调用它，返回一个 `Response`，
 * 用来造失败），`seen` 记下每个请求的「方法 路径名」。
 *
 * 受众由 `/api/me` 与 `/api/capabilities` 决定，这两条**不能**用 `reads` 改：写了也不生效，一律按受众回答，
 * 测试不会悄悄绕开受众。要另一种受众，换 `AudienceName`。
 */
export type StubOptions = {
  reads?: Record<string, unknown>;
  /** 写请求的回答，按「方法 路径」查，例如 `DELETE /api/plugins/servers/x/connection`。 */
  writes?: Record<string, () => Response>;
  seen?: string[];
};

export class OfflineWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  onclose = null;
  onerror = null;
  onmessage = null;
  onopen = null;
  close() {}
  send() {}
}

/**
 * 换掉 `globalThis.fetch`：请求交给 parity 的 `resolveFixture`，`/api/me` 的角色、能力接口的版本与
 * `localEvaluation` 按受众改写；`unknown-edition` = 管理员 + 能力接口 500，`unknown-edition-member` = 成员 +
 * 能力接口 500。夹具没有的请求回 404。
 * 用完由测试自己还原 `fetch`。
 */
export function stubFetchFor(
  audience: AudienceName,
  options: StubOptions = {},
): void {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost/",
      );
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      options.seen?.push(`${method.toUpperCase()} ${url.pathname}`);
      const write = options.writes?.[`${method.toUpperCase()} ${url.pathname}`];
      if (write) return write();
      if (
        method.toUpperCase() === "GET" &&
        options.reads &&
        url.pathname in options.reads &&
        !AUDIENCE_READS.has(url.pathname)
      ) {
        const answer = options.reads[url.pathname];
        return typeof answer === "function"
          ? (answer as () => Response)()
          : Response.json(answer);
      }
      if (
        method.toUpperCase() === "GET" &&
        url.pathname === "/api/capabilities"
      ) {
        if (
          audience === "unknown-edition" ||
          audience === "unknown-edition-member"
        ) {
          return Response.json(
            { error: "capabilities unavailable" },
            { status: 500 },
          );
        }
      }
      if (method.toUpperCase() === "GET" && url.pathname === "/api/quota") {
        return Response.json(QUOTA);
      }
      if (method.toUpperCase() === "GET" && url.pathname === "/api/setup") {
        return Response.json({ checklist: SETUP_CHECKLIST });
      }
      if (method.toUpperCase() === "GET" && url.pathname in EXTRA_READS) {
        return Response.json(EXTRA_READS[url.pathname]);
      }
      let body: unknown;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = undefined;
        }
      }
      const found = resolveFixture(
        method,
        `${url.pathname}${url.search}`,
        "data",
        body,
        FIXTURE_AUDIENCE[audience],
      );
      if (!found)
        return Response.json({ error: "not served" }, { status: 404 });
      let answer = found.body;
      if (
        audience === "team-member-local" &&
        method.toUpperCase() === "GET" &&
        url.pathname === "/api/capabilities"
      ) {
        answer = { ...(answer as object), localEvaluation: true };
      }
      return Response.json(answer, { status: found.status });
    },
    { preconnect: original.preconnect },
  );
}

/**
 * 按受众走一遍真实路由树（同 `workbench-frame-routes.test.tsx`），等重定向和读取都结束再返回。
 * 同一进程里别的测试文件改过的路由不会带进来：改路由一律经 `editRoute`，由 `./route-sandbox` 在那条测试或那个文件结束时还原。
 * 不预置当前用户：`/api/me` 经 fetch 桩回答，所以受众的角色是真的读出来的。
 */
export async function renderAt(
  href: string,
  audience: AudienceName,
  options: StubOptions = {},
): Promise<{ container: HTMLElement; finalHref: () => string }> {
  stubFetchFor(audience, options);
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [href] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const finalHref = () => {
    const { pathname, searchStr, hash } = router.state.location;
    return `${pathname}${searchStr}${hash ? `#${hash}` : ""}`;
  };
  // 路由空闲、没有请求在飞，且连续两次「空闲」采样位置不变；判定稳定后让出一个宏任务（query-core 用
  // 零延时通知观察者，下一波组件可能刚挂上就开始读取），再确认一次仍然空闲。
  const idleNow = () =>
    router.state.status === "idle" && queryClient.isFetching() === 0;
  let last: string | null = null;
  for (;;) {
    await waitFor(
      () => {
        const now = finalHref();
        const stable = idleNow() && now === last;
        last = idleNow() ? now : null;
        expect(stable).toBe(true);
      },
      { timeout: 25000, interval: 60 },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (idleNow() && finalHref() === last) break;
    last = null;
  }
  return { container: view.container, finalHref };
}

/** 容器里所有带 `data-setting-key` 的控制的键（出现几次就返回几次）。 */
export function settingKeysIn(container: Element): string[] {
  return [...container.querySelectorAll("[data-setting-key]")].map(
    (node) => node.getAttribute("data-setting-key") ?? "",
  );
}

/**
 * 这个键在这种受众下该不该出现：按键前缀查表，后续 PR 增补。
 * 目前只有团队版管理员（含读不到版本、按团队版管理员处理）看得到的前缀。
 */
const TEAM_ADMIN_ONLY_PREFIXES = [
  "enterprise.",
  "capability.",
  "approvals.team.",
  "network.policy.",
  // 团队管理 › 身份提供方（Task 27）：添加身份提供方的按钮，整页只有团队版管理员进得去。
  "identityProviders",
];

export function keyVisibleFor(key: string, audience: AudienceName): boolean {
  // ▲ 只在团队版（所有人）：共享给你的员工，个人版没有。
  if (key === "approvals.sharedConsents") return audience !== "personal";
  if (TEAM_ADMIN_ONLY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return audience === "team-admin" || audience === "unknown-edition";
  }
  return true;
}

/**
 * 记下 `scrollIntoView` 落在哪些元素上。补丁打在「当前文档里真实元素」继承链上自带该方法的那一层：
 * 同一进程里先后注册过多个 happy-dom 窗口时，全局 `Element` 可能不是当前文档元素的原型。
 */
export function spyScrollIntoView(): {
  scrolled: string[];
  restore: () => void;
} {
  const scrolled: string[] = [];
  let proto: object | null = document.body;
  while (proto && !Object.hasOwn(proto, "scrollIntoView")) {
    proto = Object.getPrototypeOf(proto);
  }
  const holder = (proto ?? Element.prototype) as {
    scrollIntoView: (this: Element) => void;
  };
  const original = holder.scrollIntoView;
  holder.scrollIntoView = function (this: Element) {
    scrolled.push(this.id);
  };
  return {
    scrolled,
    restore: () => {
      holder.scrollIntoView = original;
    },
  };
}
