import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { offersStandingRule as offersStandingRuleFor } from "@xiongbao/shared/standing-rule";
import { TURN_TIME_LIMIT_MINUTES } from "@xiongbao/shared/turn-notices";
import { isVoided } from "@xiongbao/shared/voided-work";
import { atOnce } from "@/lib/at-once";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import { client } from "@/lib/client";
import {
  type ApprovalVia,
  approvalViaName,
} from "../../../shared/approval-via";
export type ApprovalDecision =
  | "allow_once"
  | "allow_conversation"
  | "allow_always"
  | "deny"
  | "handled";
export type RuleBehaviour =
  | "allow"
  | "pre_approved"
  | "ask"
  | "hand_off"
  | "deny";
/** The kinds of action XiongBao asks about by name, as server/src/approvals/types.ts lists them. */
export type ActionKind =
  | "deleting"
  | "sending"
  | "sharing"
  | "publishing"
  | "payments"
  | "credentials"
  | "security_settings";
/** What the admin lets members do about a kind: open, ask every time, or leave it to them. */
export type ActionKindPolicy = "open" | "ask" | "hand_off";
/**
 * One "Allow for this conversation": what it allows, and in which conversation. Drawn in that
 * conversation, with a way to turn it off.
 */
export type ConversationGrant = {
  id: string;
  threadId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  account?: string;
  kind?: ActionKind;
  createdAt: string;
};
export type HostCommandPolicy = "ask" | "allow" | "never";
export type ApprovalRuleInput = {
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
export type ApprovalRuleRow = ApprovalRuleInput & {
  id: string;
  /** The one account at the app a saved rule is for, where the person holds several. */
  account?: string | null;
};
export const BEHAVIOUR_LABELS: Record<RuleBehaviour, string> = {
  allow: "不问直接做",
  pre_approved: "预先批准过才做",
  ask: "做之前先问",
  hand_off: "交给你来做",
  deny: "禁用",
};
/** Which layer settled a request, as the inbox names it. */
export const POLICY_SOURCE_LABELS: Record<string, string> = {
  safety: "安全底线",
  team_rule: "管理员设定",
  owner_rule: "员工所有者设定",
  personal_rule: "你的规则",
  dangerous_command: "危险命令",
  sensitive_path: "敏感文件",
  host_command_cap: "团队命令上限",
  app_tool: "本机应用",
  app_enable: "启用本机应用",
  // --- desktop control (sub-project 2) ---
  desktop_window: "敏感窗口",
  desktop_session: "桌面会话",
  desktop_action: "桌面操作",
  // --- end desktop control ---
  destructive_tool: "删除类操作",
  outbound_send: "对外发送",
  share_access: "分享与授权",
  publish_post: "公开发布",
  auto_review: "自动审查",
  default: "你的偏好",
  person_declined: "你已拒绝过",
  conversation: "这段对话里已允许",
  task: "检查任务每步都问",
};
/**
 * 这条请求能不能用「在这里总是允许」来回答。只给「允许一次」的底线（删除类、对外发送、分享与授权、
 * 公开发布）和检查任务、安全底线问的动作每次都要问，存下的规则用不上（服务端也会拒绝），所以不给
 * 这个选项。名单只在 shared/standing-rule.ts 声明一次，服务端读的是同一份。
 */
export function offersStandingRule(
  policy: { source: string } | undefined,
): boolean {
  return offersStandingRuleFor({ policy });
}
export type ApprovalInboxData = {
  enabled: boolean;
  requests: {
    id: string;
    status: string;
    createdAt: string;
    /** When the person (or a rule) decided it; null while it waits. */
    decidedAt?: string | null;
    /** 怎么决定的；还在等时为 null。 */
    decision?: ApprovalDecision | null;
    /** 本人在哪里决定的（网页 / 微信 / Slack / Teams）；还在等、规则放行、旧数据为 null。 */
    decidedVia?: ApprovalVia | null;
    /** 办完以后的结果；还没办的为 null。作废的认 `isVoided`（`shared/voided-work.ts`）。 */
    result?: { error?: string } | null;
    action: {
      botId: string;
      toolRef: string;
      effect: string;
      scope: string;
      threadId: string;
      toolCallId?: string;
      args: unknown;
      target: unknown;
      /** Which of the person's accounts at the app, where they hold several. */
      account?: string;
      /** 在本人的哪一台电脑上：「办公室」（带书名号）。 */
      computer?: string;
      policy?: {
        behaviour: "allow" | "ask" | "hand_off" | "deny";
        source: string;
        reason: string;
        kind?: ActionKind;
        /** The admin set this kind to ask every time: Allow once and Deny only. */
        closed?: boolean;
      };
    };
  }[];
  rules: ApprovalRuleRow[];
  teamRules: ApprovalRuleRow[];
  /** "Allow for this conversation" answers still in force, in every conversation. */
  conversationGrants?: ConversationGrant[];
  preferences?: {
    enabled: boolean;
    autoReview: boolean;
    hostCommands: HostCommandPolicy;
  };
  team?: {
    enforceAutoReview: boolean;
    customRulesEnabled: boolean;
    hostCommandsCap: HostCommandPolicy;
    /** Every Bot asks before a dangerous command (SEC1 D10). */
    enforceDangerousCommands?: boolean;
    /** The kinds the admin closed. A kind not named is open. */
    actionKinds?: Partial<Record<ActionKind, ActionKindPolicy>>;
    /** The words that make a click on the computer ask every time; null or absent is the default list. */
    desktopActionWords?: string[] | null;
  };
  /** The member's command policy after the team cap. */
  hostCommands?: HostCommandPolicy;
  questions: {
    id: string;
    botId: string;
    /** The Bot whose conversation this belongs to: for a hand-off, the Bot that handed it on. */
    conversationBotId?: string;
    threadId: string;
    /** The conversation it was asked in, which is where it is answered. */
    channelId?: string;
    question: string;
    why?: string;
    /** The separate decisions inside the question, each answered on its own. */
    parts?: { header: string; question: string; options?: string[] }[];
    /** The id its answer is stored under, when it was answered before and given back. */
    answerId?: string;
    createdAt: string;
  }[];
};
export const approvalInboxOptions = () =>
  queryOptions({
    queryKey: ["approvals"],
    queryFn: async (): Promise<ApprovalInboxData> => {
      const response = await client("/api/approvals", {
        fallback: "读不到你的审批。",
      });
      return response.json();
    },
    refetchInterval: 10_000,
  });

/** One request as the inbox lists it. */
export type ApprovalRequestData = ApprovalInboxData["requests"][number];

/**
 * 员工的「向你确认」卡在同一个动作已有系统审批时不画，回给员工的就是这句话（spec §5.6、§14 问题 4）。
 * 写给模型看的，也是这次工具调用的结果。
 */
export const HELD_BY_SYSTEM_APPROVAL =
  "这一步由系统审批，已经在等本人处理，不要重复请求。";

/**
 * 同一个动作已有待处理的系统审批：同一 threadId，且 action.toolCallId 是这张卡所在助手消息里的某个工具
 * 调用（含它自己）。不看 runId（§14 问题 4）。没有对话（threadId 为空）、没有工具调用 id 的审批都不算。
 */
export function systemApprovalHolding(
  inbox: ApprovalInboxData | undefined,
  threadId: string,
  toolCallIds: readonly string[],
): ApprovalInboxData["requests"][number] | undefined {
  if (!inbox || !threadId) return undefined;
  const calls = new Set(toolCallIds.filter((id) => id !== ""));
  return inbox.requests.find(
    (request) =>
      request.status === "pending" &&
      request.action.threadId === threadId &&
      request.action.toolCallId !== undefined &&
      calls.has(request.action.toolCallId),
  );
}

/**
 * 外部员工的审批：对话里用的是它自己的工具调用 id。和画卡片的 `acpCardOf` 认法一样，但这里不引它：
 * 引了它，凡是读审批的地方都会带上整个聊天界面。
 */
function acpCallOf(action: {
  toolRef: string;
  target: unknown;
}): { id: string } | null {
  if (!action.toolRef.startsWith("acp/")) return null;
  const card = (action.target as { acp?: unknown } | null)?.acp;
  if (!card || typeof card !== "object" || Array.isArray(card)) return null;
  const { toolCallId } = card as { toolCallId?: unknown };
  return { id: typeof toolCallId === "string" ? toolCallId : "" };
}

/**
 * 这个对话里问过本人的那几步（工具调用 id）。它们的答案由服务器写进对话：
 *
 * - `waiting`：在等本人决定，或者决定了、还没做完。这时说「没有结果，可以再做一遍」是错的。
 * - `over`：已经了结。对话里还是没有答案的，就不会再有了（账号停用过、员工用不了了）。
 *
 * 外部员工的审批决定以后没有「了结」这一步，所以只在还等着时算。
 */
export function approvedSteps(
  inbox: ApprovalInboxData | undefined,
  threadId: string,
): { waiting: ReadonlySet<string>; over: ReadonlySet<string> } {
  const waiting = new Set<string>();
  const over = new Set<string>();
  for (const { status, action } of inbox?.requests ?? []) {
    if (!threadId || action.threadId !== threadId) continue;
    const acp = acpCallOf(action);
    const call = acp ? acp.id : action.toolCallId;
    if (!call) continue;
    if (status === "completed") over.add(call);
    else if (!acp || status === "pending") waiting.add(call);
  }
  // 同一步问过两回：只要有一回还开着，就还在等。
  for (const call of waiting) over.delete(call);
  return { waiting, over };
}

/**
 * 在别的渠道决定的审批怎么说：「已由 小熊 在 微信 批准」。网页上决定的（`web`）、没记渠道的旧数据、还在等的
 * 返回 null，各处保持原来的文案，不为它们硬加「在 网页」。渠道的中文名在 shared/approval-via.ts。
 */
export function decidedElsewhereWords(
  request: Pick<
    ApprovalRequestData,
    "status" | "decision" | "decidedVia" | "result"
  >,
  who: string,
): string | null {
  if (isVoided(request)) return null;
  const via = request.decidedVia;
  if (!via || via === "web" || request.status === "pending") return null;
  const verb =
    request.decision === "deny" || request.status === "denied"
      ? "拒绝"
      : request.decision === "handled"
        ? "处理"
        : "批准";
  return `已由 ${who} 在 ${approvalViaName(via)} ${verb}`;
}

/**
 * One of this person's requests by id (`GET /api/approvals/:id`). The inbox lists only the newest
 * hundred, so a card parked on an older request asks for that request alone. Keyed under `approvals`,
 * so a decision's refresh of the inbox refreshes this read too.
 */
export const approvalRequestOptions = (id: string) =>
  queryOptions({
    queryKey: ["approvals", "request", id],
    queryFn: async (): Promise<ApprovalRequestData> => {
      const response = await client(
        `/api/approvals/${encodeURIComponent(id)}`,
        { fallback: "读不到这条审批。" },
      );
      return response.json();
    },
  });

/**
 * A request the person has decided and the server has not finished carrying on from.
 *
 * Decided (`approved` or `denied`) or started (`consumed`), the server runs the action, or tells the
 * Bot it was declined, and then picks the conversation up where it stopped, in a turn no browser
 * streams. It marks the request `completed` only once that turn has ended. So between the two, the
 * conversation is the Bot's: the same fact a run on the wire is for a turn started here.
 */
const CARRYING_ON = new Set(["approved", "denied", "consumed"]);

/**
 * How long after the decision a request still counts as the conversation's run: the hold that keeps
 * "Thinking" and Stop up and parks new messages behind the turn. Ten minutes.
 *
 * This is not the length of the turn that carries on. That turn runs on the work-turn clock
 * (`TURN_LIMITS.workTurnTimeoutMs`, 25 minutes), and the approval's result line keeps saying it is
 * running for that long (`APPROVED_RUNNING_MS` below). The hold is kept shorter on purpose: a request
 * still not `completed` after ten minutes is usually one the resume loop is retrying or giving up on,
 * and holding the conversation that long would park the person's messages behind a turn that may
 * never start. A carry-on turn that does start marks the request `completed` when it ends, either
 * way, so the result line comes back on its own.
 */
const CARRY_ON_MS = 2 * 5 * 60_000;

/**
 * 审批结果行说「已批准，正在执行」最多说多久（spec §5.7.5，Task 34 修复 M1）。批准后的续跑按工作轮的钟走
 * （`server/src/approvals/resume-sweep.ts`，`TURN_LIMITS.workTurnTimeoutMs`，25 分钟），上面那 10 分钟会在
 * 续跑还在做时就把这一行改回「已允许一次」。屏幕上的这个时限是 `TURN_TIME_LIMIT_MINUTES`，服务端有测试
 * 把它和 `workTurnTimeoutMs` 绑在一起。只管这一行的说法：对话「在跑」（拦着发送的那个）仍按上面的 10 分钟。
 */
export const APPROVED_RUNNING_MS = TURN_TIME_LIMIT_MINUTES * 60_000;

/**
 * Whether the server is still carrying on from this one request: decided, and its turn not yet over.
 * `within` is how long after the decision it still counts; the conversation's hold uses the default.
 */
export function carryingOnFrom(
  request: Pick<
    ApprovalRequestData,
    "status" | "decidedAt" | "createdAt" | "action"
  >,
  now = Date.now(),
  within = CARRY_ON_MS,
): boolean {
  return (
    /*
     * Not an external employee's permission (`acp/…`, 外部员工 Task 12): its answer goes to the
     * agent on the hirer's computer, whose turn goes on in the run this conversation already
     * follows, and the request is never marked `completed`. Counted, it held every message typed
     * for ten minutes after each approval.
     */
    !request.action.toolRef.startsWith("acp/") &&
    CARRYING_ON.has(request.status) &&
    now - Date.parse(request.decidedAt ?? request.createdAt) < within
  );
}

/** Whether the server is carrying this conversation on after one of its approvals was decided. */
export function carryingOnAfterApproval(
  inbox: ApprovalInboxData | undefined,
  threadId: string,
  now = Date.now(),
): boolean {
  return (inbox?.requests ?? []).some(
    (request) =>
      request.action.threadId === threadId && carryingOnFrom(request, now),
  );
}

/** Whether a conversation asks before every step, by its thread. Its own root: see below. */
export const approvalThreadKeys = {
  all: ["approval-thread"] as const,
  detail: (threadId: string) => ["approval-thread", threadId] as const,
};
/**
 * Whether this conversation asks before every step, which a task's started from a check-in does, as
 * the server's gate decides it. Never stale: a conversation is a task's from the moment it exists,
 * or never. Kept apart from `["approvals"]`, which every decision invalidates.
 */
export const threadAsksEveryStepQueryOptions = (threadId: string) =>
  queryOptions({
    queryKey: approvalThreadKeys.detail(threadId),
    queryFn: (): Promise<boolean> =>
      client(
        `/api/approvals/threads/${encodeURIComponent(threadId)}`,
        "asksEveryStep",
        { fallback: "读不到这段对话的审批设置。" },
      ),
    staleTime: Number.POSITIVE_INFINITY,
  });
export const decideApproval = (id: string, decision: ApprovalDecision) =>
  client(`/api/approvals/${encodeURIComponent(id)}/decision`, {
    method: "POST",
    body: { decision },
    fallback: "你的决定没能保存。",
  });
export const revokeConversationGrant = (id: string) =>
  client(`/api/approvals/conversation-grants/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "没能关掉，请再试一次。",
  });
export const revokeApprovalRule = (id: string) =>
  client(`/api/approvals/rules/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "这项许可没能收回。",
  });
