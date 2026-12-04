import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  PROJECT_WIKI_DIRECTORY,
  PROJECT_WIKI_MAX_LESSONS,
  PROJECT_WIKI_MAX_PAGES,
  type ProjectWikiBook,
  type ProjectWikiProvenance,
  type ProjectWikiRole,
  parseProvenance,
  projectWikiTitle,
} from "../../../shared/project-wiki";
import { COMMIT_PATTERN } from "../../../shared/projects";
import { type AuditEventInput, commitOwnerAssembly } from "../audit";
import type { Database } from "../db/client";
import { resourceProjects } from "../db/schema";
import {
  knowledgeDirectories,
  knowledgeNotebooks,
  knowledgeSources,
} from "../db/schema/knowledge-foundations";
import {
  inActorTenant,
  KNOWLEDGE_SOURCE_MAX_CHARS,
  KnowledgeConflictError,
  KnowledgeNotFoundError,
  KnowledgeRefusedError,
  lockedProjectWikiCount,
} from "../knowledge/store";
import type { Project } from "../projects/store";
import type { WikiIndexEntry } from "./index-section";
import {
  capQuotes,
  isRepoRelativePath,
  normalizeCites,
  oneLine,
  oneLineSummary,
  scrubSecrets,
} from "./sanitize";

/**
 * 项目说明书的本子和它的直写路径（规格 §5.1、§5.5、§5.6）。
 *
 * 一个项目至多一本，书在项目主人自己的知识库里，带「说明书」「经验」两个目录。员工写页走这里，不走
 * `knowledgeStore.updateSource`：那条路是人的保存，会把页标成「人改过」。这里写之前先清理（引用截到
 * 20 行、疑似密钥整段删掉），人改过的页不覆盖，每次写入记一行审计（不放正文）。
 *
 * 每个方法第一个参数是项目主人，在他自己的帧里跑：从没有帧（后台任务）或同一个人的帧（请求）进来都行，
 * 已经在别人帧里的调用一律拒绝。
 *
 * 项目删了（或设备移除、级联删了项目），书留下，只是不再关联；同一个人以后再添加同一个 Git 仓库地址的
 * 项目，`reattach` 把这本接回去。软删了的书不接回。
 */

export type WikiNotebook = {
  id: string;
  projectId: string | null;
  book: ProjectWikiBook;
  wikiDirId: string;
  lessonDirId: string;
};

export type WikiPage = {
  sourceId: string;
  title: string;
  revision: number;
  /** 说明书页的页键，经验为 null（取自出处）。 */
  key: string | null;
  provenance: ProjectWikiProvenance;
  chars: number;
};

export type WritePageInput = {
  notebookId: string;
  role: ProjectWikiRole;
  /** 说明书页必须有，经验一律存成 null。 */
  key: string | null;
  title: string;
  body: string;
  summary: string;
  cites: string[];
  commit: string | null;
  importance: number;
  /** 生成时跳过没读的路径，页末尾列出来。 */
  unread?: string[];
  replaceSourceId?: string;
  expectRevision?: number;
  /**
   * 要改的页人改过时怎么办：`keep`（默认）不写、标可能过时；`append` 把新内容接在人写的后面
   * （记经验时用）。
   */
  onPersonEdit?: "keep" | "append";
  agentId: string;
  runId?: string;
  jobId?: string;
};

export type WritePageResult =
  | { kind: "written"; sourceId: string; revision: number }
  /** 人改过或刚被人改，不覆盖，已标可能过时。 */
  | { kind: "kept_person_edit"; sourceId: string }
  /** 超页数、超长、空，或者不是说明书的本子。 */
  | { kind: "refused"; reason: string };

