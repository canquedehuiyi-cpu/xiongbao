import {
  IconBuildingSkyscraper,
  IconChevronRight,
  IconRocket,
  IconUsers,
} from "@tabler/icons-react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { peopleListQueryOptions } from "@/lib/people/queries";
import {
  setupChecklistQueryOptions,
  setupRowsToFix,
} from "@/lib/setup/queries";

/*
 * 团队管理里只有一行、进子页的三节（spec §5.3.7）：成员、平台、部署设置。摘要照「手里有数就画数」：后台
 * 刷新失败时缓存里的数还在，照样画（同 `skills-section.tsx`）；一次都没读到才说读不到。团队管理整页只有
 * 团队版管理员进得去（路由守卫），这几节不再按受众收起。
 */

const chevron = (
  <ItemActions>
    <IconChevronRight className="size-4 text-muted-foreground" />
  </ItemActions>
);

/**
 * 成员 `#people`（N39）：一行「N 位成员」进 `/settings/team/people`。人数数的是成员子页第一页（同一个查询，
 * 进子页不用再读），服务器说还有下一页时写「至少 N 位」，它不给总数。已移除访问的人也在列表里，照样算。
 */
export function PeopleSection() {
  const people = useInfiniteQuery(peopleListQueryOptions());
  const first = people.data?.pages[0];
  const summary = first
    ? first.nextCursor
      ? `至少 ${first.people.length} 位成员`
      : `${first.people.length} 位成员`
    : people.isError
      ? "读不到成员。"
      : "所有登录过的人。";
  return (
    <SettingsSection id="people" title="成员">
      <PageRows>
        <Item render={<Link to="/settings/team/people" />} size="sm">
          <ItemMedia variant="icon">
            <IconUsers />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>成员</ItemTitle>
            <ItemDescription>{summary}</ItemDescription>
          </ItemContent>
          {chevron}
        </Item>
      </PageRows>
    </SettingsSection>
  );
}

/** 平台 `#platform`（N46）：一行进 `/settings/team/platform`，子页标题「平台管理」（§5.8）。 */
export function PlatformSection() {
  return (
    <SettingsSection id="platform" title="平台">
      <PageRows>
        <Item render={<Link to="/settings/team/platform" />} size="sm">
          <ItemMedia variant="icon">
            <IconBuildingSkyscraper />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>平台管理</ItemTitle>
            <ItemDescription>
              查看这个部署服务的所有租户、各自的用量和审计记录，停用或恢复某个租户。
            </ItemDescription>
          </ItemContent>
          {chevron}
        </Item>
      </PageRows>
    </SettingsSection>
  );
}

/**
 * 部署设置 `#setup`：一行，摘要是待办数（要设置、也说了怎么改的那几项，同侧栏徽标的 `useSetupToFix`），进
 * `/settings/setup`（PR1 建的清单页）。团队版管理员的入口在这里；账户与外观 › 关于 那一行只给个人版和本机
 * 评估的成员（§5.3.1）。
 */
export function SetupSection() {
  const checklist = useQuery(setupChecklistQueryOptions());
  const rows = checklist.data?.rows;
  const toFix = rows ? setupRowsToFix(rows) : undefined;
  const summary =
    toFix !== undefined
      ? toFix > 0
        ? `${toFix} 项待设置`
        : "都已就绪"
      : checklist.isError
        ? "读不到部署设置。"
        : "看看哪些已经就绪、哪些还要设置。";
  return (
    <SettingsSection id="setup" title="部署设置">
      <PageRows>
        <Item render={<Link to="/settings/setup" />} size="sm">
          <ItemMedia variant="icon">
            <IconRocket />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>部署设置</ItemTitle>
            <ItemDescription>{summary}</ItemDescription>
          </ItemContent>
          {chevron}
        </Item>
      </PageRows>
    </SettingsSection>
  );
}
