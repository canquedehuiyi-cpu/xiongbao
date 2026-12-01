import {
  IconAlertTriangle,
  IconChevronRight,
  IconClock,
  IconCode,
  IconDatabase,
  IconFileText,
  IconTag,
  IconUsers,
  IconWorld,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { AudienceComponentPreview } from "@/components/component-preview";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { SettingsItemBackground } from "@/components/settings/background";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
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
import { Textarea } from "@/components/ui/textarea";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { componentDisplayTitle } from "@/lib/components/display-title";
import {
  saveComponentDraftMutationOptions,
  setComponentFunctionMutationOptions,
  setComponentGrantMutationOptions,
  setComponentPublishedMutationOptions,
} from "@/lib/components/mutations";
import {
  type ComponentRecord,
  componentListQueryOptions,
  dataFunctionsQueryOptions,
} from "@/lib/components/queries";
import {
  galleryComponent,
  RENDERABLE_NAMES,
} from "@/lib/copilot/gallery-registry";
import { shows, useSettingsAudience } from "@/lib/settings/audience";
import { queryClient } from "@/query-client";

/**
 * 一个组件：所有人看它画出来的样子和详情；团队版管理员多一节「配置」（发布、描述、可用的员工、可读取的数据）。
 * 原来是设置里只读的详情和管理里的治理页两份（X15、U36、U39），现在合成这一页。
 *
 * 没发布的组件按「没有这个组件」处理（管理员除外）：没人画得出它，对别人来说没发布和不存在没有区别。
 */
const BACK = {
  label: "界面组件",
  linkProps: { to: "/settings/models/components" },
} as const;

const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

export const Route = createFileRoute(
  "/_authed/settings/models/components/$name",
)({
  component: RouteComponent,
});

function RouteComponent() {
  const { name } = Route.useParams();
  const audience = useSettingsAudience();
  const admin = shows(TEAM_ADMIN, audience);
  const components = useQuery(componentListQueryOptions());

  /*
   * 读取中什么也不画：这个应用没有加载占位，而「没有这个组件」在列表还没回来时说的是假话。
   * 受众没读完也等：草稿组件对管理员是真的、对别人是「没有」，先画哪边都可能说错。
   */
  if (components.isPending || !audience.ready) return null;

  if (components.error) {
    return (
      <PageShell backButton={BACK} title="界面组件" width="workbench">
        <p className="mt-8 text-destructive text-sm" role="alert">
          读不到组件。
        </p>
      </PageShell>
    );
  }

  const component = components.data?.find(
    (entry) => entry.name === name && (entry.published || admin),
  );

  if (!component) {
    // 地址里的名字只是一个说法：可能过时、写错，或这一版已经不带它。
    return (
      <PageShell
        backButton={BACK}
        description="这里没有叫这个名字的组件。"
        title="没有这个组件"
        width="workbench"
      >
        <Empty className="mt-12 min-h-[30dvh] border border-dashed">
          <EmptyHeader>
            <EmptyTitle>{name}</EmptyTitle>
            <EmptyDescription className="text-pretty">
              它可能被改了名或已被撤下，或者这个部署已不再自带它。
            </EmptyDescription>
          </EmptyHeader>
          <Button
            render={<Link to="/settings/models/components" />}
            size="sm"
            variant="outline"
          >
            返回界面组件
          </Button>
        </Empty>
      </PageShell>
    );
  }

  return (
    <PageShell
      backButton={BACK}
      // 写它给人看什么，不写发给模型的描述（那是写给模型读的）。
      description={
        galleryComponent(component.name)?.summary ??
        component.publishedDescription ??
        (admin ? "还没有发布，所以没有员工知道它。" : undefined)
      }
      title={componentDisplayTitle(component)}
      width="workbench"
    >
      {/* 页顶的画面：带边框和圆角，不撑满到边。 */}
      <div className="relative mt-8 aspect-[2/1] max-w-4xl overflow-hidden rounded-lg border border-border bg-card">
        <div className="absolute inset-0">
          <SettingsItemBackground className="h-full w-full" />
        </div>
        <div className="absolute inset-0 z-10">
          <AudienceComponentPreview
            admin={admin}
            kind={component.kind}
            name={component.name}
          />
        </div>
      </div>

      {/* 节里的内容只在管理员看得到时才挂上，所以别人不会发出管理员才读得到的请求。 */}
      <SettingsSection
        audience={TEAM_ADMIN}
        description="这个组件是做什么的，以及哪些员工可以用它来回答。"
        id="config"
        title="配置"
      >
        {/* 按名字做 key：路由组件只换参数时会被复用，没有 key 的话保存会把上一个组件的草稿写回来。 */}
        <ComponentConfig component={component} key={component.name} />
      </SettingsSection>

      <PageSection title="详情">
        <PageRows>
          <FactRow icon={<IconTag />} label="类型">
            {component.kind}
          </FactRow>
          <Separator />
          <FactRow icon={<IconCode />} label="调用名">
            <code className="rounded bg-foreground/5 px-1.5 py-0.5 text-xs">
              {component.name}
            </code>
          </FactRow>
          {admin ? (
            <>
              <Separator />
              <FactRow icon={<IconClock />} label="上次修改">
                {new Date(component.updatedAt).toLocaleString("zh-CN")}
                {component.updatedBy ? `，由 ${component.updatedBy}` : null}
              </FactRow>
            </>
          ) : null}
        </PageRows>
      </PageSection>
    </PageShell>
  );
}

/** Which sub-dialog is open, if any. */
type Sheet = "description" | "grants" | "functions" | null;

/**
 * A row that states something and cannot be changed. No chevron, because there is nothing behind it.
 */
function FactRow({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <Item size="sm">
      <ItemMedia variant="icon">{icon}</ItemMedia>
      <ItemContent>
        <ItemTitle>{label}</ItemTitle>
      </ItemContent>
      <ItemActions className="text-muted-foreground text-sm">
        {children}
      </ItemActions>
    </Item>
  );
}

/**
 * A row whose detail is a dialog. The whole row is the button, as it is in the settings screens this
 * follows — a chevron on the right announces where it goes, but it is not the only thing you can hit.
 */
function SheetRow({
  icon,
  label,
  summary,
  onOpen,
  testId,
}: {
  icon: ReactNode;
  label: string;
  summary: string;
  onOpen: () => void;
  testId: string;
}) {
  return (
    <Item
      className="w-full text-left transition-colors hover:bg-muted/50"
      /*
       * No children on the render element. `useRender` merges props, and children given here would
       * replace the row's own — which is how this first drew as three empty rows. The button takes
       * its accessible name from the title and summary inside instead.
       */
      render={<button data-testid={testId} onClick={onOpen} type="button" />}
      size="sm"
    >
      <ItemMedia variant="icon">{icon}</ItemMedia>
      <ItemContent>
        <ItemTitle>{label}</ItemTitle>
        <ItemDescription>{summary}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <IconChevronRight className="size-4 text-muted-foreground" />
      </ItemActions>
    </Item>
  );
}

/**
 * 一个组件的配置：发布了没有、模型读到的描述、哪些员工能用、能读哪些数据。
 *
 * 设置页的样子，不是表单：每一行说现在是什么，能改的点开一个对话框改；页面底部没有「保存」，因为没有页面级的
 * 状态。发布和授权随开关立即生效，描述是唯一一个边写边存着的，所以也是唯一带「取消」的对话框。
 */
function ComponentConfig({ component }: { component: ComponentRecord }) {
  const name = component.name;
  const agents = useQuery(agentListQueryOptions());
  const dataFunctionsQuery = useQuery(dataFunctionsQueryOptions());
  const bots = agents.data ?? [];
  const dataFunctions = dataFunctionsQuery.data ?? [];

  const setGrant = useMutation(setComponentGrantMutationOptions(queryClient));
  const setFunction = useMutation(
    setComponentFunctionMutationOptions(queryClient),
  );
  const setPublished = useMutation(
    setComponentPublishedMutationOptions(queryClient),
  );
  const saveDraft = useMutation(saveComponentDraftMutationOptions(queryClient));
  const onPublish = (published: boolean) =>
    setPublished.mutate({ name, published });
  const onSaveDraft = (description: string) =>
    saveDraft.mutate({ description, name });
  const onSetFunction = (functionName: string, granted: boolean) =>
    setFunction.mutate({ functionName, granted, name });
  const onSetGrant = (agentId: string, granted: boolean) =>
    setGrant.mutate({ agentId, granted, name });

  const [sheet, setSheet] = useState<Sheet>(null);
  const [draft, setDraft] = useState(component.draftDescription);
  const withheld = new Set(component.withheldFrom);
  const heldFunctions = new Set(component.functions);
  const renderable =
    RENDERABLE_NAMES.has(component.name) || component.kind === "sandboxed";

  const granted = bots.filter((bot) => !withheld.has(bot.id));
  const held = dataFunctions.filter((fn) => heldFunctions.has(fn.name));

  const grantSummary =
    bots.length === 0
      ? "还没有员工"
      : granted.length === bots.length
        ? `全部 ${bots.length} 位员工`
        : granted.length === 0
          ? "没有员工"
          : `${granted.length} / ${bots.length} 位员工`;

  const functionSummary =
    dataFunctions.length === 0
      ? "这个部署没有授予任何数据函数"
      : held.length === 0
        ? "无——它只画模型交给它的内容"
        : held.map((fn) => fn.name).join(", ");

  return (
    <>
      <PageRows>
        {/*
         * First, and only when it applies: a component this build cannot draw is a fact that
         * outranks everything under it, because none of it can have any effect.
         */}
        {renderable ? null : (
          <>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconAlertTriangle className="text-amber-600 dark:text-amber-400" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>本版本不包含</ItemTitle>
                <ItemDescription>
                  无论其他怎么设置，这里都画不出它。
                </ItemDescription>
              </ItemContent>
            </Item>
            <Separator />
          </>
        )}

        <Item size="sm">
          <ItemMedia variant="icon">
            <IconWorld />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>已发布</ItemTitle>
            <ItemDescription>
              {component.published
                ? "员工可以用它来回答。"
                : "没有员工能用它。"}
              {component.hasUnpublishedChanges
                ? " 描述有尚未发布的改动。"
                : null}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-label="已发布"
              checked={component.published}
              data-testid={`publish-${component.name}`}
              onCheckedChange={onPublish}
            />
          </ItemActions>
        </Item>

        <Separator />

        <SheetRow
          icon={<IconFileText />}
          label="描述"
          onOpen={() => setSheet("description")}
          summary={component.draftDescription || "还没有"}
          testId={`description-${component.name}`}
        />

        <Separator />

        <SheetRow
          icon={<IconUsers />}
          label="可用的员工"
          onOpen={() => setSheet("grants")}
          summary={grantSummary}
          testId={`grants-${component.name}`}
        />

        <Separator />

        <SheetRow
          icon={<IconDatabase />}
          label="可读取的数据"
          onOpen={() => setSheet("functions")}
          summary={functionSummary}
          testId={`functions-${component.name}`}
        />
      </PageRows>

      {/*
       * The one dialog holding state of its own, so the one with something to discard. The draft is
       * reset on close either way, so reopening reads what is actually stored rather than what was
       * abandoned.
       */}
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setSheet(null);
            setDraft(component.draftDescription);
          }
        }}
        open={sheet === "description"}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>描述</DialogTitle>
            <DialogDescription>
              模型决定是否调用它时读的内容。组件发布之前，改这里不会有任何效果。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4">
            <Textarea
              aria-label="描述"
              onChange={(event) => setDraft(event.target.value)}
              rows={6}
              value={draft}
            />
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button
              onClick={() => {
                setSheet(null);
                setDraft(component.draftDescription);
              }}
              size="sm"
              variant="ghost"
            >
              取消
            </Button>
            <Button
              onClick={() => {
                onSaveDraft(draft);
                setSheet(null);
              }}
              size="sm"
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Grants take effect as they are switched, so there is nothing here to save or to discard. */}
      <Dialog
        onOpenChange={(open) => !open && setSheet(null)}
        open={sheet === "grants"}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>可用的员工</DialogTitle>
            <DialogDescription>
              对某位员工关掉后，它永远不会知道这个组件存在，所以不会去要，也不会因为没有而道歉。每次改动立即生效。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4">
            {bots.length === 0 ? (
              <p className="text-muted-foreground text-sm">还没有员工。</p>
            ) : (
              <div className="flex flex-col">
                {bots.map((bot, index) => {
                  const has = !withheld.has(bot.id);
                  return (
                    <div key={bot.id}>
                      {index === 0 ? null : <Separator />}
                      <Item size="sm">
                        <ItemContent>
                          <ItemTitle>{bot.name}</ItemTitle>
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            aria-label={bot.name}
                            checked={has}
                            data-testid={`grant-${component.name}-${bot.id}`}
                            onCheckedChange={(next) => onSetGrant(bot.id, next)}
                          />
                        </ItemActions>
                      </Item>
                    </div>
                  );
                })}
              </div>
            )}
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button onClick={() => setSheet(null)} size="sm">
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => !open && setSheet(null)}
        open={sheet === "functions"}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>可读取的数据</DialogTitle>
            <DialogDescription>
              这是和“可用的员工”分开的授权，前者不包含后者：那个决定谁能画出它，这个决定它为了画出自己能去取哪些数据。这里一项都没打开时，它只显示员工交给它的内容；它的每次读取都会在审计里留一行。每次改动立即生效。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4">
            {dataFunctions.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                这个部署没有授予任何数据函数。
              </p>
            ) : (
              <div className="flex flex-col">
                {dataFunctions.map((fn, index) => {
                  const has = heldFunctions.has(fn.name);
                  return (
                    <div key={fn.name}>
                      {index === 0 ? null : <Separator />}
                      <Item size="sm">
                        <ItemContent>
                          <ItemTitle>{fn.name}</ItemTitle>
                          <ItemDescription>{fn.description}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            aria-label={fn.name}
                            checked={has}
                            data-testid={`function-${component.name}-${fn.name}`}
                            onCheckedChange={(next) =>
                              onSetFunction(fn.name, next)
                            }
                          />
                        </ItemActions>
                      </Item>
                    </div>
                  );
                })}
              </div>
            )}
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button onClick={() => setSheet(null)} size="sm">
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
