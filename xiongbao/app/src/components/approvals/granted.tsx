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
import {
  type DefaultError,
  type UseMutationOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { connectorName, ruleTitle } from "@xiongbao/shared/tool-name";
import { Fragment, type ReactNode, useState } from "react";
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
import { GONE_BOT, useBotNames } from "@/lib/agents/bot-names";
import {
  type ApprovalInboxData,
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
import { type StillAllowed, stillAllowed } from "@/lib/settings/still-allowed";
import {
  revokeAppConsentsMutationOptions,
  revokeTeamBotConsentMutationOptions,
  type TeamBotConsents,
  teamBotConsentsQueryOptions,
} from "@/lib/team-bots";
import { queryClient } from "@/query-client";
import { allowedWords } from "./conversation-allowances";
import { useRuleWords } from "./rules";

/**
 * 刚撤销了什么。那一行撤销后就不在了，所以结果写在清单上面；「还有没有别的授权」按刷新后的清单现算，不记下
 * 点下去那一刻的旧答案。
 */
type Taken =
  | { kind: "rule"; rule: ApprovalRuleRow; title: string }
  | { kind: "conversation"; grant: ConversationGrant; title: string }
  | { kind: "device"; title: string }
  | { kind: "shared"; serverId: string; botId?: string }
  | { kind: "app"; app: string; serverIds: readonly string[] };
type OnTaken = (taken: Taken | null) => void;

/** 撤销一项：服务器答应了、清单也重新读过，才说撤销了；没成就只在那一行说没成。 */
function useRevoke<Data, Input>(
  options: UseMutationOptions<Data, DefaultError, Input>,
  taken: Taken,
  onTaken: OnTaken,
) {
  return useMutation({
    ...options,
    onMutate: () => onTaken(null),
    onSettled: async (...settled) => {
      await options.onSettled?.(...settled);
      if (!settled[1]) onTaken(taken);
    },
  });
}

/** 说清还剩哪几条授权在管同样的事；没有就是 null。「撤销之前」和「撤销之后」用的是同一句。 */
function useStillWords(): (left: StillAllowed) => string | null {
  const botName = useBotNames();
  const label = (rule: ApprovalRuleRow) => {
    const name = botName(rule.botId);
    const who =
      rule.botId === "*"
        ? "所有员工"
        : rule.botId.includes("*")
          ? "部分员工"
          : name
            ? `员工 ${name}`
            : "一位员工";
    return `「${ruleTitle(rule).title}」（${who}）`;
  };
  return (left) => {
    const rules = [
      ...left.rules.map(label),
      ...left.teamRules.map((rule) => `管理员的团队规则${label(rule)}`),
    ];
    const said = [
      rules.length === 0
        ? null
        : left.whole
          ? `${rules.join("、")}也允许同样的事，仍然有效`
          : `${rules.join("、")}允许的那部分仍然有效`,
      left.conversations > 0
        ? `你在 ${left.conversations} 段对话里单独允许过，在那里仍然有效`
        : null,
    ].filter(Boolean);
    return said.length ? `${said.join("；")}。` : null;
  };
}

/** 一位共享员工怎么称呼。名字还没读到时不拿编号顶上。 */
function useSharedName(): (botId: string) => string {
  const botName = useBotNames();
  return (botId) => {
    const name = botName(botId);
    if (name === GONE_BOT) return "一位已不在的共享员工";
    return name ? `共享员工「${name}」` : "一位共享员工";
  };
}

/**
 * 撤销给共享员工的一项以后，同一个应用还有哪一份在管用：给所有共享员工的那份，盖住每一位；单独给过的几位，不随
 * 给所有人的那份一起没。和 `consentOrCard`（server/src/team-bots/team-bots.ts）的判断一致：两份里有一份就放行。
 */
function useSharedStillWords(): (
  taken: { serverId: string; botId?: string },
  consents: TeamBotConsents,
) => string | null {
  const sharedName = useSharedName();
  return ({ serverId, botId }, consents) => {
    const app = connectorName(serverId);
    if (botId)
      return consents.everyBot.includes(serverId)
        ? `你也允许了所有共享员工，${sharedName(botId)}仍然能用你的 ${app} 账号。`
        : null;
    const alone = consents.consents.filter(
      (consent) => consent.serverId === serverId,
    );
    return alone.length
      ? `你单独允许过${alone
          .map(
            (consent) =>
              `${sharedName(consent.botId)}${consent.decision === "once" ? "（还能用一次）" : ""}`,
          )
          .join("、")}，仍然能用你的 ${app} 账号。`
      : null;
  };
}

/** 撤销成功以后写在清单上面的一句：撤销了什么，还有没有别的授权，下次会不会问。 */
function TakenLine({
  taken,
  inbox,
  consents,
  stale,
}: {
  taken: Taken;
  /** 撤销成功了，但清单没能重新读到：不拿旧清单下结论。 */
  stale: boolean;
  inbox: ApprovalInboxData | undefined;
  consents: TeamBotConsents | undefined;
}) {
  const stillWords = useStillWords();
  const sharedStillWords = useSharedStillWords();
  const sharedName = useSharedName();
  const text = (() => {
    if (stale)
      return "已撤销，但清单没能刷新，下面可能还是旧的。请刷新页面再看。";
    if (taken.kind === "device")
      return `已撤销「${taken.title}」。它的操作下次会先问你。`;
    if (taken.kind === "app") {
      const left =
        consents?.everyBot.some((id) => taken.serverIds.includes(id)) ||
        consents?.consents.some((one) =>
          taken.serverIds.includes(one.serverId),
        );
      return left
        ? `已撤销。你又给过新的 ${taken.app} 授权，下面列着的仍然有效。`
        : `已全部撤销。以后任何共享员工要用你的 ${taken.app} 账号，都会先问你。`;
    }
    if (taken.kind === "shared") {
      const app = connectorName(taken.serverId);
      const who = taken.botId ? sharedName(taken.botId) : "所有共享员工";
      const still = consents ? sharedStillWords(taken, consents) : null;
      return still
        ? `已撤销给${who}的这一项，但${still}`
        : `已撤销。下次${taken.botId ? who : "共享员工"}要用你的 ${app} 账号，会先问你。`;
    }
    const still = inbox
      ? stillWords(
          stillAllowed(taken.kind === "rule" ? taken.rule : taken.grant, inbox),
        )
      : null;
    if (still) return `已撤销「${taken.title}」，但${still}`;
    return inbox?.preferences?.enabled === false
      ? `已撤销「${taken.title}」。你没有打开「改动前先问我」，平常的改动员工仍会直接做。`
      : `已撤销「${taken.title}」。`;
  })();
  return (
    <p className="mt-4 text-sm" role="status">
      {text}
    </p>
  );
}

/** 一项授权：做什么、给了谁、到什么时候，右边一个「撤销」。每种授权都用这一行，读法才一样。 */
function GrantRow({
  icon,
  title,
  description,
  still,
  action = "撤销",
  pending,
  error,
  onRevoke,
}: {
  icon: ReactNode;
  title: string;
  description: ReactNode;
  /** 只撤销这一项还不够时，写清还有哪一份在管用。 */
  still?: string | null;
  action?: string;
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
        {still ? (
          <ItemDescription className="line-clamp-none text-foreground">
            只撤销这一项还不够：{still}
          </ItemDescription>
        ) : null}
        {error ? (
          <p className="text-destructive text-sm" role="alert">
            {error.message}
          </p>
        ) : null}
      </ItemContent>
      <ItemActions>
        <Button
          aria-label={`${action}：${title}`}
          disabled={pending}
          onClick={onRevoke}
          size="sm"
          variant="outline"
        >
          {pending ? "正在撤销…" : action}
        </Button>
      </ItemActions>
    </Item>
  );
}

function RuleGrant({
  rule,
  inbox,
  paused,
  onTaken,
}: {
  rule: ApprovalRuleRow;
  inbox: ApprovalInboxData;
  /** 管理员关掉了个人规则：授权还留着，但现在不生效，说清楚，不让人以为它还管用。 */
  paused: boolean;
  onTaken: OnTaken;
}) {
  const { title, match } = useRuleWords(rule);
  const stillWords = useStillWords();
  const revoke = useRevoke(
    revokeApprovalRuleMutationOptions(queryClient),
    { kind: "rule", rule, title },
    onTaken,
  );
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
      still={paused ? null : stillWords(stillAllowed(rule, inbox))}
      title={title}
    />
  );
}

function ConversationGrantRow({
  grant,
  inbox,
  paused,
  channelId,
  onTaken,
}: {
  grant: ConversationGrant;
  inbox: ApprovalInboxData;
  paused: boolean;
  /** 这段对话在会话列表里时才有：给一个回去看看的入口。 */
  channelId?: string;
  onTaken: OnTaken;
}) {
  const title = allowedWords(grant);
  const stillWords = useStillWords();
  const revoke = useRevoke(
    revokeConversationGrantMutationOptions(queryClient),
    { kind: "conversation", grant, title },
    onTaken,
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
          有效，{paused ? "管理员关闭了个人规则，暂不生效" : "直到你撤销"}
        </>
      }
      error={revoke.error}
      icon={<IconMessage />}
      onRevoke={() => revoke.mutate(grant.id)}
      pending={revoke.isPending}
      still={paused ? null : stillWords(stillAllowed(grant, inbox))}
      title={title}
    />
  );
}

