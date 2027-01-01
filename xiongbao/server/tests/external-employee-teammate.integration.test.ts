import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import {
  createAcpSessionHints,
  type DeviceAcpRuntime,
  useDeviceAcp,
} from "../src/agents/acp/agent";
import { dropTurnsOutOfReach } from "../src/agents/acp/external";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { createHandoffDesk, HANDOFF_KIND } from "../src/agents/handoff";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createRuntimeAgentLoader } from "../src/agents/runtime-agents";
import { buildAgents } from "../src/copilot";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  users,
  workItems,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { publishToTeam } from "./support/published";

/*
 * 外部员工发布给团队以后，同事也看得到它，可它在招它的人自己的电脑上干活。同事单独找它、把活转给它，那件活会排在同事
 * 名下，谁的电脑都不会来接，所以当场说明，不排队。群里 @ 它照常（acp-group.integration.test.ts）。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const queue = createWorkQueue(database);
const turns = createAcpTurnStore(database);
const desk = createHandoffDesk({
  queue,
  profiles,
  actorFor: async (id) => ({ id, role: "user" }),
  mayAddress: async () => true,
  auditStore: { insert: async () => undefined },
  caps: { maxDepth: 2, maxPerRun: 2 },
});
const people: string[] = [];
const bots: string[] = [];

const SENTENCE =
  "小码在招它的人自己的电脑上干活，单独找它、把活转给它都送不到那台电脑。请建一个群把它加进来，在群里 @ 它。";

beforeEach(() =>
  // The computer is off: whatever gets through is queued, under whoever asked.
  useDeviceAcp({
    relay: {} as never,
    turns,
    channel: { isReachable: () => false },
    sessions: createAcpSessionHints(),
    context: async () => [],
  } satisfies DeviceAcpRuntime),
);

afterEach(async () => {
  useDeviceAcp(null);
  await runAsTenant("platform", async () => {
    await database
      .delete(acpTurns)
      .where(inArray(acpTurns.tenantId, [...people, ""]));
    for (const id of people)
      await database
        .delete(workItems)
        .where(sql`${workItems.payload}->>'actorId' = ${id}`);
    for (const id of bots.splice(0)) {
      await database.delete(agentProfiles).where(eq(agentProfiles.agentId, id));
      await database.delete(agents).where(eq(agents.id, id));
    }
    for (const id of people.splice(0))
      await database.delete(users).where(eq(users.id, id));
  });
});
afterAll(() => database.$client.close());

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

async function bot(owner: AgentActor, name: string) {
  const { id } = await runAsTenant(owner.id, () =>
    profiles.create(owner, {
      name,
      title: "Tester",
      roleDescription: "Answer briefly.",
      visibility: "private",
    }),
  );
  bots.push(id);
  return id;
}

/** An external employee published to the team, its hirer and a teammate. */
async function published(runtime?: "cloud") {
  const hirer = await person();
  const teammate = await person();
  const employee = await bot(hirer, "小码");
  await runAsTenant("platform", () =>
    database
      .update(agents)
      .set({
        type: "device_acp",
        configuration: {
          deviceId: "laptop",
          harness: "claude-code",
          workdirRef: "fld_work",
          ...(runtime ? { runtime } : {}),
        },
      })
      .where(eq(agents.id, employee)),
  );
  await publishToTeam(hirer, employee);
  return { hirer, teammate, employee };
}

/** What a message in the person's own conversation with the employee comes to. */
const asked = (who: AgentActor, employee: string) =>
  runAsTenant(who.id, async () => {
    const built = await buildAgents(
      await createRuntimeAgentLoader(database)(who),
      { provider: "openai", defaultModel: "gpt-5.5" } as never,
      "synthetic",
    );
    const agent = built[employee];
    if (!agent) throw new Error("not on this person's roster");
    agent.threadId = randomUUID();
    agent.setMessages([{ id: "u", role: "user", content: "看下构建" }]);
    return agent.runAgent({ runId: randomUUID() }).then(
      () => "taken",
      (error: Error) => error.message,
    );
  });