export type ProjectWikiStore = {
  notebookFor: (
    personId: string,
    projectId: string,
  ) => Promise<WikiNotebook | null>;
  /** 没有就建；有同一仓库地址的无主书就接回。 */
  ensureNotebook: (personId: string, project: Project) => Promise<WikiNotebook>;
  /** 只接回，不新建；只有 Git 项目按地址精确匹配。 */
  reattach: (
    personId: string,
    project: Project,
  ) => Promise<WikiNotebook | null>;
  /** 书里的说明书页和经验（不含人另放的普通资料）。 */
  listPages: (personId: string, notebookId: string) => Promise<WikiPage[]>;
  /** 项目说明书的目录：书里的说明书页（不含经验）；项目没有书为 null。 */
  index: (
    personId: string,
    projectId: string,
  ) => Promise<WikiIndexEntry[] | null>;
  /** 书里的一页说明书或一条经验，按 `sourceId` 或完整标题找；没有为 null。 */
  readPage: (
    personId: string,
    notebookId: string,
    page: string,
  ) => Promise<(WikiPage & { content: string }) | null>;
  writePage: (
    personId: string,
    input: WritePageInput,
  ) => Promise<WritePageResult>;
  markStale: (
    personId: string,
    notebookId: string,
    sourceId: string,
    files: string[],
  ) => Promise<void>;
  setBook: (
    personId: string,
    notebookId: string,
    patch: Partial<ProjectWikiBook>,
  ) => Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX_CHARS = 120;
const KEY_MAX_CHARS = 200;
const MAX_UNREAD = 100;
const chars = (value: string) => [...value].length;
const wellFormed = (value: string) =>
  Buffer.from(value, "utf8").toString("utf8") === value;
const digestOf = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** 没读的路径：只留仓库里的相对路径，去重，最多 100 条。 */
function unreadPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const kept: string[] = [];
  for (const path of value)
    if (
      typeof path === "string" &&
      isRepoRelativePath(path) &&
      !kept.includes(path) &&
      kept.length < MAX_UNREAD
    )
      kept.push(path);
  return kept;
}

const importanceOf = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(5, Math.max(1, Math.round(value)))
    : 3;

/** 书级信息的 jsonb，按说明书写的样子读；不是这个样子就不算说明书。 */
function parseBook(value: unknown): ProjectWikiBook | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.projectName !== "string") return null;
  return {
    repoUrl: typeof v.repoUrl === "string" ? v.repoUrl : null,
    projectName: v.projectName,
    commit: typeof v.commit === "string" ? v.commit : null,
    state: v.state === "ready" ? "ready" : "incomplete",
  };
}

/** 数据库拒绝时违反的约束名（Drizzle 把它包在 `cause` 里）。 */
function constraintOf(error: unknown): string | undefined {
  const cause = (error as { cause?: { constraint?: unknown } } | null)?.cause;
  return typeof cause?.constraint === "string" ? cause.constraint : undefined;
}

const refused = (reason: string): WritePageResult => ({
  kind: "refused",
  reason,
});

