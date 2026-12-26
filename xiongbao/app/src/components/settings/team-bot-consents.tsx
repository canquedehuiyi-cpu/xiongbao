import { useMutation } from "@tanstack/react-query";
import { PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import type { SectionAudience } from "@/lib/settings/audience";
import { clearTeamBotConsentsMutationOptions } from "@/lib/team-bots";
import { queryClient } from "@/query-client";

/**
 * A Bot someone shared with you uses its owner's connected apps unless you let it use yours on the
 * card it shows you. This forgets every one of those answers at once, so each such Bot asks again;
 * taking back one of them is in 「你已经给的授权」 on the same page.
 *
 * On 审批与安全 rather than Connections because it is an answer to "may this Bot use my apps",
 * which is the question every other row there answers, not a connection of its own. Team edition
 * only (▲): the personal edition has no shared Bots.
 */
const TEAM_EDITION: SectionAudience = { who: "everyone", edition: "team" };

export function TeamBotConsents() {
  const clear = useMutation(clearTeamBotConsentsMutationOptions(queryClient));
  return (
    <SettingsSection
      audience={TEAM_EDITION}
      description="共享给你的员工用的是它主人的应用。只有你在对话里同意过的地方，它才会用你的应用。"
      id="shared-consents"
      title="共享给你的员工"
    >
      {clear.error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {clear.error.message}
        </p>
      ) : null}
      <PageRows>
        <Item size="sm">
          <ItemContent>
            <ItemTitle>你允许共享员工使用的应用</ItemTitle>
            <ItemDescription className="line-clamp-none">
              {clear.isSuccess
                ? "已重置。每位共享员工都会重新问你。"
                : "一次清除所有回答，让每位共享员工重新问你。只想收回一个应用的，在上面「你已经给的授权」里撤销。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              data-setting-key="approvals.sharedConsents"
              disabled={clear.isPending}
              onClick={() => clear.mutate()}
              size="sm"
              variant="outline"
            >
              重置
            </Button>
          </ItemActions>
        </Item>
      </PageRows>
    </SettingsSection>
  );
}
