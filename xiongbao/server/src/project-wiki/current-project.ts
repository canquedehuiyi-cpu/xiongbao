import type { MachineTarget, ProjectForPrompt } from "../projects/context";
import { pinnedProjectFor } from "../projects/pin";
import { runAsTenant } from "../tenant/context";
import { wikiIndexSection } from "./index-section";
import type { ProjectWikiStore } from "./store";

/**
 * 一轮开工时提示词里的当前项目，带上项目说明书目录（规格 §5.4）。
 *
 * 目录只给项目主人本人的运行：员工的动作去的设备是这一轮的人自己的（`machine.tenantId === actorId`），
 * 项目也是他的。同事用主人发布的团队员工，动作仍去主人的设备、提示词照样说当前项目，但书是主人的知识库，
 * 不给。写说明书的那一轮（员工被固定在项目上，`projects/pin.ts`）不给目录：那一轮正在写它。
 *
 * 只在设备模式：云端模式没有设备，也就没有当前项目。读目录出错只丢目录，不丢项目这一段。
 */
export function currentProjectLoader(deps: {
  tenantRuntime: "cloud" | "device";
  /** What the prompt says about the coworker's project (`currentProjectForPrompt`). */
  forPrompt: (botId: string) => Promise<ProjectForPrompt | null>;
  /** The machine the coworker's actions go to, or null for none. */
  machineOf: (botId: string) => Promise<MachineTarget | null>;
  wiki: Pick<ProjectWikiStore, "index">;
}): (actorId: string) => (botId: string) => Promise<ProjectForPrompt | null> {
  return (actorId) => async (botId) => {
    if (deps.tenantRuntime !== "device") return null;
    const project = await deps.forPrompt(botId);
    if (!project || pinnedProjectFor(botId)) return project;
    if (project.ownerTenantId !== actorId) return project;
    const machine = await deps.machineOf(botId);
    if (machine?.tenantId !== actorId) return project;
    try {
      // In the owner's own frame, whatever frame (or none) the caller runs in.
      const index = await runAsTenant(actorId, () =>
        deps.wiki.index(actorId, project.projectId),
      );
      if (index && index.pages.length > 0)
        return {
          ...project,
          wiki: wikiIndexSection(index.pages, index.lessons),
        };
    } catch (error) {
      console.error({
        error: "project_wiki_index_read_failed",
        context: {
          operation: "currentProjectLoader",
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        },
        timestamp: new Date().toISOString(),
      });
    }
    return project;
  };
}
