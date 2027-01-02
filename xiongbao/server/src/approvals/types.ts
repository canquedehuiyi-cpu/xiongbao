import { createHash } from "node:crypto";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  listAmount,
  listCutNote,
  textAmount,
  textCutNote,
} from "@xiongbao/shared/approval-shown";
import { approvalAmounts, approvalPhrase } from "@xiongbao/shared/tool-name";
import {
  type ApprovalContinuation,
  currentApprovalContext,
  outsideApprovalContext,
  withApprovalContext,
} from "@xiongbao/toolkit/continuation";
import type { ApprovalVia } from "../../../shared/approval-via";
import type { AuditEventInput, AuditInitiator } from "../audit";
import { shortName } from "../brand";
import { cutAtCodeUnits } from "../channels/text";
import { entryCardRefOf } from "../tasks/turn-cards";
import type { ContinuationReceipt } from "./continuation-protocol";

/**
 * `handled` answers a hand-off: the person did it themselves, so it is never executed for them.
 * `allow_conversation` allows this action now and for the rest of this conversation: the same tool,
 * the same Bot, the same target and account, in this conversation only (see `conversationGrant`).
 */
export type ApprovalDecision =
  | "allow_once"
  | "allow_conversation"
  | "allow_always"
  | "deny"
  | "handled";
export const APPROVAL_DECISIONS = [
  "allow_once",
  "allow_conversation",
  "allow_always",
  "deny",
  "handled",
] as const satisfies readonly ApprovalDecision[];
/** 本人在哪里决定的：`web` / `wechat` / `slack` / `teams`（`shared/approval-via.ts`，审批表 `decided_via`）。 */
export type { ApprovalVia };
/**
 * The kinds of action XiongBao recognises by name and asks about whatever the person's own switch
 * says (`safetyRequirement` in ./policy). An admin can close each kind further
 * (`ApprovalTeamSettings.actionKinds`).
 *
 * 本部署的审批底线不打开：删除、对外发送、分享、公开发布总是先问且只给
 * 「允许一次」，付款、改凭据、改安全设置交给本人。管理员的设置只能让它更严（交给本人），不能放宽。
 */
export type ActionKind =
  | "deleting"
  | "sending"
  | "sharing"
  | "publishing"
  | "payments"
  | "credentials"
  | "security_settings";
export const ACTION_KINDS = [
  "deleting",
  "sending",
  "sharing",
  "publishing",
  "payments",
  "credentials",
  "security_settings",
] as const satisfies readonly ActionKind[];
/**
 * What the admin lets members do about one kind of action. `open` (the default) leaves it to the
 * deployment's floor; `ask` asks every time, with Allow once and Deny only. `hand_off` leaves it to
 * the person to do themselves. A floor stricter than the setting wins (see `closedKind`).
 */
export type ActionKindPolicy = "open" | "ask" | "hand_off";
export const ACTION_KIND_POLICIES = [
  "open",
  "ask",
  "hand_off",
] as const satisfies readonly ActionKindPolicy[];
/**
 * What a matching custom rule does, in Dot's four behaviours: take action without asking; take
 * action only when the person explicitly asked for that exact action in this run's request; ask
 * before taking action; hand it off to the person.
 */
export type RuleBehaviour =
  | "allow"
  | "pre_approved"
  | "ask"
  | "hand_off"
  /**
   * SEC1 (spec §4.1): the tool is disabled. A matching `deny` refuses the action at the gate with no
   * request to approve, and is the strictest behaviour of all. The gate read it before the database
   * accepted it (0131), so a row carrying it is never misread as allow.
   */
  | "deny";
/** The behaviours a rule may be saved with. `deny` (disable the tool) is accepted from 0131. */
export const RULE_BEHAVIOURS = [
  "allow",
  "pre_approved",
  "ask",
  "hand_off",
  "deny",
] as const satisfies readonly RuleBehaviour[];
/** The behaviours that only ever make the gate stricter: kept when custom rules are off (D6). */
export const TIGHTENING_BEHAVIOURS = [
  "ask",
  "hand_off",
  "deny",
] as const satisfies readonly RuleBehaviour[];
/** Commands on the person's own computer. */
export type HostCommandPolicy = "ask" | "allow" | "never";
/** Why the gate settled an action the way it did; stored on the request and in the audit row. */
export type ApprovalPolicyOutcome = {
  behaviour: "allow" | "ask" | "hand_off" | "deny";
  /** Which layer decided: a built-in safety requirement, a rule, auto-review, or the default. */
  source:
    | "safety"
    | "team_rule"
    /** A rule the Bot's owner saved, applied to another person using that Bot (SEC1 D9). */
    | "owner_rule"
    | "personal_rule"
    /** The deterministic dangerous-command floor (SEC1 §4.3). */
    | "dangerous_command"
    /** The sensitive-path floor (SEC1 §4.4). */
    | "sensitive_path"
    /** The team's host-command cap, applied to a command on a paired machine (SEC1 D5). */
    | "host_command_cap"
    /** A local app's tool the device does not list as read-only (device MCP bridge §4.4). */
    | "app_tool"
    // --- app discovery (sub-project 3) ---
    /** Enabling a discovered local app: always asked. */
    | "app_enable"
    // --- end app discovery ---
    // --- desktop control (sub-project 2) ---
    /** 标题含敏感词的桌面窗口，读之前要问（设备端桌面查看 §4.2）。 */
    | "desktop_window"
    /**
     * 桌面会话（第 2 期）：没有会话时写动作先问开会话，只给「允许一次」；会话进行中，
     * 「改动前先问」这一默认不再逐个问。
     */
    | "desktop_session"
    /** 桌面写动作的逐次审批（第 2 期，Task 17）：只给「允许一次」。 */
    | "desktop_action"
    // --- end desktop control ---
    /**
     * 删除、归档，或应用标为破坏性的工具：总是先问，且只能「允许一次」（见 `offersStandingRule`）。
     */
    | "destructive_tool"
    /**
     * 应用工具要把内容发给别人（发信、回复、发帖等）：总是先问，且只能「允许一次」
     * （见 `offersStandingRule`）。
     */
    | "outbound_send"
    /**
     * 应用工具把内容分享给别人，或改变谁能访问（共享链接、权限、协作者）：总是先问，且只能
     * 「允许一次」（见 `offersStandingRule`）。
     */
    | "share_access"
    /** 应用工具公开发布（发帖、转发、开直播、发版本）：总是先问，且只能「允许一次」。 */
    | "publish_post"
    | "auto_review"
    | "default"
    /** The person already declined this action, or an equivalent, earlier in this conversation. */
    | "person_declined"
    /** The person allowed this action for the rest of this conversation (`conversationGrant`). */
    | "conversation"
    /**
     * A task started from a check-in item: every change it makes asks first, whatever the person's
     * "Ask before making changes" says (tasks/turn.ts). Kept apart from `default` so turning that
     * switch off, or saving an allow rule, never withdraws what a task is waiting on.
     */
    | "task"
    /**
     * One of an external employee's own five rules asked (agents/acp/permissions.ts): answerable
     * once, or for the rest of the conversation.
     */
    | "acp_rule";
  reason: string;
  ruleId?: string;
  /** The kind of action XiongBao recognised this as, where it is one (see `ActionKind`). */
  kind?: ActionKind;
  /**
   * Asks every time, whatever is answered: the admin closed this kind to standing answers, or a floor
   * asks after every rule. The card offers Allow once and Deny only (`offersStandingRule`).
   */
  closed?: true;
  /**
   * 桌面写动作（终审第 4 轮）：这张卡的理由里写明了的设备端理由（设备这次回的 `deviceReason`，以及
   * 上一次批准后设备仍发现的 `rememberedReasons`），原文逐条。随请求一起保存（`approval_requests.action`
   * 里的 policy），不进摘要也不进 equivalence。批准后发给设备的 `approvedReason` 只取自所批准请求的这一项：
   * 续跑（`resume`）和运行内重放（gate 的 approved 加 consume）都一样，从不读服务器内存。
   */
  deviceReasons?: string[];
  /**
   * 桌面写动作（2026-12-25）：这张卡是在会话进行中弹的，并且写明了「确认前操作停了，点允许就重新开始」。
   * 随请求保存，不进摘要。只有带着它的批准，才能在会话已停止或到时间后重新开一个会话（`desktop-write.ts`）。
   */
  reopensSession?: true;
  review?: {
    verdict: "proceed" | "needs_approval" | "hand_off";
    preApproved: boolean;
    reason: string;
    /** The reviewer's safety classification; any value but `none` hands the action off. */
    safety?: "none" | "credentials" | "security_settings" | "payments";
    failedClosed?: boolean;
  };
};
export {
  type ApprovalContinuation,
  currentApprovalContext,
  outsideApprovalContext,
  withApprovalContext,
};

