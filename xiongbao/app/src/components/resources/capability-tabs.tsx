import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { PluginLogo } from "@/components/plugins/plugin-logo";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { isBrokeredProvenance } from "@/lib/plugins/brokered";
import {
  appKeyOf,
  connectionsQueryOptions,
  type PluginServer,
  type PluginsPage,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { useSettingsAudience } from "@/lib/settings/audience";
import { useZh } from "@/lib/translations/queries";
import { cn } from "@/lib/utils";
import {
  CARD_FACE,
  CardGrid,
  grantedSentence,
  NoMatch,
  QueryState,
  ResourceSymbol,
  TabEmpty,
  TabHeader,
  TabSearch,
  Tag,
} from "./resource-kit";

/*
 * ── Stories E1/E4 (D08-7): connectors, and the card every capability tab draws. ──
 *
 * 连接器原来是能力与资源的一个页签，现在放在「连接」页（`/settings/connections/apps`）的「员工可用的连接器」一区，那一页
 * import 这里的 `ConnectorsTab`；`/resources?tab=connectors` 重定向到那里。所以这里不再放去「已连接的账号」的
 * 按钮——它就在同一页上。
 *
 * Connectors are drawn from the one `/api/plugins` read, so that request failing is the tab's alert;
 * the read beside it (what you connected) only takes away the detail it adds. The skills tab, which
 * reads the same endpoint, is the full skills screen in `components/skills/skills-screen.tsx`.
 */

/**
 * A row of a tab, drawn as a card in the tab's grid — docs/design/ios-studio's card: a hairline
 * graphite face at a 13px radius, the icon plate and title on the first line, two lines of
 * description, and the quiet meta along the bottom. `Item` keeps the slots the tests read.
 */
export function ResourceCard({
  title,
  description,
  meta,
  media,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  meta?: ReactNode;
  media?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li className="flex min-w-0">
      <Item
        className={cn(
          CARD_FACE,
          "h-full min-h-[104px] flex-nowrap items-start gap-[8px] px-[11px] py-[10px] dark:border-border",
        )}
        variant="outline"
      >
        {media ? <ItemMedia>{media}</ItemMedia> : null}
        <ItemContent className="min-w-0 gap-[4px] self-stretch">
          <ItemTitle className="flex-wrap font-bold text-[13px] leading-[20px]">
            {title}
          </ItemTitle>
          {description ? (
            <ItemDescription className="text-[12px] leading-[1.6]">
              {description}
            </ItemDescription>
          ) : null}
          {meta ? (
            <span className="mt-auto pt-[6px] text-[11px] text-faint">
              {meta}
            </span>
          ) : null}
        </ItemContent>
        {actions ? (
          <ItemActions className="shrink-0">{actions}</ItemActions>
        ) : null}
      </Item>
    </li>
  );
}

const textMatch = (query: string, ...fields: (string | null | undefined)[]) => {
  const term = query.trim().toLocaleLowerCase();
  if (!term) return true;
  return fields.join(" ").toLocaleLowerCase().includes(term);
};

export { textMatch };

/** The badge tone for a connector's state: connected is the brighter plate, a gap the red one. */
function accountTone(state: string): "muted" | "positive" | "warning" {
  if (state === "你已连接" || state === "已接入") return "positive";
  if (state === "未连接" || state === "没有密钥") return "warning";
  return "muted";
}

/**
 * Whether an app answers as whoever is asking, so a Waker reaches it only once this person connected
 * their own account: a catalogue `user-oauth` vendor, or a brokered app that needs an account. The
 * same rule the assembly page and the connected-accounts page decide by.
 */
export function connectsPerPerson(
  server: PluginServer,
  page: PluginsPage,
): boolean {
  if (isBrokeredProvenance(server.provenance))
    return server.authScheme !== "NO_AUTH";
  // The catalogue key, not the row id: a curated connector is the team's row `team:<key>`.
  const key = appKeyOf(server);
  return page.catalogue.some(
    (entry) => entry.key === key && entry.auth === "user-oauth",
  );
}

const FOOT_LINK =
  "text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground";

/**
 * Story E1's connectors, with where each one stands.
 *
 * 已授予 N 位员工 counts Wakers, not grants: the union of every tool's `grantedTo`, so a Waker that
 * holds three of a connector's tools is one employee. For an app reached as the person asking, the
 * card also says whether THIS person connected their account — a granted tool on an unconnected
 * account reaches nothing. That comes from `/api/plugins/connections`; when it cannot be read the
 * card says so rather than guessing 未连接.
 */
export function ConnectorsTab({
  query,
  onQuery,
}: {
  query: string;
  onQuery: (value: string) => void;
}) {
  const zh = useZh();
  /*
   * 成员也管自己的应用、装给自己的员工（own-apps 规格 §5.2、§5.6），所以不再说「授予是管理员的动作」。管理员多一句
   * 站点预置在哪里管。
   */
  const isAdmin = useSettingsAudience().isAdmin;
  const plugins = useQuery(pluginsPageQueryOptions());
  const connections = useQuery(connectionsQueryOptions());
  const servers = plugins.data?.servers ?? [];
  const visible = servers.filter((server) =>
    textMatch(query, server.title, server.summary, server.vendor),
  );
  const connected = new Set(
    (connections.data?.connections ?? []).map((row) => row.serverId),
  );

  const accountState = (server: PluginServer): string => {
    if (!plugins.data || !connectsPerPerson(server, plugins.data))
      return server.hasCredential ? "已接入" : "没有密钥";
    if (connections.isPending) return "正在读取你的连接…";
    if (connections.error) return "读不到你的连接";
    return connected.has(server.id) ? "你已连接" : "未连接";
  };

  return (
    <>
      <TabHeader
        description={
          isAdmin
            ? "这些是员工能用的应用。每张卡写着装给了几位员工、你自己的账号连上没有。"
            : "这些是你能装给自己员工的应用：你添加的，和管理员加的站点预置。每张卡写着装给了几位员工、你自己的账号连上没有。"
        }
        search={
          <TabSearch label="搜索连接器" onChange={onQuery} value={query} />
        }
      />
      <QueryState label="读不到连接器" query={plugins}>
        {servers.length === 0 ? (
          <TabEmpty
            description={
              isAdmin
                ? "添加应用或站点预置以后，它们会出现在这里。"
                : "你添加应用、管理员添加站点预置以后，它们会出现在这里。"
            }
            title="还没有连接器"
          />
        ) : visible.length === 0 ? (
          <NoMatch onClear={() => onQuery("")} title="没有匹配的连接器" />
        ) : (
          <CardGrid className="mt-[12px]" label="连接器列表">
            {visible.map((server) => (
              <ResourceCard
                actions={
                  <Tag tone={accountTone(accountState(server))}>
                    {accountState(server)}
                  </Tag>
                }
                description={zh(server.summary)}
                key={server.id}
                media={
                  <ResourceSymbol>
                    <PluginLogo logo={server.logo} />
                  </ResourceSymbol>
                }
                meta={grantedSentence(
                  new Set(server.tools.flatMap((tool) => tool.grantedTo)).size,
                )}
                title={zh(server.title)}
              />
            ))}
          </CardGrid>
        )}
      </QueryState>
      <p className="mt-[14px] text-[12px] text-muted-foreground">
        要装给员工，打开
        <Link
          className={FOOT_LINK}
          hash="own-apps"
          to="/settings/connections/apps"
        >
          我的应用
        </Link>
        或
        <Link
          className={FOOT_LINK}
          hash={isAdmin ? "team-apps" : "site-presets"}
          to="/settings/connections/apps"
        >
          站点预置
        </Link>
        里的一个应用，在它的页面上选员工。你自己的账号在本页上方的列表里连接。
      </p>
    </>
  );
}
