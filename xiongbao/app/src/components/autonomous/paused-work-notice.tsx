import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect } from "react";
import { WorkNote } from "@/components/autonomous/work-bits";
import { authProvidersQueryOptions } from "@/lib/auth/queries";
import {
  accountLinkQueryOptions,
  pausedWorkQueryOptions,
} from "@/lib/xiongbao-account/queries";

/**
 * 熊宝账号停用或注销时暂停的任务，在各处的列表里和自己关掉的长得一样。这一行说明白，并指到能看原因、能恢复的
 * 地方。没有就不画；读不到也不画，不耽误这一页。
 */
export function PausedWorkNotice() {
  const queryClient = useQueryClient();
  const offered = useQuery(authProvidersQueryOptions()).data?.xiongbaoAccount;
  const { data: link } = useQuery({
    ...accountLinkQueryOptions(),
    enabled: !!offered,
  });
  // 没绑过的没有，本来就用熊宝账号建的工作区在设置里没有那一节。
  const { data } = useQuery({
    ...pausedWorkQueryOptions(),
    enabled: !!link?.account && !link.native,
  });
  // 这一页上的开关和删除各有各的刷新，哪一个做成了，都再问一次还剩几件。
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "success")
          void queryClient.invalidateQueries({
            queryKey: pausedWorkQueryOptions().queryKey,
          });
      }),
    [queryClient],
  );
  if (!data?.items.length) return null;
  return (
    <div className="pb-[14px]" role="status">
      <WorkNote>
        熊宝账号停用或注销后，有 {data.items.length}{" "}
        件任务暂停了，不会自己恢复。
        <Link
          className="underline underline-offset-4"
          hash="xiongbao-account"
          to="/settings"
        >
          查看原因和恢复
        </Link>
      </WorkNote>
    </div>
  );
}
