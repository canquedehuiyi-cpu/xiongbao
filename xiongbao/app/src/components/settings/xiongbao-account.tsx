import { IconLink } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { PageRows } from "@/components/layout/page-shell";
import { PausedWorkList } from "@/components/settings/paused-work";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { authProvidersQueryOptions } from "@/lib/auth/queries";
import {
  type AccountLink,
  accountLinkQueryOptions,
  canLink,
  settleAccountLinkMutationOptions,
  startAccountLinkMutationOptions,
} from "@/lib/xiongbao-account/queries";
import { queryClient } from "@/query-client";

/** 从熊宝账号那边回来没成的原因，服务端写在地址里（`link-routes.ts`）。 */
const PROBLEMS = {
  expired: "这次绑定已经过期，请重新开始。",
  mismatch: "中途换了另一个熊宝账号，为了安全没有绑定，请重新开始。",
  disabled: "这个熊宝账号已停用，不能绑定。",
  unavailable: "暂时连不上熊宝账号，请稍后再试。",
} as const;
export type LinkProblem = keyof typeof PROBLEMS;

export function linkProblem(value: unknown): LinkProblem | undefined {
  return typeof value === "string" && Object.hasOwn(PROBLEMS, value)
    ? (value as LinkProblem)
    : undefined;
}

function describe(link: AccountLink): string {
  // 绑着的已经注销，就和没绑一样，只是要说一声原来那个怎么了。
  const bound = link.account?.closed ? null : link.account;
  if (bound?.disabled)
    return `已绑定「${bound.userName}」，但这个熊宝账号停用了。请用原来的方式登录。`;
  if (bound && link.ssoRequired)
    return `已绑定「${bound.userName}」，但你的组织要求使用单点登录，现在不能用它登录。`;
  if (link.ssoRequired) return "你的组织要求使用单点登录，不能绑定熊宝账号。";
  if (bound) return `已绑定「${bound.userName}」。用它登录，进的就是这个账户。`;
  if (link.pending)
    return `要绑定「${link.pending.userName}」吗？以后能登录它的人，就能进这个账户。不是你自己的账号，请取消。`;
  if (link.account)
    return `原来绑定的「${link.account.userName}」已经注销，不能再用。可以绑定新的熊宝账号，这里的内容都还在。`;
  return "还没有绑定。绑好后，用熊宝账号登录也会进到这个账户；原来的登录方式和内容都不变。";
}

/**
 * 「熊宝账号」一节：把熊宝账号绑到现在登录着的账户上。部署没有接熊宝账号，整节不画；本来就是用熊宝账号建的
 * 工作区，只在有暂停的任务要看时画。
 */
export function XiongbaoAccountSection({
  onLeave = (address) => window.location.assign(address),
  problem,
}: {
  problem?: LinkProblem;
  onLeave?: (address: string) => void;
}) {
  const offered = useQuery(authProvidersQueryOptions()).data?.xiongbaoAccount;
  const query = useQuery({ ...accountLinkQueryOptions(), enabled: !!offered });
  const settle = useMutation(settleAccountLinkMutationOptions(queryClient));
  const [open, setOpen] = useState(false);
  const link = query.data;
  if (!offered) return null;
  if (link?.native) return <PausedWorkList alone />;
  // 还不知道要不要画：只留个位置，地址里带着 `#xiongbao-account` 的找得到。
  if (!link && !query.isError) return <div id="xiongbao-account" />;
  const notice =
    settle.error?.message ??
    query.error?.message ??
    (problem && (!link || canLink(link)) && !link?.pending
      ? PROBLEMS[problem]
      : null);
  return (
    <SettingsSection id="xiongbao-account" title="熊宝账号">
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconLink />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>绑定熊宝账号</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {link ? describe(link) : null}
            </ItemDescription>
            {notice ? (
              <p className="text-destructive text-sm" role="alert">
                {notice}
              </p>
            ) : null}
          </ItemContent>
          {link && canLink(link) ? (
            <ItemActions>
              {link.pending ? (
                <>
                  <Button
                    disabled={settle.isPending}
                    onClick={() => settle.mutate(null)}
                    size="sm"
                    variant="outline"
                  >
                    取消
                  </Button>
                  <Button
                    disabled={settle.isPending}
                    onClick={() =>
                      link.pending && settle.mutate(link.pending.id)
                    }
                    size="sm"
                  >
                    {settle.isPending ? "请稍候…" : "确认绑定"}
                  </Button>
                </>
              ) : (
                <Button
                  onClick={() => {
                    settle.reset();
                    setOpen(true);
                  }}
                  size="sm"
                  variant="outline"
                >
                  绑定
                </Button>
              )}
            </ItemActions>
          ) : null}
        </Item>
      </PageRows>
      {link?.account ? <PausedWorkList /> : null}
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>绑定熊宝账号</DialogTitle>
            <DialogDescription>
              先确认这个账户是你本人的，再去登录你的熊宝账号，回来后点一次确认。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4">
            {link ? (
              <StartForm onLeave={onLeave} password={link.password} />
            ) : null}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}

function StartForm({
  onLeave,
  password: needsPassword,
}: {
  password: boolean;
  onLeave: (address: string) => void;
}) {
  const id = useId();
  const [password, setPassword] = useState("");
  const start = useMutation({
    ...startAccountLinkMutationOptions(),
    onSuccess: onLeave,
  });
  // 成功后浏览器正要离开，按钮不再放开。
  const busy = start.isPending || start.isSuccess;
  return (
    <form
      className="flex w-full flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) start.mutate(needsPassword ? password : undefined);
      }}
    >
      {needsPassword ? (
        <>
          <label htmlFor={id}>这个账户现在的密码</label>
          <Input
            autoComplete="current-password"
            disabled={busy}
            id={id}
            onChange={(event) => {
              setPassword(event.target.value);
              start.reset();
            }}
            required
            type="password"
            value={password}
          />
        </>
      ) : null}
      {start.error ? (
        <p className="text-destructive text-sm" role="alert">
          {start.error.message}
        </p>
      ) : null}
      <Button
        className="self-end"
        disabled={busy || (needsPassword && password.length === 0)}
        type="submit"
      >
        {busy ? "正在打开…" : "去登录熊宝账号"}
      </Button>
    </form>
  );
}
