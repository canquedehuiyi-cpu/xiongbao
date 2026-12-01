import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { StatusBadge } from "@/components/admin/admin-kit";
import { AudienceComponentPreview } from "@/components/component-preview";
import { PageShell } from "@/components/layout/page-shell";
import { SettingsItemBackground } from "@/components/settings/background";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { componentDisplayTitle } from "@/lib/components/display-title";
import { componentListQueryOptions } from "@/lib/components/queries";
import { galleryComponent } from "@/lib/copilot/gallery-registry";
import { shows, useSettingsAudience } from "@/lib/settings/audience";

/**
 * 界面组件：员工可以在对话里直接画出来的组件（spec §5.3.2、A56、X14）。原来是三份：设置里所有人看的只读展示、
 * 管理里管理员的列表、能力页的一个页签，现在是这一份。所有人看已发布的组件；团队版管理员还看到草稿
 * （标「未发布」），并在标题行多一个「试验台」按钮。
 *
 * 每张卡写这个组件给人看什么（`summary`），不写发给模型的描述：那是写给模型读的，会提到别的工具和「部署」。
 * 试验台里写的组件没有 `summary`，用它自己发布的描述。
 */
export const Route = createFileRoute("/_authed/settings/models/components/")({
  component: RouteComponent,
});

const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

const BACK = {
  label: "员工与模型",
  linkProps: { to: "/settings/models", hash: "components" },
} as const;

function RouteComponent() {
  const audience = useSettingsAudience();
  const admin = shows(TEAM_ADMIN, audience);
  const components = useQuery(componentListQueryOptions());
  // 草稿只有管理员看得到：没发布的组件没有任何员工画得出来，列给别人就是在描述一个没人有的能力。
  const visible = components.data?.filter(
    (component) => component.published || admin,
  );

  return (
    <PageShell
      action={
        admin ? (
          <Button
            render={<Link to="/settings/models/playground" />}
            size="sm"
            variant="outline"
          >
            试验台
          </Button>
        ) : undefined
      }
      backButton={BACK}
      description="员工可以在对话里直接画出来、代替大段文字描述的组件。某位员工能用哪些，由管理员决定。"
      title="界面组件"
      width="workbench"
    >
      {/* 顺序：读取中什么也不画 → 读不到 → 空 → 卡片；受众没读完前也不画，免得草稿先闪一下。 */}
      {components.isPending || !audience.ready ? null : components.error ? (
        <p className="mt-6 text-destructive text-sm" role="alert">
          读不到组件。
        </p>
      ) : visible?.length === 0 ? (
        <Empty className="mt-6 min-h-[30dvh] rounded-[14px] border border-dashed">
          <EmptyHeader>
            <EmptyTitle>
              {admin ? "还没有组件" : "还没有发布任何组件"}
            </EmptyTitle>
            <EmptyDescription className="text-pretty">
              {admin
                ? "你的员工能用的组件会显示在这里。"
                : "管理员发布组件后，会显示在这里。"}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="mt-6 grid w-full grid-cols-1 gap-[11px] sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {visible?.map((component) => (
            /*
             * 是链接而不是按钮，所以能在新标签页打开。名字来自下面的标题和说明：预览是 `aria-hidden`。
             */
            <Link
              className="flex aspect-square flex-col overflow-hidden rounded-[14px] border border-border bg-card text-left shadow-[inset_0_1px_0_rgb(255_255_255/0.03)] outline-none transition-colors hover:border-ring focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
              data-testid={`component-${component.name}`}
              key={component.name}
              params={{ name: component.name }}
              to="/settings/models/components/$name"
            >
              <div className="min-h-28 p-4">
                <div className="flex flex-row items-center justify-between gap-2">
                  <h4 className="line-clamp-1 font-medium text-sm">
                    {componentDisplayTitle(component)}
                  </h4>
                  {/* 已发布与否用字说，不只靠颜色；非管理员看到的都已发布，不标。 */}
                  {admin ? (
                    <StatusBadge
                      tone={component.published ? "positive" : "muted"}
                    >
                      {component.published ? "已发布" : "未发布"}
                    </StatusBadge>
                  ) : null}
                </div>
                <p className="mt-2 line-clamp-2 text-muted-foreground text-xs">
                  {galleryComponent(component.name)?.summary ??
                    component.publishedDescription ??
                    component.draftDescription}
                </p>
              </div>
              <div className="relative flex-1">
                {/* 插画要给明确的宽高：不给就按 3:2 的比例撑出盒子，被 `overflow-hidden` 切在边框上。 */}
                <div className="absolute top-0 left-0 h-full w-full p-3">
                  <SettingsItemBackground className="h-full w-full rounded-[9px]" />
                </div>
                <div className="absolute top-0 left-0 z-10 h-full w-full p-3">
                  <AudienceComponentPreview
                    admin={admin}
                    kind={component.kind}
                    name={component.name}
                  />
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </PageShell>
  );
}
