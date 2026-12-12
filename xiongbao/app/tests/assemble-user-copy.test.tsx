import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, within } from "@testing-library/react";
import { ConnectorZone, SkillsZone } from "@/components/bot-profile/assemble";
import { authKeys } from "@/lib/auth/queries";
import { type PluginSkill, pluginKeys } from "@/lib/plugins/queries";

/*
 * 反重力审计 P1-5：员工「设置」页把给模型看的东西直接画给人看——「连接器」里是 `propose_employee` 这样的
 * 工具名和写给模型的用法说明；「目录技能」里同一个名字连出三遍（`dev-expert` ×3、`fullstack-dev` ×3）。
 *
 * 重名的根因在数据：熊宝包从三个来源各移植了一份，slug 不同、标题相同，其中两两内容逐字相同。逐字相同的
 * 副本（没装在这位员工身上时）只列一份；同名而内容不同的，标题旁写出各自的 `/slug`，人能分清，也能照它调用。
 * 装着的那份永远列出，好让人取消勾选。
 */
beforeAll(() => GlobalRegistrator.register());
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(() => GlobalRegistrator.unregister());

const originalFetch = globalThis.fetch;
const agentId = "avatar-owner-1";

const skill = (
  slug: string,
  title: string,
  summary: string,
  instructions: string,
): PluginSkill => ({
  id: `s-${slug}`,
  slug,
  ownerUserId: null,
  title,
  summary,
  instructions,
  origin: "deployment",
  installedBy: null,
  grantedTo: [],
  tools: [],
});

const CATALOGUE = [
  skill("dev-expert--indiv-weishui", "dev-expert", "全栈编程助手。", "甲"),
  skill("dev-expert--skillhub", "dev-expert", "P8 级编程助手。", "乙"),
  skill("dev-expert--user-814dbe54", "dev-expert", "P8 级编程助手。", "乙"),
  skill("fullstack-dev", "fullstack-dev", "全栈应用架构与开发指南", "丙"),
  skill(
    "frontend-developer--fullstack-dev",
    "fullstack-dev",
    "全栈应用架构与开发指南",
    "丙",
  ),
  skill(
    "senior-developer--fullstack-dev",
    "fullstack-dev",
    "全栈应用架构与开发指南",
    "丁",
  ),
  skill("assign-work", "派活", "把一句需求整理成可执行任务。", "戊"),
];

const STAFFING_DESCRIPTION =
  "列出正在和你说话的这个人能用的员工……起草任何提议之前先调它，提议里的 id 都从这里取。";

