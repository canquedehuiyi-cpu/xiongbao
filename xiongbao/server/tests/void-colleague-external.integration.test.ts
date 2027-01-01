/**
 * 群里的同事 @ 别人招的外部员工：这一轮记在招聘人名下，在招聘人的电脑上做，活却是同事派的。派活的同事整个账号
 * 停用，排着的不再开始，正做着的停下，恢复以后也不接着做；群里和招聘人的卡上都不说是谁的账号。
 *
 * 真的：群、花名册、群轮次、轮次表、派发（relay）、交付、对话运行器、停用和恢复。假的：那台电脑（只记收到的帧）。
 */
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import {
  createAcpGroupTurn,
  createAcpTurnStarter,
  DeviceAcpAgent,
  type DeviceAcpEmployee,
  routeExternalTurns,
} from "../src/agents/acp/agent";
import { createAcpDelivery } from "../src/agents/acp/delivery";
import { externalEmployeesAmong } from "../src/agents/acp/external";
import { createAcpRelay } from "../src/agents/acp/relay";
import {
  type AcpTurnRow,
  acpPromptOf,
  createAcpTurnStore,
} from "../src/agents/acp/turns";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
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
  channels,
  groupMessages,
  revokedAccess,
  tasks,
  threads,
  usageCounters,
  users,
  verifications,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { heldSinceCut } from "../src/tasks/account-cut";
import { createDelivery } from "../src/tasks/delivery";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { cardOfTurn } from "../src/tenant/void-records";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profileStore = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const threadIdentity = createThreadIdentity("test-deployment");
const channelStore = createChannelStore(database, profileStore, threadIdentity);
const quota = createQuotaService(database);
const projector = createTaskProjector(database, undefined, quota);
const runner = new PostgresAgentRunner(database, projector, quota);
const prefix = `void-hired-${randomUUID().slice(0, 8)}`;
const people: string[] = [];
const bots: string[] = [];
const rooms: string[] = [];