/**
 * What the action will actually run or touch, as the call site holds it rather than as the model
 * phrased its arguments: the command a shell call runs, the path a file call names, and whether the
 * command goes to a paired machine (a runner) rather than this deployment's container.
 *
 * Read by the deterministic floors (SEC1 §4.3, §4.4, D5) only. It is not part of the action's
 * identity or digest and is not saved with a request: the floors are asked again from the call site
 * whenever the gate is.
 */
export type ApprovalSubject = {
  command?: string;
  path?: string;
  runner?: boolean;
  /**
   * A local app's tool on a paired machine (device MCP bridge): whether the device's own tool list,
   * fetched by the gateway, says it is read-only and not destructive. Never from the model's
   * arguments; absent means unknown, which is not read-only.
   */
  appTool?: {
    readOnly: boolean;
    /** The app says read-only, but its owner has not trusted the app's claims (migration 0012). */
    untrustedReadOnly?: boolean;
  };
  /**
   * 这次调用经插件仓库的调用路径而来（MCP、Composio 授予的工具），由那里设置。删除类底线据此
   * 认定它是应用工具：服务器 id 由管理员起名，可以叫 `host` 或 `memory`，不能靠 ref 前缀判断。
   */
  connector?: true;
  /**
   * 这次电脑调用要按的键（`computer_key` 的键；`computer_type` 带 `submit` 时是 Enter），由网关从
   * 调用处给出。键盘发送底线据此判断是不是把写好的东西发了出去（见 ./policy 的 `pressesSend`）。
   */
  key?: string;
  // --- desktop control (sub-project 2) ---
  /**
   * 要读的桌面窗口（设备端桌面查看第 1 期）：网关从窗口列表里拿到的标题，以及它命中的敏感词。
   * 只来自调用处，从不来自模型的参数；读窗口时缺了它，按「没能确认标题」处理，要审批。
   */
  desktop?: { title: string; sensitiveWord?: string };
  /** 桌面写动作（第 2 期），只来自网关。session 为服务器所知的会话状态，从不来自模型参数。 */
  desktopWrite?: {
    session: "active" | "none";
    /**
     * 设备端说得出会话是怎么停的、停了多久（0.2.28 之后的版本）。只在会话进行中时出现，决定卡片上要不要写
     * 「点允许会重新开始」；不进摘要。
     */
    tellsEnd?: true;
    action: DesktopWriteAction;
    title?: string;
    process?: string;
    /** null：没能确认要操作的控件。 */
    control?: { type: string; name: string } | null;
    keys?: string;
    /** 截图上的位置（`x,y`，拖动是 `x,y → x,y`）：进记录，也用来分开不同位置的设备理由。 */
    at?: string;
    newlineInSingleLine?: boolean;
    /** 输入的目标控件不是文本类 role（`DESKTOP_TEXT_ROLES`），由网关按控件缓存判断。 */
    notTextTarget?: boolean;
    /** 要输入的文字含控制字符或特殊换行（`desktopTextNeedsApproval`）；服务器不留文字，只留这个结论。 */
    controlCharacters?: boolean;
    /** 设备端核对后回 `needs_approval` 给出的理由：服务器按它再问一次。 */
    deviceReason?: string;
    /**
     * 已批准的写被设备端再问（终审 I1，第 2 轮）：这张卡是「批准后再问」，有自己的审批身份
     * （设备理由进 target），不会被第一张卡的批准或其续跑放行。只在这种再问时出现。
     */
    reask?: true;
    /**
     * 上一次同一个写动作批准后设备端仍然发现的情况（终审第 3 轮）：本副本短期记住，并进这次的第一张卡；
     * 只在 subject 里，不进摘要，这张卡按它自己的正常审批身份走。
     */
    rememberedReasons?: string[];
  };
  // --- end desktop control ---
};
// --- desktop control (sub-project 2) ---
/** 桌面写动作（第 2 期）。 */
export type DesktopWriteAction =
  | "click"
  | "type"
  | "key"
  | "focus"
  | "launch"
  | "clipboard_read"
  | "clipboard_write"
  // 按截图上的位置点击、滚动、拖动（2026-12-22）。
  | "click_at"
  | "scroll"
  | "drag";
// --- end desktop control ---
/**
 * One Bot handing work to another, as a rule names it (`rule-vocabulary.ts`).
 *
 * HERE RATHER THAN IN THE TWO PLACES THAT READ IT, because ./policy decides the default for it and
 * must not import the code that reads the rows (§ delegation-freed), which imports ./policy.
 */
