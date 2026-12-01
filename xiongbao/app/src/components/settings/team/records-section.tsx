import { IconChartBar, IconTerminal2 } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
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
  actionRecordsQueryOptions,
  enterpriseOverviewQueryOptions,
} from "@/lib/enterprise/queries";

/**
 * 审批与安全里团队版管理员的「记录与导出」一节（`#records`，O14–O16）：操作录制开关、OpenTelemetry 导出（只读）、
 * 最近录下的命令。原来是企业管控页的「记录与导出」一节。
 */
export function RecordsSection() {
  return (
    <SettingsSection
      audience={{ who: "team-admin", edition: "team" }}
      description="设置 OTEL_EXPORTER_OTLP_ENDPOINT 后，审计事件和员工动作会推送到你的 OpenTelemetry 收集器或 SIEM，并带上 xiongbao.surface 标签。"
      id="records"
      title="记录与导出"
    >
      <RecordsRows />
    </SettingsSection>
  );
}

function RecordsRows() {
  const queryClient = useQueryClient();
  const overview = useQuery(enterpriseOverviewQueryOptions());
  const setSetting = useMutation(
    setEnterpriseSettingMutationOptions(queryClient),
  );
  if (overview.isPending) return null;
  if (overview.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到记录与导出的设置。请刷新页面。
      </p>
    );
  }
  const { settings, otel, actionRecordRetentionDays } = overview.data;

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
            <IconTerminal2 />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>操作录制</ItemTitle>
            <ItemDescription>
              {settings.actionRecording
                ? `员工执行的 Shell 命令会在去除密钥后记录，保留 ${actionRecordRetentionDays} 天。`
                : "已关闭：命令只出现在审计记录里。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="操作录制"
              checked={settings.actionRecording}
              data-setting-key="enterprise.actionRecording"
              disabled={setSetting.isPending}
              onCheckedChange={(checked) =>
                setSetting.mutate({ key: "actionRecording", value: checked })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconChartBar />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>OpenTelemetry 导出</ItemTitle>
            <ItemDescription>
              {otel.configured
                ? "正在通过 OTLP/HTTP 导出。"
                : "未配置。请在服务器上设置 OTEL_EXPORTER_OTLP_ENDPOINT。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <span className="text-muted-foreground text-sm">
              {otel.configured ? "开" : "关"}
            </span>
          </ItemActions>
        </Item>
      </PageRows>
      {settings.actionRecording ? <RecordedActions /> : null}
    </>
  );
}

/** A recorded command's outcome, in words; an unlisted value is shown as the server wrote it. */
const ACTION_OUTCOMES: Record<string, string> = {
  allowed: "已放行",
  refused: "已拦截",
  denied: "已拦截",
  failed: "执行失败",
};

function RecordedActions() {
  const actions = useQuery(actionRecordsQueryOptions());
  if (actions.isPending) return null;
  if (actions.error)
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到录制的操作。
      </p>
    );
  if (actions.data.length === 0)
    return <PageEmpty>还没有录制到命令。</PageEmpty>;
  return (
    <PageRows>
      {actions.data.map((action, index) => (
        <div key={action.id}>
          {index > 0 ? <Separator /> : null}
          <Item size="sm">
            <ItemContent>
              <ItemTitle className="font-mono text-xs">
                {action.command}
              </ItemTitle>
              <ItemDescription>
                {action.surface === "local"
                  ? "成员自己的电脑"
                  : `员工 ${action.botId ?? "?"}`}{" "}
                · {ACTION_OUTCOMES[action.outcome] ?? action.outcome} ·{" "}
                {new Date(action.createdAt).toLocaleString("zh-CN")}
              </ItemDescription>
            </ItemContent>
          </Item>
        </div>
      ))}
    </PageRows>
  );
}
