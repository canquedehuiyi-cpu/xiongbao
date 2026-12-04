import type { AgentActor, AgentProfile } from "./profile-types";

export function canAccessAgent(
  actor: AgentActor,
  agent: AgentProfile,
): boolean {
  if (agent.deletedAt !== null) return false;

  return (
    agent.visibility === "public" ||
    agent.ownerUserId === actor.id ||
    actor.role === "admin"
  );
}

/**
 * 员工是不是系统的（包里带来的，没人能改）：属于一个部署包，且不是包里给每个人的个人起步员工（个人起步员工
 * 是可以改的默认值）。资料读出时（`mapProfile`）与能力市场列员工时（插件 store 的 `botsHere`）共用这一条。
 */
export function isSystemOwned(row: {
  packageId: string | null;
  configuration: unknown;
}): boolean {
  return (
    row.packageId !== null &&
    (row.configuration as { personalStarter?: boolean } | null)
      ?.personalStarter !== true
  );
}

export function canManageAgent(
  actor: AgentActor,
  agent: Pick<AgentProfile, "systemOwned" | "deletedAt" | "ownerUserId">,
): boolean {
  if (agent.systemOwned || agent.deletedAt !== null) return false;

  return agent.ownerUserId === actor.id || actor.role === "admin";
}

export const canRunAgent = canAccessAgent;

/**
 * Whether this person may act as this Bot.
 *
 * Injected rather than imported, so a surface that acts as a Bot depends on the question and not on
 * the agents table. It also keeps the answer in one place: the store's read path already filters on
 * {@link canAccessAgent}, so asking it is the same rule the roster and the runtime already apply,
 * rather than a second copy that can drift from them.
 */
export type BotAccessCheck = (
  /** The whole actor, not just the id: an administrator reaches every Bot, and a role tells us. */
  actor: AgentActor,
  botId: string,
) => Promise<boolean>;
