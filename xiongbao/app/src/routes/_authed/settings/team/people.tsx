import {
  IconLock,
  IconSearch,
  IconShieldCheck,
  IconUser,
  IconUsers,
} from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { StaggerItem } from "@/components/layout/stagger";
import { DirectoryClaimsSection } from "@/components/people/directory-claims-section";
import { InvitationsSection } from "@/components/people/invitations-section";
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
import { Switch } from "@/components/ui/switch";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { terminateMemberComputersMutationOptions } from "@/lib/enterprise/mutations";
import {
  setPersonAccessMutationOptions,
  setPersonRoleMutationOptions,
} from "@/lib/people/mutations";
import { type Person, peopleListQueryOptions } from "@/lib/people/queries";
import { guardSubpage } from "@/lib/settings/audience";
import { queryClient } from "@/query-client";

/**
 * 团队管理 › 成员（N39，原 管理 › 成员）：从团队管理的成员一行进来，旧地址 `/admin/people` 由 U54 转来。
 * 只有团队版管理员进得去，别人送回团队管理（再从那里送回 /settings）。
 */
export const Route = createFileRoute("/_authed/settings/team/people")({
  beforeLoad: guardSubpage("team-admin", "/settings/team"),
  component: PeoplePage,
});

const BACK = {
  label: "团队管理",
  linkProps: { to: "/settings/team" as const, hash: "people" },
};

/** What each provider is called, since the id it registers under is not a name. */
const PROVIDER_NAMES: Record<string, string> = {
  google: "Google",
  microsoft: "Microsoft",
  okta: "Okta",
};

/**
 * The second line of a person's row: how they got here, and when they were last here.
 *
 * The address is the title, so this is everything else worth knowing at a glance while deciding
 * whether somebody should still have access.
 */
function describe(person: Person): string {
  const providers = person.providers
    .map((provider) => PROVIDER_NAMES[provider] ?? provider)
    .join(", ");
  const when = person.lastSignedInAt
    ? `上次登录 ${new Date(person.lastSignedInAt).toLocaleDateString("zh-CN")}`
    : "从未登录";

  if (person.closedBySelf)
    return `本人已注销 · ${providers || "无登录方式"} · ${when}`;
  if (person.heldBy)
    return `${
      person.heldBy === "account"
        ? "熊宝账号已停用，在那边启用后才能进来"
        : "公司目录里已停用，在目录里启用后才能进来"
    } · ${providers || "无登录方式"} · ${when}`;
  if (person.revoked)
    return `已移除访问 · ${providers || "无登录方式"} · ${when}`;
  if (person.configuredAdmin) {
    return `配置指定的管理员 · ${when}`;
  }
  return `${providers || "无登录方式"} · ${when}`;
}

