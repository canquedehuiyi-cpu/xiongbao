import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import { acpTurns, agentProfiles, agents } from "../../db/schema";
import { asPlatform, isPersonTenant, runAsTenant } from "../../tenant/context";

/**
 * What an external employee (`device_acp`) is to the rest of the server: only the hirer's, and only
 * for work somebody asks for (spec §1, 「不做」).
 *
 * UNATTENDED WORK IS REFUSED. A routine, proactive work (主动工作) or a wake-up would run it with
 * nobody there to answer its permission requests, so none can be made for it in this step: the
 * stores refuse them with {@link ExternalEmployeeWorkRefusedError}, which the routes answer 409.
 *
 * EXCEPT A GOAL ON TRIAL (外部员工接试运行职责, step 1). A trial run only reads and asks nobody: the
 * permission bridge lets reading through and refuses the rest, listing it in the result
 * (`trialAllows`). So a goal can be made for an external employee, on trial only, and taken off
 * trial never ({@link EXTERNAL_GOAL_TRIAL_ONLY}).
 */

/** Why an external employee takes no unattended work yet, in the words the screens show. */
export const EXTERNAL_UNATTENDED_REFUSAL =
  "外部员工现在只接有人发起的活（单聊、群里 @、别人转给它）和试运行的长期职责，例行任务、主动工作和定时唤醒还不能交给它。";

/** Why an external employee's goal stays on trial, in the words the screens show. */
export const EXTERNAL_GOAL_TRIAL_ONLY =
  "外部员工的长期职责目前只能试运行：它只读不动手，把本来要做的列在结果里。";

/**
 * 发布给团队以后，同事也能找它，可它在招它的人自己的电脑上干活：同事单独找它、把活转给它，那件活排在同事名下，
 * 谁的电脑都不会来接。群里不一样，群里的活排在招它的人名下。这里答为什么不接；归本人的、跑在云电脑上的答 null。
 */
export function outOfReach(
  employee: { name: string; ownerUserId: string | null; runtime?: string },
  person: string,
): string | null {
  return employee.ownerUserId === person || employee.runtime === "cloud"
    ? null
    : onlyInAGroup(employee.name);
}

const onlyInAGroup = (name: string) =>
  `${name}在招它的人自己的电脑上干活，单独找它、把活转给它都送不到那台电脑。请建一个群把它加进来，在群里 @ 它。`;

/**
 * 以前已经这样排下、永远等不到电脑的活（{@link outOfReach}）：说一声，再作废。对话正忙、没说成的留着，下次启动再来。
 */
export async function dropTurnsOutOfReach(
  database: Database,
  tell: (turn: {
    tenantId: string;
    agentId: string;
    threadId: string;
    turnId: string;
    prompt: unknown;
    text: string;
  }) => Promise<boolean>,
): Promise<void> {
  const waiting = await asPlatform(() =>
    database
      .select({
        tenantId: acpTurns.tenantId,
        agentId: acpTurns.agentId,
        threadId: acpTurns.threadId,
        turnId: acpTurns.turnId,
        prompt: acpTurns.prompt,
        name: agents.name,
      })
      .from(acpTurns)
      .innerJoin(agents, eq(agents.id, acpTurns.agentId))
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
      .where(
        and(
          eq(acpTurns.status, "queued"),
          eq(agents.type, "device_acp"),
          ne(agentProfiles.ownerUserId, acpTurns.tenantId),
          sql`${agents.configuration}->>'runtime' is distinct from 'cloud'`,
        ),
      ),
  );
  for (const { name, ...turn } of waiting) {
    const text = `之前排队的这件活一直没有开始，已经作废：${onlyInAGroup(name)}`;
    const told = await tell({ ...turn, text }).catch((error: unknown) => {
      console.error("work no computer takes could not be told", error);
      return false;
    });
    if (!told) continue;
    await runAsTenant(turn.tenantId, () =>
      database
        .update(acpTurns)
        .set({ status: "cancelled", updatedAt: sql`now()` })
        .where(
          and(eq(acpTurns.turnId, turn.turnId), eq(acpTurns.status, "queued")),
        ),
    );
  }
}

export class ExternalEmployeeWorkRefusedError extends Error {
  override name = "ExternalEmployeeWorkRefusedError";
  constructor(message: string = EXTERNAL_UNATTENDED_REFUSAL) {
    super(message);
  }
}

/**
 * Whether this Bot is an external employee, read in `tenantId`'s own frame. Only its hirer can see
 * its row, and only its hirer can hand it work, so anyone else reads "no" and is refused by the
 * access check that follows anyway.
 */
export async function isExternalEmployee(
  database: Database,
  tenantId: string,
  agentId: string,
): Promise<boolean> {
  const [row] = await runAsTenant(tenantId, () =>
    database
      .select({ type: agents.type })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1),
  );
  return row?.type === "device_acp";
}

/** Refuses unattended work for an external employee (see the header). */
export async function refuseExternalEmployeeWork(
  database: Database,
  tenantId: string,
  agentId: string,
): Promise<void> {
  if (await isExternalEmployee(database, tenantId, agentId))
    throw new ExternalEmployeeWorkRefusedError();
}

/** Which agent it is, as a group's other members may be told (`harness`, never its computer or rules). */
export type ExternalHarness = "codex" | "claude-code" | "hermes" | "custom";
const HARNESSES = new Set<ExternalHarness>([
  "codex",
  "claude-code",
  "hermes",
  "custom",
]);

/**
 * Which of these Bots are external employees, with their hirer and name. Read as `platform`, like
 * `ownerTenantsOfBots`: a group member's frame cannot see another member's private employee, and
 * only the answer (who hired it, what it is called) leaves. A deleted employee is not listed.
 */
export async function externalEmployeesAmong(
  database: Database,
  agentIds: readonly string[],
): Promise<
  Map<string, { hirer: string; name: string; harness: ExternalHarness }>
> {
  if (agentIds.length === 0) return new Map();
  const rows = await asPlatform(() =>
    database
      .select({
        id: agents.id,
        name: agents.name,
        tenantId: agents.tenantId,
        ownerUserId: agentProfiles.ownerUserId,
        configuration: agents.configuration,
      })
      .from(agents)
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
      .where(
        and(
          inArray(agents.id, [...agentIds]),
          eq(agents.type, "device_acp"),
          isNull(agentProfiles.deletedAt),
        ),
      ),
  );
  const found = new Map<
    string,
    { hirer: string; name: string; harness: ExternalHarness }
  >();
  // Always private: its row carries its hirer's tenant, and the profile names the same person.
  for (const row of rows)
    if (isPersonTenant(row.tenantId) && row.ownerUserId === row.tenantId) {
      const harness = (row.configuration as { harness?: unknown } | null)
        ?.harness;
      found.set(row.id, {
        hirer: row.tenantId,
        name: row.name,
        harness: HARNESSES.has(harness as ExternalHarness)
          ? (harness as ExternalHarness)
          : "custom",
      });
    }
  return found;
}

/** The hirer of an external employee, or null for any other Bot (or none). */
export async function externalHirerOf(
  database: Database,
  agentId: string,
): Promise<string | null> {
  return (
    (await externalEmployeesAmong(database, [agentId])).get(agentId)?.hirer ??
    null
  );
}
