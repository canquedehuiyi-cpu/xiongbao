import { AsyncLocalStorage } from "node:async_hooks";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { withoutAsking } from "../approvals/service";
import type { AuditInitiator } from "../audit";

/**
 * 熊宝手机端派来的一轮，在轮次运行器里和主人自己的对话隔开：
 *
 *  - 工具只有这一轮给的那几件（查资料是搜索和读网页，写文档一件都没有），碰不到电脑、已连接的应用、文件和
 *    别的员工（`index.ts` 的 `phoneTaskTurnRunner`）。
 *  - 不带主人的记忆、分身的信息来源和当前项目（`agents/agent-resolver.ts`），轮结束后也不从里面学东西
 *    （`threads/postgres-runner.ts`）：手机上的要求可能夹着别人的聊天内容。
 *  - 不开审批卡：没人在旁边答。
 */
const INITIATOR_PREFIX = "phone-task:";
/** 手机任务的对话编号都以它开头。 */
export const THREAD_PREFIX = "phone-task-";

export function phoneTaskInitiator(taskId: string): AuditInitiator {
  return { kind: "routine", id: `${INITIATOR_PREFIX}${taskId}` };
}

export function isPhoneTaskInitiator(
  initiator: AuditInitiator | undefined | null,
): boolean {
  if (!initiator) return false;
  if (initiator.kind === "handoff")
    return isPhoneTaskInitiator(initiator.origin);
  return (
    initiator.kind === "routine" && initiator.id.startsWith(INITIATOR_PREFIX)
  );
}

export const phoneTaskThread = (taskId: string, attempt: number) =>
  `${THREAD_PREFIX}${taskId}-${attempt}`;

export const isPhoneTaskThread = (threadId: string) =>
  threadId.startsWith(THREAD_PREFIX);

const current = new AsyncLocalStorage<readonly HeadlessTool[]>();

export function inPhoneTaskTurn<T>(
  tools: readonly HeadlessTool[],
  work: () => Promise<T>,
): Promise<T> {
  return current.run(tools, () => withoutAsking(work));
}

/** 这一轮给的工具；不在手机任务里就没有。 */
export const phoneTaskToolsNow = (): readonly HeadlessTool[] =>
  current.getStore() ?? [];
