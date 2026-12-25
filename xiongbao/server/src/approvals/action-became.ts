import { PRIVATE_SHARE_EFFECT } from "../proactive/private-share";
import type { ApprovalRecord } from "./types";

/**
 * 一个等本人决定的动作，后来到底做了没有。`unsure`：开始做了，但没有确认做成：出错了、做到一半进程没了、
 * 命令没跑成、还在等电脑上线，或者只是转交给了别的员工。
 */
export type ActionBecame = "done" | "unsure" | "not_done";

/** 电脑上的一步用 JSON 答：没成的、还排着队的，都不算做成。别的动作答的是一段话。 */
function confirmed(content: string): boolean {
  if (!content.startsWith("{")) return true;
  try {
    const step = JSON.parse(content) as Record<string, unknown>;
    return (
      step.ok !== false &&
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
