import { IconApps } from "@tabler/icons-react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { StatusDiagnostics } from "@/components/settings/status-diagnostics";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { type AgentProfile, agentListQueryOptions } from "@/lib/agents/queries";
import { agentReadinessQueryOptions } from "@/lib/agents/readiness";
import { botAppsQueryOptions } from "@/lib/app-access/queries";
import {
  type AppStatusEntry,
  type AppStatusRow,
  appStatusRows,
  SERVERS_UNREAD,
} from "@/lib/connections/app-status";
import { sharedUseReadQueryOptions } from "@/lib/connections/queries";
import {
  connectionsQueryOptions,
  personalConnections,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import {
  showsToAdminOrPersonal,
  useSettingsAudience,
} from "@/lib/settings/audience";
import { appStatusLine, type StatusLine } from "@/lib/settings/status-words";
import { cn } from "@/lib/utils";

/** 每行的行标（spec §5.5「数据从哪来」）：判定是前端按现有读取拼的，运行时以服务器结果为准。 */
export const APP_STATUS_BASIS = "据当前设置判断";

/**
 * 连接与技能 › 应用能不能用（`#app-status`，spec §5.3.4、§5.5 第二张表、§16.2）：每个你连上的、或者给了你的员工
 * 的应用一行，按员工写能不能用、卡在哪、下一步找谁。点应用名进应用页。所有人都有；诊断详情只给团队版管理员和
 * 个人版。
 */
export function AppStatusSection() {
  return (
    <SettingsSection
      description="看看你的每位员工现在能不能用这些应用，卡在哪一步。点应用名可以打开它的页面。"
      id="app-status"
      title="应用能不能用"
    >
      <TopicRows />
    </SettingsSection>
  );
}

function TopicRows() {
  const agents = useQuery(agentListQueryOptions());
  if (agents.isPending) return null;
  if (agents.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到你的员工，请刷新页面。
      </p>
    );
  }
  return <StatusRows bots={agents.data.filter((agent) => agent.mine)} named />;
}

/**
 * 员工自己的「技能与应用」页上同样的行（S04）：只说这一位员工。没有一行可说时整节不画，上面「它能用什么」已经
 * 有空状态。
 */
export function BotAppStatus({ agent }: { agent: AgentProfile }) {
  const status = useAppStatus([agent]);
  if (status.waiting) return null;
  if (status.rows.length === 0 && status.failures.length === 0) return null;
  return (
    <PageSection
      description="看看这位员工现在能不能用这些应用，卡在哪一步。点应用名可以打开它的页面。"
      id="app-status"
      title="应用能不能用"
    >
      <StatusBody named={false} status={status} />
    </PageSection>
  );
}

function StatusRows({ bots, named }: { bots: AgentProfile[]; named: boolean }) {
  const status = useAppStatus(bots);
  if (status.waiting) return null;
  if (status.rows.length === 0 && status.failures.length === 0) {
    return (
      <PageEmpty icon={IconApps} title="还没有应用">
        连接一个应用，或者把应用给员工以后，这里会写它们能不能用。
      </PageEmpty>
    );
  }
  return <StatusBody named={named} status={status} />;
}

/** 一句读不到的话，和它在诊断详情里的原因（没有原因为空）。 */
type Failure = { text: string; diagnostics: string[] };

export type AppStatus = {
  waiting: boolean;
  rows: AppStatusRow[];
  /** 读不到插件页、你的连接、员工持有哪些应用时各一句。 */
  failures: Failure[];
};

/** 原因词里「有权时」的那个权：团队版管理员；个人版只有那一个人，按有权算。 */
export function mayAct(audience: {
  isAdmin: boolean;
  edition: "team" | "personal";
}) {
  return audience.isAdmin || audience.edition === "personal";
}

/**
 * 拼一页的应用状态（发送区的状态行也用它拼收件员工的那几行）：你的连接、插件页（工具是读还是改、给了谁）、每位员工持有的应用和 readiness；员工持有团队
 * 账号的应用时，再读它用团队账号的记录。都读一次，不轮询。
 */
export function useAppStatus(bots: AgentProfile[]): AppStatus {
  const audience = useSettingsAudience();
  const connections = useQuery(connectionsQueryOptions());
  const page = useQuery(pluginsPageQueryOptions());
  const apps = useQueries({
    queries: bots.map((bot) => botAppsQueryOptions(bot.id)),
  });
  const readiness = useQueries({
    queries: bots.map((bot) => agentReadinessQueryOptions(bot.id)),
  });
  const shared = useQueries({
    queries: bots.map((bot, index) =>
      sharedUseReadQueryOptions(
        bot.id,
        (apps[index]?.data ?? []).some((app) => app.account === "shared"),
      ),
    ),
  });
  const waiting =
    !audience.ready ||
    connections.isPending ||
    page.isPending ||
    apps.some((query) => query.isPending) ||
    readiness.some((query) => query.isPending) ||
    shared.some((query) => query.isLoading);
  if (waiting) return { waiting, rows: [], failures: [] };

  const failures: Failure[] = [];
  if (page.error) {
    // 读不到插件页：说不准读取还是改动、叫不出有的应用的名字。整节先说一句「读不到」（§5.5 的原因词）。
    const line = appStatusLine(
      { kind: "unreadable", reason: SERVERS_UNREAD },
      { isAdmin: mayAct(audience) },
    );
    failures.push({
      text: unreadableText(line),
      diagnostics: [`插件页：${page.error.message}`],
    });
  }
  if (connections.error)
    failures.push({
      text: "读不到你已连接的账号，有些应用可能没列出来。",
      diagnostics: [`你的连接：${connections.error.message}`],
    });
  const unread = bots.filter((_bot, index) => apps[index]?.error);
  if (unread.length > 0)
    failures.push({
      text:
        bots.length === 1
          ? "读不到这位员工能用哪些应用，请刷新页面。"
          : `读不到${unread.map((bot) => bot.name).join("、")}能用哪些应用，请刷新页面。`,
      diagnostics: unread.map(
        (bot) =>
          `${bot.name}：${apps[bots.indexOf(bot)]?.error?.message ?? ""}`,
      ),
    });
  const rows = appStatusRows({
    bots: bots.map((bot, index) => ({
      bot: { id: bot.id, name: bot.name, mine: bot.mine },
      apps: apps[index]?.data ?? null,
      readiness: readiness[index]?.data ?? null,
      sharedUse: shared[index]?.data ?? null,
    })),
    connected: personalConnections(connections.data?.connections ?? []).map(
      (row) => row.serverId,
    ),
    servers: page.error ? null : (page.data?.servers ?? []),
    isAdmin: mayAct(audience),
    edition: audience.edition,
  });
  return { waiting, rows, failures };
}

