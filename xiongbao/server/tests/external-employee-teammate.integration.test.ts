import { afterAll, afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  createDroppedTurnNotices,
  dropTurnsOfOthers,
  endFollowedCard,
  TURN_OF_ANOTHERS_EMPLOYEE,
} from "../src/agents/acp/account-cut";
import { EXTERNAL_HIRER_ONLY } from "../src/agents/acp/external";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { HANDOFF_KIND, handoffRunId } from "../src/agents/handoff";
import { sayWhereTurnWasAsked } from "../src/agents/handoff-wiring";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createRuntimeAgentLoader } from "../src/agents/runtime-agents";
import { setRole } from "../src/auth/roles";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  auditEvents,
  tasks,
  threadRunEvents,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { teamBotAssignments } from "../src/db/schema/team-bots";
import { createThreadResultPoster } from "../src/devices/queued-results";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import {
  EXTERNAL_RETURNED,
  returnExternalEmployees,
} from "../src/team-bots/return-members-bots";
import { createTeamBots } from "../src/team-bots/team-bots";
import { runAsTenant } from "../src/tenant/context";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { publishedBefore } from "./support/published";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * 外部员工在招它的人自己的电脑上干活，同事的活到不了那台电脑，所以不能发布给团队。以前发布过的，服务器启动时退回招它的
 * 人，同事名下排着的活作废，在交代它的那个对话里说明。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const release = await bindTestRoleWriter(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const teamBots = createTeamBots({
  database,
  connectedServers: async () => new Set(),
});
const turns = createAcpTurnStore(database);
const projector = createTaskProjector(database);
const delivery = createDelivery(database);
const post = createThreadResultPoster({
  database,
  runner: new PostgresAgentRunner(database, projector),
});
/** As the server starts it (`index.ts`). */
const tellDropped = createDroppedTurnNotices({
  database,
  closeCard: (tenantId, runRef) =>
    projector.finished({
      tenantId,
      runRef,
      failed: true,
      onlyUnsettled: true,
    }),
  giveUpCard: endFollowedCard(database, delivery),
  tell: sayWhereTurnWasAsked(
    database,
    async ({ tenantId, agentId, threadId, id, text }) => {
      const outcome = await post({
        tenantId,
        origin: { botId: agentId, actorId: tenantId, threadId },
        runId: id,
        text,
      });
      // The transcript is written a moment after the run.
      await whenRunPersisted(id);
      return outcome !== "busy";
    },
  ),
});
const people: string[] = [];
const bots: string[] = [];

afterEach(async () => {
  for (const id of people)
    await runAsTenant(id, async () => {
      await database.delete(acpTurns).where(eq(acpTurns.tenantId, id));
      await database
        .delete(threadRunEvents)
        .where(eq(threadRunEvents.tenantId, id));
      await database.delete(threadRuns).where(eq(threadRuns.tenantId, id));
      await database.delete(threads).where(eq(threads.tenantId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
    });
  await runAsTenant("platform", async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database
      .delete(agentProfiles)
      .where(inArray(agentProfiles.agentId, bots));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, people));
  });
  people.length = 0;
  bots.length = 0;
});
afterAll(async () => {
  await release();
  await database.$client.close();
});

async function person(): Promise<AgentActor> {
  const id = `teammate-${randomUUID()}`;
  await runAsTenant(id, () =>
    database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name: "Test" }),
  );
  people.push(id);
  return { id, role: "user" };
}

async function bot(owner: AgentActor, name: string, external = false) {
  const { id } = await runAsTenant(owner.id, () =>
    profiles.create(owner, {
      name,
      title: "Tester",
      roleDescription: "Answer briefly.",
      visibility: "private",
    }),
  );
  bots.push(id);
  if (external)
    await runAsTenant("platform", () =>
      database
        .update(agents)
        .set({
          type: "device_acp",
          configuration: {
            deviceId: "laptop",
            harness: "claude-code",
            workdirRef: "fld_work",
          },
        })
        .where(eq(agents.id, id)),
    );
  return id;
}

