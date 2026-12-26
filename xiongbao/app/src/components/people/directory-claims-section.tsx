import { IconUserQuestion } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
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
import {
  type DirectoryClaim,
  directoryClaimsQueryOptions,
  isOpen,
  reopenDirectoryClaimMutationOptions,
} from "@/lib/people/directory-claims";
import { queryClient } from "@/query-client";
import { DirectoryClaimDialog } from "./directory-claim-dialog";

const moment = (at: string) =>
  new Date(at).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** 这个人现在到哪一步了，下一步该做什么。 */
function standing({ decision, lastAskedAt }: DirectoryClaim): string {
  if (!decision) return `等待核实 · 目录 ${moment(lastAskedAt)} 来问过`;
  if (decision.lapsed === "changed") return "上次核实以后资料变了，请重新核实";
  if (decision.lapsed === "expired")
    return "上次确认已经超过 7 天，目录还没有接管，请重新核实";
  const by = `${decision.by.name ?? "管理员"} ${moment(decision.at)} 核实`;
  return decision.answer === "same"
    ? `是同一个人 · ${by} · 等目录接管，${moment(decision.until ?? decision.at)} 前有效`
    : `不是同一个人 · ${by} · 请在公司目录里给对方换一个邮箱`;
}

/**
 * 目录认不出的人：公司目录要添加、但邮箱上已经有账号、又没有登录记录能证明是同一个人的。管理员逐个打开，看过
 * 两边的资料，说明怎么核实的，再下结论。没有批量，也没有「邮箱相同就通过」。没有这样的人时不画这一节。
 */
export function DirectoryClaimsSection() {
  const list = useQuery(directoryClaimsQueryOptions());
  const reopen = useMutation(reopenDirectoryClaimMutationOptions(queryClient));
  const [opened, setOpened] = useState<DirectoryClaim | null>(null);
  const claims = list.data?.claims ?? [];
  if (claims.length === 0 && !opened && !list.error) return null;
  const failure = reopen.error ?? list.error;
  const awaited = claims.some(
    (claim) => !isOpen(claim) && claim.decision?.answer === "same",
  );

  return (
    <PageSection
      description="公司目录要添加这些人，但他们的邮箱上已经有账号，没有登录记录能证明是同一个人。请逐个核实身份再下结论，邮箱相同不算证据。核实之前，目录管不到这些账号，对方离职时也不会自动停用。"
      title="目录认不出的人"
    >
      {failure ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {failure.message}
        </p>
      ) : null}
      {awaited ? (
        <p className="mt-4 text-muted-foreground text-sm" role="status">
          已经确认的人，要等公司目录再次发来才会接管。Entra 会自动重试，Okta
          需要在它的管理后台里对这个人点重试。
        </p>
      ) : null}
      {claims.length > 0 ? (
        <PageRows>
          {claims.map((claim, index) => (
            <Fragment key={claim.id}>
              <Item size="sm">
                <ItemMedia variant="icon">
                  <IconUserQuestion />
                </ItemMedia>
                <ItemContent className="min-w-32">
                  <ItemTitle className="line-clamp-none w-auto [overflow-wrap:anywhere]">
                    {claim.directory.displayName}
                  </ItemTitle>
                  <ItemDescription className="line-clamp-none [overflow-wrap:anywhere]">
                    {claim.directory.displayName === claim.directory.email
                      ? ""
                      : `${claim.directory.email} · `}
                    {standing(claim)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  {isOpen(claim) ? (
                    <Button
                      aria-label={`核实 ${claim.directory.displayName}`}
                      onClick={() => {
                        reopen.reset();
                        setOpened(claim);
                      }}
                      size="sm"
                    >
                      核实
                    </Button>
                  ) : (
                    <Button
                      aria-label={`撤回对 ${claim.directory.displayName} 的结论`}
                      disabled={reopen.isPending}
                      onClick={() => reopen.mutate(claim.id)}
                      size="sm"
                      variant="outline"
                    >
                      撤回结论
                    </Button>
                  )}
                </ItemActions>
              </Item>
              {index !== claims.length - 1 && <Separator />}
            </Fragment>
          ))}
        </PageRows>
      ) : null}
      {list.data?.more ? (
        <p className="mt-4 text-muted-foreground text-sm">
          人数较多，这里先显示一部分。处理完这些，后面的会接着出现。
        </p>
      ) : null}
      {opened ? (
        <DirectoryClaimDialog
          // 目录又来问过、资料变了，就换成新的，不让人对着旧资料下结论。
          claim={claims.find((claim) => claim.id === opened.id) ?? opened}
          key={opened.id}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </PageSection>
  );
}
