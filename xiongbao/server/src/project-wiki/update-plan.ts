import { citeHits, citePath } from "./sanitize";
import type { WikiPage } from "./store";

/**
 * 同步之后更新说明书，先算要动哪些页（规格 §5.3）：只看说明书页（不看经验）。
 *  - 出处碰到变动文件的页：没人改过的重写（`rewrite`），人改过的不重写、只标可能过时（`stale`）。
 *  - 变动文件所在的一级目录，没有任何页的出处落在里面，就是新目录（`newDirectories`），要先为它补规划。
 *    只算路径里带 `/` 的：根目录下的单个文件（例如 `package.json`）不算新目录，等人点「更新说明书」再看。
 *  - 变动算不出（`null`）：整本重新规划（`replan`），其余都空。
 */

export type UpdatePlan = {
  rewrite: {
    sourceId: string;
    key: string;
    title: string;
    cites: string[];
    importance: number;
    /** 这页现在的修订号：重写时当 `expectRevision`，中间被人改了就不覆盖。 */
    revision: number;
    /** 这页出处碰到的变动文件。 */
    changed: string[];
  }[];
  stale: { sourceId: string; files: string[] }[];
  newDirectories: string[];
  replan: boolean;
};

/** 变动文件所在的一级目录；根目录下的文件答 null。 */
function topDirectoryOf(path: string): string | null {
  const slash = path.indexOf("/");
  return slash > 0 ? path.slice(0, slash) : null;
}

export function planUpdate(
  pages: WikiPage[],
  changedPaths: string[] | null,
): UpdatePlan {
  const plan: UpdatePlan = {
    rewrite: [],
    stale: [],
    newDirectories: [],
    replan: false,
  };
  if (changedPaths === null) return { ...plan, replan: true };
  const wiki = pages.filter((page) => page.provenance.role === "wiki");
  for (const page of wiki) {
    const { cites, editedByPerson, importance } = page.provenance;
    const changed = changedPaths.filter((path) =>
      cites.some((cite) => citeHits(cite, path)),
    );
    if (changed.length === 0) continue;
    // A page with no key cannot be matched to a plan entry, so it is only marked, like a person's.
    if (editedByPerson || page.key === null)
      plan.stale.push({ sourceId: page.sourceId, files: changed });
    else
      plan.rewrite.push({
        sourceId: page.sourceId,
        key: page.key,
        title: page.title,
        cites,
        importance,
        revision: page.revision,
        changed,
      });
  }
  // A directory is covered when some page cites it or something in it: its first segment.
  const covered = new Set(
    wiki.flatMap((page) =>
      page.provenance.cites.map((cite) => citePath(cite).split("/")[0]),
    ),
  );
  for (const path of changedPaths) {
    const directory = topDirectoryOf(path);
    if (
      directory !== null &&
      !covered.has(directory) &&
      !plan.newDirectories.includes(directory)
    )
      plan.newDirectories.push(directory);
  }
  return plan;
}
