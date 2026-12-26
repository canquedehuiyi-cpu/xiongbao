import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { authProvidersQueryOptions } from "@/lib/auth/queries";
import {
  accountLinkQueryOptions,
  canLink,
} from "@/lib/xiongbao-account/queries";

/**
 * 还没有对话的人，在首页看到一行：已经有熊宝账号的，去设置里绑定。
 *
 * 只给绑得了的人看：部署接了熊宝账号、这个账户还没绑、也不是用熊宝账号建的。还没读到或没读成就不画。
 * 不绑也能直接聊天，所以只是一行小字，不挡着输入框。
 */
export function AccountLinkGuide() {
  const offered = useQuery(authProvidersQueryOptions()).data?.xiongbaoAccount;
  const { data: link } = useQuery({
    ...accountLinkQueryOptions(),
    enabled: !!offered,
  });
  if (!link || !canLink(link)) return null;
  return (
    <p className="mt-1 w-full max-w-2xl text-[12px] text-faint text-center">
      已经有熊宝账号？
      <Link className="underline" hash="xiongbao-account" to="/settings">
        去绑定
      </Link>
      ，以后两边用同一个账号登录。
    </p>
  );
}
