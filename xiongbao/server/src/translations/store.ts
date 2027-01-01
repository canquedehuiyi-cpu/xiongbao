import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { textTranslations } from "../db/schema";
import { needsChinese, sourceHash, translationBatches } from "./text";
import type { Translate } from "./translator";

const LOCALE = "zh-CN";

/**
 * The Chinese-text cache (migration 0145). Deployment-wide: it holds no tenant's rows, only
 * sentences keyed by their own hash, and is reached only with texts the caller could already read.
 *
 * SHARED TEXTS ONLY. What somebody wrote or added for themselves is neither looked up here nor kept
 * here: a second person whose own text happens to be the same would be shown a translation made for the
 * first. {@link translateOnly} answers the person who asked and forgets it.
 *
 * There is no queue. Reading never asks a model and never writes: a text is sent to one only by the
 * request of the person who pressed 「翻译成中文」 on it ({@link translateNow}). Rows an older version
 * queued while somebody merely looked at a page have no `translated`, and nothing picks them up.
 */
export type TranslationStore = {
  /** The Chinese versions of these texts that exist, keyed by the original text. */
  chineseFor(texts: Iterable<string>): Promise<Record<string, string>>;
  record(source: string, translated: string): Promise<void>;
};

export function createTranslationStore(database: Database): TranslationStore {
  return {
    async chineseFor(texts) {
      const wanted = new Map<string, string>();
      for (const text of texts) {
        if (needsChinese(text)) wanted.set(sourceHash(text), text);
      }
      if (wanted.size === 0) return {};
      const rows = await database
        .select({
          hash: textTranslations.sourceHash,
          translated: textTranslations.translated,
        })
        .from(textTranslations)
        .where(
          and(
            eq(textTranslations.locale, LOCALE),
            inArray(textTranslations.sourceHash, [...wanted.keys()]),
            isNotNull(textTranslations.translated),
          ),
        );
      const chinese: Record<string, string> = {};
      for (const row of rows) {
        const source = wanted.get(row.hash);
        if (source !== undefined && row.translated) {
          chinese[source] = row.translated;
        }
      }
      return chinese;
    },

    async record(source, translated) {
      await database
        .insert(textTranslations)
        .values({
          sourceHash: sourceHash(source),
          locale: LOCALE,
          source,
          translated,
          translatedAt: sql`now()`,
        })
        .onConflictDoUpdate({
          target: [textTranslations.sourceHash, textTranslations.locale],
          set: { translated, translatedAt: sql`now()`, lastError: null },
        });
    },
  };
}

/**
 * Chinese for the shared texts somebody just asked to have translated: what is known already comes
 * from the cache, the rest is asked of the model now, inside their request, and kept.
 */
export async function translateNow(
  store: TranslationStore,
  translate: Translate,
  texts: readonly string[],
): Promise<Record<string, string>> {
  const known = await store.chineseFor(texts);
  const answers = await translateOnly(
    translate,
    texts.filter((text) => known[text] === undefined),
  );
  for (const [source, translated] of Object.entries(answers))
    await store.record(source, translated);
  return { ...known, ...answers };
}

/**
 * Chinese for these texts, asked of the model now and kept nowhere. A batch the model fails on is left
 * out of the answer, so the screen can say so and offer it again.
 */
export async function translateOnly(
  translate: Translate,
  texts: readonly string[],
): Promise<Record<string, string>> {
  const chinese: Record<string, string> = {};
  for (const batch of translationBatches(texts.filter(needsChinese))) {
    try {
      const answers = await translate(batch);
      for (const [index, source] of batch.entries()) {
        const answer = answers[index]?.trim();
        if (answer) chinese[source] = answer;
      }
    } catch (error) {
      // The reason only: the text itself may be somebody's own skill.
      console.warn(
        `[translations] ${batch.length} text(s) could not be translated:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return chinese;
}
