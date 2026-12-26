import { queryOptions } from "@tanstack/react-query";
import { authKeys } from "@/lib/auth/queries";
import { client } from "@/lib/client";

/** The two texts this deployment publishes, by the last part of their address. */
export type LegalDocument = "privacy" | "terms";

export const LEGAL_TITLES: Record<LegalDocument, string> = {
  privacy: "隐私政策",
  terms: "用户协议",
};

/** Who runs this deployment and which version of the texts is in force. Never why none is published. */
export type LegalSummary =
  | { published: false }
  | {
      published: true;
      version: string;
      /** Sent back when somebody agrees, as it came: it changes with the texts, even under one version. */
      revision: string;
      effectiveDate: string;
      operator: {
        name: string;
        address: string;
        contactEmail: string | null;
        contactPhone: string | null;
      };
      icpNumber: string;
      policeNumber: string | null;
    };

export type LegalText = {
  version: string;
  effectiveDate: string;
  text: string;
};

/**
 * One time this person agreed. `report` is what 熊宝接话's server said about it, only for its own (`phone`).
 * `lapsed` is why it no longer counts, or null: another version, changed texts, another 熊宝 account.
 */
export type ConsentRecord = {
  id: string;
  version: string;
  acceptedAt: string;
  via: "web" | "app" | "phone";
  report: { accountId: string; requestId: string; agreedAt: string } | null;
  lapsed: "version" | "text" | "account" | null;
};

/**
 * Newest first. `due` is the server's verdict, never worked out from the records, and `because` its sentence
 * for somebody who agreed before and is asked again.
 */
export type ConsentHistory =
  | { published: false }
  | {
      published: true;
      version: string;
      due: boolean;
      because: string | null;
      records: ConsentRecord[];
    };

export const legalKeys = {
  all: ["legal"] as const,
  summary: () => ["legal", "summary"] as const,
  text: (document: LegalDocument) => ["legal", "text", document] as const,
  /** About the person signed in, so it is forgotten with everything else of theirs (`forgetPerson`). */
  consent: () => [...authKeys.all, "legal-consent"] as const,
};

export function legalSummaryQueryOptions() {
  return queryOptions({
    queryKey: legalKeys.summary(),
    queryFn: async (): Promise<LegalSummary> =>
      (
        await client("/api/legal", { fallback: "读不到隐私政策和用户协议。" })
      ).json() as Promise<LegalSummary>,
  });
}

export function legalTextQueryOptions(document: LegalDocument) {
  return queryOptions({
    queryKey: legalKeys.text(document),
    queryFn: async (): Promise<LegalText> =>
      (
        await client(`/api/legal/${document}`, {
          fallback: `读不到${LEGAL_TITLES[document]}。`,
        })
      ).json() as Promise<LegalText>,
  });
}

/** What the person signed in agreed to, and whether that still counts. */
export function consentHistoryQueryOptions() {
  return queryOptions({
    queryKey: legalKeys.consent(),
    queryFn: async (): Promise<ConsentHistory> =>
      (
        await client("/api/me/legal-consent", {
          fallback: "读不到你的同意记录。",
        })
      ).json() as Promise<ConsentHistory>,
  });
}