const reaches = (who: AgentActor, agentId: string) =>
  runAsTenant(who.id, async () =>
    (await createRuntimeAgentLoader(database)(who)).some(
      ({ id }) => id === agentId,
    ),
  );
const atStart = () =>
  runAsTenant("platform", () => returnExternalEmployees(database));

test("an administrator cannot publish an external employee, and is not offered it", async () => {
  const hirer = await person();
  await runAsTenant("platform", () => setRole(database, hirer.id, "admin"));
  const external = await bot(hirer, "小码", true);
  const ordinary = await bot(hirer, "小助");

  await expect(
    runAsTenant(hirer.id, () =>
      teamBots.publish(hirer, external, {
        audience: "team",
        emails: [],
        groups: [],
      }),
    ),
  ).rejects.toThrow(EXTERNAL_HIRER_ONLY);
  expect(
    (await runAsTenant(hirer.id, () => teamBots.publishable(hirer))).map(
      ({ id }) => id,
    ),
  ).toEqual([ordinary]);
});

test("one published before goes back to its hirer at the start, on record with whom it was published to", async () => {
  const hirer = await person();
  const teammate = await person();
  const external = await bot(hirer, "小码", true);
  const ordinary = await bot(hirer, "小助");
  const audience = {
    audience: "people" as const,
    emails: [`${teammate.id}@example.test`],
    groups: ["研发"],
  };
  await publishedBefore(hirer, external, audience);
  await runAsTenant("platform", () =>
    database.insert(teamBotAssignments).values({
      agentId: external,
      groupName: "研发",
      assignedBy: hirer.id,
      tenantId: "team",
    }),
  );
  await runAsTenant(hirer.id, () =>
    teamBots.publish(hirer, ordinary, {
      audience: "team",
      emails: [],
      groups: [],
    }),
  );
  expect(await reaches(teammate, external)).toBeTrue();

  expect((await atStart()).returned).toContain(external);

  expect(await reaches(teammate, external)).toBeFalse();
  expect(await reaches(teammate, ordinary)).toBeTrue();
  expect(await reaches(hirer, external)).toBeTrue();
  const [stamps] = await runAsTenant(hirer.id, () =>
    database
      .select({ agent: agents.tenantId, profile: agentProfiles.tenantId })
      .from(agents)
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
      .where(eq(agents.id, external)),
  );
  expect(stamps).toEqual({ agent: hirer.id, profile: hirer.id });
  const [record] = await runAsTenant(hirer.id, () =>
    database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, external),
          eq(auditEvents.eventType, "team_bot.unpublished"),
        ),
      ),
  );
  expect(record?.payload).toMatchObject({
    name: "小码",
    reason: EXTERNAL_RETURNED,
    audience: "people",
    people: [teammate.id],
    groups: ["研发"],
    owner: hirer.id,
  });
  expect((await atStart()).returned).not.toContain(external);

  // Should it be allowed again: published to the same people it is as it was, its assignment too.
  await publishedBefore(hirer, external, audience);
  expect(await reaches(teammate, external)).toBeTrue();
  expect(
    await runAsTenant("platform", () =>
      database
        .select({ group: teamBotAssignments.groupName })
        .from(teamBotAssignments)
        .where(eq(teamBotAssignments.agentId, external)),
    ),
  ).toEqual([{ group: "研发" }]);
});

