import {
  IconApps,
  IconBrandGoogleDrive,
  IconBrandNotion,
  IconChevronRight,
  IconPlug,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { RowMark } from "@/components/layout/row-mark";
import { DeploymentClientsSection } from "@/components/plugins/deployment-clients";
import { CustomAppForm } from "@/components/settings/own-apps-section";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { useManagePaths } from "@/lib/manage-paths";
import { presetServers } from "@/lib/plugins/own-apps";
import {
  moreAppsRow,
  moreAppsSectionDescription,
} from "@/lib/plugins/provider-vocabulary";
import {
  appKeyOf,
  type CatalogueItem,
  connectionsQueryOptions,
  type PluginServer,
  pluginsPageQueryOptions,
  pluginsProvider,
} from "@/lib/plugins/queries";
import { shows, useSettingsAudience } from "@/lib/settings/audience";
import { useZh } from "@/lib/translations/queries";

const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

/**
 * 连接子页里团队版管理员的「站点预置」管理（spec §5.3.4 `#team-apps`，N21–N23；own-apps 规格 §5.2、§5.6）：
 * 原来的 管理 › 插件。三块：已添加的站点预置、发现应用（原「发现插件」）、更多应用（浏览应用）。每一行进那个
 * 应用自己的管理页，因为每家要设置的东西不一样（令牌、OAuth 客户端、实例地址、每个工具给哪些员工），一行放不下。
 *
 * 只列站点预置：管理员自己加的应用在「我的应用」里（`OwnAppsSection`）。管理员默认加给自己（规格 §5.3），
 * 加成站点预置要明说：目录条目在它的应用页上按「加成站点预置」，按地址的用这一节标题行的按钮，平台目录里的
 * 在目录页上选。
 *
 * 能浏览应用目录时，下面再跟一节部署专属客户端：那些客户端只为目录里的应用而设。
 */
export function TeamAppsSection() {
  const audience = useSettingsAudience();
  const [adding, setAdding] = React.useState(false);
  return (
    <>
      <SettingsSection
        action={
          <Button
            onClick={() => setAdding(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            按地址添加站点预置
          </Button>
        }
        audience={TEAM_ADMIN}
        description="站点预置人人都能装给自己的员工，用的是各人自己的账号；用站点共用账号的，只给管理员的员工用。"
        id="team-apps"
        title="站点预置"
      >
        <TeamAppsParts />
        <Dialog onOpenChange={setAdding} open={adding}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>按地址添加站点预置</DialogTitle>
              <DialogDescription>
                加好以后人人都能装给自己的员工。
              </DialogDescription>
            </DialogHeader>
            <CustomAppForm
              onCancel={() => setAdding(false)}
              onDone={() => setAdding(false)}
              target="preset"
            />
          </DialogContent>
        </Dialog>
      </SettingsSection>
      {shows(TEAM_ADMIN, audience) ? <DeploymentClients /> : null}
    </>
  );
}

/** 只在能浏览应用目录时画；同一份缓存，不多一次请求。 */
function DeploymentClients() {
  const plugins = useQuery(pluginsPageQueryOptions());
  return plugins.data?.composioConfigured ? <DeploymentClientsSection /> : null;
}

/**
 * 厂商自己的标志，没有的画插头。按目录键查：用 URL 添加的服务器没有目录条目，也就没有自己的标志。
 * 用 Map 而不是对象，免得目录键 `toString` 之类读到继承来的成员。
 */
const MARKS: ReadonlyMap<
  string,
  React.ComponentType<{ className?: string }>
> = new Map([
  ["google-drive", IconBrandGoogleDrive],
  ["notion", IconBrandNotion],
]);

const markFor = (key: string) => MARKS.get(key) ?? IconPlug;

/**
 * 已为团队打开的一行右边写什么：当前的答案，不写字段名（「4 个工具 · 2 位员工」）。以提问者身份连接的应用
 * 单独说：它可以全设置好，却什么都读不到，因为读东西的是提问者自己的授权，「未连接」说的是你。
 */
function summaryFor(
  server: PluginServer,
  /** 厂商的授权方式，取自目录：用 URL 添加的服务器没有目录条目，从不以个人身份连接。 */
  auth: CatalogueItem["auth"] | undefined,
  youConnected: boolean,
): string {
  if (auth === "user-oauth" && !youConnected) return "未连接";
  if (server.tools.length === 0) return "还没有工具";

  const bots = new Set(server.tools.flatMap((tool) => tool.grantedTo)).size;
  const tools = `${server.tools.length} 个工具`;
  if (bots === 0) return `${tools} · 没有员工`;
  return `${tools} · ${bots} 位员工`;
}

/** 只在节画出来以后才读：成员和个人版不碰这些。 */
function TeamAppsParts() {
  const zh = useZh();
  const paths = useManagePaths();
  const plugins = useQuery(pluginsPageQueryOptions());
  const connections = useQuery(connectionsQueryOptions());

  // 读取中什么都不说，免得半路断言什么。
  if (plugins.isPending) return null;
  if (plugins.error) {
    return (
      <p className="mt-4 text-destructive text-sm" role="alert">
        读不到团队的应用。请刷新页面。
      </p>
    );
  }

  // 只列站点预置：管理员自己加的在「我的应用」里。
  const servers = presetServers(plugins.data);
  const catalogue = plugins.data.catalogue ?? [];
  const connected = new Set(
    (connections.data?.connections ?? []).map((row) => row.serverId),
  );
  /*
   * 按目录键，不按行 id：G01-E 起团队添加的目录应用是 `team:<目录键>` 这一行，按 `s.id` 比会让已添加的
   * 应用同时留在发现应用里。
   */
  const added = new Set(servers.map(appKeyOf));
  const explore = catalogue.filter((entry) => !added.has(entry.key));
  const authByKey = new Map(catalogue.map((entry) => [entry.key, entry.auth]));
  const provider = pluginsProvider(plugins.data);
  const moreApps = moreAppsRow(
    provider,
    plugins.data.composioConfigured ?? false,
  );

  return (
    <>
      <Part
        description="打开一个来设置它需要的东西，以及哪些员工拿到它的工具。"
        first
        title="已添加的站点预置"
      >
        {servers.length === 0 ? (
          <PageEmpty>还没有站点预置。可用的都在下面。</PageEmpty>
        ) : (
          <PageRows>
            {servers.map((server, index) => {
              const key = appKeyOf(server);
              const Mark = markFor(key);
              return (
                <React.Fragment key={server.id}>
                  {/* 链接本身不带子元素：`useRender` 合并属性，传进来的子元素会替换掉行自己的内容。 */}
                  {/*
                   * 按行 id 链接：管理员自己也可能有同一个目录条目的一份，按目录键打开的是他自己那份。
                   */}
                  <Item
                    data-testid={`plugin-${server.id}`}
                    render={<Link {...paths.plugin(server.id)} />}
                    size="sm"
                  >
                    <RowMark>
                      <Mark className="size-4" />
                    </RowMark>
                    <ItemContent>
                      <ItemTitle>{zh(server.title)}</ItemTitle>
                      {/* 厂商上一次的失败顶替描述：没有工具又没有解释，读起来像这个应用什么都不提供。 */}
                      <ItemDescription
                        className={
                          server.lastError ? "text-destructive" : undefined
                        }
                      >
                        {server.lastError ?? zh(server.summary)}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <span className="text-muted-foreground text-xs">
                        {summaryFor(
                          server,
                          authByKey.get(key),
                          connected.has(server.id),
                        )}
                      </span>
                      <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </ItemActions>
                  </Item>
                  {index !== servers.length - 1 && <Separator />}
                </React.Fragment>
              );
            })}
          </PageRows>
        )}
      </Part>

      <Part
        description="经过审核、这个版本会对接的第一方服务器。打开一个，可以加成站点预置，也可以加到你自己的应用里。"
        title="发现应用"
      >
        {explore.length === 0 ? (
          <PageEmpty>目录里的应用都已加成站点预置。</PageEmpty>
        ) : (
          <PageRows>
            {explore.map((entry, index) => {
              const Mark = markFor(entry.key);
              return (
                <React.Fragment key={entry.key}>
                  <Item
                    data-testid={`plugin-${entry.key}`}
                    render={<Link {...paths.plugin(entry.key)} />}
                    size="sm"
                  >
                    <RowMark>
                      <Mark className="size-4" />
                    </RowMark>
                    <ItemContent>
                      <ItemTitle>{zh(entry.title)}</ItemTitle>
                      <ItemDescription>{zh(entry.summary)}</ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <span className="text-muted-foreground text-xs">
                        未添加
                      </span>
                      <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </ItemActions>
                  </Item>
                  {index !== explore.length - 1 && <Separator />}
                </React.Fragment>
              );
            })}
          </PageRows>
        )}
      </Part>

      <Part description={moreAppsSectionDescription(provider)} title="更多应用">
        <PageRows>
          {/*
           * 没设置代理目录时这一行照样在，写明要设置哪个变量：整块消失的话，管理员不知道上面那几个不是全部，
           * 也没有东西可搜。没设置时不带箭头也不是链接，因为还没有地方可去。
           */}
          {moreApps.linked ? (
            <Item
              data-testid="plugin-directory"
              render={<Link {...paths.brokerDirectory(provider)} />}
              size="sm"
            >
              <RowMark>
                <IconApps className="size-4" />
              </RowMark>
              <ItemContent>
                <ItemTitle>{moreApps.title}</ItemTitle>
                <ItemDescription>{moreApps.description}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </ItemActions>
            </Item>
          ) : (
            <Item data-testid="plugin-directory" size="sm">
              <RowMark>
                <IconApps className="size-4" />
              </RowMark>
              <ItemContent>
                <ItemTitle>{moreApps.title}</ItemTitle>
                <ItemDescription>{moreApps.description}</ItemDescription>
              </ItemContent>
            </Item>
          )}
        </PageRows>
      </Part>
    </>
  );
}

/**
 * 团队的应用里的一块：小标题、一句说明、内容。间距照员工与模型「团队的模型」的小标题：第一块紧跟节的描述，
 * 之后每块隔开 48px。
 */
function Part({
  title,
  description,
  first = false,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  first?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div>
      <h3
        className={
          first ? "mt-4 font-medium text-sm" : "mt-12 font-medium text-sm"
        }
      >
        {title}
      </h3>
      {description ? (
        <p className="mt-1 text-pretty text-muted-foreground text-sm leading-relaxed">
          {description}
        </p>
      ) : null}
      {children}
    </div>
  );
}
