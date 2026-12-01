import { rot13 } from "../../../shared/rot13";

/*
 * The brand guard's protected word list: the words it refuses anywhere in the source and in what ships.
 * This file is the one place that holds them, stored encoded (shared/rot13.ts), so that no file of the
 * source spells them: the guard (scan.ts) reads this file, its own code and its word lists like any other
 * file and fails on a protected word in any of them. A test that has to say "this output carries none of
 * them", or has to build an input that does, imports them from here instead of writing them out.
 */

/** The two protected words, as lowercase identifiers. */
const PRODUCT = rot13("bcraobg");
const LIBRARY_WORD = rot13("pbcvybgxvg");
const [OPEN, BOT] = [PRODUCT.slice(0, 4), PRODUCT.slice(4)];

/** The acceptance search words, case-insensitive: the first word with or without `-`, `_` or `.` inside, and the second. */
export const OLD_NAME = new RegExp(
  [
    PRODUCT,
    `${OPEN}-${BOT}`,
    `${OPEN}_${BOT}`,
    `${OPEN}\\.${BOT}`,
    LIBRARY_WORD,
  ].join("|"),
  "i",
);

/** The same, for counting or replacing every occurrence. */
export const OLD_NAMES = new RegExp(OLD_NAME.source, "gi");

/** The first protected word, as written in prose and as a lowercase identifier. */
export const OLD_PRODUCT = rot13("BcraObg");
export const OLD_PRODUCT_LOWER = PRODUCT;
/** The same word as an environment-variable prefix. */
export const OLD_ENV_PREFIX = rot13("BCRAOBG_");

/** The second protected word: a third-party library's name and the scope its npm packages are published under. */
export const LIBRARY = rot13("PbcvybgXvg");
export const LIBRARY_LOWER = LIBRARY_WORD;
export const LIBRARY_SCOPE = `@${LIBRARY_WORD}/`;
