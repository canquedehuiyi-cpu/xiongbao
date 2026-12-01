import {
  IconChecklist,
  IconChevronRight,
  IconCreditCard,
  IconEyeCheck,
  IconKey,
  IconLock,
  IconNotes,
  IconSend,
  IconShare,
  IconShieldExclamation,
  IconSparkles,
  IconSpeakerphone,
  IconTerminal2,
  IconTrash,
  IconUserCog,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DEFAULT_DESKTOP_ACTION_WORDS } from "@xiongbao/shared/desktop-control";
import { Fragment, useState } from "react";
import { PageEmpty, PageRows } from "@/components/layout/page-shell";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import {
  type ActionKind,
  type ActionKindPolicy,
  approvalInboxOptions,
  createTeamApprovalRuleMutationOptions,
  revokeTeamApprovalRuleMutationOptions,
  teamApprovalSettingsMutationOptions,
  updateTeamApprovalRuleMutationOptions,
} from "@/lib/approvals";
import { managePaths } from "@/lib/manage-paths";
import { reviewerGuidanceQueryOptions } from "@/lib/reviewer-guidance/queries";
import type { SectionAudience } from "@/lib/settings/audience";
import { queryClient } from "@/query-client";
import { HOST_LABELS, LabelSelect, RuleForm, RuleRow } from "./rules";

/**
 * The kinds of action Bots ask about by name, in the order members meet them.
 *
 * 本部署的审批底线不打开：删除、对外发送、分享、公开发布每次都问，只能「允许
 * 一次」；付款、改凭据、改安全设置总是交给成员本人（`handedOff`）。管理员的设置只能让它更严
 * （server/src/approvals/policy.ts 的 `closedKind`），所以交给本人的三类没有可选项。
 */
const ACTION_KIND_ROWS: {
  kind: ActionKind;
  title: string;
  icon: typeof IconSend;
  handedOff?: true;
}[] = [
  { kind: "sending", title: "对外发送", icon: IconSend },
  { kind: "deleting", title: "删除", icon: IconTrash },
  { kind: "sharing", title: "分享与授权", icon: IconShare },
  {
    kind: "publishing",
    title: "公开发布",
    icon: IconSpeakerphone,
  },
  {
    kind: "payments",
    title: "付款和购买",
    icon: IconCreditCard,
    handedOff: true,
  },
  {
    kind: "security_settings",
    title: "安全与访问设置",
    icon: IconLock,
    handedOff: true,
  },
  {
    kind: "credentials",
    title: "密码和登录信息",
    icon: IconKey,
    handedOff: true,
  },
];

/**
 * What members can do about one kind of action. `open` is the deployment's floor (Allow once and
 * Deny only), which `ask` does not widen either; only `hand_off` makes it stricter.
 */
const ACTION_KIND_LABELS: Record<ActionKindPolicy, string> = {
  open: "按默认（只能允许一次）",
  ask: "每次都问",
  hand_off: "交给成员自己做",
};

/**
 * 桌面逐次审批的词：成员的员工点击名字含这些词的控件时，每次都问。没存过就显示共享的默认词表，
 * 保存时一行一个词（去掉首尾空白和空行），「恢复默认」存 null；词表的规范化和上限以服务端为准。
 */
