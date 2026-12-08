import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import type { MarketPage } from "../../../../shared/plugin-market";

/**
 * 能力市场（服务端 `GET /api/plugins/market`）。键挂在 `plugins` 下面：插件的任何写入刷新时，市场
 * 也一起刷新，装完不用再单独失效它。
 */
export const marketKeys = {
  page: () => ["plugins", "market"] as const,
};

export function marketQueryOptions() {
  return queryOptions({
    queryKey: marketKeys.page(),
    queryFn: async (): Promise<MarketPage> =>
      (
        await client("/api/plugins/market", { fallback: "读不到能力市场。" })
      ).json(),
  });
}
