import { describe, expect, test } from "bun:test";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { DEFAULT_SENSITIVE_PATHS } from "../src/approvals/policy";
import { NOT_ASKED } from "../src/approvals/service";
import { ApprovalRefusedError } from "../src/approvals/types";
import { PROJECT_WIKI_LIMITS } from "../src/project-wiki/limits";
import {
  gitignoreMatcher,
  guardReadTools,
  READ_LIMIT_REACHED,
  type ReadGuardContext,
  skipReason,
  TOO_LARGE,
} from "../src/project-wiki/read-guard";

/**
 * 写说明书那一轮的读取守门（Task 5）：纯函数（`.gitignore` 子集、跳过的原因）和包住读取工具的那层。
 * 读取工具是打桩的，只记下被调用了哪些路径。
 */

const sensitive = [...DEFAULT_SENSITIVE_PATHS];
const nothingIgnored = () => false;

/** Stub read tools that record each call and answer `answer(name, args)`. */
function stubTools(
  answer: (name: string, args: Record<string, unknown>) => unknown,
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tools: HeadlessTool[] = [
    "computer_read_file",
    "computer_list_files",
    "computer_glob",
    "computer_grep",
    "computer_write_file",
  ].map((name) => ({
    definition: { name, description: name, parameters: {} },
    concurrent: name !== "computer_write_file",
    execute: async (args) => {
      calls.push({ name, args: args as Record<string, unknown> });
      return answer(name, args as Record<string, unknown>);
    },
  }));
  return { tools, calls };
}

function guard(
  answer: (name: string, args: Record<string, unknown>) => unknown,
  overrides: Partial<ReadGuardContext> = {},
) {
  const { tools, calls } = stubTools(answer);
  const skipped: Array<{ path: string; reason: string }> = [];
  let aborted = 0;
  const guarded = guardReadTools(tools, {
    sensitive,
    ignored: nothingIgnored,
    maxFileBytes: PROJECT_WIKI_LIMITS.maxFileBytes,
    onSkipped: (path, reason) => skipped.push({ path, reason }),
    takeRead: () => true,
    deviceOnline: () => true,
    abort: () => {
      aborted += 1;
    },
    ...overrides,
  });
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = guarded.find((each) => each.definition.name === name);
    if (!tool) throw new Error(`no ${name}`);
    return tool.execute(args, {
      toolCallId: "call-1",
      signal: new AbortController().signal,
    });
  };
  return { tools, guarded, calls, skipped, call, aborts: () => aborted };
}

const readResult = (path: string, text = "export const a = 1;\n") => ({
  ok: true,
  path,
  text,
  truncated: false,
  bytes: text.length,
});

describe("what a project wiki round skips", () => {
  test("gitignore subset", () => {
    const ignored = gitignoreMatcher(
      "dist/\n*.log\n/secret.txt\n!keep.log\n# a comment\n",
    );
    expect(ignored("dist/a.js")).toBe(true);
    expect(ignored("x/y.log")).toBe(true);
    expect(ignored("secret.txt")).toBe(true);
    expect(ignored("a/secret.txt")).toBe(false);
    expect(ignored("keep.log")).toBe(false);
    expect(ignored("src/a.ts")).toBe(false);
    // `dist/` names a folder: a file called dist is not in it.
    expect(ignored("dist")).toBe(false);
    expect(ignored("dist/")).toBe(true);
  });

  test("skipReason", () => {
    const ctx = { ignored: nothingIgnored, sensitive };
    expect(skipReason("node_modules/x/index.js", ctx)).not.toBeNull();
    expect(skipReason("logo.png", ctx)).not.toBeNull();
    expect(skipReason(".env", ctx)).not.toBeNull();
    expect(skipReason("config/.env.local", ctx)).not.toBeNull();
    expect(skipReason("src/a.ts", ctx)).toBeNull();
    expect(skipReason("./src/a.ts", ctx)).toBeNull();
    // Out of the project, or a way round the sensitive list, is skipped too.
    expect(skipReason("../other/a.ts", ctx)).not.toBeNull();
    expect(skipReason("/etc/passwd", ctx)).not.toBeNull();
    expect(skipReason("src/../.env", ctx)).not.toBeNull();
    // A folder is told by its trailing slash.
    expect(skipReason("node_modules/", ctx)).not.toBeNull();
    expect(
      skipReason("generated/a.js", {
        ignored: gitignoreMatcher("generated/"),
        sensitive,
      }),
    ).toBe("在 .gitignore 里");
  });
});

