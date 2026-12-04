import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  knowledgeDirectories,
  knowledgeNotebooks,
  knowledgeSources,
  projectWikiJobs,
  registeredDevices,
  resourceProjects,
  users,
} from "../src/db/schema";
import { createKnowledgeStore } from "../src/knowledge/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Project wiki foundations: a notebook may be one project's wiki book, jobs are the owner's alone,
 * and a page or lesson carries a provenance a person's edit marks as theirs.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createKnowledgeStore(database);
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

async function project(): Promise<string> {
  const id = randomUUID();
  await asPerson(async () => {
    const [device] = await database
      .insert(registeredDevices)
      .values({
        tenantId: person,
        deviceId: randomUUID(),
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      })
      .returning({ id: registeredDevices.id });
    if (!device) throw new Error("no device");
    await database.insert(resourceProjects).values({
      id,
      tenantId: person,
      deviceId: device.id,
      scope: "public",
      name: "后端",
      source: {
        kind: "git",
        url: "https://git.example.test/a.git",
        branch: "main",
        rootRef: null,
        writable: true,
        syncedAt: null,
        commit: null,
      },
    });
  });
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