function DeviceAppGrant({
  device,
  app,
  onTaken,
}: {
  device: RegisteredDevice;
  app: { ref: string; name: string };
  onTaken: OnTaken;
}) {
  const title = `${app.name}：只读免审`;
  const trust = useRevoke(
    setDeviceAppTrustMutationOptions(queryClient, device.id),
    { kind: "device", title },
    onTaken,
  );
  return (
    <GrantRow
      description={`电脑 ${device.name} · 它声明只读的操作不再逐次问你，会改动东西的仍然先问 · 一直有效，直到你撤销`}
      error={trust.error}
      icon={<IconApps />}
      onRevoke={() => trust.mutate({ ref: app.ref, trusted: false })}
      pending={trust.isPending}
      title={title}
    />
  );
}

function SharedEmployeeGrant({
  serverId,
  botId,
  once = false,
  consents,
  onTaken,
}: {
  serverId: string;
  /** 不带就是给所有共享员工的。 */
  botId?: string;
  once?: boolean;
  consents: TeamBotConsents;
  onTaken: OnTaken;
}) {
  const one = { serverId, ...(botId ? { botId } : {}) };
  const revoke = useRevoke(
    revokeTeamBotConsentMutationOptions(queryClient),
    { kind: "shared", ...one },
    onTaken,
  );
  const sharedName = useSharedName();
  const stillWords = useSharedStillWords();
  return (
    <GrantRow
      description={[
        botId ? sharedName(botId) : "所有共享员工",
        once ? "只用一次，还没用掉" : "一直有效，直到你撤销",
      ].join(" · ")}
      error={revoke.error}
      icon={<IconUsers />}
      onRevoke={() => revoke.mutate(one)}
      pending={revoke.isPending}
      still={stillWords(one, consents)}
      title={`用你自己的 ${connectorName(serverId)} 账号`}
    />
  );
}

