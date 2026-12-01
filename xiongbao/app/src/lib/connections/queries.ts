import { queryOptions } from "@tanstack/react-query";
import { sharedUseKeys } from "@/lib/plugins/shared-use";
import { readSharedUse } from "./shared-use";

/**
 * 一位员工用团队账号的记录，分成四种读（见 `./shared-use`）。键挂在 `sharedUseKeys.bot` 下面：审批收件箱和
 * 申请批准刷新那一支时，这里跟着刷新。不轮询，设置页打开时读一次。
 */
export function sharedUseReadQueryOptions(botId: string, enabled = true) {
  return queryOptions({
    queryKey: [...sharedUseKeys.bot(botId), "read"] as const,
    queryFn: () => readSharedUse(botId),
    enabled,
    staleTime: 30_000,
  });
}
