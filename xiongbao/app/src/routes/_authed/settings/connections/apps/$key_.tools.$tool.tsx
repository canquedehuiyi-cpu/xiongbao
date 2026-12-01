import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useParams } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { grantRoster } from "@/lib/agents/grant-roster";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  setListingMutationOptions,
  setPluginGrantMutationOptions,
} from "@/lib/plugins/mutations";
import {
  appKeyOf,
  installListingsQueryOptions,
  listedRefs,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { backToAppUnlessTeamAdmin } from "@/lib/settings/audience";

/**
 * One tool, and which Bots hold it.
 *
 * Its own screen because a grant is a per-Bot decision and there is no upper bound on Bots. The
 * connector page used to draw a chip for every Bot inside every tool row: at three Bots and eight
 * tools that is twenty-four controls stacked in a list, wrapping onto second and third lines, where
 * the thing being decided — does THIS Bot get THIS tool — was the least legible part of it. Here each
 * Bot is one row with one switch, which is the same decision with nothing competing for it.
 *
 * `$key_` opts this route out of nesting under `$key.tsx`, so the connector page stays a page rather
 * than becoming a layout with an outlet.
 */
// M4: 待接入 manage/plugin-tool-page.tsx（版式更新）
export const Route = createFileRoute(
  "/_authed/settings/connections/apps/$key_/tools/$tool",
)({
  /*
   * 原来在 管理 › 插件 下（U12），旧的 `/connections/$key/tools/$tool` 也落到这里（U06）。团队版管理员画这一页；
   * 成员和个人版送回应用页：个人版每位员工都有已连接应用的每个工具，没有要逐个员工决定的。
   */
  beforeLoad: (opts) => backToAppUnlessTeamAdmin(opts),
  component: RouteComponent,
});

function RouteComponent() {
  const { key, tool: toolName } = useParams({
    from: "/_authed/settings/connections/apps/$key_/tools/$tool",
  });
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const { data: agents } = useQuery(agentListQueryOptions());
  /* The ones this person has hidden, so a grant one of them holds still has its switch here. */
  const { data: hiddenAgents } = useQuery(agentListQueryOptions(true));
  /*
   * Whether a call from this Bot could be authenticated at all.
   *
   * Its own issued credential, or the deployment's shared one. Separate from the grant: the switch
   * decides whether the tool is offered to the model, this decides whether the call it makes gets
   * past the front door. A Bot with the grant and neither credential produced "May call this tool"
   * beside a tool that refused every call, with no audit row, because the call never arrived.
   */
  const sharedCallback = plugins.data?.botsMayCallBack === true;
  const canCallBack = (bot: { id: string }) =>
    sharedCallback ||
    [...(agents ?? []), ...(hiddenAgents ?? [])].find(
      (one) => one.id === bot.id,
    )?.hasCallbackToken === true;
  const [error, setError] = useState<string | null>(null);

  const setGrant = useMutation({
    ...setPluginGrantMutationOptions(queryClient),
    onError: (thrown: Error) => setError(thrown.message),
  });
  /*
   * Spec E3: whether owners may install this app's tools on their own Wakers. A listing names the
   * app, so the switch here lists the whole app, which the sentence beside it says.
   */
  const listings = useQuery(installListingsQueryOptions());
  const setListing = useMutation({
    ...setListingMutationOptions(queryClient),
    onError: (thrown: Error) => setError(thrown.message),
  });

  // Either name: the route may carry the catalogue key or, from an old link, the row id.
  const server = plugins.data?.servers.find(
    (row) => row.id === key || appKeyOf(row) === key,
  );
  /*
   * The app's name as a listing and a grant spell it, not the route's row id: a curated connector is
   * the team's row `team:<catalogue key>`, and a listing stored under that would match no grant ref.
   */
  const appKey = server ? appKeyOf(server) : key;
  const appListed = listedRefs(listings.data, "mcp").has(appKey);
  const tool = server?.tools.find((row) => row.name === toolName);

  // 回应用页的团队设置一节：这个工具就列在那一节下面。
  const back = {
    label: server?.title ?? key,
    linkProps: {
      params: { key },
      to: "/settings/connections/apps/$key" as const,
      hash: "team-app",
    },
  };

  /* Nothing rather than a placeholder, so no sentence asserts anything while the fetch is open. */
  if (plugins.isPending) {
    return <PageShell title="工具">{null}</PageShell>;
  }

  /*
   * A plugin list that could not be read is said as that, not as a connector that is not enabled:
   * `isPending` goes false on a failed fetch too, and the sentence below is a claim about this
   * deployment that a request that never came back is no evidence for. The per-Bot grant screen
   * keeps the same guard.
   */
  if (!plugins.data) {
    return (
      <PageShell backButton={back} title={toolName}>
        <p className="mt-12 text-destructive text-sm" role="alert">
          读不到这个应用。请刷新页面。
        </p>
      </PageShell>
    );
  }

  if (!tool) {
    return (
      <PageShell
        backButton={back}
        description="这个连接器没有提供叫这个名字的工具。"
        title={toolName}
      >
        {/*
         * Says which of the two it is. A tool disappears from this list when the vendor stops
         * offering it, and that reads very differently from a mistyped address.
         */}
        <PageEmpty>
          {server
            ? "它可能在上次刷新工具列表之后被撤下了。"
            : "这个部署没有启用那个连接器。"}
        </PageEmpty>
      </PageShell>
    );
  }

  /*
   * Everybody on the roster, and anybody hidden from it who holds this tool: see `grantRoster`.
   * Named from the roster rows themselves, because the id-to-name lookup other admin screens use is
   * built from the visible roster alone.
   */
  const bots = grantRoster({
    roster: agents ?? [],
    hidden: hiddenAgents ?? [],
    holders: tool.grantedTo,
  }).map((agent) => ({
    id: agent.id,
    name: agent.name,
    hidden: agent.hidden,
  }));

  return (
    <PageShell
      backButton={back}
      description={tool.description || "这个工具没有附带说明。"}
      title={toolName}
    >
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}

      <PageSection
        description={
          tool.effect === "write"
            ? "这个工具会在服务商那边改动东西。针对写入的边界规则对它有效，命中时会被拒绝。"
            : "这个工具只读。针对写入的边界规则对它不生效。"
        }
        title="它做什么"
      >
        <PageRows>
          {/*
           * Read-only, and the layout skill's third row kind is right here: there is one of it, it is
           * the fact the section exists to state, and nothing about it is switchable. The effect
           * comes from the vendor's own classification, not from the tool's name.
           */}
          <Item size="sm">
            <ItemContent>
              <ItemTitle>效果</ItemTitle>
              <ItemDescription>
                由连接器判定，而不是看工具名。认不出来的一律按写入处理。
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <span
                className={
                  tool.effect === "write"
                    ? "text-amber-600 text-xs dark:text-amber-500"
                    : "text-muted-foreground text-xs"
                }
              >
                {tool.effect === "write" ? "会改动" : "只读"}
              </span>
            </ItemActions>
          </Item>
        </PageRows>
      </PageSection>

      <PageSection
        description="上架针对整个应用，不只是这个工具。下架只会阻止新的安装，员工主人已经装上的会保留，直到他们自己卸下。"
        title="自助安装"
      >
        <PageRows>
          <Item size="sm">
            <ItemContent>
              <ItemTitle>上架 {server?.title ?? key}</ItemTitle>
              <ItemDescription>
                {listings.error
                  ? "读不到上架状态，所以现在不能切换。"
                  : appListed
                    ? "已上架：员工的主人可以在装配页里把这个应用的工具装到自己的员工上，不用再找管理员授予。"
                    : "未上架：只有管理员能把这个应用的工具授予员工。"}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label={`上架 ${server?.title ?? key}`}
                checked={appListed}
                disabled={!listings.data || setListing.isPending}
                onCheckedChange={(next) => {
                  setError(null);
                  setListing.mutate({ kind: "mcp", listed: next, ref: appKey });
                }}
              />
            </ItemActions>
          </Item>
        </PageRows>
      </PageSection>

      <PageSection
        description="只有开关打开时员工才能调用这个工具。关掉后从下一次调用开始生效，中间没有任何缓存。"
        title="员工"
      >
        {bots.length === 0 ? (
          <PageEmpty>这个部署还没有员工，所以没有可以授予的对象。</PageEmpty>
        ) : (
          <PageRows>
            {bots.map((bot, index) => {
              const held = tool.grantedTo.includes(bot.id);
              return (
                <div key={bot.id}>
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle>{bot.name}</ItemTitle>
                      <ItemDescription>
                        {bot.hidden ? "已从你的员工列表隐藏。" : ""}
                        {held
                          ? canCallBack(bot)
                            ? "可以调用这个工具。每次调用仍要经过边界规则检查，并写入审计记录。"
                            : "已授予，但这位员工没有回调工具的密钥，所以每次调用在到达边界检查前就会被拒绝。请到它自己的页面签发一个，或为部署设置 AGENT_TOOL_TOKEN。"
                          : "不能调用这个工具。它根本不会提供给模型，所以也谈不上拒绝。"}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      {/*
                       * Binary and immediate, which is what a Switch is for: it takes effect when
                       * switched and there is no save. Disabled only while its own write is in
                       * flight, so switching one Bot does not freeze the rest of the list.
                       */}
                      <Switch
                        aria-label={`允许 ${bot.name} 调用 ${toolName}`}
                        checked={held}
                        disabled={
                          setGrant.isPending &&
                          setGrant.variables?.agentId === bot.id
                        }
                        onCheckedChange={(next) => {
                          setError(null);
                          setGrant.mutate({
                            agentId: bot.id,
                            granted: next,
                            kind: "mcp",
                            ref: tool.ref,
                          });
                        }}
                      />
                    </ItemActions>
                  </Item>
                  {index !== bots.length - 1 && <Separator />}
                </div>
              );
            })}
          </PageRows>
        )}
      </PageSection>
    </PageShell>
  );
}
