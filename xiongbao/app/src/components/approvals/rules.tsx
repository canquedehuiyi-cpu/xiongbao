import {
  IconChevronRight,
  IconLock,
  IconPlus,
  IconShieldCheck,
} from "@tabler/icons-react";
import { type UseMutationResult, useQuery } from "@tanstack/react-query";
import { ruleName, ruleTitle } from "@xiongbao/shared/tool-name";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GONE_BOT, useBotNames } from "@/lib/agents/bot-names";
import {
  type ApprovalInboxData,
  type ApprovalRuleInput,
  type ApprovalRuleRow,
  BEHAVIOUR_LABELS,
  type HostCommandPolicy,
  type RuleBehaviour,
} from "@/lib/approvals";
import {
  type HostFolderGrant,
  hostAccessQueryOptions,
} from "@/lib/computers/host-access";
import type { StillAllowed } from "@/lib/settings/still-allowed";

/**
 * The tool pattern the rule form shows as its example. It has to match real tool names, which start
 * with the app as XiongBao lists it (`composio-gmail/GMAIL_SEND_EMAIL`): the earlier example,
 * `mcp/gmail/*`, matched no tool at all, so a rule typed from it never applied.
 */
export const TOOL_PATTERN_EXAMPLE = "composio-gmail/*";

export const HOST_LABELS: Record<HostCommandPolicy, string> = {
  ask: "每次都问",
  allow: "总是允许",
  never: "从不",
};

/**
 * One value from a fixed set of labelled choices: a rule's behaviour, or how commands on a computer
 * are handled. The keys of `labels` are the values, in the order they are offered.
 */
