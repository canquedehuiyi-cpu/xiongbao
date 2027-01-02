import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = join(import.meta.dir, "../..");

/*
 * The server image (compose's `server/Dockerfile`) copies single files out of `agent-computer/src`
 * rather than the directory. Any runtime import (direct or transitive) pointing to a file the final
 * stage does not copy dies on startup, and no unit test runs inside that image.
 */
function finalStageCopyEntries(dockerfile: string): string[] {
  // Only the final stage ships.
  const finalStage = dockerfile.split(/^FROM\s.*$/m).pop() ?? "";
  return finalStage
    .split("\n")
    .filter((line) => /^COPY\s/.test(line))
    .flatMap((line) => {
      const tokens = line
        .trim()
        .split(/\s+/)
        .filter(
          (word, index) =>
            index === 0 || !word.startsWith("--") || word.startsWith("--from="),
        );
      // Skip `COPY --from=<stage> <src> <dst>` build-stage artifacts; track source-tree paths.
      const hasFrom = tokens.some((word) => word.startsWith("--from="));
      return hasFrom ? [] : tokens.slice(1, -1);
    });
}

function finalStageCopiedDestinations(dockerfile: string): string[] {
  const finalStage = dockerfile.split(/^FROM\s.*$/m).pop() ?? "";
  return finalStage
    .split("\n")
    .filter((line) => /^COPY\s/.test(line))
    .map((line) => line.trim().split(/\s+/).at(-1) ?? "")
    .filter(Boolean)
    .map((dest) => dest.replace(/\/+$/, ""));
}

function copiedAgentComputerFiles(dockerfile: string): string[] {
  return finalStageCopyEntries(dockerfile).filter((path) =>
    path.startsWith("agent-computer/src/"),
  );
}

function runtimeImportsOf(absFile: string): string[] {
  const source = readFileSync(absFile, "utf8");
  const loader = absFile.endsWith(".tsx")
    ? "tsx"
    : absFile.endsWith(".mjs") || absFile.endsWith(".js")
      ? "js"
      : "ts";
  const transpiler = new Bun.Transpiler({ loader });
  return transpiler
    .scanImports(source)
    .filter(
      (entry) =>
        entry.kind === "import-statement" ||
        entry.kind === "require-call" ||
        entry.kind === "dynamic-import",
    )
    .map((entry) => entry.path);
}

function resolveWithExtensions(basePath: string): string | null {
  for (const ext of [
    "",
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    "/index.ts",
    "/index.js",
  ]) {
    const candidate = basePath + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function walkSourceFiles(dir: string, skipDirs = new Set<string>()): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full, skipDirs));
      continue;
    }
    if (
      /\.(ts|tsx|js|mjs)$/.test(entry.name) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      results.push(full);
    }
  }
  return results;
}

describe("the server image's runtime dependency tree", () => {
  const dockerfile = readFileSync(join(root, "server/Dockerfile"), "utf8");
  const copySources = finalStageCopyEntries(dockerfile);
  const copyDestinations = finalStageCopiedDestinations(dockerfile);
  const copiedAgentComputer = copiedAgentComputerFiles(dockerfile);

  const isCopied = (relPath: string): boolean => {
    const normalized = relPath.replaceAll("\\", "/");
    if (copySources.includes(normalized)) return true;
    return copySources.some(
      (entry) =>
        !entry.startsWith("agent-computer/") &&
        (normalized === entry || normalized.startsWith(`${entry}/`)),
    );
  };

  test("it copies the core runtime directories and at least egress rules", () => {
    for (const dest of [
      "node_modules",
      "server",
      "shared",
      "toolkit",
      "examples",
      "worker/package.json",
      "worker/src",
      "app/dist",
    ]) {
      expect(copyDestinations, dest).toContain(dest);
    }
    expect(copiedAgentComputer).toContain("agent-computer/src/egress.ts");
  });

  test("every runtime relative import from server, scripts, worker, toolkit, shared, and copied agent-computer files is copied and exists", () => {
    const queue = [
      ...walkSourceFiles(join(root, "server/src"), new Set(["tests"])),
      ...walkSourceFiles(join(root, "server/scripts"), new Set(["tests"])),
      ...walkSourceFiles(join(root, "worker/src"), new Set(["tests"])),
      ...walkSourceFiles(join(root, "toolkit/src"), new Set(["tests"])),
      ...walkSourceFiles(join(root, "shared"), new Set(["tests", "fixtures"])),
      ...copiedAgentComputer.map((rel) => join(root, rel)),
    ];
    const visited = new Set<string>();
    const missing: Array<{
      from: string;
      specifier: string;
      resolved: string;
    }> = [];
    const broken: Array<{ from: string; specifier: string }> = [];

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (!existsSync(current)) continue;

      const fromRel = relative(root, current).replaceAll("\\", "/");
      for (const specifier of runtimeImportsOf(current)) {
        if (specifier.startsWith(".")) {
          const targetBase = resolve(dirname(current), specifier);
          const resolved = resolveWithExtensions(targetBase);
          if (!resolved) {
            broken.push({ from: fromRel, specifier });
            continue;
          }
          const targetRel = relative(root, resolved).replaceAll("\\", "/");
          if (!isCopied(targetRel)) {
            missing.push({ from: fromRel, specifier, resolved: targetRel });
          } else if (
            /\.(ts|tsx|js|mjs)$/.test(resolved) &&
            !visited.has(resolved)
          ) {
            queue.push(resolved);
          }
        } else if (specifier.startsWith("@xiongbao/")) {
          const [, pkg, ...rest] = specifier.split("/");
          const sub = rest.join("/");
          const targetBase =
            pkg === "shared"
              ? join(root, "shared", sub)
              : pkg === "toolkit"
                ? join(root, "toolkit/src", sub)
                : null;
          if (!targetBase) {
            missing.push({
              from: fromRel,
              specifier,
              resolved: `${pkg}/${sub}`,
            });
            continue;
          }
          const resolved = resolveWithExtensions(targetBase);
          if (!resolved) {
            broken.push({ from: fromRel, specifier });
            continue;
          }
          const targetRel = relative(root, resolved).replaceAll("\\", "/");
          if (!isCopied(targetRel)) {
            missing.push({ from: fromRel, specifier, resolved: targetRel });
          }
        }
      }
    }

    expect(broken).toEqual([]);
    expect(missing).toEqual([]);
  });

  test("server/Dockerfile copies every agent-computer/src runtime file imported transitively", () => {
    const queue = [...copiedAgentComputer.map((rel) => join(root, rel))];
    const visited = new Set<string>();
    const missingSiblings: Array<{ file: string; sibling: string }> = [];

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const fromRel = relative(root, current).replaceAll("\\", "/");
      for (const specifier of runtimeImportsOf(current)) {
        if (!specifier.startsWith(".")) continue;
        const resolved = resolveWithExtensions(
          resolve(dirname(current), specifier),
        );
        expect(resolved, `${fromRel} -> ${specifier}`).not.toBeNull();
        const targetRel = relative(root, resolved!).replaceAll("\\", "/");
        if (targetRel.startsWith("agent-computer/src/")) {
          if (!copiedAgentComputer.includes(targetRel)) {
            missingSiblings.push({ file: fromRel, sibling: targetRel });
          } else if (!visited.has(resolved!)) {
            queue.push(resolved!);
          }
        } else {
          expect(isCopied(targetRel), `${fromRel} -> ${targetRel}`).toBe(true);
        }
      }
    }

    expect(missingSiblings).toEqual([]);
  });
});
