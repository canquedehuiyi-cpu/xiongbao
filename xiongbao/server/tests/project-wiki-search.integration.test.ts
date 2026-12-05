import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { registeredDevices, resourceProjects, users } from "../src/db/schema";
import { createKnowledgeStore } from "../src/knowledge/store";
import { searchProjectWiki } from "../src/project-wiki/search";
import { createProjectWikiStore } from "../src/project-wiki/store";
import { createProjectStore } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 按项目搜说明书（规格 §5.4）：问句拆成词，标题、摘要、出处、正文各算分；只在这一本里搜，不看知识库
 * 绑没绑给员工。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const knowledge = createKnowledgeStore(database);
const wiki = createProjectWikiStore(database);
const projects = createProjectStore(database);
const suite = randomUUID().slice(0, 8);
const person = `pws-${suite}`;
const bot = `pws-${suite}-bot`;
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);

let bookId: string;
let plainNotebookId: string;
let plainSourceId: string;
const pageIds: Record<string, string> = {};

beforeAll(async () => {
  await runAsTenant(person, () =>
    database
      .insert(users)
      .values({ id: person, email: `${person}@pws.test`, name: person }),
  );
  const [device] = await asPerson(() =>
    database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: randomUUID(),
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id }),
  );
  if (!device) throw new Error("no device");
  const projectId = randomUUID();
  await asPerson(() =>
    database.insert(resourceProjects).values({
      id: projectId,
      tenantId: person,
      deviceId: device.id,
      scope: "public",
      name: "后端",
      source: {
        kind: "git",
        url: `https://git.example.test/${suite}.git`,
        branch: "main",
        rootRef: null,
        writable: true,
        syncedAt: null,
        commit: null,
      },
    }),
  );
  const project = await projects.get(person, projectId);
  if (!project) throw new Error("no project");
  bookId = (await wiki.ensureNotebook(person, project)).id;
  const pages = [
    {
      key: "overview",
      title: "总览",
      summary: "订单服务的整体结构和主要模块",
      cites: ["README.md"],
      body: "# 总览\n\n订单服务分成接口层、领域层和存储层。应用商店里的插件另有一页。",
      importance: 1,
    },
    {
      key: "plugins",
      title: "插件与授权",
      summary: "应用插件怎样申请和检查授权",
      cites: ["server/src/plugins/routes.ts", "server/src/plugins/grants.ts"],
      body: "# 插件与授权\n\n请求先经过 routes.ts 里的守卫，再查授权表，没有授权就拒绝。",
      importance: 2,
    },
    {
      key: "deploy",
      title: "部署",
      summary: "怎样把服务发到生产环境",
      cites: ["deploy/"],
      body: "# 部署\n\n用容器镜像发布，迁移在启动前跑。",
      importance: 3,
    },
  ];
  for (const page of pages) {
    const result = await wiki.writePage(person, {
      notebookId: bookId,
      role: "wiki",
      commit: null,
      agentId: bot,
      ...page,
    });
    if (result.kind !== "written") throw new Error(JSON.stringify(result));
    pageIds[page.key] = result.sourceId;
  }
  // An ordinary notebook of the same person, with the same words, bound to nobody either.
  await asPerson(async () => {
    plainNotebookId = (
      await knowledge.createNotebook(person, { title: "随手记" })
    ).id;
    plainSourceId = (
      await knowledge.addSource(person, plainNotebookId, {
        title: "插件授权笔记",
        kind: "markdown",
        content: "插件授权在 server/src/plugins/routes.ts 里实现。",
      })
    ).id;
  });
});

afterAll(async () => {
  await runAsTenant("platform", () =>
    database.delete(users).where(eq(users.id, person)),
  );
  await database.$client.end({ timeout: 5 });
});

describe("searching a project wiki", () => {
  test("a question finds the page by title, summary and path", async () => {
    const hits = await searchProjectWiki(
      database,
      person,
      bookId,
      "插件授权是在哪实现的",
    );
    expect(hits[0]).toMatchObject({
      sourceId: pageIds.plugins,
      title: "插件与授权",
      summary: "应用插件怎样申请和检查授权",
      cites: ["server/src/plugins/routes.ts", "server/src/plugins/grants.ts"],
    });
    expect(hits[0]?.excerpt).toContain("授权");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);

    const byPath = await searchProjectWiki(
      database,
      person,
      bookId,
      "routes.ts",
    );
    expect(byPath.map((hit) => hit.sourceId)).toEqual([pageIds.plugins]);
    expect(byPath[0]?.excerpt).toContain("routes.ts");

    expect(
      await searchProjectWiki(database, person, bookId, "在哪 怎么 的"),
    ).toEqual([]);
  });

  test("search stays inside one book", async () => {
    const hits = await searchProjectWiki(database, person, bookId, "插件授权");
    expect(hits.length).toBeGreaterThan(0);
    const ids = new Set(Object.values(pageIds));
    for (const hit of hits) expect(ids.has(hit.sourceId)).toBe(true);
    expect(hits.map((hit) => hit.sourceId)).not.toContain(plainSourceId);
    // An ordinary notebook is not a wiki: searching it by id finds nothing.
    expect(
      await searchProjectWiki(database, person, plainNotebookId, "插件授权"),
    ).toEqual([]);
    // Someone else's frame cannot search this person's book.
    await expect(
      runAsTenant(`pws-${suite}-other`, () =>
        searchProjectWiki(database, person, bookId, "插件授权"),
      ),
    ).rejects.toThrow();
  });
});
