import { createFileRoute } from "@tanstack/react-router";
import { CapabilitiesShell } from "@/components/capabilities/capabilities-shell";
import { MarketScreen } from "@/components/market/market-screen";
import { leaveMarketIfPersonal, skillsMarketSearch } from "@/lib/market/route";

/** 能力 › 技能：市场的一个页签。个人版没有市场，去设置里原来的页。 */
export const Route = createFileRoute("/_authed/_app/capabilities/skills")({
  validateSearch: skillsMarketSearch,
  beforeLoad: ({ context, search }) =>
    leaveMarketIfPersonal(
      context.queryClient,
      "/settings/connections/skills",
      search,
    ),
  component: SkillsPage,
});

function SkillsPage() {
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  return (
    <CapabilitiesShell>
      <MarketScreen
        onSearch={(next) => navigate({ search: next, replace: true })}
        search={search}
        tab="skills"
      />
    </CapabilitiesShell>
  );
}
