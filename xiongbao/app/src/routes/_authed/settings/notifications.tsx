import { IconChevronRight, IconSend } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { CheckInsSection } from "@/components/settings/check-ins";
import { NativeDevices, RecentDeliveries } from "@/components/settings/devices";
import {
  DingTalkAdminSection,
  DingTalkBindingSection,
  WeComAdminSection,
  WeComBindingSection,
} from "@/components/settings/dingtalk-wecom-binding";
import {
  FeishuAdminSection,
  FeishuBindingSection,
} from "@/components/settings/feishu-binding";
import { QuietHoursSection } from "@/components/settings/quiet-hours";
import { RunNoticeSection } from "@/components/settings/run-notice";
import { TeamCheckInsSection } from "@/components/settings/team/team-check-ins-section";
import { UpdateRoutingSection } from "@/components/settings/update-routing";
import { WechatBindingSection } from "@/components/settings/wechat-binding";
import { WorkHoursSection } from "@/components/settings/work-hours";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";

export const Route = createFileRoute("/_authed/settings/notifications")({
  component: NotificationsPage,
});

/**
 * Your work hours (delivery loop spec §10: when the start and end briefings go out, and outside them
 * nothing is pushed), whether your employees check in for you, and where their updates reach you, for
 * all of them at once. Each employee's own page says how much. The @Waker overview
 * across every chat app and device stays in the main navigation; this page links to it.
 *
 * 主动与通知（spec §5.3.6，C01）：团队版管理员在页尾多「团队的主动巡检」（`#team-check-ins`，N34–N36，原来的
 * 管理 › 主动巡检）。
 */
function NotificationsPage() {
  return (
    <PageShell
      description="你的作息、你不在时在哪里收到员工的更新，以及员工要不要替你主动巡检。每位员工的更新频率在它自己的页面上设置。"
      title="主动与通知"
    >
      <WorkHoursSection />
      <QuietHoursSection />
      <CheckInsSection />
      <RunNoticeSection />
      <UpdateRoutingSection />
      <WechatBindingSection />
      <FeishuBindingSection />
      <DingTalkBindingSection />
      <WeComBindingSection />
      <NativeDevices />
      <RecentDeliveries />
      <PageSection title="@Waker 触达">
        <PageRows>
          <Item
            render={(props) => <Link {...props} to="/reachability" />}
            size="sm"
          >
            <ItemMedia variant="icon">
              <IconSend />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>触达方式</ItemTitle>
              <ItemDescription>
                员工的更新发到哪些聊天应用和设备，以及每个渠道最近送达了什么。
              </ItemDescription>
            </ItemContent>
            <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </Item>
        </PageRows>
      </PageSection>
      <FeishuAdminSection />
      <DingTalkAdminSection />
      <WeComAdminSection />
      <TeamCheckInsSection />
    </PageShell>
  );
}
