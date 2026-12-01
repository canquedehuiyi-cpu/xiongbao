/** The prefix of the product's own settings: `XIONGBAO_PUBLIC_URL`, `XIONGBAO_RLS_ENFORCE`, … */
export const NEW_PREFIX = "XIONGBAO_";

/**
 * The name a message shows for a setting: `envName("PUBLIC_URL")` is `XIONGBAO_PUBLIC_URL`.
 *
 * Every sentence that tells an operator which variable to set goes through here, so the name it gives
 * is the one this release reads.
 */
export function envName(suffix: string): string {
  return `${NEW_PREFIX}${suffix}`;
}
