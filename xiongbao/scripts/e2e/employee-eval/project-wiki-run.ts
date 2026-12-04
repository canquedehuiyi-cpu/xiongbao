/**
 * 项目说明书对比题的「中间一步」：第一次（没有说明书）做完后，建一个本机目录项目、让这位员工生成说明书、把它设成这位员工的
 * 当前项目，再做第二次。走的都是产品自己的接口：`POST /api/projects`（本地来源只要 `rootRef` 和 `writable`，目录名由设备报）、`POST /api/project-wiki/projects/:id/run`（202）、
 * 轮询 `GET /api/project-wiki/projects/:id` 到 `status.state` 是 `ready`、`PUT /api/projects/current`。
 *
 * 说明书只在设备模式下有、只有内置员工能写，所以要一台配对好的设备（`EVAL_WIKI_DEVICE_ID`）和这台设备上登记好的、指向
 * 题目目录的根（`EVAL_WIKI_ROOT_REF`）；没给就直接报错，不拿别的东西充数。
 */

import { isRootRef } from "../../../shared/projects";

type Reply = { status: number; body: unknown };
export type WikiApi = (
  method: "GET" | "POST" | "PUT",
  path: string,
  data?: unknown,
) => Promise<Reply>;

export type WikiStatus = { state?: string; [key: string]: unknown };

/** `shared/project-wiki.ts` 的 `ProjectWikiState`：none | queued | running | incomplete | ready；`incomplete` 是停下了但没写全，不会再变。 */
const FAILED_STATES = ["incomplete"];

export async function generateWiki(deps: {
  api: WikiApi;
  agentId: string;
  deviceId: string;
  rootRef: string;
  /** 轮询间隔和最长等多久（毫秒）；测试里缩短。 */
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ projectId: string; state: string }> {
  const { api, agentId, deviceId, rootRef } = deps;
  const pollMs = deps.pollMs ?? 5000;
  const timeoutMs = deps.timeoutMs ?? 20 * 60_000;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;

  if (!isRootRef(rootRef))
    throw new Error(
      "EVAL_WIKI_ROOT_REF 要是设备上登记目录的引用（fld_ 开头加 22 个字符）",
    );
  const created = await api("POST", "/api/projects", {
    deviceId,
    scope: "public",
    name: "评测：笔记应用",
    description: "有无项目说明书的对比题用的小仓库",
    source: { kind: "local", rootRef, writable: true },
  });
  const projectId = (created.body as { project?: { id?: string } } | null)
    ?.project?.id;
  if (created.status !== 201 || !projectId)
    throw new Error(`建项目失败：HTTP ${created.status}`);

  const started = await api(
    "POST",
    `/api/project-wiki/projects/${projectId}/run`,
    { agentId },
  );
  if (started.status !== 202)
    throw new Error(`开始生成说明书失败：HTTP ${started.status}`);

  const deadline = now() + timeoutMs;
  let state = "";
  while (now() < deadline) {
    const polled = await api("GET", `/api/project-wiki/projects/${projectId}`);
    state =
      (polled.body as { status?: WikiStatus } | null)?.status?.state ?? "";
    if (state === "ready") break;
    if (FAILED_STATES.includes(state))
      throw new Error(`说明书没生成好：状态 ${state}`);
    await sleep(pollMs);
  }
  if (state !== "ready")
    throw new Error(`等说明书超时：最后的状态 ${state || "未知"}`);

  const chosen = await api("PUT", "/api/projects/current", {
    deviceId,
    agentId,
    projectId,
  });
  if (chosen.status !== 200)
    throw new Error(`设成当前项目失败：HTTP ${chosen.status}`);
  return { projectId, state };
}
