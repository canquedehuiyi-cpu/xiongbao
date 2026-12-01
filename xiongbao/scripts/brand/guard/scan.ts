import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { ALLOWLIST_FIELDS, decodeList } from "./encoded";
import { LIBRARY_LOWER, OLD_NAME } from "./words";

/*
 * The brand guard, one rule: a protected word (words.ts) anywhere in the source fails, comments, tests,
 * docs, scripts and CI included. The only lines let through are
 *
 *   - a third-party package specifier (`@<library>/react-core/v2` in an import, a mock, a config), and
 *     every line of an import or re-export statement from such a package: a name the library exports
 *     stands there only to be renamed with `as` (`use<Library> as useChatRuntime`);
 *   - a line holding an entry of brand-leak-allowlist.json, matched by file path and exact text:
 *     `dependency` (what the library itself defines and no import can rename: a wire field or protocol
 *     string, an environment variable it reads, a property of an object it returns, a CSS class it draws), `licence` (the MIT
 *     copyright line THIRD-PARTY-NOTICES.md opens with, and only there) and `kept` (an old value written
 *     into data or registered in a system this release cannot rewrite, kept by an explicit ruling).
 *
 * An entry that stops matching fails too, so the list only shrinks.
 *
 * Nothing is exempt by path: the guard's own code, its word list (words.ts) and its lists (the allowlist,
 * the artifact word lists) are read like every other file. They hold the protected words ROT13-encoded
 * (encoded.ts), and a test that needs one builds it from words.ts.
 */

// xiongbao/ (this file lives in xiongbao/scripts/brand/guard/).
export const REPO = fileURLToPath(new URL("../../..", import.meta.url));
/** The name of that directory under the repository root, for reading it at a git ref. */
export const PRODUCT_DIR = "xiongbao";

// Global Constraints「绝对不改」: changing any of these corrupts stored data or breaks a peer. Set in
// v0.2.16, with a migration or a check that nothing depended on the earlier spelling; these spellings
// are the ones that must never move again.
export const NEVER_CHANGE = [
  "xiongbao.vault.credential.v2",
  "xiongbao:agent-run",
  "xiongbao-bearer",
  "xiongbao-automation-hook-signing:v1",
  "xiongbao.headless.waiting",
  "xiongbao.ap.local-terminal.v1",
  "<<xiongbao:app-access-request>>",
  "xiongbao:personal-memory",
  "/xiongbao/membership",
  "/xiongbao/deliver",
];

// The crypto / signing / hashing domains: a rename silently invalidates every stored secret,
// token, signature, published key or pseudonymous id, so each must still be spelled verbatim.
export const SIGNING_DOMAINS = [
  "xiongbao.vault.credential.v2",
  "xiongbao:agent-run",
  "xiongbao-bearer",
  "xiongbao-automation-hook-signing:v1",
  "xiongbao web-bot-auth ed25519 v1",
  "xiongbao computer token v1",
];

// Wire headers peers send and read: the server and every managed Bot image must spell them the same.
export const WIRE_HEADERS = ["x-xiongbao-agent-token"];

// The holder is the delivered tenant package's company (brand.ts copyrightLine), read from the package rather than
// spelled here, so renaming the company moves the expected line with it instead of failing on a stale literal.
export const { tenant } = parse(
  readFileSync(join(REPO, "examples/xiongbao/brand.yaml"), "utf8"),
) as {
  tenant: {
    product_name: string;
    english_name?: string;
    short_name?: string;
    company_name?: string;
  };
};
/** The product's own copyright line (server/src/brand.ts, the desktop bundle): the product's company alone. */
export const COPYRIGHT = `Copyright (c) 2026 ${tenant.company_name ?? tenant.product_name}`;

export const escapeRegExp = (s: string) =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A third-party package specifier: what a dependency declaration and an import of it spell, and the
 * directory bun installs that package version into (`@<library>+react-core@1.70.1`).
 */
export const PACKAGE_SPECIFIER = new RegExp(
  String.raw`@${LIBRARY_LOWER}(?:\/[\w./-]*|\+[\w.-]+@[\w.+-]*)`,
  "gi",
);

/** Where the licence paragraph's text lives: THIRD-PARTY-NOTICES.md is generated from it at build time. */
export const LICENCE_FILE = "shared/licence-paragraph.ts";

export const CATEGORIES = ["dependency", "licence", "kept"] as const;
export type Category = (typeof CATEGORIES)[number];
export type AllowEntry = {
  file: string;
  text: string;
  category: Category;
  reason: string;
};

// Every path this module reports is also a key in the allowlist, written with "/". A Windows checkout,
// where `relative()` returns `app\src\…`, would otherwise match none of them.
export const repoPath = (path: string) =>
  relative(REPO, path).replaceAll("\\", "/");

