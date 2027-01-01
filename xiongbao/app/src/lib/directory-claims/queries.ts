import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

export const directoryClaimKeys = { all: ["directory-claims"] as const };

export type DirectoryAnswer = "same" | "different";
export type DirectoryBasis = "in_person" | "hr_record" | "known_contact";

/**
 * Somebody the company's directory sent whose address has an account here that nothing shows to be
 * theirs, as the server compares the two (`server/src/auth/directory-claims.ts`).
 */
export type DirectoryClaim = {
  id: string;
  /** Of what is on screen. The server refuses an answer to anything else. */
  version: string;
  firstAskedAt: string;
  lastAskedAt: string;
  directory: {
    externalId: string;
    email: string;
    userName: string;
    displayName: string;
    active: boolean;
    details: { title?: string; department?: string; employeeNumber?: string };
  };
  account: {
    userId: string;
    email: string;
    name: string | null;
    createdAt: string;
    lastSignedInAt: string | null;
    emailVerified: boolean;
    admin: boolean;
    providers: string[];
    /** What their company sign-ins call them, to compare with `directory.externalId`. */
    companySignIns: { providerId: string; id: string }[];
    /** Whether it has a sign-in from before the company one that carries `directory.externalId`. */
    olderSignIn: boolean;
    /** `self`: they closed the account. `xiongbao`: the 熊宝 account they came with was disabled. */
    revokedBy: "directory" | "administrator" | "self" | "xiongbao" | null;
    /** The 熊宝 account that opens it too. */
    xiongbao: { name: string; since: string } | null;
    formerIds: string[];
    /** The directory stopped them without an id that says who it was. */
    stoppedUnnamed: boolean;
  };
  /** The directory still has this account under another id, and cannot have it twice. */
  held: { externalId: string | null; active: boolean } | null;
  /** The directory wants to give them the entry of somebody it stopped, whose account this is. */
  inherits: boolean;
  decision: {
    answer: DirectoryAnswer;
    by: { id: string; name: string | null };
    at: string;
    basis: DirectoryBasis;
    note: string;
    until: string | null;
    lapsed: "changed" | "expired" | "decider" | null;
  } | null;
};

/** Whether somebody still has to look: nobody has, or what they found no longer counts. */
export const isOpen = (claim: DirectoryClaim): boolean =>
  !claim.decision || claim.decision.lapsed !== null;

export function directoryClaimsQueryOptions() {
  return queryOptions({
    queryKey: directoryClaimKeys.all,
    queryFn: (): Promise<{ claims: DirectoryClaim[]; more: boolean }> =>
      client("/api/admin/people/directory-claims", {
        fallback: "读不到目录认不出的人。",
      }).then((response) => response.json()),
  });
}
