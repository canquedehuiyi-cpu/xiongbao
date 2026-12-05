/**
 * 判分：项目说明书对比题。夹具是一个小仓库（`fixtures/project-wiki/`），问题是「插件授权是在哪实现的，改它要动哪些文件」，
 * 员工把答案写进 `answer.md`。金标（`gold/project-wiki.json`）是 3 个文件的路径；答案里把这 3 个路径文字都点到才算答对。
 * 有无说明书两次用同一个判法，再由 `records.ts` 的 `wikiSaving` 比工具调用次数。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CheckResult,
  check,
  GOLD_DIR,
  readText,
  result,
  runCheckCli,
} from "./lib";

export const WIKI_ANSWER_FILE = "answer.md";

export function wikiGoldFiles(): string[] {
  const gold = JSON.parse(
    readFileSync(join(GOLD_DIR, "project-wiki.json"), "utf8"),
  ) as { files: string[] };
  return gold.files;
}

export function checkProjectWiki(dir: string): CheckResult {
  const answer = readText(join(dir, WIKI_ANSWER_FILE));
  const checks = [
    check(`${WIKI_ANSWER_FILE} 存在`, answer !== null && answer.trim() !== ""),
    ...wikiGoldFiles().map((path) =>
      check(`答案点名了 ${path}`, answer?.includes(path) ?? false),
    ),
  ];
  return result("project-wiki", checks);
}

if (import.meta.main) await runCheckCli("project-wiki", checkProjectWiki);
