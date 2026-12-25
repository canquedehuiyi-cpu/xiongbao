import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { z } from "zod";
import { PROJECT_WIKI_MAX_PAGES } from "../../../shared/project-wiki";
import { toolParameters } from "../agents/tool-parameters";
import { KnowledgeConflictError } from "../knowledge/store";
import type { PlannedPage, ProjectWikiJob, ProjectWikiPlan } from "./jobs";
import { normalizeCites, scrubLine } from "./sanitize";
import type { WikiPage, WritePageInput, WritePageResult } from "./store";

/**
 * 写说明书那一轮员工手里的两件说明书工具（规格 §5.2）：`plan_project_wiki` 列出要写哪些页，
 * `write_project_wiki_page` 写一页。写进的是项目主人自己的那本（`ProjectWikiStore.writePage`，清理、
 * 不覆盖人改过的页、记审计），标题和出处取规划里的，不由员工在写页时另说。
 */

export const PLAN_TOOL = "plan_project_wiki";
export const WRITE_TOOL = "write_project_wiki_page";

const KEY_MAX_CHARS = 200;
const TITLE_MAX_CHARS = 120;

/** 写一页时员工给的，其余由这一轮补上（哪本书、哪位员工、哪个任务）。 */
export type WikiPageWrite = Pick<
  WritePageInput,
  | "key"
  | "title"
  | "body"
  | "summary"
  | "cites"
  | "commit"
  | "importance"
  | "unread"
  | "replaceSourceId"
  | "expectRevision"
>;

export type WriteToolsContext = {
  /** 这一轮的任务，含最新的规划。 */
  job: () => ProjectWikiJob;
  /** 书里现有的页（沿用页键相同的那页）。 */
  existingPages: () => Promise<WikiPage[]>;
  /**
   * 存下员工定的规划，答实际存下的规划：同步后的更新还会并进它本来就要写的页，书里放不下的再截掉，
   * 所以可能和员工给的不一样。
   */
  savePlan: (plan: ProjectWikiPlan) => Promise<ProjectWikiPlan>;
  /** 写页之后存下规划的进展：哪页写好了，或者哪页因为书满了去掉了。 */
  saveProgress: (plan: ProjectWikiPlan) => Promise<void>;
  writePage: (input: WikiPageWrite) => Promise<WritePageResult>;
  /** 这页的出处里，本次没读的路径。 */
  skippedFor: (cites: string[]) => string[];
  /** 写进页里的提交：任务的终点，或者项目当前的提交；本地文件夹项目为 null。 */
  commit: () => string | null;
};

const characters = (value: string) => [...value].length;

const planSchema = z.strictObject({
  pages: z
    .array(
      z.strictObject({
        key: z
          .string()
          .describe(
            "A short stable id for the page, such as overview, architecture, run-and-test, flows or module-<name>. Keep an existing page's key.",
          ),
        title: z
          .string()
          .describe("The page's title, in the person's language."),
        cites: z
          .array(z.string())
          .describe(
            "Repository-relative files or folders (a folder ends with /) the page is about.",
          ),
        importance: z
          .number()
          .describe("1 is the most important page, 5 the least."),
      }),
    )
    .describe(`The pages of the wiki, at most ${PROJECT_WIKI_MAX_PAGES}.`),
});

const writeSchema = z.strictObject({
  key: z.string().describe("The key of a page in the plan."),
  summary: z
    .string()
    .describe("One sentence about the page, at most 80 characters."),
  body: z
    .string()
    .describe(
      "The page in Markdown. Quote at most 20 lines of code in one block, and never a key, token or password.",
    ),
});

const answer = (text: string, ok = true) =>
  ok ? { ok: true, message: text } : { ok: false, error: text };

/**
 * 规划按一本最多 60 页截断：页键书里已有的页（重写）不占新位置，新页键按顺序占书里剩下的位置，放不下的
 * 不进规划（答 `dropped`）。不截的话，放不下的页写时被拒，一直留在规划里没写，书永远「未完成」，以后每次
 * 同步还会带上它们再白跑。
 */
export function fitPlan(
  pages: PlannedPage[],
  existing: WikiPage[],
): { kept: PlannedPage[]; dropped: PlannedPage[] } {
  const inBook = existing.filter((page) => page.provenance.role === "wiki");
  const keys = new Set(inBook.map((page) => page.key));
  let room = Math.max(0, PROJECT_WIKI_MAX_PAGES - inBook.length);
  const kept: PlannedPage[] = [];
  const dropped: PlannedPage[] = [];
  for (const page of pages) {
    if (keys.has(page.key)) kept.push(page);
    else if (room > 0) {
      room -= 1;
      kept.push(page);
    } else dropped.push(page);
  }
  return { kept, dropped };
}

/** 员工给的规划，检查过、清理过（没按页数上限截）；不对的答一句话。 */
function plannedPages(
  input: z.output<typeof planSchema>,
  existing: WikiPage[],
): PlannedPage[] | string {
  if (input.pages.length === 0) return "规划里至少要有一页。";
  if (input.pages.length > PROJECT_WIKI_MAX_PAGES)
    return `一本说明书最多 ${PROJECT_WIKI_MAX_PAGES} 页。`;
  const pages: PlannedPage[] = [];
  const keys = new Set<string>();
  for (const page of input.pages) {
    const key = page.key.trim();
    if (!key || characters(key) > KEY_MAX_CHARS)
      return `每一页都要有页键（最多 ${KEY_MAX_CHARS} 个字符）。`;
    if (keys.has(key)) return `页键「${key}」重复了，每一页的页键要不一样。`;
    keys.add(key);
    // Kept with the job on the server and shown to the Bot again: scanned for secrets, like the page's.
    const title = scrubLine(page.title).replace(/\s+/g, " ").trim();
    if (!title) return `页「${key}」没有标题。`;
    const reused = existing.find(
      (each) => each.provenance.role === "wiki" && each.key === key,
    );
    pages.push({
      key,
      title: [...title].slice(0, TITLE_MAX_CHARS).join(""),
      cites: normalizeCites(page.cites),
      importance: Number.isFinite(page.importance)
        ? Math.min(5, Math.max(1, Math.round(page.importance)))
        : 3,
      written: false,
      sourceId: reused?.sourceId ?? null,
      revision: reused?.revision ?? null,
      unread: [],
    });
  }
  return pages;
}

