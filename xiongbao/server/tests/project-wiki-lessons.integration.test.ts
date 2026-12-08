import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { LanguageModel } from "ai";
import { and, eq, inArray } from "drizzle-orm";
import { PROJECT_WIKI_MAX_LESSONS } from "../../shared/project-wiki";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  knowledgeSources,
  registeredDevices,
  resourceProjects,
  users,
} from "../src/db/schema";
import { createKnowledgeStore } from "../src/knowledge/store";
import type { RetroTurn } from "../src/learning/retrospect";
import { currentProjectLoader } from "../src/project-wiki/current-project";
import { createProjectLessonExtractor } from "../src/project-wiki/lessons";
import {
  createProjectWikiStore,
  similarLessonTitle,
  type WikiNotebook,
} from "../src/project-wiki/store";
import { projectWikiTools } from "../src/project-wiki/tools";
import {
  createProjectContext,
  currentProjectForPrompt,
  type MachineTarget,
} from "../src/projects/context";
import { createProjectStore } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 项目经验（规格 §5.5、§7）：员工用 `note_project_lesson` 记一条，标题相近的更新那条（人改过的接在后面）；
 * 复盘按这一轮开工时的项目提最多 3 条。只在项目主人本人的运行里：同事的运行不写主人的知识库。
 *
 * 真 `createProjectContext`、真库：项目、绑定、书和经验都是真表里的行。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const person = `pwl-${suite}-a`;
const colleague = `pwl-${suite}-b`;
const bot = `pwl-${suite}-x`;
const projects = createProjectStore(database);
const knowledge = createKnowledgeStore(database);
const context = createProjectContext(database);
const wiki = createProjectWikiStore(database);
const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);

let machine: MachineTarget;
let deviceRowId: string;

/** The tools as index.ts wires them for `actorId`'s run of the Bot. */
const toolsFor = (actorId: string) =>
  projectWikiTools({
    wiki,
    database,
    ownerUserId: actorId,
    agentId: bot,
    currentProject: () => context.currentOf(bot, machine),
  });

/** One tool of the person's run, called. */
async function call(name: string, args: Record<string, unknown>) {
  const tool = (await toolsFor(person)).find((each) => each.name === name);
  if (!tool) throw new Error(`no ${name}`);
  return tool.execute(args);
}

/** A Git project of the person's with a wiki book, the Bot bound to it on the person's machine. */
async function projectWithBook(
  name: string,
): Promise<{ projectId: string; book: WikiNotebook }> {
  const projectId = randomUUID();
  await asPerson(() =>
    database.insert(resourceProjects).values({
      id: projectId,
      tenantId: person,
      deviceId: deviceRowId,
      scope: "public",
      name,
      source: {
        kind: "git",
        url: `https://git.example.test/${suite}-${projectId}.git`,
        branch: "main",
        rootRef: `fld_${randomUUID().replaceAll("-", "").slice(0, 22)}`,
        writable: true,
        syncedAt: new Date().toISOString(),
        commit: null,
      },
    }),
  );
  const project = await projects.get(person, projectId);
  if (!project) throw new Error("no project");
  const book = await wiki.ensureNotebook(person, project);
  await projects.choose(person, deviceRowId, bot, projectId);
  return { projectId, book };
}

const lessonsIn = async (notebookId: string) =>
  (await wiki.listPages(person, notebookId)).filter(
    (page) => page.provenance.role === "lesson",
  );

const contentOf = async (notebookId: string, sourceId: string) =>
  (await asPerson(() => knowledge.getSource(person, notebookId, sourceId)))
    .content;

/** A turn of the Bot that finished, as the retrospective sees it. */
const turnOf = (ownerUserId: string): RetroTurn => ({
  ownerUserId,
  agentId: bot,
  threadId: `t-${randomUUID()}`,
  runId: `r-${randomUUID()}`,
  request: "把订单导出改成分页",
  reply: "改好了，测试都过了。",
  steps: [
    {
      tool: "computer_run_command",
      ok: false,
      args: '{"command":"bun test"}',
      result: "connection refused 127.0.0.1:5432",
    },
    {
      tool: "computer_run_command",
      ok: true,
      args: '{"command":"pg_ctlcluster 16 main start"}',
      result: "",
    },
    {
      tool: "computer_read_file",
      ok: true,
      args: '{"path":".env"}',
      result: "DATABASE_PASSWORD: hunter22!x",
    },
  ],
  failed: false,
  trigger: "steps",
});

