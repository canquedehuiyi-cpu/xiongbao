import { client } from "@/lib/client";
import { grantPlugin } from "@/lib/plugins/mutations";
import { appKeyOf, type PluginsPage } from "@/lib/plugins/queries";
import type { MarketItem } from "../../../../shared/plugin-market";

/**
 * 「装给员工」：按市场项的动作分派到现有接口，逐位顺序提交。单位被拒不中断，原因取服务器的 `error`。
 *
 * 两个都是普通的异步函数，不带缓存、不失效：成功后由调用方失效 `marketKeys.page()` 和
 * `pluginKeys.all`（见 `./queries`）。
 */
export type InstallOutcome = {
  done: string[];
  refused: { agentId: string; reason: string }[];
};

const enc = encodeURIComponent;

/** 一个应用的全部操作引用（`<应用>/<工具>`），整个应用的授予要逐个点名。 */
async function toolRefsOf(app: string): Promise<string[]> {
  const page = (await (
    await client("/api/plugins", { fallback: "读不到应用列表。" })
  ).json()) as PluginsPage;
  const server = page.servers?.find((entry) => appKeyOf(entry) === app);
  const refs = server?.tools?.map((tool) => tool.ref) ?? [];
  if (refs.length === 0) throw new Error("读不到这个应用的操作。");
  return refs;
}

async function eachBot(
  agentIds: string[],
  write: (agentId: string) => Promise<unknown>,
): Promise<InstallOutcome> {
  const outcome: InstallOutcome = { done: [], refused: [] };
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
  // 整个应用的操作引用，一批只读一次。
  let refsOf: Promise<string[]> | undefined;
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
        return (agentId) =>
          client(`/api/plugins/for/${enc(agentId)}/apps/${app}/give`, {
            method: add ? "POST" : "DELETE",
            fallback,
          });
      case "listed":
      case "admin":
        return async (agentId) => {
          refsOf ??= toolRefsOf(item.ref);
          const refs = await refsOf;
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
    done: [...added.done, ...removed.done],
    refused: [...added.refused, ...removed.refused],
  };
}

/** 向管理员申请：每位员工一条。类型（启用还是授予）由服务端定。 */
export async function requestInstall(
  item: MarketItem,
  agentIds: string[],
): Promise<InstallOutcome> {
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

/** 一批结束时的一句话：「已装给 A、B；C 没装上：原因。」全成功时「已装给 A、B。」 */
export function outcomeSentence(
  outcome: InstallOutcome,
  names: Map<string, string>,
): string {
  const name = (agentId: string) => names.get(agentId) ?? agentId;
  const done = outcome.done.map(name).join("、");
  if (outcome.refused.length === 0) return `已装给 ${done}。`;
  const first = outcome.refused[0];
  const failed = `${outcome.refused.map((entry) => name(entry.agentId)).join("、")} 没装上：${first?.reason ?? ""}`;
  return outcome.done.length === 0 ? `${failed}` : `已装给 ${done}；${failed}`;
}
