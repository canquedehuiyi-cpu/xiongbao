import { afterAll, afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  createDroppedTurnNotices,
  DROPPED_TURN,
  dropAcpTurnsOf,
  dropTurnsOfOthers,
  endFollowedCard,
  HOP_OF_ANOTHERS_EMPLOYEE,
  TURN_OF_ANOTHERS_EMPLOYEE,
  TURN_OF_REMOVED_COMPUTER,
  TURN_WITHOUT_ITS_HIRER,
} from "../src/agents/acp/account-cut";
import { createAcpGroupTurn, DeviceAcpAgent } from "../src/agents/acp/agent";
import { createAcpDelivery } from "../src/agents/acp/delivery";
import {
  EXTERNAL_HIRER_ONLY,
  externalEmployeesAmong,
  externalHirerOf,
} from "../src/agents/acp/external";
import { createLeftWork, LEFT_WORK } from "../src/agents/acp/left-work";
import { acpPromptOf, createAcpTurnStore } from "../src/agents/acp/turns";
import { HANDOFF_KIND, handoffRunId } from "../src/agents/handoff";
import { sayWhereTurnWasAsked } from "../src/agents/handoff-wiring";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import {
  createRuntimeAgentLoader,
  loadDeviceAcpEmployee,
} from "../src/agents/runtime-agents";
import { setRole } from "../src/auth/roles";
import {
  createGroupConversations,
  createGroupStore,
} from "../src/channels/group";
import { createGroupRoster } from "../src/channels/group-roster";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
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
import { endAskedElsewhere } from "../src/devices/asked-elsewhere";
import { createThreadResultPoster } from "../src/devices/queued-results";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { createDelivery } from "../src/tasks/delivery";
import { createNudgeRuns } from "../src/tasks/nudge-run";
import { createTaskProjector } from "../src/tasks/projector";
import {
  EXTERNAL_RETURNED,
  returnExternalEmployees,
} from "../src/team-bots/return-members-bots";
import { createTeamBots } from "../src/team-bots/team-bots";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_QUEUED } from "../src/tenant/voided";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { forEveryone } from "../src/xiongbao-account/sign-in";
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
const identity = createThreadIdentity("teammate-test");
const channelStore = createChannelStore(database, profiles, identity);
const groupStore = createGroupStore(database, () => identity.mint());
/** What an employee answers in a group; an external one's computer is off. */
const answers = new Map<string, string>();
const rounds = createAcpDelivery({
  delivery,
  gate: {
    checkEvidence: async () => ({ ok: false as const, reason: "x" }),
  },
  dispatched: async () => false,
});
const atComputer = createAcpGroupTurn({
  turns,
  relay: { resumeQueued: async () => 0 },
  channel: { isReachable: () => false },
  employeeFor: (id) =>
    runAsTenant("platform", () => loadDeviceAcpEmployee(database, id)),
  delivery: rounds,
});
const groups = createGroupConversations({
  store: groupStore,
  queue: createWorkQueue(database),
  owner: "teammate-test",
  roster: createGroupRoster({
    actorFor: async (id) => ({ id, role: "user" }),
    channel: (actor, id) => channelStore.get(actor, id),
    profile: (actor, id) => profiles.get(actor, id),
    externalEmployees: (ids) => externalEmployeesAmong(database, ids),
    members: (id) => groupStore.members(id),
  }),
  runTurn: async (input) => {
    const said = answers.get(input.agentId);
    return said === undefined ? atComputer(input) : { replyText: said };
  },
  board: projector,
  delivery,
  canUseBot: async () => true,
  caps: { maxDepth: 1, maxPerRun: 2 },
  mayAddress: async () => true,
  auditStore: { insert: async () => undefined },
  externalHirer: (id) => externalHirerOf(database, id),
  activity: (turn, agentId, text, sourceId, fixed) =>
    channelStore.recordActivity(
      { id: turn.ownerUserId, role: "user" },
      turn.channelId,
      { text, agentId, at: new Date(), ...(fixed ? { fixed } : {}) },
      { id: sourceId },
    ),
});
/** In the group it was asked in, or in their own conversation. */
const say = async (
  line: Parameters<typeof groups.sayFixed>[0] & { tenantId: string },
) => {
  const { tenantId, agentId, threadId, id, text } = line;
  if (await runAsTenant(tenantId, () => groups.sayFixed(line))) return true;
  const outcome = await post({
    tenantId,
    origin: { botId: agentId, actorId: tenantId, threadId },
    runId: id,
    text,
  });
  // The transcript is written a moment after the run.
  await whenRunPersisted(id);
  return outcome !== "busy";
};
/** As the server starts it (`index.ts`). */
const notices: Parameters<typeof createDroppedTurnNotices>[0] = {
  database,
  closeCard: (tenantId, runRef) =>
    projector.finished({
      tenantId,
      runRef,
      failed: true,
      onlyUnsettled: true,
    }),
  giveUpCard: endFollowedCard(delivery),
  tell: sayWhereTurnWasAsked(database, say),
};
const tellDropped = createDroppedTurnNotices(notices);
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
  answers.clear();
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
      .select({
        payload: auditEvents.payload,
        startedBy: auditEvents.initiatorKind,
      })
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
  expect(record?.startedBy).toBe("deployment");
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
  // Taken from their assistant and handed over to it: the card no longer names the round that queued it.
  const handedOver = await conversation(teammate, external);
  const handover = `run-${randomUUID()}`;
  await waiting(teammate, handedOver, {
    runRef: handover,
    source: "chat",
    channelRef: handedOver,
  });
  const opened = `run-${randomUUID()}`;
  await runAsTenant(teammate.id, () =>
    database
      .update(tasks)
      .set({ tracked: true, runRef: opened, threadRef: handedOver })
      .where(eq(tasks.runRef, handover)),
  );
  const [taken] = await runAsTenant(teammate.id, () =>
    database
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.runRef, opened)),
  );
  // As that round leaves it once the work is in the queue.
  await delivery.runEnded(teammate.id, taken?.id ?? "", {
    runId: handover,
    failed: false,
  });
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

  const named = TURN_OF_ANOTHERS_EMPLOYEE.replace(
    "之前排队的这件活",
    "交给小码的这件活",
  );
  expect(await lastIn(teammate, direct)).toBe(TURN_OF_ANOTHERS_EMPLOYEE);
  expect(await lastIn(teammate, mentioned)).toBe(named);
  expect(await lastIn(teammate, handedOver)).toBe(TURN_OF_ANOTHERS_EMPLOYEE);
  expect(await lastIn(teammate, askedIn)).toBe(
    HOP_OF_ANOTHERS_EMPLOYEE.replace("转交出去的这件活", "交给小码的这件活"),
  );
  expect(await lastIn(teammate, scratch)).toBe("把发票导出做完");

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
  const ofFollowed = (runRef: string | null) =>
    runRef === followed || runRef === opened;
  expect(
    cards
      .filter(({ runRef }) => ofFollowed(runRef))
      .map(({ status, why }) => ({ status, why })),
  ).toEqual(
    Array(2).fill({ status: "cancelled", why: TURN_OF_ANOTHERS_EMPLOYEE }),
  );
  expect(
    cards
      .filter(({ runRef }) => !ofFollowed(runRef))
      .map(({ status }) => status),
  ).toEqual(["failed", "failed"]);
  const [hop] = await runAsTenant(teammate.id, () =>
    database
      .select({ lastError: workItems.lastError })
      .from(workItems)
      .where(eq(workItems.key, key)),
  );
  expect(hop?.lastError).toBe(HOP_OF_ANOTHERS_EMPLOYEE);
  expect((await turns.get(hirer.id, kept))?.status).toBe("queued");
});

