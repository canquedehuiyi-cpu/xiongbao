import { describe, expect, test } from "bun:test";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { DEFAULT_SENSITIVE_PATHS } from "../src/approvals/policy";
import { NOT_ASKED } from "../src/approvals/service";
import { ApprovalRefusedError } from "../src/approvals/types";
import { DEVICE_PAUSED, DeviceDeliveryError } from "../src/devices/queue";
import { PROJECT_WIKI_LIMITS } from "../src/project-wiki/limits";
import {
  gitignoreMatcher,
  guardReadTools,
  IS_DIRECTORY,
  NO_SUCH_FILE,
  READ_FAILED,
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

/** What the machine lists: the files and folders under `path`, as the runner does (whole subtree). */
function listing(
  files: readonly string[],
  path: unknown,
  truncatedAt = Number.POSITIVE_INFINITY,
) {
  const under = typeof path === "string" && path ? `${path}/` : "";
  const entries: Array<{ path: string; kind: "file" | "folder" }> = [];
  const folders = new Set<string>();
  for (const file of files) {
    if (!file.startsWith(under)) continue;
    const parts = file.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const folder = parts.slice(0, index).join("/");
      if (
        folder.length > under.length - 1 &&
        folder.startsWith(under) &&
        !folders.has(folder)
      ) {
        folders.add(folder);
        entries.push({ path: folder, kind: "folder" });
      }
    }
    entries.push({ path: file, kind: "file" });
  }
  return {
    ok: true,
    path: typeof path === "string" ? path : ".",
    entries: entries.slice(0, truncatedAt),
    truncated: entries.length > truncatedAt,
  };
}