export function createProjectWikiStore(database: Database): ProjectWikiStore {
  const audit = (
    personId: string,
    eventType: AuditEventInput["eventType"],
    targetType: string,
    targetId: string,
    payload: Record<string, unknown>,
  ): AuditEventInput => ({
    eventType,
    targetType,
    targetId,
    actorUserId: personId,
    payload,
  });

  /** 本人的、没删的一本知识库，或 null。 */
  async function liveNotebook(personId: string, notebookId: string) {
    if (!UUID.test(notebookId)) return null;
    const [row] = await database
      .select({
        id: knowledgeNotebooks.id,
        projectId: knowledgeNotebooks.projectId,
        projectWiki: knowledgeNotebooks.projectWiki,
      })
      .from(knowledgeNotebooks)
      .where(
        and(
          eq(knowledgeNotebooks.id, notebookId),
          eq(knowledgeNotebooks.tenantId, personId),
          eq(knowledgeNotebooks.ownerUserId, personId),
          isNull(knowledgeNotebooks.deletedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** 书的两个顶层目录；缺了就补上（建书时两个一起建，缺只可能是别的写入方留下的）。 */
  async function directoriesOf(personId: string, notebookId: string) {
    const rows = await database
      .select({
        id: knowledgeDirectories.id,
        title: knowledgeDirectories.title,
      })
      .from(knowledgeDirectories)
      .where(
        and(
          eq(knowledgeDirectories.notebookId, notebookId),
          eq(knowledgeDirectories.tenantId, personId),
          eq(knowledgeDirectories.ownerUserId, personId),
          isNull(knowledgeDirectories.parentId),
          inArray(knowledgeDirectories.title, [
            PROJECT_WIKI_DIRECTORY.wiki,
            PROJECT_WIKI_DIRECTORY.lesson,
          ]),
        ),
      )
      .orderBy(asc(knowledgeDirectories.id));
    const idOf = async (title: string) => {
      const found = rows.find((row) => row.title === title);
      if (found) return found.id;
      const id = randomUUID();
      await database.insert(knowledgeDirectories).values({
        id,
        tenantId: personId,
        ownerUserId: personId,
        notebookId,
        title,
      });
      return id;
    };
    return {
      wikiDirId: await idOf(PROJECT_WIKI_DIRECTORY.wiki),
      lessonDirId: await idOf(PROJECT_WIKI_DIRECTORY.lesson),
    };
  }

  async function wikiNotebook(
    personId: string,
    row: { id: string; projectId: string | null; projectWiki: unknown },
  ): Promise<WikiNotebook | null> {
    const book = parseBook(row.projectWiki);
    if (!book) return null;
    return {
      id: row.id,
      projectId: row.projectId,
      book,
      ...(await directoriesOf(personId, row.id)),
    };
  }

  async function bookOfProject(personId: string, projectId: string) {
    if (!UUID.test(projectId)) return null;
    const [row] = await database
      .select({
        id: knowledgeNotebooks.id,
        projectId: knowledgeNotebooks.projectId,
        projectWiki: knowledgeNotebooks.projectWiki,
      })
      .from(knowledgeNotebooks)
      .where(
        and(
          eq(knowledgeNotebooks.projectId, projectId),
          eq(knowledgeNotebooks.tenantId, personId),
          eq(knowledgeNotebooks.ownerUserId, personId),
          isNull(knowledgeNotebooks.deletedAt),
        ),
      )
      .limit(1);
    return row ? await wikiNotebook(personId, row) : null;
  }

  /** 项目是这个人自己的：外键检查不看行安全，所以先自己问一遍。 */
  async function assertOwnProject(personId: string, projectId: string) {
    const [row] = UUID.test(projectId)
      ? await database
          .select({ id: resourceProjects.id })
          .from(resourceProjects)
          .where(
            and(
              eq(resourceProjects.id, projectId),
              eq(resourceProjects.tenantId, personId),
            ),
          )
          .limit(1)
      : [];
    if (!row) throw new KnowledgeNotFoundError("找不到这个项目。");
  }

  async function reattachIn(
    personId: string,
    project: Project,
  ): Promise<WikiNotebook | null> {
    const existing = await bookOfProject(personId, project.id);
    if (existing) return existing;
    if (project.source.kind !== "git") return null;
    const [orphan] = await database
      .select({
        id: knowledgeNotebooks.id,
        revision: knowledgeNotebooks.revision,
      })
      .from(knowledgeNotebooks)
      .where(
        and(
          eq(knowledgeNotebooks.tenantId, personId),
          eq(knowledgeNotebooks.ownerUserId, personId),
          isNull(knowledgeNotebooks.projectId),
          isNull(knowledgeNotebooks.deletedAt),
          sql`${knowledgeNotebooks.projectWiki} ->> 'repoUrl' = ${project.source.url}`,
        ),
      )
      .orderBy(desc(knowledgeNotebooks.updatedAt))
      .limit(1);
    if (!orphan) return null;
    await assertOwnProject(personId, project.id);
    try {
      await commitOwnerAssembly(
        database,
        audit(
          personId,
          "knowledge.notebook_updated",
          "knowledge_notebook",
          orphan.id,
          {
            notebookId: orphan.id,
            projectId: project.id,
            reattached: true,
            revision: orphan.revision + 1,
          },
        ),
        async (tx) => {
          const [row] = await tx
            .update(knowledgeNotebooks)
            .set({
              projectId: project.id,
              projectWiki: sql`${knowledgeNotebooks.projectWiki} || ${JSON.stringify({ projectName: project.name })}::text::jsonb`,
              revision: sql`${knowledgeNotebooks.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(knowledgeNotebooks.id, orphan.id),
                eq(knowledgeNotebooks.tenantId, personId),
                eq(knowledgeNotebooks.ownerUserId, personId),
                isNull(knowledgeNotebooks.projectId),
                isNull(knowledgeNotebooks.deletedAt),
              ),
            )
            .returning({ id: knowledgeNotebooks.id });
          return { value: undefined, changed: Boolean(row) };
        },
      );
    } catch (error) {
      // The project got a book of its own meanwhile: that one stands.
      if (constraintOf(error) !== "knowledge_notebooks_project_id_key")
        throw error;
    }
    return bookOfProject(personId, project.id);
  }

  type Current = {
    id: string;
    content: string;
    revision: number;
    provenance: ProjectWikiProvenance | null;
  };

  async function sourceIn(
    personId: string,
    notebookId: string,
    sourceId: string,
  ): Promise<Current | null> {
    if (!UUID.test(sourceId)) return null;
    const [row] = await database
      .select({
        id: knowledgeSources.id,
        content: knowledgeSources.content,
        revision: knowledgeSources.revision,
        provenance: knowledgeSources.provenance,
      })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.id, sourceId),
          eq(knowledgeSources.notebookId, notebookId),
          eq(knowledgeSources.tenantId, personId),
          eq(knowledgeSources.ownerUserId, personId),
        ),
      )
      .limit(1);
    return row ? { ...row, provenance: parseProvenance(row.provenance) } : null;
  }

  const sourceWhere = (personId: string, notebookId: string, id: string) =>
    and(
      eq(knowledgeSources.id, id),
      eq(knowledgeSources.notebookId, notebookId),
      eq(knowledgeSources.tenantId, personId),
      eq(knowledgeSources.ownerUserId, personId),
    );

  const touchNotebook = (
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    notebookId: string,
  ) =>
    tx
      .update(knowledgeNotebooks)
      .set({ updatedAt: new Date() })
      .where(eq(knowledgeNotebooks.id, notebookId));

  /** 书里的说明书页和经验，按标题排。 */
  async function pagesOf(
    personId: string,
    notebookId: string,
  ): Promise<WikiPage[]> {
    const rows = await database
      .select({
        sourceId: knowledgeSources.id,
        title: knowledgeSources.title,
        revision: knowledgeSources.revision,
        provenance: knowledgeSources.provenance,
        chars: sql<number>`char_length(${knowledgeSources.content})`.mapWith(
          Number,
        ),
      })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.notebookId, notebookId),
          eq(knowledgeSources.tenantId, personId),
          eq(knowledgeSources.ownerUserId, personId),
          sql`${knowledgeSources.provenance} ->> 'role' IN ('wiki', 'lesson')`,
        ),
      )
      .orderBy(asc(knowledgeSources.title), asc(knowledgeSources.id));
    const pages: WikiPage[] = [];
    for (const row of rows) {
      const provenance = parseProvenance(row.provenance);
      if (provenance) pages.push({ ...row, key: provenance.key, provenance });
    }
    return pages;
  }

  async function markStaleIn(
    personId: string,
    notebookId: string,
    sourceId: string,
    files: unknown,
  ) {
    const current = await sourceIn(personId, notebookId, sourceId);
    if (!current?.provenance) return;
    const staleFiles = normalizeCites([
      ...current.provenance.staleFiles,
      ...normalizeCites(files),
    ]);
    // Only the two keys: a person's save racing this keeps its own `editedByPerson`.
    await database
      .update(knowledgeSources)
      .set({
        provenance: sql`jsonb_set(jsonb_set(${knowledgeSources.provenance}, '{stale}', 'true'::jsonb), '{staleFiles}', ${JSON.stringify(staleFiles)}::text::jsonb)`,
      })
      .where(sourceWhere(personId, notebookId, sourceId));
  }

  return {
    notebookFor: (personId, projectId) =>
      inActorTenant(personId, () => bookOfProject(personId, projectId)),

    ensureNotebook: (personId, project) =>
      inActorTenant(personId, async () => {
        const existing = await reattachIn(personId, project);
        if (existing) return existing;
        await assertOwnProject(personId, project.id);
        const id = randomUUID();
        const title = [...projectWikiTitle(project.name)]
          .slice(0, TITLE_MAX_CHARS)
          .join("");
        const book: ProjectWikiBook = {
          repoUrl: project.source.kind === "git" ? project.source.url : null,
          projectName: project.name,
          commit: null,
          state: "incomplete",
        };
        const directories = {
          wikiDirId: randomUUID(),
          lessonDirId: randomUUID(),
        };
        try {
          await commitOwnerAssembly(
            database,
            audit(
              personId,
              "knowledge.notebook_created",
              "knowledge_notebook",
              id,
              { notebookId: id, title, revision: 1, projectId: project.id },
            ),
            async (tx) => {
              await tx.insert(knowledgeNotebooks).values({
                id,
                tenantId: personId,
                ownerUserId: personId,
                title,
                projectId: project.id,
                projectWiki: book,
              });
              await tx.insert(knowledgeDirectories).values([
                {
                  id: directories.wikiDirId,
                  tenantId: personId,
                  ownerUserId: personId,
                  notebookId: id,
                  title: PROJECT_WIKI_DIRECTORY.wiki,
                },
                {
                  id: directories.lessonDirId,
                  tenantId: personId,
                  ownerUserId: personId,
                  notebookId: id,
                  title: PROJECT_WIKI_DIRECTORY.lesson,
                },
              ]);
              return { value: undefined, changed: true };
            },
          );
        } catch (error) {
          // Two at once for the same project: the one that got there first is the book.
          if (constraintOf(error) === "knowledge_notebooks_project_id_key") {
            const raced = await bookOfProject(personId, project.id);
            if (raced) return raced;
          }
          throw error;
        }
        return { id, projectId: project.id, book, ...directories };
      }),

    reattach: (personId, project) =>
      inActorTenant(personId, () => reattachIn(personId, project)),

    listPages: (personId, notebookId) =>
      inActorTenant(personId, async () => {
        const notebook = await liveNotebook(personId, notebookId);
        if (!notebook || !parseBook(notebook.projectWiki))
          throw new KnowledgeNotFoundError();
        return pagesOf(personId, notebookId);
      }),

    index: (personId, projectId) =>
      inActorTenant(personId, async () => {
        const book = await bookOfProject(personId, projectId);
        if (!book) return null;
        return (await pagesOf(personId, book.id))
          .filter((page) => page.provenance.role === "wiki")
          .map((page) => ({
            title: page.title,
            summary: page.provenance.summary,
            importance: page.provenance.importance,
            stale: page.provenance.stale,
          }));
      }),

    readPage: (personId, notebookId, page) =>
      inActorTenant(personId, async () => {
        const notebook = await liveNotebook(personId, notebookId);
        if (!notebook || !parseBook(notebook.projectWiki)) return null;
        const wanted = page.trim();
        if (!wanted) return null;
        const [row] = await database
          .select({
            sourceId: knowledgeSources.id,
            title: knowledgeSources.title,
            revision: knowledgeSources.revision,
            provenance: knowledgeSources.provenance,
            content: knowledgeSources.content,
          })
          .from(knowledgeSources)
          .where(
            and(
              UUID.test(wanted)
                ? eq(knowledgeSources.id, wanted)
                : eq(knowledgeSources.title, wanted),
              eq(knowledgeSources.notebookId, notebookId),
              eq(knowledgeSources.tenantId, personId),
              eq(knowledgeSources.ownerUserId, personId),
              sql`${knowledgeSources.provenance} ->> 'role' IN ('wiki', 'lesson')`,
            ),
          )
          // Two pages of one title: the wiki page before a lesson, then always the same one.
          .orderBy(
            sql`${knowledgeSources.provenance} ->> 'role' DESC`,
            asc(knowledgeSources.id),
          )
          .limit(1);
        const provenance = row ? parseProvenance(row.provenance) : null;
        if (!row || !provenance) return null;
        return {
          ...row,
          key: provenance.key,
          provenance,
          chars: [...row.content].length,
        };
      }),

    writePage: (personId, input) =>
      inActorTenant(personId, async (): Promise<WritePageResult> => {
        const notebook = await liveNotebook(personId, input.notebookId);
        if (!notebook) throw new KnowledgeNotFoundError();
        if (!parseBook(notebook.projectWiki))
          return refused("这本知识库不是项目说明书。");
        const role = input.role;
        if (role !== "wiki" && role !== "lesson")
          return refused("只能写说明书页或经验。");
        if (typeof input.agentId !== "string" || !input.agentId)
          return refused("没有写这一页的员工。");
        const key =
          role === "wiki"
            ? typeof input.key === "string"
              ? input.key.trim()
              : ""
            : null;
        if (key !== null && (key === "" || chars(key) > KEY_MAX_CHARS))
          return refused("说明书页要有页键（最多 200 个字符）。");
        const title =
          typeof input.title === "string"
            ? oneLine(input.title, TITLE_MAX_CHARS)
            : "";
        if (!title) return refused("这一页没有标题。");
        if (typeof input.body !== "string") return refused("这一页没有正文。");
        let body = scrubSecrets(capQuotes(input.body)).body;
        if (body.trim() === "") return refused("这一页没有正文。");
        const unread = unreadPaths(input.unread);
        if (unread.length > 0)
          body = `${body.trimEnd()}\n\n## 这部分没读\n\n${unread.map((path) => `- ${path}`).join("\n")}`;
        if (body.includes("\u0000") || !wellFormed(body))
          return refused("正文包含无效字符。");
        if (chars(body) > KNOWLEDGE_SOURCE_MAX_CHARS)
          return refused(`一页最多 ${KNOWLEDGE_SOURCE_MAX_CHARS} 个字符。`);
        const provenance: ProjectWikiProvenance = {
          role,
          key,
          summary: oneLineSummary(
            typeof input.summary === "string" ? input.summary : "",
          ),
          cites: normalizeCites(input.cites),
          commit:
            typeof input.commit === "string" &&
            COMMIT_PATTERN.test(input.commit)
              ? input.commit
              : null,
          editedByPerson: false,
          stale: false,
          staleFiles: [],
          importance: importanceOf(input.importance),
          unread,
        };
        const notebookId = notebook.id;
        const written = (
          sourceId: string,
          content: string,
          work: (
            tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
            digest: string,
          ) => Promise<WritePageResult | null>,
        ) => {
          const digest = digestOf(content);
          return commitOwnerAssembly(
            database,
            audit(
              personId,
              "knowledge.project_wiki_page_written",
              "knowledge_source",
              sourceId,
              {
                notebookId,
                sourceId,
                role,
                agentId: input.agentId,
                jobId: input.jobId ?? null,
                runId: input.runId ?? null,
                digest,
                chars: chars(content),
              },
            ),
            async (tx) => {
              const result = await work(tx, digest);
              return { value: result, changed: result?.kind === "written" };
            },
          );
        };

        const insertNew = async (): Promise<WritePageResult> => {
          const { wikiDirId, lessonDirId } = await directoriesOf(
            personId,
            notebookId,
          );
          const id = randomUUID();
          const result = await written(id, body, async (tx, digest) => {
            const cap =
              role === "wiki"
                ? PROJECT_WIKI_MAX_PAGES
                : PROJECT_WIKI_MAX_LESSONS;
            if (
              (await lockedProjectWikiCount(tx, personId, notebookId, role)) >=
              cap
            )
              return refused(
                role === "wiki"
                  ? `一本说明书最多 ${PROJECT_WIKI_MAX_PAGES} 页。`
                  : `经验最多 ${PROJECT_WIKI_MAX_LESSONS} 条。`,
              );
            await tx.insert(knowledgeSources).values({
              id,
              tenantId: personId,
              ownerUserId: personId,
              notebookId,
              directoryId: role === "wiki" ? wikiDirId : lessonDirId,
              title,
              kind: "markdown",
              rawContent: body,
              content: body,
              digest,
              status: "ready",
              provenance,
            });
            await touchNotebook(tx, notebookId);
            return { kind: "written", sourceId: id, revision: 1 };
          });
          if (!result) throw new Error("A new page wrote nothing.");
          return result;
        };

        /** The page a person edited: kept and marked stale, or the new text added after theirs. */
        const personEdited = async (
          current: Current,
        ): Promise<WritePageResult> => {
          if (input.onPersonEdit !== "append") {
            await markStaleIn(
              personId,
              notebookId,
              current.id,
              provenance.cites,
            );
            return { kind: "kept_person_edit", sourceId: current.id };
          }
          const content = `${current.content.trimEnd()}\n\n${body}`;
          if (chars(content) > KNOWLEDGE_SOURCE_MAX_CHARS)
            return refused(
              `接上之后超过一页最多的 ${KNOWLEDGE_SOURCE_MAX_CHARS} 个字符。`,
            );
          const expected = input.expectRevision ?? current.revision;
          const cites = normalizeCites([
            ...(current.provenance?.cites ?? []),
            ...provenance.cites,
          ]);
          const result = await written(
            current.id,
            content,
            async (tx, digest) => {
              const [row] = await tx
                .update(knowledgeSources)
                .set({
                  rawContent: content,
                  content,
                  digest,
                  provenance: sql`jsonb_set(${knowledgeSources.provenance}, '{cites}', ${JSON.stringify(cites)}::text::jsonb)`,
                  revision: sql`${knowledgeSources.revision} + 1`,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    sourceWhere(personId, notebookId, current.id),
                    eq(knowledgeSources.revision, expected),
                  ),
                )
                .returning({ revision: knowledgeSources.revision });
              if (!row) return null;
              await touchNotebook(tx, notebookId);
              return {
                kind: "written",
                sourceId: current.id,
                revision: row.revision,
              };
            },
          );
          if (!result) throw new KnowledgeConflictError();
          return result;
        };

        const current =
          input.replaceSourceId === undefined
            ? null
            : await sourceIn(personId, notebookId, input.replaceSourceId);
        // No page to replace (a person deleted it): write it as a new one.
        if (!current) return insertNew();
        if (current.provenance?.role !== role)
          return refused("要改的不是同一类的页。");
        if (current.provenance.editedByPerson) return personEdited(current);
        const expected = input.expectRevision ?? current.revision;
        const result = await written(current.id, body, async (tx, digest) => {
          const [row] = await tx
            .update(knowledgeSources)
            .set({
              title,
              rawContent: body,
              content: body,
              digest,
              provenance,
              revision: sql`${knowledgeSources.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                sourceWhere(personId, notebookId, current.id),
                eq(knowledgeSources.revision, expected),
                sql`${knowledgeSources.provenance} -> 'editedByPerson' IS DISTINCT FROM 'true'::jsonb`,
              ),
            )
            .returning({ revision: knowledgeSources.revision });
          if (!row) return null;
          await touchNotebook(tx, notebookId);
          return {
            kind: "written",
            sourceId: current.id,
            revision: row.revision,
          };
        });
        if (result) return result;
        // Nothing written: find out why from the page as it is now.
        const now = await sourceIn(personId, notebookId, current.id);
        if (!now) return insertNew();
        if (now.provenance?.editedByPerson) return personEdited(now);
        throw new KnowledgeConflictError();
      }),

    markStale: (personId, notebookId, sourceId, files) =>
      inActorTenant(personId, async () => {
        const notebook = await liveNotebook(personId, notebookId);
        if (!notebook) throw new KnowledgeNotFoundError();
        await markStaleIn(personId, notebookId, sourceId, files);
      }),

    setBook: (personId, notebookId, patch) =>
      inActorTenant(personId, async () => {
        if (!UUID.test(notebookId)) throw new KnowledgeNotFoundError();
        const clean: Partial<ProjectWikiBook> = {};
        if (patch.repoUrl !== undefined) {
          if (patch.repoUrl !== null && typeof patch.repoUrl !== "string")
            throw new KnowledgeRefusedError("仓库地址不对。");
          clean.repoUrl = patch.repoUrl;
        }
        if (patch.projectName !== undefined) {
          if (typeof patch.projectName !== "string" || !patch.projectName)
            throw new KnowledgeRefusedError("项目名称不对。");
          clean.projectName = patch.projectName;
        }
        if (patch.commit !== undefined) {
          if (patch.commit !== null && !COMMIT_PATTERN.test(patch.commit))
            throw new KnowledgeRefusedError("提交号不对。");
          clean.commit = patch.commit;
        }
        if (patch.state !== undefined) {
          if (patch.state !== "ready" && patch.state !== "incomplete")
            throw new KnowledgeRefusedError("说明书状态不对。");
          clean.state = patch.state;
        }
        const changed = await database
          .update(knowledgeNotebooks)
          .set({
            projectWiki: sql`${knowledgeNotebooks.projectWiki} || ${JSON.stringify(clean)}::text::jsonb`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(knowledgeNotebooks.id, notebookId),
              eq(knowledgeNotebooks.tenantId, personId),
              eq(knowledgeNotebooks.ownerUserId, personId),
              isNull(knowledgeNotebooks.deletedAt),
              sql`${knowledgeNotebooks.projectWiki} IS NOT NULL`,
            ),
          )
          .returning({ id: knowledgeNotebooks.id });
        if (changed.length === 0) throw new KnowledgeNotFoundError();
      }),
  };
}