test("a server that ends while it tells them leaves the rest to the next start", async () => {
  const hirer = await person();
  const teammate = await person();
  const external = await bot(hirer, "小码", true);
  for (let n = 0; n < 3; n += 1)
    await turns.enqueue({
      tenantId: teammate.id,
      agentId: external,
      threadId: `thread-${randomUUID()}`,
      deviceId: "laptop",
      turnId: randomUUID(),
      prompt: { content: [] },
    });
  await dropTurnsOfOthers(database);

  // It goes away in the middle of the first one.
  const saying = Promise.withResolvers<void>();
  void createDroppedTurnNotices({
    ...notices,
    tell: () => {
      saying.resolve();
      return new Promise(() => undefined);
    },
  })(teammate.id);
  await saying.promise;

  expect(await dropTurnsOfOthers(database)).toContain(teammate.id);
  const told: string[] = [];
  await createDroppedTurnNotices({
    ...notices,
    tell: async ({ threadId }) => {
      told.push(threadId);
      return true;
    },
  })(teammate.id);
  expect(new Set(told).size).toBe(2);
});

test("asked in a colleague's group its hirer is not in: given up, said there, and theirs to take it out of", async () => {
  const hirer = await person();
  const teammate = await person();
  const external = await bot(hirer, "小码", true);
  const assistant = await bot(teammate, "我的助手");
  const other = await bot(teammate, "另一位助手");
  await publishedBefore(hirer, external);
  const askedInGroup = async (withHirer: boolean) => {
    const channel = await runAsTenant(teammate.id, () =>
      channelStore.create(teammate, [external, assistant, other], {
        shared: true,
      }),
    );
    if (withHirer)
      await runAsTenant(teammate.id, () =>
        groups.addMember(teammate.id, channel.id, {
          email: `${hirer.id}@example.test`,
        }),
      );
    const threadId = await runAsTenant(teammate.id, () =>
      groupStore.thread(teammate.id, channel.id, external),
    );
    const runId = `run-${randomUUID()}`;
    await runAsTenant(teammate.id, async () => {
      await projector.opened({
        tenantId: teammate.id,
        title: "看下构建为什么失败",
        executorAgentId: external,
        source: "chat",
        channelRef: threadId,
        runRef: runId,
      });
      await atComputer({
        agentId: external,
        threadId,
        instruction: "看下构建为什么失败",
        runId,
      });
    });
    return {
      channelId: channel.id,
      after: async () => {
        const [turn] = await runAsTenant(hirer.id, () =>
          database
            .select({ status: acpTurns.status })
            .from(acpTurns)
            .where(eq(acpTurns.threadId, threadId)),
        );
        const [card] = await runAsTenant(teammate.id, () =>
          database
            .select({ status: tasks.status })
            .from(tasks)
            .where(eq(tasks.runRef, runId)),
        );
        const { messages } = await runAsTenant(teammate.id, () =>
          groups.list(teammate.id, channel.id),
        );
        return {
          turn: turn?.status,
          card: card?.status,
          said: messages.map(({ text }) => text),
        };
      },
    };
  };
  const alone = await askedInGroup(false);
  const together = await askedInGroup(true);

  await atStart();
  const toTell = await dropTurnsOfOthers(database);
  expect(toTell).toContain(hirer.id);
  await tellDropped(hirer.id);

  expect(await alone.after()).toEqual({
    turn: "cancelled",
    card: "failed",
    said: [TURN_WITHOUT_ITS_HIRER],
  });
  // The hirer is in this one: done on their computer, and answered there.
  expect(await together.after()).toEqual({
    turn: "queued",
    card: "running",
    said: [],
  });

  await runAsTenant(teammate.id, () =>
    groups.removeBots(teammate.id, alone.channelId, [external]),
  );
  expect(
    await runAsTenant(teammate.id, () => groupStore.bots(alone.channelId)),
  ).not.toContain(external);
  await expect(
    runAsTenant(teammate.id, () =>
      groups.removeBots(teammate.id, together.channelId, [external]),
    ),
  ).rejects.toThrow("外部员工只能由招它的人移出群组");
});

