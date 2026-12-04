import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import {
  afterServerRemoved,
  type CuratedServerInput,
  type CustomServerInput,
  invalidatePlugins,
} from "./mutations";
import type { PluginServer, PluginsPage } from "./queries";

/**
 * 「我的应用」和「站点预置」（规格 §5.1、§5.2、§5.6）：团队版里每个人添加、配置、删除自己的应用；管理员加的
 * 站点预置人人能装给自己的员工。
 *
 * 加到哪里由请求体的 `target` 说：`own` 是加给自己（不说时团队版也是这个），`preset` 是站点预置，只有管理员能
 * 说。这里的写总是明说，免得一个界面在不同版本、不同服务器上悄悄写到别处。
 *
 * 写完一律在 `onSettled` 重读插件查询，原因见 `invalidatePlugins`：这些接口都不是原子的。
 */

/** 加到哪里：自己的「我的应用」，或站点预置（只有管理员）。 */
export type AddTarget = "own" | "preset";

const FALLBACK = "这个应用没能添加。";

/**
 * 从目录加一个应用。`target` 不给时加给自己。答的是新加的那一行：本人行的 id 是服务器起的（`own-…`），之后
 * 的令牌、登录方式都要写到这一行上，不能拿目录键去猜。
 */
export function addOwnServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (
      input: CuratedServerInput & { target?: AddTarget },
    ): Promise<PluginServer> => {
      const server = await client<PluginServer>(
        "/api/plugins/servers",
        "server",
        {
          method: "POST",
          body: { ...input, target: input.target ?? "own" },
          fallback: FALLBACK,
        },
      );
      return server;
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/** 按地址加一个应用。地址照旧过服务器的外发检查（内网、本机、会跳转的地址加不上）。 */
export function addOwnCustomServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (
      input: CustomServerInput & { target?: AddTarget },
    ): Promise<PluginServer> => {
      const server = await client<PluginServer>(
        "/api/plugins/servers/custom",
        "server",
        {
          method: "POST",
          body: { ...input, target: input.target ?? "own" },
          fallback: FALLBACK,
        },
      );
      return server;
    },
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/**
 * 删掉自己的一个应用：服务器只撤自己员工身上它的授予，以及自己名下没有别的应用在用的那个连接（规格 §5.3a）。
 * 别人的应用答 404「找不到这个应用。」，原话由 `client` 抛出。
 */
export function removeOwnServerMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (serverId: string): Promise<void> => {
      await client(`/api/plugins/servers/${encodeURIComponent(serverId)}`, {
        method: "DELETE",
        fallback: "这个应用没能删除。",
      });
    },
    onSuccess: (_data, serverId) => afterServerRemoved(queryClient, serverId),
    onSettled: () => invalidatePlugins(queryClient),
  });
}

/** 看的人自己添加的应用（服务器的 `mine`）。 */
export function ownServers(page: PluginsPage | undefined): PluginServer[] {
  return (page?.servers ?? []).filter((server) => server.mine === true);
}

/** 站点预置：不是看的人自己添加的应用。 */
export function presetServers(page: PluginsPage | undefined): PluginServer[] {
  return (page?.servers ?? []).filter((server) => server.mine !== true);
}