function DesktopActionWords({
  saved,
  pending,
  onSave,
  onReset,
}: {
  saved: string[] | null | undefined;
  pending: boolean;
  onSave: (words: string[] | null) => void;
  onReset: () => void;
}) {
  const initial = (
    saved && saved.length > 0 ? saved : DEFAULT_DESKTOP_ACTION_WORDS
  ).join("\n");
  const [text, setText] = useState(initial);
  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle id="desktop-action-words-title">桌面逐次审批的词</ItemTitle>
        <ItemDescription id="desktop-action-words-help">
          员工在电脑上点击名字含这些词的按钮时，每次都要你批准。
        </ItemDescription>
        <Textarea
          aria-describedby="desktop-action-words-help"
          aria-labelledby="desktop-action-words-title"
          className="mt-2"
          data-setting-key="approvals.team.desktopActionWords"
          disabled={pending}
          onChange={(event) => setText(event.target.value)}
          rows={8}
          value={text}
        />
        <p className="mt-1 text-muted-foreground text-xs">每行一个词。</p>
        <div className="mt-2 flex gap-2">
          <Button
            disabled={pending}
            onClick={() => {
              const words = [
                ...new Set(
                  text
                    .split("\n")
                    .map((line) => line.trim())
                    .filter((line) => line !== ""),
                ),
              ];
              // Exactly the default list is no list: saving it untouched must not freeze it.
              onSave(
                words.length === DEFAULT_DESKTOP_ACTION_WORDS.length &&
                  words.every(
                    (word, index) =>
                      word === DEFAULT_DESKTOP_ACTION_WORDS[index],
                  )
                  ? null
                  : words,
              );
            }}
            size="sm"
          >
            保存词表
          </Button>
          <Button
            disabled={pending}
            onClick={onReset}
            size="sm"
            variant="outline"
          >
            恢复默认
          </Button>
        </div>
      </ItemContent>
    </Item>
  );
}

/** 团队的节只给团队版的管理员画（spec §5.3.3 ★）。 */
const TEAM_ADMIN: SectionAudience = { who: "team-admin", edition: "team" };

/** 团队的节读写的都是团队审批设置：读失败或写失败时，在节里说一声。 */
function TeamError({ error }: { error: Error | null | undefined }) {
  if (!error) return null;
  return (
    <p className="mt-4 text-destructive text-sm" role="alert">
      {error.message}
    </p>
  );
}

/**
 * 团队的审批设置（`#team-approvals`，N07–N11）：要求所有人开启自动审查、自动审查的指引、成员的个人规则
 * 可以放宽审批、强制危险命令审批、成员电脑上运行命令的上限。
 *
 * 「成员的个人规则可以放宽审批」写 `customRulesEnabled`，决定成员的规则生不生效；团队管理 › 权限里的
 * 「成员可以保存个人规则」是另一个开关，挡的是保存规则这个动作（spec §5.4）。两个名字、两处描述互相点名。
 */
export function TeamApprovalSection() {
  return (
    <SettingsSection
      audience={TEAM_ADMIN}
      description="这些设置决定每位成员的员工什么时候要先问。成员自己更严格的设置仍然生效。"
      id="team-approvals"
      title="团队的审批设置"
    >
      <TeamApprovalRows />
    </SettingsSection>
  );
}

