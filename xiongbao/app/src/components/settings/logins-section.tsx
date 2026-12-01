import { IconChevronRight, IconKey } from "@tabler/icons-react";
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
import { savedLoginsQueryOptions } from "@/lib/passwords/queries";

/**
 * 连接与技能的「登录信息」一节（spec §5.3.4 `#logins`）：一行「已保存的登录 · N 条」，进子页
 * `/settings/connections/logins`。所有人都有，两个版本一样。
 *
 * 工作区关了密码保存时，已保存的登录还在（子页的空态这样说），这一行照样数它们。手里有数就画数：后台刷新失败时
 * 缓存里的列表还在，照样数；没有列表又读不到，才说读不到。
 *
 * 子页里删一条是唯一的写，删除不算设置；这一行带 `logins` 键，同「允许的模型」那一行带它打开的对话框写的数据。
 */
export function LoginsSection() {
  const logins = useQuery(savedLoginsQueryOptions());
  const count = logins.data ? logins.data.logins.length : null;
  return (
    <SettingsSection id="logins" title="登录信息">
      <PageRows>
        <Item
          data-setting-key="logins"
          render={<Link to="/settings/connections/logins" />}
          size="sm"
        >
          <ItemMedia variant="icon">
            <IconKey />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>已保存的登录</ItemTitle>
            <ItemDescription>
              {count !== null
                ? `${count} 条`
                : logins.isError
                  ? "读不到已保存的登录。"
                  : "你帮员工登录网站时保存的登录信息。"}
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
