import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { currentUserQueryOptions } from "./queries";
import { currentPageUserId } from "./session-watch";

/**
 * 打开这一页的人，知道以后就不再变。
 *
 * 查询缓存里的「我是谁」随时可能被别处重新读过，变成没登录，或者变成后来登录的人；这一页上的话却还是原来那个人
 * 写的。跟着缓存走，排着队的话会被当成没有主人的清掉，草稿会记到后来的人名下。身份真的变了时，`SessionWatch` 会
 * 带着整页离开。
 */
export function usePageAccount(): string | undefined {
  const now = useQuery({ ...currentUserQueryOptions(), enabled: false }).data
    ?.id;
  const [opened, setOpened] = useState(() => currentPageUserId() ?? now);
  if (opened === undefined && now !== undefined) setOpened(now);
  return opened ?? now;
}