export const DELEGATE_EFFECT = "delegate";
export type ApprovalCandidate = {
  actorId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  args: unknown;
  target?: unknown;
  /**
   * What the card shows in place of `args`, where those are not for reading: a private-share check's
   * name the content by a digest and its first line, and this is the whole of it and who it goes to.
   * Saved with the request and, as `display`, never part of the action.
   */
  shown?: unknown;
  /**
   * What the card shows besides the action and is not part of it: saved with the request, never in
   * its digest or its equivalence. A local app tool's description lives here, because the device
   * reports it afresh each time (or not at all while it is away), and an approved call must still
   * be the same action when it runs. So does what the person calls the computer it is for
   * (`computerCalled`), when it is one of their own: which computer that is, is part of the action.
   */
  display?: { description?: string; computer?: string };
  subject?: ApprovalSubject;
  /**
   * 应用把这个工具标为会删除或覆盖内容：MCP 的 `destructiveHint`，或 Composio 的破坏性标签，在列出
   * 应用时记进 `mcp_tools.destructive`。不管工具叫什么，都按删除处理，总是先问（见 ./policy 的
   * `destructiveFloor`）。这是工具本身的事实，不是这次调用的，所以不进动作摘要。
   */
  destructive?: true;
  continuation?: ApprovalContinuation;
  /**
   * A reviewed read of the person's own app: a tool on an app they connected with their own account,
   * named on a reviewed read list (`reviewedRead` in plugins/catalogue.ts). Chat goes on judging a
   * call by `effect`; in a task's conversation this is the one kind of call that runs without asking.
   * Not part of what the person approves, so not in the action's digest.
   */
  ownConnectionRead?: true;
  /**
   * The row the trail records for this action if the person denies it, built by the code that would
   * have carried it out, so a denial reads like that surface's other refusals and lands in the
   * Blocked view. Written once, with the decision, in the transaction that saves it. Not part of what
   * the person approves, so not in the action's digest.
   */
  declined?: AuditEventInput;
  /**
   * Nobody in this conversation asked for this action: it arrived from a routine, a scheduled wake,
   * or another Bot's hop, rather than from a person in the conversation looking at what comes back.
   *
   * A fact about the run, not about the action — the same delegation is the same delegation whoever
   * started it — so it is not part of the digest, exactly as `destructive` and `ownConnectionRead`
   * are not. What it changes is only the default: handing work on with nobody watching waits, see
   * `decideAction` in ./policy.
   */
  unattended?: true;
  /**
   * 调用进的是这个人在该应用上的哪一个账号（按本人认得的地址），只在他有不止一个账号时才有。
   * 它是「两个动作是不是同一个动作」的一部分：对一个邮箱的调用，永远不会被关于另一个邮箱的
   * 批准、拒绝或保存的规则回答。
   */
  account?: string;
  /**
   * 同一个账号的稳定绑定：vendor 报的地址，没报时是账号那一行的 id（`row:<id>`）。`account` 是给人和
   * 模型看的名字，没有地址的账号按位置叫「账号 2」，断开前面一个后会变成「账号 1」；保存的规则与「在这段
   * 对话里都允许」绑定的是它，所以不会漂到另一个账号上。没给时用 `account`（见 {@link accountBindingOf}）。
   */
  accountBinding?: string;
  /**
   * The paired computer the call goes to (`registered_devices.device_id`), in device mode, where the
   * next call of the same coworker can go to another of the person's computers. Part of the action,
   * so an approval for one computer is not carried out on another; an approval kept before computers
   * were named has none, and is asked about again rather than guessed at.
   *
   * Beside the target, not in it: what a "no" covers (`equivalenceOf`), which rules and floors apply
   * and which standing answer covers a call are not about the computer.
   */
  machine?: string;
};

/** 一个动作的账号按什么绑定：稳定绑定，没有时是它的名字；不点名账号时为 undefined。 */
export function accountBindingOf(candidate: {
  account?: string;
  accountBinding?: string;
}): string | undefined {
  return candidate.accountBinding || candidate.account || undefined;
}

export type ApprovalAction = ApprovalCandidate & {
  runId: string;
  threadId: string;
  toolCallId: string;
  actionDigest: string;
  /** Set by the gate. Absent on a request opened by older code, which may still auto-approve. */
  policy?: ApprovalPolicyOutcome;
  /**
   * The same action with its volatile parts removed (snapshot ids, element refs), so a retry of a
   * declined or still-pending action is recognised as the same thing.
   */
  equivalence?: string;
  /** How many times the person had spoken in the conversation when this was asked. */
  userTurns?: number;
};
export type ApprovalRecord = {
  id: string;
  ownerUserId: string;
  action: ApprovalAction;
  status: "pending" | "approved" | "denied" | "consumed" | "completed";
  decision: ApprovalDecision | null;
  result: { content: string; error?: string } | null;
  createdAt: Date;
  decidedAt: Date | null;
  /**
   * 本人在哪里决定的（迁移 0229）。还在等、规则放行、0229 之前决定的为 null；没读这一列的旧代码、测试里的
   * 假记录没有它。
   */
  decidedVia?: ApprovalVia | null;
  consumedAt: Date | null;
  completedAt: Date | null;
};
/**
 * An action class and what happens to it. `botId`, `toolRef`, `effect` and `scope` (the target) are
 * exact values or globs where `*` matches anything, so `mcp/gmail/*` names every Gmail tool.
 */
export type ApprovalRule = {
  id: string;
  ownerUserId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
  /** 规则只针对的那一个账号；NULL 是「这个应用，不论哪个账号」，能放行什么见 `ruleMatches`。 */
  account?: string | null;
  /**
   * The kind of action the rule was saved from, by "Always allow here" on that kind's card, or null.
   * An allow reaches an action of a kind only when it was saved from that kind (see `reachesKind`).
   */
  kind?: ActionKind | null;
  revokedAt: Date | null;
  createdAt: Date;
};
/**
 * "Allow for this conversation": one action (Bot, tool, target, account), in one conversation, for
 * one person. It ends when the person turns it off or deletes the conversation, and reaches no other
 * conversation, Bot or tool.
 */
