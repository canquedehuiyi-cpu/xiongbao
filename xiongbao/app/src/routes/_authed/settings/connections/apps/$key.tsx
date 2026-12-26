import {
  IconAppsOff,
  IconArrowUpRight,
  IconChevronDown,
  IconPlugOff,
  IconUsers,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useParams } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { ReturnToConversation } from "@/components/channels/composer/return-to-conversation";
import { IdentityConnectionPage } from "@/components/connections/identity-connection-page";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { PluginPage } from "@/components/manage/plugin-page";
import {
  BrokeredAccountRow,
  NotConnected,
  useBrokeredAccount,
} from "@/components/plugins/brokered-account-row";
import { GrantList } from "@/components/plugins/grant-list";
import { RoutinesConnectionPage } from "@/components/routines/routines-connection-page";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { shortName } from "@/lib/brand";
import { ALWAYS_ON_APP } from "@/lib/connections/rows";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { APPS_BACK, useManagePaths } from "@/lib/manage-paths";
import {
  connectAccountMutationOptions,
  disconnectOwnGrantMutationOptions,
  invalidatePlugins,
} from "@/lib/plugins/mutations";
import {
  brokeredProvenance,
  disconnectSiblingsNotice,
} from "@/lib/plugins/provider-vocabulary";
import {
  appKeyOf,
  connectionSiblingsQueryOptions,
  connectionsQueryOptions,
  type PluginServer,
  personalConnections,
  pluginsPageQueryOptions,
  pluginsProvider,
  serverForViewer,
} from "@/lib/plugins/queries";
import { searchTextEntry } from "@/lib/search-text";
import { shows, useSettingsAudience } from "@/lib/settings/audience";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";

/**
 * Whether this server is reached through Composio AS THIS PERSON.
 *
 * A Shared app is also `provenance === "composio"` — it is still Composio that holds the account —
 * but there is no "your account" here to confirm: the one account is the deployment's, and every
 * Bot holding a grant acts as it regardless of who is asking. Exported so the test for this file can
 * pin the distinction without rendering the page.
 */
export function brokeredFor(server: PluginServer | undefined): boolean {
  /*
   * A FILTER, so it asks whether the row came through a broker at all and needs no vendor name: one
   * provider holds rows at a time (spec D3). Naming the vendor on this page is a different question
   * and reads the active provider, below.
   */
  return (
    server !== undefined &&
    brokeredProvenance(server.provenance) &&
    server.accountMode !== "shared"
  );
}

/** The longest action name this page will repeat back. Real ones are far shorter. */
const MAX_LANDED_ACTION = 200;

/**
 * The action the verifier's redirect says was just authorized, or null.
 *
 * A TRIMMED, BOUNDED NAME AND NOTHING ELSE: it is read off a query string, which anybody can write
 * on this origin, so it is only ever drawn as a quoted name inside this page's own sentence and
 * never as a sentence of its own.
 */
export function landedActionFrom(action: string | undefined): string | null {
  const trimmed = (action ?? "").trim();
  return trimmed.length > 0 && trimmed.length <= MAX_LANDED_ACTION
    ? trimmed
    : null;
}

/** What the landing says about the action somebody has just come back from authorizing. */
export function landedActionNotice(action: string): string {
  return `你刚刚授权了「${action}」。`;
}

/**
 * One service, and whether a Bot may read it as you.
 *
 * Its own page rather than a switch on the list, because what a connector needs from a person is not
 * fixed. Drive needs one consent and nothing else; a vendor that scopes access per workspace, or per
 * folder, or asks which of several accounts to use, needs somewhere to ask. This is that somewhere,
 * before there is anything to put in it.
 *
 * 设置 › 连接与技能 › 连接 › 应用页（Task 22，原来的 `/connections/$key`，旧地址连同参数由 U05 转来）。应用页
 * 与管理员插件页（原来的 `/admin/plugins/$key`，U10）合成一页：上半页是你的账号、团队账号、访问权限，人人
 * 一样；团队版管理员在下面多一节「团队设置」`#team-app`，是原来那一页的全部管理员行（N24），照个人版今天
 * 就合在一页的形态（§11）。
 */
