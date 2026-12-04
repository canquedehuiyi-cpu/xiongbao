import { client } from "@/lib/client";
import { grantPlugin } from "@/lib/plugins/mutations";
import type { MarketItem } from "../../../../shared/plugin-market";

/**
 * 「装给员工」：按市场项的动作分派到现有接口，逐位顺序提交。单位被拒不中断，原因取服务器的 `error`。
 *
 * 两个都是普通的异步函数，不带缓存、不失效：成功后由调用方失效 `marketKeys.page()` 和
 * `pluginKeys.all`（见 `./queries`）。
 */
export type BatchOutcome = {
  done: string[];
  refused: { agentId: string; reason: string }[];
};

/**
 * 一次「安装到员工」的结果：装上的、拿掉的分开记，被拒的记是哪一边，句子才能说清给谁装上了、从谁身上
 * 拿掉了。
 */
export type InstallOutcome = {
  added: string[];
  removed: string[];
  refused: { agentId: string; change: "add" | "remove"; reason: string }[];
};

const enc = encodeURIComponent;

async function eachBot(
  agentIds: string[],
  write: (agentId: string) => Promise<unknown>,
): Promise<BatchOutcome> {
  const outcome: BatchOutcome = { done: [], refused: [] };
  for (const agentId of agentIds) {
    try {
      await write(agentId);
      outcome.done.push(agentId);
    } catch (thrown) {
      outcome.refused.push({
        agentId,
        reason: thrown instanceof Error ? thrown.message : String(thrown),
      });
    }
  }
  return outcome;
}

/** 把这一项装到 `change.add` 的员工上，从 `change.remove` 的员工上拿掉。 */
export async function applyInstall(
  item: MarketItem,
  change: { add: string[]; remove: string[] },
): Promise<InstallOutcome> {
  if (item.action.kind !== "install")
    throw new Error(`市场项 ${item.ref} 不能直接安装（${item.action.kind}）。`);
  const via = item.action.via;
  const app = enc(item.ref);
  const fallback = "这位员工的设置没能修改。";
  const writeFor = (add: boolean): ((agentId: string) => Promise<unknown>) => {
    switch (via) {
      case "skill":
        return (agentId) =>
          add
            ? grantPlugin({ kind: "skill", ref: item.ref, agentId })
            : client(
                `/api/plugins/grants?kind=skill&ref=${enc(item.ref)}&agentId=${enc(agentId)}`,
                { method: "DELETE", fallback },
              );
      case "give":
        return async (agentId) => {
          const path = `/api/plugins/for/${enc(agentId)}/apps/${app}/give`;
          if (add) return client(path, { method: "POST", fallback });
          // 收回只动主人自己给的那些；管理员给的、批准给的留着，服务器照样答 200 `{revoked: []}`。
          // 什么都没收回就是没拿掉，照实算作没成。
          const revoked = await client<unknown>(path, "revoked", {
            method: "DELETE",
            fallback,
          });
          if (!Array.isArray(revoked) || revoked.length === 0)
            throw new Error("这个应用不是你装上的，到员工装配页里改。");
          return revoked;
        };
      case "listed":
      case "admin":
        return async (agentId) => {
          // 整个应用一起装：按市场条目带来的全部操作引用提交。
          const refs = item.toolRefs;
          if (refs.length === 0) throw new Error("这个应用还没有可装的动作。");
          return client(`/api/plugins/for/${enc(agentId)}/apps/${app}/grants`, {
            method: "POST",
            body: add ? { add: refs, remove: [] } : { add: [], remove: refs },
            fallback,
          });
        };
      default: {
        const unreachable: never = via;
        throw new Error(`未知的安装方式：${String(unreachable)}`);
      }
    }
  };
  const added = await eachBot(change.add, writeFor(true));
  const removed = await eachBot(change.remove, writeFor(false));
  return {
    added: added.done,
    removed: removed.done,
    refused: [
      ...added.refused.map((entry) => ({ ...entry, change: "add" as const })),
      ...removed.refused.map((entry) => ({
        ...entry,
        change: "remove" as const,
      })),
    ],
  };
}

/** 向管理员申请：每位员工一条。类型（启用还是授予）由服务端定。 */
export async function requestInstall(
  item: MarketItem,
  agentIds: string[],
): Promise<BatchOutcome> {
  if (item.action.kind !== "request")
    throw new Error(`市场项 ${item.ref} 不是申请项（${item.action.kind}）。`);
  return eachBot(agentIds, (agentId) =>
    client("/api/plugins/access-requests", {
      method: "POST",
      body: { agentId, app: item.ref },
      fallback: "申请没能提交。",
    }),
  );
}

/**
 * 一批结束时说的话，分成成功的和没成的两句，各自用「；」连起各段、以「。」结尾，没有的那句为 `null`：
 * `done`「已装给 A、B；已从 C 拿掉。」，`failed`「D 没装上：原因；没能从 E 拿掉：原因。」每一边的原因取第一条。
 * 分开给，是为了界面只把没成的那句标红。
 */
export function outcomeParts(
  outcome: InstallOutcome,
  names: Map<string, string>,
): { done: string | null; failed: string | null } {
  const list = (agentIds: string[]) =>
    agentIds.map((agentId) => names.get(agentId) ?? agentId).join("、");
  // 服务器的原因自带句号；拼进一句里先去掉，整句最后统一加一个。
  const reasonOf = (change: "add" | "remove") =>
    (
      outcome.refused.find((entry) => entry.change === change)?.reason ?? ""
    ).replace(/[。.]+$/, "");
  const refusedOn = (change: "add" | "remove") =>
    outcome.refused
      .filter((entry) => entry.change === change)
      .map((entry) => entry.agentId);
  const sentence = (clauses: string[]) =>
    clauses.length > 0 ? `${clauses.join("；")}。` : null;

  const done: string[] = [];
  if (outcome.added.length > 0) done.push(`已装给 ${list(outcome.added)}`);
  if (outcome.removed.length > 0)
    done.push(`已从 ${list(outcome.removed)} 拿掉`);
  const failed: string[] = [];
  const notAdded = refusedOn("add");
  if (notAdded.length > 0)
    failed.push(`${list(notAdded)} 没装上：${reasonOf("add")}`);
  const notRemoved = refusedOn("remove");
  if (notRemoved.length > 0)
    failed.push(`没能从 ${list(notRemoved)} 拿掉：${reasonOf("remove")}`);
  return { done: sentence(done), failed: sentence(failed) };
}
