import { QueryClient } from "@tanstack/react-query";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";

/**
 * 审批与安全的子页带受众守卫（`guardSubpage("team-admin")`），守卫先读当前用户和版本。单页测试挂真路由时
 * 用它：把团队版管理员放进缓存（不再重读），守卫立刻放行。不要用 `update({ beforeLoad: undefined })` 去掉
 * 守卫：`update` 改的是同一个路由对象，同一进程里后跑的路由测试会拿到没有守卫的页。
 */
export function seedTeamAdmin(queryClient: QueryClient): QueryClient {
  queryClient.setQueryDefaults(authKeys.currentUser(), {
    staleTime: Number.POSITIVE_INFINITY,
  });
  queryClient.setQueryDefaults(deploymentKeys.capabilities(), {
    staleTime: Number.POSITIVE_INFINITY,
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin",
    name: "Admin",
    email: "admin@example.com",
    role: "admin",
    onboarding: null,
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: false,
    edition: "team",
  });
  return queryClient;
}

/** 不重试的新 QueryClient，已放好团队版管理员。 */
export function teamAdminClient(): QueryClient {
  return seedTeamAdmin(
    new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
}