export const Route = createFileRoute("/_authed/settings/connections/apps/$key")(
  {
    component: RouteComponent,
    /*
     * `?linked=` is how the GitHub account-link callback reports back to GitHub's page: `github` on
     * success, `github-taken` when that account belongs to another XiongBao user, `failed` otherwise.
     *
     * `?action=` is the verifier's redirect saying WHICH action the consent just completed was for,
     * so an app's page can land on it rather than on the app.
     *
     * Each key is omitted when absent rather than set to undefined, which would make `search` a
     * required prop on every Link to this route. Read as text whatever the router parsed it into
     * (`searchText`): an action name made of digits or shaped like JSON arrives as a number or an
     * object, and a `typeof` guard would land the page on the app as though the verifier had never
     * said which action it was.
     */
    validateSearch: (
      search: Record<string, unknown>,
    ): {
      linked?: string;
      action?: string;
      connect?: true;
      identity?: true;
    } => ({
      ...searchTextEntry("linked", search.linked),
      ...searchTextEntry("action", search.action),
      /*
       * `?identity=true` opens GitHub's or Slack's account-link page even where this deployment has
       * also enabled the app of the same name（熊宝的目录里有 `github`、`slack` 两个按提问者身份读取的应用，
       * 不只把这两个键当身份关联）。The tiles on Connections that link an account carry it.
       */
      ...(search.identity === true || search.identity === "true"
        ? { identity: true as const }
        : {}),
      /*
       * `?connect=true` is Browse apps sending somebody here to finish adding an app that takes a
       * key: the page opens with the key form. Read once and dropped, so a reload does not reopen it.
       */
      ...(search.connect === true || search.connect === "true"
        ? { connect: true as const }
        : {}),
    }),
  },
);

/**
 * GitHub and Slack are accounts this deployment links to a person, not apps an administrator
 * enabled, so they have a page of their own; every other key is an app.
 */
function RouteComponent() {
  const { key } = Route.useParams();
  const { linked, action, connect, identity } = Route.useSearch();
  const plugins = useQuery(pluginsPageQueryOptions());
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  /*
   * 团队版管理员多的那一节。受众读完之前不画（不闪）；旧的 `/admin/plugins/$key` 带着 `#team-app` 来（U10），
   * 那一节要等受众和应用列表都读完才画，所以锚点盯着文档等它出现。
   */
  const audience = useSettingsAudience();
  const teamAdmin = shows(TEAM_ADMIN, audience);
  useAnchorScroll(audience.ready);
  /*
   * 团队版人人都画这一节，由 `PluginPage` 自己决定画什么：站点预置的设置只给管理员；看的人自己的应用、还
   * 没人加的目录条目人人都能设置（「我的应用」，规格 §5.6）。
   */
  const team = personal ? null : <PluginPage part="team" pluginKey={key} />;
  // Held for this visit, keyed on the app, and dropped from the address below.
  const [arrival] = useState(() => ({
    key,
    connect: connect === true,
    // Asked for the account link on arrival: the link page drops `?linked=` from the address once it
    // has read it, and the page must not flip to the app's page (losing the notice) when it does.
    identity: identity === true || linked !== undefined,
  }));
  const startConnect = arrival.key === key && arrival.connect;
  const navigate = Route.useNavigate();
  useEffect(() => {
    if (connect === undefined) return;
    navigate({ search: ({ connect: _c, ...rest }) => rest, replace: true });
  }, [connect, navigate]);
  if (key === "github" || key === "slack") {
    /*
     * TWO THINGS ANSWER TO THESE TWO NAMES HERE. One is the account link; This product's
     * catalogue also has a `github` and a `slack` app reached as the person asking, and its consent
     * comes back to `/connections/<key>`. So the account link is drawn when asked for by name
     * (`?identity=true`, or the link callback's `?linked=`), or when no app by that name is enabled;
     * otherwise this is the app's page.
     */
    const appHere = (plugins.data?.servers ?? []).some(
      (server) => server.id === key || appKeyOf(server) === key,
    );
    /*
     * 团队版管理员要能在这一页把目录里同名的应用为团队打开（原来在 管理 › 插件 › 这个应用 上做）：没点名要
     * 关联账号时，目录里有这个应用就画应用页和它的团队设置，不画账号关联页。
     */
    const adminMayEnable =
      teamAdmin &&
      (plugins.data?.catalogue ?? []).some((entry) => entry.key === key);
    if (
      identity === true ||
      linked !== undefined ||
      (arrival.key === key && arrival.identity) ||
      (plugins.data !== undefined && !appHere && !adminMayEnable)
    ) {
      return <IdentityConnectionPage linked={linked} provider={key} />;
    }
    /* Otherwise the app's page, which waits for the same read and says so if it failed. */
  }
  // Routines has nothing to connect or switch: its page says what it is and leads to the routines.
  // 团队版管理员在下面多它的团队设置（它的工具、按员工逐个开关）。
  if (key === ALWAYS_ON_APP)
    return <RoutinesConnectionPage>{team}</RoutinesConnectionPage>;
  /*
   * The personal edition's app page is the whole app: turning it on, your account, its tools and
   * which Bots use them, because one person makes all of those decisions. A per-action
   * authorization (`?action=`) keeps its own page, which is what that flow comes back to.
   */
  if (personal && action === undefined)
    return <PluginPage pluginKey={key} startConnect={startConnect} />;
  return (
    <AppConnectionPage
      startConnect={startConnect}
      team={team}
      teamAdmin={teamAdmin}
    />
  );
}

