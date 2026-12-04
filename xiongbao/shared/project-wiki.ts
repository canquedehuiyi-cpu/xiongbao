/** 项目说明书（前后端共用）：数量上限、目录名、出处字段的形状与解析。 */

export const PROJECT_WIKI_INDEX_BYTES = 2 * 1024;
export const PROJECT_WIKI_MAX_PAGES = 60;
export const PROJECT_WIKI_MAX_LESSONS = 200;
export const PROJECT_WIKI_SUMMARY_CHARS = 80;
export const PROJECT_WIKI_QUOTE_LINES = 20;
export const PROJECT_WIKI_DIRECTORY = {
  wiki: "说明书",
  lesson: "经验",
} as const;
export const projectWikiTitle = (projectName: string) =>
  `${projectName} · 项目说明书`;

export type ProjectWikiRole = "wiki" | "lesson";

/** `knowledge_sources.provenance`：一页说明书或一条经验从哪来、有没有过时。 */
export type ProjectWikiProvenance = {
  role: ProjectWikiRole;
  /** 稳定的页键：说明书页用它对上计划里的页，经验为 null。 */
  key: string | null;
  summary: string;
  cites: string[];
  commit: string | null;
  editedByPerson: boolean;
  stale: boolean;
  staleFiles: string[];
  /** 1 最重要。 */
  importance: number;
  /** 生成时跳过没读的路径。 */
  unread: string[];
};

/** `knowledge_notebooks.project_wiki`。 */
export type ProjectWikiBook = {
  repoUrl: string | null;
  projectName: string;
  commit: string | null;
  state: "ready" | "incomplete";
};

export type ProjectWikiState =
  | "none"
  | "queued"
  | "running"
  | "incomplete"
  | "ready";

export type ProjectWikiStatus = {
  projectId: string;
  notebookId: string | null;
  state: ProjectWikiState;
  commit: string | null;
  pages: number;
  lessons: number;
  written: number;
  planned: number;
  waitingForDevice: boolean;
  agentId: string | null;
  /**
   * 上一次为什么停下（「未完成」或出了错时），写给人看的一句话，例如设备暂停了要先核查；没有为 null。
   */
  note: string | null;
};

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** 读出一份出处；形状不对（含普通资料的 null）一律返回 null。 */
export function parseProvenance(value: unknown): ProjectWikiProvenance | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.role !== "wiki" && v.role !== "lesson") return null;
  const optionalString = (x: unknown) => (typeof x === "string" ? x : null);
  return {
    role: v.role,
    key: optionalString(v.key),
    summary: typeof v.summary === "string" ? v.summary : "",
    cites: isStringList(v.cites) ? v.cites : [],
    commit: optionalString(v.commit),
    editedByPerson: v.editedByPerson === true,
    stale: v.stale === true,
    staleFiles: isStringList(v.staleFiles) ? v.staleFiles : [],
    importance:
      typeof v.importance === "number" && Number.isFinite(v.importance)
        ? v.importance
        : 3,
    unread: isStringList(v.unread) ? v.unread : [],
  };
}