/** What a group's page shows, and what its cards say: whose, how it stands, and why. */
const inGroup = async (owner: AgentActor, channelId: string) => {
  const { messages } = await runAsTenant(owner.id, () =>
    groups.list(owner.id, channelId),
  );
  const cards = await Promise.all(
    people.map((id) =>
      runAsTenant(id, () =>
        database
          .select({
            of: tasks.tenantId,
            by: tasks.executorAgentId,
            status: tasks.status,
            why: tasks.lastError,
          })
          .from(tasks)
          .where(eq(tasks.tenantId, id)),
      ),
    ),
  );
  return { said: messages.map(({ text }) => text), cards: cards.flat() };
};
/** Somebody writes to an employee there, and everyone who is asked has answered. */
/** The last that was said in a conversation of theirs. */
const lastIn = (who: AgentActor, threadId: string) =>
  runAsTenant(who.id, async () => {
    const [row] = await database
      .select({ messages: threads.messagesSnapshot })
      .from(threads)
      .where(eq(threads.id, threadId));
    const messages = row?.messages as { content?: unknown }[];
    return messages.at(-1)?.content;
  });
const writes = async (
  who: AgentActor,
  channelId: string,
  agentId: string,
  text: string,
) => {
  await runAsTenant(who.id, () =>
    groups.send(who.id, channelId, { id: `m-${randomUUID()}`, text, agentId }),
  );
  while (await groups.sweep());
};
const queuedOf = (hirer: AgentActor, agentId: string) =>
  runAsTenant(hirer.id, () =>
    database
      .select({ status: acpTurns.status })
      .from(acpTurns)
      .where(eq(acpTurns.agentId, agentId)),
  );

