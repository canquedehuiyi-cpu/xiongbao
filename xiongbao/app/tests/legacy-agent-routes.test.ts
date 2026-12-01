import { expect, test } from "bun:test";
import {
  LEGACY_PAGES,
  LEGACY_RESOURCE_TABS,
  legacyAgentsTarget,
  legacyAssembleTarget,
  legacyResourcesTarget,
  legacyResponsibilitiesTarget,
  legacySkillsTarget,
  legacyWakersTarget,
  legacyWakerTarget,
} from "@/lib/agents/legacy-routes";

test("/agents?agent=<id> opens that Bot's page", () => {
  expect(legacyAgentsTarget({ agent: "agent_1" })).toEqual({
    to: "/bots/$agentId",
    params: { agentId: "agent_1" },
    replace: true,
  });
});

test("/agents?new=true opens the new-Bot wizard on the roster", () => {
  expect(legacyAgentsTarget({ new: true })).toEqual({
    to: "/bots",
    search: { new: true },
    replace: true,
  });
});

test("/agents on its own is the roster", () => {
  expect(legacyAgentsTarget({})).toEqual({ to: "/bots", replace: true });
});

test("creating wins over opening, as it did on /agents", () => {
  expect(legacyAgentsTarget({ new: true, agent: "agent_1" }).to).toBe("/bots");
});

test("LEGACY_PAGES 不再含 /approvals、/team-bots、/group/new（三页都是真页面）", () => {
  for (const path of ["/approvals", "/team-bots", "/group/new"])
    expect(Object.keys(LEGACY_PAGES)).not.toContain(path);
});

test("pages that left the sidebar send people to where their contents went", () => {
  // 熊宝版：/reachability（@Waker）留在主导航，/responsibilities 只在带 ?agent= 时转走，所以都不在这张表里。
  expect(LEGACY_PAGES).toEqual({
    "/memory": "/capabilities/memory",
    "/knowledge": "/capabilities/knowledge",
    "/role-templates": "/capabilities/roles",
    "/plans": "/settings/plans",
  });
  // /platform 由旧地址表转到 设置 › 团队管理 › 平台管理（U60），不在这张表里。
  expect(Object.keys(LEGACY_PAGES)).not.toContain("/platform");
});

test("/wakers carries its filters, the groups tab and the create dialog to /bots", () => {
  expect(
    legacyWakersTarget({
      tab: "groups",
      q: "张",
      status: "paused",
      role: "运营",
      env: "device",
      sort: "recent",
    }),
  ).toEqual({
    to: "/bots",
    search: {
      tab: "groups",
      q: "张",
      status: "paused",
      role: "运营",
      env: "device",
      sort: "recent",
    },
    replace: true,
  });
  expect(legacyWakersTarget({ new: true })).toEqual({
    to: "/bots",
    search: { new: true },
    replace: true,
  });
  expect(legacyWakersTarget({})).toEqual({
    to: "/bots",
    search: {},
    replace: true,
  });
});

test("/wakers?agent=<id> opens that employee's page; creating still wins", () => {
  expect(legacyWakersTarget({ agent: "agent_1", q: "x" })).toEqual({
    to: "/bots/$agentId",
    params: { agentId: "agent_1" },
    replace: true,
  });
  expect(legacyWakersTarget({ agent: "agent_1", new: true }).to).toBe("/bots");
});

test("an employee's old detail and assembly pages land on its own page", () => {
  expect(legacyWakerTarget("agent_1")).toEqual({
    to: "/bots/$agentId",
    params: { agentId: "agent_1" },
    replace: true,
  });
  expect(legacyAssembleTarget("agent_1")).toEqual({
    to: "/bots/$agentId/setup",
    params: { agentId: "agent_1" },
    replace: true,
  });
});

test("/responsibilities?agent=X opens X's responsibilities; without it the page stays", () => {
  expect(legacyResponsibilitiesTarget({ agent: "agent_1" })).toEqual({
    to: "/bots/$agentId/responsibilities",
    params: { agentId: "agent_1" },
    replace: true,
  });
  expect(legacyResponsibilitiesTarget({})).toBeNull();
});

test("each /resources tab has a new home; sources is memory and connectors is Connections", () => {
  expect(LEGACY_RESOURCE_TABS).toEqual({
    // 能力 › 插件归档（A52），插件页签的旧地址落在连接（U62、U17）。
    plugins: "/settings/connections/apps",
    // 技能搬到 设置 › 连接与技能 › 技能（U62 的技能那一格，Task 24）。
    skills: "/settings/connections/skills",
    connectors: "/settings/connections/apps",
    knowledge: "/capabilities/knowledge",
    wakerflows: "/capabilities/wakerflows",
    projects: "/capabilities/projects",
    models: "/settings/models",
    components: "/settings/models/components",
    sources: "/capabilities/memory",
  });
});

test("/resources without a tab was the plugins tab: it lands on 连接 now, keeping only the search (U17)", () => {
  expect(
    legacyResourcesTarget({
      view: "mine",
      category: "office",
      page: 2,
      q: "表",
    }),
  ).toEqual({
    to: "/settings/connections/apps",
    search: { q: "表" },
    replace: true,
  });
  expect(legacyResourcesTarget({})).toEqual({
    to: "/settings/connections/apps",
    search: {},
    replace: true,
  });
});

test("/resources?tab=skills keeps new and edit, on the skills page under 连接与技能", () => {
  const skills = {
    to: "/settings/connections/skills",
    search: { new: true, edit: "weekly" },
    replace: true,
  } as const;
  expect(
    legacyResourcesTarget({ tab: "skills", new: true, edit: "weekly" }),
  ).toEqual(skills);
  expect(legacySkillsTarget({ new: true, edit: "weekly" })).toEqual(skills);
});

test("the searchable tabs keep the search; the others take nothing", () => {
  expect(legacyResourcesTarget({ tab: "knowledge", q: "合同" })).toEqual({
    to: "/capabilities/knowledge",
    search: { q: "合同" },
    replace: true,
  });
  expect(legacyResourcesTarget({ tab: "sources", q: "x" })).toEqual({
    to: "/capabilities/memory",
    replace: true,
  });
  expect(legacyResourcesTarget({ tab: "connectors" })).toEqual({
    to: "/settings/connections/apps",
    replace: true,
  });
});

test("/resources?tab=models 去 /settings/models#model-library；tab=components 去界面组件", () => {
  // U62：模型库搬去 员工与模型 › 模型库，组件搬去 员工与模型 › 界面组件；搜索词不带过去（两处都没有搜索）。
  expect(legacyResourcesTarget({ tab: "models", q: "gpt" })).toEqual({
    to: "/settings/models",
    hash: "model-library",
    replace: true,
  });
  expect(legacyResourcesTarget({ tab: "components", q: "卡片" })).toEqual({
    to: "/settings/models/components",
    replace: true,
  });
});
