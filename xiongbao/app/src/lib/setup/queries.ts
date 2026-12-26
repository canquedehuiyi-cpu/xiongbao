import { queryOptions, useQuery } from "@tanstack/react-query";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { client } from "@/lib/client";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * The setup checklist, as the server decided it for the person asking. See
 * server/src/setup/checklist.ts.
 *
 * Every sentence and every fix comes from the server, already shaped for its reader: an admin is
 * told which page to open or which variable to set, and a member is told only that it works or that
 * their admin sets it up. The browser draws what it is given and never decides who may see a fix.
 * Nothing on it is a secret's value: a key is reported as there or not there.
 */
export type SetupRowId = "model" | "computer" | "apps" | "chat" | "legal";

export type SetupFix =
  | {
      kind: "env";
      names: string[];
      /** The deployment's support page; absent when it publishes none, and then no guide is linked. */
      docsUrl?: string;
      page?: { label: string; path: string };
    }
  | { kind: "page"; label: string; path: string; docsUrl?: string };

/**
 * `ready` works, as far as the server can tell. `needs_setup` does not, and the row says why.
 * `not_checked` is set up, but nobody has asked whether it works, such as a model key added since
 * the server last asked the provider.
 */
export type SetupStatus = "ready" | "needs_setup" | "not_checked";

export type SetupRow = {
  id: SetupRowId;
  /** Every row is the deployment's, which an admin sets up. */
  scope: "deployment";
  title: string;
  /** True only where the product cannot answer without it. */
  required: boolean;
  status: SetupStatus;
  /** `status === "ready"`. */
  ready: boolean;
  /** What it gives you when ready, or what happens without it. */
  detail: string;
  fix: SetupFix | null;
};

export type SetupChecklist = {
  /** Who the server answered as: an admin (or somebody running XiongBao alone) or a member. */
  audience: "admin" | "member";
  rows: SetupRow[];
};

export const setupKeys = {
  all: ["setup"] as const,
  checklist: () => ["setup", "checklist"] as const,
};

export function setupChecklistQueryOptions() {
  return queryOptions({
    queryKey: setupKeys.checklist(),
    queryFn: (): Promise<SetupChecklist> =>
      client("/api/setup", "checklist", {
        fallback: "没能检查你的设置。",
      }),
  });
}

/**
 * Who may open Settings → Setup: an admin, or the one person running XiongBao on their own machine.
 * The same readers the server answers as `audience: "admin"`, decided from what the browser already
 * holds, so the page and its sidebar entry never wait on the checklist itself.
 */
export function mayOpenSetup(
  user: { role?: string } | null | undefined,
  capabilities: { localEvaluation: boolean } | undefined,
): boolean {
  return user?.role === "admin" || capabilities?.localEvaluation === true;
}

/**
 * How many of these rows an admin can act on: needing setup and saying how. One count for the
 * sidebar badge ({@link useSetupToFix}) and 团队管理 › 部署设置's summary, so the two never disagree.
 */
export function setupRowsToFix(rows: readonly SetupRow[]): number {
  return rows.filter((row) => row.status === "needs_setup" && row.fix !== null)
    .length;
}

/**
 * How many checklist rows an admin can act on ({@link setupRowsToFix}). Onboarding leaves the
 * checklist out, so this is where somebody learns something waits on them. Zero, and the checklist
 * is never asked for, when the person cannot open setup: they could not fix any of it.
 */
export function useSetupToFix(): number {
  const user = useQuery(currentUserQueryOptions()).data;
  const capabilities = useQuery(deploymentCapabilitiesQueryOptions()).data;
  const checklist = useQuery({
    ...setupChecklistQueryOptions(),
    enabled: mayOpenSetup(user, capabilities),
  }).data;
  return checklist?.audience === "admin" ? setupRowsToFix(checklist.rows) : 0;
}