for (const whose of ["a colleague's", "the hirer's own"] as const)
  test(`handed over by another employee in ${whose} group: given up, and the group is told`, async () => {
    const hirer = await person();
    const owner = whose === "the hirer's own" ? hirer : await person();
    const external = await bot(hirer, "小码", true);
    const assistant = await bot(owner, "我的助手");
    if (owner !== hirer) await publishedBefore(hirer, external);
    answers.set(assistant, "@小码 看下构建为什么失败");
    const channel = await runAsTenant(owner.id, () =>
      channelStore.create(owner, [external, assistant], { shared: true }),
    );
    await writes(owner, channel.id, assistant, "@我的助手 安排一下");
    expect(await queuedOf(hirer, external)).toEqual([{ status: "queued" }]);

    if (owner === hirer) {
      await runAsTenant(hirer.id, () =>
        dropAcpTurnsOf(database, { tenantId: hirer.id, deviceId: "laptop" }),
      );
      await tellDropped(hirer.id);
    } else {
      await serverStarts();
    }

    expect(await queuedOf(hirer, external)).toEqual([{ status: "cancelled" }]);
    const why = forEveryone(
      owner === hirer ? TURN_OF_REMOVED_COMPUTER : TURN_WITHOUT_ITS_HIRER,
    );
    const { said, cards } = await inGroup(owner, channel.id);
    expect(said.filter((text) => text.includes("已经作废"))).toEqual([why]);
    expect(said.at(-1)).toBe(why);
    expect(
      cards.filter(({ by }) => by === external).map(({ status }) => status),
    ).not.toContain("running");
  });

