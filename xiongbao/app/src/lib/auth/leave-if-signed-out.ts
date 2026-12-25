import type { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { forgetSession } from "@/lib/session-memory";
import { clearSkin } from "@/skins/store";
import { currentUserQueryOptions } from "./queries";

/**
 * 实时连接断开时问一句「我还登录着吗」。登录在别处被收回了（熊宝账号停用、在别的页面退出），这个页面就跟自己点了
 * 退出登录一样回到登录页，正在进行的语音通话也随页面一起结束；只是断线的，什么都不做。问不到当作还登录着，下次重连
 * 断开时再问。
 */
export async function leaveIfSignedOut(
  queryClient: QueryClient,
  router: Pick<AnyRouter, "invalidate">,
): Promise<void> {
  const user = await queryClient
    .fetchQuery({ ...currentUserQueryOptions(), staleTime: 0 })
    .catch(() => undefined);
  if (user !== null) return;
  forgetSession();
  clearSkin();
  // 登录的门（`_authed`）再走一遍，由它送去登录页，并记下回来的地方。
  await router.invalidate();
}
