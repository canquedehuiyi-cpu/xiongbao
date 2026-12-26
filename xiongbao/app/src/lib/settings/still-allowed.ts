import {
  type Allowed,
  bothAllow,
  coversAllowed,
} from "@xiongbao/shared/rule-match";
import type { ApprovalInboxData, ApprovalRuleRow } from "@/lib/approvals";

/**
 * 撤销一项以后，还有哪些授权在管同样的事（2026-12-26 用户实测：两份授权叠着，撤销哪一份都还能用，页面却说下次
 * 会重新问）。只算现在有效的；说法由画它的地方写。
 */
export type StillAllowed = {
  /** 你自己的其他规则。 */
  rules: ApprovalRuleRow[];
  /** 管理员的团队规则，只有管理员能改。 */
  teamRules: ApprovalRuleRow[];
  /** 你在几段对话里单独允许过。 */
  conversations: number;
  /** 剩下的某一条规则把这一项整个包住：只撤销这一项，等于没有撤销。 */
  whole: boolean;
};

type Lists = Pick<
  ApprovalInboxData,
  "rules" | "teamRules" | "conversationGrants" | "team"
>;

export function stillAllowed(
  taken: Allowed & { id: string; threadId?: string },
  lists: Lists,
): StillAllowed {
  // 管理员关掉了个人规则时，你自己给的规则和对话里的允许都不生效。
  const own = lists.team?.customRulesEnabled !== false;
  const others = (rules: readonly ApprovalRuleRow[]) =>
    rules.filter((rule) => rule.behaviour === "allow" && rule.id !== taken.id);
  const rules = own
    ? others(lists.rules).filter((rule) => bothAllow(rule, taken))
    : [];
  // 团队规则不分是哪个账号。
  const teamRules = others(lists.teamRules)
    .map((rule) => ({ rule, as: { ...rule, account: taken.account } }))
    .filter(({ as }) => bothAllow(as, taken));
  // 一段对话里的允许只在那段对话里有效，所以撤销的是另一段对话里的允许时不算。
  const conversations =
    own && taken.threadId === undefined
      ? new Set(
          (lists.conversationGrants ?? [])
            .filter((grant) => bothAllow(grant, taken))
            .map((grant) => grant.threadId),
        ).size
      : 0;
  return {
    rules,
    teamRules: teamRules.map(({ rule }) => rule),
    conversations,
    whole:
      rules.some((rule) => coversAllowed(rule, taken)) ||
      teamRules.some(({ as }) => coversAllowed(as, taken)),
  };
}
