import { and, eq, isNull, sql } from "drizzle-orm";
import { parseProvenance } from "../../../shared/project-wiki";
import type { Database } from "../db/client";
import {
  knowledgeNotebooks,
  knowledgeSources,
} from "../db/schema/knowledge-foundations";
import { excerptsOf, inActorTenant } from "../knowledge/store";

/**
 * 在一本项目说明书里搜（规格 §5.4）：员工问「插件授权是在哪实现的」，答出哪几页。
 *
 * 不走知识库绑定（`knowledge_bindings`）：说明书跟着项目走，不跟着员工走，书是不是绑给了员工不影响。只搜这
 * 一本里的说明书页和经验，人另放的普通资料和别的知识库都不搜。在项目主人自己的帧里读。
 *
 * 问句拆成词：按空白和标点切（路径里的 `.`、`/`、`_`、`-` 留在词里，好搜 `routes.ts`），汉字串去掉
 * 「在哪」「怎么」这类虚词后切成相邻两字的词。每个词命中标题 +3、摘要 +2、出处路径 +2、正文 +1；先比命中的
 * 词数，再比分数，取前 8 页，每页一段摘录。
 */

export type WikiHit = {
  sourceId: string;
  title: string;
  summary: string;
  cites: string[];
  excerpt: string;
  score: number;
};

const MAX_HITS = 8;
const MAX_TERMS = 32;
const STOP_PHRASES = ["在哪", "哪里", "怎么", "如何", "实现"];
const STOP_CHARS = /[的是了吗]/gu;
const HAN = /\p{Script=Han}+/gu;
/** Whitespace and punctuation, except the four that hold a path together. */
const SEPARATORS = /[\s\p{P}\p{S}]+/u;
const PATH_CHARS = /[./_-]/u;

/** The terms of a question, lowercased, without duplicates. */
function searchTerms(query: string): string[] {
  const terms: string[] = [];
  const add = (term: string) => {
    if (term && !terms.includes(term) && terms.length < MAX_TERMS)
      terms.push(term);
  };
  for (const word of splitWord(query.toLowerCase())) {
    let last = 0;
    for (const match of word.matchAll(HAN)) {
      add(trimPath(word.slice(last, match.index)));
      for (const run of withoutStopWords(match[0])) {
        const chars = [...run];
        if (chars.length === 1) add(run);
        for (let at = 0; at + 1 < chars.length; at += 1)
          add(`${chars[at]}${chars[at + 1]}`);
      }
      last = match.index + match[0].length;
    }
    add(trimPath(word.slice(last)));
  }
  return terms;
}

/** A word split at punctuation that is not a path character between two word characters. */
function splitWord(word: string): string[] {
  const parts: string[] = [];
  let current = "";
  const chars = [...word];
  chars.forEach((char, at) => {
    const separator = SEPARATORS.test(char);
    const inPath =
      PATH_CHARS.test(char) &&
      /[\p{L}\p{N}]/u.test(chars[at - 1] ?? "") &&
      /[\p{L}\p{N}]/u.test(chars[at + 1] ?? "");
    if (separator && !inPath) {
      parts.push(current);
      current = "";
    } else current += char;
  });
  parts.push(current);
  return parts.filter(Boolean);
}

const trimPath = (text: string) => text.replace(/^[./_-]+|[./_-]+$/gu, "");

/** A run of Han characters with the stop words taken out, as the pieces either side of them. */
function withoutStopWords(run: string): string[] {
  let text = run;
  for (const phrase of STOP_PHRASES) text = text.replaceAll(phrase, " ");
  return text.replace(STOP_CHARS, " ").split(" ").filter(Boolean);
}

export async function searchProjectWiki(
  database: Database,
  personId: string,
  notebookId: string,
  query: string,
): Promise<WikiHit[]> {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  return inActorTenant(personId, async () => {
    const rows = await database
      .select({
        sourceId: knowledgeSources.id,
        title: knowledgeSources.title,
        content: knowledgeSources.content,
        provenance: knowledgeSources.provenance,
      })
      .from(knowledgeSources)
      .innerJoin(
        knowledgeNotebooks,
        eq(knowledgeNotebooks.id, knowledgeSources.notebookId),
      )
      .where(
        and(
          eq(knowledgeSources.notebookId, notebookId),
          eq(knowledgeSources.tenantId, personId),
          eq(knowledgeSources.ownerUserId, personId),
          eq(knowledgeNotebooks.ownerUserId, personId),
          isNull(knowledgeNotebooks.deletedAt),
          sql`${knowledgeNotebooks.projectWiki} IS NOT NULL`,
          sql`${knowledgeSources.provenance} ->> 'role' IN ('wiki', 'lesson')`,
        ),
      );
    const ranked: Array<WikiHit & { matched: number }> = [];
    for (const row of rows) {
      const provenance = parseProvenance(row.provenance);
      if (!provenance) continue;
      const title = row.title.toLowerCase();
      const summary = provenance.summary.toLowerCase();
      const cites = provenance.cites.map((cite) => cite.toLowerCase());
      const content = row.content.toLowerCase();
      let matched = 0;
      let score = 0;
      let firstInContent: string | undefined;
      for (const term of terms) {
        let points = 0;
        if (title.includes(term)) points += 3;
        if (summary.includes(term)) points += 2;
        if (cites.some((cite) => cite.includes(term))) points += 2;
        if (content.includes(term)) {
          points += 1;
          firstInContent ??= term;
        }
        if (points > 0) matched += 1;
        score += points;
      }
      if (matched === 0) continue;
      ranked.push({
        sourceId: row.sourceId,
        title: row.title,
        summary: provenance.summary,
        cites: provenance.cites,
        excerpt:
          (firstInContent
            ? excerptsOf(row.content, firstInContent, 1)[0]
            : undefined) ?? opening(row.content),
        score,
        matched,
      });
    }
    return ranked
      .sort(
        (a, b) =>
          b.matched - a.matched ||
          b.score - a.score ||
          (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
      )
      .slice(0, MAX_HITS)
      .map(({ matched: _matched, ...hit }) => hit);
  });
}

/** The start of a page, for a hit on its title, summary or path only. */
function opening(content: string): string {
  const chars = [...content];
  return chars.length > 320 ? `${chars.slice(0, 320).join("")}…` : content;
}