function draw(
  zone: "skills" | "connectors",
  held: { skills?: string[]; tools?: { ref: string; toolName: string }[] },
  catalogue: PluginSkill[] = CATALOGUE,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(authKeys.currentUser(), { id: "owner-1" });
  queryClient.setQueryData(pluginKeys.page(), {
    catalogue: [],
    servers: [],
    skills: catalogue,
    botsMayCallBack: true,
    redirectUri: null,
    composioConfigured: false,
  });
  queryClient.setQueryData(pluginKeys.forAgent(agentId), {
    tools: (held.tools ?? []).map((tool) => ({
      ...tool,
      description: STAFFING_DESCRIPTION,
      inputSchema: {},
    })),
    skills: (held.skills ?? []).map((slug) => {
      const found = catalogue.find((entry) => entry.slug === slug);
      return {
        slug,
        title: found?.title ?? slug,
        summary: found?.summary ?? "",
        instructions: found?.instructions ?? "",
      };
    }),
  });
  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({}), { status: 200 }),
    { preconnect: originalFetch.preconnect },
  );

  const root = createRootRoute({
    component: () =>
      zone === "skills" ? (
        <SkillsZone agentId={agentId} canManage />
      ) : (
        <ConnectorZone agentId={agentId} />
      ),
  });
  const router = createRouter({
    context: {},
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([]),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const boxes = (view: ReturnType<typeof render>) =>
  view
    .getAllByRole("checkbox")
    .map((box) => box.getAttribute("aria-label") ?? "");

test("逐字相同的目录技能只列一份，同名不同内容的写出各自的 /slug", async () => {
  const view = draw("skills", {});
  await view.findByText("目录技能");

  const titles = view.getAllByText(/^(dev-expert|fullstack-dev)$/);
  // dev-expert：甲、乙两份（乙的副本不再重复）；fullstack-dev：丙、丁两份。
  expect(titles).toHaveLength(4);
  expect(boxes(view)).toEqual([
    "安装目录技能 dev-expert（/dev-expert--indiv-weishui）",
    "安装目录技能 dev-expert（/dev-expert--skillhub）",
    "安装目录技能 fullstack-dev（/fullstack-dev）",
    "安装目录技能 fullstack-dev（/senior-developer--fullstack-dev）",
    "安装目录技能 派活",
  ]);
  expect(view.getByText("/dev-expert--indiv-weishui")).toBeDefined();
  expect(view.getByText("/senior-developer--fullstack-dev")).toBeDefined();
  // 不重名的照旧只写标题。
  expect(view.queryByText("/assign-work")).toBeNull();
});

test("文字相同但声明的工具不同的目录技能不合并：选中技能才会给员工哪些工具（Codex 复审）", async () => {
  const withTools = (slug: string, tools: string[]): PluginSkill => ({
    ...skill(slug, "mail-helper", "整理邮件。", "己"),
    tools,
  });
  const view = draw("skills", {}, [
    withTools("mail-helper--plain", []),
    withTools("mail-helper--gmail", ["gmail/send", "drive/read"]),
    // 同一组工具、顺序不同：仍是逐字副本，只列一份。
    withTools("mail-helper--gmail-copy", ["drive/read", "gmail/send"]),
  ]);
  await view.findByText("目录技能");
  expect(boxes(view)).toEqual([
    "安装目录技能 mail-helper（/mail-helper--plain）",
    "安装目录技能 mail-helper（/mail-helper--gmail）",
  ]);
});

test("装在这位员工身上的副本照样列出，好让人取消勾选", async () => {
  const view = draw("skills", {
    skills: ["frontend-developer--fullstack-dev"],
  });
  await view.findByText("目录技能");
  const held = view.getByRole("checkbox", {
    name: "安装目录技能 fullstack-dev（/frontend-developer--fullstack-dev）",
  });
  expect(held.getAttribute("aria-checked")).toBe("true");
  // 它的逐字副本 `fullstack-dev` 没装，就不再多列一份。
  expect(
    boxes(view).filter((label) => label.includes("fullstack-dev")),
  ).toEqual([
    "安装目录技能 fullstack-dev（/frontend-developer--fullstack-dev）",
    "安装目录技能 fullstack-dev（/senior-developer--fullstack-dev）",
  ]);
});

test("连接器里的招聘与组群工具用中文名和一句给人看的话，不画工具名和写给模型的说明", async () => {
  const view = draw("connectors", {
    tools: [
      { ref: "staffing/list_staff", toolName: "list_staff" },
      { ref: "staffing/propose_employee", toolName: "propose_employee" },
    ],
  });
  const section = await view.findByText("连接器");
  const zone = section.closest("section") ?? view.container;
  const text = zone.textContent ?? "";
  expect(text).not.toMatch(/list_staff|propose_employee|mcp__|提议里的 id/);
  expect(within(zone as HTMLElement).getByText("查看员工和群组")).toBeDefined();
  expect(within(zone as HTMLElement).getByText("起草新员工")).toBeDefined();
});

test("个人版常开的定时任务工具也用中文名，不画工具名和写给模型的说明（反重力审计 P1-5）", async () => {
  const names = [
    "create_routine",
    "list_routines",
    "update_routine",
    "delete_routine",
    "create_trigger",
    "list_triggers",
    "pause_trigger",
    "resume_trigger",
    "delete_trigger",
    "create_goal",
    "list_goals",
    "update_goal",
    "run_goal",
    "pause_goal",
    "resume_goal",
    "complete_goal",
  ];
  const view = draw("connectors", {
    tools: names.map((toolName) => ({ ref: `routines/${toolName}`, toolName })),
  });
  const section = await view.findByText("连接器");
  const zone = (section.closest("section") ?? view.container) as HTMLElement;
  const text = zone.textContent ?? "";
  for (const name of names) expect(text).not.toContain(name);
  expect(text).not.toContain("提议里的 id");
  expect(within(zone).getByText("新建定时任务")).toBeDefined();
  expect(within(zone).getByText("新建目标")).toBeDefined();
  expect(within(zone).getByText("新建触发条件")).toBeDefined();
});
