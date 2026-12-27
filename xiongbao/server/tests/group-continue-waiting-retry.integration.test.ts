import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { reopenStoppedApproval } from "../src/approvals/reopen";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { groupApprovalStop, isChannelGoneForRun } from "../src/channels/group";
import {
  approvalRequests,
  channelMemberships,
  channels,
  groupBotThreads,
  groupMessagePrivate,
  groupMessages,
  tasks,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { endGroupWaiting } from "../src/tenant/void-records";
import { GROUP_WAITING_ENDED } from "../src/tenant/voided";
import { createWorkQueue, DEFAULT_MAX_ATTEMPTS } from "../src/work/queue";
import { groupWorld } from "./support/group-world";
import {
  board,
  database,
  setUp,
  tearDown,
  world,
} from "./support/parked-world";

const colleagues: string[] = [];

async function addColleague() {
  const id = `colleague-${randomUUID()}`;
  const email = `${id}@example.test`;
  colleagues.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email,
      name: "Colleague",
    }),
  );
  return { id, email };
}

async function setupSharedGroup(options?: { names?: string[] }) {
  await asPlatform(() => database.delete(workItems));
  const w = await world();
  const colleague = await addColleague();
  const announced: unknown[] = [];
  let shareCalls = 0;
  let runnerCalls = 0;
  let startedCalls = 0;
  let executedCount = 0;
  const g = await groupWorld(w, {
    shared: true,
    asksFirst: true,
    ...(options?.names ? { names: options.names } : {}),
    more: {
      privateShare: async () => {
        shareCalls += 1;
        return {
          status: "denied" as const,
          message: "私密内容不能发到群里",
        };
      },
      announce: async (ev: unknown) => {
        announced.push(ev);
      },
    },
  });
  await runAsTenant(w.id, () =>
    g.groups.addMember(w.id, g.channel.id, { email: colleague.email }),
  );
  const key = await g.say("@Ada 提交订单");
  await g.drain();
  const approvalId = g.asked();
  await g.allow();

  const workState = async () => {
    const [row] = await asPlatform(() =>
      database
        .select({
          attempts: workItems.attempts,
          runAt: workItems.runAt,
          finishedAt: workItems.finishedAt,
          lastError: workItems.lastError,
          leaseUntil: workItems.leaseUntil,
        })
        .from(workItems)
        .where(eq(workItems.key, approvalId)),
    );
    return row;
  };

  const makeDue = async () => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await asPlatform(() =>
        database
          .update(workItems)
          .set({ runAt: new Date(0) })
          .where(eq(workItems.key, approvalId)),
      );
      const state = await workState();
      if (state && state.runAt.getTime() === 0 && state.leaseUntil === null)
        return;
      await Bun.sleep(10);
    }
  };
  await makeDue();

  const makeTick = (
    runner: (input: {
      onStarted?: () => void;
    }) => Promise<{ replyText: string; stopped?: true }>,
  ) =>
    createApprovalResumeTick({
      approvalQueue: createWorkQueue(database),
      approvalOwner: `group-retry-${w.id}`,
      approvalService: createApprovalService(
        createApprovalStore(database, board),
        undefined,
        undefined,
        { settlement: "database" },
      ),
      executeApprovedAction: async () => {
        executedCount += 1;
        return "action-done";
      },
      database,
      responsibilityStore: createResponsibilityStore(database, {
        resolveTarget: async () => ({ threadId: `thread-${w.id}` }),
      }),
      groupConversations: g.groups,
      approvalContinuationRunner: async (input: { onStarted?: () => void }) => {
        runnerCalls += 1;
        const result = await runner({
          onStarted: () => {
            startedCalls += 1;
            input.onStarted?.();
          },
        });
        return result;
      },
      channelStore: { recordActivity: async () => {} } as never,
      actorFor: async () => ({ id: w.id }) as never,
      notify: async () => undefined,
      reopen: (req) => reopenStoppedApproval(database, req, board),
      say: async () => true,
      board,
    });

  const privateCount = async () => {
    const [row] = await g.lines(key);
    if (!row?.agentId) return 0;
    const rows = await asPlatform(() =>
      database
        .select({ messageId: groupMessagePrivate.messageId })
        .from(groupMessagePrivate)
        .where(eq(groupMessagePrivate.messageId, `${key}:${row.agentId}`)),
    );
    return rows.length;
  };

  const approvalStatus = async () => {
    const [row] = await asPlatform(() =>
      database
        .select({ status: approvalRequests.status })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, approvalId)),
    );
    return row?.status;
  };

  const runTick = async (tick: () => Promise<void>) => {
    const before = await workState();
    await asPlatform(tick);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const state = await workState();
      if (
        state &&
        state.leaseUntil === null &&
        (state.finishedAt !== null || state.attempts > (before?.attempts ?? 0))
      )
        break;
      await Bun.sleep(10);
    }
  };

  const cardStates = () =>
    asPlatform(() =>
      database
        .select({ status: tasks.status, lastError: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.tenantId, w.id)),
    );

  return {
    w,
    g,
    key,
    approvalId,
    announced,
    makeTick,
    makeDue,
    runTick,
    privateCount,
    approvalStatus,
    workState,
    cardStates,
    counts: () => ({ shareCalls, runnerCalls, startedCalls, executedCount }),
  };
}