afterAll(async () => {
  for (const id of people) await runner.stopTenant(id);
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(channels).where(inArray(channels.id, rooms));
    await database.delete(acpTurns).where(inArray(acpTurns.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database.delete(threads).where(inArray(threads.tenantId, people));
    await database
      .delete(agentProfiles)
      .where(inArray(agentProfiles.agentId, bots));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `${prefix}%`));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

async function person(name: string): Promise<AgentActor & { email: string }> {
  const id = `${prefix}-${name}-${randomUUID().slice(0, 6)}`;
  const email = `${id}@example.test`;
  await runAsTenant(id, () =>
    database.insert(users).values({ id, email, name }),
  );
  people.push(id);
  return { id, role: "user", email };
}

async function bot(owner: AgentActor, name: string) {
  const { id } = await runAsTenant(owner.id, () =>
    profileStore.create(owner, {
      name,
      title: "Tester",
      roleDescription: "Answer briefly.",
      visibility: "private",
    }),
  );
  bots.push(id);
  return id;
}

async function until(
  check: () => boolean | Promise<boolean>,
  ms = 5_000,
): Promise<boolean> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

const disable = (who: AgentActor) =>
  suspendTenant(database, who.id, { id: "operator" });
const letIn = (who: AgentActor) => restoreTenant(database, who.id);

/** 一个群：招了外部员工的人，和一位同事。同事派了一件活，电脑没开。`followed`：在跟，正式环境里群里派的都是。 */
async function room({ followed = true }: { followed?: boolean } = {}) {
  const hirer = await person("hirer");
  const asker = await person("asker");
  const other = await person("other");
  const external = await bot(hirer, "小码");
  const writer = await bot(hirer, "小文");
  await asPlatform(() =>
    database
      .update(agents)
      .set({
        type: "device_acp",
        configuration: {
          deviceId: "laptop",
          harness: "codex",
          workdirRef: "fld_work",
        },
      })
      .where(eq(agents.id, external)),
  );
  const employee: DeviceAcpEmployee = {
    id: external,
    name: "小码",
    ownerUserId: hirer.id,
    deviceId: "laptop",
    harness: "codex",
    workdirRef: "fld_work",
    persona: "",
  };
  const turns = createAcpTurnStore(database);
  const acpDelivery = createAcpDelivery({
    delivery: createDelivery(database),
    gate: createEvidenceGate(database),
    log: () => undefined,
  });
  const delivery = followed ? { delivery: acpDelivery } : {};
  const sent: Record<string, unknown>[] = [];
  const target = { tenantId: hirer.id, deviceId: "laptop" };
  let online = false;
  let start: ReturnType<typeof createAcpTurnStarter> | undefined;
  const relay = createAcpRelay({
    channel: {
      notify: (_target, frame) => {
        if (!online) return false;
        sent.push(frame as never);
        return true;
      },
      isReachable: () => online,
      connectionOf: () => (online ? "conn-1" : null),
    },
    turns,
    startQueuedTurn: async (row) => start?.(row),
    log: () => undefined,
  });
  const store = createGroupStore(database, () => threadIdentity.mint());
  const conversations = createGroupConversations({
    store,
    queue: createWorkQueue(database),
    owner: `${prefix}-replica`,
    roster: createGroupRoster({
      actorFor: async (id) => ({ id, role: "user" }),
      channel: (actor, channelId) => channelStore.get(actor, channelId),
      profile: (actor, agentId) => profileStore.get(actor, agentId),
      externalEmployees: (ids) => externalEmployeesAmong(database, ids),
      members: (channelId) => store.members(channelId),
    }),
    runTurn: routeExternalTurns({
      isExternal: async (agentId) => agentId === external,
      normal: async () => ({ replyText: "看过了。" }),
      external: createAcpGroupTurn({
        turns,
        relay,
        channel: { isReachable: () => online },
        employeeFor: async (agentId) =>
          agentId === external ? employee : null,
        ...delivery,
        log: () => undefined,
      }),
    }),
    caps: { maxDepth: 1, maxPerRun: 2 },
    mayAddress: async () => true,
    auditStore: { insert: async () => undefined },
    progressEveryMs: 0,
    board: projector,
    createChannel: (ownerUserId, agentIds, options) =>
      channelStore.create({ id: ownerUserId, role: "user" }, agentIds, options),
  });
  // 照 src/index.ts 的 startAcpTurn。
  start = createAcpTurnStarter({
    database,
    turns,
    runner,
    employeeFor: async () => employee,
    accessLost: (userId, since) => accessLost(database, userId, since),
    askerCheckMs: 50,
    abandoned: async (row, runRef, why) => {
      if (runRef || why === "void")
        await projector.finished({
          tenantId: row.tenantId,
          runRef: cardOfTurn(row.turnId, runRef),
          failed: true,
          onlyUnsettled: true,
          ...(why === "void" ? { voided: "not begun" as const } : {}),
        });
    },
    agentFor: (_employee, row) =>
      new DeviceAcpAgent({
        agentId: external,
        ownerUserId: hirer.id,
        tenantId: row.tenantId,
        deviceId: "laptop",
        harness: "codex",
        workdirRef: "fld_work",
        name: "小码",
        relay,
        turns,
        reachable: () => online,
        context: async () => [],
        claimed: row,
        ...delivery,
        every: () => () => undefined,
        onPermission: () => undefined,
        log: () => undefined,
      }),
    announce: ({ threadId, agentId, text }) =>
      conversations
        .announceExternal({ threadId, agentId, text })
        .then(() => undefined),
    log: () => undefined,
  });
  const channel = await runAsTenant(hirer.id, () =>
    conversations.create(hirer.id, { agentIds: [external, writer] }),
  );
  rooms.push(channel.id);
  for (const { email } of [asker, other])
    await runAsTenant(hirer.id, () =>
      conversations.addMember(hirer.id, channel.id, { email }),
    );

  const rowsOf = () =>
    asPlatform(() =>
      database.select().from(acpTurns).where(eq(acpTurns.tenantId, hirer.id)),
    );
  /** 这个人在群里 @ 外部员工派一件活，答排进去的那一轮。 */
  const ask = async (who: AgentActor, text: string) => {
    const before = new Set((await rowsOf()).map(({ turnId }) => turnId));
    await runAsTenant(who.id, () =>
      conversations.send(who.id, channel.id, {
        id: `${prefix}-${randomUUID().slice(0, 6)}`,
        text: `@小码 ${text}`,
      }),
    );
    for (let i = 0; i < 10 && (await conversations.sweep()); i++) {}
    const row = (await rowsOf()).find(({ turnId }) => !before.has(turnId));
    if (!row) throw new Error("the turn was not queued");
    return row;
  };
  const turn = await ask(asker, "把生产环境重新部署一遍");
  const statusOf = async ({ turnId }: AcpTurnRow) =>
    (await rowsOf()).find((row) => row.turnId === turnId)?.status;
  /** 电脑上线，像设备的心跳那样把排着的接着做；答这一轮有没有开工。 */
  const comesBack = async (row: AcpTurnRow = turn, ms = 1_500) => {
    online = true;
    // 不等它：真开了工，要到设备答复才算完。
    void relay.resumeQueued(target).catch(() => undefined);
    await until(async () => (await statusOf(row)) !== "queued", ms);
    return until(
      () =>
        sent.some(
          ({ type, threadId }) =>
            type === "acp.open" && threadId === row.threadId,
        ),
      ms,
    );
  };
  return {
    hirer,
    asker,
    other,
    turn,
    ask,
    statusOf,
    start,
    comesBack,
    runningHere: () =>
      runAsTenant(hirer.id, () =>
        runner.isRunning({ threadId: turn.threadId }),
      ),
    cancelled: () => sent.some(({ type }) => type === "acp.cancel"),
    /** 设备开好了会话，交出去的话也到了它手上。 */
    async begins(row: AcpTurnRow = turn) {
      expect(await comesBack(row, 5_000)).toBe(true);
      const frame = (type: string, more: Record<string, unknown> = {}) =>
        relay.fromRunner({ ...target, connectionId: "conn-1" }, {
          type,
          agentId: external,
          threadId: row.threadId,
          ...more,
        } as never);
      frame("acp.session", { sessionId: "s-1", loaded: false });
      expect(
        await until(() =>
          sent.some(
            ({ type, turnId }) =>
              type === "acp.prompt" && turnId === row.turnId,
          ),
        ),
      ).toBe(true);
    },
    /** 招聘人看板上的这张卡。 */
    async card(row: AcpTurnRow = turn) {
      const [card] = await asPlatform(() =>
        database
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, hirer.id),
              eq(tasks.runRef, cardOfTurn(row.turnId, acpPromptOf(row).runRef)),
            ),
          ),
      );
      if (!card) throw new Error("no card");
      return card;
    },
    /** 这一轮以后群里说的。 */
    async saidInGroup(row: AcpTurnRow = turn) {
      const lines = await asPlatform(() =>
        database
          .select({ text: groupMessages.text })
          .from(groupMessages)
          .where(
            and(
              eq(groupMessages.channelId, channel.id),
              eq(groupMessages.id, `${row.turnId}:voided`),
            ),
          ),
      );
      return lines.map(({ text }) => text);
    },
  };
}

