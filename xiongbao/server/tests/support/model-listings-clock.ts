/**
 * The day tests/fixtures/model-listings/ were captured. A catalogue built from those listings reads
 * them as of this day: the listings carry real shutdown dates (OpenAI retired `o3` on 2026-12-11),
 * so a catalogue reading them by the wall clock drops models from under the tests as the dates pass.
 */
export const LISTINGS_CAPTURED_AT = () => Date.parse("2026-11-05T00:00:00Z");
