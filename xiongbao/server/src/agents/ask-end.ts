/**
 * 问到人就停：员工的 `ask_person` 把问题送到了人之后，下一步工具关掉，只让它用自己的话把问题说出来，这一轮随之结束；
 * 对方回答后作为下一轮接着做（toolkit 的 `last-step.ts` 里 `answersOnLastStep` 的 `answersAfter`）。
 *
 * 实测里员工问完都没停下，有的紧接着就按自己的猜测把对方的文件改了；`ask_person` 结果里的「问完就停」只是一句话。
 * 问题没送到（结果是拒绝的话）不算问过，照常往下。「职责」跑的问题本来就挂起运行、等回答原地续跑
 * （`coordination-wiring.ts`），走不到这里。
 *
 * 部署开关 `XIONGBAO_ASK_ENDS_TURN=off` 回到原样。默认开。
 *
 * A LEAF MODULE: it imports only from `shared/`, so the model runtime's wiring (`copilot.ts`) can
 * read it without pulling in the escalation tool and what it reaches.
 */
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { resultText } from "@xiongbao/shared/tool-result";

export const ASK_ENDS_TURN_ENV = "XIONGBAO_ASK_ENDS_TURN";

/** 开着吗：默认开，只有明确写 `off` 才关。 */
export function askEndsTurnOn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[ASK_ENDS_TURN_ENV]?.trim().toLowerCase() !== "off";
}

/** The tool a Bot asks a person with; `escalation.ts` names it the same (checked by a test). */
const ASK_TOOL = "ask_person";

/** 这个工具结果是不是「问题送到了人」：`ask_person` 返回以 `Put to ` 开头的那句。 */
export function askedPerson(toolName: string, result: string): boolean {
  return toolName === ASK_TOOL && resultText(result).startsWith(PUT_TO);
}