/** A colleague's group; its hirer is in it, and brought the employee. Never published. */
const brought = async () => {
  const hirer = await person();
  const teammate = await person();
  const external = await bot(hirer, "小码", true);
  const assistant = await bot(teammate, "我的助手");
  const other = await bot(teammate, "另一位助手");
  const channel = await runAsTenant(teammate.id, () =>
    channelStore.create(teammate, [assistant, other], { shared: true }),
  );
  await runAsTenant(teammate.id, () =>
    groups.addMember(teammate.id, channel.id, {
      email: `${hirer.id}@example.test`,
    }),
  );
  await runAsTenant(hirer.id, () =>
    groups.addBots(hirer.id, channel.id, [external]),
  );
  const work = () =>
    runAsTenant(hirer.id, () =>
      database
        .select()
        .from(acpTurns)
        .where(eq(acpTurns.agentId, external))
        .orderBy(acpTurns.createdAt),
    );
  return {
    hirer,
    teammate,
    external,
    asks: (text: string) => writes(teammate, channel.id, external, text),
    work,
    statuses: async () => (await work()).map(({ status }) => status),
    /** The hirer's, and followed: nudged until it is over. */
    cards: async () =>
      (await inGroup(teammate, channel.id)).cards.filter(
        ({ by }) => by === external,
      ),
    /** The computer is on for a moment, and takes on what waits. */
    begins: async () => {
      const [turn] = await work();
      if (!turn) throw new Error("nothing waits");
      await turns.claim(hirer.id, turn.turnId);
      await turns.setStatus(hirer.id, turn.turnId, "running");
      await rounds.started({
        tenantId: hirer.id,
        agentId: external,
        threadId: turn.threadId,
        runId: `acp-${turn.turnId}`,
        cardRef: acpPromptOf(turn).runRef ?? "",
      });
      return turn;
    },
    hirerLeaves: () =>
      runAsTenant(teammate.id, () =>
        groups.removeMember(teammate.id, channel.id, hirer.id),
      ),
    said: async () => (await inGroup(teammate, channel.id)).said,
    preview: async () =>
      (
        await runAsTenant(teammate.id, () => channelStore.list(teammate))
      ).channels.find(({ id }) => id === channel.id)?.lastMessage,
  };
};
const serverStarts = async () => {
  await atStart();
  for (const id of await dropTurnsOfOthers(database)) await tellDropped(id);
};
const computerRemoved = async (hirer: AgentActor) => {
  await runAsTenant(hirer.id, () =>
    dropAcpTurnsOf(database, { tenantId: hirer.id, deviceId: "laptop" }),
  );
  await tellDropped(hirer.id);
};
/** Its hirer presses 再催 on the card, or the board does it for them; the computer is off. */
const nudged = async (hirer: AgentActor, agentId: string, byBoard = false) => {
  const [card] = await runAsTenant(hirer.id, () =>
    database.select().from(tasks).where(eq(tasks.executorAgentId, agentId)),
  );
  const runner = new PostgresAgentRunner(database, projector);
  const nudges = createNudgeRuns({
    database,
    delivery,
    runner,
    isExternal: async () => true,
    runTurn: createTurnRunner({
      intelligence: createLocalThreadPlatform(runner),
      runner,
      buildAgentFor: async () =>
        new DeviceAcpAgent({
          agentId,
          ownerUserId: hirer.id,
          tenantId: hirer.id,
          deviceId: "laptop",
          harness: "claude-code",
          workdirRef: "fld_work",
          name: "小码",
          turns,
          relay: { resumeQueued: async () => 0 } as never,
          reachable: () => false,
          context: async () => [],
          delivery: rounds,
        }),
      toolsForTurn: async () => [],
    } as unknown as Parameters<typeof createTurnRunner>[0]),
  });
  const before = (await turnsOf(hirer, agentId)).length;
  if (byBoard) await nudges.startNudgeRun(hirer.id, card?.id ?? "", "接着做");
  else
    await nudges.nudgeNow(hirer.id, card?.id ?? "", {
      actor: `user:${hirer.id}`,
      now: new Date(Date.now() + 120_000),
      timeZone: "Asia/Shanghai",
    });
  while ((await turnsOf(hirer, agentId)).length === before) await Bun.sleep(20);
};
const turnsOf = (who: AgentActor, agentId: string) =>
  runAsTenant(who.id, () =>
    database.select().from(acpTurns).where(eq(acpTurns.agentId, agentId)),
  );

test("never published, and its hirer is taken out of a colleague's group while it waits: the group is told why, and the hirer's card is over", async () => {
  const here = await brought();
  await here.asks("@小码 看下构建为什么失败");
  expect(await here.cards()).toMatchObject([
    { of: here.hirer.id, status: "running" },
  ]);
  await here.hirerLeaves();
  await serverStarts();

  expect(await here.statuses()).toEqual(["cancelled"]);
  expect(await here.cards()).toEqual([
    {
      of: here.hirer.id,
      by: here.external,
      status: "cancelled",
      why: TURN_WITHOUT_ITS_HIRER,
    },
  ]);
  expect((await here.said()).at(-1)).toBe(TURN_WITHOUT_ITS_HIRER);
  expect(await here.preview()).toBe(TURN_WITHOUT_ITS_HIRER);
  // Told at once: nothing is left for a second try.
  expect(await dropTurnsOfOthers(database)).not.toContain(here.hirer.id);
});

