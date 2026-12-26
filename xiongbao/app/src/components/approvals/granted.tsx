import {
  IconApps,
  IconChevronRight,
  IconDeviceDesktop,
  IconFolder,
  IconKey,
  IconMessage,
  IconShieldCheck,
  IconUsers,
} from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { connectorName } from "@xiongbao/shared/tool-name";
import { Fragment, type ReactNode } from "react";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { useBotNames } from "@/lib/agents/bot-names";
import {
  type ApprovalRuleRow,
  approvalInboxOptions,
  type ConversationGrant,
  revokeApprovalRuleMutationOptions,
  revokeConversationGrantMutationOptions,
} from "@/lib/approvals";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { setDeviceAppTrustMutationOptions } from "@/lib/devices/mutations";
import {
  devicesSummaryQueryOptions,
  type RegisteredDevice,
} from "@/lib/devices/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import {
  revokeTeamBotConsentMutationOptions,
  teamBotConsentsQueryOptions,
} from "@/lib/team-bots";
import { queryClient } from "@/query-client";
import { allowedWords } from "./conversation-allowances";
import { useRuleWords } from "./rules";

/** 一项授权：做什么、给了谁、到什么时候，右边一个「撤销」。每种授权都用这一行，读法才一样。 */
function GrantRow({
  icon,
  title,
  description,
  pending,
  error,
  onRevoke,
}: {
  icon: ReactNode;
  title: string;
  description: ReactNode;
  pending: boolean;
  error: Error | null;
  onRevoke: () => void;
}) {
  return (
    <Item size="sm">
      <ItemMedia variant="icon">{icon}</ItemMedia>
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          {description}
        </ItemDescription>
        {error ? (
          <p className="text-destructive text-sm" role="alert">
            {error.message}
          </p>
        ) : null}
      </ItemContent>
      <ItemActions>
        <Button
          aria-label={`撤销：${title}`}
          disabled={pending}
          onClick={onRevoke}
          size="sm"
          variant="outline"
        >
          {pending ? "正在撤销…" : "撤销"}
        </Button>
      </ItemActions>
    </Item>
  );
}

function RuleGrant({
  rule,
  paused,
}: {
  rule: ApprovalRuleRow;
  /** 管理员关掉了个人规则：授权还留着，但现在不生效，说清楚，不让人以为它还管用。 */
  paused: boolean;
}) {
  const revoke = useMutation(revokeApprovalRuleMutationOptions(queryClient));
  const { title, match } = useRuleWords(rule);
  return (
    <GrantRow
      description={[
        match || (rule.botId === "*" ? "所有员工" : null),
        paused ? "管理员关闭了个人规则，暂不生效" : "一直有效，直到你撤销",
      ]
        .filter(Boolean)
        .join(" · ")}
      error={revoke.error}
      icon={<IconShieldCheck />}
      onRevoke={() => revoke.mutate(rule.id)}
      pending={revoke.isPending}
      title={title}
    />
  );
}

function ConversationGrantRow({
  grant,
  channelId,
}: {
  grant: ConversationGrant;
  /** 这段对话在会话列表里时才有：给一个回去看看的入口。 */
  channelId?: string;
}) {
  const revoke = useMutation(
    revokeConversationGrantMutationOptions(queryClient),
  );
  const botName = useBotNames();
  const name = botName(grant.botId);
  return (
    <GrantRow
      description={
        <>
          {name ? `员工 ${name} · ` : ""}
          {channelId ? (
            <Link
              className="underline underline-offset-4"
              params={{ channelId }}
              to="/channel/$channelId"
            >
              只在这段对话里
            </Link>
          ) : (
            "只在一段对话里"
          )}
          有效，直到你撤销
        </>
      }
      error={revoke.error}
      icon={<IconMessage />}
      onRevoke={() => revoke.mutate(grant.id)}
      pending={revoke.isPending}
      title={allowedWords(grant)}
    />
  );
}

function DeviceAppGrant({
  device,
  app,
}: {
  device: RegisteredDevice;
  app: { ref: string; name: string };
}) {
  const trust = useMutation(
    setDeviceAppTrustMutationOptions(queryClient, device.id),
  );
  return (
    <GrantRow
      description={`电脑 ${device.name} · 它声明只读的操作不再逐次问你，会改动东西的仍然先问 · 一直有效，直到你撤销`}
      error={trust.error}
      icon={<IconApps />}
      onRevoke={() => trust.mutate({ ref: app.ref, trusted: false })}
      pending={trust.isPending}
      title={`${app.name}：只读免审`}
    />
  );
}

function SharedEmployeeGrant({
  serverId,
  botId,
  once = false,
}: {
  serverId: string;
  /** 不带就是给所有共享员工的。 */
  botId?: string;
  once?: boolean;
}) {
  const revoke = useMutation(revokeTeamBotConsentMutationOptions(queryClient));
  const botName = useBotNames();
  const name = botId ? botName(botId) : "";
  return (
    <GrantRow
      description={[
        botId ? (name ? `共享员工 ${name}` : "一位共享员工") : "所有共享员工",
        once ? "只用一次，还没用掉" : "一直有效，直到你撤销",
      ].join(" · ")}
      error={revoke.error}
      icon={<IconUsers />}
      onRevoke={() => revoke.mutate({ serverId, ...(botId ? { botId } : {}) })}
      pending={revoke.isPending}
      title={`用你自己的 ${connectorName(serverId)} 账号`}
    />
  );
}

