import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { legalAcceptances } from "../db/schema";
import { runAsTenant } from "../tenant/context";
import type { PublishedLegal } from "./materials";

/**
 * Who has agreed to the terms and the privacy policy as published now.
 *
 * Asked twice. A password sign-up names the version it agrees to and is refused without it, before
 * any account exists. Everybody else (an account from before the texts were published, a sign-in through a
 * provider, a new version) is asked by the app at their next visit, and until they agree nothing paid
 * and no task starts for them, whichever way it is asked for (`gate.ts`).
 */
export type LegalConsent = {
  /** The version in force. */
  version: string;
  /** Why this sign-up cannot go on, or undefined when it names the version in force. */
  refusalOf(version: unknown): string | undefined;
  /** Whether this person still has to agree to the version in force. */
  due(userId: string): Promise<boolean>;
  /** The first time counts: agreeing to the same version again changes nothing. */
  accept(
    userId: string,
    via?: ConsentVia,
    reported?: ConsentReport,
  ): Promise<void>;
};

/** Where they agreed: the web page, this product's own phone app, or 熊宝接话, whose server reports it. */
export type ConsentVia = "web" | "app" | "phone";

/**
 * What 熊宝接话's server says about the tap it reports: its number for that request and its own time.
 * For comparing the two logs, and proof of nothing: the time that counts is when it was recorded here.
 */
export type ConsentReport = {
  requestId?: string | undefined;
  agreedAt?: Date | undefined;
};

export const CONSENT_REQUIRED_MESSAGE =
  "请先阅读并同意《用户协议》和《隐私政策》。";
export const CONSENT_OUTDATED_MESSAGE =
  "《用户协议》和《隐私政策》刚刚更新过。请刷新页面，阅读新的版本后再同意。";

export function createLegalConsent(
  database: Database,
  published: Pick<PublishedLegal, "version" | "contentDigest">,
): LegalConsent {
  return {
    version: published.version,

    refusalOf(version) {
      if (typeof version !== "string" || !version)
        return CONSENT_REQUIRED_MESSAGE;
      return version === published.version
        ? undefined
        : CONSENT_OUTDATED_MESSAGE;
    },
    async due(userId) {
      const [row] = await runAsTenant(userId, () =>
        database
          .select({ version: legalAcceptances.version })
          .from(legalAcceptances)
          .where(
            and(
              eq(legalAcceptances.tenantId, userId),
              eq(legalAcceptances.version, published.version),
            ),
          )
          .limit(1),
      );
      return row === undefined;
    },
    async accept(userId, via = "web", reported = {}) {
      await runAsTenant(userId, () =>
        database
          .insert(legalAcceptances)
          .values({
            tenantId: userId,
            version: published.version,
            contentDigest: published.contentDigest,
            acceptedVia: via,
            reportedRequestId: reported.requestId ?? null,
            reportedAt: reported.agreedAt ?? null,
          })
          .onConflictDoNothing(),
      );
    },
  };
}
