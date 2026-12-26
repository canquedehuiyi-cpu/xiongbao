import { type AnyColumn, and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { legalAcceptances, xiongbaoAccountLinks } from "../db/schema";
import { runAsTenant } from "../tenant/context";
import { type PublishedLegal, revisionOf } from "./materials";

/**
 * Who has agreed to the terms and the privacy policy as published now.
 *
 * Asked twice. A password sign-up names the revision it agrees to and is refused without it, before
 * any account exists. Everybody else (an account from before the texts were published, a sign-in through a
 * provider, a new version) is asked by the app at their next visit, and until they agree nothing paid
 * and no task starts for them, whichever way it is asked for (`gate.ts`).
 *
 * An agreement counts while it can still be checked against what is in force ({@link countsNow}). Another
 * version, a text changed under the same version, or a phone's report about a 熊宝 account that is no longer
 * this person's: each is asked for again, and the old record stays as it was written.
 */
export type LegalConsent = InForce & {
  /** What a screen sends back when somebody agrees: the version and the texts it showed (`revisionOf`). */
  revision: string;
  /** Why this sign-up cannot go on, or undefined when it names the revision in force. */
  refusalOf(revision: unknown): string | undefined;
  /** Whether this person still has to agree to what is in force. */
  due(userId: string): Promise<boolean>;
  /** The record that counts. Agreeing again to what they agreed to already adds nothing and answers that one. */
  accept(userId: string, by?: ConsentBy): Promise<ConsentRecord>;
  /** What this person agreed to, newest first, for them to check on the web page. */
  history(userId: string): Promise<ConsentRecord[]>;
};

type InForce = Pick<PublishedLegal, "version" | "contentDigest">;

/**
 * Where they agreed: the web page, this product's own phone app, or 熊宝接话.
 *
 * The first two carry the person's own sign-in. The third is what 熊宝接话's server says, with a key that
 * can speak for any 熊宝 account. So it is written down as its report and never as proof of a tap: which
 * account it spoke for, its own number for that request and its own time, to be compared with its log.
 */
export type ConsentBy =
  | { via: "web" | "app" }
  | { via: "phone"; accountId: string; requestId: string; agreedAt: Date };

/** Why an earlier agreement no longer counts: another version, changed texts, or another 熊宝 account. */
export type ConsentLapse = "version" | "text" | "account";

export type ConsentRecord = {
  id: string;
  version: string;
  /** When it reached this server. The only time that counts. */
  acceptedAt: Date;
  via: ConsentBy["via"];
  /** What 熊宝接话's server reported. Null for the other two. */
  report: { accountId: string; requestId: string; agreedAt: Date } | null;
  lapsed: ConsentLapse | null;
};

export const CONSENT_REQUIRED_MESSAGE =
  "请先阅读并同意《用户协议》和《隐私政策》。";
export const CONSENT_OUTDATED_MESSAGE =
  "《用户协议》和《隐私政策》刚刚更新过。请刷新页面，阅读新的版本后再同意。";

/** More than anybody has: one per version, and one more for each change of text or account. */
const SHOWN_RECORDS = 20;

/** A phone's report is about a 熊宝 account; it is this person's while that account is the one linked to them. */
const sameAccount = sql`(${legalAcceptances.acceptedVia} <> 'phone' or exists (
  select 1 from ${xiongbaoAccountLinks}
  where ${xiongbaoAccountLinks.userId} = ${legalAcceptances.tenantId}
    and ${xiongbaoAccountLinks.accountId} = ${legalAcceptances.reportedAccountId}
))`;

/** Whether a row of `legal_acceptances` still answers for what is in force. The one rule, for every reader. */
const countsNow = (inForce: InForce): SQL => sql`(
  ${legalAcceptances.version} = ${inForce.version}
  and ${legalAcceptances.contentDigest} = ${inForce.contentDigest}
  and ${sameAccount}
)`;

/** The same inside a query over many people's rows: true where the person this column names has agreed. */
export const agreedTo = (
  inForce: InForce,
  userId: AnyColumn,
): SQL => sql`exists (
  select 1 from ${legalAcceptances}
  where ${legalAcceptances.tenantId} = ${userId} and ${countsNow(inForce)}
)`;

export function createLegalConsent(
  database: Database,
  published: InForce,
): LegalConsent {
  const { version, contentDigest } = published;
  const revision = revisionOf(published);
  /**
   * Who agreed under their own sign-in. That is never taken back (the table is insert-only) and what is in
   * force changes only with a restart, so it is asked once. A phone's report can stop counting while this
   * runs, when the person links another 熊宝 account, so it is read every time.
   */
  const agreed = new Set<string>();

  const recordOf = (
    row: typeof legalAcceptances.$inferSelect,
    counts: boolean,
  ): ConsentRecord => ({
    id: row.id,
    version: row.version,
    acceptedAt: row.acceptedAt,
    via: row.acceptedVia,
    report:
      row.reportedAccountId && row.reportedRequestId && row.reportedAt
        ? {
            accountId: row.reportedAccountId,
            requestId: row.reportedRequestId,
            agreedAt: row.reportedAt,
          }
        : null,
    lapsed: counts
      ? null
      : row.version !== version
        ? "version"
        : row.contentDigest !== contentDigest
          ? "text"
          : "account",
  });
  /** The one that counts, their own word before a report. */
  const counting = async (userId: string) => {
    const [row] = await runAsTenant(userId, () =>
      database
        .select()
        .from(legalAcceptances)
        .where(and(eq(legalAcceptances.tenantId, userId), countsNow(published)))
        .orderBy(
          sql`${legalAcceptances.acceptedVia} = 'phone'`,
          legalAcceptances.acceptedAt,
        )
        .limit(1),
    );
    if (row && row.acceptedVia !== "phone") agreed.add(userId);
    return row && recordOf(row, true);
  };

  return {
    version,
    contentDigest,
    revision,

    refusalOf(shown) {
      if (typeof shown !== "string" || !shown) return CONSENT_REQUIRED_MESSAGE;
      return shown === revision ? undefined : CONSENT_OUTDATED_MESSAGE;
    },
    async due(userId) {
      return !agreed.has(userId) && !(await counting(userId));
    },
    async accept(userId, by = { via: "web" }) {
      const already = await counting(userId);
      if (already) return already;
      const [row] = await runAsTenant(userId, () =>
        database
          .insert(legalAcceptances)
          .values({
            tenantId: userId,
            version,
            contentDigest,
            acceptedVia: by.via,
            ...(by.via === "phone"
              ? {
                  reportedAccountId: by.accountId,
                  reportedRequestId: by.requestId,
                  reportedAt: by.agreedAt,
                }
              : {}),
          })
          .returning(),
      );
      if (!row) throw new Error("The agreement was not recorded.");
      return recordOf(row, true);
    },
    async history(userId) {
      const rows = await runAsTenant(userId, () =>
        database
          .select({
            row: legalAcceptances,
            counts: sql<boolean>`${countsNow(published)}`,
          })
          .from(legalAcceptances)
          .where(eq(legalAcceptances.tenantId, userId))
          .orderBy(desc(legalAcceptances.acceptedAt))
          .limit(SHOWN_RECORDS),
      );
      return rows.map(({ row, counts }) => recordOf(row, counts));
    },
  };
}
