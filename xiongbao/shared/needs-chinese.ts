/** The longest text worth translating for display; anything longer is shown as it was written. */
export const TRANSLATABLE_MAX_CHARACTERS = 6000;

/** How many texts one request to translate may carry (`POST /api/translations/translate`). */
export const TRANSLATE_MAX_TEXTS = 8;

/** A text this long is translated on its own, so it never pushes a batch of labels past the answer. */
export const TRANSLATE_ALONE_CHARACTERS = 400;

const HAN = /[㐀-鿿豈-﫿]/g;
const LATIN = /[A-Za-z]/g;

/**
 * Whether a piece of display text needs a Chinese version: it has words in a Latin script and is not
 * already mostly Chinese. A product name with a Chinese gloss ("Google Drive 文件") is left alone; a
 * sentence of English with one Chinese word in it is not.
 */
export function needsChinese(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > TRANSLATABLE_MAX_CHARACTERS) return false;
  const latin = trimmed.match(LATIN)?.length ?? 0;
  if (latin < 2) return false;
  const han = trimmed.match(HAN)?.length ?? 0;
  return han * 3 < latin;
}

/** Texts split into requests of at most {@link TRANSLATE_MAX_TEXTS}, each long one by itself. */
export function translationBatches(texts: readonly string[]): string[][] {
  const batches: string[][] = [];
  let short: string[] = [];
  for (const text of new Set(texts)) {
    if (text.length > TRANSLATE_ALONE_CHARACTERS) {
      batches.push([text]);
      continue;
    }
    short.push(text);
    if (short.length === TRANSLATE_MAX_TEXTS) {
      batches.push(short);
      short = [];
    }
  }
  if (short.length > 0) batches.push(short);
  return batches;
}