export type ApprovalConversationGrant = {
  id: string;
  ownerUserId: string;
  threadId: string;
  /** The request it was given on. */
  approvalId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  /** 卡片点名的账号的稳定绑定（{@link accountBindingOf}）；不点名账号的动作为 null。 */
  account: string | null;
  kind: ActionKind | null;
  createdAt: Date;
};
export type ApprovalTeamRule = Omit<ApprovalRule, "ownerUserId" | "kind"> & {
  createdBy: string | null;
};
export type ApprovalRuleInput = {
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
/**
 * Where saved rules came from, when they were not typed into the form: a sentence in plain English
 * that the deployment's model wrote them from, and the admin then saved. The boundary's own shape
 * (`PolicyAuthoring` in computer/policy-store.ts).
 */
export type ApprovalRuleAuthoring = { source: "english"; text: string };
export type ApprovalPreferences = {
  enabled: boolean;
  autoReview: boolean;
  hostCommands: HostCommandPolicy;
};
export type ApprovalTeamSettings = {
  enforceAutoReview: boolean;
  customRulesEnabled: boolean;
  hostCommandsCap: HostCommandPolicy;
  /** Every Bot asks before a dangerous command, whatever its own switch says (SEC1 D10). */
  enforceDangerousCommands: boolean;
  /** The kinds the admin closed. A kind not named is `open`. */
  actionKinds: Partial<Record<ActionKind, ActionKindPolicy>>;
  /**
   * The words that make clicking a control on a paired computer ask every time, normalised by the
   * store. Null, or absent where there is no team (the personal edition), is the default list
   * (`desktopActionWordsOf` in shared/desktop-control.ts).
   */
  desktopActionWords?: string[] | null;
};
/** The three modes a Bot's tool can be set to on its permissions page (SEC1 §4.5). */
export type EmployeeToolMode = "direct" | "ask" | "disabled";
/** Each mode is one rule behaviour: 直接 is allow, 询问 is ask, 禁用 is deny. */
export const EMPLOYEE_TOOL_BEHAVIOUR: Record<EmployeeToolMode, RuleBehaviour> =
  {
    direct: "allow",
    ask: "ask",
    disabled: "deny",
  };
/** A floor's switch on one Bot: off, or ask before acting. */
export type SecurityFloorMode = "off" | "ask";
/**
 * One Bot's own security floors (SEC1 §4.1 B1), set by its owner. Absent means every default: both
 * floors ask, no extra paths, every default path in force.
 */
export type EmployeeSecuritySettings = {
  dangerousCommands: SecurityFloorMode;
  sensitivePaths: SecurityFloorMode;
  /** Paths the owner added beside the defaults, in the same glob form. */
  extraSensitivePaths: string[];
  /** Default paths the owner switched off. A default can be switched off, never removed (D8). */
  disabledDefaultPaths: string[];
};
export const DEFAULT_EMPLOYEE_SECURITY: EmployeeSecuritySettings = {
  dangerousCommands: "ask",
  sensitivePaths: "ask",
  extraSensitivePaths: [],
  disabledDefaultPaths: [],
};
/**
 * What a Bot's owner has said about it, read in the owner's own frame: who the owner is (`null` for
 * nobody: a catalogue Bot or a team Bot whose profile names no person), the owner's saved rules, and
 * the Bot's security floors.
 */
export type EmployeePolicy = {
  ownerUserId: string | null;
  rules: ApprovalRule[];
  security: EmployeeSecuritySettings;
};
/**
 * A save of the admin's guidance for auto-review: the words, or null to remove them, and the
 * independent reading of the words the admin saw before saving (./reviewer-guidance.ts).
 */
export type ReviewerGuidanceChange = {
  text: string | null;
  /** The admin's email, as the trail's other admin rows name them. */
  actor?: string;
  reading?: { summary: string | null; explanation: string };
};
/** Rules, preferences and team settings. Optional on the store so older fakes keep working. */
export type ApprovalPolicyStore = {
  preferences(ownerUserId: string): Promise<ApprovalPreferences>;
  setPreferences(
    ownerUserId: string,
    input: Partial<ApprovalPreferences>,
  ): Promise<ApprovalPreferences>;
  teamSettings(): Promise<ApprovalTeamSettings>;
  setTeamSettings(
    by: string,
    input: Partial<ApprovalTeamSettings>,
  ): Promise<ApprovalTeamSettings>;
  teamRules(): Promise<ApprovalTeamRule[]>;
  createRule(
    ownerUserId: string,
    input: ApprovalRuleInput,
  ): Promise<ApprovalRule>;
  createTeamRule(
    by: string,
    input: ApprovalRuleInput,
  ): Promise<ApprovalTeamRule>;
  /** Owner-scoped: another person's rule id is not found. */
  updateRule(
    ownerUserId: string,
    id: string,
    input: Partial<ApprovalRuleInput>,
  ): Promise<ApprovalRule>;
  updateTeamRule(
    by: string,
    id: string,
    input: Partial<ApprovalRuleInput>,
  ): Promise<ApprovalTeamRule>;
  revokeTeamRule(by: string, id: string): Promise<void>;
  /**
   * Several team rules saved as one change, as a description in English writes them: all or none,
   * with one row on the trail naming who saved them, the team rules before and after, and the
   * sentence they were written from. Optional so older fakes keep working.
   */
  createTeamRules?(
    by: string,
    input: readonly ApprovalRuleInput[],
    authoring?: ApprovalRuleAuthoring,
  ): Promise<ApprovalTeamRule[]>;
  /**
   * The newest requests across every person, for replaying candidate rules over what people were
   * asked and what they answered. Admin reads only. Optional so older fakes keep working.
   */
  recentRequests?(limit: number): Promise<ApprovalRecord[]>;
  /**
   * The admin's guidance for auto-review, or null for none. Read by the gate for every review and by
   * the admin's screen; never part of what members read. Optional so older fakes keep working.
   */
  reviewerGuidance?(): Promise<string | null>;
  /**
   * Save the admin's guidance, or remove it with `text: null`, with one `approval.guidance_changed`
   * row naming who, the guidance before and after, and how it was read when it was saved.
   */
  setReviewerGuidance?(
    by: string,
    change: ReviewerGuidanceChange,
  ): Promise<string | null>;
  /** The newest request in this conversation for an equivalent action, other than this call. */
  findEquivalent(input: {
    ownerUserId: string;
    threadId: string;
    equivalence: string;
    excludeToolCallId: string;
  }): Promise<ApprovalRecord | undefined>;
  /**
   * Close this person's pending requests that `match` selects without executing them: the waiting
   * conversation is resumed with `reason` as the result, and each is audited.
   *
   * `resume: false` closes them and carries nothing on, for a run that has already ended and been
   * answered another way: a subagent's, which handed its action back to the Bot that started it.
   */
  withdrawPending(
    ownerUserId: string,
    reason: string,
    match: (action: ApprovalAction) => boolean,
    options?: { resume?: boolean },
  ): Promise<string[]>;
  /**
   * The owner's side of one Bot (SEC1 D9): its owner, the owner's rules and its security floors,
   * read in the owner's frame whoever asks. Optional so older fakes keep working; absent, no owner
   * rule applies and the floors are their defaults.
   */
  employee?(botId: string): Promise<EmployeePolicy>;
  /** Whether the current frame can see this Bot at all (its own, a team Bot it may use, the catalogue). */
  botVisible?(botId: string): Promise<boolean>;
  /** The owner changes one of their Bots' floors, in their own frame. Another person's Bot is refused. */
  setEmployeeSecurity?(
    by: string,
    botId: string,
    input: Partial<EmployeeSecuritySettings>,
  ): Promise<EmployeeSecuritySettings>;
  /**
   * The person's "Allow for this conversation" answers still in force in this conversation: not
   * turned off, and the conversation not deleted. Optional so older fakes keep working.
   */
  conversationGrants?(
    ownerUserId: string,
    threadId: string,
  ): Promise<ApprovalConversationGrant[]>;
  /** Every one of this person's conversation answers still in force, for the inbox. */
  allConversationGrants?(
    ownerUserId: string,
  ): Promise<ApprovalConversationGrant[]>;
  /** Turn one off. Owner-scoped: another person's id is not found. Audited. */
  revokeConversationGrant?(ownerUserId: string, id: string): Promise<void>;
  /** One audit row per settled action, so every verdict can be read back. */
  recordDecision(input: {
    ownerUserId: string;
    botId: string;
    toolRef: string;
    effect: string;
    scope: string;
    outcome: ApprovalPolicyOutcome;
    initiator?: AuditInitiator;
    /** What the action was aimed at, so the row can name the file or page it was about. */
    target?: unknown;
    /**
     * The call this verdict is about, where it came from a conversation. A request the gate opens
     * for the same call carries the same two ids, so a replay counts the verdict and its request as
     * the one action they are (approvals/rule-backtest.ts).
     */
    call?: { runId: string; toolCallId: string };
  }): Promise<void>;
};
export type ApprovalPermit = {
  replay?: unknown;
  complete(result: unknown): Promise<void>;
  /**
   * 所批准的请求自己保存的设备端理由（`policy.deviceReasons`，终审第 4 轮）：运行内重放拿到 permit 时，
   * 桌面写动作只从这里取 `approvedReason`。没有就不发。
   */
  deviceReasons?: string[];
  /** 所批准的请求是什么时候批准的：桌面写动作据此不接受断线前或太久以前的批准。 */
  decidedAt?: Date;
};
export type ApprovalGate = (
  candidate: ApprovalCandidate,
) => Promise<ApprovalPermit | undefined>;
export type ApprovalStore = {
  getRecoveryContext?(
    ownerUserId: string,
    id: string,
  ): Promise<ApprovalRecoveryContext>;
  enabled(ownerUserId: string): Promise<boolean>;
  setEnabled(ownerUserId: string, enabled: boolean): Promise<void>;
  open(action: ApprovalAction): Promise<ApprovalRecord>;
  get(ownerUserId: string, id: string): Promise<ApprovalRecord>;
  list(ownerUserId: string): Promise<ApprovalRecord[]>;
  /** `via`：本人在哪里决定的，记进 `decided_via`。 */
  decide(
    ownerUserId: string,
    id: string,
    decision: ApprovalDecision,
    via: ApprovalVia,
  ): Promise<ApprovalRecord>;
  /** Atomically claim only approved rows whose result is SQL NULL; settled results revoke execution eligibility. */
  consume(ownerUserId: string, id: string, digest: string): Promise<boolean>;
  /** An external employee's permission: its answer was written to the computer (`consumedAt`). */
  answerSent?(owner: string, id: string): Promise<void>;
  saveResult(
    ownerUserId: string,
    id: string,
    result: { content: string; error?: string },
  ): Promise<boolean>;
  finish(ownerUserId: string, id: string): Promise<void>;
  rules(ownerUserId: string): Promise<ApprovalRule[]>;
  revoke(ownerUserId: string, id: string): Promise<void>;
  /**
   * Whether this thread is the conversation of a task the person started from a check-in item,
   * where every change asks first. Absent where there are no tasks.
   */
  asksEveryChange?(ownerUserId: string, threadId: string): Promise<boolean>;
  /**
   * 这段对话里的这几步（工具调用 id），问过本人的，各自该怎么答（`answer.ts`）；还没定的为 null，没问过的不在里面。
   */
  stepAnswers?(
    ownerUserId: string,
    threadId: string,
    calls: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>>;
  policy?: ApprovalPolicyStore;
};
/** Whether an approval may be answered with "Always allow here". Shared with the browser. */
export { offersStandingRule } from "@xiongbao/shared/standing-rule";
export class ApprovalRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalRefusedError";
  }
}
/** Why an approval or an answer was refused, where the reason is written for the person (some are English notes for a log). */
export const refusalForPerson = (error: unknown): string | undefined =>
  error instanceof ApprovalRefusedError &&
  /[\u4e00-\u9fff]/u.test(error.message)
    ? error.message
    : undefined;

