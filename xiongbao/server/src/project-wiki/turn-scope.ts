import { AsyncLocalStorage } from "node:async_hooks";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { withoutAsking } from "../approvals/service";
import type { AuditInitiator } from "../audit";
import { withPinnedProject } from "../projects/pin";

/**
 * 项目说明书的一轮（Task 4）：员工没人盯着、给一个项目读代码写说明书的那一轮，在轮次运行器里的三个口子。
 *
 *  - 轻量模型：发起者是 `{ kind: "routine", id: "project-wiki:<jobId>" }`，`agents/light-model.ts` 认这个
 *    前缀，这一轮就用员工设置里的轻量模型（没设照旧用平时的）。
 *  - 只挂指定工具：员工只带 {@link PROJECT_WIKI_ALLOWED_TOOLS} 里的工具，协作工具（找别的员工、找人、
 *    子代理）一概不带（`index.ts` 的 `projectWikiTurnRunner`、`agents/agent-resolver.ts` 的 `toolAllowList`）。
 *  - 固定项目：轮里员工的文件动作和提示词里的项目都是任务的那个项目，不看员工当前的绑定（`projects/pin.ts`）。
 *
 * 另外，轮里的动作一律不开审批卡：按规则要问的直接拒（`withoutAsking`），没人在旁边答。
 */

export const PROJECT_WIKI_INITIATOR_PREFIX = "project-wiki:";

/** 说明书一轮的线程 id 前缀（`project-wiki-<jobId>`）：轮结束后的复盘、记忆提取都跳过这些线程。 */
export const PROJECT_WIKI_THREAD_PREFIX = "project-wiki-";

/** 只读的四个文件工具：员工手里对应 runner 的 `files.list / glob / grep / read`。 */
export const PROJECT_WIKI_READ_TOOLS = [
  "computer_list_files",
  "computer_glob",
  "computer_grep",
  "computer_read_file",
] as const;

/** 写说明书的两个工具（Task 5 建）。 */
export const PROJECT_WIKI_WRITE_TOOLS = [
  "plan_project_wiki",
  "write_project_wiki_page",
] as const;

/** 说明书一轮里员工能带的全部工具。 */
export const PROJECT_WIKI_ALLOWED_TOOLS: ReadonlySet<string> = new Set<string>([
  ...PROJECT_WIKI_READ_TOOLS,
  ...PROJECT_WIKI_WRITE_TOOLS,
]);

export type ProjectWikiTurn = {
  jobId: string;
  projectId: string;
  ownerUserId: string;
  agentId: string;
  /** 这一轮员工带的工具，由发起这一轮的代码按任务建好（Task 5）。 */
  tools: readonly HeadlessTool[];
};

/** 说明书一轮的发起者。 */
export function projectWikiInitiator(jobId: string): AuditInitiator {
  return { kind: "routine", id: `${PROJECT_WIKI_INITIATOR_PREFIX}${jobId}` };
}

/** 这是不是说明书一轮的发起者（转手的看最初是谁发起的）。 */
export function isProjectWikiInitiator(
  initiator: AuditInitiator | undefined | null,
): boolean {
  if (!initiator) return false;
  if (initiator.kind === "handoff")
    return isProjectWikiInitiator(initiator.origin);
  return (
    initiator.kind === "routine" &&
    "id" in initiator &&
    typeof initiator.id === "string" &&
    initiator.id.startsWith(PROJECT_WIKI_INITIATOR_PREFIX)
  );
}

/** 这个线程是不是说明书的一轮。 */
export function isProjectWikiThread(threadId: string): boolean {
  return threadId.startsWith(PROJECT_WIKI_THREAD_PREFIX);
}

const current = new AsyncLocalStorage<ProjectWikiTurn>();

/**
 * 在说明书一轮的范围里跑 `work`：记下这一轮（{@link projectWikiTurnNow}），把员工固定在任务的项目上，
 * 并且轮里任何动作都不开审批卡。
 */
export function inProjectWikiTurn<T>(
  turn: ProjectWikiTurn,
  work: () => Promise<T>,
): Promise<T> {
  return current.run(turn, () =>
    withPinnedProject({ projectId: turn.projectId, botId: turn.agentId }, () =>
      withoutAsking(work),
    ),
  );
}

/** 此刻所在的说明书一轮；不在轮里答 undefined。 */
export function projectWikiTurnNow(): ProjectWikiTurn | undefined {
  return current.getStore();
}
