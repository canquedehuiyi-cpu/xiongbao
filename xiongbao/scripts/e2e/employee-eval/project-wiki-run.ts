/**
 * 项目说明书对比题跑起来要的几步，走的都是产品自己的接口。
 *
 * 说明书只在设备模式下有、只有内置员工能写、读的是设备上登记的文件夹，所以评测要一台配对到这次评测服务器的设备：
 * `pairWikiDevice` 用 `POST /api/devices/pair` 取配对码，交给评测脚本起的真 runner（`bun runner/src/index.ts --pair`），
 * 再轮询 `GET /api/devices` 到这台设备在线、报上了题目目录的引用。
 *
 * 两次都给员工设当前项目（项目根就是这一次的题目目录），条件只差有没有说明书：
 *   - 第一次 `useProject`：`POST /api/projects`（本地来源只要 `rootRef` 和 `writable`）、`PUT /api/projects/current`。
 *   - 第二次 `generateWiki`：建项目、`POST /api/project-wiki/projects/:id/run`（202）、轮询
 *     `GET /api/project-wiki/projects/:id` 到 `status.state` 是 `ready`、再设成当前项目。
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

type ProjectInput = { api: WikiApi; deviceId: string; rootRef: string };

/** 在设备的题目目录上建一个本地文件夹项目（员工可写），答项目 id。 */
async function createProject({
  api,
  deviceId,
  rootRef,
}: ProjectInput): Promise<string> {
  if (!isRootRef(rootRef))
    throw new Error(
      "题目目录的引用不对：要是设备上登记目录的引用（fld_ 开头加 22 个字符）",
    );
  const created = await api("POST", "/api/projects", {
    deviceId,
    scope: "public",
    name: "评测：笔记应用",
    description: "找答案的题用的小仓库",
    source: { kind: "local", rootRef, writable: true },
  });
  const projectId = (created.body as { project?: { id?: string } } | null)
    ?.project?.id;
  if (created.status !== 201 || !projectId)
    throw new Error(`建项目失败：HTTP ${created.status}`);
  return projectId;
}

/** 把项目设成这位员工的当前项目：员工的文件工具和命令都以项目根为根。 */
async function chooseProject(
  api: WikiApi,
  deviceId: string,
  agentId: string,
  projectId: string,
) {
  const chosen = await api("PUT", "/api/projects/current", {
    deviceId,
    agentId,
    projectId,
  });
  if (chosen.status !== 200)
    throw new Error(`设成当前项目失败：HTTP ${chosen.status}`);
}

/** 第一次（没有说明书）：建项目、设成这位员工的当前项目，不生成说明书。 */
export async function useProject(
  deps: ProjectInput & { agentId: string },
): Promise<{ projectId: string }> {
  const projectId = await createProject(deps);
  await chooseProject(deps.api, deps.deviceId, deps.agentId, projectId);
  return { projectId };
}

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
  const { api, agentId, deviceId } = deps;
  const pollMs = deps.pollMs ?? 5000;
  const timeoutMs = deps.timeoutMs ?? 20 * 60_000;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;

  const projectId = await createProject(deps);
  const started = await api(
    "POST",
    `/api/project-wiki/projects/${projectId}/run`,
    { agentId },
  );
  if (started.status !== 202)
    throw new Error(`开始生成说明书失败：HTTP ${started.status}`);

  const deadline = now() + timeoutMs;
  let state = "";
  let note = "";
  while (now() < deadline) {
    const polled = await api("GET", `/api/project-wiki/projects/${projectId}`);
    const status = (polled.body as { status?: WikiStatus } | null)?.status;
    state = status?.state ?? "";
    note = typeof status?.note === "string" ? status.note : "";
    if (state === "ready") break;
    if (FAILED_STATES.includes(state))
      throw new Error(
        `说明书没生成好：状态 ${state}${note ? `（${note}）` : ""}`,
      );
    await sleep(pollMs);
  }
  if (state !== "ready")
    throw new Error(`等说明书超时：最后的状态 ${state || "未知"}`);

  await chooseProject(api, deviceId, agentId, projectId);
  return { projectId, state };
}

type Device = {
  id?: unknown;
  online?: unknown;
  roots?: Array<{ ref?: unknown }>;
};

/**
 * 配对评测的设备：取一个配对码交给 `startRunner`（评测脚本用它起真 runner），再等到有一台在线的设备报上了
 * `refs` 里的每一个题目目录。答这台设备在服务器上的 id（建项目、设当前项目用的那个）。
 */
