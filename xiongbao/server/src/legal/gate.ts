import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { legalAcceptances } from "../db/schema/sign-up";
import { NOBODY_TENANTS } from "../db/schema/tenant";
import type { LegalConsent } from "./consent";

/**
 * Nothing paid and no task starts for somebody who has not agreed to the terms and the privacy policy
 * in force (decided 2026-12-26).
 *
 * The screens ask for the agreement; this is what holds when nobody looks at a screen. One question, asked
 * wherever something starts: a signed-in person's request that changes anything (`auth/guards.ts`), every
 * turn that calls a model (the runner's preflight), a Bot's work without a person (`agents/lifecycle.ts`),
 * an external employee's model calls (`agents/model-proxy`), learning and memory in the background, an
 * approval answered in a chat app, and a task sent from the phone.
 *
 * Work it stops is skipped with this sentence and never counted as a failure: a text changed overnight must
 * not switch somebody's routines off. Once they agree, the next firing runs as before.
 *
 * Wired once at start-up, as the pause switch is. Not wired (nothing published, one person on their own
 * machine, a unit test) it refuses nothing.
 */
export const CONSENT_DUE_CODE = "legal_consent_required";
export const CONSENT_DUE_MESSAGE =
  "请先同意《用户协议》和《隐私政策》：打开网页或手机应用就能看到，同意以后再试。";
export const CONSENT_UNREAD_MESSAGE =
  "暂时没能确认你是否同意了《用户协议》和《隐私政策》，请稍后再试。";

export class LegalConsentRequiredError extends Error {
  readonly code = CONSENT_DUE_CODE;

  constructor() {
    super(CONSENT_DUE_MESSAGE);
    this.name = "LegalConsentRequiredError";
  }
}

let consent: Pick<LegalConsent, "version" | "due"> | undefined;
/**
 * Who has agreed to the version this process publishes. Never taken back (`legal_acceptances` is
 * insert-only) and the version changes only with a restart, so an answer of "agreed" holds.
 */
const agreed = new Set<string>();

export function configureConsentGate(
  inForce: Pick<LegalConsent, "version" | "due"> | undefined,
) {
  consent = inForce;
  agreed.clear();
}

/**
 * Whether this person still has to agree before anything starts for them. A read that fails throws, and
 * every caller starts nothing then.
 */
export async function consentDue(userId: string): Promise<boolean> {
  if (!consent || !userId || agreed.has(userId)) return false;
  // The deployment's own work and a team's shared rows belong to nobody who could agree.
  if ((NOBODY_TENANTS as readonly string[]).includes(userId)) return false;
  if (await consent.due(userId)) return true;
  agreed.add(userId);
  return false;
}

/**
 * The same question inside a query over many people's rows: true for a row whose person, named by this
 * column, has agreed. Nothing to add to the query while nothing is published.
 */
export const consentGiven = (userId: AnyColumn): SQL | undefined =>
  consent &&
  sql`exists (
    select 1 from ${legalAcceptances}
    where ${legalAcceptances.tenantId} = ${userId}
      and ${legalAcceptances.version} = ${consent.version}
  )`;