for (const first of ["running", "done"] as const)
  test(`the same with more asked after work it had begun (${first}, nothing handed in): only that is given up, and the card of the work stays`, async () => {
    const here = await brought();
    await here.asks("@小码 修构建");
    const turn = await here.begins();
    if (first === "done")
      await turns.setStatus(here.hirer.id, turn.turnId, first);
    await here.asks("@小码 再看下依赖");
    expect(await here.statuses()).toEqual([first, "queued"]);
    await here.hirerLeaves();
    await serverStarts();
    expect(await here.statuses()).toEqual([first, "cancelled"]);
    expect(await here.cards()).toMatchObject([
      { status: "running", why: null },
    ]);
    expect((await here.said()).at(-1)).toBe(TURN_WITHOUT_ITS_HIRER);
  });

for (const first of ["done", "stopped halfway", "never begun"] as const)
  test(`published before, a colleague follows what they asked in their own group (${first}) and asks for more: only what never began is said to be unbegun`, async () => {
    const hirer = await person();
    const teammate = await person();
    const external = await bot(hirer, "小码", true);
    const assistant = await bot(teammate, "我的助手");
    await publishedBefore(hirer, external);
    const channel = await runAsTenant(teammate.id, () =>
      channelStore.create(teammate, [external, assistant], { shared: true }),
    );
    await writes(teammate, channel.id, external, "@小码 修构建");
    const [card] = await runAsTenant(teammate.id, () =>
      database.select().from(tasks).where(eq(tasks.executorAgentId, external)),
    );
    expect(
      await delivery.track(teammate.id, card?.id ?? "", `user:${teammate.id}`),
    ).toMatchObject({ ok: true });
    const [turn] = await turnsOf(hirer, external);
    if (!turn) throw new Error("nothing waits");
    if (first !== "never begun") {
      await turns.claim(hirer.id, turn.turnId);
      await turns.setStatus(hirer.id, turn.turnId, "running");
      await turns.recordSeq(hirer.id, turn.turnId, 3);
      await turns.setStatus(
        hirer.id,
        turn.turnId,
        first === "done" ? "done" : "cancelled",
      );
    }
    await writes(teammate, channel.id, external, "@小码 再看下依赖");
    await serverStarts();

    const statuses = (await turnsOf(hirer, external)).map(
      ({ turnId, status }) => [turnId === turn.turnId, status],
    );
    expect(new Map(statuses as [boolean, string][])).toEqual(
      new Map([
        [true, first === "done" ? "done" : "cancelled"],
        [false, "cancelled"],
      ]),
    );
    const { said, cards } = await inGroup(teammate, channel.id);
    expect(said.at(-1)).toBe(TURN_WITHOUT_ITS_HIRER);
    expect(cards.filter(({ by }) => by === external)).toMatchObject([
      first === "never begun"
        ? { status: "cancelled", why: TURN_WITHOUT_ITS_HIRER }
        : { status: "running", why: null },
    ]);
  });

test("its hirer has left the group and nudges their own card: that round is theirs, and stays; given up later, only they are told", async () => {
  const here = await brought();
  await here.asks("@小码 修构建");
  const turn = await here.begins();
  // Answered without handing anything in.
  await turns.setStatus(here.hirer.id, turn.turnId, "done");
  await here.hirerLeaves();
  await nudged(here.hirer, here.external);
  const before = await here.said();
  await serverStarts();
  expect(await here.statuses()).toEqual(["done", "queued"]);
  expect(await here.cards()).toMatchObject([{ status: "running", why: null }]);
  await computerRemoved(here.hirer);
  expect(await here.statuses()).toEqual(["done", "cancelled"]);
  expect(await lastIn(here.hirer, turn.threadId)).toBe(
    TURN_OF_REMOVED_COMPUTER,
  );
  expect(await here.said()).toEqual(before);
});

