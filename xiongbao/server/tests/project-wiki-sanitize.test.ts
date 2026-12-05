import { describe, expect, test } from "bun:test";
import {
  capQuotes,
  citeHits,
  isRepoRelativePath,
  reportedChangedPaths,
  normalizeCites,
  oneLineSummary,
  scrubSecrets,
} from "../src/project-wiki/sanitize";

/** What a coworker writes into a project wiki page is cleaned before it is stored. */
describe("project wiki sanitize", () => {
  test("scrubSecrets drops a block with a token", () => {
    const token = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;
    expect(token).toHaveLength(40);
    const body = [
      "# 配置",
      "",
      "先装依赖。",
      "",
      `设置 GITHUB_TOKEN=${token} 之后`,
      "再跑一遍。",
      "",
      "最后跑测试。",
    ].join("\n");
    const scrubbed = scrubSecrets(body);
    expect(scrubbed.removed).toBe(1);
    expect(scrubbed.body).toBe(
      [
        "# 配置",
        "",
        "先装依赖。",
        "",
        "> 此处省略疑似密钥",
        "",
        "最后跑测试。",
      ].join("\n"),
    );
    expect(scrubbed.body).not.toContain("ghp_");
  });

  test("scrubSecrets treats a fenced block with blank lines as one block", () => {
    const body = [
      "说明",
      "",
      "```ts",
      "const a = 1;",
      "",
      `const key = "ghp_${"x1Y2z3".repeat(6)}";`,
      "```",
      "",
      "后文",
    ].join("\n");
    const scrubbed = scrubSecrets(body);
    expect(scrubbed.removed).toBe(1);
    expect(scrubbed.body).toBe(
      ["说明", "", "> 此处省略疑似密钥", "", "后文"].join("\n"),
    );
  });

  test("scrubSecrets keeps a full commit id", () => {
    const body = [
      "对应提交 0123456789abcdef0123456789abcdef01234567。",
      "",
      `SHA-256 仓库：${"0123456789abcdef".repeat(4)}`,
    ].join("\n");
    expect(scrubSecrets(body)).toEqual({ body, removed: 0 });
  });

  test("capQuotes keeps twenty lines", () => {
    const lines = Array.from({ length: 30 }, (_, at) => `line ${at + 1}`);
    const body = ["前文", "```ts", ...lines, "```", "后文"].join("\n");
    expect(capQuotes(body)).toBe(
      [
        "前文",
        "```ts",
        ...lines.slice(0, 20),
        "// …（引用最多 20 行）",
        "```",
        "后文",
      ].join("\n"),
    );
    const short = ["```", ...lines.slice(0, 20), "```"].join("\n");
    expect(capQuotes(short)).toBe(short);
  });

  test("oneLineSummary", () => {
    expect(oneLineSummary("a\nb\u0000c")).toBe("a b c");
    expect(oneLineSummary("  a \t\t b  ")).toBe("a b");
    const long = "说".repeat(100);
    expect(oneLineSummary(long)).toBe("说".repeat(80));
    expect([...oneLineSummary("😀".repeat(100))]).toHaveLength(80);
  });

  test("normalizeCites", () => {
    expect(
      normalizeCites([
        "/etc/passwd",
        "../x",
        "src/a.ts:10-20",
        "src/a.ts:10-20",
      ]),
    ).toEqual(["src/a.ts:10-20"]);
    expect(normalizeCites("src/a.ts")).toEqual([]);
    expect(
      normalizeCites(["~/x", "a/../../b", "a\u0000b", "", 3, "b.ts:7"]),
    ).toEqual(["b.ts:7"]);
    const many = Array.from({ length: 80 }, (_, at) => `src/${at}.ts`);
    expect(normalizeCites(many)).toEqual(many.slice(0, 50));
  });

  test("isRepoRelativePath", () => {
    expect(isRepoRelativePath("src/a.ts")).toBe(true);
    expect(isRepoRelativePath("server/src/")).toBe(true);
    expect(isRepoRelativePath("a..b/c")).toBe(true);
    for (const bad of [
      "",
      "/etc",
      "~/x",
      "..",
      "../x",
      "a/../b",
      "a/..",
      "a\u0000",
    ])
      expect(isRepoRelativePath(bad)).toBe(false);
  });

  test("isRepoRelativePath refuses Windows paths: a backslash or a drive letter", () => {
    for (const bad of [
      "C:/x",
      "C:\\x",
      "c:x",
      "src\\a.ts",
      "..\\x",
      "\\\\server\\share",
    ])
      expect(isRepoRelativePath(bad)).toBe(false);
    // A colon later in a name is a name, not a drive.
    expect(isRepoRelativePath("docs/a:b.md")).toBe(true);
    expect(isRepoRelativePath("ab:c")).toBe(true);
  });

  test("reportedChangedPaths keeps a whole list of repository paths, or none at all", () => {
    expect(reportedChangedPaths(["src/a.ts", "docs/b.md"])).toEqual([
      "src/a.ts",
      "docs/b.md",
    ]);
    expect(reportedChangedPaths([])).toEqual([]);
    for (const bad of [
      null,
      undefined,
      "src/a.ts",
      { 0: "src/a.ts" },
      ["src/a.ts", 3],
      ["src/a.ts", "/etc/passwd"],
      ["src/a.ts", "../x"],
      ["C:\\x"],
    ])
      expect(reportedChangedPaths(bad)).toBeNull();
    const most = Array.from({ length: 5000 }, (_, at) => `f/${at}.ts`);
    expect(reportedChangedPaths(most)).toEqual(most);
    // Never cut short: one more and the list is unknown.
    expect(reportedChangedPaths([...most, "f/x.ts"])).toBeNull();
  });

  test("citeHits", () => {
    expect(citeHits("src/a.ts:10-20", "src/a.ts")).toBe(true);
    expect(citeHits("server/src/", "server/src/x.ts")).toBe(true);
    expect(citeHits("server/src", "server/src/x.ts")).toBe(true);
    expect(citeHits("src/a.ts", "src/a.tsx")).toBe(false);
    expect(citeHits("src/a.ts:12", "src/a.ts")).toBe(true);
    expect(citeHits("server/src", "server/srcx/y.ts")).toBe(false);
  });
});