const TEXT_FILE = /\.(ts|tsx|js|mjs|cjs|jsx|rs|json|html|css|svg|cs)$/;

/** Source files under `dir` by extension (the product-name rule and the never-change corpus use it). */
export function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (TEXT_FILE.test(name)) yield path;
  }
}

/**
 * Every file the guard reads: what git tracks or would track under xiongbao/, plus the repository's own
 * `.github/` (reported as `../.github/…`). `.gitignore` keeps node_modules and build output out. bun.lock
 * is the dependency declaration in full and is regenerated, never written by hand.
 */
export function scannedFiles(repo = REPO): string[] {
  const list = (cwd: string, path: string) =>
    execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", path],
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )
      .split("\0")
      .filter(Boolean);
  const top = join(repo, "..");
  const files = [
    ...list(repo, "."),
    ...(existsSync(join(top, ".github"))
      ? list(top, ".github").map((path) => `../${path}`)
      : []),
  ];
  return files.filter((path) => {
    if (path === "bun.lock" || path.endsWith("/bun.lock")) return false;
    const full = join(repo, path);
    return existsSync(full) && statSync(full).isFile();
  });
}

export type Finding = { file: string; number: number; line: string };

/** What survives of one line once the package specifiers and the file's entries are erased. */
function erased(
  line: string,
  entries: AllowEntry[],
  used: Set<AllowEntry>,
): string {
  let rest = line.replace(PACKAGE_SPECIFIER, " ");
  for (const entry of entries)
    if (rest.includes(entry.text)) {
      used.add(entry);
      rest = rest.split(entry.text).join(" ");
    }
  return rest;
}

// What an import or re-export statement may hold, and nothing else: member names, `type`, `as`, commas,
// braces, `* as name`, and the module in quotes. A line that holds anything more is no part of one.
const MODULE = String.raw`["']([^"'\s]+)["']`;
const MEMBER = String.raw`(?:type\s+)?[\w$]+(?:\s+as\s+[\w$]+)?`;
const MEMBERS = String.raw`(?:${MEMBER}(?:\s*,\s*${MEMBER})*\s*,?)?`;
const CLAUSE = String.raw`(?:\{\s*${MEMBERS}\s*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*\{\s*${MEMBERS}\s*\})?)`;
const KEYWORD = String.raw`^\s*(?:import|export)\s+(?:type\s+)?`;
const ONE_LINE = new RegExp(
  String.raw`${KEYWORD}${CLAUSE}\s+from\s+${MODULE}\s*;?\s*$`,
);
const OPENING = new RegExp(
  String.raw`${KEYWORD}(?:[\w$]+\s*,\s*)?\{\s*${MEMBERS}\s*$`,
);
const MEMBER_LINE = new RegExp(String.raw`^\s*${MEMBERS}\s*$`);
const CLOSING = new RegExp(
  String.raw`^\s*${MEMBERS}\s*\}\s*from\s+${MODULE}\s*;?\s*$`,
);
/** Only code has import statements; a document's example of one is text. */
const CODE_FILE = /\.(?:ts|tsx|js|mjs|cjs|jsx)$/;
/** The library's own modules, by the start of the specifier. */
const LIBRARY_MODULE = new RegExp(`^@${LIBRARY_LOWER}/`);