function PeoplePage() {
  const [search, setSearch] = useState("");
  /*
   * Debounced, so typing a name is one request rather than one per keystroke against an aggregate
   * over every user in the deployment.
   */
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const people = useInfiniteQuery(peopleListQueryOptions(query));
  const rows = people.data?.pages.flatMap((page) => page.people) ?? [];
  const currentUser = useQuery(currentUserQueryOptions());
  const setRole = useMutation(setPersonRoleMutationOptions(queryClient));
  const setAccess = useMutation(setPersonAccessMutationOptions(queryClient));
  // Offboarding: stops this person's Bots' computers, keeping their disks. Access is unchanged.
  const terminate = useMutation(terminateMemberComputersMutationOptions());

  // The server refuses these too. Disabling them here is so the screen does not offer something it
  // knows will be refused, not so the rule is enforced in the browser.
  const failure = setRole.error ?? setAccess.error ?? terminate.error;

  return (
    <PageShell
      backButton={BACK}
      description="所有登录过的人。管理员能打开团队管理，其他人只和员工对话。"
      title="成员"
    >
      <DirectoryClaimsSection />
      <InvitationsSection />
      <PageSection
        description="列在 INITIAL_ADMIN_EMAILS 里的地址无论这里怎么显示都是管理员，所以不能在这里修改。地址以前是别人的，不算在内。"
        title="有哪些人"
      >
        {failure ? (
          <p className="mt-4 text-destructive text-sm" role="alert">
            {failure.message}
          </p>
        ) : null}
        {terminate.data ? (
          <p className="mt-4 text-muted-foreground text-sm" role="status">
            已停掉 {terminate.data.stopped.length} 台电脑
            {terminate.data.failed.length > 0
              ? `；${terminate.data.failed.length} 台没能停掉`
              : ""}
            。他们的磁盘会保留。
          </p>
        ) : null}
        {/*
          Server-side search. Filtering what already arrived would only search the first page, which
          is the opposite of what somebody looking for a colleague needs.
        */}
        <Input
          aria-label="搜索成员"
          className="mt-4"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="按名字或邮箱搜索"
          value={search}
        />

        {people.isPending ? null : people.error ? (
          <p className="mt-4 text-destructive text-sm" role="alert">
            读不到成员列表。
          </p>
        ) : rows.length === 0 ? (
          <PageEmpty
            icon={query ? IconSearch : IconUsers}
            title={query ? "没有匹配的人" : "还没有人登录过"}
          >
            {query ? `没有人匹配「${query}」。` : "有人登录后会出现在这里。"}
          </PageEmpty>
        ) : (
          <PageRows>
            {rows.map((person, index) => {
              const isSelf = person.id === currentUser.data?.id;
              const busy = setRole.isPending || setAccess.isPending;
              // 熊宝账号或公司目录停着的，这里恢复不了；能做的是移除，那边启用了也不放他进来。
              const restorable = person.revoked && !person.heldBy;

              return (
                <StaggerItem index={index} key={person.id}>
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      {person.revoked ? (
                        <IconLock />
                      ) : person.role === "admin" ? (
                        <IconShieldCheck />
                      ) : (
                        <IconUser />
                      )}
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>{person.name ?? person.email}</ItemTitle>
                      <ItemDescription>
                        {person.name ? `${person.email} · ` : ""}
                        {describe(person)}
                      </ItemDescription>
                    </ItemContent>
                    {/* 手机宽度下放不下一行时换行，不把开关挤出卡片。 */}
                    <ItemActions className="flex-wrap">
                      {/*
                       * Removing access is the louder decision, so it is a button rather than a
                       * second switch: two switches on one row invites somebody to flip the wrong
                       * one, and these two do very different things.
                       */}
                      <Button
                        disabled={terminate.isPending}
                        onClick={() => terminate.mutate(person.id)}
                        size="sm"
                        variant="outline"
                      >
                        停掉电脑
                      </Button>
                      <Button
                        disabled={busy || isSelf || person.configuredAdmin}
                        onClick={() =>
                          setAccess.mutate({
                            userId: person.id,
                            revoked: !restorable,
                          })
                        }
                        size="sm"
                        variant={restorable ? "outline" : "destructive"}
                      >
                        {restorable ? "恢复" : "移除"}
                      </Button>
                      {/*
                       * The switch's name, said on screen too; its accessible name stays per person.
                       * 名字和开关包在一起：手机宽度下操作区换行时两者不分开，这三个字也不被挤成一字一行。
                       */}
                      <span className="inline-flex shrink-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="whitespace-nowrap text-[12px] text-muted-foreground"
                        >
                          管理员
                        </span>
                        <Switch
                          aria-label={`管理员：${person.email}`}
                          checked={person.role === "admin"}
                          disabled={busy || person.configuredAdmin || isSelf}
                          onCheckedChange={(checked) =>
                            setRole.mutate({
                              userId: person.id,
                              role: checked ? "admin" : "user",
                            })
                          }
                        />
                      </span>
                    </ItemActions>
                  </Item>
                  {index !== rows.length - 1 && <Separator />}
                </StaggerItem>
              );
            })}
          </PageRows>
        )}

        {/*
          Only when there is one. A button that says there is more when there is not is worse than
          no button, and this list ends for most deployments on the first page.
        */}
        {people.hasNextPage ? (
          <Button
            className="mt-4"
            disabled={people.isFetchingNextPage}
            onClick={() => people.fetchNextPage()}
            size="sm"
            variant="outline"
          >
            {people.isFetchingNextPage ? "正在加载…" : "显示更多"}
          </Button>
        ) : null}
      </PageSection>
    </PageShell>
  );
}
