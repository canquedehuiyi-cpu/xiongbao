import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CapabilitiesSection } from "@/components/admin/controls/capabilities-section";
import { PageShell } from "@/components/layout/page-shell";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import { BrokerQuotaSection } from "@/components/settings/team/broker-quota-section";
import { IdentityProvidersSection } from "@/components/settings/team/identity-providers-section";
import { SignInSection } from "@/components/settings/team/sign-in-section";
import {
  PeopleSection,
  PlatformSection,
  SetupSection,
} from "@/components/settings/team/team-entry-sections";
import { enterpriseOverviewQueryOptions } from "@/lib/enterprise/queries";
import { identityProviderListQueryOptions } from "@/lib/identity-providers/queries";
import { peopleListQueryOptions } from "@/lib/people/queries";
import { pluginQuotaQueryOptions } from "@/lib/plugins/queries";
import { guardSubpage } from "@/lib/settings/audience";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";
import { setupChecklistQueryOptions } from "@/lib/setup/queries";

/**
 * 团队管理（spec §5.3.7）：只有团队版管理员进得去，成员和个人版送回 /settings。节的顺序照设计稿：成员、权限、
 * 第三方应用额度、登录、身份提供方、平台、部署设置。原来分散在管理后台的成员、权限、身份提供方、平台管理几页和企业管控的
 * 「登录」一节；旧地址由 `SETTINGS_MOVES` 的 U18、U54–U60 转来（带锚点的落到对应一节）。
 *
 * 整页都是管理员的设置，所以「只有管理员看得到。改动对所有成员生效。」放在页头说一次，不在每节重复。
 */
export const Route = createFileRoute("/_authed/settings/team/")({
  beforeLoad: guardSubpage("team-admin", "/settings"),
  component: TeamSettingsPage,
});

function TeamSettingsPage() {
  useAnchorScroll(useSectionsSettled());
  return (
    <PageShell description={TEAM_ADMIN_NOTE} title="团队管理">
      <PeopleSection />
      <CapabilitiesSection />
      <BrokerQuotaSection />
      <SignInSection />
      <IdentityProvidersSection />
      <PlatformSection />
      <SetupSection />
    </PageShell>
  );
}

/**
 * 各节的内容都画出来了没有（读完了，不论成败）。旧地址带锚点进来（U55、U57、U58）时要等到这时再滚：节的
 * 外壳一开始就在，内容晚到。先滚的话，目标节在一页空节里离页顶不远、根本滚不动，等权限的 12 行、身份提供方
 * 的列表陆续插进上面，目标就被挤到屏幕下方甚至屏幕外。读的是各节自己的同一批查询，不多发请求。
 */
function useSectionsSettled(): boolean {
  const people = useInfiniteQuery(peopleListQueryOptions());
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const providers = useQuery(identityProviderListQueryOptions());
  const setup = useQuery(setupChecklistQueryOptions());
  const quota = useQuery(pluginQuotaQueryOptions());
  return [people, overview, providers, setup, quota].every(
    (query) => !query.isPending,
  );
}
