import { eq } from "drizzle-orm";
import type { AgentActor } from "../../src/agents/profile-types";
import { setRole } from "../../src/auth/roles";
import { createDatabase } from "../../src/db/client";
import { agents } from "../../src/db/schema";
import { createTeamBots } from "../../src/team-bots/team-bots";
import { runAsTenant } from "../../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./database";
import { bindTestRoleWriter } from "./role-writer";

/**
 * An external employee as an older server published it: its owner, who is made an administrator for it,
 * publishes it while it still passes for an ordinary one. On a pool of its own: a role writer is bound to
 * a pool once.
 */
export async function publishedBefore(
  owner: AgentActor,
  agentId: string,
  to: { audience: "team" | "people"; emails: string[]; groups: string[] } = {
    audience: "team",
    emails: [],
    groups: [],
  },
): Promise<void> {
  const database = createDatabase(testDatabaseUrl(), TEST_POOL);
  const release = await bindTestRoleWriter(database);
  const is = (type: "built_in" | "device_acp") =>
    runAsTenant("platform", () =>
      database.update(agents).set({ type }).where(eq(agents.id, agentId)),
    );
  try {
    await runAsTenant("platform", () => setRole(database, owner.id, "admin"));
    await is("built_in");
    await runAsTenant(owner.id, () =>
      createTeamBots({
        database,
        connectedServers: async () => new Set(),
      }).publish(owner, agentId, to),
    );
    await is("device_acp");
  } finally {
    await release();
    await database.$client.close();
  }
}
