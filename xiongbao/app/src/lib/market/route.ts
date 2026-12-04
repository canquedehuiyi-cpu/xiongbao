import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import type { MarketSearch } from "@/components/market/market-screen";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * 市场三个页签的地址参数（与 `capabilities.knowledge.tsx` 同样处理数字：路由会把 `?q=42` 解析成数字）。
 * 不认识的值一律丢掉，所以手改的地址不会让页面坏掉。
 */
export function marketSearch(search: Record<string, unknown>): MarketSearch {
  const page = Number(search.page);
  const q = typeof search.q === "number" ? String(search.q) : search.q;
  return {
    ...(search.view === "market" || search.view === "mine"
      ? { view: search.view }
      : {}),
    ...(typeof search.category === "string" && search.category
      ? { category: search.category }
      : {}),
    ...(Number.isInteger(page) && page > 1 ? { page } : {}),
    ...(typeof q === "string" && q ? { q } : {}),
  };
}

/** 读得到版本、且是个人版。读不到版本按团队版，和别处一样。 */
export async function deploymentIsPersonal(
  queryClient: QueryClient,
): Promise<boolean> {
  const capabilities = await queryClient
    .ensureQueryData(deploymentCapabilitiesQueryOptions())
    .catch(() => undefined);
  return capabilities?.edition === "personal";
}

/**
 * 个人版没有市场：这些地址在个人版仍去原来的设置页（插件、连接器在连接，技能在技能），和市场回来之前一样。
 * 只带搜索词：地址参数已经按市场的形状校验过，技能页原来的写技能、改技能参数（`new`、`edit`）到这里已被丢掉，
 * 而市场自己的 `view` 与技能页的 `view`（读哪一条技能）不是一回事。
 */
export async function leaveMarketIfPersonal(
  queryClient: QueryClient,
  to: "/settings/connections/apps" | "/settings/connections/skills",
  search: MarketSearch,
): Promise<void> {
  if (!(await deploymentIsPersonal(queryClient))) return;
  throw redirect({
    to,
    search: search.q ? { q: search.q } : {},
    replace: true,
  });
}