function TeamApprovalRows() {
  const inbox = useQuery(approvalInboxOptions());
  const guidance = useQuery(reviewerGuidanceQueryOptions());
  const team = useMutation(teamApprovalSettingsMutationOptions(queryClient));
  const paths = managePaths("team");
  const error = inbox.error ?? team.error;
  const settings = inbox.data?.team;
  if (!settings) return <TeamError error={error} />;

  return (
    <>
      <TeamError error={error} />
      <PageRows>
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconEyeCheck />
          </ItemMedia>
          <ItemContent>
            <ItemTitle id="enforce-auto-review-title">
              要求所有人开启自动审查
            </ItemTitle>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-labelledby="enforce-auto-review-title"
              checked={settings.enforceAutoReview}
              data-setting-key="approvals.team.enforceAutoReview"
              disabled={team.isPending}
              onCheckedChange={(enforceAutoReview) =>
                team.mutate({ enforceAutoReview })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        <Item render={<Link {...paths.reviewerGuidance()} />} size="sm">
          <ItemMedia variant="icon">
            <IconNotes />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>自动审查的指引</ItemTitle>
            <ItemDescription>
              {guidance.isPending
                ? null
                : guidance.error
                  ? "读不到指引。"
                  : (guidance.data ??
                    "还没有。告诉审查哪些事在你的组织里需要人来拍板。")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
        <Separator />
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconUserCog />
          </ItemMedia>
          <ItemContent>
            <ItemTitle id="custom-rules-title">
              成员的个人规则可以放宽审批
            </ItemTitle>
            <ItemDescription
              className="line-clamp-none"
              id="custom-rules-description"
            >
              关掉后，成员的个人规则会保留，但不再生效。成员能不能保存个人规则，在
              团队管理 › 权限 › 成员可以保存个人规则 里设置。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-describedby="custom-rules-description"
              aria-labelledby="custom-rules-title"
              checked={settings.customRulesEnabled}
              data-setting-key="approvals.team.customRulesEnabled"
              disabled={team.isPending}
              onCheckedChange={(customRulesEnabled) =>
                team.mutate({ customRulesEnabled })
              }
            />
          </ItemActions>
        </Item>
        <Separator />
        {/* 本产品的团队开关（SEC1 D10），服务端仍收 `enforceDangerousCommands`。 */}
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconShieldExclamation />
          </ItemMedia>
          <ItemContent>
            <ItemTitle id="enforce-dangerous-commands-title">
              强制危险命令审批
            </ItemTitle>
            <ItemDescription>
              所有员工运行危险命令前都要先问，员工自己的开关关不掉。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch
              aria-labelledby="enforce-dangerous-commands-title"
              checked={settings.enforceDangerousCommands === true}
              data-setting-key="approvals.team.enforceDangerousCommands"
              disabled={team.isPending}
              onCheckedChange={(enforceDangerousCommands) =>
                team.mutate({ enforceDangerousCommands })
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
            <ItemTitle>成员电脑上运行命令的上限</ItemTitle>
            <ItemDescription>成员自己更严格的设置仍然生效。</ItemDescription>
          </ItemContent>
          <ItemActions>
            <LabelSelect
              disabled={team.isPending}
              label="成员电脑上运行命令的上限"
              labels={HOST_LABELS}
              onChange={(hostCommandsCap) => team.mutate({ hostCommandsCap })}
              settingKey="approvals.team.hostCommandsCap"
              value={settings.hostCommandsCap}
            />
          </ItemActions>
        </Item>
      </PageRows>
    </>
  );
}

/**
 * 总要先问的操作（`#always-ask`，N12）：七类操作各自的处理方式。四个能改的选项各有自己的键
 * `approvals.team.actionKinds.<kind>`；交给成员本人的三类没有控制，也没有键。
 */
export function AlwaysAskSection() {
  return (
    <SettingsSection
      audience={TEAM_ADMIN}
      description="员工做这些事之前都会先问。删除、对外发送、分享、公开发布只能「允许一次」或拒绝，没有「在这段对话里都允许」和「总是允许」；付款、改安全设置、改密码和登录信息总是交给成员本人。这里只能改得更严。"
      id="always-ask"
      title="总要先问的操作"
    >
      <AlwaysAskRows />
    </SettingsSection>
  );
}

function AlwaysAskRows() {
  const inbox = useQuery(approvalInboxOptions());
  const team = useMutation(teamApprovalSettingsMutationOptions(queryClient));
  const error = inbox.error ?? team.error;
  const settings = inbox.data?.team;
  if (!settings) return <TeamError error={error} />;

  return (
    <>
      <TeamError error={error} />
      <PageRows>
        {ACTION_KIND_ROWS.map(
          ({ kind, title, icon: Icon, handedOff }, index) => (
            <Fragment key={kind}>
              {index > 0 ? <Separator /> : null}
              <Item size="sm">
                <ItemMedia variant="icon">
                  <Icon />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{title}</ItemTitle>
                </ItemContent>
                <ItemActions>
                  {handedOff ? (
                    <span className="text-muted-foreground text-sm">
                      总是交给成员本人
                    </span>
                  ) : (
                    <LabelSelect
                      disabled={team.isPending}
                      label={title}
                      labels={ACTION_KIND_LABELS}
                      onChange={(policy) =>
                        team.mutate({ actionKinds: { [kind]: policy } })
                      }
                      settingKey={`approvals.team.actionKinds.${kind}`}
                      value={settings.actionKinds?.[kind] ?? "open"}
                    />
                  )}
                </ItemActions>
              </Item>
            </Fragment>
          ),
        )}
      </PageRows>
    </>
  );
}

/** 桌面逐次审批（`#desktop-words`，N13）：成员的员工点击名字含这些词的控件时，每次都问。 */
export function DesktopWordsSection() {
  return (
    <SettingsSection
      audience={TEAM_ADMIN}
      id="desktop-words"
      title="桌面逐次审批"
    >
      <DesktopWordsRows />
    </SettingsSection>
  );
}

function DesktopWordsRows() {
  const inbox = useQuery(approvalInboxOptions());
  const team = useMutation(teamApprovalSettingsMutationOptions(queryClient));
  // Bumped when the default is put back, so the box shows it even if the saved value was already null.
  const [resetCount, setResetCount] = useState(0);
  const error = inbox.error ?? team.error;
  const settings = inbox.data?.team;
  if (!settings) return <TeamError error={error} />;

  return (
    <>
      <TeamError error={error} />
      <PageRows>
        <DesktopActionWords
          key={`${resetCount}:${JSON.stringify(settings.desktopActionWords ?? null)}`}
          onReset={() =>
            team.mutate(
              { desktopActionWords: null },
              { onSuccess: () => setResetCount((count) => count + 1) },
            )
          }
          onSave={(desktopActionWords) =>
            team.mutate(
              { desktopActionWords },
              // Rebuilt even when the saved value did not change (an emptied box is stored as
              // no list), so the box always shows the words that now apply.
              { onSuccess: () => setResetCount((count) => count + 1) },
            )
          }
          pending={team.isPending}
          saved={settings.desktopActionWords}
        />
      </PageRows>
    </>
  );
}

/**
 * 团队规则（`#team-rules`，N14）：对每位成员的员工都生效的规则、用一句话描述、添加团队规则。
 * 共享账号的使用申请（N16）不在这里：它是待办，随 Task 12 去 `/approvals`。
 */
export function TeamRulesSection() {
  return (
    <SettingsSection
      audience={TEAM_ADMIN}
      description="这些规则对每位成员的员工都生效，成员改不了。"
      id="team-rules"
      title="团队规则"
    >
      <TeamRulesRows />
    </SettingsSection>
  );
}

function TeamRulesRows() {
  const inbox = useQuery(approvalInboxOptions());
  const addTeamRule = useMutation(
    createTeamApprovalRuleMutationOptions(queryClient),
  );
  const changeTeamRule = useMutation(
    updateTeamApprovalRuleMutationOptions(queryClient),
  );
  const revokeTeam = useMutation(
    revokeTeamApprovalRuleMutationOptions(queryClient),
  );
  const paths = managePaths("team");
  const error = inbox.error ?? changeTeamRule.error ?? revokeTeam.error;
  if (inbox.isPending && !error) return null;
  const teamRules = inbox.data?.teamRules ?? [];

  return (
    <>
      <TeamError error={error} />
      {teamRules.length === 0 ? (
        <PageEmpty icon={IconChecklist} title="还没有团队规则" />
      ) : null}
      <PageRows>
        {teamRules.map((rule) => (
          <Fragment key={rule.id}>
            <RuleRow
              disabled={revokeTeam.isPending || changeTeamRule.isPending}
              onChange={(behaviour) =>
                changeTeamRule.mutate({ id: rule.id, behaviour })
              }
              onRevoke={() => revokeTeam.mutate(rule.id)}
              rule={rule}
              team
            />
            <Separator />
          </Fragment>
        ))}
        <Item render={<Link {...paths.describeTeamRules()} />} size="sm">
          <ItemMedia variant="icon">
            <IconSparkles />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>用一句话描述</ItemTitle>
            <ItemDescription>
              说出员工该怎么做，由你的模型写成规则。
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <IconChevronRight className="size-4 text-muted-foreground" />
          </ItemActions>
        </Item>
        <Separator />
        <RuleForm
          label="添加团队规则"
          save={addTeamRule}
          settingKey="approvals.team.rules"
        />
      </PageRows>
    </>
  );
}