describe("the guarded read tools", () => {
  test("guarded read never reaches the device for a skipped file", async () => {
    const { call, calls, skipped } = guard((_name, args) =>
      readResult(String(args.path)),
    );
    for (const path of [".env", "node_modules/x/index.js", "logo.png"]) {
      const answer = (await call("computer_read_file", { path })) as {
        ok: boolean;
        error: string;
      };
      expect(answer.ok).toBe(false);
      expect(answer.error).toStartWith("这个文件按说明书规则跳过：");
    }
    expect(calls).toEqual([]);
    expect(skipped.map((entry) => entry.path)).toEqual([
      ".env",
      "node_modules/x/index.js",
      "logo.png",
    ]);
    expect(await call("computer_read_file", { path: "src/a.ts" })).toEqual(
      readResult("src/a.ts"),
    );
    expect(calls).toHaveLength(1);
  });

  test("a read over 1MB is dropped", async () => {
    const { call, skipped } = guard(() => ({
      ...readResult("big.json", "SECRET BODY"),
      bytes: 1_048_577,
    }));
    const answer = await call("computer_read_file", { path: "big.json" });
    expect(answer).toMatchObject({ ok: false, error: TOO_LARGE });
    expect(JSON.stringify(answer)).not.toContain("SECRET BODY");
    expect(skipped.map((entry) => entry.path)).toEqual(["big.json"]);
  });

  test("read budget", async () => {
    let taken = 0;
    const { call, calls } = guard(
      (_name, args) => readResult(String(args.path)),
      {
        takeRead: () => {
          taken += 1;
          return taken < 3;
        },
      },
    );
    expect(await call("computer_read_file", { path: "a.ts" })).toMatchObject({
      ok: true,
    });
    expect(await call("computer_read_file", { path: "b.ts" })).toMatchObject({
      ok: true,
    });
    expect(await call("computer_read_file", { path: "c.ts" })).toEqual({
      ok: false,
      error: READ_LIMIT_REACHED,
    });
    expect(calls).toHaveLength(2);
    // A search counts as a read too.
    expect(await call("computer_grep", { pattern: "a" })).toEqual({
      ok: false,
      error: READ_LIMIT_REACHED,
    });
  });

  test("grep results never contain .env lines", async () => {
    const { call } = guard(() => ({
      ok: true,
      pattern: "KEY",
      path: ".",
      engine: "grep",
      matches: 4,
      text: [
        ".env:1:API_KEY=sk-live-123",
        "src/a.ts:3:const KEY = 1;",
        "config/.env.production:2:KEY=2",
        "node_modules/x/index.js:9:KEY",
      ].join("\n"),
      truncated: false,
    }));
    const answer = (await call("computer_grep", { pattern: "KEY" })) as {
      text: string;
      matches: number;
    };
    expect(answer.text).toBe("src/a.ts:3:const KEY = 1;");
    expect(answer.matches).toBe(1);
    expect(answer.text).not.toContain("sk-live");
  });

  test("a listing and a glob leave out what is skipped", async () => {
    const { call } = guard((name) =>
      name === "computer_glob"
        ? {
            ok: true,
            pattern: "**/*",
            path: ".",
            paths: ["src/a.ts", ".env", "dist/x.js", "logo.png"],
            truncated: false,
          }
        : {
            ok: true,
            path: ".",
            entries: [
              { path: "src", kind: "folder" },
              { path: "node_modules", kind: "folder" },
              { path: ".env", kind: "file", bytes: 10 },
              { path: "README.md", kind: "file", bytes: 10 },
            ],
            truncated: false,
          },
    );
    expect(await call("computer_glob", { pattern: "**/*" })).toMatchObject({
      paths: ["src/a.ts"],
    });
    expect(await call("computer_list_files", {})).toMatchObject({
      entries: [
        { path: "src", kind: "folder" },
        { path: "README.md", kind: "file", bytes: 10 },
      ],
    });
  });

  test("a read that a rule would ask about is skipped and noted", async () => {
    const { call, skipped } = guard(() => {
      throw new ApprovalRefusedError(NOT_ASKED);
    });
    expect(
      await call("computer_read_file", { path: "src/a.ts" }),
    ).toMatchObject({ ok: false, skipped: true });
    expect(skipped).toEqual([{ path: "src/a.ts", reason: "需要先问，已跳过" }]);
  });

  test("another folder is never read, and an offline device stops the round", async () => {
    const { call, calls, aborts } = guard(() => readResult("x"), {
      deviceOnline: () => false,
    });
    expect(
      await call("computer_read_file", { path: "a.ts", root: "folder-1" }),
    ).toMatchObject({ ok: false });
    expect(aborts()).toBe(0);
    expect(await call("computer_read_file", { path: "a.ts" })).toMatchObject({
      ok: false,
    });
    expect(aborts()).toBe(1);
    expect(calls).toEqual([]);
  });

  test("the definitions keep their names, and other tools are left as they are", () => {
    const { tools, guarded } = guard(() => undefined);
    expect(guarded.map((tool) => tool.definition)).toEqual(
      tools.map((tool) => tool.definition),
    );
    expect(guarded.map((tool) => tool.concurrent)).toEqual(
      tools.map((tool) => tool.concurrent),
    );
    expect(guarded.at(-1)).toBe(tools.at(-1) as HeadlessTool);
  });
});
