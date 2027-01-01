import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";

/*
 * The image carries the server as bundled files in /app/server/dist and keeps one shim at each path an
 * operator, a Helm chart or the manual runs by name (`bun scripts/migrate.ts` from /app/server). A shim
 * is ONE `import` line. Logic in a shim would be code the bundle does not have, and that no test of the
 * source ever runs.
 */
const root = join(import.meta.dir, "../..");
const shimRoot = join(root, "docker/server-shims");
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

const shims = filesUnder(shimRoot).map((path) => relative(shimRoot, path));
// The source file each shim stands in for is the same path in the repository.
const bundled = [
  ...dockerfile.matchAll(/^\s+bundle (\S+) ([\w-]+)(?: (main))?;?(?: \\)?$/gm),
].map((m) => ({ source: m[1] ?? "", name: m[2] ?? "", main: m[3] === "main" }));

describe("server shims", () => {
  test("every path the chart, compose file and manual name has a shim", () => {
    expect(shims.sort()).toEqual([
      "scripts/composio-smoke.ts",
      "server/scripts/check-account-only.ts",
      "server/scripts/cull-idle-computers.ts",
      "server/scripts/cull-staged-attachments.ts",
      "server/scripts/fire-routines.ts",
      "server/scripts/grant-admin.ts",
      "server/scripts/migrate.ts",
    ]);
  });

  test("every `bun scripts/….ts` the deployment docs run in /app/server has a shim", () => {
    // 只用邮箱密码登录的部署要在容器里执行 grant-admin.ts 指定首位管理员；镜像里没有这个文件，
    // 手册里的命令就跑不起来，注册的账号永远不是管理员。
    const docs = [
      join(root, "docs/deployment-xiongbao.md"),
      join(root, "../docs/deployment/image-variants.md"),
    ];
    const run = docs.flatMap((doc) =>
      [
        ...readFileSync(doc, "utf8").matchAll(
          /cd \/app\/server && bun (scripts\/[\w-]+\.ts)/g,
        ),
      ].map((m) => `server/${m[1]}`),
    );
    expect(run).toContain("server/scripts/grant-admin.ts");
    for (const script of run) expect(shims).toContain(script);
  });

  test.each(shims)("%s is exactly one import of its bundle", (shim) => {
    const text = readFileSync(join(shimRoot, shim), "utf8");
    const entry = bundled.find((b) => b.source === shim);
    expect(entry, `${shim} has no bundle line in the Dockerfile`).toBeDefined();
    // One line, ending in a newline, nothing else: no comment, no argument handling, no exit.
    expect(text.split("\n")).toHaveLength(2);
    const target = posix.join(
      dirname(shim),
      /^import "(.+)";$/.exec(text.trimEnd())?.[1] ?? "no-import",
    );
    expect(target).toBe(`server/dist/${entry?.name}.js`);
  });

  test("the server entry itself is bundled to dist/server.js and the api starts it", () => {
    // production-entry.ts, not index.ts: it loads `eventsource` as ESM before the rest. Two bundles of
    // the server would leave it open which one the api starts.
    expect(
      bundled
        .filter((b) => b.source.startsWith("server/src/"))
        .map((b) => [b.source, b.name]),
    ).toEqual([["server/src/production-entry.ts", "server"]]);
    expect(
      readFileSync(join(root, "docker/s6/s6-rc.d/api/run"), "utf8"),
    ).toContain("/usr/local/bin/bun dist/server.js");
  });

  test("an entry guarded by import.meta.main is bundled with it defined", () => {
    // An imported module is never `main`: without the define a shim would load the bundle, do
    // nothing and exit 0.
    for (const entry of bundled) {
      const guarded = readFileSync(join(root, entry.source), "utf8").includes(
        "if (import.meta.main)",
      );
      expect(entry.main, entry.source).toBe(guarded);
    }
  });
});
