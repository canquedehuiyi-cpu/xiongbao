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
import {
  createAcpDelivery,
  externalTurnWaiting,
} from "../src/agents/acp/delivery";
import { externalEmployeesAmong } from "../src/agents/acp/external";
import { createAcpRelay } from "../src/agents/acp/relay";
import {
  type AcpTurnRow,
  acpPromptOf,
  createAcpTurnStore,
} from "../src/agents/acp/turns";
import {
  checkRunningTurnsForTests,
  configureBotLifecycle,
} from "../src/agents/lifecycle";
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
import { endAskedElsewhere } from "../src/devices/asked-elsewhere";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createTurnRunner } from "../src/routines/run-turn";
import { heldSinceCut } from "../src/tasks/account-cut";
import { createDelivery } from "../src/tasks/delivery";
import { runDeliveryCheck, threadRunning } from "../src/tasks/delivery-checker";
import { createEvidenceGate } from "../src/tasks/evidence-gate";
import { createNudgeRuns } from "../src/tasks/nudge-run";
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
async function room({
  followed = true,
  askerCheckMs = 50,
  lost = (userId, since) => accessLost(database, userId, since),
}: {
  followed?: boolean;
  askerCheckMs?: number;
  lost?: (userId: string, since: number) => Promise<boolean>;
} = {}) {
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
    accessLost: lost,
    askerCheckMs,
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
    agentFor: (_employee, row, adopted) =>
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
        adopted,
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

  const runTurn = createTurnRunner({
    intelligence: {
      getOrCreateThread: async (params: { threadId: string }) => ({
        thread: { id: params.threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (params: {
        threadId: string;
        runId: string;
      }) => ({
        threadId: params.threadId,
        runId: params.runId,
        joinToken: "test",
      }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: runner as never,
    buildAgentFor: async () =>
      new DeviceAcpAgent({
        agentId: external,
        ownerUserId: hirer.id,
        tenantId: hirer.id,
        deviceId: "laptop",
        harness: "codex",
        workdirRef: "fld_work",
        name: "小码",
        relay,
        turns,
        reachable: () => online,
        context: async () => [],
        ...delivery,
        every: () => () => undefined,
        onPermission: () => undefined,
        log: () => undefined,
      }),
  });
  const nudgeRuns = createNudgeRuns({
    database,
    runTurn,
    runner,
    isExternal: async () => true,
  });
  const promptsSent = () =>
    sent.filter(({ type }) => type === "acp.prompt").length;
  /** 电脑跟着开好会话，答这期间有没有又叫员工做一轮。 */
  const anotherRound = async (starts: () => Promise<unknown>) => {
    const before = promptsSent();
    const from = sent.length;
    const starting = starts();
    if (
      await until(
        () => sent.slice(from).some(({ type }) => type === "acp.open"),
        1_500,
      )
    )
      device("acp.session", {
        threadId: turn.threadId,
        sessionId: `s-${randomUUID()}`,
        loaded: false,
      });
    await starting;
    return until(() => promptsSent() > before, 500);
  };
  /** 过了 6 个小时，检查交付的那一趟来了。 */
  const checked = () =>
    runDeliveryCheck(
      {
        database,
        workHours: async () => ({
          start: "00:00",
          end: "24:00",
          weekends: true,
          timeZone: "Asia/Shanghai",
        }),
        notify: async () => "sent",
        nudge: nudgeRuns.startNudgeRun,
        turnRunning: threadRunning(runner),
        turnQueued: externalTurnWaiting({
          turns,
          reachable: async () => online,
        }),
        isExternal: async () => true,
        agentName: async () => "小码",
        onlyTenants: [hirer.id],
      },
      new Date(Date.now() + 6 * 60 * 60_000),
    );
  let seq = 0;
  const device = (type: string, more: Record<string, unknown> = {}) =>
    relay.fromRunner({ ...target, connectionId: "conn-1" }, {
      type,
      agentId: external,
      ...more,
    } as never);
  const update = (threadId: string, turnId: string, value: unknown) =>
    device("acp.update", { threadId, turnId, seq: ++seq, update: value });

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
  const theCard = async (row: AcpTurnRow = turn) => {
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
    rowsOf,
    checked,
    anotherRound,
    /** 招聘人自己在卡上点「再催」。 */
    pressed: async () =>
      nudgeRuns.nudgeNow(hirer.id, (await theCard()).id, {
        actor: `user:${hirer.id}`,
        now: new Date(),
        timeZone: "Asia/Shanghai",
      }),
    /** 员工在电脑上跑了部署命令，没有问过谁。 */
    deploys(turnId = turn.turnId) {
      const { threadId } = turn;
      const call = { toolCallId: "c-1", kind: "execute" };
      update(threadId, turnId, {
        ...call,
        sessionUpdate: "tool_call",
        title: "./deploy.sh production",
        status: "in_progress",
        rawInput: { command: "./deploy.sh production" },
      });
      update(threadId, turnId, {
        ...call,
        sessionUpdate: "tool_call_update",
        status: "completed",
      });
    },
    /** 最近交给电脑的那一轮：电脑听到要停以前又动了手，然后停下了。 */
    stopsLate() {
      const turnId = String(
        sent.findLast(({ type }) => type === "acp.prompt")?.turnId,
      );
      this.deploys(turnId);
      device("acp.turn.end", {
        threadId: turn.threadId,
        turnId,
        stopReason: "cancelled",
        interrupted: false,
      });
      return until(async () =>
        (await rowsOf()).some(
          (row) => row.turnId === turnId && row.status === "cancelled",
        ),
      );
    },
    /** 这一轮说完这句就做完了。 */
    async finishes(text: string) {
      const { threadId, turnId } = turn;
      update(threadId, turnId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      device("acp.turn.end", {
        threadId,
        turnId,
        stopReason: "end_turn",
        interrupted: false,
      });
    },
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
      frame("acp.turn.ack", { turnId: row.turnId });
      expect(await until(async () => (await statusOf(row)) === "running")).toBe(
        true,
      );
    },
    /** 招聘人看板上的这张卡。 */
    card: theCard,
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

// 正在做的一轮，同一个生命周期检查也看着。
configureBotLifecycle({
  database,
  accessRevokedOf: (userId, since) => accessLost(database, userId, since),
});

const NEUTRAL = withoutWhoseAccount(VOIDED_REASON);
const LOOK_FIRST = withoutWhoseAccount(VOIDED_ACTION_REASONS.maybe);
type Room = Awaited<ReturnType<typeof room>>;
/** 头一轮说了几句就完了，没交东西：卡还在跟，没有哪一轮在做。 */
async function firstRoundOver({
  begins,
  finishes,
  turn,
  statusOf,
  runningHere,
}: Room) {
  await begins();
  await finishes("我看了一下，还在查。");
  expect(await until(async () => (await statusOf(turn)) === "done")).toBe(true);
  expect(await until(async () => !(await runningHere()))).toBe(true);
}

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

test.each([
  ["管理员停用", false],
  ["只有熊宝账号的人，熊宝账号停用", true],
])(
  "%s，没人跟的卡：收掉，写不提账号的原因，退回没用掉的次数，群里只说一次",
  async (_how, byAccount) => {
    const { asker, turn, card, hirer, saidInGroup } = await room({
      followed: false,
    });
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
    // 熊宝账号停用的人整个停着，停下他的活时也会来收请同事做的（`index.ts` 的 `stopAccountWork`）。
    if (byAccount)
      expect(
        await endAskedElsewhere(database, asker.id, { keepOwn: true }),
      ).toEqual([]);
    await letIn(asker);
    const closed = await card(turn);
    expect([closed.status, closed.lastError, closed.quotaUnits]).toEqual([
      "failed",
      NEUTRAL,
      0,
    ]);
    expect(await used()).toBe(before - 1);
    expect(await saidInGroup()).toEqual([VOIDED_IN_GROUP]);
  },
  30_000,
);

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

for (const back of [false, true])
  test(`在跟的活两轮之间，派活的同事停用${back ? "又恢复" : "着"}：不再自动催出新的一轮，卡上写着原因`, async () => {
    const r = await room();
    await firstRoundOver(r);
    await disable(r.asker);
    if (back) await letIn(r.asker);
    expect(await r.anotherRound(r.checked)).toBe(false);
    const { status, lastError } = await r.card();
    expect([status, lastError]).toEqual(["running", NEUTRAL]);
    // 招聘人自己点「再催」：人还停用着，说清楚为什么不做；恢复了，就是招聘人自己要接着做。
    let pressed: unknown;
    const began = await r.anotherRound(async () => {
      pressed = await r.pressed();
    });
    expect([began, pressed]).toEqual(
      back
        ? [true, { ok: true, nudges: 1 }]
        : [false, { ok: false, why: "refused", message: NEUTRAL }],
    );
  }, 40_000);

test("在跟的活两轮之间，别的同事停用：照样催", async () => {
  const r = await room();
  await firstRoundOver(r);
  await disable(r.other);
  expect(await r.anotherRound(r.checked)).toBe(true);
}, 40_000);

for (const back of [false, true])
  test(`催出来的那一轮正在电脑上做，派活的同事停用${back ? "又马上恢复" : ""}：停下它，不再接着催，卡上请人先看看`, async () => {
    const r = await room();
    await firstRoundOver(r);
    expect(await r.anotherRound(r.checked)).toBe(true);
    await disable(r.asker);
    if (back) await letIn(r.asker);
    await checkRunningTurnsForTests();
    expect(await until(r.cancelled)).toBe(true);
    expect(await until(async () => !(await r.runningHere()))).toBe(true);
    if (!back) expect(await r.stopsLate()).toBe(true);
    expect(await r.anotherRound(r.checked)).toBe(false);
    expect((await r.card()).lastError).toBe(LOOK_FIRST);
    if (!back) await letIn(r.asker);
    expect((await r.card()).lastError).toBe(LOOK_FIRST);
  }, 40_000);

for (const followed of [true, false])
  for (const how of ["恢复", "重启以后接上"])
    test(`员工在电脑上动过手，派活的同事停用，停下了；${how}，卡上还是请人先看看（${followed ? "在跟的卡" : "没人跟的卡"}）`, async () => {
      const r = await room({ followed });
      await r.begins();
      r.deploys();
      await disable(r.asker);
      expect(await until(r.cancelled)).toBe(true);
      expect(await until(async () => !(await r.runningHere()))).toBe(true);
      expect(
        await until(async () => (await r.card()).lastError === LOOK_FIRST),
      ).toBe(true);
      if (how === "恢复") await letIn(r.asker);
      else {
        const [row] = (await r.rowsOf()).filter(
          ({ turnId }) => turnId === r.turn.turnId,
        );
        expect(await r.start.adopt(row as AcpTurnRow)).toBe(false);
      }
      expect((await r.card()).lastError).toBe(LOOK_FIRST);
      expect(await r.saidInGroup()).toEqual([GROUP_WAITING_ENDED]);
    }, 30_000);

test("停用又马上恢复，下一次检查以前员工才动的手：群里不请人重新说一遍，卡上请人先看看", async () => {
  const r = await room({ askerCheckMs: 1_000 });
  await r.begins();
  await disable(r.asker);
  await letIn(r.asker);
  r.deploys();
  expect(await until(r.cancelled)).toBe(true);
  expect(
    await until(async () => (await r.card()).lastError === LOOK_FIRST),
  ).toBe(true);
  expect(await r.saidInGroup()).toEqual([GROUP_WAITING_ENDED]);
}, 30_000);

for (const asking of [false, true])
  test(`派活的同事停用以后${asking ? "、正查着他在不在的时候" : "、下一次检查以前"}，那一轮做完了：交的东西在招聘人那里，群里说一声没有接着做`, async () => {
    let held: Promise<void> | undefined;
    let questions = 0;
    const r = await room({
      askerCheckMs: asking ? 50 : 20_000,
      lost: async (userId, since) => {
        const answer = await accessLost(database, userId, since);
        if (held) {
          questions++;
          await held;
        }
        return answer;
      },
    });
    await r.begins();
    await disable(r.asker);
    const { promise, resolve } = Promise.withResolvers<void>();
    if (asking) {
      held = promise;
      expect(await until(() => questions > 0)).toBe(true);
    }
    await r.finishes(
      "结论：已经重新部署好了。\n自查：看过健康检查，全是绿的。",
    );
    expect(await until(async () => !(await r.runningHere()))).toBe(true);
    resolve();
    held = undefined;
    expect(await until(async () => (await r.saidInGroup()).length > 0)).toBe(
      true,
    );
    expect(await r.saidInGroup()).toEqual([GROUP_WAITING_ENDED]);
    const { status, lastError, deliverableRef } = await r.card();
    expect([status, lastError]).toEqual(["awaiting_review", null]);
    expect(JSON.stringify(deliverableRef)).toContain("已经重新部署好了");
  }, 30_000);
