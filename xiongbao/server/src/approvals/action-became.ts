import { HOST_OPERATION_FAILED } from "../host-access/tools";
import { PRIVATE_SHARE_EFFECT } from "../proactive/private-share";
import { CALLED_OFF, type CalledOff, notGoneOn } from "../threads/called-off";
import type { ApprovalRecord } from "./types";

/**
 * 一个等本人决定的动作，后来到底做了没有。`unsure`：开始做了，但没有确认做成：出错了、做到一半进程没了、
 * 命令没跑成、点了没看到效果、还在等电脑上线，或者只是转交给了别的员工。
 */
export type ActionBecame = "done" | "unsure" | "not_done";

/** What the person reads on one they took back after they had decided, with what had become of it by then. */
export const takenBackSince = (became: ActionBecame, why: CalledOff) => {
  // These two may have been before the decision.
  const then = why === "over" || why === "resting" ? "" : "之后";
  return {
    not_done: `还没轮到这一步，${CALLED_OFF[why]}，所以没有执行，之后也不会自动执行。需要的话请重新发起。`,
    done: `这一步已经执行了，${then}${CALLED_OFF[why]}，所以没有接着做后面的。`,
    unsure: `这一步已经开始执行，但没有确认结果，请先核对。${then}${CALLED_OFF[why]}，所以没有接着做后面的。`,
  }[became];
};

/** The same of a turn that was to go on with the decision. The step they said no to, or never decided on, was not to be done. */
export const turnTakenBack = (
  request: Parameters<typeof actionBecame>[0],
  why: CalledOff,
) =>
  request.decision && request.decision !== "deny"
    ? takenBackSince(actionBecame(request), why)
    : notGoneOn(why);

/** 电脑上的一步用 JSON 答：没成的、还排着队的，都不算做成。别的动作答的是一段话，出错的大多已经记成了 `error`。 */
function confirmed(content: string): boolean {
  if (!content.startsWith("{"))
    return !content.startsWith(HOST_OPERATION_FAILED);
  try {
    const step = JSON.parse(content) as Record<string, unknown>;
    return (
      step.ok !== false &&
      // 本机应用自己说没成；桌面上点了，没看到效果。
      step.isError !== true &&
      step.delivery !== "unverified" &&
      step.queued !== true &&
      step.timedOut !== true &&
      (typeof step.exitCode !== "number" || step.exitCode === 0)
    );
  } catch {
    return true;
  }
}

export function actionBecame({
  action,
  status,
  decision,
  result,
}: Pick<
  ApprovalRecord,
  "action" | "status" | "decision" | "result"
>): ActionBecame {
  if (decision === "handled") return "done";
  // 允许分享私密内容，只是让员工再发一次，自己什么都没发。
  if (status !== "consumed" || action.effect === PRIVATE_SHARE_EFFECT)
    return "not_done";
  return result &&
    result.error === undefined &&
    !action.toolRef.startsWith("bot/") &&
    confirmed(result.content)
    ? "done"
    : "unsure";
}
