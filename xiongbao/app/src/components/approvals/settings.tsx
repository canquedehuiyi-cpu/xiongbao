import {
  IconChecklist,
  IconEyeCheck,
  IconTerminal2,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useId } from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  approvalInboxOptions,
  approvalPreferencesMutationOptions,
  createApprovalRuleMutationOptions,
  revokeApprovalRuleMutationOptions,
  ruleCoversBot,
  updateApprovalRuleMutationOptions,
} from "@/lib/approvals";
import { shortName } from "@/lib/brand";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { queryClient } from "@/query-client";
import {
  ALWAYS_ASKS,
  ASK_FIRST_DESCRIPTION,
  ASK_FIRST_TITLE,
  ASK_IMPORTANT_DESCRIPTION,
  ASK_IMPORTANT_TITLE,
  ASKS_ON_YOUR_COMPUTER,
  HANDED_TO_YOU,
} from "./ask-first-copy";
import { HOST_LABELS, LabelSelect, RuleForm, RuleRow } from "./rules";

/** 「什么时候先问你」的两个选择。写的是同一个偏好 `enabled`：开着就是改动前先问。 */
const ASK_CHOICES = [
  {
    enabled: false,
    title: ASK_IMPORTANT_TITLE,
    description: ASK_IMPORTANT_DESCRIPTION,
    recommended: true,
  },
  {
    enabled: true,
    title: ASK_FIRST_TITLE,
    description: ASK_FIRST_DESCRIPTION,
    recommended: false,
  },
] as const;

/**
 * When the person's employees stop to ask: one choice of two, and what asks whichever is chosen.
 *
 * It was a switch beside two more (自动审查, 在你电脑上运行命令) and the rules, and a newcomer had to
 * understand all of them to know whether they were safe (Feng, 2026-12-26). The rest is in
 * {@link AdvancedApprovalSettings}, folded; nobody needs it to be safe.
 *
 * What always asks (the floor) is stated in ask-first-copy.ts's words and is decided by the server
 * before any switch or rule is read; nothing here can loosen it.
 */
