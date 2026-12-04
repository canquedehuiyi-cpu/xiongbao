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

/** 技能页签的地址参数：市场的参数，加上个人版旧技能地址的三个参数原样留着。 */
export type SkillsMarketSearch = MarketSearch & {
  /** 个人版旧地址 `?new=true`、`?edit=<slug>`、`?view=<slug>`，团队版不用。 */
  legacy?: { new?: true; edit?: string; view?: string };
};

/**
 * 技能页签的 `validateSearch`。市场自己的 `view` 只认 `market`、`mine`，而个人版旧地址 `/capabilities/skills?view=<slug>`
 * 里的 `view` 是要读的那条技能，所以 `marketSearch` 会把它丢掉。这里先把三个旧参数原样存进 `legacy`，
 * 个人版转去设置时从那里带走；团队版的 `view` 仍是 `marketSearch` 校验过的 `market`、`mine`，两者不混。
 */
export function skillsMarketSearch(
  search: Record<string, unknown>,
): SkillsMarketSearch {
  const text = (value: unknown) =>
    typeof value === "string" || typeof value === "number"
      ? String(value)
      : undefined;
  const edit = text(search.edit);
  const view = text(search.view);
  const legacy = {
    ...(search.new === true || search.new === "true"
      ? { new: true as const }
      : {}),
    ...(edit ? { edit } : {}),
    /*
     * 市场自己的 `view=market|mine` 不算旧参数：路由每次建地址都会跑一遍这里，要是把它也存进 `legacy`，
     * 团队版切到「我的技能」时地址里就多出一段 `legacy`。
     */
    ...(view && view !== "market" && view !== "mine" ? { view } : {}),
  };
  return {
    ...marketSearch(search),
    ...(Object.keys(legacy).length > 0 ? { legacy } : {}),
  };
}

/**
 * 个人版没有市场：这些地址在个人版仍去原来的设置页（插件、连接器在连接，技能在技能），和市场回来之前一样。
 * 搜索词照带；技能页另带旧地址的 `new`、`edit`、`view`（`legacy`，见 `skillsMarketSearch`）。
 */
export async function leaveMarketIfPersonal(
  queryClient: QueryClient,
  to: "/settings/connections/apps" | "/settings/connections/skills",
  search: SkillsMarketSearch,
): Promise<void> {
  if (!(await deploymentIsPersonal(queryClient))) return;
  throw redirect({
    to,
    search: {
      ...(to === "/settings/connections/skills" ? search.legacy : {}),
      ...(search.q ? { q: search.q } : {}),
    } as never,
    replace: true,
  });
}
