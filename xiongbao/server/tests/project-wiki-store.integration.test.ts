import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import {
  PROJECT_WIKI_MAX_LESSONS,
  PROJECT_WIKI_MAX_PAGES,
} from "../../shared/project-wiki";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  knowledgeDirectories,
  knowledgeNotebooks,
  knowledgeSources,
  projectWikiJobs,
  registeredDevices,
  resourceProjects,
  users,
} from "../src/db/schema";
import {
  createKnowledgeStore,
  KnowledgeConflictError,
  KnowledgeRefusedError,
} from "../src/knowledge/store";
import {
  createProjectWikiStore,
  type WritePageResult,
} from "../src/project-wiki/store";
import { createProjectRoutes } from "../src/projects/routes";
import { createProjectStore, type Project } from "../src/projects/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Project wiki foundations: a notebook may be one project's wiki book, jobs are the owner's alone,
 * and a page or lesson carries a provenance a person's edit marks as theirs.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createKnowledgeStore(database);
const wiki = createProjectWikiStore(database);
const projects = createProjectStore(database);
const suite = randomUUID().slice(0, 8);
const person = `pw-${suite}-a`;
const other = `pw-${suite}-b`;
const bot = `pw-${suite}-bot`;
const book = {
  repoUrl: null,
  projectName: "后端",
  commit: null,
  state: "ready",
};

/** Drizzle wraps the database's refusal; the constraint's name is on the cause. */
async function refusedBy(work: Promise<unknown>, constraint: string) {
  const error = await work.then(
    () => null,
    (caught: unknown) => caught as { cause?: { constraint?: string } },
  );
  expect(error?.cause?.constraint).toBe(constraint);
}

const asPerson = <T>(work: () => Promise<T>) => runAsTenant(person, work);

/** A machine of `owner`'s; its row id is what a project and the project routes name. */
async function machine(owner = person): Promise<string> {
  const [device] = await runAsTenant(owner, () =>
    database
      .insert(registeredDevices)
      .values({
        tenantId: owner,
        deviceId: randomUUID(),
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id }),
  );
  if (!device) throw new Error("no device");
  return device.id;
}

async function project(
  options: { name?: string; url?: string; deviceId?: string } = {},
): Promise<string> {
  const id = randomUUID();
  const deviceId = options.deviceId ?? (await machine());
  await asPerson(() =>
    database.insert(resourceProjects).values({
      id,
      tenantId: person,
      deviceId,
      scope: "public",
      name: options.name ?? "后端",
      source: {
        kind: "git",
        url: options.url ?? "https://git.example.test/a.git",
        branch: "main",
        rootRef: null,
        writable: true,
        syncedAt: null,
        commit: null,
      },
    }),
  );
  return id;
}

async function notebook(values: {
  projectId?: string | null;
  projectWiki?: Record<string, unknown> | null;
}) {
  const id = randomUUID();
  await asPerson(async () => {
    await database.insert(knowledgeNotebooks).values({
      id,
      tenantId: person,
      ownerUserId: person,
      title: `说明书 ${id.slice(0, 4)}`,
      ...values,
    });
  });
  return id;
}

async function rawSource(
  notebookId: string,
  provenance: Record<string, unknown> | null,
  directoryId?: string,
) {
  const id = randomUUID();
  await asPerson(() =>
    database.insert(knowledgeSources).values({
      id,
      tenantId: person,
      ownerUserId: person,
      notebookId,
      title: `页 ${id.slice(0, 4)}`,
      kind: "markdown",
      rawContent: "内容",
      content: "内容",
      digest: "a".repeat(64),
      status: "ready",
      provenance,
      ...(directoryId ? { directoryId } : {}),
    }),
  );
  return id;
}

const wikiProvenance = {
  role: "wiki",
  key: "overview",
  summary: "概览",
  cites: ["src/a.ts"],
  commit: "abc",
  editedByPerson: false,
  stale: false,
  staleFiles: [],
  importance: 1,
  unread: [],
};

