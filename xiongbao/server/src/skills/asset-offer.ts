import { type ApprovalGate, currentApprovalContext } from "../approvals/types";
import type { AuditInitiator } from "../audit";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { Database } from "../db/client";
import { toolNameFor } from "../plugins/store";
import {
  failedCall,
  type GrantedTool,
  parametersFor,
  vendorAnswer,
} from "../plugins/tools";
import { SKILL_ASSET_TOOL_NAMES } from "./assets-store";
import { callTool, holdsSkillWithAssets, listTools } from "./read-tool";

/**
 * 读技能附件的两个工具（`skills/list_skill_assets`、`skills/read_skill_asset`），自动给持有带附件技能的员工
 * （v0.2.21 验收第 07 条，用例 32）。
 *
 * 技能正文末尾的附件清单（`tenant-package-capabilities.ts` 的 `skillAssetManifest`）叫员工用这两个工具读，可原来它们
 * 要管理员在「连接」里单独授予 `skills/<工具名>`，没授予的员工手上根本没有，正文指着的模板它读不到。读附件不给员工
 * 增加任何能力：它只能读它已经持有的技能随附的文件，和读那条技能的正文是同一件事。
 *
 * 所以这里是「装载时给」，不是「授予」：不写 `plugin_grants`，不经插件商店的授予判定，审计页、授权页上这个连接的
 * 授予状态照旧只反映管理员做的授予。安全闸门在调用这一层，一个字不改：`read-tool.ts` 的 `callTool` 每次调用都复查
 * 这位员工持有它点名的那条技能（`plugin_grants` kind='skill'），所以自动给的工具读不到别的技能的附件。
 *
 * 名字和 ref 与明确授予时一样（`mcp__skills__<工具名>`、`skills/<工具名>`），所以正文里那句「用 skills/list_skill_assets
 * 读」对得上，工具权限里关掉 `skills/<工具名>` 的规则照旧生效（`index.ts` 的 `loadToolsForActor` 按 ref 滤）。已经被
 * 明确授予的那一个（在 `already` 里）不再给第二份：明确授予的走插件商店，带它的审批与审计。
 *
 * 审批闸门也和明确授予时同一道（Codex 审 #53）：插件商店的 `callTool` 在调用前问 `approvalGate`，本人或团队给
 * `skills/read_skill_asset` 设的「先问」规则在那里生效；这里用同样的 toolRef、effect（读）与 scope（ref 的第一段
 * `skills`）问它，被拒就不读，已经决定过的照旧重放，读完把结果交回闸门。
 *
 * 不排在 `search_tools` 后面（没有 `searchable`）：正文点名叫它用，排在检索后面它就得先搜一次；两个定义很小，而且只有
 * 持有带附件技能的员工才带着。
 */

const SERVER = "skills";

export async function skillAssetToolsFor(deps: {
  database: Database;
  botId: string;
  actorId: string;
  initiator?: AuditInitiator;
  /** 这一轮已经有的工具（明确授予的应用工具）：其中已有的那个不再给。 */
  already: readonly { ref: string }[];
  /** 插件商店调用前问的那道审批闸门；没有（测试、没开审批的部署）就不问。 */
  approvalGate?: ApprovalGate;
}): Promise<GrantedTool[]> {
  const have = new Set(deps.already.map((tool) => tool.ref));
  const missing = SKILL_ASSET_TOOL_NAMES.filter(
    (name) => !have.has(`${SERVER}/${name}`),
  );
  if (missing.length === 0) return [];
  try {
    if (!(await holdsSkillWithAssets(deps.database, deps.botId))) return [];
  } catch {
    // 读不到就不给，这一轮照旧跑：少两个读附件的工具不该让整轮失败。不记抛出的值，数据库错误里可能有连接信息或行内容。
    console.error({
      error: "skill_asset_offer_failed",
      context: { agentId: deps.botId },
      timestamp: new Date().toISOString(),
    });
    return [];
  }
  const listed = await listTools();
  return listed
    .filter((tool) => (missing as readonly string[]).includes(tool.name))
    .map((tool) => {
      const ref = `${SERVER}/${tool.name}`;
      return {
        name: toolNameFor(ref),
        ref,
        reads: true as const,
        ...(deps.initiator ? { initiator: deps.initiator } : {}),
        description: tool.description ?? "",
        parameters: parametersFor(
          (tool.inputSchema ?? {}) as Record<string, unknown>,
        ),
        execute: async (args: unknown) => {
          // 和插件商店的调用一样：不是对象的就不是一组参数，交给工具自己说。
          const callArgs =
            args && typeof args === "object" && !Array.isArray(args)
              ? (args as Record<string, unknown>)
              : {};
          try {
            const approval = await deps.approvalGate?.({
              actorId: deps.actorId,
              botId: deps.botId,
              toolRef: ref,
              effect: "read",
              scope: SERVER,
              args: callArgs,
              target: {
                serverId: SERVER,
                toolName: tool.name,
                url: `builtin://${SERVER}`,
                effect: "read",
              },
              continuation: currentApprovalContext(),
            });
            if (approval && "replay" in approval)
              return vendorAnswer(
                approval.replay as { text: string; isError: boolean },
              );
            const result = await callTool(
              {
                url: `builtin://${SERVER}`,
                botId: deps.botId,
                actorId: deps.actorId,
              },
              tool.name,
              callArgs,
            );
            await approval?.complete(result);
            return vendorAnswer(result);
          } catch (error) {
            if (error instanceof HeadlessToolSuspension) throw error;
            return failedCall(error);
          }
        },
      };
    });
}
