import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/** This deployment's edition, or `team` when it could not be read. */
export async function editionOf(
  queryClient: QueryClient,
): Promise<"team" | "personal"> {
  const capabilities = await queryClient
    .ensureQueryData(deploymentCapabilitiesQueryOptions())
    .catch(() => undefined);
  return capabilities?.edition ?? "team";
}

/**
 * A `beforeLoad` for a page only the personal edition has: anywhere else it sends the person to
 * `to`, the page that holds the same thing there. （M5b 第 0 步随 `connections.browse.*` 一起补上）。
 */
export function personalOnly(to: "/settings/connections/apps" | "/settings") {
  return async ({ context }: { context: { queryClient: QueryClient } }) => {
    if ((await editionOf(context.queryClient)) !== "personal") {
      throw redirect({ to });
    }
  };
}

/**
 * A `beforeLoad` for a page only the team edition has: the personal edition is sent to `to`. 读不到版本
 * 按团队版，页面照常打开。`/team-bots` 用它（U63、R08：个人版 `teamBots` 固定关，送去员工页）。
 */
export function teamOnly(to: "/bots") {
  return async ({ context }: { context: { queryClient: QueryClient } }) => {
    if ((await editionOf(context.queryClient)) === "personal") {
      throw redirect({ to, replace: true });
    }
  };
}