export async function pairWikiDevice(deps: {
  api: WikiApi;
  /** 题目目录在 runner 上登记后的引用（`--add-root` 打出来的）。 */
  refs: string[];
  startRunner: (code: string) => void | Promise<void>;
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ deviceId: string }> {
  const { api, refs } = deps;
  const pollMs = deps.pollMs ?? 1000;
  const timeoutMs = deps.timeoutMs ?? 2 * 60_000;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const minted = await api("POST", "/api/devices/pair");
  const code = (minted.body as { code?: unknown } | null)?.code;
  if (minted.status !== 201 || typeof code !== "string")
    throw new Error(`取配对码失败：HTTP ${minted.status}`);
  await deps.startRunner(code);
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const listed = await api("GET", "/api/devices");
    const devices =
      (listed.body as { devices?: Device[] } | null)?.devices ?? [];
    const ready = devices.find(
      (device) =>
        device.online === true &&
        typeof device.id === "string" &&
        refs.every((ref) =>
          (device.roots ?? []).some((root) => root.ref === ref),
        ),
    );
    if (ready) return { deviceId: ready.id as string };
    await sleep(pollMs);
  }
  throw new Error(
    "等设备上线超时：runner 没有连上评测服务器，或没报上题目目录",
  );
}

/**
 * 这道题的题目目录，在 `EVAL_WIKI_ROOT_DIR` 下、事先就知道：第 n 对（只有一对时不带）第一次是 `lookup-a`，第二次是
 * `lookup-b`（多对时 `lookup-p2-a` 这样）。目录名不提题名和「第几次」，员工看到的路径不透露在比较什么。
 */
export function wikiRunDir(
  pair: { index: number; total: number },
  round: "first" | "second",
): string {
  const pairPart = pair.total > 1 ? `-p${pair.index}` : "";
  return `lookup${pairPart}-${round === "first" ? "a" : "b"}`;
}

/** runner 的数据目录：在 `EVAL_WIKI_ROOT_DIR` 下，不和题目目录互相包含（runner 不许把文件夹登记在自己的文件上）。 */
export const WIKI_RUNNER_DATA_DIR = ".runner";

/** `dir` 是不是 `parent` 本身或在它下面（按路径段比，`/home/runner-wiki` 不在 `/home/runner` 下）。 */
const within = (dir: string, parent: string) => {
  const base = parent.replace(/\/+$/, "") || "/";
  return dir === base || dir.startsWith(base === "/" ? "/" : `${base}/`);
};

/**
 * 跑项目说明书题要的 `EVAL_WIKI_ROOT_DIR`：绝对路径，题目目录都放在它下面；这道题要设备模式，所以只能单独点名跑，
 * 不和别的题一起。它要给隔离的员工用户读写，所以不能在 `outside` 里的任何一个目录下（作业用户的 home、检出目录：
 * 那里对员工用户关着）。不对就答一句为什么（评测脚本据此拒绝启动）。
 */
export function wikiRootDirFrom(
  env: Record<string, string | undefined>,
  tasks: readonly string[],
  outside: readonly string[] = [],
): { ok: true; dir: string } | { ok: false; reason: string } {
  if (tasks.length !== 1)
    return {
      ok: false,
      reason:
        "project-wiki 要在设备模式下跑，只能单独点名（EVAL_TASKS=project-wiki），不和别的题一起",
    };
  const dir = env.EVAL_WIKI_ROOT_DIR?.trim() ?? "";
  if (!dir)
    return {
      ok: false,
      reason:
        "project-wiki 要设 EVAL_WIKI_ROOT_DIR：一个本机目录的绝对路径，题目目录和评测起的 runner 都放在它下面",
    };
  if (!dir.startsWith("/"))
    return {
      ok: false,
      reason: `EVAL_WIKI_ROOT_DIR 要是绝对路径（现在是 ${dir}）`,
    };
  const chosen = dir.replace(/\/+$/, "") || "/";
  const closed = outside.find((parent) => parent && within(chosen, parent));
  if (closed)
    return {
      ok: false,
      reason: `EVAL_WIKI_ROOT_DIR（${chosen}）不能在 ${closed} 下面：runner 以隔离的员工用户运行，那里它进不去。放到 /opt/xbeval/wiki 这样的位置`,
    };
  return { ok: true, dir: chosen };
}
