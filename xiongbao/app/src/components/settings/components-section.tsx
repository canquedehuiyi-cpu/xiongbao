import { IconChevronRight, IconLayoutGrid } from "@tabler/icons-react";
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
import { componentListQueryOptions } from "@/lib/components/queries";

/**
 * 界面组件（spec §5.3.2 `#components`）：一行「N 个已发布的组件」，进子页 `/settings/models/components`。
 * 所有人都看得到；列表和详情在子页里，管理员多的「配置」和「试验台」也在那里。
 */
export function ComponentsSection() {
  const components = useQuery(componentListQueryOptions());
  const published = components.data?.filter((component) => component.published);
  return (
    <SettingsSection id="components" title="界面组件">
      <PageRows>
        <Item render={<Link to="/settings/models/components" />} size="sm">
          <ItemMedia variant="icon">
            <IconLayoutGrid />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>
              {published ? `${published.length} 个已发布的组件` : "界面组件"}
            </ItemTitle>
            <ItemDescription>
              {components.error
                ? "读不到组件。"
                : "员工可以在对话里直接画出来、代替大段文字描述的组件。"}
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
