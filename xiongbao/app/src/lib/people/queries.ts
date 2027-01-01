import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * Somebody who has signed in to this deployment.
 *
 * Somebody invited who has not registered yet is not here: they are an `Invitation`, below.
 */
export type Person = {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role: "admin" | "user";
  /** The providers they have arrived through. More than one is normal mid-migration. */
  providers: string[];
  lastSignedInAt: string | null;
  /** Whether an administrator has removed them. They keep their row and their history. */
  revoked: boolean;
  /** Whether they closed the account themselves, which also reads as `revoked`. */
  closedBySelf: boolean;
  /**
   * Who has them out when it is not this deployment: their 熊宝 account is disabled, or the company
   * directory has them deactivated. They come back once that side lets them, not from here.
   */
  heldBy?: "account" | "directory";
  /**
   * Whether the deployment's configuration fixes their role.
   *
   * The server's verdict, rendered rather than recomputed here: this screen does not know what is in
   * `INITIAL_ADMIN_EMAILS` and should not try to work it out from anything else.
   */
  configuredAdmin: boolean;
};

export const peopleKeys = {
  all: ["people"] as const,
  list: (search = "") => ["people", "list", { search }] as const,
  invitations: () => ["people", "invitations"] as const,
};

/** An invitation nobody has used yet. Never its link: that is answered once, to whoever made it. */
export type Invitation = {
  id: string;
  email: string;
  /** Set when it is for a 熊宝 account: its number, and the name it had when invited. */
  account?: { id: string; name: string };
  role: "admin" | "user";
  createdAt: string;
  expiresAt: string;
  /** Who sent it, or null when it was made in the server's own shell. */
  invitedBy: string | null;
};

export type InvitationList =
  | { available: false }
  | {
      available: true;
      /** `open` when anybody may register here without an invitation. */
      signUp: "invite" | "open";
      /** Whether everybody must arrive through the company's identity system, where a link admits nobody. */
      ssoRequired?: boolean;
      /** Whether a 熊宝 account can be invited by its number, and whether nothing else can sign in. */
      byAccount?: boolean;
      accountOnly?: boolean;
      invitations: Invitation[];
    };

export function invitationListQueryOptions() {
  return queryOptions({
    queryKey: peopleKeys.invitations(),
    queryFn: async (): Promise<InvitationList> =>
      (
        await client("/api/admin/people/invitations", {
          fallback: "读不到邀请。",
        })
      ).json() as Promise<InvitationList>,
  });
}

/** One page of people, and where the next one starts. */
export type PeoplePage = {
  people: Person[];
  nextCursor: string | null;
};

/**
 * The people in this deployment, a page at a time.
 *
 * Paged because this list grows with the company. It used to fetch everybody on every render of the
 * screen, joined to their roles, accounts and sessions.
 *
 * The search goes to the server rather than filtering what arrived, for the same reason: the point
 * is to find somebody who is not on the first page.
 */
export function peopleListQueryOptions(search = "") {
  return infiniteQueryOptions({
    queryKey: peopleKeys.list(search),
    initialPageParam: "",
    queryFn: ({ pageParam }): Promise<PeoplePage> => {
      const query = new URLSearchParams();
      if (search) query.set("search", search);
      if (pageParam) query.set("cursor", pageParam as string);
      const suffix = query.size > 0 ? `?${query}` : "";

      return client(`/api/admin/people${suffix}`, {
        fallback: "读不到人员",
      }).then((response) => response.json() as Promise<PeoplePage>);
    },
    getNextPageParam: (page: PeoplePage) => page.nextCursor ?? undefined,
  });
}
