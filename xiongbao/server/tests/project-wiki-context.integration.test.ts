import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  registeredDevices,
  resourceProjects,
  users,
} from "../src/db/schema";
import { currentProjectLoader } from "../src/project-wiki/current-project";
import { createProjectWikiStore } from "../src/project-wiki/store";
import {
  PROJECT_WIKI_TOOL_NAMES,
  projectWikiTools,
} from "../src/project-wiki/tools";
import {
  createProjectContext,
  currentProjectForPrompt,
  type MachineTarget,
  projectGuidance,
} from "../src/projects/context";
import { withPinnedProject } from "../src/projects/pin";
import { createProjectStore } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { isMarkedUntrusted } from "../src/untrusted-content";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 员工开工时看到说明书目录、手里有读页和搜索两件工具（规格 §5.4），只在项目主人本人的运行里：同事用主人
 * 发布的员工，动作仍去主人的设备，但那是主人的书，不给同事看。
 *
 * 真 `createProjectContext`、真库：项目、绑定、书和页都是真表里的行。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const person = `pwc-${suite}-a`;
const colleague = `pwc-${suite}-b`;
const botX = `pwc-${suite}-x`;
const botY = `pwc-${suite}-y`;
const store = createProjectStore(database);
const context = createProjectContext(database);
const wiki = createProjectWikiStore(database);
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);

let machine: MachineTarget;
let withWiki: string;
let withoutWiki: string;
let overviewId: string;

/** The loader as index.ts wires it, with the Bot's actions going to the person's machine. */
const loader = (tenantRuntime: "device" | "cloud" = "device") => {
  const machineOf = async () => machine;
  return currentProjectLoader({
    tenantRuntime,
    forPrompt: currentProjectForPrompt(context, {
      machineOf,
      tenantOf: async () => person,
    }),
    machineOf,
    wiki,
  });
};

/** The tools as index.ts wires them for `actorId`'s run of `bot`. */
const toolsFor = (actorId: string, bot: string) =>
  projectWikiTools({
    wiki,
    database,
    ownerUserId: actorId,
    agentId: bot,
    currentProject: () => context.currentOf(bot, machine),
  });

async function gitProject(deviceRowId: string, name: string) {
  const id = randomUUID();
  await asPerson(() =>
    database.insert(resourceProjects).values({
      id,
      tenantId: person,
      deviceId: deviceRowId,
      scope: "public",
      name,
      source: {
        kind: "git",
        url: `https://git.example.test/${suite}-${name}.git`,
        branch: "main",
        rootRef: `fld_${randomUUID().replaceAll("-", "").slice(0, 22)}`,
        writable: true,
        syncedAt: new Date().toISOString(),
        commit: null,
      },
    }),
  );
  return id;
}

beforeAll(async () => {
  for (const id of [person, colleague])
    await runAsTenant(id, () =>
      database.insert(users).values({ id, email: `${id}@pwc.test`, name: id }),
    );
  await asPerson(async () => {
    for (const id of [botX, botY]) {
      await database
        .insert(agents)
        .values({ id, name: id, type: "built_in", configuration: {} });
      await database.insert(agentProfiles).values({
        agentId: id,
        tenantId: person,
        ownerUserId: person,
        title: id,
        roleDescription: "测试员工",
        avatarSeed: id,
        visibility: "private",
      });
    }
  });
  const runnerId = `${person}-study`;
  const [device] = await asPerson(() =>
    database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: runnerId,
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id }),
  );
  if (!device) throw new Error("no device");
  machine = { tenantId: person, deviceId: runnerId };
  withWiki = await gitProject(device.id, "订单服务");
  withoutWiki = await gitProject(device.id, "合同库");
  await store.choose(person, device.id, botX, withWiki);
  await store.choose(person, device.id, botY, withoutWiki);
  const project = await store.get(person, withWiki);
  if (!project) throw new Error("no project");
  const book = await wiki.ensureNotebook(person, project);
  for (const page of [
    {
      key: "overview",
      title: "订单服务总览",
      summary: "订单服务的整体结构",
      body: "# 订单服务总览\n\n接口层、领域层、存储层。",
      importance: 1,
    },
    {
      key: "plugins",
      title: "插件与授权",
      summary: "插件怎样申请授权",
      body: "# 插件与授权\n\n授权在 routes.ts 里检查。",
      importance: 2,
    },
  ]) {
    const result = await wiki.writePage(person, {
      notebookId: book.id,
      role: "wiki",
      cites: [],
      commit: null,
      agentId: botX,
      ...page,
    });
    if (result.kind !== "written") throw new Error(JSON.stringify(result));
    if (page.key === "overview") overviewId = result.sourceId;
  }
});

afterAll(async () => {
  await asPerson(() =>
    database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, person)),
  );
  await runAsTenant("platform", async () => {
    await database.delete(agents).where(inArray(agents.id, [botX, botY]));
    await database.delete(users).where(inArray(users.id, [person, colleague]));
  });
  await database.$client.end({ timeout: 5 });
});