beforeAll(async () => {
  for (const id of [person, other])
    await runAsTenant(id, () =>
      database
        .insert(users)
        .values({ id, email: `${id}@example.test`, name: id })
        .onConflictDoNothing(),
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
});

afterAll(async () => {
  await runAsTenant("platform", async () => {
    await database.delete(agents).where(eq(agents.id, bot));
    await database.delete(users).where(inArray(users.id, [person, other]));
  });
  await database.$client.end({ timeout: 5 });
});

describe("project wiki foundations", () => {
  test("notebook project link is unique and set null on project removal", async () => {
    const projectId = await project();
    const first = await notebook({ projectId, projectWiki: book });
    await refusedBy(
      notebook({ projectId, projectWiki: book }),
      "knowledge_notebooks_project_id_key",
    );
    await rawSource(first, wikiProvenance);
    await asPerson(() =>
      database
        .delete(resourceProjects)
        .where(eq(resourceProjects.id, projectId)),
    );
    const [row] = await asPerson(() =>
      database
        .select({
          projectId: knowledgeNotebooks.projectId,
          deletedAt: knowledgeNotebooks.deletedAt,
        })
        .from(knowledgeNotebooks)
        .where(eq(knowledgeNotebooks.id, first)),
    );
    expect(row?.projectId).toBeNull();
    expect(row?.deletedAt).toBeNull();
    const kept = await asPerson(() =>
      database
        .select({ id: knowledgeSources.id })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.notebookId, first)),
    );
    expect(kept).toHaveLength(1);
  });

  test("project link needs book metadata", async () => {
    const projectId = await project();
    await refusedBy(
      notebook({ projectId, projectWiki: null }),
      "knowledge_notebook_project_check",
    );
  });

  test("jobs are owner only", async () => {
    const projectId = await project();
    const notebookId = await notebook({ projectId, projectWiki: book });
    const job = (status: string) =>
      asPerson(async () => {
        await database.insert(projectWikiJobs).values({
          id: randomUUID(),
          tenantId: person,
          ownerUserId: person,
          notebookId,
          projectId,
          agentId: bot,
          kind: "generate",
          status,
        });
      });
    await job("queued");
    const mine = await asPerson(() =>
      database
        .select({ id: projectWikiJobs.id })
        .from(projectWikiJobs)
        .where(eq(projectWikiJobs.notebookId, notebookId)),
    );
    expect(mine).toHaveLength(1);
    const theirs = await runAsTenant(other, () =>
      database
        .select({ id: projectWikiJobs.id })
        .from(projectWikiJobs)
        .where(eq(projectWikiJobs.notebookId, notebookId)),
    );
    expect(theirs).toHaveLength(0);
    await refusedBy(job("queued"), "project_wiki_jobs_one_queued");
    await job("running");
    await refusedBy(job("running"), "project_wiki_jobs_one_running");
  });

  test("person edit marks provenance edited", async () => {
    const notebookId = await notebook({ projectId: null, projectWiki: null });
    const wiki = await rawSource(notebookId, wikiProvenance);
    const plain = await rawSource(notebookId, null);
    await asPerson(async () => {
      await store.updateSource(person, notebookId, wiki, {
        revision: 1,
        content: "人改过的内容",
      });
      await store.updateSource(person, notebookId, plain, {
        revision: 1,
        content: "人改过的内容",
      });
      const { sources } = await store.getNotebook(person, notebookId);
      expect(
        sources.find((s) => s.id === wiki)?.provenance?.editedByPerson,
      ).toBe(true);
      expect(sources.find((s) => s.id === wiki)?.provenance?.key).toBe(
        "overview",
      );
      expect(sources.find((s) => s.id === plain)?.provenance).toBeNull();
    });
  });

  test("listNotebooks counts pages and lessons of project books only", async () => {
    const projectId = await project();
    const wikiBook = await notebook({ projectId, projectWiki: book });
    const ordinary = await notebook({ projectId: null, projectWiki: null });
    await rawSource(wikiBook, wikiProvenance);
    await rawSource(wikiBook, wikiProvenance);
    await rawSource(wikiBook, { ...wikiProvenance, role: "lesson", key: null });
    await rawSource(wikiBook, null);
    await rawSource(ordinary, wikiProvenance);
    await asPerson(async () => {
      const listed = await store.listNotebooks(person);
      expect(listed.find((n) => n.id === wikiBook)?.projectWikiCounts).toEqual({
        pages: 2,
        lessons: 1,
      });
      expect(
        listed.find((n) => n.id === ordinary)?.projectWikiCounts,
      ).toBeNull();
    });
  });

  test("a source added to a project book's lessons directory is a person's lesson", async () => {
    const projectId = await project();
    const wikiBook = await notebook({ projectId, projectWiki: book });
    const ordinary = await notebook({ projectId: null, projectWiki: null });
    const directory = async (notebookId: string, title: string) => {
      const id = randomUUID();
      await asPerson(() =>
        database.insert(knowledgeDirectories).values({
          id,
          tenantId: person,
          ownerUserId: person,
          notebookId,
          title,
        }),
      );
      return id;
    };
    const lessons = await directory(wikiBook, "经验");
    const pages = await directory(wikiBook, "说明书");
    const sameName = await directory(ordinary, "经验");
    await asPerson(async () => {
      const lesson = await store.addSource(person, wikiBook, {
        title: "注意点",
        content: "别直接改迁移",
        directoryId: lessons,
      });
      expect(lesson.directoryId).toBe(lessons);
      expect(lesson.provenance).toMatchObject({
        role: "lesson",
        editedByPerson: true,
        key: null,
      });
      const page = await store.addSource(person, wikiBook, {
        title: "随手记",
        content: "x",
        directoryId: pages,
      });
      expect(page.provenance).toBeNull();
      const plain = await store.addSource(person, ordinary, {
        title: "普通",
        content: "x",
        directoryId: sameName,
      });
      expect(plain.provenance).toBeNull();
      // The screen finds the lessons directory to write into from the book itself.
      const { directories } = await store.getNotebook(person, wikiBook);
      expect(
        directories
          .map(({ id, title, parentId }) => ({ id, title, parentId }))
          .sort((a, b) => a.title.localeCompare(b.title)),
      ).toEqual(
        [
          { id: lessons, title: "经验", parentId: null },
          { id: pages, title: "说明书", parentId: null },
        ].sort((a, b) => a.title.localeCompare(b.title)),
      );
    });
  });

  test("deleting a book frees its project", async () => {
    const projectId = await project();
    const notebookId = await notebook({ projectId, projectWiki: book });
    await asPerson(() => store.deleteNotebook(person, notebookId));
    const [row] = await asPerson(() =>
      database
        .select({ projectId: knowledgeNotebooks.projectId })
        .from(knowledgeNotebooks)
        .where(eq(knowledgeNotebooks.id, notebookId)),
    );
    expect(row?.projectId).toBeNull();
    await notebook({ projectId, projectWiki: book });
  });
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** The person's project as the project store answers it, which is what the hooks are handed. */
async function projectOf(owner: string, projectId: string): Promise<Project> {
  const found = await projects.get(owner, projectId);
  if (!found) throw new Error("no project");
  return found;
}

const page = (
  notebookId: string,
  extra: Partial<Parameters<typeof wiki.writePage>[1]> = {},
): Parameters<typeof wiki.writePage>[1] => ({
  notebookId,
  role: "wiki",
  key: `page-${randomUUID().slice(0, 6)}`,
  title: "总览",
  body: "# 总览\n\n这个项目是官网。",
  summary: "项目做什么、怎么分层",
  cites: ["src/index.ts"],
  commit: COMMIT,
  importance: 1,
  agentId: bot,
  ...extra,
});

async function written(result: Promise<WritePageResult>) {
  const answer = await result;
  if (answer.kind !== "written")
    throw new Error(`expected written, got ${JSON.stringify(answer)}`);
  return answer;
}

const actorOf =
  (id: string): MiddlewareHandler<{ Variables: AppVariables }> =>
  async (context, next) => {
    context.set("actor", { id, email: `${id}@example.test`, role: "user" });
    await runAsTenant(id, () => next());
  };

/** `POST /api/projects` as `owner`, with the hook index.ts wires: a new project reattaches its book. */
async function addGitProject(owner: string, deviceId: string, url: string) {
  const routes = createProjectRoutes(projects, actorOf(owner), undefined, {
    onCreated: async (personId, created) => {
      await wiki.reattach(personId, created);
    },
  });
  const response = await routes.request(
    new Request("http://xiongbao.test/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId,
        name: "site",
        description: "",
        source: { kind: "git", url, branch: "main" },
      }),
    }),
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as { project: Project };
  return body.project;
}

