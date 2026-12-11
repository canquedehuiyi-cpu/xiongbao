import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Tailwind only ships the classes it can see, and Streamdown's markup (code colours, tables, block
 * spacing) lives in a dependency the stylesheet points Tailwind at with `@source`. Where the
 * dependency is installed moves with the lockfile: since the chat runtime nests its own Streamdown 1.x, the
 * app's 2.x is hoisted to the repository's `node_modules`, and a path to `app/node_modules` found
 * nothing, so the build shipped none of Streamdown's classes. Each package must be reached by a path
 * that finds the copy the app actually imports.
 */
const APP = resolve(import.meta.dir, "..");
const STYLES = join(APP, "src/styles.css");

const scanned = [
  ...readFileSync(STYLES, "utf8").matchAll(/@source\s+"([^"]+)"/g),
]
  .map((match) => match[1] as string)
  .map((glob) => resolve(dirname(STYLES), glob))
  // Compared by real path: a worktree's node_modules may be a link to another checkout's.
  .flatMap((path) =>
    existsSync(dirname(path))
      ? [
          join(
            realpathSync(dirname(path)),
            path.slice(dirname(path).length + 1),
          ),
        ]
      : [],
  );

for (const name of ["streamdown", "@streamdown/code"]) {
  test(`${name} as the app resolves it is scanned by an @source`, () => {
    const packageDir = dirname(
      Bun.resolveSync(`${name}/package.json`, join(APP, "src")),
    );
    expect(scanned).toContain(join(realpathSync(packageDir), "dist/*.js"));
  });
}
