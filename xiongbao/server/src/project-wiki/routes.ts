import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Project, ProjectStore } from "../projects/store";
import { AccountCutError } from "../xiongbao-account/sign-in";
import {
  NO_PROJECT,
  NOT_A_WRITER,
  ProjectWikiRefusal,
  type ProjectWikiRunner,
} from "./runner";
import type { writersFor } from "./writers";

/**
 * `/api/project-wiki`（只在设备模式下挂）：项目主人看说明书的进度、选员工、开始生成或更新。
 *
 *   GET  /projects/:projectId          说明书现在的状态
 *   GET  /projects/:projectId/writers  能写说明书的员工，和默认的那位
 *   POST /projects/:projectId/run      { agentId }：开始生成或更新，答 202
 *
 * 只有本人经 `requireUser` 进来，项目按本人自己的帧读：不是自己的项目一律「找不到」。
 */
export function createProjectWikiRoutes(deps: {
  runner: ProjectWikiRunner;
  projects: Pick<ProjectStore, "get">;
  writers: (
    personId: string,
    project: Project,
  ) => ReturnType<typeof writersFor>;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/projects/:projectId", deps.requireUser, async (context) => {
    const personId = context.var.actor.id;
    const project = await deps.projects.get(
      personId,
      context.req.param("projectId"),
    );
    if (!project) return context.json({ error: NO_PROJECT }, 404);
    return context.json({
      status: await deps.runner.status(personId, project.id),
    });
  });

  routes.get(
    "/projects/:projectId/writers",
    deps.requireUser,
    async (context) => {
      const personId = context.var.actor.id;
      const project = await deps.projects.get(
        personId,
        context.req.param("projectId"),
      );
      if (!project) return context.json({ error: NO_PROJECT }, 404);
      return context.json(await deps.writers(personId, project));
    },
  );

  routes.post("/projects/:projectId/run", deps.requireUser, async (context) => {
    const personId = context.var.actor.id;
    const project = await deps.projects.get(
      personId,
      context.req.param("projectId"),
    );
    if (!project) return context.json({ error: NO_PROJECT }, 404);
    const body = (await context.req.json().catch(() => ({}))) as {
      agentId?: unknown;
    };
    const agentId = typeof body.agentId === "string" ? body.agentId : "";
    const { agents } = await deps.writers(personId, project);
    if (!agents.some((agent) => agent.id === agentId))
      return context.json({ error: NOT_A_WRITER }, 403);
    try {
      const status = await deps.runner.start(personId, project.id, agentId);
      return context.json({ status }, 202);
    } catch (error) {
      if (error instanceof AccountCutError)
        return context.json({ error: error.message }, 409);
      if (!(error instanceof ProjectWikiRefusal)) throw error;
      return context.json({ error: error.message }, error.status);
    }
  });

  return routes;
}
