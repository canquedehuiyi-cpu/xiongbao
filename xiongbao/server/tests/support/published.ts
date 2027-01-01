import type { AgentActor } from "../../src/agents/profile-types";
import { setRole } from "../../src/auth/roles";
import { createDatabase } from "../../src/db/client";
import { createTeamBots } from "../../src/team-bots/team-bots";
import { runAsTenant } from "../../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./database";
import { bindTestRoleWriter } from "./role-writer";

/**
 * Publishes an employee to the whole team as its owner does, who is made an administrator for it. On a
 * pool of its own: a role writer is bound to a pool once.
 */
export async function publishToTeam(
  owner: AgentActor,
  agentId: string,
): Promise<void> {
  const database = createDatabase(testDatabaseUrl(), TEST_POOL);
  const release = await bindTestRoleWriter(database);
  try {
    await runAsTenant("platform", () => setRole(database, owner.id, "admin"));
    await runAsTenant(owner.id, () =>
      createTeamBots({
        database,
        connectedServers: async () => new Set(),
      }).publish(owner, agentId, { audience: "team", emails: [], groups: [] }),
    );
  } finally {
    await release();
    await database.$client.close();
  }
}
