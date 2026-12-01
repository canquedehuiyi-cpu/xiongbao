import { IconKey, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PageEmpty, PageRows, PageShell } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { deleteSavedLoginMutationOptions } from "@/lib/passwords/mutations";
import { savedLoginsQueryOptions } from "@/lib/passwords/queries";
import { queryClient } from "@/query-client";

export const Route = createFileRoute("/_authed/settings/connections/logins")({
  component: SavedLoginsPage,
});

/** 返回连接与技能的登录信息一节。 */
const BACK = {
  label: "连接与技能",
  linkProps: { to: "/settings/connections", hash: "logins" },
} as const;

/**
 * 设置 › 连接与技能 › 已保存的登录（spec §5.3.4 `#logins`，I01–I03）：原来的 `/settings/passwords`，旧地址由
 * U32 带来。人人都有，两个版本一样。
 *
 * The logins you saved from a private sign-in form.
 *
 * The site and username only: a password is write-only, and this page can delete one but never show
 * it. A saved login is used only when you confirm it in a sign-in form.
 *
 * 页名就是列表的名字，所以列表不再另起一节叫同一个名字。工作区关了密码保存时的那句空态原样保留（I03）。
 */
function SavedLoginsPage() {
  const logins = useQuery(savedLoginsQueryOptions());
  const remove = useMutation(deleteSavedLoginMutationOptions(queryClient));
  return (
    <PageShell
      backButton={BACK}
      title="已保存的登录"
      description="你在帮员工登录网站时保存的登录信息。员工永远看不到它们，每次使用都需要你确认。"
    >
      {logins.isPending ? (
        <p className="mt-4 text-muted-foreground text-sm" role="status">
          正在读取已保存的登录…
        </p>
      ) : logins.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          读不到已保存的登录。请刷新页面。
        </p>
      ) : !logins.data.passwordManager ? (
        <PageEmpty>
          这个工作区关闭了密码保存。已有的登录信息会保留，但不会再提供。
        </PageEmpty>
      ) : logins.data.logins.length === 0 ? (
        <PageEmpty>
          还没有保存的登录。帮员工登录网站时勾选“保存登录信息”即可。
        </PageEmpty>
      ) : (
        <PageRows>
          {logins.data.logins.map((login, index) => (
            <div key={login.id}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconKey />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{login.origin}</ItemTitle>
                  <ItemDescription>
                    {login.username}
                    {login.lastUsedAt
                      ? ` · 上次使用 ${new Date(login.lastUsedAt).toLocaleDateString("zh-CN")}`
                      : " · 从未使用"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    aria-label={`删除 ${login.origin} 的登录信息`}
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(login.id)}
                  >
                    <IconTrash />
                  </Button>
                </ItemActions>
              </Item>
            </div>
          ))}
        </PageRows>
      )}
      {remove.error ? (
        <p className="mt-2 text-destructive text-sm" role="alert">
          {remove.error.message}
        </p>
      ) : null}
    </PageShell>
  );
}