const fiveLessons = JSON.stringify(
  Array.from({ length: 5 }, (_, index) => ({
    title: ["起库", "迁移", "分页", "导出", "缓存"][index],
    body: `第 ${index + 1} 条：这件事要先做好。`,
    cites: ["server/src/orders.ts", "/etc/passwd"],
  })),
);

beforeAll(async () => {
  for (const id of [person, colleague])
    await runAsTenant(id, () =>
      database.insert(users).values({ id, email: `${id}@pwl.test`, name: id }),
    );
  await asPerson(async () => {
    await database
      .insert(agents)
      .values({ id: bot, name: bot, type: "built_in", configuration: {} });
    await database.insert(agentProfiles).values({
      agentId: bot,
      tenantId: person,
      ownerUserId: person,
      title: bot,
      roleDescription: "测试员工",
      avatarSeed: bot,
      visibility: "private",
    });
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
  deviceRowId = device.id;
  machine = { tenantId: person, deviceId: runnerId };
});

afterAll(async () => {
  await asPerson(() =>
    database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, person)),
  );
  await runAsTenant("platform", async () => {
    await database.delete(agents).where(eq(agents.id, bot));
    await database.delete(users).where(inArray(users.id, [person, colleague]));
  });
  await database.$client.end({ timeout: 5 });
});