describe("a coworker using its project's wiki", () => {
  test("the owner's run gets the index and the tools", async () => {
    const told = await asPerson(() => loader()(person)(botX));
    expect(told).toMatchObject({
      name: "订单服务",
      projectId: withWiki,
      ownerTenantId: person,
    });
    expect(told?.wiki?.text).toContain("订单服务总览");
    expect(told?.wiki?.text.split("\n")[1]).toBe(
      "- 订单服务总览：订单服务的整体结构",
    );
    const guidance = projectGuidance(told) ?? "";
    expect(guidance).toContain("read_project_wiki or search_project_wiki");
    expect(guidance).toContain("订单服务总览");

    const tools = await asPerson(() => toolsFor(person, botX));
    expect(tools.map((tool) => tool.name)).toEqual([
      "read_project_wiki",
      "search_project_wiki",
      "note_project_lesson",
    ]);
    expect([...PROJECT_WIKI_TOOL_NAMES]).toEqual([
      "read_project_wiki",
      "search_project_wiki",
      "note_project_lesson",
    ]);
    const search = tools.find((tool) => tool.name === "search_project_wiki");
    const found = await asPerson(
      async () => (await search?.execute({ query: "插件授权" })) ?? "",
    );
    expect(isMarkedUntrusted(found, "project wiki")).toBe(true);
    expect(found).toContain("插件与授权");
  });

  test("the loader and the tools enter the owner's frame themselves", async () => {
    // No frame at all (a background caller), or another one (a platform caller): the same answer.
    for (const from of [
      <T>(work: () => Promise<T>) => work(),
      <T>(work: () => Promise<T>) => runAsTenant("platform", work),
    ]) {
      const told = await from(() => loader()(person)(botX));
      expect(told?.wiki?.text).toContain("订单服务总览");
      const tools = await from(() => toolsFor(person, botX));
      expect(tools.map((tool) => tool.name)).toEqual([
        ...PROJECT_WIKI_TOOL_NAMES,
      ]);
      const search = tools.find((tool) => tool.name === "search_project_wiki");
      const found = await from(
        async () => (await search?.execute({ query: "插件授权" })) ?? "",
      );
      expect(found).toContain("插件与授权");
      const read = tools.find((tool) => tool.name === "read_project_wiki");
      const page = await from(
        async () => (await read?.execute({ page: "订单服务总览" })) ?? "",
      );
      expect(page).toContain("接口层、领域层、存储层。");
    }
  });

  test("a colleague's run gets neither", async () => {
    // A Team Bot the person published: the colleague's run, but its actions go to the person's machine.
    const told = await runAsTenant(colleague, () => loader()(colleague)(botX));
    expect(told).toMatchObject({ name: "订单服务" });
    expect(told).not.toHaveProperty("wiki");
    expect(projectGuidance(told)).not.toContain("read_project_wiki");
    expect(
      await runAsTenant(colleague, () => toolsFor(colleague, botX)),
    ).toEqual([]);
  });

  test("no wiki, no tools", async () => {
    const told = await asPerson(() => loader()(person)(botY));
    expect(told).toMatchObject({ name: "合同库" });
    expect(told).not.toHaveProperty("wiki");
    const guidance = projectGuidance(told) ?? "";
    expect(guidance).not.toContain("project wiki");
    expect(guidance).not.toContain("项目说明书目录");
    expect(await asPerson(() => toolsFor(person, botY))).toEqual([]);
  });

  test("read_project_wiki wraps the page", async () => {
    const tools = await asPerson(() => toolsFor(person, botX));
    const read = tools.find((tool) => tool.name === "read_project_wiki");
    for (const page of ["订单服务总览", overviewId]) {
      const text = await asPerson(
        async () => (await read?.execute({ page })) ?? "",
      );
      expect(isMarkedUntrusted(text, "project wiki")).toBe(true);
      expect(text).toContain("接口层、领域层、存储层。");
    }
    const missing = await asPerson(
      async () => (await read?.execute({ page: "没有这页" })) ?? "",
    );
    expect(isMarkedUntrusted(missing, "project wiki")).toBe(false);
    expect(missing).toContain("search_project_wiki");
  });

  test("a re-bind during the run takes effect on the next call", async () => {
    const tools = await asPerson(() => toolsFor(person, botX));
    const read = tools.find((tool) => tool.name === "read_project_wiki");
    const [device] = await asPerson(() =>
      database
        .select({ id: registeredDevices.id })
        .from(registeredDevices)
        .where(eq(registeredDevices.deviceId, machine.deviceId)),
    );
    if (!device) throw new Error("no device");
    await store.choose(person, device.id, botX, withoutWiki);
    try {
      const text = await asPerson(
        async () => (await read?.execute({ page: "订单服务总览" })) ?? "",
      );
      expect(text).not.toContain("接口层");
      expect(isMarkedUntrusted(text, "project wiki")).toBe(false);
    } finally {
      await store.choose(person, device.id, botX, withWiki);
    }
  });

  test("a pinned wiki-writing round gets no index", async () => {
    const told = await asPerson(() =>
      withPinnedProject({ projectId: withWiki, botId: botX }, () =>
        loader()(person)(botX),
      ),
    );
    expect(told).toMatchObject({ name: "订单服务", projectId: withWiki });
    expect(told).not.toHaveProperty("wiki");
    expect(projectGuidance(told)).not.toContain("项目说明书目录");
  });

  test("cloud mode has none", async () => {
    expect(await asPerson(() => loader("cloud")(person)(botX))).toBeNull();
  });

  test("the index says how many lessons the book holds and how to find them", async () => {
    const before = await asPerson(() => loader()(person)(botX));
    expect(before?.wiki?.text).not.toContain("条经验");
    const noted = await wiki.noteLesson(person, {
      projectId: withWiki,
      title: "跑测试前先起本地 Postgres",
      body: "测试连本地库，先起 Postgres 再跑。",
      agentId: botX,
    });
    expect(noted.kind).toBe("added");
    const told = await asPerson(() => loader()(person)(botX));
    const lines = told?.wiki?.text.split("\n") ?? [];
    expect(lines.at(-1)).toBe("另有 1 条经验，用 search_project_wiki 查");
    // The lesson itself is not listed among the pages.
    expect(told?.wiki?.text).not.toContain("跑测试前先起本地 Postgres");
  });
});
