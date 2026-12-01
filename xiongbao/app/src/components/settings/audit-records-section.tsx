import { IconChevronRight, IconHistory } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { managePaths } from "@/lib/manage-paths";
import {
  showsToAdminOrPersonal,
  useSettingsAudience,
} from "@/lib/settings/audience";

/**
 * 审计记录（spec §5.3.3、D11）：一行，打开员工做过什么的记录。个人版人人看得到，看的是自己的；团队版只有管理员
 * 看得到这一行，看所有人的。规则同 `guardSubpage("team-admin-or-personal")`。
 *
 * 记录页是 `/settings/approvals/audit`（N44），一页按受众画；地址由 `managePaths().audit()` 给。
 */
export function AuditRecordsSection() {
  const audience = useSettingsAudience();
  if (!showsToAdminOrPersonal(audience)) return null;
  const paths = managePaths(audience.edition);
  return (
    <PageSection id="audit" title="审计记录">
      <PageRows>
        <Item render={<Link {...paths.audit()} />} size="sm">
          <ItemMedia variant="icon">
            <IconHistory />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>审计记录</ItemTitle>
            <ItemDescription>
              {audience.edition === "personal"
                ? "查看你的员工都做过什么。"
                : "查看所有人的员工都做过什么。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
      </PageRows>
    </PageSection>
  );
}