test("the same where the work never began: what was asked in the group is given up, and the card stays for the hirer's own round", async () => {
  const here = await brought();
  await here.asks("@小码 修构建");
  await here.hirerLeaves();
  await nudged(here.hirer, here.external);
  await serverStarts();
  expect(await here.statuses()).toEqual(["cancelled", "queued"]);
  expect((await here.cards()).map(({ status }) => status)).toEqual(["running"]);
  const said = await here.said();
  expect(said.at(-1)).toBe(TURN_WITHOUT_ITS_HIRER);
  await computerRemoved(here.hirer);
  expect(await here.statuses()).toEqual(["cancelled", "cancelled"]);
  expect(await here.said()).toEqual(said);
});

for (const [what, over] of [
  ["their account was disabled and is back", VOIDED_QUEUED],
  ["the computer went away in the middle of it", LEFT_WORK.lost],
  // Nudged by the board, and not by them: it goes with what the colleague had asked for.
  ["the colleague's 熊宝 account is cut", forEveryone(DROPPED_TURN)],
] as const)
  test(`its hirer has left the group and nudged their own card, and ${what}: only they are told`, async () => {
    const here = await brought();
    await here.asks("@小码 修构建");
    const turn = await here.begins();
    await turns.setStatus(here.hirer.id, turn.turnId, "done");
    await here.hirerLeaves();
    await nudged(here.hirer, here.external, over === forEveryone(DROPPED_TURN));
    const own = (await here.work()).at(-1);
    if (!own) throw new Error("no round of their own");
    const before = await here.said();

    if (over === forEveryone(DROPPED_TURN)) {
      for (const hirer of await endAskedElsewhere(database, here.teammate.id, {
        keepOwn: true,
      }))
        await tellDropped(hirer);
      expect(await here.statuses()).toEqual(["done", "cancelled"]);
      expect(over).not.toMatch(/账号/);
    } else if (over === VOIDED_QUEUED) {
      await suspendTenant(database, here.hirer.id, { id: "operator" });
      await serverStarts();
      await restoreTenant(database, here.hirer.id);
      await tellDropped(here.hirer.id);
      expect(await here.statuses()).toEqual(["done", "cancelled"]);
    } else {
      await turns.setStatus(here.hirer.id, own.turnId, "running");
      const told = Promise.withResolvers<void>();
      await createLeftWork({
        database,
        delivery,
        say: async (line) => {
          const said = await say(line);
          told.resolve();
          return said;
        },
      })({
        tenantId: here.hirer.id,
        agentId: here.external,
        deviceId: "laptop",
        threadId: own.threadId,
        turnId: own.turnId,
        runRef: acpPromptOf(own).runRef,
        status: "interrupted",
        why: "lost",
      });
      await told.promise;
    }
    expect(await lastIn(here.hirer, own.threadId)).toBe(over);
    expect(await here.said()).toEqual(before);
  });

test("its hirer has left the group, and removes the computer: the group is told that it is given up", async () => {
  const here = await brought();
  await here.asks("@小码 修构建");
  await here.hirerLeaves();
  await computerRemoved(here.hirer);
  expect((await here.said()).at(-1)).toBe(
    forEveryone(TURN_OF_REMOVED_COMPUTER),
  );
});

test("the one who asked has left the group: those still in it are told", async () => {
  const hirer = await person();
  const creator = await person();
  const asker = await person();
  const external = await bot(hirer, "小码", true);
  const assistant = await bot(creator, "我的助手");
  await publishedBefore(hirer, external);
  const channel = await runAsTenant(creator.id, () =>
    channelStore.create(creator, [external, assistant], { shared: true }),
  );
  await runAsTenant(creator.id, () =>
    groups.addMember(creator.id, channel.id, {
      email: `${asker.id}@example.test`,
    }),
  );
  await writes(asker, channel.id, external, "@小码 看下构建为什么失败");
  await runAsTenant(asker.id, () =>
    groups.removeMember(asker.id, channel.id, asker.id),
  );
  await serverStarts();
  expect(await queuedOf(hirer, external)).toEqual([{ status: "cancelled" }]);
  expect((await inGroup(creator, channel.id)).said.at(-1)).toBe(
    TURN_WITHOUT_ITS_HIRER,
  );
});