export function ApprovalSettings() {
  const inbox = useQuery(approvalInboxOptions());
  const preferences = useMutation(
    approvalPreferencesMutationOptions(queryClient),
  );
  const name = useId();
  const error = inbox.error ?? preferences.error;
  const asksFirst = inbox.data?.enabled ?? false;
  return (
    <SettingsSection id="my-approvals" title="什么时候先问你">
      {error ? (
        <p className="mt-4 text-destructive text-sm" role="alert">
          {error.message}
        </p>
      ) : null}
      <fieldset
        className="mt-4 grid gap-2"
        data-setting-key="approvals.enabled"
        disabled={!inbox.data || preferences.isPending}
      >
        <legend className="sr-only">什么时候先问你</legend>
        {ASK_CHOICES.map((choice) => {
          const id = `${name}-${choice.enabled}`;
          return (
            <label
              className="flex cursor-pointer items-start gap-3 rounded-[12px] border border-border bg-card px-4 py-3 text-sm has-checked:border-foreground/50 has-disabled:cursor-default has-focus-visible:ring-3 has-focus-visible:ring-ring"
              htmlFor={id}
              key={choice.title}
            >
              <input
                aria-describedby={`${id}-description`}
                aria-labelledby={`${id}-title`}
                checked={
                  inbox.data !== undefined && asksFirst === choice.enabled
                }
                className="mt-0.5 size-4 accent-foreground outline-none"
                id={id}
                name={name}
                onChange={() => preferences.mutate({ enabled: choice.enabled })}
                type="radio"
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">
                  <span id={`${id}-title`}>{choice.title}</span>
                  {choice.recommended ? (
                    <span className="ml-2 font-normal text-muted-foreground text-xs">
                      推荐
                    </span>
                  ) : null}
                </span>
                <span
                  className="text-muted-foreground"
                  id={`${id}-description`}
                >
                  {choice.description}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="mt-4 rounded-[12px] bg-muted/50 px-4 py-3 text-sm">
        <p className="font-medium">不管选哪个，这几件不会变</p>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted-foreground">
          <li>{ALWAYS_ASKS}</li>
          <li>{HANDED_TO_YOU}</li>
          <li>{ASKS_ON_YOUR_COMPUTER}</li>
        </ul>
      </div>
    </SettingsSection>
  );
}

/**
 * The person's other approval settings, folded on the page: the reviewer, commands in shared folders,
 * and the rules that apply to every one of their employees. Team rules are listed so the person can
 * see them, locked. Rules for a single employee are on that employee's page.
 */
export function AdvancedApprovalSettings() {
  const inbox = useQuery(approvalInboxOptions());
  // The personal edition has no team, so no team rules to say are locked.
  const personal =
    useQuery(deploymentCapabilitiesQueryOptions()).data?.edition === "personal";
  const agents = useQuery(agentListQueryOptions());
  const hiddenAgents = useQuery(agentListQueryOptions(true));
  const preferences = useMutation(
    approvalPreferencesMutationOptions(queryClient),
  );
  const addRule = useMutation(createApprovalRuleMutationOptions(queryClient));
  const changeRule = useMutation(
    updateApprovalRuleMutationOptions(queryClient),
  );
  const revoke = useMutation(revokeApprovalRuleMutationOptions(queryClient));
  const error = preferences.error ?? changeRule.error ?? revoke.error;
  if (inbox.isPending && !error) return null;
  const enforced = inbox.data?.team?.enforceAutoReview ?? false;
  const rulesOff = inbox.data?.team?.customRulesEnabled === false;
  const everyBot = (inbox.data?.rules ?? []).filter(
    (rule) => rule.botId === "*",
  );
  /*
   * Rules that name no Bot this person can open — a Bot since deleted, or a name typed where an id
   * belonged. They are still enforced, so they are listed here where they can be removed.
   */
  const reachable = [...(agents.data ?? []), ...(hiddenAgents.data ?? [])];
  const otherBots = (inbox.data?.rules ?? []).filter(
    (rule) =>
      rule.botId !== "*" &&
      (agents.data === undefined ||
        !reachable.some((agent) => ruleCoversBot(rule.botId, agent.id))),
  );
  const teamRules = inbox.data?.teamRules ?? [];
  const canAdd = Boolean(inbox.data?.preferences) && !rulesOff;
  const saved = teamRules.length + everyBot.length;

  return (
    <>
      {error ? (
        <p className="mt-6 text-destructive text-sm" role="alert">
          {error.message}
        </p>
      ) : null}
      {inbox.data?.preferences ? (
        <SettingsSection id="more-approvals" title="更多检查">
          <PageRows>
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconEyeCheck />
              </ItemMedia>
              <ItemContent>
                <ItemTitle id="auto-review-title">自动审查</ItemTitle>
                <ItemDescription
                  className="line-clamp-none"
                  id="auto-review-description"
                >
                  {enforced ? "管理员要求开启。" : ""}
                  员工要做可能影响你的账号或对外分享信息的事之前，
                  {shortName()}
                  会先对照你的要求和规则检查一遍；拿不准时再来问你。
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  // Named by its title alone and described by the sentence beside it, so the name
                  // stays short however long the description grows.
                  aria-describedby="auto-review-description"
                  aria-labelledby="auto-review-title"
                  checked={enforced || inbox.data.preferences.autoReview}
                  data-setting-key="approvals.autoReview"
                  disabled={enforced || preferences.isPending}
                  onCheckedChange={(autoReview) =>
                    preferences.mutate({ autoReview })
                  }
                />
              </ItemActions>
            </Item>
            <Separator />
            <Item size="sm">
              <ItemMedia variant="icon">
                <IconTerminal2 />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>在你电脑上运行命令</ItemTitle>
                <ItemDescription className="line-clamp-none">
                  {inbox.data.hostCommands &&
                  inbox.data.hostCommands !==
                    inbox.data.preferences.hostCommands
                    ? `管理员把这一项限定为「${HOST_LABELS[inbox.data.hostCommands]}」。`
                    : ""}
                  只管你在{shortName()}
                  桌面端里共享出来的文件夹，每条命令运行前，桌面端仍会先给你看。配对的电脑不看这一项，按上面不会变的那几件来。
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <LabelSelect
                  disabled={preferences.isPending}
                  settingKey="approvals.hostCommands"
                  label="在你电脑上运行命令"
                  labels={HOST_LABELS}
                  onChange={(hostCommands) =>
                    preferences.mutate({ hostCommands })
                  }
                  value={inbox.data.preferences.hostCommands}
                />
              </ItemActions>
            </Item>
          </PageRows>
        </SettingsSection>
      ) : null}
      <SettingsSection
        description={
          <>
            多条规则同时匹配时，以最严格的为准：「先问」胜过「允许」。
            {personal ? "" : "团队规则已锁定。"}只针对某一位员工的规则，在
            <Link className="underline underline-offset-4" to="/bots">
              那位员工的页面
            </Link>
            上。
            {rulesOff
              ? "管理员关闭了个人规则。你的规则会保留，但暂不生效。"
              : ""}
          </>
        }
        id="my-rules"
        title="对所有员工生效的规则"
      >
        {saved === 0 ? (
          <PageEmpty icon={IconChecklist} title="还没有规则" />
        ) : null}
        {saved > 0 || canAdd ? (
          <PageRows>
            {teamRules.map((rule, index) => (
              <Fragment key={rule.id}>
                {index > 0 ? <Separator /> : null}
                <RuleRow
                  disabled
                  locked
                  onChange={() => {}}
                  onRevoke={() => {}}
                  rule={rule}
                  team
                />
              </Fragment>
            ))}
            {everyBot.map((rule, index) => (
              <Fragment key={rule.id}>
                {teamRules.length + index > 0 ? <Separator /> : null}
                <RuleRow
                  disabled={revoke.isPending || changeRule.isPending}
                  locked={rulesOff}
                  onChange={(behaviour) =>
                    changeRule.mutate({ id: rule.id, behaviour })
                  }
                  onRevoke={() => revoke.mutate(rule.id)}
                  rule={rule}
                />
              </Fragment>
            ))}
            {canAdd ? (
              <>
                {saved > 0 ? <Separator /> : null}
                <RuleForm
                  botField={false}
                  label="添加规则"
                  save={addRule}
                  settingKey="approvals.rules"
                />
              </>
            ) : null}
          </PageRows>
        ) : null}
      </SettingsSection>
      {agents.data !== undefined && otherBots.length > 0 ? (
        <SettingsSection
          description="这些规则对不上你能打开的任何一位员工，但仍对它们匹配到的员工生效。不需要的可以移除。"
          id="other-rules"
          title="其他员工的规则"
        >
          <PageRows>
            {otherBots.map((rule, index) => (
              <Fragment key={rule.id}>
                {index > 0 ? <Separator /> : null}
                <RuleRow
                  disabled={revoke.isPending || changeRule.isPending}
                  locked={rulesOff}
                  onChange={(behaviour) =>
                    changeRule.mutate({ id: rule.id, behaviour })
                  }
                  onRevoke={() => revoke.mutate(rule.id)}
                  rule={rule}
                />
              </Fragment>
            ))}
          </PageRows>
        </SettingsSection>
      ) : null}
    </>
  );
}
