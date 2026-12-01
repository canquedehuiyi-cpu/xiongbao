#!/usr/bin/env bun
import { rot13 } from "../../../shared/rot13";

/*
 * The brand guard's own lists (app/tests/brand-leak-allowlist.json, app/tests/brand-artifacts/*.json) say
 * what may still be said, so each of their entries names a protected word. They are stored the way words.ts
 * stores the names themselves, ROT13-encoded, so that the lists hold no protected word either and the guard
 * reads them like every other file:
 *
 *   { "encoding": "rot13", "entries": [ { "text": "<ROT13 of the text>", … } ] }
 *
 * Only the fields that hold the matched text are encoded (the allowlist's `text`, a word list's `word`
 * and `prefix`); file, category and the note stay as they are written. To write an entry, or read one,
 * run `bun scripts/brand/guard/encoded.ts <text>`: ROT13 is its own inverse, so the same command
 * gives the encoded form of a text and the text of an encoded form.
 */

export const ENCODING = "rot13";

export type EncodedList = {
  encoding: typeof ENCODING;
  about?: string;
  entries: Record<string, unknown>[];
};

function mapFields<T extends Record<string, unknown>>(
  entries: readonly T[],
  fields: readonly string[],
): T[] {
  return entries.map((entry) => {
    const out: Record<string, unknown> = { ...entry };
    for (const field of fields)
      if (typeof out[field] === "string") out[field] = rot13(out[field]);
    return out as T;
  });
}

/**
 * The entries of a list as parsed JSON, decoded. Only the encoded form is read: a bare array is refused,
 * so a list in the tree cannot go back to spelling its words. `{ base: true }` reads a bare array as it was
 * written, for the one reader that needs it: the ratchet, comparing against a base commit whose lists
 * predate the encoding.
 */
export function decodeList<T extends Record<string, unknown>>(
  parsed: unknown,
  fields: readonly string[],
  { base = false }: { base?: boolean } = {},
): T[] {
  if (Array.isArray(parsed)) {
    if (base) return parsed as T[];
    throw new Error(
      `a bare array is not a ${ENCODING}-encoded list: store it as { "encoding": "${ENCODING}", "entries": [...] } (bun scripts/brand/guard/encoded.ts <text>)`,
    );
  }
  const list = parsed as Partial<EncodedList> | null;
  if (list?.encoding !== ENCODING || !Array.isArray(list.entries))
    throw new Error(
      `not a ${ENCODING}-encoded list: expected { "encoding": "${ENCODING}", "entries": [...] }`,
    );
  return mapFields(list.entries as T[], fields);
}

/** The stored form of a list: what decodeList reads back as `entries`. */
export function encodeList<T extends Record<string, unknown>>(
  entries: readonly T[],
  fields: readonly string[],
  about?: string,
): EncodedList {
  return {
    encoding: ENCODING,
    ...(about ? { about } : {}),
    entries: mapFields(entries, fields),
  };
}

/** The fields each kind of list encodes. */
export const ALLOWLIST_FIELDS = ["text"] as const;
export const WORD_LIST_FIELDS = ["word", "prefix"] as const;

if (import.meta.main) {
  const text = process.argv.slice(2).join(" ");
  if (!text) {
    console.error("usage: bun scripts/brand/guard/encoded.ts <text>");
    process.exit(2);
  }
  console.log(rot13(text));
}
