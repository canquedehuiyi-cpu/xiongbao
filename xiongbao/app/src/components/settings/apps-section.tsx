import { IconChevronRight, IconPlug } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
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
import {
  connectionsQueryOptions,
  personalConnections,
} from "@/lib/plugins/queries";

/**
 * 连接与技能的「应用」一节（spec §5.3.4 `#apps`）：一行「连接 · 已连接 N 个应用」，进子页
 * `/settings/connections/apps`。N 数的是你自己连上的应用，团队账号不算。所有人都有。
 */
export function AppsSection() {
  const connections = useQuery(connectionsQueryOptions());
  const yours = connections.data
    ? new Set(
        personalConnections(connections.data.connections ?? []).map(
          (row) => row.serverId,
        ),
      ).size
    : null;
  return (
    <SettingsSection id="apps" title="应用">
      <PageRows>
        <Item render={<Link to="/settings/connections/apps" />} size="sm">
          <ItemMedia variant="icon">
            <IconPlug />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>连接</ItemTitle>
            <ItemDescription>
              {connections.error
                ? "读不到你的连接。"
                : yours === null
                  ? "员工代你使用的应用和账号。"
                  : `已连接 ${yours} 个应用`}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
      </PageRows>
    </SettingsSection>
  );
}