/**
 * The policy wants to ask, and the call arrived with no conversation to ask in.
 *
 * A browser sends a Bot's look at a page (a navigation, a snapshot) straight to the computer; only its
 * changes travel through the approval route that carries the conversation. A rule can still ask about
 * a look. Marked apart from other refusals so the computer routes can say so, and the browser can send
 * the same call again through that route, where the person is asked, instead of handing the Bot a
 * refusal it can only apologise for.
 */
export class ApprovalNeedsConversationError extends ApprovalRefusedError {
  constructor() {
    super(
      "This action needs your approval, but it was not started from a conversation that can ask you. Nothing was done. Ask for it in a chat with this Bot, or change your rules in Settings → Approvals.",
    );
    this.name = "ApprovalNeedsConversationError";
  }
}
/**
 * This same call was answered already: it was denied, it failed, or its approval was used or
 * revoked. What it got then is what it gets now. Nothing new was turned away, so the code that asked
 * the gate records nothing new for it.
 */
export class ApprovalAlreadyAnsweredError extends ApprovalRefusedError {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalAlreadyAnsweredError";
  }
}
/**
 * The approval exists and is not this person's to answer: an external employee's permission request
 * is answered by the person who hired it, and nobody else (a group's other members, its owner).
 */
export class ApprovalForbiddenError extends Error {
  constructor(message = "只有招聘这位外部员工的人能批它的许可。") {
    super(message);
    this.name = "ApprovalForbiddenError";
  }
}
/**
 * An external employee's permission request (`acp/<kind>`, agents/acp/permissions.ts). It is answered
 * to the agent on the hirer's computer by the permission bridge, never carried out or continued by
 * the approval resume loop.
 */
export function isAcpAction(action: { toolRef: string }): boolean {
  return action.toolRef.startsWith("acp/");
}
export class ApprovalNotFoundError extends Error {
  constructor() {
    super("This approval could not be found.");
    this.name = "ApprovalNotFoundError";
  }
}
/**
 * The file or page an action was aimed at, for its approval rows on the trail: without it a decision
 * names a tool and a folder, and nobody can tell which of the actions beside it it was about.
 */
export function targetSubject(target: unknown): {
  file?: string;
  page?: string;
  command?: string;
  folder?: string;
} {
  if (!target || typeof target !== "object") return {};
  const { filePath, pageUrl, grantId, displayName, relativePath, command } =
    target as {
      filePath?: unknown;
      pageUrl?: unknown;
      grantId?: unknown;
      displayName?: unknown;
      relativePath?: unknown;
      command?: unknown;
    };
  /*
   * A folder on the person's computer (`host-access/broker.ts`): the file in it, the command, and
   * the folder by its name. Without them the row named only its scope, the grant's id, and Activity
   * read "Save a file  host-grant-15407-1794112361547002000".
   */
  const folder = typeof grantId === "string";
  return {
    ...(typeof filePath === "string" && filePath ? { file: filePath } : {}),
    ...(folder &&
    typeof relativePath === "string" &&
    relativePath &&
    relativePath !== "."
      ? { file: relativePath }
      : {}),
    ...(typeof pageUrl === "string" && pageUrl ? { page: pageUrl } : {}),
    ...(folder && typeof command === "string" && command ? { command } : {}),
    ...(folder && typeof displayName === "string" && displayName
      ? { folder: displayName }
      : {}),
  };
}
export function parseApprovalResult(value: unknown): {
  content: string;
  error?: string;
} {
  if (typeof value === "string") return { content: value };
  if (
    value &&
    typeof value === "object" &&
    "content" in value &&
    typeof value.content === "string"
  ) {
    if (
      "error" in value &&
      value.error !== undefined &&
      typeof value.error !== "string"
    )
      throw new ApprovalRefusedError("The saved tool error is invalid.");
    return {
      content: value.content,
      ...("error" in value && typeof value.error === "string"
        ? { error: value.error }
        : {}),
    };
  }
  throw new ApprovalRefusedError("The saved tool result is invalid.");
}
export function parseApprovalContinuation(
  value: unknown,
): ApprovalContinuation {
  if (!value || typeof value !== "object")
    throw new ApprovalRefusedError(
      "The interrupted conversation is unavailable.",
    );
  const input = value as Partial<ApprovalContinuation>;
  if (
    typeof input.toolCallId !== "string" ||
    !input.toolCallId ||
    typeof input.toolName !== "string" ||
    !input.toolName
  )
    throw new ApprovalRefusedError(
      "The interrupted tool identity is unavailable.",
    );
  const parsed = RunAgentInputSchema.safeParse({ ...input, tools: [] });
  if (!parsed.success)
    throw new ApprovalRefusedError("The interrupted conversation is invalid.");
  return {
    runId: parsed.data.runId,
    threadId: parsed.data.threadId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    args: input.args,
    messages: parsed.data.messages,
    state: parsed.data.state,
    context: parsed.data.context,
    forwardedProps: parsed.data.forwardedProps,
    ...(input.initiator ? { initiator: input.initiator } : {}),
    ...(typeof input.cardRef === "string" && input.cardRef
      ? { cardRef: input.cardRef }
      : {}),
  };
}
/** The tool that calls a local app's MCP tool on a paired machine (device MCP bridge). */
const APP_CALL_TOOL = "computer_app_call";
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
    .join(",")}}`;
}
export function approvalAction(candidate: ApprovalCandidate): ApprovalAction {
  const continuation = candidate.continuation ?? currentApprovalContext();
  if (
    !continuation?.runId ||
    !continuation.threadId ||
    !continuation.toolCallId
  )
    throw new ApprovalNeedsConversationError();
  if (
    ![
      candidate.actorId,
      candidate.botId,
      candidate.toolRef,
      candidate.effect,
      candidate.scope,
    ].every((value) => typeof value === "string" && value.trim())
  )
    throw new ApprovalRefusedError("The action identity is incomplete.");
  // The call site's own view of the action is for the floors, never part of what is saved.
  const { subject: _subject, ...identity } = candidate;
  const actionDigest = createHash("sha256")
    .update(
      canonical({
        actorId: candidate.actorId,
        botId: candidate.botId,
        toolRef: candidate.toolRef,
        /*
         * A local app's tool is read or write by what its device lists at the moment (device MCP
         * bridge §3.4): unknown while the device is away or its list is older than five minutes,
         * known again once it is back. The action approved is which tool of which app with which
         * arguments, so its effect is not part of what it is; otherwise an approval asked while the
         * device was away could never run once it returned.
         */
        effect:
          candidate.toolRef === APP_CALL_TOOL
            ? APP_CALL_TOOL
            : candidate.effect,
        scope: candidate.scope,
        args: candidate.args,
        target: candidate.target,
        // 只在有账号时才加，所以账号出现之前打开的请求摘要不变。
        ...(candidate.account ? { account: candidate.account } : {}),
        ...(candidate.machine ? { machine: candidate.machine } : {}),
      }),
    )
    .digest("hex");
  /*
   * The card the asking turn works for, read while that turn is in flight here (`beginTurn`), when its
   * key is not the run id: the request's carry-on and its park go to that card (审计 F04).
   */
  const cardRef = continuation.cardRef ?? entryCardRefOf(continuation.runId);
  return {
    ...identity,
    continuation: cardRef ? { ...continuation, cardRef } : continuation,
    runId: continuation.runId,
    threadId: continuation.threadId,
    toolCallId: continuation.toolCallId,
    actionDigest,
  };
}

/** One piece of a shell word: a double-quoted run (escapes kept inside), a single-quoted run, or bare text. */
const DOUBLE_QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"`;
const SINGLE_QUOTED = String.raw`'[^'\n]*'`;
const BARE = String.raw`(?:[^\s;&|<>()\`'"\\]|\\.)+`;

