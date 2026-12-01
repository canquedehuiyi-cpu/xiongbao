import { IconChevronRight, IconFileText, IconPlus } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { grantRoster } from "@/lib/agents/grant-roster";
import { grantSummary } from "@/lib/agents/grant-summary";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { useManagePaths } from "@/lib/manage-paths";
import { pluginsPageQueryOptions } from "@/lib/plugins/queries";

const PERSONAL = { who: "everyone", edition: "personal" } as const;

/**
 * 个人版技能子页里的「技能管理」（spec §5.3.4，原来的 设置 › 技能）：部署的技能，给那一个人管。落在团队版
 * 「团队的技能」同一个锚点 `#team-skills`，所以旧的 `/settings/skills`（U26）落在这里。
 *
 * Named instructions a person invokes with `/` and a Bot follows. It adds no capability at all: it
 * can only ask a Bot to use tools that Bot was already granted, and every one of those calls is still
 * decided, policy-checked and audited.
 *
 * A list of rows that each open the skill's own page (`skill-page.tsx`), as Plugins does for its
 * tools. Each row used to carry a chip for every Bot and a Remove button, so at a few Bots the
 * skill's own name lost the fight for attention. Writing one is its own page too
 * (`new-skill-page.tsx`), which saves it for the deployment (`global`, `personal-defaults.ts`).
 */
export function SkillsManagement() {
  return (
    <SettingsSection
      action={<NewSkillButton primary />}
      audience={PERSONAL}
      description="写下你从 / 菜单里选这个技能时员工照着做的说明。技能只会用到员工本来就能做的事。"
      id="team-skills"
      title="技能管理"
    >
      <SkillsManagementRows />
    </SettingsSection>
  );
}

/** 节标题行上的是主要动作；空列表里那一个是次要的。 */
function NewSkillButton({ primary = false }: { primary?: boolean }) {
  const paths = useManagePaths();
  return (
    <Button
      render={(props) => <Link {...props} {...paths.newSkill()} />}
      size="sm"
      variant={primary ? "default" : "outline"}
    >
      <IconPlus />
      新建技能
    </Button>
  );
}

/** 只在节画出来以后才读：团队版不碰这些。 */
function SkillsManagementRows() {
  const paths = useManagePaths();
  const plugins = useQuery(pluginsPageQueryOptions());
  const { data: agents } = useQuery(agentListQueryOptions());
  const { data: hiddenAgents } = useQuery(agentListQueryOptions(true));

  const skills = plugins.data?.skills ?? [];
  return (
    <>
      {/*
       * 读不到时不说话：上面技能那一屏读的是同一个查询，已经说了「读不到技能」并给了重试。也不说「没有」：
       * `isPending` 在失败时同样变 false，失败不是「没有」。
       */}
      {!plugins.data ? null : skills.length === 0 ? (
        <PageEmpty
          action={<NewSkillButton />}
          icon={IconFileText}
          title="还没有技能"
        >
          写一个吧。保存后你的员工马上就能提供它。
        </PageEmpty>
      ) : (
        <PageRows>
          {skills.map((skill, index) => {
            /*
             * Counted over the same Bots the skill's page draws a switch for, so the number here
             * and the switches there always agree. See `grantRoster` for why hidden holders count.
             */
            const bots = grantRoster({
              roster: agents ?? [],
              hidden: hiddenAgents ?? [],
              holders: skill.grantedTo,
            });
            const held = bots.filter((bot) =>
              skill.grantedTo.includes(bot.id),
            ).length;
            return (
              <React.Fragment key={skill.slug}>
                {/* A real link with no children: children passed to `render` replace the row's own. */}
                <Item render={<Link {...paths.skill(skill.slug)} />} size="sm">
                  <ItemContent>
                    <ItemTitle>{skill.title}</ItemTitle>
                    {/*
                     * The name and what it is for. Not the command: the `/` menu finds a skill by
                     * its name, so the command is the skill's key rather than something to read.
                     */}
                    {skill.summary ? (
                      <ItemDescription>{skill.summary}</ItemDescription>
                    ) : null}
                  </ItemContent>
                  <ItemActions>
                    <span className="text-muted-foreground text-xs">
                      {grantSummary(held, bots.length)}
                    </span>
                    <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </ItemActions>
                </Item>
                {index !== skills.length - 1 && <Separator />}
              </React.Fragment>
            );
          })}
        </PageRows>
      )}
    </>
  );
}