describe("project wiki store", () => {
  test("ensureNotebook creates one book with two directories in the owner's tenant", async () => {
    const projectId = await project({ name: "site" });
    const site = await projectOf(person, projectId);
    const first = await wiki.ensureNotebook(person, site);
    expect(first.projectId).toBe(projectId);
    expect(first.book).toEqual({
      repoUrl: "https://git.example.test/a.git",
      projectName: "site",
      commit: null,
      state: "incomplete",
    });
    const [row] = await asPerson(() =>
      database
        .select({
          title: knowledgeNotebooks.title,
          tenantId: knowledgeNotebooks.tenantId,
          ownerUserId: knowledgeNotebooks.ownerUserId,
        })
        .from(knowledgeNotebooks)
        .where(eq(knowledgeNotebooks.id, first.id)),
    );
    expect(row).toEqual({
      title: "site · 项目说明书",
      tenantId: person,
      ownerUserId: person,
    });
    const directories = await asPerson(() =>
      database
        .select({
          id: knowledgeDirectories.id,
          title: knowledgeDirectories.title,
          tenantId: knowledgeDirectories.tenantId,
          ownerUserId: knowledgeDirectories.ownerUserId,
          parentId: knowledgeDirectories.parentId,
        })
        .from(knowledgeDirectories)
        .where(eq(knowledgeDirectories.notebookId, first.id)),
    );
    expect(directories.map((d) => d.title).sort()).toEqual(
      ["经验", "说明书"].sort(),
    );
    for (const directory of directories)
      expect(directory).toMatchObject({
        tenantId: person,
        ownerUserId: person,
        parentId: null,
      });
    expect(directories.find((d) => d.title === "说明书")?.id).toBe(
      first.wikiDirId,
    );
    expect(directories.find((d) => d.title === "经验")?.id).toBe(
      first.lessonDirId,
    );
    expect(await wiki.ensureNotebook(person, site)).toEqual(first);
    expect(await wiki.notebookFor(person, projectId)).toEqual(first);
    // Nobody else reaches it, and nobody else's frame may ask on the person's behalf.
    expect(await wiki.notebookFor(other, projectId)).toBeNull();
    await expect(
      runAsTenant(other, () => wiki.notebookFor(person, projectId)),
    ).rejects.toThrow();
  });

  test("writePage stores a cleaned page with provenance in the wiki directory", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const longCode = Array.from({ length: 30 }, (_, at) => `line ${at}`);
    const result = await written(
      wiki.writePage(
        person,
        page(book.id, {
          key: "overview",
          title: "  总览\n第一页 ",
          body: ["# 总览", "", "```", ...longCode, "```"].join("\n"),
          summary: "一句\n话",
          cites: ["src/a.ts:1-9", "/etc/passwd"],
          commit: "not-a-commit",
          unread: ["config/big.json", "../x"],
          importance: 9,
        }),
      ),
    );
    expect(result.revision).toBe(1);
    const [pageRow] = await wiki.listPages(person, book.id);
    expect(pageRow).toMatchObject({
      sourceId: result.sourceId,
      title: "总览 第一页",
      revision: 1,
      key: "overview",
      provenance: {
        role: "wiki",
        key: "overview",
        summary: "一句 话",
        cites: ["src/a.ts:1-9"],
        commit: null,
        editedByPerson: false,
        stale: false,
        staleFiles: [],
        importance: 5,
        unread: ["config/big.json"],
      },
    });
    const source = await asPerson(() =>
      store.getSource(person, book.id, result.sourceId),
    );
    expect(source.directoryId).toBe(book.wikiDirId);
    expect(source.content).toContain("// …（引用最多 20 行）");
    expect(source.content).not.toContain("line 25");
    expect(source.content).toContain("## 这部分没读\n\n- config/big.json");
    expect(pageRow?.chars).toBe([...source.content].length);
  });

  test("writePage scrubs a secret out of a page's or lesson's title and summary", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const token = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;
    const result = await written(
      wiki.writePage(
        person,
        page(book.id, {
          key: "secret-title",
          title: `部署令牌 ${token}`,
          summary: `用 ${token} 登录`,
        }),
      ),
    );
    const lesson = await written(
      wiki.writePage(
        person,
        page(book.id, {
          role: "lesson",
          key: null,
          title: `别提交 ${token}`,
          summary: `令牌是 ${token}`,
        }),
      ),
    );
    const pages = await wiki.listPages(person, book.id);
    for (const sourceId of [result.sourceId, lesson.sourceId]) {
      const stored = pages.find((each) => each.sourceId === sourceId);
      expect(stored?.title).toBe("此处省略疑似密钥");
      expect(stored?.provenance.summary).toBe("此处省略疑似密钥");
      expect(JSON.stringify(stored)).not.toContain("ghp_");
    }
    // A plain title and summary, with a commit id in them, stay as they are.
    const plain = await written(
      wiki.writePage(
        person,
        page(book.id, {
          key: "plain",
          title: "总览",
          summary: `对应提交 ${COMMIT}`,
        }),
      ),
    );
    expect(
      (await wiki.listPages(person, book.id)).find(
        (each) => each.sourceId === plain.sourceId,
      ),
    ).toMatchObject({
      title: "总览",
      provenance: { summary: `对应提交 ${COMMIT}` },
    });
  });

  test("writePage replaces a page it wrote, against the revision it read", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const first = await written(wiki.writePage(person, page(book.id)));
    const second = await written(
      wiki.writePage(
        person,
        page(book.id, {
          body: "第二版",
          replaceSourceId: first.sourceId,
          expectRevision: 1,
        }),
      ),
    );
    expect(second).toEqual({
      kind: "written",
      sourceId: first.sourceId,
      revision: 2,
    });
    await expect(
      wiki.writePage(
        person,
        page(book.id, {
          body: "过期的一版",
          replaceSourceId: first.sourceId,
          expectRevision: 1,
        }),
      ),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
    const source = await asPerson(() =>
      store.getSource(person, book.id, first.sourceId),
    );
    expect(source.content).toBe("第二版");
  });

  test("writePage writes a page a person deleted as a new page", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const first = await written(wiki.writePage(person, page(book.id)));
    await asPerson(() => store.removeSource(person, book.id, first.sourceId));
    const again = await written(
      wiki.writePage(
        person,
        page(book.id, { replaceSourceId: first.sourceId, expectRevision: 1 }),
      ),
    );
    expect(again.sourceId).not.toBe(first.sourceId);
    expect(again.revision).toBe(1);
  });

  test("writePage refuses an empty, oversized, keyless or non-book page", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const refused = async (input: Parameters<typeof wiki.writePage>[1]) =>
      expect((await wiki.writePage(person, input)).kind).toBe("refused");
    await refused(page(book.id, { body: "  \n " }));
    await refused(page(book.id, { body: "字".repeat(65_537) }));
    await refused(page(book.id, { key: null }));
    await refused(page(book.id, { title: " \n" }));
    await refused(page(book.id, { role: "notes" as unknown as "wiki" }));
    const ordinary = await notebook({ projectId: null, projectWiki: null });
    await refused(page(ordinary));
    expect(await wiki.listPages(person, book.id)).toEqual([]);
  });

  test("writePage refuses the 61st wiki page and the 201st lesson", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const fill = (role: "wiki" | "lesson", directoryId: string, n: number) =>
      asPerson(() =>
        database.insert(knowledgeSources).values(
          Array.from({ length: n }, () => ({
            id: randomUUID(),
            tenantId: person,
            ownerUserId: person,
            notebookId: book.id,
            directoryId,
            title: "页",
            kind: "markdown",
            rawContent: "内容",
            content: "内容",
            digest: "a".repeat(64),
            status: "ready",
            provenance: {
              ...wikiProvenance,
              role,
              key: role === "wiki" ? randomUUID() : null,
            },
          })),
        ),
      );
    await fill("wiki", book.wikiDirId, PROJECT_WIKI_MAX_PAGES - 1);
    await written(wiki.writePage(person, page(book.id)));
    // Said as the cap, so a round knows to drop the page from its plan.
    expect(await wiki.writePage(person, page(book.id))).toMatchObject({
      kind: "refused",
      full: true,
    });
    await fill("lesson", book.lessonDirId, PROJECT_WIKI_MAX_LESSONS - 1);
    const lesson = page(book.id, { role: "lesson", key: null, title: "坑" });
    const noted = await written(wiki.writePage(person, lesson));
    const lessonSource = await asPerson(() =>
      store.getSource(person, book.id, noted.sourceId),
    );
    expect(lessonSource.directoryId).toBe(book.lessonDirId);
    expect(lessonSource.provenance?.key).toBeNull();
    expect(await wiki.writePage(person, lesson)).toMatchObject({
      kind: "refused",
    });
    // A rewrite of an existing page is not a new one: the cap does not stop it.
    await written(
      wiki.writePage(
        person,
        page(book.id, {
          replaceSourceId: noted.sourceId,
          role: "lesson",
          key: null,
        }),
      ),
    );
    // A person's own lesson in the 经验 directory counts against the same cap.
    await expect(
      asPerson(() =>
        store.addSource(person, book.id, {
          title: "人记的",
          content: "x",
          directoryId: book.lessonDirId,
        }),
      ),
    ).rejects.toBeInstanceOf(KnowledgeRefusedError);
    // The 说明书 directory is not a lessons directory: a person's note there is not counted.
    await asPerson(() =>
      store.addSource(person, book.id, {
        title: "人记的",
        content: "x",
        directoryId: book.wikiDirId,
      }),
    );
  });

  test("writePage keeps a person's edit", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const first = await written(wiki.writePage(person, page(book.id)));
    await asPerson(() =>
      store.updateSource(person, book.id, first.sourceId, {
        revision: 1,
        content: "人写的版本",
      }),
    );
    const cites = ["src/b.ts:3-4", "src/c.ts"];
    // No diff to go by (planned again, a local folder): kept, and not marked.
    const answer = await wiki.writePage(
      person,
      page(book.id, {
        body: "员工的新版",
        cites,
        replaceSourceId: first.sourceId,
        expectRevision: 2,
      }),
    );
    expect(answer).toEqual({
      kind: "kept_person_edit",
      sourceId: first.sourceId,
    });
    const kept = await asPerson(() =>
      store.getSource(person, book.id, first.sourceId),
    );
    expect(kept.content).toBe("人写的版本");
    expect(kept.revision).toBe(2);
    expect(kept.provenance).toMatchObject({
      editedByPerson: true,
      stale: false,
      staleFiles: [],
    });
    // With the files the commit diff says changed: marked for those, never for every cite.
    expect(
      await wiki.writePage(
        person,
        page(book.id, {
          body: "员工的新版",
          cites,
          staleFiles: ["src/c.ts"],
          replaceSourceId: first.sourceId,
          expectRevision: 2,
        }),
      ),
    ).toEqual({ kind: "kept_person_edit", sourceId: first.sourceId });
    const source = await asPerson(() =>
      store.getSource(person, book.id, first.sourceId),
    );
    expect(source.content).toBe("人写的版本");
    expect(source.revision).toBe(2);
    expect(source.provenance).toMatchObject({
      editedByPerson: true,
      stale: true,
      staleFiles: ["src/c.ts"],
    });
  });

  test("a person's save during a rewrite wins", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const first = await written(wiki.writePage(person, page(book.id)));
    const [read] = await wiki.listPages(person, book.id);
    expect(read?.revision).toBe(1);
    await asPerson(() =>
      store.updateSource(person, book.id, first.sourceId, {
        revision: 1,
        content: "人刚存的",
      }),
    );
    const answer = await wiki.writePage(
      person,
      page(book.id, {
        body: "员工按修订 1 改的",
        replaceSourceId: first.sourceId,
        expectRevision: 1,
      }),
    );
    expect(answer.kind).toBe("kept_person_edit");
    const source = await asPerson(() =>
      store.getSource(person, book.id, first.sourceId),
    );
    expect(source.content).toBe("人刚存的");
  });

  test("writePage appends after a person's lesson when asked to", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const mine = await asPerson(() =>
      store.addSource(person, book.id, {
        title: "跑测试",
        content: "先起本地数据库。",
        kind: "markdown",
        directoryId: book.lessonDirId,
      }),
    );
    const lesson = (extra: Partial<Parameters<typeof wiki.writePage>[1]>) =>
      page(book.id, {
        role: "lesson",
        key: null,
        title: "跑测试",
        replaceSourceId: mine.id,
        expectRevision: 1,
        onPersonEdit: "append",
        ...extra,
      });
    const appended = await written(
      wiki.writePage(
        person,
        lesson({
          body: "还要先跑迁移。",
          cites: ["server/scripts/migrate.ts"],
        }),
      ),
    );
    expect(appended).toEqual({
      kind: "written",
      sourceId: mine.id,
      revision: 2,
    });
    const source = await asPerson(() =>
      store.getSource(person, book.id, mine.id),
    );
    expect(source.content).toBe("先起本地数据库。\n\n---\n还要先跑迁移。");
    expect(source.provenance).toMatchObject({
      role: "lesson",
      editedByPerson: true,
      cites: ["server/scripts/migrate.ts"],
    });
    expect(
      await wiki.writePage(
        person,
        lesson({ body: "字".repeat(65_530), expectRevision: 2 }),
      ),
    ).toMatchObject({ kind: "refused" });
    await expect(
      wiki.writePage(person, lesson({ body: "旧修订", expectRevision: 1 })),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
  });

  test("writes are audited without the body", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const body = `独一无二的正文 ${randomUUID()}`;
    const result = await written(
      wiki.writePage(
        person,
        page(book.id, { body, runId: "run-1", jobId: "job-1" }),
      ),
    );
    const rows = await asPerson(() =>
      database
        .select({
          payload: auditEvents.payload,
          actorUserId: auditEvents.actorUserId,
          targetId: auditEvents.targetId,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "knowledge.project_wiki_page_written"),
            eq(auditEvents.targetId, result.sourceId),
          ),
        ),
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.actorUserId).toBe(person);
    expect(row?.payload).toMatchObject({
      notebookId: book.id,
      sourceId: result.sourceId,
      role: "wiki",
      agentId: bot,
      jobId: "job-1",
      runId: "run-1",
    });
    const payload = (row?.payload ?? {}) as Record<string, unknown>;
    expect(payload.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof payload.chars).toBe("number");
    expect(JSON.stringify(row?.payload)).not.toContain("独一无二");
  });

  test("noteLesson refuses without a book, and a title or body out of bounds", async () => {
    const bare = await project({
      url: `https://git.example.test/${randomUUID()}.git`,
    });
    const lesson = (
      projectId: string,
      extra: { title?: string; body?: string } = {},
    ) =>
      wiki.noteLesson(person, {
        projectId,
        title: "跑测试前先起数据库",
        body: "先起数据库。",
        agentId: bot,
        ...extra,
      });
    expect(await lesson(bare)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("还没有项目说明书"),
    });
    const withBook = await project({
      url: `https://git.example.test/${randomUUID()}.git`,
    });
    const notebook = await wiki.ensureNotebook(
      person,
      await projectOf(person, withBook),
    );
    for (const extra of [
      { title: " " },
      { title: "字".repeat(121) },
      { body: "\n" },
      { body: "字".repeat(4001) },
    ])
      expect(await lesson(withBook, extra)).toMatchObject({ kind: "refused" });
    expect(await wiki.listPages(person, notebook.id)).toEqual([]);
    // At the bounds it is noted.
    expect(
      await lesson(withBook, {
        title: "字".repeat(120),
        body: "字".repeat(4000),
      }),
    ).toMatchObject({ kind: "added" });
  });

  test("noteLesson notes again after one conflict, and refuses after a second", async () => {
    const own = createProjectWikiStore(database);
    const id = await project({
      url: `https://git.example.test/${randomUUID()}.git`,
    });
    await own.ensureNotebook(person, await projectOf(person, id));
    const writePage = own.writePage;
    let conflicts = 1;
    let tries = 0;
    own.writePage = async (...args) => {
      tries += 1;
      if (conflicts-- > 0) throw new KnowledgeConflictError();
      return writePage(...args);
    };
    const note = () =>
      own.noteLesson(person, {
        projectId: id,
        title: "跑测试前先起数据库",
        body: "先起数据库。",
        agentId: bot,
      });
    expect(await note()).toMatchObject({ kind: "added" });
    expect(tries).toBe(2);
    conflicts = 2;
    tries = 0;
    expect(await note()).toEqual({
      kind: "refused",
      reason: "这条经验刚被改过，没有记下，请稍后再记。",
    });
    expect(tries).toBe(2);
  });

  test("markStale and setBook", async () => {
    const book = await wiki.ensureNotebook(
      person,
      await projectOf(person, await project()),
    );
    const first = await written(wiki.writePage(person, page(book.id)));
    await wiki.markStale(person, book.id, first.sourceId, ["src/x.ts"]);
    await wiki.markStale(person, book.id, first.sourceId, [
      "src/y.ts",
      "src/x.ts",
    ]);
    const [read] = await wiki.listPages(person, book.id);
    expect(read?.provenance).toMatchObject({
      stale: true,
      staleFiles: ["src/x.ts", "src/y.ts"],
      editedByPerson: false,
    });
    expect(read?.revision).toBe(1);
    await wiki.setBook(person, book.id, { commit: COMMIT, state: "ready" });
    expect(
      (await wiki.notebookFor(person, book.projectId ?? ""))?.book,
    ).toEqual({
      ...book.book,
      commit: COMMIT,
      state: "ready",
    });
  });

  test("project removal keeps the book; same person re-adding the repo reattaches", async () => {
    const url = `https://git.example.test/${suite}/site.git`;
    const deviceId = await machine();
    const first = await addGitProject(person, deviceId, url);
    expect(await wiki.notebookFor(person, first.id)).toBeNull();
    const book = await wiki.ensureNotebook(person, first);
    const pageWritten = await written(wiki.writePage(person, page(book.id)));
    const lesson = await written(
      wiki.writePage(person, page(book.id, { role: "lesson", key: null })),
    );

    expect(await projects.remove(person, first.id)).toBe(true);
    const [kept] = await asPerson(() =>
      database
        .select({
          projectId: knowledgeNotebooks.projectId,
          projectWiki: knowledgeNotebooks.projectWiki,
          deletedAt: knowledgeNotebooks.deletedAt,
        })
        .from(knowledgeNotebooks)
        .where(eq(knowledgeNotebooks.id, book.id)),
    );
    expect(kept?.projectId).toBeNull();
    expect(kept?.deletedAt).toBeNull();
    expect(kept?.projectWiki).toMatchObject({ repoUrl: url });

    // Somebody else adding the same address gets nothing of the person's.
    const theirs = await addGitProject(other, await machine(other), url);
    expect(await wiki.notebookFor(other, theirs.id)).toBeNull();

    // The same person adding the same address again gets the book back, pages and lessons in it.
    const second = await addGitProject(person, deviceId, url);
    const back = await wiki.notebookFor(person, second.id);
    expect(back?.id).toBe(book.id);
    expect(back?.wikiDirId).toBe(book.wikiDirId);
    const pages = await wiki.listPages(person, book.id);
    expect(pages.map((p) => p.sourceId).sort()).toEqual(
      [pageWritten.sourceId, lesson.sourceId].sort(),
    );

    // Removing the machine removes its projects; the book stays and comes back again.
    await asPerson(() =>
      database
        .delete(registeredDevices)
        .where(eq(registeredDevices.id, deviceId)),
    );
    const [afterDevice] = await asPerson(() =>
      database
        .select({
          projectId: knowledgeNotebooks.projectId,
          deletedAt: knowledgeNotebooks.deletedAt,
        })
        .from(knowledgeNotebooks)
        .where(eq(knowledgeNotebooks.id, book.id)),
    );
    expect(afterDevice).toEqual({ projectId: null, deletedAt: null });
    const third = await addGitProject(person, await machine(), url);
    expect((await wiki.notebookFor(person, third.id))?.id).toBe(book.id);
    expect((await wiki.ensureNotebook(person, third)).id).toBe(book.id);
  });

  test("a hook failure does not fail creating the project", async () => {
    const deviceId = await machine();
    const routes = createProjectRoutes(projects, actorOf(person), undefined, {
      onCreated: async () => {
        throw new Error("hook broke");
      },
    });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const response = await routes.request(
        new Request("http://xiongbao.test/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            deviceId,
            name: "site",
            description: "",
            source: {
              kind: "git",
              url: "https://git.example.test/hook.git",
              branch: "main",
            },
          }),
        }),
      );
      expect(response.status).toBe(201);
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);
  });

  test("soft-deleting the book frees the project", async () => {
    const projectId = await project();
    const site = await projectOf(person, projectId);
    const book = await wiki.ensureNotebook(person, site);
    await asPerson(() => store.deleteNotebook(person, book.id));
    expect(await wiki.notebookFor(person, projectId)).toBeNull();
    // A deleted book is not reattached either.
    expect(await wiki.reattach(person, site)).toBeNull();
    const fresh = await wiki.ensureNotebook(person, site);
    expect(fresh.id).not.toBe(book.id);
    expect(await wiki.listPages(person, fresh.id)).toEqual([]);
  });
});
