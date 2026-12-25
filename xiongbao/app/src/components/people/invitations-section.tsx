import { IconMail } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import {
  invitePersonMutationOptions,
  revokeInvitationMutationOptions,
} from "@/lib/people/mutations";
import { invitationListQueryOptions } from "@/lib/people/queries";
import { queryClient } from "@/query-client";

const until = (expiresAt: string) =>
  new Date(expiresAt).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/**
 * 邀请新成员：填邮箱，得到一个链接，自己发给对方。链接只在生成的这一次看得到（服务器只存摘要），
 * 丢了就再邀请一次，旧链接随之作废。账号由外部身份系统管理的部署没有这一节。
 */
export function InvitationsSection() {
  const list = useQuery(invitationListQueryOptions());
  const invite = useMutation(invitePersonMutationOptions(queryClient));
  const revoke = useMutation(revokeInvitationMutationOptions(queryClient));
  const [email, setEmail] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  if (list.isPending) return null;
  if (list.data?.available === false) return null;
  const waiting = list.data?.invitations ?? [];
  // A link that was withdrawn a moment ago is no longer worth copying.
  const made =
    invite.data && waiting.some((one) => one.id === invite.data.invitation.id)
      ? invite.data
      : null;
  const failure = list.error ?? invite.error ?? revoke.error;
  const ssoRequired = list.data?.ssoRequired === true;

  return (
    <PageSection
      description={
        ssoRequired
          ? "已经要求单点登录，新成员从公司的身份系统进来，不用邀请链接。请在身份系统里添加对方。"
          : list.data?.signUp === "open"
            ? "现在任何人都能自己注册（SIGNUP_MODE=open）。你也可以给指定的人发邀请链接。"
            : "没有公开注册，新成员要用你发的邀请链接注册。链接 7 天内有效，只能用一次。"
      }
      title="邀请新成员"
    >
      {failure ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {failure.message}
        </p>
      ) : null}
      {ssoRequired ? null : (
        <form
          className="mt-4 flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!email.trim() || invite.isPending) return;
            setCopied(false);
            setCopyFailed(false);
            revoke.reset();
            invite.mutate(email.trim(), { onSuccess: () => setEmail("") });
          }}
        >
          <Input
            aria-label="新成员的邮箱"
            autoComplete="off"
            className="min-w-0 flex-1"
            onChange={(event) => setEmail(event.target.value)}
            placeholder="对方的邮箱"
            type="email"
            value={email}
          />
          <Button disabled={!email.trim() || invite.isPending} type="submit">
            {invite.isPending ? "正在生成…" : "生成邀请链接"}
          </Button>
        </form>
      )}
      {made ? (
        <div className="mt-3 flex flex-col gap-2" role="status">
          <p className="text-muted-foreground text-sm">
            把这个链接发给 {made.invitation.email}。它只显示这一次。
          </p>
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label="邀请链接"
              className="min-w-0 flex-1"
              onFocus={(event) => event.target.select()}
              readOnly
              value={made.link}
            />
            <Button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(made.link);
                  setCopied(true);
                  setCopyFailed(false);
                } catch {
                  setCopyFailed(true);
                }
              }}
              type="button"
              variant="outline"
            >
              {copied ? "已复制" : "复制链接"}
            </Button>
          </div>
          {copyFailed ? (
            <p className="text-destructive text-sm" role="alert">
              没能复制，请手动选中链接复制。
            </p>
          ) : null}
        </div>
      ) : null}
      {waiting.length > 0 ? (
        <PageRows>
          {waiting.map((one, index) => (
            <Fragment key={one.id}>
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconMail />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{one.email}</ItemTitle>
                  <ItemDescription>
                    {one.role === "admin" ? "注册后是管理员 · " : ""}
                    还没有注册 · {until(one.expiresAt)} 前有效
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    aria-label={`撤回给 ${one.email} 的邀请`}
                    disabled={revoke.isPending}
                    onClick={() => revoke.mutate(one.id)}
                    size="sm"
                    variant="outline"
                  >
                    撤回
                  </Button>
                </ItemActions>
              </Item>
              {index !== waiting.length - 1 && <Separator />}
            </Fragment>
          ))}
        </PageRows>
      ) : null}
    </PageSection>
  );
}
