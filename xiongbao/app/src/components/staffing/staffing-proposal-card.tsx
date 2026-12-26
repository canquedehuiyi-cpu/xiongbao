import { asText, withoutUntrustedEnvelope } from "@/lib/plugins/tool-result";
import {
  type Proposal,
  type ProposalStatus,
  type ProposalSummary,
  useProposal,
} from "@/lib/staffing/queries";
import {
  type StaffingProposalCard as Card,
  isStaffingProposalTool,
  readStaffingProposalAnswer,
  type StaffingProposalKind,
} from "../../../../shared/staffing-proposal";
import { CardShell, ClosedNote, isClosed, stepsOf } from "./card-parts";
import { EmployeeChangeProposal } from "./employee-change-proposal";
import { EmployeeProposal } from "./employee-proposal";
import { GroupChangeProposal, GroupProposal } from "./group-proposal";
import { ProposalResult } from "./proposal-result";

/**
 * 对话里招聘与组群的卡片：员工调起草工具得到的回答，按提议的种类画成四种卡片之一。
 *
 * 标记只带提议 id、种类和标题，卡片打开时向 `GET /api/proposals/:id` 读最新的草稿与状态，不信对话记录里的
 * 副本。只有那四个起草工具的回答才读标记：别的工具的回答是别人写的字，里面出现一个像样的标记也不画卡片。
 */

/** 缺的角色最多几项（与服务端转述给员工时一致，`builtin-staffing.ts`），每项多长：一个角色名，不是一句话。 */
const MISSING_ROLES_MAX = 10;
const MISSING_ROLE_LENGTH = 20;

/** 句子里才有的标点和换行：带着它们的不是角色名，是员工写的一句话，不拿来替本人发消息。 */
const SENTENCE = /[。；;!！?？\n\r\u2028\u2029]/;

/** 照服务端 `oneLine`：控制字符换成空格、空白压成一个，过长的截断并加省略号（截断而不是丢掉）。 */
function oneLine(text: string, max: number): string {
  const chars = [
    ...text
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ];
  return chars.length > max
    ? `${chars.slice(0, max).join("")}…`
    : chars.join("");
}

/** 这次工具调用的回答是不是一张招聘与组群卡片；是就给出卡片和建群时缺的角色。 */
export function readStaffingCard(
  name: string,
  args: string | undefined,
  result: string | undefined,
): { card: Card; missingRoles: string[] } | null {
  if (result === undefined || !isStaffingProposalTool(name)) return null;
  /*
   * 服务端把每个应用工具的回答（内置的「招聘与组群」也一样）包进「外部内容」的信封再交给模型
   * （`server/src/plugins/tools.ts` 的 `vendorAnswer`），对话记录里存的就是带信封的那份，标记不在开头。
   * 先拆信封再读标记；名字已经核对过是那四个起草工具，卡片的内容也只按 id 向服务端读。
   */
  const read = readStaffingProposalAnswer(
    withoutUntrustedEnvelope(asText(result)),
  );
  if (!read) return null;
  return {
    card: read.card,
    missingRoles: read.card.kind === "group" ? missingRolesIn(args) : [],
  };
}

/** 员工这次调用写的 `missingRoles`：只收角色名（不带句子标点），过长的截短，读不出来就当没有。 */
function missingRolesIn(args: string | undefined): string[] {
  if (!args) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return [];
  }
  const roles = (parsed as { missingRoles?: unknown } | null)?.missingRoles;
  if (!Array.isArray(roles)) return [];
  return [
    ...new Set(
      roles
        .filter((role): role is string => typeof role === "string")
        .filter((role) => !SENTENCE.test(role))
        .map((role) => oneLine(role, MISSING_ROLE_LENGTH))
        .filter((role) => role !== ""),
    ),
  ].slice(0, MISSING_ROLES_MAX);
}

