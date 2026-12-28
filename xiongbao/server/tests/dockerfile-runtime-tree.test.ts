import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dockerfile = readFileSync(
  join(import.meta.dir, "../../Dockerfile"),
  "utf8",
);
// Only the final stage ships: what a builder stage copies says nothing about the image.
const runtime = dockerfile.split(/^FROM\s.*$/m).pop() ?? "";
// Whitespace and flags (--chown, --link) say nothing about WHAT is copied: compare source and target only.
const copies = runtime
  .split("\n")
  .filter((line) => /^COPY\s/.test(line))
  .map((line) =>
    line
      .trim()
      .split(/\s+/)
      .filter(
        (word, index) =>
          index === 0 || !word.startsWith("--") || word.startsWith("--from="),
      )
      .join(" "),
  );

describe("the runtime image's tree", () => {
  test("the runtime stage no longer copies the whole server directory from the build context", () => {
    expect(copies).not.toContain("COPY server server");
    expect(copies).not.toContain("COPY shared shared");
    expect(copies).not.toContain("COPY toolkit toolkit");
    expect(copies).not.toContain("COPY examples examples");
    expect(
      copies.some((line) =>
        /^COPY --from=runtime-src\s.*\sserver\/?$/.test(line),
      ),
    ).toBe(true);
  });

  test("a runtime-src stage deletes the tests, docs and non-tenant examples", () => {
    const stage =
      dockerfile.split(/^FROM\s/m).find((s) => s.includes("AS runtime-src")) ??
      "";
    expect(stage).not.toBe("");
    for (const gone of [
      "server/tests",
      "server/docs",
      "server/tsconfig.tests.json",
      "toolkit/tests",
    ])
      expect(stage, gone).toContain(gone);
    expect(stage).toContain("-delete");
    // Unit tests beside the shared and browser sources go by name, not by directory.
    expect(stage).toMatch(
      /find shared agent-computer\/src -type f -name '\*\.test\.ts' -delete/,
    );
    // An examples directory survives exactly when it is a tenant package, i.e. carries a brand.yaml.
    expect(stage).toMatch(
      /find examples -mindepth 1 -maxdepth 1 -type d ! -exec test -f '\{\}\/brand\.yaml'/,
    );
  });

  test("the build identity is XIONGBAO_BUILD_*", () => {
    expect(dockerfile).toContain("ARG XIONGBAO_BUILD_VERSION");
  });

  test("an unset build argument cannot erase a run-time XIONGBAO_BUILD_* (none is baked into ENV)", () => {
    // An unset ARG still becomes an EMPTY variable. Baked into ENV, it would stand in for the identity
    // the deployment supplies at run time.
    expect(dockerfile).not.toMatch(/^ENV\s+XIONGBAO_BUILD_/m);
    expect(dockerfile).not.toMatch(/^\s+XIONGBAO_BUILD_\w+=\$\{/m);
  });

  test("one RUN writes the build arguments that are set into the defaults file, and refuses a line break", () => {
    // The RUN as the shell sees it: continuation lines joined, the image's path swapped for a temp file.
    const lines = runtime.split("\n");
    const instructions: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^RUN\s/.test(lines[i] ?? "")) continue;
      let text = "";
      for (; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (!line.endsWith("\\")) {
          text += line;
          break;
        }
        text += `${line.slice(0, -1)}\n`;
      }
      instructions.push(text.replace(/^RUN\s+/, ""));
    }
    const writers = instructions.filter((r) =>
      r.includes("/etc/xiongbao/defaults.env"),
    );
    expect(writers.length).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "build-defaults-"));
    try {
      const file = join(dir, "defaults.env");
      const script = (writers[0] ?? "").replaceAll(
        "/etc/xiongbao/defaults.env",
        file,
      );
      const run = (args: Record<string, string>) => {
        writeFileSync(file, "RLS_ENFORCE=refuse\n");
        const result = spawnSync("sh", ["-c", script], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...args },
          encoding: "utf8",
        });
        return { status: result.status, text: readFileSync(file, "utf8") };
      };
      expect(run({})).toEqual({ status: 0, text: "RLS_ENFORCE=refuse\n" });
      expect(
        run({
          XIONGBAO_BUILD_VERSION: "0.2.11",
          XIONGBAO_BUILD_COMMIT: "",
          XIONGBAO_BUILD_CHANNEL: "stable",
        }),
      ).toEqual({
        status: 0,
        text: "RLS_ENFORCE=refuse\nBUILD_VERSION=0.2.11\nBUILD_CHANNEL=stable\n",
      });
      const broken = run({
        XIONGBAO_BUILD_VERSION: "0.2.11\nRLS_ENFORCE=warn",
      });
      expect(broken.status).not.toBe(0);
      expect(broken.text).toBe("RLS_ENFORCE=refuse\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("server-bundle compiles production-entry.ts with eventsource as a runtime dependency", async () => {
    const bundleStage =
      dockerfile
        .split(/^FROM\s/m)
        .find((s) => s.includes("AS server-bundle")) ?? "";
    expect(bundleStage).toContain(
      "bundle server/src/production-entry.ts server;",
    );
    expect(bundleStage).not.toContain("bundle server/src/index.ts server;");

    const serverPkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
    };
    expect(serverPkg.dependencies?.eventsource).toBeTruthy();

    const serverRoot = join(import.meta.dir, "..");
    const scratch = mkdtempSync(join(serverRoot, ".bundled-entry-"));
    try {
      const built = await Bun.build({
        entrypoints: [join(serverRoot, "src/production-entry.ts")],
        target: "bun",
        minify: true,
        packages: "external",
        outdir: scratch,
        naming: "server.js",
      });
      if (!built.success) throw new AggregateError(built.logs, "bundle failed");
      expect(built.outputs).toHaveLength(1);

      const bundledPath = join(scratch, "server.js");
      const bundledCode = readFileSync(bundledPath, "utf8");
      expect(bundledCode).toMatch(/import\s*"eventsource"/);
      expect(bundledCode).not.toMatch(/import\(["']\.\/index(?:\.ts)?["']\)/);

      // Run the bundled artifact directly from server/ without ROLE_WRITER_DATABASE_URL:
      // it must fail cleanly at the configuration boundary before opening any DB connection.
      const proc = Bun.spawn({
        cmd: [process.execPath, bundledPath],
        cwd: serverRoot,
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL:
            "postgres://application_fixture:synthetic@127.0.0.1:1/xiongbao",
          KEY_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          XIONGBAO_SINGLE_USER: "true",
          TENANT_PACKAGE_DIR: "../examples/xiongbao",
          PORT: "39997",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 15_000);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const output = `${stdout}\n${stderr}`;
        expect(exitCode).not.toBe(0);
        expect(output).toContain("ROLE_WRITER_DATABASE_URL is required");
        expect(output).not.toContain("Cannot find module");
        expect(output).not.toContain("require() async module");
      } finally {
        clearTimeout(timer);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
