import { createFileRoute } from "@tanstack/react-router";
import { CapabilitiesShell } from "@/components/capabilities/capabilities-shell";
import { MarketScreen } from "@/components/market/market-screen";
import { leaveMarketIfPersonal, marketSearch } from "@/lib/market/route";

/** 能力 › 连接器：市场的一个页签。个人版没有市场，去设置里原来的页。 */
export const Route = createFileRoute("/_authed/_app/capabilities/connectors")({
  validateSearch: marketSearch,
  beforeLoad: ({ context, search }) =>
    leaveMarketIfPersonal(
      context.queryClient,
      "/settings/connections/apps",
      search,
    ),
  component: ConnectorsPage,
});

function ConnectorsPage() {
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  return (
    <CapabilitiesShell>
      <MarketScreen
        onSearch={(next) => navigate({ search: next, replace: true })}
        search={search}
        tab="connectors"
      />
    </CapabilitiesShell>
  );
}