describe("group continueWaiting retry and removal consistency", () => {
  beforeAll(() => {
    setUp();
  });

  afterAll(async () => {
    await asPlatform(async () => {
      await database.delete(workItems);
      for (const id of colleagues) {
        await database.delete(users).where(eq(users.id, id));
      }
    });
    await tearDown();
  });

  test("pre-onStarted failure keeps group row waiting so retry stays bound to group_messages and shareGate", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      if (s.counts().runnerCalls === 1)
        throw new Error("Transient pre-start lease error");
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 1,
      startedCalls: 0,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "waiting", text: "" },
    ]);
    expect(await s.privateCount()).toBe(1);
    expect(s.announced).toHaveLength(0);
    expect(await s.cardStates()).toMatchObject([{ status: "running" }]);
    expect(await s.approvalStatus()).toBe("approved");
    expect((await s.workState())?.finishedAt).toBeNull();

    await s.makeDue();
    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 1,
      runnerCalls: 2,
      startedCalls: 1,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: "私密内容不能发到群里" },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect((await s.workState())?.finishedAt).not.toBeNull();
  }, 30_000);

  test("pre-onStarted failure followed by Bot removal refuses retry execution and closes row and card", async () => {
    const s = await setupSharedGroup({ names: ["Ada", "Grace", "Hal"] });
    const tick = s.makeTick(async ({ onStarted }) => {
      if (s.counts().runnerCalls === 1)
        throw new Error("Transient pre-start lease error");
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await s.runTick(tick);
    const [waitingRow] = await s.g.lines(s.key);
    expect(waitingRow?.status).toBe("waiting");
    expect(await s.privateCount()).toBe(1);

    await runAsTenant(s.w.id, () =>
      s.g.groups.removeBots(s.w.id, s.g.channel.id, [
        waitingRow?.agentId ?? "",
      ]),
    );

    await s.makeDue();
    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 1,
      startedCalls: 0,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("owner leaving shared group before continuation closes waiting row without running detached", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await asPlatform(() =>
      database
        .delete(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, s.g.channel.id),
            eq(channelMemberships.userId, s.w.id),
          ),
        ),
    );

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 0,
      startedCalls: 0,
      executedCount: 0,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("pre-onStarted failure followed by owner leaving shared group closes waiting row without running detached", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      if (s.counts().runnerCalls === 1)
        throw new Error("Transient pre-start lease error");
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await s.runTick(tick);
    expect(await s.g.lines(s.key)).toMatchObject([{ status: "waiting" }]);

    await asPlatform(() =>
      database
        .delete(channelMemberships)
        .where(
          and(
            eq(channelMemberships.channelId, s.g.channel.id),
            eq(channelMemberships.userId, s.w.id),
          ),
        ),
    );

    await s.makeDue();
    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 1,
      startedCalls: 0,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("already-closed group row after endWaiting and removeBots does not detach into run()", async () => {
    const s = await setupSharedGroup({ names: ["Ada", "Grace", "Hal"] });
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });
    const [waitingRow] = await s.g.lines(s.key);
    await runAsTenant(s.w.id, () =>
      s.g.groups.endWaiting(s.approvalId, GROUP_WAITING_ENDED),
    );
    await runAsTenant(s.w.id, () =>
      s.g.groups.removeBots(s.w.id, s.g.channel.id, [
        waitingRow?.agentId ?? "",
      ]),
    );

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 0,
      startedCalls: 0,
      executedCount: 0,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("post-onStarted failure closes group row immediately and does not retry", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      throw new Error("Mid-stream provider failure");
    });

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 1,
      startedCalls: 1,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: "Mid-stream provider failure" },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect((await s.workState())?.finishedAt).not.toBeNull();
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("exhausted pre-onStarted retries close group row during final abandon instead of leaving it waiting", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async () => {
      throw new Error("Still unreachable before start");
    });
    await asPlatform(() =>
      database
        .update(workItems)
        .set({ attempts: DEFAULT_MAX_ATTEMPTS - 1, runAt: new Date(0) })
        .where(eq(workItems.key, s.approvalId)),
    );

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 2,
      startedCalls: 0,
      executedCount: 1,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: "Still unreachable before start" },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("soft-deleted group refuses continuation and closes waiting row and card", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await asPlatform(() =>
      database
        .update(channels)
        .set({ deletedAt: new Date() })
        .where(eq(channels.id, s.g.channel.id)),
    );
    for (let i = 0; i < 200; i += 1) {
      const [row] = await asPlatform(() =>
        database
          .select({ deletedAt: channels.deletedAt })
          .from(channels)
          .where(eq(channels.id, s.g.channel.id)),
      );
      if (row?.deletedAt) break;
      await Bun.sleep(10);
    }

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 0,
      startedCalls: 0,
      executedCount: 0,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("direct continueWaiting on a soft-deleted group refuses continuation via isChannelLive", async () => {
    const s = await setupSharedGroup();
    await asPlatform(() =>
      database
        .update(channels)
        .set({ deletedAt: new Date() })
        .where(eq(channels.id, s.g.channel.id)),
    );
    for (let i = 0; i < 200; i += 1) {
      const [row] = await asPlatform(() =>
        database
          .select({ deletedAt: channels.deletedAt })
          .from(channels)
          .where(eq(channels.id, s.g.channel.id)),
      );
      if (row?.deletedAt) break;
      await Bun.sleep(10);
    }

    let ran = 0;
    const outcome = await runAsTenant(s.w.id, () =>
      s.g.groups.continueWaiting(s.approvalId, async () => {
        ran += 1;
        return { replyText: "PRIVATE_SECRET_RESULT" };
      }),
    );
    expect(ran).toBe(0);
    expect(outcome).toEqual({ replyText: "", stopped: true });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("hard-deleted group with no group_messages or group_bot_threads refuses continuation via task card channelRef", async () => {
    const s = await setupSharedGroup();
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });

    await asPlatform(() =>
      database.delete(channels).where(eq(channels.id, s.g.channel.id)),
    );
    let remainingMessages: { id: string }[] = [];
    let remainingThreads: { threadId: string }[] = [];
    for (let i = 0; i < 200; i += 1) {
      remainingMessages = await asPlatform(() =>
        database
          .select({ id: groupMessages.id })
          .from(groupMessages)
          .where(eq(groupMessages.channelId, s.g.channel.id)),
      );
      remainingThreads = await asPlatform(() =>
        database
          .select({ threadId: groupBotThreads.threadId })
          .from(groupBotThreads)
          .where(eq(groupBotThreads.channelId, s.g.channel.id)),
      );
      if (remainingMessages.length === 0 && remainingThreads.length === 0)
        break;
      await Bun.sleep(10);
    }
    expect(remainingMessages).toHaveLength(0);
    expect(remainingThreads).toHaveLength(0);

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 0,
      startedCalls: 0,
      executedCount: 0,
    });
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
  }, 30_000);

  test("Bot removal before execution refuses before executeApprovedAction and closes row and card", async () => {
    const s = await setupSharedGroup({ names: ["Ada", "Grace", "Hal"] });
    const tick = s.makeTick(async ({ onStarted }) => {
      onStarted?.();
      return { replyText: "PRIVATE_SECRET_RESULT" };
    });
    const [waitingRow] = await s.g.lines(s.key);
    expect(waitingRow?.status).toBe("waiting");
    await runAsTenant(s.w.id, () =>
      s.g.groups.removeBots(s.w.id, s.g.channel.id, [
        waitingRow?.agentId ?? "",
      ]),
    );

    await s.runTick(tick);
    expect(s.counts()).toEqual({
      shareCalls: 0,
      runnerCalls: 0,
      startedCalls: 0,
      executedCount: 0,
    });
    expect(await s.g.lines(s.key)).toMatchObject([
      { status: "failed", text: GROUP_WAITING_ENDED },
    ]);
    expect(await s.privateCount()).toBe(0);
    expect(await s.cardStates()).toMatchObject([{ status: "failed" }]);
    expect(await s.approvalStatus()).toBe("completed");
    expect(s.announced).toHaveLength(1);
  }, 30_000);

  test("cross-tenant endGroupWaiting leaves another tenant's waiting group row untouched", async () => {
    const victim = await setupSharedGroup();
    const attacker = await world();
    const closed = await asPlatform(() =>
      endGroupWaiting(database, attacker.id, victim.approvalId),
    );
    expect(closed).toEqual([]);
    expect(await victim.g.lines(victim.key)).toMatchObject([
      { status: "waiting", text: "" },
    ]);
    expect(await victim.privateCount()).toBe(1);
  }, 30_000);

  test("cross-tenant isChannelGoneForRun and groupApprovalStop isolate tenant rows and fail closed on foreign channelRef", async () => {
    const victim = await setupSharedGroup();
    const attacker = await world();
    const [victimCard] = await asPlatform(() =>
      database
        .select({
          runRef: tasks.runRef,
          threadRef: tasks.threadRef,
          channelRef: tasks.channelRef,
        })
        .from(tasks)
        .where(eq(tasks.tenantId, victim.w.id)),
    );
    expect(victimCard?.runRef).toBeTruthy();

    // Attacker cannot see victim's task card, waiting private row, or group state.
    const victimStop = await runAsTenant(attacker.id, () =>
      groupApprovalStop(database, attacker.id, victim.approvalId, {
        botId: victim.w.bot,
        threadId: victimCard?.threadRef ?? `thread-${randomUUID()}`,
        continuation: { runId: victimCard?.runRef ?? undefined },
      }),
    );
    expect(victimStop).toBeUndefined();
    const victimGone = await runAsTenant(attacker.id, () =>
      isChannelGoneForRun(
        database,
        attacker.id,
        victimCard?.runRef ?? undefined,
        victimCard?.threadRef ?? undefined,
      ),
    );
    expect(victimGone).toBe(false);

    // A forged card owned by attacker referencing victim's live channel fails closed without reading victim's channel.
    const forgedRunRef = `forged-${randomUUID()}`;
    const forgedThreadId = `forged-thread-${randomUUID()}`;
    await runAsTenant(attacker.id, () =>
      database.transaction(async (tx) => {
        await tx.insert(tasks).values({
          tenantId: attacker.id,
          title: "Forged",
          status: "running",
          source: "chat",
          channelRef: victim.g.channel.id,
          runRef: forgedRunRef,
        });
        expect(
          await isChannelGoneForRun(
            tx,
            attacker.id,
            forgedRunRef,
            forgedThreadId,
          ),
        ).toBe(true);
        expect(
          await groupApprovalStop(tx, attacker.id, `approval-${randomUUID()}`, {
            botId: attacker.bot,
            threadId: forgedThreadId,
            continuation: { runId: forgedRunRef },
          }),
        ).toEqual({ why: "gone", inGroup: true });
      }),
    );
    expect(await victim.g.lines(victim.key)).toMatchObject([
      { status: "waiting", text: "" },
    ]);
  }, 30_000);

  test("ordinary DM with live personal channel or thread card and cardless DM pass groupApprovalStop", async () => {
    const dm = await world();
    const personalChannelId = `dm-ch-${randomUUID()}`;
    const dmThreadId = `dm-th-${randomUUID()}`;
    const otherThreadId = `dm-other-${randomUUID()}`;
    const channelRunRef = `dm-run-ch-${randomUUID()}`;
    const threadRunRef = `dm-run-th-${randomUUID()}`;

    await runAsTenant(dm.id, () =>
      database.transaction(async (tx) => {
        await tx
          .insert(channels)
          .values({ id: personalChannelId, name: "DM", description: "" });
        await tx.insert(threads).values([
          { id: dmThreadId, tenantId: dm.id, agentId: dm.bot },
          { id: otherThreadId, tenantId: dm.id, agentId: dm.bot },
        ]);
        await tx.insert(tasks).values([
          {
            tenantId: dm.id,
            title: "DM channel card",
            status: "running",
            source: "chat",
            channelRef: personalChannelId,
            runRef: channelRunRef,
          },
          {
            tenantId: dm.id,
            title: "DM thread card",
            status: "running",
            source: "handoff",
            channelRef: otherThreadId,
            runRef: threadRunRef,
          },
        ]);
        // Live personal channel card
        expect(
          await groupApprovalStop(tx, dm.id, `ap-${randomUUID()}`, {
            botId: dm.bot,
            threadId: dmThreadId,
            continuation: { runId: channelRunRef },
          }),
        ).toBeUndefined();
        // Live handoff/delivery card pointing at another thread owned by the same tenant
        expect(
          await groupApprovalStop(tx, dm.id, `ap-${randomUUID()}`, {
            botId: dm.bot,
            threadId: dmThreadId,
            continuation: { runId: threadRunRef },
          }),
        ).toBeUndefined();
        // Cardless DM compatibility
        expect(
          await groupApprovalStop(tx, dm.id, `ap-${randomUUID()}`, {
            botId: dm.bot,
            threadId: dmThreadId,
            continuation: { runId: `no-card-${randomUUID()}` },
          }),
        ).toBeUndefined();
      }),
    );
  }, 30_000);

  test("non-group continuation with unknown threadId still runs normally", async () => {
    const s = await setupSharedGroup();
    let ran = 0;
    const outcome = await runAsTenant(s.w.id, () =>
      s.g.groups.continueWaiting(
        `non-group-${randomUUID()}`,
        async () => {
          ran += 1;
          return { replyText: "dm-ok" };
        },
        { threadId: `dm-${randomUUID()}`, hasStarted: () => false },
      ),
    );
    expect(ran).toBe(1);
    expect(outcome).toEqual({ replyText: "dm-ok" });
  }, 30_000);
});
