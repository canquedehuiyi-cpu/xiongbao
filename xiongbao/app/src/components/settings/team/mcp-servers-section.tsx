import { IconKey, IconPlug } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { setEnterpriseSettingMutationOptions } from "@/lib/enterprise/mutations";
import {
  type EnterpriseSettings,
  enterpriseOverviewQueryOptions,
  isMcpServerApproved,
  withMcpServerApproval,
} from "@/lib/enterprise/queries";

/**
 * 连接子页里团队版管理员的「MCP 服务器」一节（spec §5.3.4 `#mcp-servers`，O09、O10）：开关「只用已批准的
 * MCP 服务器」，加上每个服务器的批准开关。原来是企业管控页的「MCP 服务器」一节。两种开关写的都是 `mcpAllowlist`。
 *
 * 列的是站点预置和管理员自己的应用（服务器在管理员自己的帧里读，别人的「我的应用」读不到，规格 §5.1）。名单按
 * 应用的名字记：成员从目录加的自己那份和预置同名，跟着预置的批准走；按地址加的本人行名字是服务器起的，名单里
 * 没有，打开后就被拒绝。描述把这一点说出来，免得管理员以为名单之外的只有这里列着的。
 */
export function McpServersSection() {
  return (
    <SettingsSection
      audience={{ who: "team-admin", edition: "team" }}
      description="打开后，员工只能调用这里批准过的 MCP 服务器上的工具，其他服务器的调用都会被拒绝。成员按地址加给自己的应用不在这里列出，打开后它们的调用也会被拒绝。"
      id="mcp-servers"
      title="MCP 服务器"
    >
      <McpServerRows />
    </SettingsSection>
  );
}

/** 只在节画出来以后才读：成员和个人版不碰管理员的接口。 */
function McpServerRows() {
  const queryClient = useQueryClient();
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const setSetting = useMutation(
    setEnterpriseSettingMutationOptions(queryClient),
  );
  if (overview.isPending) return null;
  if (overview.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到 MCP 服务器的设置。请刷新页面。
      </p>
    );
  }
  const allowlist = overview.data.settings.mcpAllowlist;
  const save = (value: EnterpriseSettings["mcpAllowlist"]) =>
    setSetting.mutate({ key: "mcpAllowlist", value });

  return (
    <>
      {setSetting.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {setSetting.error.message}
        </p>
      ) : null}
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconPlug />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>只用已批准的 MCP 服务器</ItemTitle>
            <ItemDescription>
              {allowlist.enabled
                ? `已批准 ${allowlist.servers.length} 个`
                : "已关闭：每个已登记的服务器都可以按授权使用。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="只用已批准的 MCP 服务器"
              checked={allowlist.enabled}
              data-setting-key="enterprise.mcpAllowlist"
              disabled={setSetting.isPending}
              onCheckedChange={(enabled) => save({ ...allowlist, enabled })}
            />
          </ItemActions>
        </Item>
        {overview.data.mcpServers.map((server) => (
          <div key={server.id}>
            <Separator />
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconKey />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{server.title}</ItemTitle>
                <ItemDescription>{server.url}</ItemDescription>
              </ItemContent>
              <ItemActions>
                {/* 每个服务器一个，个数随部署变：同网络的分组行一样不带设置键，键在上面那个开关上。 */}
                <Switch
                  aria-label={`批准 ${server.title}`}
                  checked={isMcpServerApproved(allowlist.servers, server)}
                  disabled={setSetting.isPending}
                  onCheckedChange={(checked) =>
                    save({
                      ...allowlist,
                      servers: withMcpServerApproval(
                        allowlist.servers,
                        server,
                        checked,
                      ),
                    })
                  }
                />
              </ItemActions>
            </Item>
          </div>
        ))}
      </PageRows>
    </>
  );
}
