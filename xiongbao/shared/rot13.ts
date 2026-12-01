/**
 * ROT13: each Latin letter moved 13 places along the alphabet, case kept, everything else left as it is.
 * It is its own inverse, so one function both writes and reads a value.
 *
 * Used for the few values the source has to match but does not write out: the brand guard's protected
 * word list (scripts/brand/guard/words.ts) and the values kept for old data (shared/legacy-names.ts).
 * It is a spelling, not a secret.
 */
export function rot13(text: string): string {
  return text.replace(/[A-Za-z]/g, (letter) => {
    const base = letter <= "Z" ? 65 : 97;
    return String.fromCharCode(
      ((letter.charCodeAt(0) - base + 13) % 26) + base,
    );
  });
}
