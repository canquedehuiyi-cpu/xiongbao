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
  scrubLine,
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
   * 要改的页人改过时怎么办：`keep`（默认）不写，按 `staleFiles` 标可能过时；`append` 把新内容接在人写的
   * 后面（记经验时用）。
   */
  onPersonEdit?: "keep" | "append";
  /**
   * `keep` 时这页出处里按提交差异确实变了的文件：有才标可能过时，只记这些文件。没有（重新规划、本地文件夹
   * 项目、上一次没写到的页）就只保留人的版本，不标（规格 §5.6）。
   */
  staleFiles?: string[];
  agentId: string;
  runId?: string;
  jobId?: string;
};

export type WritePageResult =
  | { kind: "written"; sourceId: string; revision: number }
  /** 人改过或刚被人改，不覆盖；有 `staleFiles` 时已标可能过时。 */
  | { kind: "kept_person_edit"; sourceId: string }
  /** 超页数（`full`）、超长、空，或者不是说明书的本子。 */
  | { kind: "refused"; reason: string; full?: true };

export type NoteLessonInput = {
  projectId: string;
  title: string;
  body: string;
  cites?: string[];
  agentId: string;
  runId?: string;
};

export type NoteLessonResult =
  | { kind: "added" | "updated"; sourceId: string }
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
  /** 项目说明书的目录：书里的说明书页（不含经验）和经验的条数；项目没有书为 null。 */
  index: (
    personId: string,
    projectId: string,
  ) => Promise<{ pages: WikiIndexEntry[]; lessons: number } | null>;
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
  /**
   * 员工记一条项目经验：标题和已有的一条相近（{@link similarLessonTitle}）就更新那条（人改过的那条把新内容
   * 接在人写的后面），否则新增一条。项目没有说明书时拒绝。
   */
  noteLesson: (
    personId: string,
    input: NoteLessonInput,
  ) => Promise<NoteLessonResult>;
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
/** 一条经验的正文最多多少字。 */
export const LESSON_BODY_MAX_CHARS = 4000;
/** 人改过的页再被记经验时，新内容接在人写的后面，中间隔这一道。 */
export const APPENDED_SEPARATOR = "\n\n---\n";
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

const refused = (reason: string) => ({ kind: "refused" as const, reason });

/** 比标题用的样子：统一全角半角、小写，去掉空白、标点和符号。 */
const titleKey = (title: string) =>
  title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");

