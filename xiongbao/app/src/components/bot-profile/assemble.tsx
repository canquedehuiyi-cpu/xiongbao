/*
 * 装配（原 `/assemble/$agentId`，M5b 搬进员工的「设置」分页 `/bots/$agentId/setup`，旧地址重定向到那里）：
 * 模型、人设、技能、可自助安装的工具、连接器和知识库。定时任务在「定时任务」分页（`/bots/$agentId/routines`）。
 */
import { IconExternalLink } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  ModelItem,
  PersonaSection,
  useProfileSave,
} from "@/components/agents/agent-dialog";
import { HardModelItem } from "@/components/agents/hard-model-item";
import {
  PANEL_FACE,
  ProfileAlert,
  ProfileEmpty,
  ProfilePanel,
  ProfileSection,
} from "@/components/bot-profile/profile-kit";
import { SearchBox } from "@/components/layout/search-box";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import type { AgentProfile } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import {
  knowledgeForAgentQueryOptions,
  knowledgeNotebooksQueryOptions,
  setKnowledgeBindingMutationOptions,
} from "@/lib/knowledge/queries";
import { useManagePaths } from "@/lib/manage-paths";
import { isBrokeredProvenance } from "@/lib/plugins/brokered";
import { toolCopy } from "@/lib/plugins/builtin-tool-copy";
import {
  invalidatePlugins,
  setPluginGrantMutationOptions,
} from "@/lib/plugins/mutations";
import {
  agentPluginsQueryOptions,
  appKeyOf,
  installedByMeQueryOptions,
  installListingsQueryOptions,
  listedRefs,
  type PluginServer,
  type PluginsPage,
  type PluginTool,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { cn } from "@/lib/utils";

/**
 * One coworker, assembled in one place (ticket 015), now the lower half of its Setup page.
 *
 * WHY ITS OWN SCREEN. Everything it touches already has somewhere to live — the model picker and the
 * persona in the coworker's dialog, the skills on their page, the routines on theirs — and that is
 * the problem this solves. Assembling a reviewer meant a model in one dialog, a skill on another
 * page, a routine on a third, with no view of whether the three agree about who this is. The dialog
 * stays the place to change one fact; this is the place to decide what the coworker IS, and both
 * write through the same hooks and endpoints, so neither can be a second answer to a saved value.
 *
 * Installing goes through the grant endpoint the plugin screens already use, on purpose (and so does
 * an owner's self-install of an entry an administrator listed, spec E3): the grant,
 * the policy check and the audit row are one server-side write, and a second path that put a skill on
 * a Bot would be a second place to get any of the three wrong.
 */

export function AssembleSections({ profile }: { profile: AgentProfile }) {
  const { save } = useProfileSave(profile.id, profile);
  /*
   * 外部员工（外部员工 Task 11）用它自己的模型；它的一轮只带人设、对话最近的消息和任务卡（服务器
   * `agents/acp/context.ts`），不给工具（`tools: []`），ACP 会话也不接 MCP（runner `acp/client.ts`
   * `mcpServers: []`）。所以模型、技能、工具、连接器、知识库这几节对它不起作用，不画；人设照旧。
   */
  const external = Boolean(profile.external);
  return (
    <>
      {!profile.canManage ? (
        <p className="mt-12 rounded-[14px] border border-border border-dashed px-[14px] py-[11px] text-[13px] text-muted-foreground">
          这位员工归别人所有，所以这里只能看，要改请到它主人那里。
        </p>
      ) : null}
      {external ? null : (
        <ProfileSection
          className="mt-12"
          description="这位员工说话时由哪个模型回答。"
          title="模型"
        >
          <div className={cn(PANEL_FACE, "mt-[10px] overflow-hidden")}>
            <ModelItem
              builtIn={profile.builtIn}
              canManage={profile.canManage}
              deploymentModel={profile.deploymentModel ?? null}
              modelRef={profile.modelRef}
              onSave={(binding) => save(binding)}
              platformModelRef={profile.platformModelRef ?? null}
            />
            {/* 期七：派子代理遇到难任务时用的模型。只有在这台部署上跑的员工有。 */}
            {profile.builtIn ? (
              <HardModelItem
                agentId={profile.id}
                canManage={profile.canManage}
              />
            ) : null}
          </div>
        </ProfileSection>
      )}

      <ProfileSection
        className="mt-12"
        description="它是谁，和它的职责分开维护。"
        title="人设"
      >
        <div className={cn(PANEL_FACE, "mt-[10px] px-[14px] py-[12px]")}>
          <PersonaSection agentId={profile.id} profile={profile} />
        </div>
      </ProfileSection>

      {external ? null : (
        <>
          <SkillsZone agentId={profile.id} canManage={profile.canManage} />
          <SelfInstallToolsZone
            agentId={profile.id}
            canManage={profile.canManage}
          />
          <ConnectorZone agentId={profile.id} />
          <KnowledgeZone
            agentId={profile.id}
            canManage={profile.canManage}
            mine={profile.mine}
          />
        </>
      )}
    </>
  );
}

/**
 * The grant mutation, with every write still in flight tracked by what it names.
 *
 * `useMutation`'s own `variables` are only the LATEST call's: ticking a second box made the first
 * look settled while its request was still out, and a second press on it could send a grant and a
 * revoke that crossed. Tracked in the hook's own callbacks, which run for every call (the ones
 * passed to `mutate` run for the latest only).
 */
function useTrackedGrant() {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const keyOf = (variables: { kind: string; ref: string }) =>
    `${variables.kind}:${variables.ref}`;
  const mutation = useMutation({
    ...setPluginGrantMutationOptions(queryClient),
    onMutate: (variables) => {
      setPending((current) => new Set(current).add(keyOf(variables)));
    },
    onSettled: (_data, _error, variables) => {
      setPending((current) => {
        const next = new Set(current);
        next.delete(keyOf(variables));
        return next;
      });
      return invalidatePlugins(queryClient);
    },
  });
  return {
    mutation,
    busy: (kind: "mcp" | "skill", ref: string) =>
      pending.has(keyOf({ kind, ref })),
  };
}

/** Past this many deployment skills the list gets a search box (a package can bring a hundred). */
const SKILL_SEARCH_FROM = 8;

/** A skill this coworker holds, as `/api/plugins/for/:agentId` names it. */
type HeldSkill = {
  slug: string;
  title: string;
  summary: string;
  instructions?: string;
  /** The tools it declares (`PluginSkill.tools`); selection offers a Bot its granted ones of these. */
  tools?: readonly string[];
};

/** A skill's declared tools as one comparable key: order and repeats do not matter. */
const toolsKey = (skill: HeldSkill) =>
  [...new Set(skill.tools ?? [])].sort().join("\n");

/**
 * Two skills that do exactly the same thing: same name, same sentence, same instructions, and the
 * same tools declared. The declaration decides which granted tools a run is offered when the skill
 * is chosen, so two copies that name different tools are different skills and both stay listed.
 */
const sameSkill = (a: HeldSkill, b: HeldSkill) =>
  a.title === b.title &&
  a.summary === b.summary &&
  (a.instructions ?? "") === (b.instructions ?? "") &&
  toolsKey(a) === toolsKey(b);

/**
 * The skills that can be put on this coworker, with a box for each.
 *
 * Two kinds of box. The person's own skills, which the owner rule lets them grant; and the
 * deployment's skills (a package's included), which the owner of a Waker may install on it and take
 * off again themselves without anybody listing them first: a skill is instructions and reaches
 * nothing (Ruling 10, 召唤员工). What the coworker already holds is ticked and comes first — a
 * summoned employee holds its preset's skills from the start. Apps keep their listing (上架) rule,
 * below in {@link SelfInstallToolsZone}.
 */
export function SkillsZone({
  agentId,
  canManage,
}: {
  agentId: string;
  canManage: boolean;
}) {
  const page = useQuery(pluginsPageQueryOptions());
  const granted = useQuery(agentPluginsQueryOptions(agentId));
  const me = useQuery(currentUserQueryOptions());
  const { mutation: setGrant, busy: busyRef } = useTrackedGrant();

  const skills = page.data?.skills ?? [];
  const held = granted.data?.skills ?? [];
  const mine = skills.filter((skill) => skill.ownerUserId === me.data?.id);
  const installed = new Set(held.map((skill) => skill.slug));
  const mineSlugs = new Set(mine.map((skill) => skill.slug));
  /*
   * The deployment's skills, and anything else the coworker holds that is not the person's own (a
   * skill the page does not list is still on it, so it gets a box to take it off): held first.
   */
  const deployment: HeldSkill[] = skills.filter(
    (skill) => skill.ownerUserId === null,
  );
  const known = new Set(deployment.map((skill) => skill.slug));
  const heldHere = held
    .filter((skill) => !mineSlugs.has(skill.slug))
    .map((skill) =>
      known.has(skill.slug)
        ? (deployment.find((entry) => entry.slug === skill.slug) ?? skill)
        : skill,
    );
  /*
   * 一个包可能把同一份技能从几个来源各移植一份：slug 不同，内容逐字相同（熊宝包的 `fullstack-dev` 与
   * `frontend-developer--fullstack-dev`）。没装上的逐字副本只列一份，装哪份都一样；装着的永远列出，
   * 好让人取消勾选。
   */
  const offered: HeldSkill[] = [];
  for (const skill of deployment) {
    if (installed.has(skill.slug)) continue;
    if ([...heldHere, ...offered].some((shown) => sameSkill(shown, skill)))
      continue;
    offered.push(skill);
  }
  const catalogue = [...heldHere, ...offered];
  const busy = (slug: string) => busyRef("skill", slug);
  const toggle = (slug: string, checked: boolean) =>
    setGrant.mutate({ agentId, granted: checked, kind: "skill", ref: slug });

  return (
    <ProfileSection
      className="mt-12"
      description="工作需要时它会遵循的指令。勾选即把技能授予这位员工并记录这次授权；取消勾选即收回。"
      title="技能"
    >
      {page.isPending || granted.isPending ? (
        <Skeleton className="mt-[10px] h-[54px] rounded-[14px]" />
      ) : page.error || granted.error ? (
        <ProfileAlert>读不到技能列表。</ProfileAlert>
      ) : mine.length === 0 && catalogue.length === 0 ? (
        <ProfileEmpty>
          <span className="block font-medium text-foreground/80">
            你还没有可以安装的技能
          </span>
          <span className="mt-[2px] block">
            技能先在技能页里写好，再在这里授予员工。
          </span>
        </ProfileEmpty>
      ) : (
        <>
          {mine.length > 0 ? (
            <ProfilePanel>
              {mine.map((skill) => (
                <Item key={skill.slug} size="sm">
                  <ItemContent>
                    <ItemTitle>{skill.title}</ItemTitle>
                    <ItemDescription>{skill.summary}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <label
                      className="flex items-center gap-[7px] text-[12.5px] text-muted-foreground"
                      htmlFor={`assemble-skill-${skill.slug}`}
                    >
                      <Checkbox
                        checked={installed.has(skill.slug)}
                        disabled={!canManage || busy(skill.slug)}
                        id={`assemble-skill-${skill.slug}`}
                        onCheckedChange={(checked) =>
                          toggle(skill.slug, checked === true)
                        }
                      />
                      已安装
                    </label>
                  </ItemActions>
                </Item>
              ))}
            </ProfilePanel>
          ) : null}
          {catalogue.length > 0 ? (
            <CatalogueSkills
              busy={busy}
              canManage={canManage}
              installed={installed}
              onToggle={toggle}
              skills={catalogue}
            />
          ) : null}
        </>
      )}
      {setGrant.error ? (
        <p className="mt-[8px] text-[13px] text-destructive" role="alert">
          {setGrant.error.message}
        </p>
      ) : null}
    </ProfileSection>
  );
}

/**
 * 目录技能: the deployment's skills, held ones first, one box each; searchable once there are many.
 *
 * Named by an aria-label and never wrapped in a <label>: Base UI names a checkbox after a label it
 * finds, and "已安装" would then name every box alike.
 */
function CatalogueSkills({
  skills,
  installed,
  canManage,
  busy,
  onToggle,
}: {
  skills: HeldSkill[];
  installed: Set<string>;
  canManage: boolean;
  busy: (slug: string) => boolean;
  onToggle: (slug: string, checked: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? skills.filter((skill) =>
        [skill.title, skill.slug, skill.summary].some((field) =>
          field.toLowerCase().includes(needle),
        ),
      )
    : skills;
  /*
   * 同名不同内容的技能（熊宝包里三份 `dev-expert` 来自三个来源）在标题旁写出各自的 `/slug`：人靠它分清，
   * 也照它在对话里调用。
   */
  const titleCounts = new Map<string, number>();
  for (const skill of skills)
    titleCounts.set(skill.title, (titleCounts.get(skill.title) ?? 0) + 1);
  const shared = (skill: HeldSkill) => (titleCounts.get(skill.title) ?? 0) > 1;
  return (
    <div className="mt-[16px]">
      <h3 className="font-semibold text-[13px] text-foreground/90">目录技能</h3>
      <p className="mt-[2px] text-[12px] text-muted-foreground">
        部署里的技能。技能只是指令，不带任何权限，你可以自己给这位员工装上或卸下，每次都会记录。
      </p>
      {skills.length > SKILL_SEARCH_FROM ? (
        <SearchBox
          className="mt-[8px]"
          label="搜索技能"
          onValueChange={setQuery}
          placeholder="按名字搜索技能"
          value={query}
        />
      ) : null}
      {shown.length === 0 ? (
        <p className="mt-[8px] text-[12.5px] text-muted-foreground">
          没有匹配的技能
        </p>
      ) : (
        <ProfilePanel>
          {shown.map((skill) => (
            <Item key={skill.slug} size="sm">
              <ItemContent>
                <ItemTitle>
                  {skill.title}
                  {shared(skill) ? (
                    <span className="ms-2 font-mono font-normal text-[11.5px] text-muted-foreground">
                      /{skill.slug}
                    </span>
                  ) : null}
                </ItemTitle>
                <ItemDescription>{skill.summary}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <div className="flex items-center gap-[7px] text-[12.5px] text-muted-foreground">
                  <Checkbox
                    aria-label={`安装目录技能 ${skill.title}${shared(skill) ? `（/${skill.slug}）` : ""}`}
                    checked={installed.has(skill.slug)}
                    disabled={!canManage || busy(skill.slug)}
                    onCheckedChange={(checked) => {
                      if (!canManage) return;
                      onToggle(skill.slug, checked === true);
                    }}
                  />
                  <span aria-hidden="true">已安装</span>
                </div>
              </ItemActions>
            </Item>
          ))}
        </ProfilePanel>
      )}
    </div>
  );
}

/**
 * Whether an app answers as whoever is asking, so a Waker can only use it once the person has
 * connected their own account: a catalogue `user-oauth` vendor, or a brokered app that needs an
 * account (the rule the connected-accounts page lists them by).
 */
export function connectsPerPerson(
  server: PluginServer,
  page: PluginsPage,
): boolean {
  if (isBrokeredProvenance(server.provenance))
    return server.authScheme !== "NO_AUTH";
  // The catalogue key, not the row id: a curated connector is the team's row `team:<key>`.
  const key = appKeyOf(server);
  return page.catalogue.some(
    (entry) => entry.key === key && entry.auth === "user-oauth",
  );
}

/**
 * 可自助安装的工具: the tools of the apps an administrator listed (spec E3), one box per tool.
 *
 * The same grant endpoint as every other grant, so the policy check and the trail row are the
 * server's; a refusal is shown as the server worded it. An app whose credential is each person's
 * own says so, because a tool installed on a Waker still cannot reach an account nobody connected.
 *
 * An app unlisted (下架) after this person installed some of its tools keeps those tools here, for
 * taking off only: the server still lets the person who installed a grant remove it, and the page
 * would otherwise lose the one control that does. What an administrator granted is not shown here.
 *
 * Apps are matched by catalogue key (`appKeyOf`), which is what a listing names, not by row id.
 */
export function SelfInstallToolsZone({
  agentId,
  canManage,
}: {
  agentId: string;
  canManage: boolean;
}) {
  const page = useQuery(pluginsPageQueryOptions());
  const granted = useQuery(agentPluginsQueryOptions(agentId));
  const listings = useQuery(installListingsQueryOptions());
  const byMe = useQuery(installedByMeQueryOptions(agentId));
  const { mutation: setGrant, busy } = useTrackedGrant();
  /*
   * 个人版里只看不改（X4）：你连上的每个应用每位员工都能用，服务端对逐位员工收回应用工具一律 403。
   * 勾选框照实画出、但不能按，说明写在区的描述里。
   */
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  const editable = canManage && !personal;

  const listed = listedRefs(listings.data, "mcp");
  const servers = page.data?.servers ?? [];
  const heldRefs = new Set((granted.data?.tools ?? []).map((tool) => tool.ref));
  const mineRefs = new Set(byMe.data?.tools ?? []);
  const isHeld = (tool: PluginTool) =>
    heldRefs.has(tool.ref) || tool.grantedTo.includes(agentId);
  // Listed apps first, then any unlisted app this person still has one of their own installs on.
  const unlistedWithMine = [
    ...new Set(
      [...mineRefs]
        .map((ref) => ref.split("/")[0] ?? "")
        .filter((key) => key && !listed.has(key)),
    ),
  ].filter((key) =>
    servers.some(
      (server) =>
        appKeyOf(server) === key &&
        server.tools.some((tool) => mineRefs.has(tool.ref) && isHeld(tool)),
    ),
  );
  const apps = [...listed, ...unlistedWithMine];

  return (
    <ProfileSection
      className="mt-12"
      description={
        personal
          ? "你连上的每个应用，每位员工都能用，这里只能看。不想让员工用某个应用，请到「连接」里把它关掉。"
          : "管理员上架的应用里的工具。勾选即装到这位员工上并记录；取消勾选即卸下。"
      }
      title="可自助安装的工具"
    >
      {page.isPending || listings.isPending || granted.isPending ? (
        <Skeleton className="mt-[10px] h-[54px] rounded-[14px]" />
      ) : page.error || listings.error || granted.error ? (
        <ProfileAlert>读不到可自助安装的工具。</ProfileAlert>
      ) : apps.length === 0 ? (
        <ProfileEmpty>管理员还没有上架任何应用。</ProfileEmpty>
      ) : (
        <div className="mt-[10px] flex flex-col gap-[16px]">
          {apps.map((key) => {
            const server = servers.find((row) => appKeyOf(row) === key);
            if (!server) {
              return (
                <p className="text-[13px] text-muted-foreground" key={key}>
                  {key}{" "}
                  已上架，但这个部署还没有添加它，所以暂时没有可安装的工具。
                </p>
              );
            }
            const appListed = listed.has(key);
            const tools = appListed
              ? server.tools
              : server.tools.filter(
                  (tool) => mineRefs.has(tool.ref) && isHeld(tool),
                );
            return (
              <div key={key}>
                <h3 className="font-semibold text-[13px] text-foreground/90">
                  {server.title}
                </h3>
                {appListed ? null : (
                  <p className="mt-[2px] text-[12px] text-muted-foreground">
                    已下架：你之前装上的工具仍在，可以在这里卸下，但不能再装新的。
                  </p>
                )}
                {appListed &&
                page.data &&
                connectsPerPerson(server, page.data) ? (
                  <p className="mt-[2px] text-[12px] text-muted-foreground">
                    这个应用以使用者本人的账号访问：装上之后，还要先在
                    <Link
                      className="mx-1 underline"
                      to="/settings/connections/apps"
                    >
                      连接
                    </Link>
                    里连接你自己的账号，员工才能真正调用。
                  </p>
                ) : null}
                {tools.length === 0 ? (
                  <ProfileEmpty>这个应用目前没有提供工具。</ProfileEmpty>
                ) : (
                  <ProfilePanel>
                    {tools.map((tool) => (
                      <Item key={tool.ref} size="sm">
                        <ItemContent>
                          <ItemTitle>{tool.name}</ItemTitle>
                          <ItemDescription>{tool.description}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <div className="flex items-center gap-[7px] text-[12.5px] text-muted-foreground">
                            <Checkbox
                              aria-label={`安装工具 ${server.title}/${tool.name}`}
                              checked={isHeld(tool)}
                              disabled={
                                !editable ||
                                busy("mcp", tool.ref) ||
                                (!appListed && !isHeld(tool))
                              }
                              onCheckedChange={(checked) => {
                                if (!editable) return;
                                setGrant.mutate({
                                  agentId,
                                  granted: checked === true,
                                  kind: "mcp",
                                  ref: tool.ref,
                                });
                              }}
                            />
                            <span aria-hidden="true">已安装</span>
                          </div>
                        </ItemActions>
                      </Item>
                    ))}
                  </ProfilePanel>
                )}
              </div>
            );
          })}
        </div>
      )}
      {setGrant.error ? (
        <p className="mt-[8px] text-[13px] text-destructive" role="alert">
          {setGrant.error.message}
        </p>
      ) : null}
    </ProfileSection>
  );
}

/**
 * What it can reach, read rather than chosen.
 *
 * A connector's tools are granted by an administrator because the connector belongs to the
 * deployment, not to the person: a box here would be a request to hand out somebody else's
 * credentials, refused by the same server rule that shows the refusal. So this says what a run of
 * this coworker actually holds, and points at the screen that decides it. Tools of an app an
 * administrator listed (spec E3) are ticked in 可自助安装的工具 above and show up here as well.
 */
export function ConnectorZone({ agentId }: { agentId: string }) {
  const granted = useQuery(agentPluginsQueryOptions(agentId));
  const paths = useManagePaths();
  const tools = granted.data?.tools ?? [];
  return (
    <ProfileSection
      className="mt-12"
      action={
        <Button
          render={(props) => <Link {...props} {...paths.plugins()} />}
          size="sm"
          variant="outline"
        >
          <IconExternalLink />
          决定授权
        </Button>
      }
      description="管理员在插件页里授予的，加上你在上面自助安装的。这里列出的就是这位员工运行时实际拥有的。"
      title="连接器"
    >
      {granted.isPending ? (
        <Skeleton className="mt-[10px] h-[54px] rounded-[14px]" />
      ) : tools.length === 0 ? (
        <ProfileEmpty>什么都没授予，所以它只能对话。</ProfileEmpty>
      ) : (
        <ProfilePanel>
          {tools.map((tool) => {
            // 自带工具画人读的名字和说明，不画给模型的（反重力审计 P1-5）。
            const copy = toolCopy(tool);
            return (
              <Item key={tool.ref} size="sm">
                <ItemContent>
                  <ItemTitle>{copy.title}</ItemTitle>
                  <ItemDescription>{copy.description}</ItemDescription>
                </ItemContent>
              </Item>
            );
          })}
        </ProfilePanel>
      )}
    </ProfileSection>
  );
}

/**
 * Which of the person's knowledge bases this coworker may read (D08 RES1), one box per base.
 *
 * A knowledge base and the binding on it belong to one person, and the server grants a binding only
 * between a person's own base and their own Waker. So the boxes are live only when the viewer both
 * manages this coworker and is the one who created it; for anybody else's coworker they are drawn
 * unticked and disabled, which is also the truth — none of the viewer's bases can be bound to it.
 * The per-Waker read is not even asked for then, because the server answers it with a 403.
 */
export function KnowledgeZone({
  agentId,
  canManage,
  mine,
}: {
  agentId: string;
  canManage: boolean;
  mine: boolean;
}) {
  const queryClient = useQueryClient();
  const editable = canManage && mine;
  const notebooks = useQuery(knowledgeNotebooksQueryOptions());
  const bound = useQuery({
    ...knowledgeForAgentQueryOptions(agentId),
    enabled: mine,
  });
  const setBinding = useMutation(
    setKnowledgeBindingMutationOptions(queryClient),
  );

  const rows = notebooks.data ?? [];
  const readable = new Set(
    (bound.data ?? []).map((notebook) => notebook.notebookId),
  );
  const pending = notebooks.isPending || (mine && bound.isPending);
  const failed = notebooks.error ?? (mine ? bound.error : null);

  return (
    <ProfileSection
      className="mt-12"
      action={
        <Button
          render={(props) => <Link {...props} to="/capabilities/knowledge" />}
          size="sm"
          variant="outline"
        >
          <IconExternalLink />
          管理知识库
        </Button>
      }
      description="勾选即允许这位员工只读该知识库；取消勾选即收回。"
      title="知识库"
    >
      {pending ? (
        <Skeleton className="mt-[10px] h-[54px] rounded-[14px]" />
      ) : failed ? (
        <ProfileAlert>读不到知识库。</ProfileAlert>
      ) : rows.length === 0 ? (
        <ProfileEmpty>你还没有知识库，先到知识库页里建一个。</ProfileEmpty>
      ) : (
        <ProfilePanel>
          {rows.map((notebook) => {
            return (
              <Item key={notebook.id} size="sm">
                <ItemContent>
                  <ItemTitle>{notebook.title}</ItemTitle>
                </ItemContent>
                <ItemActions>
                  {/*
                   * No <label> around or for the box: Base UI names a span checkbox after any
                   * label it finds (aria-labelledby beats aria-label), and "可读取" would then
                   * name every box alike. The box is named by its aria-label alone.
                   */}
                  <div className="flex items-center gap-[7px] text-[12.5px] text-muted-foreground">
                    <Checkbox
                      aria-label={`允许读取 ${notebook.title}`}
                      checked={readable.has(notebook.id)}
                      disabled={
                        !editable ||
                        (setBinding.isPending &&
                          setBinding.variables?.notebookId === notebook.id)
                      }
                      onCheckedChange={(checked) => {
                        if (!editable) return;
                        setBinding.mutate({
                          agentId,
                          granted: checked === true,
                          notebookId: notebook.id,
                        });
                      }}
                    />
                    <span aria-hidden="true">可读取</span>
                  </div>
                </ItemActions>
              </Item>
            );
          })}
        </ProfilePanel>
      )}
      {!mine && rows.length > 0 ? (
        <p className="mt-[8px] text-[12.5px] text-muted-foreground">
          知识库只能授权给你自己的员工。
        </p>
      ) : null}
      {setBinding.error ? (
        <p className="mt-[8px] text-[13px] text-destructive" role="alert">
          {setBinding.error.message}
        </p>
      ) : null}
    </ProfileSection>
  );
}