/** 一个应用给过不止一份授权时，一次全部收回。管到哪里、管不到哪里都写在这一行上。 */
function SharedAppRevoke({
  app,
  serverIds,
  once,
  onTaken,
}: {
  app: string;
  serverIds: readonly string[];
  /** 里面有还没用掉的「允许一次」。 */
  once: boolean;
  onTaken: OnTaken;
}) {
  const revoke = useRevoke(
    revokeAppConsentsMutationOptions(queryClient),
    { kind: "app", app, serverIds },
    onTaken,
  );
  return (
    <GrantRow
      action="全部撤销"
      description={`上面给共享员工的 ${app} 授权一次收回，${once ? "还没用掉的「允许一次」也算在内，" : ""}以后任何共享员工要用都会先问你。只管你自己的 ${app} 账号，别的应用和别人的授权都不变。`}
      error={revoke.error}
      icon={<IconUsers />}
      onRevoke={() => revoke.mutate(serverIds)}
      pending={revoke.isPending}
      title={`所有共享员工都不再用你的 ${app} 账号`}
    />
  );
}

/** 给共享员工的授权按应用放在一起：同一个应用的几份挨着，才看得出它们叠在一起。 */
function sharedApps(consents: TeamBotConsents | undefined) {
  const apps = new Map<string, Set<string>>();
  const ids = [
    ...(consents?.everyBot ?? []),
    ...(consents?.consents ?? []).map((consent) => consent.serverId),
  ];
  for (const id of ids) {
    // 站点可能把同一个应用放了两份，人看到的是同一个名字，就按同一个应用收回。
    const name = connectorName(id);
    apps.set(name, (apps.get(name) ?? new Set()).add(id));
  }
  return [...apps].map(([app, serverIds]) => ({
    app,
    serverIds: [...serverIds],
    everyBot: (consents?.everyBot ?? []).filter((id) => serverIds.has(id)),
    alone: (consents?.consents ?? []).filter((one) =>
      serverIds.has(one.serverId),
    ),
  }));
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
 * 接口，只收回那一项：同一件事常有两份授权叠着（给一位员工的和给所有员工的、对话里的和一条规则），所以每一项下面
 * 写清还剩哪一份在管用，不许诺「下次会问」。共享员工用一个应用给过不止一份时，另有一行一次全部收回。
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

  const [taken, setTaken] = useState<Taken | null>(null);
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
  const lists = inbox.data;
  const shared = sharedApps(consents.data);
  const rows: { key: string; row: ReactNode }[] = [
    ...(lists ? rules : []).map((rule) => ({
      key: `rule-${rule.id}`,
      row: (
        <RuleGrant
          inbox={lists as ApprovalInboxData}
          onTaken={setTaken}
          paused={paused}
          rule={rule}
        />
      ),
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
          inbox={lists as ApprovalInboxData}
          onTaken={setTaken}
          paused={paused}
        />
      ),
    })),
    ...apps.map(({ device, app }) => ({
      key: `app-${device.id}-${app.ref}`,
      row: <DeviceAppGrant app={app} device={device} onTaken={setTaken} />,
    })),
    ...shared.flatMap(({ app, serverIds, everyBot, alone }) => [
      ...everyBot.map((serverId) => ({
        key: `every-${serverId}`,
        row: (
          <SharedEmployeeGrant
            consents={consents.data as TeamBotConsents}
            onTaken={setTaken}
            serverId={serverId}
          />
        ),
      })),
      ...alone.map((consent) => ({
        key: `consent-${consent.botId}-${consent.serverId}`,
        row: (
          <SharedEmployeeGrant
            botId={consent.botId}
            consents={consents.data as TeamBotConsents}
            once={consent.decision === "once"}
            onTaken={setTaken}
            serverId={consent.serverId}
          />
        ),
      })),
      // 只有一份时，撤销它就是全部，不用再多一行。
      ...(everyBot.length + alone.length > 1
        ? [
            {
              key: `app-${app}`,
              row: (
                <SharedAppRevoke
                  app={app}
                  once={alone.some((one) => one.decision === "once")}
                  onTaken={setTaken}
                  serverIds={serverIds}
                />
              ),
            },
          ]
        : []),
    ]),
  ];
  const failed = [inbox, devices, consents].some((query) => query.isError);
  /** 刚撤销的那一种，是从哪份清单读的。 */
  const takenFrom =
    taken?.kind === "device"
      ? devices
      : taken?.kind === "rule" || taken?.kind === "conversation"
        ? inbox
        : consents;
  const loading = inbox.isPending;
  const computers = devices.data?.length ?? 0;

  return (
    <SettingsSection
      description="你给出去、现在还留着的授权都在这里。撤销只收回那一项，同一件事还有别的授权时，那一项下面会写明。"
      id="granted"
      title="你已经给的授权"
    >
      {failed ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          有一部分授权暂时读不到，下面可能不全。请刷新页面再看。
        </p>
      ) : null}
      {taken ? (
        <TakenLine
          consents={consents.data}
          inbox={inbox.data}
          stale={takenFrom.isError}
          taken={taken}
        />
      ) : null}
      {!paused &&
      inbox.data?.preferences?.enabled === false &&
      rules.length + conversations.length > 0 ? (
        <p className="mt-4 text-muted-foreground text-sm">
          你没有打开「改动前先问我」：规则和对话里的允许撤销以后，平常的改动员工仍会直接做。想每次改动前都先问，在上面打开它。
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