export function projectWikiWriteTools(ctx: WriteToolsContext): HeadlessTool[] {
  const withPage = (
    plan: ProjectWikiPlan,
    key: string,
    change: Partial<PlannedPage>,
  ): ProjectWikiPlan => ({
    pages: plan.pages.map((page) =>
      page.key === key ? { ...page, ...change } : page,
    ),
  });

  return [
    {
      definition: {
        name: PLAN_TOOL,
        description:
          "Save the plan of this project's wiki: which pages to write and which files each one covers. Call it once, before writing any page.",
        parameters: toolParameters(planSchema),
      },
      execute: async (args) => {
        const parsed = planSchema.safeParse(args);
        if (!parsed.success) return answer("规划的格式不对。", false);
        const current = ctx.job().plan;
        if (current?.pages.some((page) => page.written))
          return answer("这次的规划已经定了，请按规划写页。", false);
        const existing = await ctx.existingPages();
        const pages = plannedPages(parsed.data, existing);
        if (typeof pages === "string") return answer(pages, false);
        const { kept, dropped } = fitPlan(pages, existing);
        if (kept.length === 0)
          return answer(
            `这本说明书已经有 ${PROJECT_WIKI_MAX_PAGES} 页，放不下新页了。只能规划书里已有的页。`,
            false,
          );
        const saved = await ctx.savePlan({ pages: kept });
        // Said of the plan as it was saved: the pages the update writes anyway are in it, and the
        // book's room may have cut some of the Bot's.
        const savedKeys = new Set(saved.pages.map((page) => page.key));
        const ownKeys = new Set(pages.map((page) => page.key));
        const carried = saved.pages.filter(
          (page) => !ownKeys.has(page.key),
        ).length;
        const left = [
          ...dropped,
          ...kept.filter((page) => !savedKeys.has(page.key)),
        ];
        const saidSaved = `已记下 ${saved.pages.length} 页的规划${carried > 0 ? `（含这次更新本来就要写的 ${carried} 页）` : ""}`;
        return answer(
          left.length === 0
            ? saidSaved
            : `${saidSaved}。一本说明书最多 ${PROJECT_WIKI_MAX_PAGES} 页，书里放不下，这几页没有记：${left.map((page) => page.key).join("、")}`,
        );
      },
    },
    {
      definition: {
        name: WRITE_TOOL,
        description:
          "Write one page of the plan into the project's wiki. Its title and the files it covers come from the plan.",
        parameters: toolParameters(writeSchema),
      },
      execute: async (args) => {
        const parsed = writeSchema.safeParse(args);
        if (!parsed.success) return answer("这一页的格式不对。", false);
        const { summary, body } = parsed.data;
        const key = parsed.data.key.trim();
        const plan = ctx.job().plan;
        const page = plan?.pages.find((each) => each.key === key);
        if (!plan || !page)
          return answer(`规划里没有这一页：${key}。请只写规划里的页。`, false);
        // The page as it is in the book, when the plan does not know it yet.
        const listed =
          page.sourceId === null
            ? (await ctx.existingPages()).find(
                (each) => each.provenance.role === "wiki" && each.key === key,
              )
            : undefined;
        const sourceId = page.sourceId ?? listed?.sourceId ?? null;
        const revision = page.revision ?? listed?.revision ?? null;
        const unread = ctx.skippedFor(page.cites);
        let result: WritePageResult;
        try {
          result = await ctx.writePage({
            key,
            title: page.title,
            body,
            summary,
            cites: page.cites,
            commit: ctx.commit(),
            importance: page.importance,
            unread,
            ...(sourceId !== null ? { replaceSourceId: sourceId } : {}),
            ...(sourceId !== null && revision !== null
              ? { expectRevision: revision }
              : {}),
          });
        } catch (error) {
          if (!(error instanceof KnowledgeConflictError)) throw error;
          // Changed under us: take the page as it is now, and let the next write go against it.
          const now = (await ctx.existingPages()).find(
            (each) => each.provenance.role === "wiki" && each.key === key,
          );
          await ctx.saveProgress(
            withPage(plan, key, {
              sourceId: now?.sourceId ?? null,
              revision: now?.revision ?? null,
            }),
          );
          return answer("这一页刚被改过，没有写入。请再写一次。", false);
        }
        switch (result.kind) {
          case "written":
            await ctx.saveProgress(
              withPage(plan, key, {
                written: true,
                sourceId: result.sourceId,
                revision: result.revision,
                unread,
              }),
            );
            return answer(`已写好「${page.title}」。`);
          case "kept_person_edit":
            await ctx.saveProgress(
              withPage(plan, key, {
                written: true,
                sourceId: result.sourceId,
                unread,
              }),
            );
            return answer(
              `「${page.title}」人改过，保留了人的版本。这一页不用再写。`,
            );
          case "refused":
            // The book is full: the page leaves the plan, so it is not written again and again.
            if (result.full) {
              await ctx.saveProgress({
                pages: plan.pages.filter((each) => each.key !== key),
              });
              return answer(
                `${result.reason}「${page.title}」从规划里去掉了，不用再写。`,
                false,
              );
            }
            return answer(result.reason, false);
        }
      },
    },
  ];
}