export const setApprovalPreferences = (input: {
  enabled?: boolean;
  autoReview?: boolean;
  hostCommands?: HostCommandPolicy;
}) =>
  client("/api/approvals/preferences", {
    method: "PATCH",
    body: input,
    fallback: "你的审批偏好没能保存。",
  });
export const createApprovalRule = (input: ApprovalRuleInput) =>
  client("/api/approvals/rules", {
    method: "POST",
    body: input,
    fallback: "这条规则没能保存。",
  });
export const setTeamApprovalSettings = (input: {
  enforceAutoReview?: boolean;
  customRulesEnabled?: boolean;
  hostCommandsCap?: HostCommandPolicy;
  enforceDangerousCommands?: boolean;
  actionKinds?: Partial<Record<ActionKind, ActionKindPolicy>>;
  /** Null puts the default list back. */
  desktopActionWords?: string[] | null;
}) =>
  client("/api/approvals/team", {
    method: "PATCH",
    body: input,
    fallback: "团队设置没能保存。",
  });
export const createTeamApprovalRule = (input: ApprovalRuleInput) =>
  client("/api/approvals/team/rules", {
    method: "POST",
    body: input,
    fallback: "这条团队规则没能保存。",
  });
export const revokeTeamApprovalRule = (id: string) =>
  client(`/api/approvals/team/rules/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "这条团队规则没能移除。",
  });
/**
 * Answer a question a Bot asked. Given in the open conversation (`inConversation`), it may be that
 * conversation's to carry on: true means the question is closed and the conversation runs the answer
 * as its own next turn; false means the server resumes the run that asked.
 */
export const answerPersonQuestion = async (
  id: string,
  response: string,
  inConversation = false,
) =>
  (await client<boolean | undefined>(
    `/api/approvals/questions/${encodeURIComponent(id)}/respond`,
    "continueHere",
    {
      method: "POST",
      body: inConversation ? { response, inConversation } : { response },
      fallback: "你的回答没能保存。",
    },
  )) === true;
export const dismissPersonQuestion = (id: string) =>
  client(`/api/approvals/questions/${encodeURIComponent(id)}/dismiss`, {
    method: "POST",
    fallback: "没能放下这个问题。",
  });
export const updateApprovalRule = (
  id: string,
  input: Partial<ApprovalRuleInput>,
) =>
  client(`/api/approvals/rules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: input,
    fallback: "这条规则没能修改。",
  });