/**
 * A secret value in a command, read as the shell reads one word: quoted and bare pieces side by side
 * (`hunter"two"`, `"hunter\"two"`, `hun\ ter`) are one value, and it ends at a space or a shell
 * operator, so `-phunter2&&rm -rf ./reports` keeps the `&&rm ...`. A quote that is never closed takes
 * the bare text after it.
 */
const secretWord = (double: string, single: string) =>
  String.raw`((?:${double}|${single}|${BARE})+|["'](?:[^\s;&|<>()\`'"\\]|\\.)*)`;
const SECRET = secretWord(DOUBLE_QUOTED, SINGLE_QUOTED);
/**
 * The same in a text that is only the start of a longer one, where a quote may close after the cut: a
 * quote still open there runs up to it. Read as never closed it would end at its first space, and the
 * rest of a password of several words would stay in sight.
 */
const SECRET_TO_CUT = secretWord(
  String.raw`"(?:[^"\\\n]|\\.)*(?:"|\\?$)`,
  String.raw`'[^'\n]*(?:'|$)`,
);

const ONE_QUOTED = new RegExp(`^(?:${DOUBLE_QUOTED}|${SINGLE_QUOTED})$`);

/**
 * The secret's replacement. A value that is one quoted run keeps its quotes, so the command still reads
 * as it was written; any other is replaced whole, so no piece of it is left behind.
 */
function masked(
  match: string,
  before: string,
  value: string,
  outer = "",
): string {
  if (runsCode(value, outer)) return match;
  if (ONE_QUOTED.test(value))
    return `${before}${value[0]}[private value]${value[0]}`;
  const open = value[0] === '"' || value[0] === "'" ? value[0] : "";
  const unclosed = open !== "" && !value.slice(1).includes(open);
  return `${before}${unclosed ? open : ""}[private value]`;
}

/**
 * Whether a value holds a command substitution the shell runs before the command (`$(...)` or a
 * backtick) outside single quotes. Such a value is code, not a secret: it is left as written, so the
 * person approving sees what will run. The value is read as the shell reads it, starting inside
 * `open` when it sits in an outer quote: an apostrophe inside double quotes is a plain character, so
 * `"'$(rm -rf x)'"` still runs; an escaped `\$` or `` \` `` is text.
 */
function runsCode(value: string, open = ""): boolean {
  let quote = open;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote === "'") {
      if (char === "'") quote = "";
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && value[index + 1] === "(")) return true;
    if (char === '"') quote = quote ? "" : '"';
    else if (char === "'" && !quote) quote = "'";
  }
  return false;
}

/**
 * Reads which quote is open (`"`, `'`, or "" outside quotes) at each place asked for, in order, as the
 * shell counts escapes. It reads on from the last place, so a long text full of secrets is read once
 * and not once for every secret in it.
 */
function quotesOf(text: string): (at: number) => string {
  let open = "";
  let index = 0;
  return (at) => {
    for (; index < at; index++) {
      const char = text[index];
      if (open === "'") {
        if (char === "'") open = "";
      } else if (char === "\\") index++;
      else if (char === '"') open = open ? "" : '"';
      else if (char === "'" && !open) open = "'";
    }
    return open;
  };
}

/** Where `quote` closes in `value` (escapes skipped inside double quotes), or -1. */
function closingQuote(value: string, quote: string): number {
  for (let index = 0; index < value.length; index++) {
    if (quote === '"' && value[index] === "\\") index++;
    else if (value[index] === quote) return index;
  }
  return -1;
}

/** `open` is the outer quote the value sits in, so a substitution inside it is read as the shell reads it. */
type Mask = (
  match: string,
  before: string,
  value: string,
  open: string,
) => string;

/**
 * A masker that knows the quotes around it. A password inside an outer quoted command, such as
 * `sh -c "mysql --password hunter2"; rm -rf ./reports`, ends where that outer quote closes; read
 * alone, the outer closing quote would open another piece of the password and swallow the commands
 * after it, hiding them from the person approving. One text's matches, in the order they stand in it.
 * Where the text was `cut`, a value that runs to the cut goes whole, whatever is in it: where it ends, and
 * what comes after it, is not known.
 */
function inQuotes(mask: Mask, cut: boolean) {
  let quoteAt: ((at: number) => string) | undefined;
  return (
    match: string,
    before: string,
    value: string,
    offset: number,
    whole: string,
  ): string => {
    if (cut && offset + match.length === whole.length)
      return `${before}[private value]`;
    quoteAt ??= quotesOf(whole);
    const quote = quoteAt(offset + before.length);
    const end = quote ? closingQuote(value, quote) : -1;
    if (end < 0) return mask(match, before, value, quote);
    const inner = value.slice(0, end);
    return mask(before + inner, before, inner, quote) + value.slice(end);
  };
}

/**
 * `curl -u user:password` as one shell word: the user and the colon stay, the password up to the
 * end of the word is masked. A word with no colon names only a user and is left alone.
 */
function maskedUser(
  match: string,
  before: string,
  value: string,
  open = "",
): string {
  if (runsCode(value, open)) return match;
  const quoted = ONE_QUOTED.test(value) ? value[0] : "";
  const inner = quoted ? value.slice(1, -1) : value;
  const colon = inner.indexOf(":");
  if (colon < 0) return match;
  return `${before}${quoted}${inner.slice(0, colon + 1)}[private value]${quoted}`;
}

/**
 * Masks the secret after a flag that only some commands take it after (mysql's `-p`, curl's `-u`), in
 * the same command: up to the next `;`, `&`, `|` or line. Read in one pass, the command and then its
 * flag, because a single pattern for both starts over at every further "curl" in a text that has no
 * flag, and a long text written that way would hold the server up for seconds.
 */