/** 相邻两字的多重集合。 */
function bigramsOf(text: string): Map<string, number> {
  const letters = [...text];
  const counts = new Map<string, number>();
  for (let index = 0; index + 1 < letters.length; index += 1) {
    const pair = `${letters[index]}${letters[index + 1]}`;
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return counts;
}

/**
 * 两个经验标题有多像（规格 §7「标题相似度即可」）：规范化后相等为 1，否则是相邻两字的 Dice 系数（0..1）。
 */
export function lessonTitleSimilarity(a: string, b: string): number {
  const left = titleKey(a);
  const right = titleKey(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const x = bigramsOf(left);
  const y = bigramsOf(right);
  let total = 0;
  let shared = 0;
  for (const count of x.values()) total += count;
  for (const [pair, count] of y) {
    total += count;
    shared += Math.min(count, x.get(pair) ?? 0);
  }
  return total === 0 ? 0 : (2 * shared) / total;
}

/** 算同一条经验的标题相似度门槛。 */
export const SAME_LESSON_SIMILARITY = 0.8;

export const similarLessonTitle = (a: string, b: string) =>
  lessonTitleSimilarity(a, b) >= SAME_LESSON_SIMILARITY;

/** 经验的摘要：正文第一句（去掉标题记号），一行，最多 80 字。 */
export function firstSentence(body: string): string {
  const line =
    body
      .split("\n")
      .map((text) =>
        text.replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|>\s*)/, "").trim(),
      )
      .find((text) => text !== "" && !/^(`{3,}|~{3,}|-{3,})/.test(text)) ?? "";
  const end = /[。！？!?]|\.(?=\s|$)/u.exec(line);
  return oneLineSummary(end ? line.slice(0, end.index + 1) : line);
}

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
    // Stale is always about files that changed: no file, no mark.
    const changed = normalizeCites(files);
    if (changed.length === 0) return;
    const current = await sourceIn(personId, notebookId, sourceId);
    if (!current?.provenance) return;
    const staleFiles = normalizeCites([
      ...current.provenance.staleFiles,
      ...changed,
    ]);
    // Only the two keys: a person's save racing this keeps its own `editedByPerson`.
    await database
      .update(knowledgeSources)
      .set({
        provenance: sql`jsonb_set(jsonb_set(${knowledgeSources.provenance}, '{stale}', 'true'::jsonb), '{staleFiles}', ${JSON.stringify(staleFiles)}::text::jsonb)`,
      })
      .where(sourceWhere(personId, notebookId, sourceId));
  }

  const self: ProjectWikiStore = {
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
        const all = await pagesOf(personId, book.id);
        return {
          pages: all
            .filter((page) => page.provenance.role === "wiki")
            .map((page) => ({
              title: page.title,
              summary: page.provenance.summary,
              importance: page.provenance.importance,
              stale: page.provenance.stale,
            })),
          lessons: all.filter((page) => page.provenance.role === "lesson")
            .length,
        };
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
        // The title and summary go into every index the Bot starts with: scanned for secrets like the body.
        const title =
          typeof input.title === "string"
            ? oneLine(scrubLine(input.title), TITLE_MAX_CHARS)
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
            scrubLine(typeof input.summary === "string" ? input.summary : ""),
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
              role === "lesson"
                ? "knowledge.project_lesson_noted"
                : "knowledge.project_wiki_page_written",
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
              return {
                ...refused(
                  role === "wiki"
                    ? `一本说明书最多 ${PROJECT_WIKI_MAX_PAGES} 页。`
                    : `经验最多 ${PROJECT_WIKI_MAX_LESSONS} 条。`,
                ),
                full: true,
              };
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

        /**
         * The page a person edited: kept (marked stale only for the files the commit diff says changed),
         * or the new text added after theirs.
         */
        const personEdited = async (
          current: Current,
        ): Promise<WritePageResult> => {
          if (input.onPersonEdit !== "append") {
            const changed = normalizeCites(input.staleFiles ?? []);
            if (changed.length > 0)
              await markStaleIn(personId, notebookId, current.id, changed);
            return { kind: "kept_person_edit", sourceId: current.id };
          }
          const content = `${current.content.trimEnd()}${APPENDED_SEPARATOR}${body}`;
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

    noteLesson: (personId, input) =>
      inActorTenant(personId, async (): Promise<NoteLessonResult> => {
        const book = await bookOfProject(personId, input.projectId);
        if (!book) return refused("这个项目还没有项目说明书，经验没有记下。");
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title || chars(title) > TITLE_MAX_CHARS)
          return refused(`经验的标题要有，最多 ${TITLE_MAX_CHARS} 个字。`);
        const body = typeof input.body === "string" ? input.body.trim() : "";
        if (!body || chars(body) > LESSON_BODY_MAX_CHARS)
          return refused(
            `经验的正文要有，最多 ${LESSON_BODY_MAX_CHARS} 个字。`,
          );
        /** The lesson this one is the same as: the most similar title over the bar. */
        const sameLesson = async () => {
          let best: { page: WikiPage; score: number } | null = null;
          for (const page of await pagesOf(personId, book.id)) {
            if (page.provenance.role !== "lesson") continue;
            const score = lessonTitleSimilarity(page.title, title);
            if (score >= SAME_LESSON_SIMILARITY && score > (best?.score ?? 0))
              best = { page, score };
          }
          return best?.page ?? null;
        };
        const note = async () => {
          const same = await sameLesson();
          const result = await self.writePage(personId, {
            notebookId: book.id,
            role: "lesson",
            key: null,
            title,
            body,
            summary: firstSentence(body),
            cites: input.cites ?? [],
            commit: null,
            importance: 3,
            onPersonEdit: "append",
            agentId: input.agentId,
            ...(input.runId ? { runId: input.runId } : {}),
            ...(same
              ? {
                  replaceSourceId: same.sourceId,
                  expectRevision: same.revision,
                }
              : {}),
          });
          if (result.kind === "refused") return result;
          // Appending never keeps a person's page untouched; read either way as an update.
          return {
            kind:
              same && result.sourceId === same.sourceId ? "updated" : "added",
            sourceId: result.sourceId,
          } as const;
        };
        try {
          return await note();
        } catch (error) {
          if (!(error instanceof KnowledgeConflictError)) throw error;
          // Someone saved that lesson meanwhile: read it again and note once more.
          try {
            return await note();
          } catch (again) {
            if (again instanceof KnowledgeConflictError)
              return refused("这条经验刚被改过，没有记下，请稍后再记。");
            throw again;
          }
        }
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
  return self;
}