const NEUTRAL = withoutWhoseAccount(VOIDED_REASON);

for (const [when, back] of [
  ["停用着", false],
  ["停用又恢复", true],
] as const) {
  test(`排着的一轮，派活的同事${when}，电脑才上线：不做，群里和招聘人的卡上都有话，不说是谁的账号`, async () => {
    const { asker, comesBack, statusOf, turn, card, saidInGroup, hirer } =
      await room();
    await disable(asker);
    if (back) {
      await letIn(asker);
      // 恢复的那一刻就作废了，不等电脑回来：记着哪天停用过的只留半天。
      expect(await statusOf(turn)).toBe("cancelled");
    }
    expect(await comesBack()).toBe(false);
    expect(await statusOf(turn)).toBe("cancelled");
    expect(await saidInGroup()).toEqual([VOIDED_IN_GROUP]);
    const held = await card();
    // 在跟的卡只有招聘人能了结：停在那里，不自动催。
    expect([held.tracked, held.status, held.lastError]).toEqual([
      true,
      "running",
      NEUTRAL,
    ]);
    expect(
      await runAsTenant(hirer.id, () =>
        heldSinceCut(database, hirer.id, held.id),
      ),
    ).toBe(true);
  }, 30_000);
}

test("恢复以后过了很久电脑才上线，记着停用过的那一笔已经清掉：照样不做", async () => {
  const { asker, comesBack, statusOf, turn } = await room();
  await disable(asker);
  await letIn(asker);
  await asPlatform(() =>
    database
      .delete(verifications)
      .where(like(verifications.id, `%${asker.id}%`)),
  );
  expect(await comesBack()).toBe(false);
  expect(await statusOf(turn)).toBe("cancelled");
}, 30_000);

