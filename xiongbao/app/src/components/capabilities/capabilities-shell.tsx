import { useQuery } from "@tanstack/react-query";
import { linkOptions } from "@tanstack/react-router";
import type * as React from "react";
import { PageShell } from "@/components/layout/page-shell";
import {
  CapabilityTabs,
  useCurrentCapabilityTab,
} from "@/components/resources/resource-tabs";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";

/**
 * 能力：员工能拿到的东西。前三个页签是市场（插件、技能、连接器，设计 §5.1，`components/market`），后面是知识库、
 * WakerFlow、公开项目，记忆与信息源、角色模板、我的在标题行右侧。员工以你的身份去碰的应用在
 * 设置 › 连接与技能 › 连接，管理员管理应用在设置里；市场与设置读写同一份授予（`plugin_grants`）。
 *
 * 结构 main（`/capabilities/*`，每个页签一个子路由，各自画这个外壳），页签照熊宝原来「能力与资源」
 * 的九个入口和「资源入口」画法（`components/resources/resource-tabs.tsx`）。
 *
 * 外壳由每个页签自己画、而不是 `/capabilities` 布局路由画一次（原来是因为技能页把整块内容放在写技能、改技能的
 * 侧边面板里，布局路由画的标题会落在面板外面；这个形状留着，各页签照旧）。
 */
export function CapabilitiesShell({ children }: { children: React.ReactNode }) {
  const current = useCurrentCapabilityTab();
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  /*
   * 个人版没有「能力」页：标题就是这一页自己的名字，返回员工页，不画页签（页签指向的页不在个人版的菜单里）。
   * 个人版也没有记忆，那个路由在画这里之前就把它送回员工页了（见 `offersMemory`）。个人版没有市场，插件、
   * 技能、连接器三个页签的路由在画这里之前就把它送回设置里原来的页（见 `leaveMarketIfPersonal`）。
   */
  if (personal) {
    return (
      <PageShell
        backButton={{
          label: "人才市场",
          linkProps: linkOptions({ to: "/bots" }),
        }}
        className="@container"
        title={current?.label ?? "能力"}
      >
        {children}
      </PageShell>
    );
  }
  return (
    <PageShell
      className="@container"
      description="释放你的员工潜能，解锁更多可能"
      eyebrow="05 资源中心"
      title="能力"
      width="workbench"
    >
      <CapabilityTabs />
      <section
        aria-label={current?.label}
        className="outline-none"
        data-slot="capability-panel"
      >
        {children}
      </section>
    </PageShell>
  );
}