export function LabelSelect<T extends string>({
  id,
  label,
  labels,
  value,
  disabled,
  onChange,
  settingKey,
}: {
  id?: string;
  /** The setting this control writes (`data-setting-key`), where the page lists it among its settings. */
  settingKey?: string;
  /** The trigger's accessible name, where no visible label names it. */
  label?: string;
  labels: Record<T, string>;
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <Select
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next as T);
      }}
      value={value}
    >
      <SelectTrigger aria-label={label} data-setting-key={settingKey} id={id}>
        <SelectValue>{labels[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(labels) as T[]).map((key) => (
          <SelectItem key={key} value={key}>
            {labels[key]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The behaviours a team rule is offered under, each saying it is the team's. */
const TEAM_BEHAVIOUR_LABELS = Object.fromEntries(
  Object.entries(BEHAVIOUR_LABELS).map(([key, label]) => [
    key,
    `${label}（团队规则）`,
  ]),
) as Record<RuleBehaviour, string>;

/** What kind of action a rule covers, in words. Any other kind is left unsaid. */
const EFFECT_WORDS: Record<string, string> = {
  read: "读取",
  write: "修改",
  destructive: "删除",
  delegate: "转交工作",
};

/** "员工 报销助手"; nothing until the names arrive, so a Bot is never named by its id. */
function forBot(name: string): string | null {
  if (!name) return null;
  return name === GONE_BOT ? GONE_BOT : `员工 ${name}`;
}

/** A rule saved from a folder's card is on the id XiongBao gave that folder (`host-access/broker.ts`). */
const FOLDER_GRANT = "host-grant-";

/**
 * A folder rule's place by the folder's name, as Settings → Computer shows it: "in share". A grant
 * ends when XiongBao stops, so a rule on one that is gone says so rather than naming its id.
 */
function folderWords(
  grantId: string,
  grants: readonly HostFolderGrant[] | undefined,
): string {
  if (!grants) return "在一个文件夹中";
  const grant = grants.find((candidate) => candidate.id === grantId);
  return grant && !grant.revoked
    ? `在 ${grant.displayName} 中`
    : "在一个已不再共享的文件夹中";
}

/** Every folder shared from the person's computer, asked for only when a rule here is on one. */
function useFolders(needed: boolean) {
  return useQuery({
    ...hostAccessQueryOptions(),
    refetchInterval: false,
    enabled: needed,
  }).data?.grants;
}

/**
 * What a saved rule covers, in words: its title, and the rest of what it matches on one line.
 *
 * The action in its approval card's words is the title ("Click", "Any action on Gmail"); the rest of
 * what the rule matches is the line beneath, never clamped, since two rules for one action differ
 * only there. The title already names an app's rule's place.
 */
export function useRuleWords(rule: ApprovalRuleRow): {
  title: string;
  match: string;
  /** `match` without the place, for a row titled by the rule's whole name ({@link useRuleNames}). */
  beside: string;
} {
  const { title, place } = ruleTitle(rule);
  const botName = useBotNames();
  const folderRule = rule.scope.startsWith(FOLDER_GRANT);
  const folders = useFolders(folderRule);
  const effect = EFFECT_WORDS[rule.effect] ?? null;
  const where =
    rule.scope === "*" || place
      ? null
      : folderRule
        ? folderWords(rule.scope, folders)
        : `在 ${rule.scope} 上`;
  const who = [
    // A rule saved for one of several accounts at the app covers that account only.
    rule.account ? `账号 ${rule.account}` : null,
    rule.botId === "*"
      ? null
      : rule.botId.includes("*")
        ? `名字匹配 ${rule.botId} 的员工`
        : forBot(botName(rule.botId)),
  ];
  const line = (parts: (string | null)[]) => parts.filter(Boolean).join("，");
  return {
    title,
    match: line([effect, where, ...who]),
    beside: line([effect, ...who]),
  };
}

/** What names a rule, or an answer for one conversation: the action and the place. */
type Named = { toolRef: string; scope: string };

/**
 * One name for a saved rule, the same in the list of what was given, in the sentence after it is taken
 * back, and wherever another line says this rule still covers something.
 */
export function useRuleNames(rules: readonly Named[]): (rule: Named) => string {
  const folders = useFolders(
    rules.some((rule) => rule.scope.startsWith(FOLDER_GRANT)),
  );
  return (rule) =>
    rule.scope.startsWith(FOLDER_GRANT)
      ? `${ruleTitle(rule).title}（${folderWords(rule.scope, folders)}）`
      : ruleName(rule);
}

/**
 * 说清还剩哪几条授权在管同样的事；没有就是 null。清单里「撤销之前」和「撤销之后」、对话框上方那一行用的是同一句，
 * 规则的名字也和清单里那一行的一样，照着名字就找得到。
 */
export function useStillWords(
  lists: Pick<ApprovalInboxData, "rules" | "teamRules"> | undefined,
): (left: StillAllowed) => string | null {
  const botName = useBotNames();
  const ruleNameOf = useRuleNames([
    ...(lists?.rules ?? []),
    ...(lists?.teamRules ?? []),
  ]);
  const label = (rule: ApprovalRuleRow) => {
    const name = botName(rule.botId);
    const who =
      rule.botId === "*"
        ? "所有员工"
        : rule.botId.includes("*")
          ? "部分员工"
          : name
            ? `员工 ${name}`
            : "一位员工";
    return `「${ruleNameOf(rule)}」（${who}）`;
  };
  return (left) => {
    const rules = [
      ...left.rules.map(label),
      ...left.teamRules.map((rule) => `管理员的团队规则${label(rule)}`),
    ];
    const said = [
      rules.length === 0
        ? null
        : left.whole
          ? `${rules.join("、")}也允许同样的事，仍然有效`
          : `${rules.join("、")}允许的那部分仍然有效`,
      left.conversations > 0
        ? `你在 ${left.conversations} 段对话里单独允许过，在那里仍然有效`
        : null,
    ].filter(Boolean);
    return said.length ? `${said.join("；")}。` : null;
  };
}

/**
 * 版本（曾删掉，审批设置画在 inbox.tsx 里），中文化后留给第二阶段的员工详情和管理页接上。
 *
 * One saved rule, as a row: what it matches, and what a Bot does about it. A locked rule — a team
 * rule seen by a member, or a personal rule the team has switched off — states its behaviour and
 * offers nothing to change.
 */
export function RuleRow({
  rule,
  team,
  locked,
  disabled,
  onRevoke,
  onChange,
}: {
  rule: ApprovalRuleRow;
  team?: boolean;
  locked?: boolean;
  disabled: boolean;
  onRevoke: () => void;
  onChange: (behaviour: RuleBehaviour) => void;
}) {
  const labels = team ? TEAM_BEHAVIOUR_LABELS : BEHAVIOUR_LABELS;
  const { title, match } = useRuleWords(rule);
  return (
    <Item size="sm">
      <ItemMedia variant="icon">
        {locked ? <IconLock /> : <IconShieldCheck />}
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        {match ? (
          <ItemDescription className="line-clamp-none break-all">
            {match}
          </ItemDescription>
        ) : null}
        {locked ? <ItemDescription>已锁定</ItemDescription> : null}
      </ItemContent>
      <ItemActions>
        {locked ? (
          <span className="text-muted-foreground text-sm">
            {labels[rule.behaviour]}
          </span>
        ) : (
          <>
            <LabelSelect
              disabled={disabled}
              label={`「${title}」的处理方式`}
              labels={labels}
              onChange={onChange}
              value={rule.behaviour}
            />
            <Button
              disabled={disabled}
              onClick={onRevoke}
              size="sm"
              variant="outline"
            >
              移除
            </Button>
          </>
        )}
      </ItemActions>
    </Item>
  );
}

const EMPTY_RULE: ApprovalRuleInput = {
  botId: "*",
  toolRef: "",
  effect: "*",
  scope: "*",
  behaviour: "ask",
};

/**
 * An action class and a behaviour, added from a row that opens a dialog. `*` matches anything, so
 * `composio-gmail/*` is every Gmail tool and a target of `*.example.com` is every page on that site.
 */
export function RuleForm({
  label,
  save,
  botField = true,
  forBot,
  settingKey,
}: {
  label: string;
  /** The setting the dialog's save writes (`data-setting-key`), on the row that opens it. */
  settingKey?: string;
  /** The write that adds the rule. The dialog closes when it succeeds and shows why when it fails. */
  save: UseMutationResult<unknown, Error, ApprovalRuleInput>;
  /** Off where the rule applies to every Bot, so there is no Bot to name. */
  botField?: boolean;
  /** The Bot every rule from this form is for, already known from the page it is on. */
  forBot?: string;
}) {
  const blank = forBot ? { ...EMPTY_RULE, botId: forBot } : EMPTY_RULE;
  const [rule, setRule] = useState<ApprovalRuleInput>(blank);
  const [open, setOpen] = useState(false);
  const id = useId();
  // Closing without saving drops what was typed, so the dialog opens blank next time.
  const close = () => {
    setOpen(false);
    setRule(blank);
  };
  // Opening starts clean: the last attempt's failure belongs to the draft it was about.
  const show = () => {
    save.reset();
    setOpen(true);
  };
  const field = (key: keyof ApprovalRuleInput, title: string, hint: string) => (
    <Field>
      <FieldLabel htmlFor={`${id}-${key}`}>{title}</FieldLabel>
      <Input
        id={`${id}-${key}`}
        onChange={(event) => {
          // Read before the updater runs: React restores a controlled input's DOM value first.
          const value = event.target.value;
          setRule((prior) => ({ ...prior, [key]: value }));
        }}
        placeholder={hint}
        value={rule[key]}
      />
    </Field>
  );
  return (
    <>
      <Item
        data-setting-key={settingKey}
        render={<button onClick={show} type="button" />}
        size="sm"
      >
        <ItemMedia variant="icon">
          <IconPlus />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{label}</ItemTitle>
          <ItemDescription>
            一个工具或应用，以及员工用它之前要怎么做。
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <IconChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
      <Dialog onOpenChange={(next) => (next ? show() : close())} open={open}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              用 * 匹配任意内容。应用的工具以应用名开头，所以{" "}
              {TOOL_PATTERN_EXAMPLE} 表示所有 Gmail 工具。目标写 *.example.com
              表示这个网站的所有页面。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="mt-4">
            {/* The submit button is in the footer and reaches this form by id, so DialogBody stays a
                direct child of DialogContent and keeps scrolling. */}
            <form
              id={id}
              onSubmit={(event) => {
                event.preventDefault();
                // A failed save keeps the dialog and the draft, so the person can correct it.
                save.mutate(rule, { onSuccess: close });
              }}
            >
              <FieldGroup>
                {field(
                  "toolRef",
                  "工具或应用",
                  `${TOOL_PATTERN_EXAMPLE}, computer_click, host/*`,
                )}
                {field("effect", "动作类型", "*、write、read、delegate")}
                {field("scope", "目标", "*、某个网站、某个文件夹、某位员工")}
                {botField ? field("botId", "员工", "* 表示所有员工") : null}
                <Field>
                  <FieldLabel htmlFor={`${id}-behaviour`}>处理方式</FieldLabel>
                  <LabelSelect
                    id={`${id}-behaviour`}
                    labels={BEHAVIOUR_LABELS}
                    onChange={(behaviour) =>
                      setRule((prior) => ({ ...prior, behaviour }))
                    }
                    value={rule.behaviour}
                  />
                </Field>
              </FieldGroup>
            </form>
            {save.error ? (
              <p className="mt-4 text-destructive text-sm" role="alert">
                {save.error.message}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button onClick={close} size="sm" variant="outline">
              取消
            </Button>
            <Button
              disabled={save.isPending || !rule.toolRef.trim()}
              form={id}
              size="sm"
              type="submit"
            >
              {save.isPending ? "正在保存…" : "保存规则"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
