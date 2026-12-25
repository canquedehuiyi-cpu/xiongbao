import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { authProvidersQueryOptions } from "@/lib/auth/queries";
import { accountLinkQueryOptions } from "@/lib/xiongbao-account/queries";

/**
 * 引导没做完时打不开设置，而绑定熊宝账号就在设置里。这一行说明白，也给一条直接过去的路。
 *
 * 只给绑得了的人看：部署接了熊宝账号、这个账户还没绑、也不是用熊宝账号建的。还没读到或没读成就不画，
 * 不耽误引导本身。
 */
export function AccountLinkGuide({
  busy,
  leaving,
  onLink,
}: {
  /** 引导正在结束，不管是往哪里去。 */
  busy: boolean;
  /** 正是为了去绑定而结束的。 */
  leaving: boolean;
  onLink: () => void;
}) {
  const offered = useQuery(authProvidersQueryOptions()).data?.xiongbaoAccount;
  const { data: link } = useQuery({
    ...accountLinkQueryOptions(),
    enabled: !!offered,
  });
  if (!link || link.native || link.account || link.ssoRequired) return null;
  return (
    <section
      aria-label="绑定熊宝账号"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground text-sm"
    >
      <p>已经有熊宝账号？绑定在设置里，做完引导才能打开设置。</p>
      <Button
        disabled={busy}
        onClick={onLink}
        size="sm"
        type="button"
        variant="secondary"
      >
        {leaving ? "正在前往…" : "跳过引导，去绑定"}
      </Button>
    </section>
  );
}