export function StaffingProposalCard({
  card,
  missingRoles = [],
}: {
  card: Card;
  missingRoles?: string[];
}) {
  const view = useProposal(card.proposalId);
  // 读到之前只按种类说：标记里的标题是员工写的，服务端还没认过。
  const fallbackTitle = KIND_TITLE[card.kind];

  if (view.isPending)
    return (
      <CardShell
        proposalId={card.proposalId}
        status={null}
        title={fallbackTitle}
      >
        <p className="text-muted-foreground text-sm">正在读取这份提议…</p>
      </CardShell>
    );
  if (view.isError || !view.data)
    return (
      <CardShell
        proposalId={card.proposalId}
        status={null}
        title={fallbackTitle}
      >
        <p className="text-muted-foreground text-sm">
          读不到这份提议了，它可能不在你能看到的范围里。
        </p>
      </CardShell>
    );

  if (!view.data.canAct)
    return (
      <SummaryLine proposalId={card.proposalId} summary={view.data.summary} />
    );

  const { proposal } = view.data;
  const title = titleOf(proposal);
  const { steps, voided } = stepsOf(proposal);
  // 作废了的部分完成提议：仍然逐项给出做成了什么（做成的不回滚），只是不再重试。
  const settled =
    proposal.status === "applied" ||
    proposal.status === "partially_applied" ||
    (proposal.status === "discarded" && steps.length > 0);
  if (settled) return <ProposalResult proposal={proposal} title={title} />;
  if (isClosed(proposal.status))
    return (
      <CardShell
        proposalId={proposal.id}
        status={proposal.status}
        title={title}
      >
        <ClosedNote status={proposal.status} voided={voided} />
      </CardShell>
    );
  if (proposal.status === "applying")
    return (
      <CardShell proposalId={proposal.id} status="applying" title={title}>
        <p className="text-muted-foreground text-sm">正在执行，稍等…</p>
      </CardShell>
    );
  switch (proposal.kind) {
    case "employee":
      return <EmployeeProposal proposal={proposal} />;
    case "employee_change":
      return <EmployeeChangeProposal proposal={proposal} />;
    case "group":
      return <GroupProposal missingRoles={missingRoles} proposal={proposal} />;
    case "group_change":
      return <GroupChangeProposal proposal={proposal} />;
  }
}

/** 不看内容时的标题，与服务端摘要的泛称一致（`staffing/routes.ts`）。 */
const KIND_TITLE: Record<StaffingProposalKind, string> = {
  employee: "招聘员工",
  employee_change: "调整员工",
  group: "组建群组",
  group_change: "调整群组",
};

/** 新员工、新群用服务端草稿里的名字；改动类用泛称（改的是哪位、哪个群，卡片里写着）。 */
function titleOf(proposal: Proposal): string {
  if (proposal.kind === "employee" && proposal.draft.name.trim())
    return `招聘「${proposal.draft.name.trim()}」`;
  if (proposal.kind === "group" && proposal.draft.name.trim())
    return `组建群组「${proposal.draft.name.trim()}」`;
  return KIND_TITLE[proposal.kind];
}

const KIND_WORDS: Record<StaffingProposalKind, string> = {
  employee: "一个新员工",
  employee_change: "一份员工调整",
  group: "一个新群组",
  group_change: "一份群组调整",
};

/** 摘要里括号中的那句：还在等谁、做没做、作废还是过期。 */
function waitingWords(status: ProposalStatus, owner: string): string {
  switch (status) {
    case "pending":
      return `待${owner}确认`;
    case "applying":
      return "正在执行";
    case "applied":
      return `${owner}已确认`;
    case "partially_applied":
      return `${owner}已确认，部分完成`;
    case "discarded":
      return "已作废";
    case "expired":
      return "已过期";
  }
}

/** 别人看这段对话时的一行摘要：没有按钮，也不露出草稿内容。 */
function SummaryLine({
  proposalId,
  summary,
}: {
  proposalId: string;
  summary: ProposalSummary;
}) {
  const owner = summary.ownerName.trim();
  const butler = owner ? `${owner}的小管家` : "小管家";
  return (
    <p
      className={
        isClosed(summary.status)
          ? "my-2 text-muted-foreground text-sm opacity-60"
          : "my-2 text-muted-foreground text-sm"
      }
      data-staffing-proposal={proposalId}
      data-status={summary.status}
    >
      {`${butler}拟了${KIND_WORDS[summary.kind]}：${summary.title}（${waitingWords(summary.status, owner || "主人")}）`}
    </p>
  );
}
