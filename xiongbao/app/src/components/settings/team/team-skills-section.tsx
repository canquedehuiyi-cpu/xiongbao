import { IconChevronRight, IconFileText, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { useState } from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import {
  SettingsPart,
  SettingsSection,
} from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useBotNames } from "@/lib/agents/bot-names";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { useManagePaths } from "@/lib/manage-paths";
import {
  crewMembers,
  crewSummary,
  grantToMembers,
} from "@/lib/plugins/crew-grant";
import {
  removeSkillMutationOptions,
  setListingMutationOptions,
  setPluginGrantMutationOptions,
} from "@/lib/plugins/mutations";
import {
  installListingsQueryOptions,
  listedRefs,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import {
  type WakerGroup,
  wakerGroupsQueryOptions,
} from "@/lib/waker-groups/queries";

const TEAM_ADMIN = { who: "team-admin", edition: "team" } as const;

/**
 * 技能子页里团队版管理员的「团队的技能」（spec §5.3.4 `#team-skills`，N32）：原来的 管理 › 技能。上面是每个人
 * 自己的技能那一屏（团队的技能在那里只读），这一节是管理员管整个部署的技能：已安装、每位员工一个按钮、交给
 * 群组、上架开关、移除，和「写一个团队技能」。
 *
 * A skill is named instructions a person invokes with `/` and a Bot follows. It adds no capability
 * at all — it can only ask a Bot to use tools that Bot was already granted, and every one of those
 * calls is still decided, policy-checked and audited. That is why anybody may write one for
 * themselves above, while adding an MCP server stays an administrator's decision.
 *
 * Kept as this product's one list (crews, listings, a chip per coworker) rather than
 * `components/manage/skills-page.tsx`, which is the personal edition's 技能管理. Each row's name
 * opens the skill's own page (`skill-page.tsx`: a switch per coworker, editing its words and tools,
 * deleting it), and writing one is a page of its own (`new-skill-page.tsx`), which picks its tools too.
 */
export function TeamSkillsSection() {
  return (
    <SettingsSection
      audience={TEAM_ADMIN}
      description="团队的技能人人都能用斜杠调用。技能不会增加能力：它只能请员工使用它已经拥有的东西，每一次调用照样要经过决定并留下记录。"
      id="team-skills"
      title="团队的技能"
    >
      <TeamSkillsParts />
    </SettingsSection>
  );
}

/** 只在节画出来以后才读：成员和个人版不碰群组和上架目录。 */
function TeamSkillsParts() {
  const paths = useManagePaths();
  const queryClient = useQueryClient();
  const plugins = useQuery(pluginsPageQueryOptions());
  const { data: agents } = useQuery(agentListQueryOptions());
  const nameFor = useBotNames();
  /*
   * The workspace's crews, as a way to say WHICH coworkers get a deployment skill (spec E2). A crew
   * never holds the skill itself: a press writes one grant per member, as `crew-grant.ts` explains.
   */
  const crews = useQuery(wakerGroupsQueryOptions());

  const [error, setError] = useState<string | null>(null);
  /** The last group press's sentence, on the row of the skill it was about. */
  const [batch, setBatch] = useState<{
    slug: string;
    text: string;
    failed: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const report = { onError: (thrown: Error) => setError(thrown.message) };
  const removeSkill = useMutation({
    ...removeSkillMutationOptions(queryClient),
    ...report,
  });
  const setGrant = useMutation({
    ...setPluginGrantMutationOptions(queryClient),
    ...report,
  });
  /*
   * Spec E3: which deployment skills owners may install on their own Wakers. Only a deployment
   * skill (no owner) gets the switch: the server refuses to list somebody's own skill.
   */
  const listings = useQuery(installListingsQueryOptions());
  const setListing = useMutation({
    ...setListingMutationOptions(queryClient),
    ...report,
  });
  const listedSkills = listedRefs(listings.data, "skill");

  const bots = (agents ?? []).map((agent: { id: string }) => ({
    id: agent.id,
    name: nameFor(agent.id),
  }));
  /*
   * `/api/plugins` 给管理员的是所有人的技能。管理员自己写的那几条在上面「我的」里已经能改能删，这里不再列：
   * 同一份数据只留一个控制（规格 15.1）。成员自己写的留在这里，管理员原有的权限（移除、按员工授予）不变。
   *
   * `meId` 在这里总是有值：这一节只画给团队版管理员（`SettingsSection` 的受众），受众要等 `/api/me` 答出这个人
   * 是管理员才算读完，所以画到这里时当前用户已经在缓存里（终审 #45 核对过）。
   */
  const meId = useQuery(currentUserQueryOptions()).data?.id;
  const skills = (plugins.data?.skills ?? []).filter(
    (skill) => skill.ownerUserId === null || skill.ownerUserId !== meId,
  );
  const known = new Set(bots.map((bot) => bot.id));

  async function grantToCrew(
    slug: string,
    crew: WakerGroup,
    agentIds: string[],
  ) {
    setBatch(null);
    setBusy(true);
    try {
      const outcome = await grantToMembers({
        queryClient,
        kind: "skill",
        refs: [slug],
        agentIds,
      });
      setBatch({
        slug,
        ...crewSummary(outcome, { label: crew.name, what: `/${slug}` }),
      });
    } catch (thrown) {
      setError((thrown as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}

      <SettingsPart
        action={
          <Button
            render={(props) => <Link {...props} {...paths.newSkill()} />}
            size="sm"
            variant="outline"
          >
            <IconPlus />
            写一个团队技能
          </Button>
        }
        description="这里列出团队的技能和成员自己写的技能；你自己写的在上面的「我的」里。团队的技能打开「上架」后，员工的主人可以在装配页里自己给员工装上或卸下它。"
        first
        title="已安装"
      >
        {/*
         * 读不到时不说话：上面技能那一屏读的是同一个查询，已经说了「读不到技能」并给了重试，这里再说一遍
         * 就是同一件事两条告警。也不说「没有」：`isPending` 在失败时同样变 false，失败不是「没有」。
         */}
        {!plugins.data ? null : skills.length === 0 ? (
          <PageEmpty>还没有技能。</PageEmpty>
        ) : (
          <PageRows>
            {listings.error &&
            skills.some((skill) => skill.ownerUserId === null) ? (
              <p className="text-destructive text-sm" role="alert">
                读不到上架目录，所以上架开关暂时不能切换。
              </p>
            ) : null}
            {skills.map((skill, index) => (
              <React.Fragment key={skill.slug}>
                <Item size="sm">
                  <ItemMedia variant="icon">
                    <IconFileText className="size-4" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      <Link
                        className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
                        {...paths.skill(skill.slug)}
                      >
                        <code className="font-mono text-foreground/80 text-xs">
                          /{skill.slug}
                        </code>{" "}
                        {skill.title}
                        <IconChevronRight
                          aria-hidden="true"
                          className="size-3.5 text-muted-foreground"
                        />
                      </Link>
                    </ItemTitle>
                    <ItemDescription>{skill.summary}</ItemDescription>
                    {/* A set, so it wraps onto its own line rather than crowding the title. */}
                    <ItemFooter className="flex-col items-start">
                      <div className="flex flex-wrap gap-2">
                        {bots.map((bot) => {
                          const held = skill.grantedTo.includes(bot.id);
                          return (
                            <Button
                              key={bot.id}
                              onClick={() =>
                                setGrant.mutate({
                                  agentId: bot.id,
                                  granted: !held,
                                  kind: "skill",
                                  ref: skill.slug,
                                })
                              }
                              size="sm"
                              type="button"
                              variant={held ? "default" : "outline"}
                            >
                              {bot.name}
                            </Button>
                          );
                        })}
                      </div>
                      {(crews.data ?? []).length === 0 ? null : (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-muted-foreground text-xs">
                            或者交给一个群组：
                          </span>
                          {(crews.data ?? []).map((crew) => {
                            /* The chip's number is the writes it will make: members not holding it yet. */
                            const missing = crewMembers(
                              crew,
                              (agentId) =>
                                known.has(agentId) &&
                                !skill.grantedTo.includes(agentId),
                            );
                            return (
                              <Button
                                aria-label={`把 /${skill.slug} 交给${crew.name}`}
                                disabled={busy || missing.length === 0}
                                key={crew.id}
                                onClick={() =>
                                  void grantToCrew(skill.slug, crew, missing)
                                }
                                size="sm"
                                type="button"
                                variant="outline"
                              >
                                {crew.name} · {missing.length}
                              </Button>
                            );
                          })}
                        </div>
                      )}
                      {batch && batch.slug === skill.slug ? (
                        <p
                          className={
                            batch.failed
                              ? "text-destructive text-xs"
                              : "text-muted-foreground text-xs"
                          }
                          role={batch.failed ? "alert" : "status"}
                        >
                          {batch.text}
                        </p>
                      ) : null}
                    </ItemFooter>
                  </ItemContent>
                  <ItemActions>
                    {skill.ownerUserId === null ? (
                      <div className="flex items-center gap-2 text-sm">
                        <Switch
                          aria-label={`上架 /${skill.slug}`}
                          checked={listedSkills.has(skill.slug)}
                          disabled={
                            !listings.data ||
                            (setListing.isPending &&
                              setListing.variables?.ref === skill.slug)
                          }
                          onCheckedChange={(next) => {
                            setError(null);
                            setListing.mutate({
                              kind: "skill",
                              listed: next,
                              ref: skill.slug,
                            });
                          }}
                        />
                        <span aria-hidden="true">上架</span>
                      </div>
                    ) : null}
                    <Button
                      onClick={() => removeSkill.mutate(skill.slug)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      移除
                    </Button>
                  </ItemActions>
                </Item>
                {index !== skills.length - 1 && <Separator />}
              </React.Fragment>
            ))}
          </PageRows>
        )}
      </SettingsPart>
    </>
  );
}