test("没人跟的卡：收掉，写不提账号的原因，退回没用掉的次数", async () => {
  const { asker, turn, card, hirer } = await room({ followed: false });
  expect((await card()).quotaUnits).toBe(1);
  const used = async () =>
    (
      await asPlatform(() =>
        database
          .select({ value: sql<number>`${usageCounters.value}::int` })
          .from(usageCounters)
          .where(
            and(
              eq(usageCounters.tenantId, hirer.id),
              eq(usageCounters.metric, "tasks"),
            ),
          ),
      )
    )[0]?.value ?? 0;
  const before = await used();
  await disable(asker);
  await letIn(asker);
  const closed = await card(turn);
  expect([closed.status, closed.lastError, closed.quotaUnits]).toEqual([
    "failed",
    NEUTRAL,
    0,
  ]);
  expect(await used()).toBe(before - 1);
}, 30_000);

test("正在电脑上做着，派活的同事停用：停下它，群里说一句，做了一半的不当成答复，卡不自动催", async () => {
  const { asker, begins, cancelled, runningHere, card, saidInGroup, hirer } =
    await room();
  await begins();
  await disable(asker);
  expect(await until(cancelled)).toBe(true);
  expect(await until(async () => !(await runningHere()))).toBe(true);
  expect(await until(async () => (await saidInGroup()).length > 0)).toBe(true);
  expect([VOIDED_IN_GROUP, GROUP_WAITING_ENDED]).toContain(
    (await saidInGroup())[0] ?? "",
  );
  const held = await card();
  expect([NEUTRAL, withoutWhoseAccount(VOIDED_ACTION_REASONS.maybe)]).toContain(
    held.lastError ?? "",
  );
  expect(
    await runAsTenant(hirer.id, () =>
      heldSinceCut(database, hirer.id, held.id),
    ),
  ).toBe(true);
  await letIn(asker);
  expect(await runningHere()).toBe(false);
}, 30_000);

test("重启以后没有哪一轮在跟的，派活的同事停用着：不接着跟", async () => {
  const { asker, turn, start, saidInGroup } = await room();
  await disable(asker);
  expect(await start.adopt({ ...turn, status: "running" })).toBe(false);
  expect((await saidInGroup()).length).toBe(1);
}, 30_000);

test("别的同事和招聘人自己派的不受影响", async () => {
  const { hirer, asker, other, ask, comesBack, statusOf } = await room();
  const theirs = await ask(other, "看一下昨天的日志");
  const own = await ask(hirer, "整理一下文档");
  await disable(asker);
  await letIn(asker);
  expect([await statusOf(theirs), await statusOf(own)]).toEqual([
    "queued",
    "queued",
  ]);
  expect(await comesBack(theirs, 5_000)).toBe(true);
  expect(await comesBack(own, 5_000)).toBe(true);
}, 30_000);
