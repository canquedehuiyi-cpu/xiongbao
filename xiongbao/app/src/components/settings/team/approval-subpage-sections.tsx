import {
  IconChevronRight,
  IconShieldX,
  IconSparkles,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { actionPolicyQueryOptions } from "@/lib/computers/queries";
import { managePaths } from "@/lib/manage-paths";

/**
 * 审批与安全里团队版管理员的两个「一行进子页」的节：边界规则（`#boundaries`，N04–N06）和动作推演
 * （`#what-if`）。子页在 `/settings/approvals/` 下面，地址由 `managePaths` 给。
 */
const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

export function BoundariesSection() {
  return (
    <SettingsSection audience={TEAM_ADMIN} id="boundaries" title="边界规则">
      <BoundariesRow />
    </SettingsSection>
  );
}

/** 读边界规则只有管理员读得到，所以放在节里面：受众不满足时不发请求。 */
function BoundariesRow() {
  const policy = useQuery(actionPolicyQueryOptions());
  const paths = managePaths("team");
  return (
    <PageRows>
      <Item render={<Link {...paths.boundaries()} />} size="sm">
        <ItemMedia variant="icon">
          <IconShieldX />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>员工绝不能做的事</ItemTitle>
          <ItemDescription>
            {policy.data
              ? `${policy.data.deny.length} 条规则`
              : policy.error
                ? "读不到边界规则。"
                : null}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <IconChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
    </PageRows>
  );
}

export function WhatIfSection() {
  const paths = managePaths("team");
  return (
    <SettingsSection audience={TEAM_ADMIN} id="what-if" title="动作推演">
      <PageRows>
        <Item render={<Link {...paths.whatIf()} />} size="sm">
          <ItemMedia variant="icon">
            <IconSparkles />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>动作推演</ItemTitle>
            <ItemDescription>
              问问员工做某个动作时会怎么处理，看是哪一道管控做的决定。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
      </PageRows>
    </SettingsSection>
  );
}