const handed = async (who: AgentActor, employee: string) => {
  const sent = await runAsTenant(who.id, async () =>
    desk.send({
      from: {
        botId: await bot(who, "我的助手"),
        actorId: who.id,
        runId: randomUUID(),
        threadId: randomUUID(),
        depth: 0,
      },
      target: employee,
      envelope: { task: "看下构建" },
    }),
  );
  return sent.ok ? "taken" : sent.refusal;
};

const queuedFor = (who: AgentActor) =>
  runAsTenant(who.id, async () => ({
    turns: (
      await database
        .select()
        .from(acpTurns)
        .where(eq(acpTurns.tenantId, who.id))
    ).map((row) => row.status),
    hops: (
      await database
        .select()
        .from(workItems)
        .where(eq(workItems.kind, HANDOFF_KIND))
    ).filter((row) => row.payload.actorId === who.id).length,
  }));

test("a teammate who asks it in a conversation of their own, or hands it work, is told at once and nothing waits", async () => {
  const { teammate, employee } = await published();

  expect(await asked(teammate, employee)).toBe(SENTENCE);
  expect(await handed(teammate, employee)).toBe(SENTENCE);

  expect(await queuedFor(teammate)).toEqual({ turns: [], hops: 0 });
});

test("its hirer asks it and hands it work as before", async () => {
  const { hirer, employee } = await published();

  expect(await asked(hirer, employee)).toBe("taken");
  expect(await handed(hirer, employee)).toBe("taken");

  expect(await queuedFor(hirer)).toEqual({ turns: ["queued"], hops: 1 });
});

test("one that runs on a computer of ours takes a teammate's work as before", async () => {
  const { teammate, employee } = await published("cloud");

  expect(await asked(teammate, employee)).toBe("taken");
  expect(await handed(teammate, employee)).toBe("taken");

  expect(await queuedFor(teammate)).toEqual({ turns: ["queued"], hops: 1 });
});

test("work that already waits under a teammate's name is ended and its conversation told, and no other", async () => {
  const { hirer, teammate, employee } = await published();
  const cloud = await published("cloud");
  const waiting = async (who: AgentActor, agentId: string) => {
    const turnId = randomUUID();
    await turns.enqueue({
      tenantId: who.id,
      agentId,
      threadId: `thread-${turnId}`,
      deviceId: "laptop",
      turnId,
      prompt: { content: [], runRef: `run-${turnId}` },
    });
    return turnId;
  };
  const stuck = await waiting(teammate, employee);
  await waiting(hirer, employee);
  await waiting(cloud.teammate, cloud.employee);

  const told: unknown[] = [];
  const mine = (turn: { tenantId: string }) => people.includes(turn.tenantId);
  // Its conversation is busy, or cannot be told: nothing is changed, the next start tries again.
  await dropTurnsOutOfReach(database, async () => false);
  await dropTurnsOutOfReach(database, async () => {
    throw new Error("not now");
  });
  expect((await queuedFor(teammate)).turns).toEqual(["queued"]);

  await dropTurnsOutOfReach(database, async (turn) => {
    if (mine(turn)) told.push(turn);
    return true;
  });

  expect(told).toEqual([
    {
      tenantId: teammate.id,
      agentId: employee,
      threadId: `thread-${stuck}`,
      turnId: stuck,
      prompt: { content: [], runRef: `run-${stuck}` },
      text: `之前排队的这件活一直没有开始，已经作废：${SENTENCE}`,
    },
  ]);
  expect((await queuedFor(teammate)).turns).toEqual(["cancelled"]);
  expect((await queuedFor(hirer)).turns).toEqual(["queued"]);
  expect((await queuedFor(cloud.teammate)).turns).toEqual(["queued"]);
});
