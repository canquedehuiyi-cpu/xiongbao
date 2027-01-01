import {
  DECLINED_BY_PERSON,
  HANDLED_BY_PERSON,
  MAY_HAVE_BEEN_DONE_SINCE,
  notDoneOnRecheck,
  OUTCOME_UNKNOWN,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { PRIVATE_SHARE_EFFECT } from "../proactive/private-share";
import { forEveryone } from "../xiongbao-account/sign-in";
import type { ApprovalRecord } from "./types";

/** 叫员工再做一次的答案。 */
const SAYS_DO_IT_AGAIN: ReadonlySet<string> = new Set([
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
]);

/**
 * 问过本人的一步，定了以后该怎么答。还没定的为 null。
 *
 * 平时这句话由接着说的那一轮写进对话。那一轮被本人的下一句话顶掉、一个字没出就断了、或者员工已经用不了了，
 * 对话里就没有它，而请求照样了结。给那一步补答案的（页面发下一句话以前，和不开页面的轮次）来取它，不用猜：
 * 了结不等于没做。
 */
export function answerOf({
  effect,
  status,
  decision,
  result,
  consumedAt,
}: Pick<ApprovalRecord, "status" | "decision" | "result" | "consumedAt"> & {
  effect: string;
}): string | null {
  // 本人拒绝了、自己做了：不用等服务器接着说。撤回的请求也记成 denied，但没有人拒绝它。
  if (decision === "deny") return DECLINED_BY_PERSON;
  if (decision === "handled") return HANDLED_BY_PERSON;
  const ended = status === "completed";
  if (!result) return ended ? OUTCOME_UNKNOWN : null;
  const { content, error } = result;
  const saysDoItAgain =
    SAYS_DO_IT_AGAIN.has(content) ||
    (!error && effect === PRIVATE_SHARE_EFFECT);
  // 做成了的，结果一存下就算数，不等接着说的那一轮：员工暂停着，它可能一直开不了头。没做成的等它去说，不抢着重做。
  if (!ended) return error || saysDoItAgain ? null : content;
  // 接着说的那一轮已经读过「再做一次」，可能照做了。再说一遍，就做两次。
  if (saysDoItAgain) return MAY_HAVE_BEEN_DONE_SINCE;
  // 动手以前就被挡下的，存的只是一句原因（「Use Bots is off.」）；原样答，会被当成做成了。
  if (error && !consumedAt && !content.startsWith("Not "))
    return notDoneOnRecheck(content);
  return content;
}

/** 服务器自己说没有做的那几句。员工或应用做成了答的话里也可能有一样的字，那是别人的内容，一个字不动。 */
const OURS = /^(?:Not done: |账号停用过，|这个账号的访问权限已被收回，)/;

/** 群里的一轮读到的答案：员工照着它回话，大家都看得见，所以不说谁的账号停用了。 */
export const answersInGroup = (
  answers: ReadonlyMap<string, string | null>,
): Map<string, string | null> =>
  new Map(
    [...answers].map(([call, answer]) => [
      call,
      answer !== null && OURS.test(answer) ? forEveryone(answer) : answer,
    ]),
  );