/** 「团队设置」一节的受众：只有团队版管理员。 */
const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

function AppConnectionPage({
  startConnect,
  team,
  teamAdmin,
}: {
  startConnect: boolean;
  /** 团队版管理员的「团队设置」一节，画在每一种上半页的下面；别人是 null。 */
  team: ReactNode;
  /** 团队版管理员读这一页：没设置好的中转点名要设置什么，而不是请他联系管理员。 */
  teamAdmin: boolean;
}) {
  const { key } = useParams({
    from: "/_authed/settings/connections/apps/$key",
  });
  const { action } = Route.useSearch();
  const paths = useManagePaths();
  /*
   * `?action=` IS READ ONCE HERE AND DROPPED FROM THE URL BELOW, BUT IT FEEDS TWO THINGS.
   *
   * Its only sender is the per-action verifier's redirect (`server/src/plugins/routes.ts`), so it is
   * a report of a consent that has just completed — news exactly once. Left in the address bar it is
   * read again on every reload and back-navigation, and "You just authorized X" is redrawn about a
   * consent that may be hours old. That is the omission the Connections list closed for its own
   * three report parameters.
   *
   * It is NOT only the notice, though: the same value marks the matching row of the grant list with
   * `data-landed`, and that list draws only once its own read answers — which can be well after the
   * strip has landed. So the strip is safe only because BOTH readers draw from this snapshot, never
   * from the live search: read live, the notice would vanish with the parameter and the grant list
   * would come up with nothing marked. The mark is the same news as the notice, so it is right for
   * both to outlive the URL for this visit and for both to be gone on a reload.
   *
   * KEYED ON THE APP, so a snapshot taken on one app's page is never repeated on another's should the
   * router keep this component mounted across a change of `$key`.
   */
  const [arrival] = useState(() => ({
    key,
    landedAction: landedActionFrom(action),
  }));
  const navigate = Route.useNavigate();
  /*
   * ONE NAVIGATE, the same shape as the Connections list's: `search` replaces the whole object, so
   * a strip is written as dropping its keys from what is there and keeping the rest, never as a
   * rebuilt object. `linked` belongs to GitHub's page, which is not this one, so `action` is the
   * only one dropped.
   */
  useEffect(() => {
    if (action === undefined) return;
    navigate({ search: ({ action: _a, ...rest }) => rest, replace: true });
  }, [action, navigate]);
  const plugins = useQuery(pluginsPageQueryOptions());
  const connections = useQuery(connectionsQueryOptions());
  const [notice, setNotice] = useState<string | null>(null);
  /** 断开成功之后的那句说明：不是错误，所以和 `notice` 分开画。 */
  const [ended, setEnded] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const disconnect = useMutation({
    ...disconnectOwnGrantMutationOptions(queryClient),
    onError: (thrown: Error) => setNotice(thrown.message),
  });

  const connect = useMutation({
    ...connectAccountMutationOptions(),
    onError: (thrown: Error) => setNotice(thrown.message),
    /*
     * A full page navigation, not a fetch. The consent screen is the vendor's own and has to be shown
     * to you in your own browser; there is deliberately nothing here that could complete it for you.
     */
    onSuccess: (start) => {
      /*
       * `{ connected: true }`（X8）：厂商已经持有这个应用要的全部权限，路由在这次按下时就记下了连接，
       * 没有页面要去。不报错、不跳转，重读插件查询，这一页从记下的那一行画出「已连接」。这一半看不懂的回答
       * 不报错；熊宝照实画已连接。
       */
      if (start !== null && "connected" in start) {
        void invalidatePlugins(queryClient);
        return;
      }
      /*
       * A 200 with no url on it is not a url to follow. Every press that reaches here is on a
       * `user-oauth` catalogue entry, whose half of that route always mints one or refuses — so
       * this is the server having answered something this page does not understand, and saying so
       * is the only honest thing left. Assigning it navigated to a page called `undefined` on this
       * deployment's own origin. See `connectAccountMutationOptions`.
       */
      const authorizationUrl = start?.authorizationUrl ?? null;
      if (authorizationUrl === null) {
        setNotice(
          "部署的回应里没有授权链接，所以没法带你过去，也没有连接任何东西。请重试；如果一直这样，请告诉管理员。",
        );
        return;
      }
      window.location.href = authorizationUrl;
    },
  });

  /*
   * OPENED BY ROW ID OR BY CATALOGUE KEY（熊宝 G01-E）。A curated connector added for the team is the
   * row `team:<catalogue key>`, while the catalogue and old links name the key, and a connection names
   * the row. Either finds the row; the catalogue entry is then looked up by the row's own app key.
   */
  /*
   * 团队版成员打开用站点账号的预置（`siteAccount`）：那一份只给管理员的员工用，他连不上它，也不该在这里
   * 看到给它的「连接」。他已经加了自己的一份时，上半页读他自己那一行（`server`），连接状态是他自己的；
   * 还没加时 `besideSitePreset`，下面画一句说明。管理员、普通预置照旧。见 `serverForViewer`。
   */
  const audience = useSettingsAudience();
  const member =
    audience.ready && audience.edition === "team" && !audience.isAdmin;
  const { found, server, besideSitePreset } = serverForViewer(
    plugins.data?.servers,
    key,
    member,
  );
  const appKey = found ? appKeyOf(found) : key;
  /*
   * 对这一行的读和写用的编号：读的是他自己那一份时用它的行 id；别的情况照旧用地址里的键，服务器两种都认。
   */
  const rowId = server !== undefined && server !== found ? server.id : key;
  const entry = plugins.data?.catalogue.find((item) => item.key === appKey);
  const enabled = server !== undefined;
  /*
   * READ THROUGH `personalConnections`, never the raw list: a Shared app's row is the deployment's
   * one standing account, not this person's, and `find` over the unfiltered rows would have handed
   * it to this page as if it were.
   */
  const connection = personalConnections(
    connections.data?.connections ?? [],
  ).find((row) => row.serverId === (server?.id ?? key));
  /*
   * Asked of the row rather than the catalogue, because a brokered app has no catalogue entry at
   * all: the deployment recorded how it is reached when the app was enabled, and that record is the
   * only thing here that knows.
   */
  const brokered = brokeredFor(server);
  /*
   * THE VENDOR'S NAME, from the active provider and never from a row: a deployment with the key set
   * and nothing enabled has no row, and a row cannot say which broker holds the account.
   */
  const provider = pluginsProvider(plugins.data);
  /*
   * WHAT A DISCONNECT WOULD ALSO END, asked only while there is an account for it to end. The query
   * is gated on the connection and its answer is read only through the same gate, so a cached answer
   * from before a disconnect is never drawn beside "Connect".
   */
  const siblings = useQuery({
    ...connectionSiblingsQueryOptions(rowId),
    enabled: brokered && connection !== undefined,
  });
  const siblingsNotice =
    brokered && connection !== undefined && siblings.data
      ? disconnectSiblingsNotice(siblings.data)
      : null;
  /* From the snapshot above and never from the live search, which is stripped. */
  const landedAction = arrival.key === key ? arrival.landedAction : null;
  /*
   * THE GRANT LIST IS DRAWN WHERE THE BROKER AUTHORIZES PER ACTION, read off the declared
   * capability and never off the vendor's name. The server computes `authorizesPerAction` from the
   * same expression `/servers/:id/authorize` behind the Authorize button gates on, so the list this
   * screen draws and the route its buttons call cannot key on different facts. `provider ===
   * "arcade"` keyed on a different one: the day a broker named arcade is reached with that flow
   * absent, this drew the list and every press 503'd. False on Composio — whose auth config fixes
   * one state for the whole toolkit — so every Composio render is unchanged.
   */
  const perActionGrants = plugins.data?.authorizesPerAction ?? false;
  /*
   * 谁能连、谁能授权不再在这里按角色猜：服务器在每一行上答 `canConnect`（共用账号、只有管理员能连的站点
   * 账号对普通用户是 false；看的人自己的应用总是 true），下面照它画（规格 §5.6）。
   */
  const appNames = [key, server?.title ?? key];

  /* Everything the brokered row below reads and does. See `brokered-account-row.tsx`. */
  const brokeredAccount = useBrokeredAccount({
    authScheme: server?.authScheme ?? null,
    /* The same capability the grant list below is drawn on: a broker that approves per action takes
       a consent over the connection that stands. */
    reconnectsInPlace: perActionGrants,
    brokered,
    configured: plugins.data?.composioConfigured ?? false,
    recorded: connection !== undefined,
    report: setNotice,
    returnTo: "settings",
    serverId: rowId,
    /*
     * Off the same row `recorded` is read from, and absent where you have never connected this app:
     * with no row there is nothing that could have been checked, which is what the server's own
     * columns default to. The three are optional on the type because that endpoint concatenates two
     * reads and only a brokered row carries them.
     */
    verified: connection?.verified ?? false,
    verifiedAt: connection?.verifiedAt ?? null,
    /*
     * PASSED THROUGH UNFLATTENED, unlike the two above. Their fallbacks are the server's own column
     * defaults, so an absent field and a recorded one mean the same thing; this one's null is the
     * server saying the last check of this key spent nothing, which is a different fact from having
     * been told nothing. Collapsing the two would hand the row a verdict on every page load that
     * has no record behind it.
     */
    probe: connection?.probe,
    /*
     * AND THIS ONE IS FLATTENED AGAIN, because it is a gate and not a verdict. `probe` is the
     * record of what the last check spent and this is whether the app has anything to check with
     * today — two questions, which is why they are two fields: gating the Re-check button on the
     * record left a key nothing was ever spent on unable to ever have anything spent on it. A
     * missing gate and a closed gate are the same gate, so absent collapses to false here where a
     * missing verdict above may not collapse to a null one.
     */
    checkable: connection?.checkable ?? false,
  });

  /*
   * BOTH READS ARE WAITED FOR, BECAUSE EVERY FACT THE BROKERED ROW BELOW DRAWS COMES FROM THE SECOND
   * ONE. `recorded`, `verified`, `verifiedAt`, `probe` and `checkable` are all off `connection`,
   * and this gated on `plugins` alone — so a connections read still in flight drew the row with the
   * whole of its state defaulted to "you have never connected this".
   */
  /* 受众也要等：没读完时成员会先看到预置的「连接」，再换掉。 */
  if (plugins.isPending || connections.isPending || !audience.ready) {
    return <PageShell title="账号">{null}</PageShell>;
  }

  /*
   * 回连接子页。看得见的字是「连接」（§5.8）；读屏念「返回连接」，和下面那个去授权的「连接」按钮分得开。
   */
  const back = APPS_BACK;

  /*
   * AND A CONNECTIONS READ THAT FAILED IS SAID RATHER THAN DEFAULTED, WHICH IS WHAT THIS PAGE DID
   * WITH IT.
   *
   * Nothing read `connections.error`, so a 500 from `/api/plugins/connections` left `connection`
   * undefined and the row was handed `recorded: false, verified: false, probe: undefined,
   * checkable: false` — a connection nobody has made. For a brokered key app whose last check did
   * not come back clean, that is the exact state this whole feature exists to keep visible: the page
   * dropped the sentence, hid Disconnect AND Re-check, and drew Connect instead. Pressing it opens
   * the form and the route refuses the submission — "you already have an account, disconnect it
   * first" — so the only two controls that could end the state are the two the page just withdrew,
   * and no error text appears anywhere, because `connect.onError` is this route's only error branch.
   *
   * SAID BEFORE THE ROW RATHER THAN INSTEAD OF IT, and the row is not drawn at all: a row whose
   * entire content is connection state has nothing honest to say when that state could not be read.
   */
  if (connections.error) {
    return (
      <PageShell backButton={back} title={server?.title ?? key}>
        <ReturnToConversation />
        <p className="mt-12 text-destructive text-sm" role="alert">
          读不到这个连接，所以这里什么都不显示，免得显示错的。请刷新页面；如果一直这样，请告诉管理员。
        </p>
        {/* 团队设置不读这个连接：管理员的开关、凭据和授权在连接读不到时照样能用。 */}
        {team}
      </PageShell>
    );
  }

  /*
   * The same for the plugin list. Every branch below decides what this connector is from it, and
   * without it they concluded there is none: "This is not a service you connect for yourself",
   * about a connector this person may hold right now.
   */
  if (!plugins.data) {
    return (
      <PageShell backButton={back} title={key}>
        <ReturnToConversation />
        <p className="mt-12 text-destructive text-sm" role="alert">
          读不到这个应用。请刷新页面；如果一直这样，请告诉管理员。
        </p>
      </PageShell>
    );
  }

  /*
   * A COMPOSIO APP ON A DEPLOYMENT WITH NO COMPOSIO KEY, BEFORE EITHER BRANCH BELOW DRAWS A ROW.
   *
   * The list on the way in no longer offers one, but a link from elsewhere still lands here, and the
   * brokered row's own sentence for this case names an environment variable — an instruction for
   * whoever runs the deployment, read by somebody who cannot act on it.
   */
  /*
   * 不给团队版管理员画这一句：要设置的正是他，下面的行（`reader="admin"`）点名要设置什么。
   */
  if (
    server?.provenance === "composio" &&
    !plugins.data.composioConfigured &&
    !teamAdmin
  ) {
    return (
      <PageShell backButton={back} title={server.title}>
        <ReturnToConversation />
        <PageEmpty icon={IconPlugOff} title="还没有设置">
          管理员要先打开 {server.title}，大家才能连接它。
        </PageEmpty>
      </PageShell>
    );
  }

  /*
   * 成员打开用站点账号的预置，还没加自己的一份：不给预置画他个人的「连接」，只说一句那一份是谁用的。
   * 下面「我的应用」一节让他加自己的一份；加了以后这一页读他自己那一行。
   */
  if (besideSitePreset && found) {
    return (
      <PageShell backButton={back} title={entry?.title ?? found.title}>
        <ReturnToConversation />
        <PageSection>
          <PageRows className="mt-0">
            <Item size="sm">
              <ItemContent>
                <ItemTitle>站点的这一份</ItemTitle>
                <ItemDescription>
                  这个应用用的是站点的共用账号，只给管理员的员工用。
                </ItemDescription>
              </ItemContent>
            </Item>
          </PageRows>
        </PageSection>
        {team}
      </PageShell>
    );
  }

  /*
   * A SHARED APP, BEFORE THE BROKERED BRANCH BELOW GETS A LOOK AT IT.
   *
   * `brokered` above already reads false for one of these — `brokeredFor` is what pulls a Shared
   * app out of that branch — so without one of its own here it would fall all the way to the
   * `user-oauth` branch and draw "Your account" with a Connect button over an account that is not
   * this person's to connect, confirm or disconnect. There is nothing to decide: the account is the
   * deployment's, every Bot holding a grant already acts as it, and this page says so and stops.
   */
  if (server?.accountMode === "shared") {
    return (
      <PageShell backButton={back} title={server.title}>
        <ReturnToConversation />
        {/*
         * THE LANDING NOTICE BELONGS HERE TOO, because a Shared app's account is the deployment's
         * and the verifier lands BOTH holders on this page. Without it the one flow whose Authorize
         * is admin-only completed a consent at the vendor and came back to a screen that named
         * nothing — the grant list's mark alone, several rows down a search box, is not the page
         * saying what just happened.
         */}
        {landedAction ? (
          <p
            className="text-sm"
            data-landed-action={landedAction}
            role="status"
          >
            {landedActionNotice(landedAction)}
          </p>
        ) : null}

        {/* One fact, so no heading and no actions: there is nothing here for this person to do. */}
        <PageSection>
          <PageRows className="mt-0">
            <Item size="sm">
              <ItemContent>
                <ItemTitle>团队账号</ItemTitle>
                <ItemDescription>
                  由组织共用。员工以团队账号的身份行事。
                </ItemDescription>
              </ItemContent>
            </Item>
          </PageRows>
        </PageSection>

        {/* State is shown to everyone; minting a consent is the administrator's act. */}
        {perActionGrants ? (
          <GrantList
            appNames={appNames}
            /* 服务器的判断：共用账号只有管理员授权；自己的应用自己授权（规格 §5.6）。 */
            canAuthorize={server.canConnect !== false}
            landedAction={landedAction}
            returnTo="settings"
            serverId={rowId}
          />
        ) : null}
        {team}
      </PageShell>
    );
  }

  /*
   * A brokered app, before the catalogue is consulted at all.
   *
   * It has no catalogue entry, so the branch below would find no `entry`, decide the deployment has
   * no connector by that name, and say so under the raw id — about the one connector the list on the
   * way in demonstrably drew a row for. Falling through to the `user-oauth` branch instead is no
   * better: its title and summary are the catalogue's, and there is none.
   */
  /*
   * AN APP THAT CAN ONLY HOLD A SHARED ACCOUNT, NOT YET MADE SHARED. It signs in with this
   * deployment's own client, so there is no account here that is this person's: the server refuses
   * a personal Connect, and this page draws none. Read off the listing's `sharedOnly`, never off the
   * app's name. The list on the way in leaves it out; a link from elsewhere still lands here.
   */
  if (brokered && server?.sharedOnly) {
    return (
      <PageShell
        backButton={back}
        description="这个应用不需要你自己连接。"
        title={server.title}
      >
        <ReturnToConversation />
        <PageEmpty icon={IconUsers} title="只能作为团队账号">
          管理员把 {server.title} 作为团队账号连接一次，再把它给员工。
        </PageEmpty>
        {team}
      </PageShell>
    );
  }

  if (brokered && server) {
    /* Bound once because the row below is told it twice — once inside the whole disconnected
       sentence and once on its own — and two copies of it would drift. */
    const reassurance = "没有员工能以你的身份使用它。";
    /* Where the next step is. Connect asks for the whole app on every broker. Where the broker also
       approves one action at a time, the action list underneath is the other way in, and the
       sentence names both. */
    const trip = perActionGrants
      ? `连接时会带你到 ${server.title} 那边授权。你也可以在下面只授权你想要的动作。`
      : `连接时会带你到 ${server.title} 那边授权。`;

    return (
      <PageShell
        backButton={back}
        description="员工以你的身份使用它，只能看到你能看到的东西。"
        title={server.title}
      >
        <ReturnToConversation />
        {notice ? (
          <p className="break-words text-destructive text-sm" role="alert">
            {notice}
          </p>
        ) : null}

        {landedAction ? (
          <p
            className="text-sm"
            data-landed-action={landedAction}
            role="status"
          >
            {landedActionNotice(landedAction)}
          </p>
        ) : null}

        {/* One decision, so no heading: it would only repeat the row's own title. */}
        <PageSection>
          <PageRows className="mt-0">
            <BrokeredAccountRow
              account={brokeredAccount}
              edition={paths.edition}
              reader={teamAdmin ? "admin" : "person"}
              startConnect={startConnect}
              /* Said beside the button rather than after it: disconnecting ends the account at
                 Composio, so what it undoes is not the row here but the grant on your own mailbox,
                 and connecting again is a fresh consent. */
              connectedDescription={`你允许的员工会以你的身份使用你的 ${server.title}。断开会在所有地方收回它们的访问。`}
              disconnectedDescription={`${reassurance} ${trip}`}
              /* What is true either way. The trip to Composio is not — an app whose key somebody
                 types never leaves this page — but which Bots can read this person's mail is the
                 whole point of the screen and holds for both kinds. */
              disconnectedReassurance={reassurance}
              /* 服务器的判断：只有管理员能连的站点账号；看的人自己的应用从不需要管理员（规格 §5.6）。 */
              needsAdmin={server.canConnect === false}
              notice={siblingsNotice ?? undefined}
              provider={provider}
              title={server.title}
            />
          </PageRows>
        </PageSection>

        {perActionGrants ? (
          <GrantList
            appNames={appNames}
            canAuthorize
            landedAction={landedAction}
            returnTo="settings"
            serverId={rowId}
          />
        ) : null}
        {team}
      </PageShell>
    );
  }

  /*
   * A vendor that is not reached as a person has nothing here for anybody to decide, and one an
   * administrator has not enabled cannot be consented to — there is no OAuth client behind it. Both
   * say which it is rather than drawing a switch that cannot work.
   */
  /*
   * 地址里的应用不存在（删掉了，或者链接写错了）：标题不用地址里的编号，也不说「不需要你自己连接」。
   */
  if (server === undefined && entry === undefined) {
    return (
      <PageShell backButton={back} title="找不到这个应用">
        <ReturnToConversation />
        <PageEmpty icon={IconAppsOff} title="可能已经删掉了">
          这个应用可能已经删掉，或者链接写错了。回到「连接」重新打开它。
        </PageEmpty>
      </PageShell>
    );
  }

  if (entry?.auth !== "user-oauth") {
    /*
     * 看的人自己的应用（按地址加的没有目录条目）、还没人加的目录条目，说的都是他自己的事：密钥是他在下面
     * 填的，或者先把它加到「我的应用」。标题用应用的名字，从不用行的编号（`own-…`）。
     */
    const mine = server?.mine === true;
    const addable = server === undefined && entry !== undefined;
    return (
      <PageShell
        backButton={back}
        description="这个应用不需要你自己连接。"
        title={entry?.title ?? server?.title ?? key}
      >
        <ReturnToConversation />
        {mine ? (
          <PageEmpty icon={IconUsers} title="你自己的应用">
            员工用你在下面设置的东西访问它，只有你的员工会用。
          </PageEmpty>
        ) : addable ? (
          <PageEmpty icon={IconUsers} title="还没有添加">
            在下面把它加到「我的应用」，再装给你的员工。
          </PageEmpty>
        ) : (
          <PageEmpty icon={IconUsers} title="团队账号">
            员工用这个应用的一个团队账号，所有人都一样。
          </PageEmpty>
        )}
        {team}
      </PageShell>
    );
  }

  return (
    <PageShell
      backButton={back}
      description={entry.summary}
      title={entry.title}
    >
      <ReturnToConversation />
      {notice ? (
        <p className="break-words text-destructive text-sm" role="alert">
          {notice}
        </p>
      ) : null}
      {ended ? (
        <p className="break-words text-muted-foreground text-sm" role="status">
          {ended}
        </p>
      ) : null}

      {/* One decision, so no heading: it would only repeat the row's own title. */}
      <PageSection>
        <PageRows className="mt-0">
          <Item size="sm">
            <ItemContent>
              {/* Not "Connect your account": the row is also the connected state, and a title has to
                  read for both. */}
              <ItemTitle>你的账号</ItemTitle>
              <ItemDescription>
                {!enabled
                  ? "还没有添加。在下面把它加到「我的应用」，再连接你的账号。"
                  : connection
                    ? "你允许的员工会以你的身份使用它，只能看到你能看到的东西。"
                    : `没有员工能以你的身份使用它。连接时会带你到 ${entry.vendor} 那边授权。`}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              {connection ? (
                /*
                 * A state and a menu, not a switch. Connected is a fact about a grant that lives at
                 * the vendor, and withdrawing it is a deliberate act rather than the other half of a
                 * position — so it is named in a menu instead of being whatever happens when
                 * something slides back.
                 */
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button size="sm" type="button" variant="outline">
                        <span
                          aria-hidden="true"
                          className="size-1.5 rounded-full bg-emerald-500"
                        />
                        已连接
                        <IconChevronDown />
                      </Button>
                    }
                  />
                  {/*
                   * `w-auto`, because the default is `w-(--anchor-width)` — the width of the trigger,
                   * which here is a small "Connected" button. Left alone, the one item inside wraps
                   * onto three lines and a destructive action becomes hard to read at the moment it
                   * most needs to be legible.
                   */}
                  <DropdownMenuContent align="end" className="w-auto">
                    {/*
                     * 再授权一次，回来替换现在这一份：授权快过期了、换一个账号、或者厂商那边少给了
                     * 权限，都是这一步。走的就是「连接」那一条，服务端把新的令牌换上、旧的作废。
                     */}
                    <DropdownMenuItem
                      className="whitespace-nowrap"
                      disabled={connect.isPending || disconnect.isPending}
                      onClick={() => {
                        setNotice(null);
                        setEnded(null);
                        connect.mutate(appKey);
                      }}
                    >
                      重新连接
                      <IconArrowUpRight />
                    </DropdownMenuItem>
                    {/*
                     * 只在熊宝这边断开：连接删掉、存着的令牌作废，之后员工都不能再以这个账号调用。
                     * 厂商那边的授权记录不动，断开之后的那句说明告诉他去哪里移除。
                     */}
                    <DropdownMenuItem
                      className="whitespace-nowrap"
                      disabled={connect.isPending || disconnect.isPending}
                      onClick={() => {
                        setNotice(null);
                        setEnded(null);
                        disconnect.mutate(connection.serverId, {
                          onSuccess: () =>
                            setEnded(
                              `已断开。员工不会再以你的 ${entry.title} 账号做任何事。${entry.vendor} 那边的授权记录还在，想彻底撤销，请到你的 ${entry.vendor} 账号的第三方授权设置里移除${shortName()}。`,
                            ),
                        });
                      }}
                      variant="destructive"
                    >
                      断开你的 {entry.title} 账号
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <>
                  {enabled ? <NotConnected /> : null}
                  {/*
                   * The arrow says this leaves XiongBao. It does: the next thing on screen is the
                   * vendor's own consent page, and a control that navigates away should look like one.
                   */}
                  <Button
                    disabled={!enabled || connect.isPending}
                    onClick={() => {
                      setNotice(null);
                      // The catalogue key: the consent route looks the vendor up by it.
                      connect.mutate(appKey);
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    连接
                    <IconArrowUpRight />
                  </Button>
                </>
              )}
            </ItemActions>
          </Item>
        </PageRows>
      </PageSection>

      {connection ? (
        <PageSection
          description={`以 ${entry.vendor} 记录的权限为准。它们可能比${shortName()}申请的少。`}
          title="访问权限"
        >
          <PageRows>
            <Item size="sm">
              <ItemContent>
                <ItemTitle>已授予</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {connection.scope || `${entry.vendor} 没有列出任何权限范围。`}
                </ItemDescription>
              </ItemContent>
            </Item>
            <Separator />
            <Item size="sm">
              <ItemContent>
                <ItemTitle>已连接</ItemTitle>
              </ItemContent>
              <ItemActions>
                <span className="text-muted-foreground text-xs">
                  {new Date(connection.connectedAt).toLocaleString("zh-CN")}
                </span>
              </ItemActions>
            </Item>
          </PageRows>
        </PageSection>
      ) : null}
      {team}
    </PageShell>
  );
}