function guard(
  answer: (name: string, args: Record<string, unknown>) => unknown,
  overrides: Partial<ReadGuardContext> = {},
  /** The project's files, when the machine lists them (`computer_list_files` answers from these). */
  files?: readonly string[],
) {
  const { tools, calls } = stubTools((name, args) =>
    files && name === "computer_list_files"
      ? listing(files, args.path)
      : answer(name, args),
  );
  const skipped: Array<{ path: string; reason: string }> = [];
  const aborted: string[] = [];
  const guarded = guardReadTools(tools, {
    sensitive,
    ignored: nothingIgnored,
    maxFileBytes: PROJECT_WIKI_LIMITS.maxFileBytes,
    onSkipped: (path, reason) => skipped.push({ path, reason }),
    takeRead: () => true,
    deviceOnline: () => true,
    abort: (why) => {
      aborted.push(why);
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
  const sent = (name: string) =>
    calls.filter((each) => each.name === name).map((each) => each.args.path);
  return {
    tools,
    guarded,
    calls,
    sent,
    skipped,
    call,
    aborts: () => aborted.length,
    aborted,
  };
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
    const { call, calls, sent, skipped } = guard(
      (_name, args) => readResult(String(args.path)),
      {},
      ["src/a.ts"],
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
    expect(sent("computer_read_file")).toEqual(["src/a.ts"]);
  });

  test("a read over 1MB is dropped", async () => {
    const { call, skipped } = guard(
      () => ({
        ...readResult("big.json", "SECRET BODY"),
        bytes: 1_048_577,
      }),
      {},
      ["big.json"],
    );
    const answer = await call("computer_read_file", { path: "big.json" });
    expect(answer).toMatchObject({ ok: false, error: TOO_LARGE });
    expect(JSON.stringify(answer)).not.toContain("SECRET BODY");
    expect(skipped.map((entry) => entry.path)).toEqual(["big.json"]);
  });

  test("read budget", async () => {
    let taken = 0;
    const { call, sent } = guard(
      (_name, args) => readResult(String(args.path)),
      {
        takeRead: () => {
          taken += 1;
          return taken < 3;
        },
      },
      ["a.ts", "b.ts", "c.ts"],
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
    expect(sent("computer_read_file")).toEqual(["a.ts", "b.ts"]);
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

  test("a folder is not read as a file, and nothing is sent for it", async () => {
    const { call, calls } = guard(() => readResult("x"), {}, ["src/a.ts"]);
    expect(await call("computer_read_file", { path: "src/" })).toEqual({
      ok: false,
      error: IS_DIRECTORY,
    });
    // Nothing reached the machine for the trailing slash.
    expect(calls).toEqual([]);
    // A folder named without its slash is found in the listing.
    expect(await call("computer_read_file", { path: "src" })).toEqual({
      ok: false,
      error: IS_DIRECTORY,
    });
    expect(calls.map((each) => each.name)).toEqual(["computer_list_files"]);
  });

  test("a file that is not there is never asked for, and a folder is listed once", async () => {
    const { call, calls, sent, skipped } = guard(
      (_name, args) => readResult(String(args.path)),
      {},
      ["README.md", "src/a.ts", "src/b.ts"],
    );
    expect(await call("computer_read_file", { path: "package.json" })).toEqual({
      ok: false,
      error: NO_SUCH_FILE,
    });
    expect(
      await call("computer_read_file", { path: "lib/missing.ts" }),
    ).toEqual({ ok: false, error: NO_SUCH_FILE });
    await call("computer_read_file", { path: "src/a.ts" });
    await call("computer_read_file", { path: "src/b.ts" });
    expect(sent("computer_read_file")).toEqual(["src/a.ts", "src/b.ts"]);
    // One listing of the project answered every question; the missing folder was never listed.
    expect(sent("computer_list_files")).toEqual([undefined]);
    expect(await call("computer_list_files", { path: "lib" })).toMatchObject({
      ok: false,
    });
    expect(
      await call("computer_glob", { pattern: "*", path: "nope" }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await call("computer_grep", { pattern: "a", path: "nope.ts" }),
    ).toMatchObject({
      ok: false,
    });
    expect(calls.filter((each) => each.args.path === "lib")).toEqual([]);
    expect(calls.filter((each) => each.args.path === "nope")).toEqual([]);
    // Not there is not "not read": the page's list of unread files stays empty.
    expect(skipped).toEqual([]);
  });

  test("a cut-off listing is walked down; a path it cannot settle is read as asked", async () => {
    const files = [
      ...Array.from({ length: 10 }, (_, index) => `aaa/${index}.ts`),
      "src/deep/a.ts",
    ];
    const { tools } = stubTools(() => undefined);
    const calls: Array<{ name: string; path: unknown }> = [];
    const guarded = guardReadTools(
      tools.map((tool) => ({
        ...tool,
        execute: async (args) => {
          const path = (args as Record<string, unknown>).path;
          // A listing of the root carries no path; it is recorded as null, which toEqual checks.
          calls.push({ name: tool.definition.name, path: path ?? null });
          if (tool.definition.name === "computer_list_files")
            // The root is cut off after the first few entries; deeper folders are listed whole.
            return listing(files, path, path ? Number.POSITIVE_INFINITY : 3);
          return readResult(String(path));
        },
      })),
      {
        sensitive,
        ignored: nothingIgnored,
        maxFileBytes: PROJECT_WIKI_LIMITS.maxFileBytes,
        onSkipped: () => undefined,
        takeRead: () => true,
        deviceOnline: () => true,
        abort: () => undefined,
      },
    );
    const read = (path: string) =>
      guarded
        .find((tool) => tool.definition.name === "computer_read_file")
        ?.execute(
          { path },
          { toolCallId: "c", signal: new AbortController().signal },
        );
    // aaa is in the cut-off listing, so it is listed in turn and settles the question.
    expect(await read("aaa/9.ts")).toMatchObject({ ok: true });
    expect(await read("aaa/missing.ts")).toEqual({
      ok: false,
      error: NO_SUCH_FILE,
    });
    // src is not in the cut-off listing: it cannot be settled, and the read goes as asked.
    expect(await read("src/deep/a.ts")).toMatchObject({ ok: true });
    expect(calls).toEqual([
      { name: "computer_list_files", path: null },
      { name: "computer_list_files", path: "aaa" },
      { name: "computer_read_file", path: "aaa/9.ts" },
      { name: "computer_read_file", path: "src/deep/a.ts" },
    ]);
  });

  test("a read that fails is noted as not read", async () => {
    const { call, skipped, aborts } = guard(
      (name) => {
        if (name === "computer_read_file") throw new Error("permission denied");
        return undefined;
      },
      {},
      ["src/a.ts"],
    );
    expect(
      await call("computer_read_file", { path: "src/a.ts" }),
    ).toMatchObject({
      ok: false,
      skipped: true,
    });
    expect(skipped).toEqual([{ path: "src/a.ts", reason: READ_FAILED }]);
    expect(aborts()).toBe(0);
  });

  test("a paused device stops the round", async () => {
    const { call, aborted, skipped } = guard(
      (name) => {
        if (name === "computer_read_file")
          throw new DeviceDeliveryError(DEVICE_PAUSED, false);
        return undefined;
      },
      {},
      ["src/a.ts"],
    );
    expect(
      await call("computer_read_file", { path: "src/a.ts" }),
    ).toMatchObject({
      ok: false,
    });
    expect(aborted).toEqual(["paused"]);
    expect(skipped).toEqual([]);
    // Paused while the guard lists, too.
    const listing = guard(() => {
      throw new DeviceDeliveryError(DEVICE_PAUSED, false);
    });
    await listing.call("computer_read_file", { path: "src/a.ts" });
    expect(listing.aborted).toEqual(["paused"]);
    expect(listing.sent("computer_read_file")).toEqual([]);
  });
});
