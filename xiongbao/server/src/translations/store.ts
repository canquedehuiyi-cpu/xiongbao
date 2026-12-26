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
 * Chinese for the texts somebody just asked to have translated: what is known already comes from the
 * cache, the rest is asked of the model now, inside their request, and kept. A batch the model fails
 * on is left out of the answer, so the screen can say so and offer it again.
 */
export async function translateNow(
  store: TranslationStore,
  translate: Translate,
  texts: readonly string[],
): Promise<Record<string, string>> {
  const known = await store.chineseFor(texts);
  const missing = texts.filter(
    (text) => needsChinese(text) && known[text] === undefined,
  );
  for (const batch of translationBatches(missing)) {
    try {
      const answers = await translate(batch);
      for (const [index, source] of batch.entries()) {
        const answer = answers[index]?.trim();
        if (!answer) continue;
        await store.record(source, answer);
        known[source] = answer;
      }
    } catch (error) {
      // The reason only: the text itself may be somebody's own skill.
      console.warn(
        `[translations] ${batch.length} text(s) could not be translated:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return known;
}
