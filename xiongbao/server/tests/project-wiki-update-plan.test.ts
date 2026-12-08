import { describe, expect, test } from "bun:test";
import type { ProjectWikiProvenance } from "../../shared/project-wiki";
import type { WikiPage } from "../src/project-wiki/store";
import { planUpdate } from "../src/project-wiki/update-plan";

/** Project wiki, Task 6: after a sync, which pages an update rewrites, marks, or plans anew. */

function page(
  key: string | null,
  cites: string[],
  provenance: Partial<ProjectWikiProvenance> = {},
): WikiPage {
  return {
    sourceId: `source-${key ?? cites.join(",")}`,
    title: `页 ${key}`,
    revision: 3,
    key,
    chars: 10,
    provenance: {
      role: "wiki",
      key,
      summary: "",
      cites,
      commit: "a".repeat(40),
      editedByPerson: false,
      stale: false,
      staleFiles: [],
      importance: 2,
      unread: [],
      ...provenance,
    },
  };
}

const THREE = [
  page("flows", ["src/a.ts:10-20"]),
  page("docs", ["docs/"]),
  page("overview", ["README.md"]),
];

describe("planning a project wiki update", () => {
  test("only pages citing changed files are rewritten", () => {
    expect(planUpdate(THREE, ["src/a.ts"])).toEqual({
      rewrite: [
        {
          sourceId: "source-flows",
          key: "flows",
          title: "页 flows",
          cites: ["src/a.ts:10-20"],
          importance: 2,
          revision: 3,
          changed: ["src/a.ts"],
        },
      ],
      stale: [],
      newDirectories: [],
      replan: false,
    });
  });

  test("a folder cite is hit by any file under it, and a page lists every file that hit it", () => {
    const plan = planUpdate(THREE, ["docs/a.md", "docs/deep/b.md", "src/b.ts"]);
    expect(plan.rewrite.map((each) => [each.key, each.changed])).toEqual([
      ["docs", ["docs/a.md", "docs/deep/b.md"]],
    ]);
    // src is covered by the flows page's cite, so src/b.ts is no new directory.
    expect(plan.newDirectories).toEqual([]);
  });

  test("person-edited pages become stale instead", () => {
    const edited = [
      page("flows", ["src/a.ts:10-20"], { editedByPerson: true }),
      ...THREE.slice(1),
    ];
    expect(planUpdate(edited, ["src/a.ts"])).toEqual({
      rewrite: [],
      stale: [{ sourceId: "source-flows", files: ["src/a.ts"] }],
      newDirectories: [],
      replan: false,
    });
  });

  test("new top-level directory asks for a plan", () => {
    const plan = planUpdate(THREE, ["plugins/x.ts", "plugins/y/z.ts"]);
    expect(plan).toEqual({
      rewrite: [],
      stale: [],
      newDirectories: ["plugins"],
      replan: false,
    });
  });

  test("a changed file at the root is no new directory", () => {
    expect(planUpdate(THREE, ["package.json", "LICENSE"])).toEqual({
      rewrite: [],
      stale: [],
      newDirectories: [],
      replan: false,
    });
  });

  test("a person-edited page's cites still cover their directory", () => {
    const pages = [page("guide", ["guides/"], { editedByPerson: true })];
    expect(planUpdate(pages, ["guides/new.md"]).newDirectories).toEqual([]);
  });

  test("lessons are neither rewritten nor marked, nor cover a directory", () => {
    const lesson = page(null, ["plugins/x.ts"], { role: "lesson" });
    expect(planUpdate([lesson], ["plugins/x.ts"])).toEqual({
      rewrite: [],
      stale: [],
      newDirectories: ["plugins"],
      replan: false,
    });
  });

  test("unknown changes replan", () => {
    expect(planUpdate(THREE, null)).toEqual({
      rewrite: [],
      stale: [],
      newDirectories: [],
      replan: true,
    });
  });
});