describe("a coworker noting a project lesson", () => {
  test("a lesson is added to the experience directory", async () => {
    const { book } = await projectWithBook("订单服务");
    const tools = await toolsFor(person);
    expect(tools.map((tool) => tool.name)).toContain("note_project_lesson");
    const answer = await call("note_project_lesson", {
      title: "跑测试前先起本地 Postgres",
      body: "测试连本地 5432。先 `pg_ctlcluster 16 main start`，再跑 `bun test`。",
      cites: ["server/tests/support/database.ts", "/etc/passwd"],
    });
    expect(answer).toBe("已记下这条经验");
    const [lesson, ...more] = await lessonsIn(book.id);
    expect(more).toEqual([]);
    expect(lesson?.provenance).toMatchObject({
      role: "lesson",
      key: null,
      summary: "测试连本地 5432。",
      cites: ["server/tests/support/database.ts"],
      editedByPerson: false,
    });
    const source = await asPerson(() =>
      knowledge.getSource(person, book.id, lesson?.sourceId ?? ""),
    );
    expect(source.directoryId).toBe(book.lessonDirId);
    const rows = await asPerson(() =>
      database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "knowledge.project_lesson_noted"),
            eq(auditEvents.targetId, lesson?.sourceId ?? ""),
          ),
        ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ role: "lesson", agentId: bot });
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("pg_ctlcluster");
  });

  test("a similar title updates instead of adding", async () => {
    const { book } = await projectWithBook("订单服务二");
    expect(
      await call("note_project_lesson", {
        title: "跑测试前先起本地 Postgres",
        body: "旧的：先起数据库。",
      }),
    ).toBe("已记下这条经验");
    expect(
      await call("note_project_lesson", {
        title: "跑测试前先起本地 postgres！",
        body: "新的：先起数据库，再跑迁移。",
      }),
    ).toBe("已更新已有的同名经验");
    const lessons = await lessonsIn(book.id);
    expect(lessons).toHaveLength(1);
    expect(await contentOf(book.id, lessons[0]?.sourceId ?? "")).toBe(
      "新的：先起数据库，再跑迁移。",
    );
    // Not the same lesson: a different title is a new one.
    expect(
      await call("note_project_lesson", {
        title: "导出接口要分页",
        body: "一次最多 500 行。",
      }),
    ).toBe("已记下这条经验");
    expect(await lessonsIn(book.id)).toHaveLength(2);
  });

  test("a person's lesson is appended to, not replaced", async () => {
    const { book } = await projectWithBook("订单服务三");
    await call("note_project_lesson", {
      title: "跑测试前先起本地 Postgres",
      body: "员工记的。",
    });
    const [lesson] = await lessonsIn(book.id);
    if (!lesson) throw new Error("no lesson");
    await asPerson(() =>
      knowledge.updateSource(person, book.id, lesson.sourceId, {
        content: "人写的：先起数据库，端口 5433。",
        revision: lesson.revision,
      }),
    );
    expect(
      await call("note_project_lesson", {
        title: "跑测试前，先起本地Postgres",
        body: "员工又记的：还要先跑迁移。",
        cites: ["server/scripts/migrate.ts"],
      }),
    ).toBe("已更新已有的同名经验");
    const [after, ...more] = await lessonsIn(book.id);
    expect(more).toEqual([]);
    expect(await contentOf(book.id, after?.sourceId ?? "")).toBe(
      "人写的：先起数据库，端口 5433。\n\n---\n员工又记的：还要先跑迁移。",
    );
    expect(after?.provenance).toMatchObject({
      editedByPerson: true,
      cites: ["server/scripts/migrate.ts"],
    });
  });

  test("colleague runs write nothing", async () => {
    const { projectId, book } = await projectWithBook("订单服务四");
    // A Team Bot the person published: the colleague's run, its actions to the person's machine.
    expect(await runAsTenant(colleague, () => toolsFor(colleague))).toEqual([]);
    let asked = 0;
    const extractor = (
      projectOf: (
        tenant: string,
        agentId: string,
      ) => { projectId: string; ownerTenantId: string } | null,
    ) =>
      createProjectLessonExtractor({
        modelFor: async () => ({}) as LanguageModel,
        enabled: async () => true,
        wiki,
        projectOf,
        call: async () => {
          asked += 1;
          return fiveLessons;
        },
      });
    // The colleague's run was told the person's project: the announced key is the machine owner's.
    await runAsTenant(colleague, () =>
      currentProjectLoader({
        tenantRuntime: "device",
        forPrompt: currentProjectForPrompt(context, {
          machineOf: async () => machine,
          tenantOf: async () => person,
        }),
        machineOf: async () => machine,
        wiki,
      })(colleague)(bot),
    );
    expect(
      await extractor((tenant, agentId) => {
        const id = context.announcedProject(tenant, agentId);
        return id ? { projectId: id, ownerTenantId: tenant } : null;
      })(turnOf(colleague)),
    ).toEqual({ noted: 0 });
    // Even told the person's project outright, a colleague's turn writes nothing.
    expect(
      await extractor(() => ({ projectId, ownerTenantId: person }))(
        turnOf(colleague),
      ),
    ).toEqual({ noted: 0 });
    expect(asked).toBe(0);
    expect(await lessonsIn(book.id)).toEqual([]);
  });

  test("the 201st lesson is refused", async () => {
    const { book } = await projectWithBook("订单服务五");
    await asPerson(() =>
      database.insert(knowledgeSources).values(
        Array.from({ length: PROJECT_WIKI_MAX_LESSONS }, (_, index) => ({
          id: randomUUID(),
          tenantId: person,
          ownerUserId: person,
          notebookId: book.id,
          directoryId: book.lessonDirId,
          title: `第${index}条`,
          kind: "markdown",
          rawContent: "内容",
          content: "内容",
          digest: "a".repeat(64),
          status: "ready",
          provenance: {
            role: "lesson",
            key: null,
            summary: "",
            cites: [],
            commit: null,
            editedByPerson: false,
            stale: false,
            staleFiles: [],
            importance: 3,
            unread: [],
          },
        })),
      ),
    );
    const answer = await call("note_project_lesson", {
      title: "完全不一样的一件事",
      body: "这条记不下。",
    });
    expect(answer).toContain(`经验最多 ${PROJECT_WIKI_MAX_LESSONS} 条`);
    expect(await lessonsIn(book.id)).toHaveLength(PROJECT_WIKI_MAX_LESSONS);
  });

  test("retrospect extracts at most three lessons for the run's project", async () => {
    const started = await projectWithBook("订单服务六");
    const other = await projectWithBook("别的项目");
    await projects.choose(person, deviceRowId, bot, started.projectId);
    // The run starts: its prompt names the project it is bound to now.
    const told = await currentProjectLoader({
      tenantRuntime: "device",
      forPrompt: currentProjectForPrompt(context, {
        machineOf: async () => machine,
        tenantOf: async () => person,
      }),
      machineOf: async () => machine,
      wiki,
    })(person)(bot);
    expect(told?.projectId).toBe(started.projectId);
    expect(context.announcedProject(person, bot)).toBe(started.projectId);
    // Re-bound during the run: its lessons still go to the project it started in.
    await projects.choose(person, deviceRowId, bot, other.projectId);
    const prompts: Array<{ system: string; prompt: string }> = [];
    const extract = createProjectLessonExtractor({
      modelFor: async () => ({}) as LanguageModel,
      enabled: async () => true,
      wiki,
      projectOf: (tenant, agentId) => {
        const id = context.announcedProject(tenant, agentId);
        return id ? { projectId: id, ownerTenantId: tenant } : null;
      },
      call: async (input) => {
        prompts.push(input);
        return `好的：\n\`\`\`json\n${fiveLessons}\n\`\`\``;
      },
    });
    // Called from outside any tenant frame, as the turn observer may be.
    expect(await extract(turnOf(person))).toEqual({ noted: 3 });
    const noted = await lessonsIn(started.book.id);
    expect(noted.map((lesson) => lesson.title).sort()).toEqual(
      ["分页", "起库", "迁移"].sort(),
    );
    for (const lesson of noted)
      expect(lesson.provenance.cites).toEqual(["server/src/orders.ts"]);
    expect(await lessonsIn(other.book.id)).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.prompt).toContain("把订单导出改成分页");
    expect(prompts[0]?.prompt).toContain("connection refused");
    expect(prompts[0]?.system).toContain("JSON array");
    // The trace is the skill retrospective's, and a line that looks like a secret is left out.
    expect(prompts[0]?.prompt).toContain("1. computer_run_command [FAILED]");
    expect(prompts[0]?.prompt).toContain(".env");
    expect(prompts[0]?.prompt).not.toContain("hunter22");
  });

  test("a Bot whose lesson-noting is turned off notes nothing, and no model is asked", async () => {
    const { book } = await projectWithBook("订单服务八");
    let asked = 0;
    const checked: Array<[string, string]> = [];
    const extract = createProjectLessonExtractor({
      modelFor: async () => ({}) as LanguageModel,
      enabled: async (owner, agentId) => {
        checked.push([owner, agentId]);
        return false;
      },
      wiki,
      projectOf: () => ({
        projectId: book.projectId ?? "",
        ownerTenantId: person,
      }),
      call: async () => {
        asked += 1;
        return fiveLessons;
      },
    });
    expect(await extract(turnOf(person))).toEqual({ noted: 0 });
    expect(checked).toEqual([[person, bot]]);
    expect(asked).toBe(0);
    expect(await lessonsIn(book.id)).toEqual([]);
  });

  test("an answer that is not a JSON array notes nothing", async () => {
    const { book } = await projectWithBook("订单服务七");
    const extract = (answer: string) =>
      createProjectLessonExtractor({
        modelFor: async () => ({}) as LanguageModel,
        enabled: async () => true,
        wiki,
        projectOf: () => ({
          projectId: book.projectId ?? "",
          ownerTenantId: person,
        }),
        call: async () => answer,
      })(turnOf(person));
    for (const answer of ["没有值得记的。", "[]", '{"title":"x"}', "[1, 2]"])
      expect(await extract(answer)).toEqual({ noted: 0 });
    expect(await lessonsIn(book.id)).toEqual([]);
  });
});

describe("titles of the same lesson", () => {
  test("case, spacing and punctuation do not matter; a close title is the same", () => {
    expect(
      similarLessonTitle(
        "跑测试前先起本地 Postgres",
        "跑测试前先起本地postgres！",
      ),
    ).toBe(true);
    expect(
      similarLessonTitle(
        "跑测试前先起本地 Postgres",
        "跑测试前要先起本地 Postgres",
      ),
    ).toBe(true);
    expect(
      similarLessonTitle("跑测试前先起本地 Postgres", "导出接口要分页"),
    ).toBe(false);
    expect(similarLessonTitle("！！", "？？")).toBe(false);
  });
});