/** Whether each line starts inside a template literal (backticks counted outside quotes and regex classes). */
function templateStarts(lines: string[]): boolean[] {
  let open = false;
  return lines.map((line) => {
    const starts = open;
    const bare = line.replace(/\\./g, "");
    const ticks = (
      (open
        ? bare
        : bare.replace(/"[^"]*"|'[^']*'|(?<=[/|(])\[[^\]]*\]/g, "")
      ).match(/`/g) ?? []
    ).length;
    if (ticks % 2 === 1) open = !open;
    return starts;
  });
}

/**
 * The lines of every import or re-export statement whose module is the library's (`… from "@<library>/…"`),
 * one line or many. A name the library exports may stand there, to be given this code's own name with
 * `as`; anywhere else in the file only that own name is written. Only a whole statement counts: a line
 * that holds anything besides the statement, a line inside a template literal, a statement whose module
 * merely contains the scope, or a multi-line list with a line that is no member gives the exemption up.
 */
export function libraryStatementLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  const inTemplate = templateStarts(lines);
  for (let i = 0; i < lines.length; i++) {
    if (inTemplate[i]) continue;
    const line = lines[i] as string;
    const single = ONE_LINE.exec(line);
    if (single) {
      if (LIBRARY_MODULE.test(single[1] as string)) inside.add(i);
      continue;
    }
    if (!OPENING.test(line)) continue;
    let end = i + 1;
    while (end < lines.length && MEMBER_LINE.test(lines[end] as string)) end++;
    const closing = CLOSING.exec(lines[end] ?? "");
    if (closing === null) continue;
    if (LIBRARY_MODULE.test(closing[1] as string))
      for (let k = i; k <= end; k++) inside.add(k);
    i = end;
  }
  return inside;
}

export type ScanResult = {
  findings: Finding[];
  /** Allowlist entries no line needed: the allowlist must shrink with the source. */
  unused: AllowEntry[];
};

/** The rule over any set of sources, so a fixture goes through exactly what the tree does. */
export function scanSources(
  sources: Iterable<{ path: string; source: () => string }>,
  allow: AllowEntry[],
): ScanResult {
  const findings: Finding[] = [];
  const used = new Set<AllowEntry>();
  for (const { path, source } of sources) {
    const text = source();
    if (!OLD_NAME.test(text)) continue;
    const entries = allow.filter((entry) => entry.file === path);
    const lines = text.split("\n");
    const library = CODE_FILE.test(path)
      ? libraryStatementLines(lines)
      : new Set<number>();
    lines.forEach((line, index) => {
      if (!OLD_NAME.test(line) || library.has(index)) return;
      if (OLD_NAME.test(erased(line, entries, used)))
        findings.push({ file: path, number: index + 1, line: line.trim() });
    });
  }
  return {
    findings,
    unused: allow.filter((entry) => !used.has(entry)),
  };
}

/** Binary files (a NUL byte) say nothing the guard can read. */
function textOf(file: string): string {
  const bytes = readFileSync(join(REPO, file));
  return bytes.includes(0) ? "" : bytes.toString("utf8");
}

export const ALLOWLIST_FILE = join(REPO, "app/tests/brand-leak-allowlist.json");
/** The allowlist as stored (ROT13-encoded, encoded.ts), decoded. */
export const parseAllowlist = (text: string): AllowEntry[] =>
  decodeList<AllowEntry>(JSON.parse(text), ALLOWLIST_FIELDS);
export const readAllowlist = (): AllowEntry[] =>
  parseAllowlist(readFileSync(ALLOWLIST_FILE, "utf8"));

export function scanTree(allow: AllowEntry[] = readAllowlist()): ScanResult {
  return scanSources(
    scannedFiles().map((path) => ({ path, source: () => textOf(path) })),
    allow,
  );
}

/** What is wrong with one entry by itself, as messages; empty when nothing is. */
export function entryProblems(entry: AllowEntry): string[] {
  const where = `${entry.file}: ${entry.text}`;
  const problems: string[] = [];
  if (!CATEGORIES.includes(entry.category))
    problems.push(
      `${where}: category "${entry.category}" 不是 ${CATEGORIES.join(" | ")} 之一`,
    );
  if (!OLD_NAME.test(entry.text))
    problems.push(`${where}: text 本身要带保护词，才说得清放行的是哪一处`);
  if (!entry.reason?.trim()) problems.push(`${where}: 缺 reason`);
  if (entry.category === "licence" && entry.file !== LICENCE_FILE)
    problems.push(`${where}: 许可证段只在 ${LICENCE_FILE}`);
  return problems;
}

// Whole-line comments only: a trailing comment after code still counts. Inside a multi-line template
// literal nothing is a comment: a prompt's Markdown bullets start with `*` too. (The product-name rule
// skips comments; the old-name rule above reads every line.)
export function codeLines(
  source: string,
  templates = true,
): { line: string; number: number }[] {
  const out: { line: string; number: number }[] = [];
  let inBlock = false;
  let inTemplate = false;
  source.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    // Outside a template, backticks inside quotes or a regex character class open nothing.
    const bare = line.replace(/\\./g, "");
    const ticks = templates
      ? (
          (inTemplate
            ? bare
            : bare.replace(/"[^"]*"|'[^']*'|(?<=[/|(])\[[^\]]*\]/g, "")
          ).match(/`/g) ?? []
        ).length
      : 0;
    if (inTemplate) {
      out.push({ line, number: index + 1 });
      if (ticks % 2 === 1) inTemplate = false;
      return;
    }
    if (inBlock) {
      if (trimmed.includes("*/")) inBlock = false;
      return;
    }
    if (/^(\{\s*)?\/\*/.test(trimmed) || trimmed.startsWith("<!--")) {
      if (!trimmed.includes("*/") && !trimmed.includes("-->")) inBlock = true;
      return;
    }
    if (/^(\/\/|\*)/.test(trimmed)) return;
    out.push({ line, number: index + 1 });
    if (ticks % 2 === 1) inTemplate = true;
  });
  return out;
}