/** 不在这一页撤销的授权：说清它是什么，点进去管。 */
function ElsewhereRow({
  icon,
  title,
  description,
  link,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  link: { to: string; hash?: string };
}) {
  return (
    <Item render={<Link {...(link as { to: "/settings" })} />} size="sm">
      <ItemMedia variant="icon">{icon}</ItemMedia>
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        <ItemDescription className="line-clamp-none">
          {description}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <IconChevronRight className="size-4 text-muted-foreground" />
      </ItemActions>
    </Item>
  );
}

/**
 * 你已经给的授权（2026-12-26）：以前散在对话顶上、每位员工的页面、规则、设备和团队员工几处，没有一处能看全。
 * 这里把还有效的都列出来，每一项写清给了谁、能做什么、到什么时候，旁边就能撤销。撤销用的是各处原有的
 * 接口，撤销后下一次就重新问。
 *
 * 桌面操控没有长期授权，这里只写明这一点；正在进行的桌面操作由电脑上的提示条和快捷键停。
 */
export function GrantedSection() {
  const audience = useSettingsAudience();
  const inbox = useQuery(approvalInboxOptions());
  const devices = useQuery(devicesSummaryQueryOptions());
  const channels = useInfiniteQuery(channelListQueryOptions());
  const consents = useQuery({
    ...teamBotConsentsQueryOptions(),
    // 个人版没有共享员工。
    enabled: audience.ready && audience.edition === "team",
  });

  const paused = inbox.data?.team?.customRulesEnabled === false;
  const rules = (inbox.data?.rules ?? []).filter(
    (rule) => rule.behaviour === "allow",
  );
  const conversations = inbox.data?.conversationGrants ?? [];
  const apps = (devices.data ?? []).flatMap((device) =>
    (device.apps ?? [])
      .filter((app) => app.trustReadOnly === true)
      .map((app) => ({ device, app })),
  );
  const rows: { key: string; row: ReactNode }[] = [
    ...rules.map((rule) => ({
      key: `rule-${rule.id}`,
      row: <RuleGrant paused={paused} rule={rule} />,
    })),
    ...conversations.map((grant) => ({
      key: `conversation-${grant.id}`,
      row: (
        <ConversationGrantRow
          channelId={
            channels.data?.find(
              (channel) => channel.threadId === grant.threadId,
            )?.id
          }
          grant={grant}
        />
      ),
    })),
    ...apps.map(({ device, app }) => ({
      key: `app-${device.id}-${app.ref}`,
      row: <DeviceAppGrant app={app} device={device} />,
    })),
    ...(consents.data?.everyBot ?? []).map((serverId) => ({
      key: `every-${serverId}`,
      row: <SharedEmployeeGrant serverId={serverId} />,
    })),
    ...(consents.data?.consents ?? []).map((consent) => ({
      key: `consent-${consent.botId}-${consent.serverId}`,
      row: (
        <SharedEmployeeGrant
          botId={consent.botId}
          once={consent.decision === "once"}
          serverId={consent.serverId}
        />
      ),
    })),
  ];
  const failed = [inbox, devices, consents].some((query) => query.isError);
  const loading = inbox.isPending;
  const computers = devices.data?.length ?? 0;

  return (
    <SettingsSection
      description="员工不用再问你就能做的事都在这里。撤销以后，下一次会重新问你。"
      id="granted"
      title="你已经给的授权"
    >
      {failed ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          有一部分授权暂时读不到，下面可能不全。请刷新页面再看。
        </p>
      ) : null}
      <PageRows>
        {rows.length === 0 && !loading && !failed ? (
          <>
            <Item size="sm">
              <ItemContent>
                <ItemTitle>还没有给过长期的授权</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  需要时员工会在对话里问你。点「允许一次」用完就没了，不会留在这里。
                </ItemDescription>
              </ItemContent>
            </Item>
            <Separator />
          </>
        ) : null}
        {rows.map(({ key, row }) => (
          <Fragment key={key}>
            {row}
            <Separator />
          </Fragment>
        ))}
        {computers > 0 ? (
          <>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconDeviceDesktop />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>操作你的电脑桌面</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  没有长期授权。每个任务都要你当场点「允许」，你一动鼠标就停，停了要重新允许。
                </ItemDescription>
              </ItemContent>
            </Item>
            <Separator />
            <ElsewhereRow
              description="在那台电脑的设备端里添加和移除。"
              icon={<IconFolder />}
              link={{ to: "/settings/devices", hash: "my-devices" }}
              title="电脑上交给员工的文件夹"
            />
            <Separator />
          </>
        ) : null}
        <ElsewhereRow
          description="断开后，员工就不能再用那个账号。"
          icon={<IconKey />}
          link={{ to: "/settings/connections" }}
          title="已连接的账号和已保存的登录"
        />
      </PageRows>
    </SettingsSection>
  );
}
