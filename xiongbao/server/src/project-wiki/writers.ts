import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Database } from "../db/client";
import { agentProfiles, agents, projectContextBindings } from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import type { Project } from "../projects/store";
import { runAsTenant } from "../tenant/context";

/**
 * 谁能给一个项目写说明书（规格 §5.2，计划里写明的出入）：这个人自己是主人的、没删的内置员工（私有的和
 * 他自己发布的）；专属某位员工的项目只列那一位。默认是在这台设备上选用了这个项目的那位。
 *
 * 只列自己的员工：网关按员工主人的设备找机器，别人的员工读不到这个项目。只列内置员工：别的框架的员工
 * 在自己的端点上跑，工具名单、读取守门、固定项目、轻量模型都管不到它。
 */
export async function writersFor(
  database: Database,
  personId: string,
  project: Project,
): Promise<{
  agents: { id: string; name: string }[];
  defaultAgentId: string | null;
}> {
  return runAsTenant(personId, async () => {
    const rows = await database
      .select({ id: agents.id, name: agentProfiles.title })
      .from(agents)
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
      .where(
        and(
          or(eq(agents.tenantId, personId), eq(agents.tenantId, TEAM_TENANT)),
          eq(agents.type, "built_in"),
          eq(agentProfiles.ownerUserId, personId),
          isNull(agentProfiles.deletedAt),
          ...(project.scope === "agent"
            ? [eq(agents.id, project.agentId ?? "")]
            : []),
        ),
      )
      .orderBy(asc(agentProfiles.title), asc(agents.id));
    const ids = rows.map((row) => row.id);
    const bound =
      ids.length === 0
        ? []
        : await database
            .select({ agentId: projectContextBindings.agentId })
            .from(projectContextBindings)
            .where(
              and(
                eq(projectContextBindings.tenantId, personId),
                eq(projectContextBindings.deviceId, project.deviceId),
                eq(projectContextBindings.projectId, project.id),
                inArray(projectContextBindings.agentId, ids),
              ),
            );
    const boundIds = new Set(bound.map((row) => row.agentId));
    return {
      agents: rows,
      defaultAgentId: ids.find((id) => boundIds.has(id)) ?? null,
    };
  });
}