function maskAfterFlag(
  text: string,
  commands: string,
  flag: string,
  mask: Mask,
  cut: boolean,
): string {
  const command = new RegExp(String.raw`\b(?:${commands})\b`, "gi");
  const secret = cut ? SECRET_TO_CUT : SECRET;
  const next = new RegExp(`(${flag})${secret}|[;&|\\n]`, "gi");
  const replace = inQuotes(mask, cut);
  let said = "";
  let done = 0;
  for (;;) {
    const named = command.exec(text);
    if (!named) break;
    next.lastIndex = command.lastIndex;
    const found = next.exec(text);
    if (!found) break;
    command.lastIndex = next.lastIndex;
    const [match, before, value] = found;
    if (before === undefined || value === undefined) continue;
    said += text.slice(done, found.index);
    said += replace(match, before, value, found.index, text);
    done = next.lastIndex;
  }
  return said + text.slice(done);
}

/**
 * A text as it may be shown: whole, with the secret-looking values in it masked. `cut` says it is only
 * the start of a longer one.
 */
function maskedText(text: string, cut: boolean): string {
  const secret = cut ? SECRET_TO_CUT : SECRET;
  const named = text
    .replace(
      new RegExp(
        String.raw`((?:password|token|secret|api[_-]?key)\s*[=:]\s*)${secret}`,
        "gi",
      ),
      inQuotes(masked, cut),
    )
    // A command's own ways of passing one: `--password hunter2`, mysql's `-phunter2`,
    // `curl -u admin:hunter2` and a Basic header. The command around them stays readable, and
    // each secret ends at a shell operator: `-phunter2&&rm -rf ./reports` keeps the `&&rm ...`.
    .replace(
      new RegExp(String.raw`(--pass(?:word|wd)\s+)(?!-)${secret}`, "gi"),
      inQuotes(masked, cut),
    );
  return maskAfterFlag(
    maskAfterFlag(
      named,
      "mysql|mysqldump|mysqladmin|mariadb",
      String.raw`\s-p(?!\s)`,
      masked,
      cut,
    ),
    // Only curl and wget take user:password after -u / --user: `sed -u` and `sort -u` are flags,
    // and what follows them is the script or the data the person is approving.
    "curl|wget",
    String.raw`\s(?:-u|--user)\s+(?!-)`,
    maskedUser,
    cut,
  )
    .replace(
      /(Authorization:\s*Basic\s+)[A-Za-z0-9+/=._~-]+/gi,
      "$1[private value]",
    )
    .replace(/Bearer\s+[^\s;&|<>()`'"]+/gi, "Bearer [private value]");
}

/**
 * The most of one action's arguments a page is given, in characters. Far more than a person reads on
 * a card, and a limit all the same: one action must not be able to hold up the page that shows it.
 */
export const APPROVAL_SHOWN_CHARS = 100_000;
/**
 * The most of one text that is read for secrets, and so the most of it that can be shown. In a secret of
 * about half a million characters a pattern gives up without a word, and that secret and every one after
 * it in the text would be shown as they are.
 */
const MASKED_CHARS = 2 * APPROVAL_SHOWN_CHARS;
/** How deep arguments are followed: deeper than anything an app takes, and an end to what is not. */
const SHOWN_DEPTH = 32;

/**
 * An action's arguments as the person approving may see them: all of them, with the secrets masked.
 *
 * Nothing is left out without saying so. Past `limit` characters a text, a list or a set of arguments
 * ends with how much there is and how much is not shown, and the short arguments are kept before the
 * long ones: a body of any length does not push out who it goes to.
 */
export function approvalPreview(
  args: unknown,
  limit = APPROVAL_SHOWN_CHARS,
): unknown {
  return fitted(args, limit, maskedText);
}

function fitted(
  value: unknown,
  limit: number,
  said: (text: string, cut: boolean) => string,
): unknown {
  const size = JSON.stringify(value)?.length ?? 0;
  const left = size > limit ? limit : Number.POSITIVE_INFINITY;
  return shownWithin({ left, said }, value, 0);
}

function shownWithin(
  room: { left: number; said: (text: string, cut: boolean) => string },
  value: unknown,
  depth: number,
): unknown {
  if (typeof value === "string") {
    const read = cutAtCodeUnits(value, MASKED_CHARS);
    // Masked before it is cut, so a cut never leaves the first half of a secret behind.
    const text = room.said(read, read !== value);
    const shown =
      text.length > room.left
        ? cutAtCodeUnits(text, Math.max(0, room.left))
        : text;
    room.left -= shown.length;
    if (shown === text && read === value) return text;
    // Counted as the text was written, and not by how little is left of it with a long secret masked.
    const total = Math.max(
      textAmount(value).total,
      text.length + value.length - read.length,
    );
    return shown + textCutNote(total, total - shown.length);
  }
  if (!value || typeof value !== "object") return value;
  if (depth > SHOWN_DEPTH) return "（这里套了太多层，没有显示）";
  if (Array.isArray(value)) {
    const shown: unknown[] = [];
    for (const entry of value) {
      if (room.left <= 0) break;
      // A few characters for the entry itself, so a long list of nothing has an end too.
      room.left -= 4;
      shown.push(shownWithin(room, entry, depth + 1));
    }
    if (shown.length === value.length) return shown;
    const { total } = listAmount(value);
    return [...shown, listCutNote(total, total - shown.length)];
  }
  const entries = Object.entries(value);
  const turns = entries.map((_, index) => index);
  if (Number.isFinite(room.left)) {
    const sizes = entries.map(
      ([, entry]) => JSON.stringify(entry)?.length ?? 0,
    );
    turns.sort((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0));
  }
  const shown = new Map<number, unknown>();
  for (const index of turns) {
    if (room.left <= 0) break;
    const [key, entry] = entries[index] as [string, unknown];
    room.left -= key.length + 4;
    shown.set(
      index,
      // Secrets by name. Not `text` or `content`: what is typed, written or sent is exactly
      // what the person is approving, and hiding it let a Bot get "Allow once" on a payload
      // nobody could see. Secret-looking values inside it are still masked (`maskedText`).
      /pass|secret|token|authorization|cookie|credential/i.test(key)
        ? "[private value]"
        : shownWithin(room, entry, depth + 1),
    );
  }
  const left = entries.length - shown.size;
  return Object.fromEntries([
    ...entries.flatMap(([key], index) =>
      shown.has(index) ? [[key, shown.get(index)]] : [],
    ),
    ...(left > 0
      ? [["没有显示的参数", listCutNote(entries.length, left)]]
      : []),
  ]);
}

/**
 * An action's arguments as a card shows them: {@link approvalPreview}, except for a private-share check,
 * which shows what it kept for its card (`shown`), and a local app's call, which shows the app and tool
 * (the gateway's own names), the tool's description from the device's list (`display`), and the tool's
 * arguments as JSON (device MCP bridge §4.5).
 *
 * Display only: what is approved and run is the whole call, bound by the action digest.
 */
export function approvalArgsPreview(
  action: {
    toolRef: string;
    args: unknown;
    target?: unknown;
    display?: unknown;
    shown?: unknown;
    effect?: string;
  },
  limit = APPROVAL_SHOWN_CHARS,
): unknown {
  const field = (value: unknown, key: string) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key]
      : undefined;
  // --- app discovery (sub-project 3) ---
  if (action.toolRef === "computer_app_enable")
    return {
      app: approvalPreview(field(action.target, "name"), limit),
      source: approvalPreview(field(action.display, "description"), limit),
    };
  // --- end app discovery ---
  if (action.effect === SHARE_EFFECT) {
    if (action.shown === undefined) return shareKeptBefore(action.args, limit);
    // Masked and fitted when it was kept (proactive/private-share.ts). Masking a masked text again
    // would take its "[private value]" for a secret.
    return limit < APPROVAL_SHOWN_CHARS
      ? fitted(action.shown, limit, (text) => text)
      : action.shown;
  }
  if (action.toolRef !== APP_CALL_TOOL)
    return approvalPreview(action.args, limit);
  const description =
    field(action.display, "description") ?? field(action.target, "description");
  return {
    app: approvalPreview(
      field(action.target, "app") ?? field(action.args, "app"),
      limit,
    ),
    tool: approvalPreview(
      field(action.target, "tool") ?? field(action.args, "tool"),
      limit,
    ),
    ...(typeof description === "string"
      ? { description: approvalPreview(description, limit) }
      : {}),
    // Masked as an object, so secrets by name are hidden in the JSON too.
    args:
      JSON.stringify(
        approvalPreview(field(action.args, "args") ?? {}, limit),
      ) ?? "{}",
  };
}

/** The effect of a private-share check (`PRIVATE_SHARE_EFFECT`, proactive/private-share.ts). */
const SHARE_EFFECT = "share_private";

/**
 * A share asked about before its card kept what it shows (`shown`): only the first 280 characters of
 * the content and the first 200 of who it goes to were saved, with no word that there was more. The
 * rest cannot be shown any more, and the card says so. It says "may": a short text with a secret in it
 * was saved masked, so its digest does not match either, although all of it is there.
 */
function shareKeptBefore(args: unknown, limit: number): unknown {
  const kept = approvalPreview(args, limit);
  if (!args || typeof args !== "object" || Array.isArray(args)) return kept;
  const { audience, preview, contentDigest } = args as Record<string, unknown>;
  const { contentDigest: _digest, ...lines } = kept as Record<string, unknown>;
  // Nobody in XiongBao, which is what an app's recipients counted as: 0 beside the people it goes to.
  if (lines.recipients === 0) delete lines.recipients;
  const whole =
    typeof preview === "string" &&
    createHash("sha256").update(preview).digest("hex") === contentDigest;
  if (typeof audience === "string" && audience.length >= 200)
    lines.audience = `${lines.audience}${startOnly(200)}`;
  if (typeof preview === "string" && !whole)
    lines.preview = `${lines.preview}${startOnly(280)}`;
  return lines;
}
const startOnly = (chars: number) =>
  `…（这条请求可能只存了开头 ${chars} 个字，后面要是还有，这里没有显示）`;

/** Database parent columns, not HTTP claims or an owner-derived tenant. */
export type ApprovalRecoveryContext = {
  request: ApprovalRecord;
  tenantId: string;
  parentActionDigest: string;
  parentRunId: string;
  parentToolCallId: string;
};
export type ApprovalRecoveryOutcome =
  | { kind: "completed"; receipt: ContinuationReceipt }
  | { kind: "busy" }
  | { kind: "unknown"; reason: string; admissionId?: string }
  | { kind: "blocked"; reason: string };
export interface ApprovalRecoveryPort {
  recover(input: {
    context: ApprovalRecoveryContext;
    mode: "resume" | "abandon";
    result: NonNullable<ApprovalRecord["result"]>;
  }): Promise<ApprovalRecoveryOutcome>;
}
/** Both real store and service defend the parent/JSON/live-scope binding. */
export function validateApprovalRecoveryContext(
  context: ApprovalRecoveryContext,
  owner: string,
  id: string,
  tenant: string,
): void {
  const { request: row } = context;
  if (
    ![
      owner,
      id,
      tenant,
      context.tenantId,
      context.parentActionDigest,
      context.parentRunId,
      context.parentToolCallId,
    ].every((x) => typeof x === "string" && x.trim()) ||
    row.id !== id ||
    row.ownerUserId !== owner ||
    row.action.actorId !== owner ||
    context.tenantId !== tenant ||
    row.action.actionDigest !== context.parentActionDigest ||
    row.action.runId !== context.parentRunId ||
    row.action.toolCallId !== context.parentToolCallId ||
    row.action.continuation?.runId !== context.parentRunId ||
    row.action.continuation?.toolCallId !== context.parentToolCallId
  )
    throw new ApprovalRefusedError("approval_recovery_binding_invalid");
}

/**
 * Internal producer authority, never supplied by an HTTP request. An adapter must
 * freeze and persist its producer provenance/template BEFORE an action can run.
 * These interfaces are not PG, RLS, release or receipt proof; production has no
 * default adapter and remains blocked until those authorities are wired.
 */
export type ApprovalFreshSeed = {
  approvalId: string;
  ownerId: string;
  tenantId: string;
  actionDigest: string;
  runId: string;
  toolCallId: string;
  templateDigest: string;
  producerProofId: string;
};
export interface ApprovalFreshProducerPort {
  /** Load an existing immutable producer seed; never rebuild today's input. */
  prepare(context: ApprovalRecoveryContext): Promise<ApprovalFreshSeed>;
  /** Independently verify persisted provenance and the current release/authority. */
  verifySeed(
    seed: ApprovalFreshSeed,
    context: ApprovalRecoveryContext,
  ): Promise<boolean>;
  /**
   * Store-owned transaction: CAS the approval result AND immutable final/continue
   * disposition against the verified seed, expected status and SQL NULL result.
   * This CAS must serialize with consume on the same row. An unknown ACK never
   * permits replay.
   */
  commitResult(input: {
    seed: ApprovalFreshSeed;
    context: ApprovalRecoveryContext;
    result: NonNullable<ApprovalRecord["result"]>;
    disposition: "continue" | "final";
    expectedStatus: ApprovalRecord["status"];
  }): Promise<"committed" | "lost" | "unknown">;
  /**
   * Recover after result commit. Read only the frozen seed/result/disposition;
   * publish exact input + plan + ledger atomically and idempotently, with unique
   * keys. No tool/model/network effect in that transaction. A final disposition
   * instead commits approval completion WITHOUT a continuation receipt or model.
   * Return continue only after COMMIT; the separate receipt protocol still owns
   * target admission and atomic receipt + approval finish.
   */
  publishSaved(
    context: ApprovalRecoveryContext,
  ): Promise<"continue" | "final" | "blocked" | "unknown">;
}

/**
 * 员工请求批准的动作，作为给人看的一整句（聊天平台上的审批卡片、通知）：「Research Bot 想要在
 * example.com 上打开页面」「Research Bot 想要 send email（Gmail）」。动作的说法来自 `approvalPhrase`，
 * 和对话里的审批卡片一致。
 */
export function wantsTo(
  botName: string,
  action: Parameters<typeof approvalPhrase>[0],
): string {
  return `${botName} 想要${afterChinese(approvalPhrase(action))}`;
}

/**
 * 聊天软件的卡片和手机通知里不列要批准的内容（收件人、命令、正文），只说动作。没列出来的有哪些、各有多少、去哪里
 * 看全，都写在这一句里，不让人以为看到的就是全部。去哪里看全写在前面：放不下的地方断掉的是后面。点击这类没有
 * 别的内容的动作是 null。
 */
export function unshownWords(
  action: Parameters<typeof approvalArgsPreview>[0],
): string | null {
  const amounts = approvalAmounts({
    toolRef: action.toolRef,
    args: approvalArgsPreview(action),
  });
  return amounts
    ? `请到${shortName()}的「待审批」里看全再决定，这里没列出：${amounts}。`
    : null;
}

/** 接在中文后面的一段说法：以英文、数字或路径开头时，前面留一个半角空格。 */
export function afterChinese(text: string): string {
  return /^[　-鿿＀-￯]/.test(text) ? text : ` ${text}`;
}