test("what colleagues had waiting for it is given up, and said where each was asked", async () => {
  const hirer = await person();
  const teammate = await person();
  const external = await bot(hirer, "小码", true);
  const assistant = await bot(teammate, "我的助手");
  await publishedBefore(hirer, external);

  const conversation = async (who: AgentActor, agentId: string) => {
    const id = `thread-${randomUUID()}`;
    await runAsTenant(who.id, () =>
      database.insert(threads).values({
        id,
        tenantId: who.id,
        agentId,
        messagesSnapshot: [
          { id: "u0", role: "user", content: "把发票导出做完" },
        ],
      }),
    );
    return id;
  };
  const waiting = async (
    who: AgentActor,
    threadId: string,
    card: { runRef: string; source: "chat" | "handoff"; channelRef: string },
  ) => {
    const turnId = randomUUID();
    await runAsTenant(who.id, () =>
      projector.opened({
        tenantId: who.id,
        title: "把发票导出做完",
        executorAgentId: external,
        ...card,
      }),
    );
    await turns.enqueue({
      tenantId: who.id,
      agentId: external,
      threadId,
      deviceId: "laptop",
      turnId,
      prompt: { content: [], runRef: card.runRef },
    });
    return turnId;
  };
  // In a conversation of their own with it.
  const direct = await conversation(teammate, external);
  await waiting(teammate, direct, {
    runRef: `run-${randomUUID()}`,
    source: "chat",
    channelRef: direct,
  });
  // With @, in their assistant's: a card that is followed.
  const mentioned = await conversation(teammate, assistant);
  const followed = `run-${randomUUID()}`;
  await waiting(teammate, mentioned, {
    runRef: followed,
    source: "chat",
    channelRef: mentioned,
  });
  await runAsTenant(teammate.id, () =>
    database
      .update(tasks)
      .set({ tracked: true, activeRunRef: followed })
      .where(eq(tasks.runRef, followed)),
  );
  // Handed on by the assistant, in a scratch conversation nobody reads; by a second try.
  const askedIn = await conversation(teammate, assistant);
  const key = `${randomUUID()}:${external}`;
  await runAsTenant(teammate.id, () =>
    database.insert(workItems).values({
      kind: HANDOFF_KIND,
      key,
      tenantId: teammate.id,
      attempts: 2,
      finishedAt: new Date(),
      payload: { toBotId: external, threadId: askedIn, actorId: teammate.id },
    }),
  );
  const scratch = await conversation(teammate, external);
  await waiting(teammate, scratch, {
    runRef: handoffRunId(key, 2),
    source: "handoff",
    channelRef: askedIn,
  });
  // The hirer's own stays.
  const own = await conversation(hirer, external);
  const kept = await waiting(hirer, own, {
    runRef: `run-${randomUUID()}`,
    source: "chat",
    channelRef: own,
  });

  await atStart();
  const toTell = await dropTurnsOfOthers(database);
  expect(toTell).toContain(teammate.id);
  expect(toTell).not.toContain(hirer.id);
  // Not told yet, as when the server went away in between: the next start still knows.
  expect(await dropTurnsOfOthers(database)).toContain(teammate.id);
  await tellDropped(teammate.id);
  expect(await dropTurnsOfOthers(database)).not.toContain(teammate.id);

  const lastIn = (threadId: string) =>
    runAsTenant(teammate.id, async () => {
      const [row] = await database
        .select({ messages: threads.messagesSnapshot })
        .from(threads)
        .where(eq(threads.id, threadId));
      const messages = row?.messages as { content?: unknown }[];
      return messages.at(-1)?.content;
    });
  const named = TURN_OF_ANOTHERS_EMPLOYEE.replace(
    "之前排队的这件活",
    "交给小码的这件活",
  );
  expect(await lastIn(direct)).toBe(TURN_OF_ANOTHERS_EMPLOYEE);
  expect(await lastIn(mentioned)).toBe(named);
  expect(await lastIn(askedIn)).toBe(named);
  expect(await lastIn(scratch)).toBe("把发票导出做完");

  const cards = await runAsTenant(teammate.id, () =>
    database
      .select({
        runRef: tasks.runRef,
        status: tasks.status,
        why: tasks.lastError,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, teammate.id)),
  );
  expect(cards.find(({ runRef }) => runRef === followed)).toMatchObject({
    status: "cancelled",
    why: TURN_OF_ANOTHERS_EMPLOYEE,
  });
  expect(
    cards
      .filter(({ runRef }) => runRef !== followed)
      .map(({ status }) => status),
  ).toEqual(["failed", "failed"]);
  const [hop] = await runAsTenant(teammate.id, () =>
    database
      .select({ lastError: workItems.lastError })
      .from(workItems)
      .where(eq(workItems.key, key)),
  );
  expect(hop?.lastError).toBe(TURN_OF_ANOTHERS_EMPLOYEE);
  expect((await turns.get(hirer.id, kept))?.status).toBe("queued");
});