function StatusBody({ named, status }: { named: boolean; status: AppStatus }) {
  const audience = useSettingsAudience();
  const diagnose = showsToAdminOrPersonal(audience);
  const ctx = { isAdmin: mayAct(audience) };
  return (
    <>
      {status.failures.map((failure) => (
        <div className="mt-4" key={failure.text}>
          <p className="text-destructive text-sm" role="alert">
            {failure.text}
          </p>
          {diagnose ? <StatusDiagnostics lines={failure.diagnostics} /> : null}
        </div>
      ))}
      <PageRows>
        {status.rows.map((row, index) => (
          <Fragment key={row.id}>
            {index > 0 ? <Separator /> : null}
            <Item
              className="relative transition-colors hover:bg-muted/50"
              data-app={row.id}
              size="sm"
            >
              <ItemMedia variant="icon">
                <IconApps />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle>
                  {/*
                   * 整行可点进应用页：名字是链接，铺满整行；行里的下一步浮在它上面。行里还有别的链接，所以不把
                   * 整个 Item 变成链接（链接里不能套链接）。
                   */}
                  <Link
                    className="outline-none after:absolute after:inset-0 focus-visible:underline focus-visible:after:ring-2 focus-visible:after:ring-ring/60 focus-visible:after:ring-inset"
                    params={{ key: row.pageKey }}
                    to="/settings/connections/apps/$key"
                  >
                    {row.title}
                  </Link>
                </ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {row.entries.map((entry, at) => (
                    <EntryLine
                      ctx={ctx}
                      entry={entry}
                      // 一行里同一位员工只有一条，应用本身那条没有员工。
                      key={entry.bot?.id ?? `app-${at}`}
                      named={named}
                    />
                  ))}
                  <span className="block">{APP_STATUS_BASIS}</span>
                </ItemDescription>
                {diagnose ? (
                  <StatusDiagnostics
                    lines={row.entries.flatMap((entry) => entry.diagnostics)}
                  />
                ) : null}
              </ItemContent>
            </Item>
          </Fragment>
        ))}
      </PageRows>
    </>
  );
}

/**
 * 一位员工的一条：原因词和下一步都来自 `appStatusLine`。话题页上一行有几位员工，所以没写到员工名字的原因词前面
 * 补「<员工>：」；「<员工>还不能用<应用>」本来就写着员工。员工自己的页只说这一位，不补。
 */
function EntryLine({
  ctx,
  entry,
  named,
}: {
  ctx: { isAdmin: boolean };
  entry: AppStatusEntry;
  named: boolean;
}) {
  const line = appStatusLine(entry.input, ctx);
  const said =
    entry.input.kind === "unreadable" ? unreadableText(line) : line.text;
  const text =
    named && entry.bot && entry.input.kind !== "not_granted"
      ? `${entry.bot.name}：${said}`
      : said;
  return (
    <span className="block">
      <span className={cn(line.tone === "blocked" ? "text-destructive" : null)}>
        {text}
      </span>
      {line.detail && entry.input.kind !== "unreadable"
        ? ` · ${line.detail}`
        : null}
      {line.next ? (
        <>
          {" · "}
          <Step step={line.next} />
        </>
      ) : null}
      {line.alt ? (
        <>
          {" · "}
          <Step step={line.alt} />
        </>
      ) : null}
    </span>
  );
}

/**
 * 「读不到」和读不到的是什么连成一句（「读不到它用团队账号的情况」）：原因写成宾语（见 `lib/connections/app-status`），
 * 一行里只出现一次「读不到」。出错的原话在诊断详情里。
 */
export function unreadableText(line: StatusLine): string {
  return `${line.text}${line.detail ?? ""}`;
}

/** 有地址的一步是链接，浮在整行的链接上面；没有地址的（申请管理员授权）只是一句话。 */
function Step({
  step,
}: {
  step: NonNullable<StatusLine["next"]> | NonNullable<StatusLine["alt"]>;
}) {
  if (step.to)
    return (
      <Link {...step.to} className="relative z-10 underline underline-offset-2">
        {step.label}
      </Link>
    );
  return <span>{step.label}</span>;
}
