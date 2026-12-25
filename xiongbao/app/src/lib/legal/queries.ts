import { queryOptions } from "@tanstack/react-query";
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

export const legalKeys = {
  all: ["legal"] as const,
  summary: () => ["legal", "summary"] as const,
  text: (document: LegalDocument) => ["legal", "text", document] as const,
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