export const updateTeamApprovalRule = (
  id: string,
  input: Partial<ApprovalRuleInput>,
) =>
  client(`/api/approvals/team/rules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: input,
    fallback: "这条团队规则没能修改。",
  });

/** The inbox's key, which every approval write invalidates: requests, rules and settings alike. */
export const approvalsKey = ["approvals"] as const;
const settle = (queryClient: QueryClient) => () =>
  queryClient.invalidateQueries({ queryKey: approvalsKey });

export const approvalPreferencesMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(setApprovalPreferences),
    onSettled: settle(queryClient),
  });
export const createApprovalRuleMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(createApprovalRule),
    onSettled: settle(queryClient),
  });
export const updateApprovalRuleMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(({ id, behaviour }: { id: string; behaviour: RuleBehaviour }) =>
      updateApprovalRule(id, { behaviour }),
    ),
    onSettled: settle(queryClient),
  });
/** Turn off one "Allow for this conversation": the next such action there asks again. */
export const revokeConversationGrantMutationOptions = (
  queryClient: QueryClient,
) =>
  mutationOptions({
    ...atOnce(revokeConversationGrant),
    onSettled: settle(queryClient),
  });
export const revokeApprovalRuleMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(revokeApprovalRule),
    onSettled: settle(queryClient),
  });
export const teamApprovalSettingsMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(setTeamApprovalSettings),
    onSettled: settle(queryClient),
  });
export const createTeamApprovalRuleMutationOptions = (
  queryClient: QueryClient,
) =>
  mutationOptions({
    ...atOnce(createTeamApprovalRule),
    onSettled: settle(queryClient),
  });
export const updateTeamApprovalRuleMutationOptions = (
  queryClient: QueryClient,
) =>
  mutationOptions({
    ...atOnce(({ id, behaviour }: { id: string; behaviour: RuleBehaviour }) =>
      updateTeamApprovalRule(id, { behaviour }),
    ),
    onSettled: settle(queryClient),
  });
export const revokeTeamApprovalRuleMutationOptions = (
  queryClient: QueryClient,
) =>
  mutationOptions({
    ...atOnce(revokeTeamApprovalRule),
    onSettled: settle(queryClient),
  });
/** Allow once, for this conversation or always, deny, or "I did it myself" on one waiting action. */
export const decideApprovalMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(({ id, choice }: { id: string; choice: ApprovalDecision }) =>
      decideApproval(id, choice),
    ),
    onSuccess: settle(queryClient),
  });
/** Answer a question a Bot asked mid-run; the run resumes with the answer. */
export const answerPersonQuestionMutationOptions = (queryClient: QueryClient) =>
  mutationOptions({
    ...atOnce(
      ({
        id,
        response,
        inConversation,
      }: {
        id: string;
        response: string;
        inConversation?: boolean;
      }) => answerPersonQuestion(id, response, inConversation),
    ),
    /*
     * Answered is answered, whatever the turn that carries the answer comes to: the question's card
     * goes at once, and the badge that counted it is read again rather than on its next poll.
     */
    onSuccess: (_continueHere, { id }) => {
      queryClient.setQueryData<ApprovalInboxData>(approvalsKey, (inbox) =>
        inbox
          ? {
              ...inbox,
              questions: inbox.questions.filter(
                (question) => question.id !== id,
              ),
            }
          : inbox,
      );
      void queryClient.invalidateQueries({
        queryKey: botLifecycleKeys.attention,
      });
      return settle(queryClient)();
    },
  });

/** Put a question down unanswered. Everything is read again: a task waiting on it moves on too. */
export const dismissPersonQuestionMutationOptions = (
  queryClient: QueryClient,
) =>
  mutationOptions({
    ...atOnce(({ id }: { id: string }) => dismissPersonQuestion(id)),
    onSuccess: () => queryClient.invalidateQueries(),
  });

/** A tool's mode on a Bot's permissions page (SEC1 §4.5): 直接, 询问 or 禁用. */
export type EmployeeToolMode = "direct" | "ask" | "disabled";
export const TOOL_MODE_LABELS: Record<EmployeeToolMode, string> = {
  direct: "直接",
  ask: "询问",
  disabled: "禁用",
};
/** The rule behaviour each mode is saved as, read back the same way. */
export const MODE_OF_BEHAVIOUR: Partial<
  Record<RuleBehaviour, EmployeeToolMode>
> = {
  allow: "direct",
  ask: "ask",
  deny: "disabled",
};
export type FloorMode = "off" | "ask";
export type EmployeeSecurity = {
  dangerousCommands: FloorMode;
  sensitivePaths: FloorMode;
  extraSensitivePaths: string[];
  disabledDefaultPaths: string[];
};
export type EmployeePermissions = {
  botId: string;
  /** Only the Bot's owner changes these. */
  editable: boolean;
  /** Somebody else owns this Bot, and their settings apply to the person reading them (D9). */
  ownedByAnother: boolean;
  modes: { id: string; toolRef: string; behaviour: RuleBehaviour }[];
  teamRules: (ApprovalRuleRow & { effect: string; scope: string })[];
  security: EmployeeSecurity;
  defaultSensitivePaths: string[];
  enforceDangerousCommands: boolean;
  customRulesEnabled: boolean;
};
export const employeePermissionsOptions = (botId: string) =>
  queryOptions({
    queryKey: ["approvals", "employee", botId],
    queryFn: async (): Promise<EmployeePermissions> => {
      const response = await client(
        `/api/approvals/employees/${encodeURIComponent(botId)}`,
        { fallback: "读不到这位员工的权限。" },
      );
      return response.json();
    },
  });
export const setEmployeeToolMode = (
  botId: string,
  input: { toolRef: string; mode: EmployeeToolMode | "default" },
) =>
  client(`/api/approvals/employees/${encodeURIComponent(botId)}/tools`, {
    method: "PUT",
    body: input,
    fallback: "这个工具的权限没能保存。",
  });
export const setEmployeeSecurity = (
  botId: string,
  input: Partial<EmployeeSecurity>,
) =>
  client(`/api/approvals/employees/${encodeURIComponent(botId)}/security`, {
    method: "PATCH",
    body: input,
    fallback: "这位员工的安全设置没能保存。",
  });
/**
 * The tools a Bot's permissions disable outright: a 禁用 mode, or a team row disabling the tool for
 * every action and target. The server leaves them out of what the model is offered and refuses them
 * at the gate; the browser's own tools use this to hide themselves too (SEC1 D4).
 */
export function disabledToolRefs(permissions: EmployeePermissions | undefined) {
  const refs = new Set<string>();
  if (!permissions) return refs;
  for (const mode of permissions.modes)
    if (mode.behaviour === "deny") refs.add(mode.toolRef);
  for (const rule of permissions.teamRules)
    if (rule.behaviour === "deny" && rule.effect === "*" && rule.scope === "*")
      refs.add(rule.toolRef);
  return refs;
}
/** Whether `ref` falls under a disabled pattern; `*` matches any run of characters. */
export function toolIsDisabled(disabled: ReadonlySet<string>, ref: string) {
  for (const pattern of disabled) {
    const source = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    if (new RegExp(`^${source}$`, "s").test(ref)) return true;
  }
  return false;
}

/**
 * Whether a rule's Bot field covers this Bot, matched the way the server matches it (`policy.ts`):
 * `*` is anything, and a `*` inside a value is any run of characters.
 */
export function ruleCoversBot(pattern: string, agentId: string): boolean {
  if (pattern === "*") return true;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "s").test(agentId);
}
