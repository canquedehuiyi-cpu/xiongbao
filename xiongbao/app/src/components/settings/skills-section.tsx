import { IconChevronRight, IconSlash } from "@tabler/icons-react";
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
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { pluginsPageQueryOptions } from "@/lib/plugins/queries";
import { useSharedSkillWords } from "@/lib/skills/shared-words";

/**
 * 连接与技能的「技能」一节（spec §5.3.4 `#skills`）：一行「你写的 N 个 · 团队的 M 个」，进子页
 * `/settings/connections/skills`。分法同子页里的两组：你写的是归你的那些，后半句是没有主人的那些，说法和子页的
 * 组名同一处取（团队版「团队的」，个人版「所有员工的」，见 `shared-words.ts`）。管理员读到的别人的个人技能
 * 两边都不算，同子页。所有人都有。
 *
 * 手里有数就画数：后台刷新失败时缓存里的列表还在，照样数（同子页「已有答案留在屏上」）。读不到列表、或者
 * 读不到你是谁（分不出哪些是你写的），才说读不到。
 */
export function SkillsSection() {
  const plugins = useQuery(pluginsPageQueryOptions());
  const me = useQuery(currentUserQueryOptions());
  const shared = useSharedSkillWords();
  const skills = plugins.data?.skills ?? [];
  const meId = me.data?.id;
  const counts =
    plugins.data && meId !== undefined
      ? {
          yours: skills.filter((skill) => skill.ownerUserId === meId).length,
          shared: skills.filter((skill) => skill.ownerUserId === null).length,
        }
      : null;
  const unreadable =
    (!plugins.data && plugins.isError) ||
    me.isError ||
    (me.isSuccess && !me.data);
  return (
    <SettingsSection id="skills" title="技能">
      <PageRows>
        <Item render={<Link to="/settings/connections/skills" />} size="sm">
          <ItemMedia variant="icon">
            <IconSlash />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>技能</ItemTitle>
            <ItemDescription>
              {counts !== null
                ? `你写的 ${counts.yours} 个 · ${shared.group} ${counts.shared} 个`
                : unreadable
                  ? "读不到技能。"
                  : "技能是员工照着做的具名指令。"}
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
