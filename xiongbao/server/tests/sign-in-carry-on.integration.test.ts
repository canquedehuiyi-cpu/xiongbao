import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { WAITING_ACCESS_REVOKED } from "../src/approvals/resume-sweep";
import { createAutomationStore } from "../src/automations/store";
import { createGroupStore } from "../src/channels/group";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  automationFirings,
  automations,
  automationTriggers,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  AUTOMATION_OFF_REASON,
  CARD_CANCELLED_REASON,
  CONVERSATION_GONE_REASON,
  CUT_OFF_REASON,
  createSignInTurns,
  ROUTINE_OFF_REASON,
  SIGN_IN_TURN_KIND,
  TOO_LATE_REASON,
} from "../src/passwords/carry-on";
import {
  createSignInResumer,
  createWaitStanding,
} from "../src/passwords/resume";
import { createSignInService } from "../src/passwords/service";
import { createPasswordStore } from "../src/passwords/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineStore } from "../src/routines/store";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import {
  currentSignIn,
  stoppedInQueue,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import {
  type HoldConversation,
  NEVER_FREE_REASON,
  oneAtATime,
  WAIT_AT_MOST_MS,
} from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import {
  configureSignIn,
  createSignInOfWork,
  endRunsAtCut,
  pauseAccountWork,
  QUEUED_CUT_REASON,
  stopQueuedTurns,
} from "../src/xiongbao-account/sign-in";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 本人处理完「请登录网站」以后，停下的那一轮接着做。它要等的对话可能正忙，服务也可能在这时重启：不能丢，
 * 做不成要在对话里说，等着它的例行任务不能一直停在「等你处理」。真的 PostgreSQL、队列、运行器和登录请求，
 * 只有模型是假的；「另一台服务器」是另一套只认数据库的 `createSignInTurns`。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice: AgentActor = { id: `carry-on-${suite}`, role: "user" };
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const channelStore = createChannelStore(
  database,
  profiles,
  createThreadIdentity("test-deployment"),
);
const store = createPasswordStore(database);
const board = createTaskProjector(database);
const abortRun = async () => undefined;
const signInOf = createSignInOfWork({ database, abortRun });
const asAlice = <T>(body: () => Promise<T>) => runAsTenant(alice.id, body);
const asLoop = <T>(body: () => Promise<T>) => runAsTenant("platform", body);

let botId = "";
let place: Workplace;
let said: string[] = [];
let refusal: string | undefined;
/** 接着做的那一轮算哪种登录的。 */
let signedInWith: string[] = [];

beforeAll(async () => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
  await asAlice(() =>
    database
      .insert(users)
      .values({ id: alice.id, email: `${alice.id}@example.test` }),
  );
  botId = (
    await asAlice(() =>
      profiles.create(alice, {
        name: "小熊",
        title: "测试员工",
        roleDescription: "Mock only.",
        visibility: "private",
      }),
    )
  ).id;
});

beforeEach(() => {
  place = { told: [], said: [], doneAfterMs: 10 };
  said = [];
  refusal = undefined;
  signedInWith = [];
});

afterAll(async () => {
  configureSignIn({});
  resetBotLifecycleForTests();
  await asAlice(async () => {
    await database.delete(workItems).where(eq(workItems.tenantId, alice.id));
    await database.delete(users).where(eq(users.id, alice.id));
  }).catch(() => undefined);
  await database.$client.close();
});

/** 一台服务器：接法照 `index.ts`。 */
function server(
  faults: {
    hold?: (hold: HoldConversation) => HoldConversation;
    /** 还没去占对话以前。 */
    before?: () => void;
    offer?: () => void;
    say?: () => void;
    resumeResponsibility?: (
      ownerUserId: string,
      runId: string,
      response: string,
    ) => Promise<unknown>;
  } = {},
) {
  const here = conversationServer({
    database,
    name: `carry-on-${randomUUID().slice(0, 8)}`,
    place,
  });
  const hold: HoldConversation = (turn) => here.runner.hold(turn);
  const queue = createWorkQueue(database);
  const turns = createSignInTurns({
    queue: {
      ...queue,
      offer: async (item) => {
        faults.offer?.();
        return queue.offer(item);
      },
    },
    owner: `carry-on-${randomUUID()}`,
    request: store.request,
    hold: faults.hold?.(hold) ?? hold,
    standing: createWaitStanding(database),
    refused: async ({ ownerUserId }, arranged) =>
      refusal ??
      ((await accessLost(database, ownerUserId))
        ? WAITING_ACCESS_REVOKED
        : (await stoppedInQueue(ownerUserId)) ||
            (await signInOf(ownerUserId, arranged)).cut
          ? QUEUED_CUT_REASON
          : undefined),
    resume: (request, holdIt, failed) =>
      createSignInResumer({
        database,
        resumeResponsibility:
          faults.resumeResponsibility ?? (async () => undefined),
        continueTurn: async (input) => {
          faults.before?.();
          signedInWith.push(await currentSignIn(input.ownerUserId));
          return oneAtATime(
            holdIt,
            here.runTurn,
          )({
            ownerUserId: input.ownerUserId,
            routineId: "sign-in",
            agentId: input.botId,
            threadId: input.snapshot.threadId,
            instruction: "",
            initiator: { kind: "person" },
            continuation: {
              snapshot: input.snapshot,
              result: input.result,
              messageId: input.messageId,
            },
          });
        },
        recordReply: async ({ text }) => {
          faults.say?.();
          said.push(text);
        },
        board,
        failedUnheard: failed,
      })(request),
  });
  return {
    ...turns,
    hold,
    /** 到点的都开工，做完再回来。 */
    async sweep() {
      await dueNow();
      await Promise.all(await asLoop(() => turns.tick()));
    },
  };
}

type Task = Awaited<ReturnType<typeof answered>>;

const dueNow = () =>
  asAlice(() =>
    database
      .update(workItems)
      .set({ runAt: sql`now()` })
      .where(eq(workItems.kind, SIGN_IN_TURN_KIND)),
  );

/** 一段对话，里面的例行任务停在「请登录商城」，本人刚刚答了。 */
async function answered(
  here: ReturnType<typeof server>,
  /** 停下的那一轮是谁叫起来的；不说就是本人。 */
  initiator?: (work: { routineId: string }) => { kind: string; id: string },
  threadOf?: (channel: { id: string; threadId: string }) => Promise<string>,
) {
  const channel = await asAlice(() => channelStore.create(alice, [botId]));
  const threadId = (await threadOf?.(channel)) ?? channel.threadId;
  const routineId = `routine_${randomUUID()}`;
  const runId = `run_${randomUUID()}`;
  const stoppedRunId = `run-${randomUUID()}`;
  const service = createSignInService({
    store,
    gateway: {} as never,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved: here.answered,
  });
  const actor = {
    id: alice.id,
    userId: alice.id,
    initiator: { kind: "person" },
  } as never;
  const request = await asAlice(() =>
    service.request({
      ownerUserId: alice.id,
      botId,
      site: "https://shop.example.test",
      actor,
      threadId,
      toolCallId: "call-1",
      continuation: {
        runId: stoppedRunId,
        // 例行任务自己开的那张卡。
        cardRef: runId,
        threadId,
        toolCallId: "call-1",
        toolName: "computer_request_sign_in",
        args: {},
        messages: [
          { id: "u", role: "user", content: "登录商城，把订单提交了" },
          {
            id: "a",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "computer_request_sign_in", arguments: "{}" },
              },
            ],
          },
        ],
        state: {},
        forwardedProps: {},
        initiator: (initiator?.({ routineId }) ?? {
          kind: "person",
        }) as { kind: "person" },
      },
    }),
  );
  await asAlice(async () => {
    await database.insert(routines).values({
      id: routineId,
      ownerUserId: alice.id,
      agentId: botId,
      channelId: channel.id,
      instruction: "每天去商城提交订单",
      cron: "0 9 * * *",
      timezone: "UTC",
      nextRunAt: new Date(Date.now() + 24 * 60 * 60_000),
    } as typeof routines.$inferInsert);
    await database.insert(routineRuns).values({
      id: runId,
      routineId,
      status: "waiting",
      waiting: { signInRequestId: request.id },
    } as typeof routineRuns.$inferInsert);
    // 停在登录上时，它的卡先按「待查收」收着。
    await board.opened({
      tenantId: alice.id,
      runRef: runId,
      executorAgentId: botId,
      channelRef: channel.id,
      title: "每天提交订单",
      source: "routine",
    });
    await board.finished({ tenantId: alice.id, runRef: runId });
  });
  return {
    channel,
    threadId,
    routineId,
    stoppedRunId,
    requestId: request.id,
    card: async () =>
      (
        await asAlice(() =>
          database
            .select({ status: tasks.status })
            .from(tasks)
            .where(eq(tasks.runRef, runId)),
        )
      )[0]?.status,
    /** 本人点了取消，员工照样接着说下去。 */
    answer: () =>
      asAlice(() =>
        withWorkSignIn(alice.id, "own", () =>
          service.cancel(alice.id, request.id, actor),
        ),
      ),
    occupy: () =>
      asAlice(() =>
        here.hold({
          threadId,
          runId: randomUUID(),
          agentId: botId,
        }),
      ),
    routineRun: async () =>
      (
        await asAlice(() =>
          database.select().from(routineRuns).where(eq(routineRuns.id, runId)),
        )
      )[0],
    item: async () =>
      (
        await asAlice(() =>
          database
            .select()
            .from(workItems)
            .where(
              and(
                eq(workItems.kind, SIGN_IN_TURN_KIND),
                eq(workItems.key, request.id),
              ),
            ),
        )
      )[0],
    /** 等了这么久。 */
    waitedFor: (ms: number) =>
      asAlice(() =>
        database
          .update(workItems)
          .set({
            payload: sql`${workItems.payload} || ${JSON.stringify({
              waitingSince: Date.now() - ms,
              askedAt: Date.now(),
            })}::text::jsonb`,
          })
          .where(eq(workItems.key, request.id)),
      ),
  };
}

test("等对话时服务重启：另一台服务器接着做，做一次，例行任务收好", async () => {
  const before = server();
  const task = await answered(before);
  const busy = await task.occupy();
  await task.answer();
  await before.sweep();
  await before.sweep();
  expect(place.told).toEqual([]);
  expect((await task.routineRun())?.status).toBe("waiting");
  // 只是在等，不算试过。
  expect((await task.item())?.attempts).toBe(0);
  await busy.release();

  const after = server();
  await after.sweep();
  expect(place.told.map(({ state }) => state)).toEqual(["done"]);
  expect(await task.routineRun()).toMatchObject({
    status: "succeeded",
    error: null,
    waiting: null,
  });
  // 还是本人答的时候那种登录的事。
  expect(signedInWith.at(-1)).toBe("own");
  expect(said).toHaveLength(1);

  await Promise.all([before.sweep(), after.sweep()]);
  expect(place.told).toHaveLength(1);
});

test("做到一半服务没了：不重做，在对话里说，例行任务收成没做完", async () => {
  const before = server();
  const task = await answered(before);
  await task.answer();
  place.doneAfterMs = null;
  await dueNow();
  const [died] = await asLoop(() => before.tick());
  for (let tries = 0; !place.told.length && tries < 300; tries += 1)
    await Bun.sleep(20);
  expect(place.told).toHaveLength(1);

  const after = server();
  await after.sweep();
  // 还在做它的人手里。
  expect((await task.routineRun())?.status).toBe("waiting");
  await asAlice(() =>
    database
      .update(workItems)
      .set({ leaseUntil: sql`now() - interval '1 second'` })
      .where(eq(workItems.key, task.requestId)),
  );
  await after.sweep();
  expect(place.told).toHaveLength(1);
  expect(said).toEqual([
    `你处理完登录以后，这件事没能接着做：${CUT_OFF_REASON}`,
  ]);
  expect(await task.routineRun()).toMatchObject({
    status: "failed",
    error: said[0],
    waiting: null,
  });
  expect((await task.item())?.finishedAt).toBeTruthy();
  place.told[0]?.finish();
  await died;
  // 那台其实没死、后来做完了，也不把记录改回去。
  expect((await task.routineRun())?.status).toBe("failed");
});

test("等的时候停用了、等够两个小时：都不再做，在对话里说为什么", async () => {
  for (const [why, reason] of [
    ["refused", "账号已停用"],
    ["never free", NEVER_FREE_REASON],
  ]) {
    said = [];
    refusal = undefined;
    const here = server();
    const task = await answered(here);
    const busy = await task.occupy();
    await task.answer();
    await here.sweep();
    if (why === "refused") {
      refusal = reason;
      await busy.release();
    } else {
      await task.waitedFor(WAIT_AT_MOST_MS + 1);
    }
    await here.sweep();
    if (why !== "refused") await busy.release();
    await here.sweep();
    expect(place.told).toEqual([]);
    expect(said).toEqual([`你处理完登录以后，这件事没能接着做：${reason}`]);
    expect((await task.routineRun())?.status).toBe("failed");
    // 什么都没做，卡不能留在「待查收」。
    expect(await task.card()).toBe("failed");
    expect((await task.item())?.finishedAt).toBeTruthy();
  }
});

test("等的时候本人删掉对话、删掉或停用那个例行任务：不再做，说明为什么", async () => {
  const routineStore = createRoutineStore(database);
  for (const [callOff, reason] of [
    [
      ({ channel }: Task) => channelStore.softDelete(alice, channel.id),
      CONVERSATION_GONE_REASON,
    ],
    [
      ({ routineId }: Task) => routineStore.remove(alice.id, routineId),
      ROUTINE_OFF_REASON,
    ],
    [
      ({ routineId }: Task) =>
        routineStore.setEnabled(alice.id, routineId, false),
      ROUTINE_OFF_REASON,
    ],
  ] as const) {
    said = [];
    const here = server();
    const task = await answered(here);
    const busy = await task.occupy();
    await task.answer();
    await here.sweep();
    await asAlice(async () => {
      await callOff(task);
    });
    await busy.release();
    await here.sweep();
    expect(place.told).toEqual([]);
    const told = `你处理完登录以后，这件事没能接着做：${reason}`;
    // 对话删了，就没有地方说了。
    expect(said).toEqual(reason === CONVERSATION_GONE_REASON ? [] : [told]);
    const run = await task.routineRun();
    if (run) expect(run).toMatchObject({ status: "failed", error: told });
    expect(await task.card()).toBe("failed");
    expect((await task.item())?.finishedAt).toBeTruthy();
  }
});

/** 占住对话，本人答了登录，接着做的一轮排着等。 */
async function waiting(...how: Tail<Parameters<typeof answered>>) {
  const here = server();
  const task = await answered(here, ...how);
  const busy = await task.occupy();
  await task.answer();
  await here.sweep();
  expect(place.told).toEqual([]);
  return {
    task,
    /** 对话空出来，轮到它。 */
    async itsTurn() {
      await busy.release();
      await here.sweep();
      expect((await task.item())?.finishedAt).toBeTruthy();
    },
    sweep: here.sweep,
  };
}
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest]
  ? Rest
  : never;
const failedFor = (reason: string) => [
  `你处理完登录以后，这件事没能接着做：${reason}`,
];

/** 熊宝账号断开或者恢复，和生产里的先后一样。 */
async function bearCut(disabled: boolean) {
  await asAlice(() =>
    database.transaction(async (transaction) => {
      await transaction
        .insert(xiongbaoAccountLinks)
        .values({
          userId: alice.id,
          accountId: randomUUID(),
          userName: "熊",
          disabled,
        })
        .onConflictDoUpdate({
          target: xiongbaoAccountLinks.userId,
          set: { disabled },
        });
      if (disabled) await stopQueuedTurns(transaction, alice.id);
    }),
  );
  if (!disabled) return;
  endRunsAtCut(alice.id);
  await pauseAccountWork({ database, abortRun }, alice.id);
}

test("看不出凭哪种登录安排的例行任务，等着时熊宝断开：没开工就说没开工，卡不留在「待查收」", async () => {
  for (const [restored, stillBusy] of [
    [false, false],
    [false, true],
    [true, false],
  ]) {
    said = [];
    await bearCut(false);
    const { task, itsTurn, sweep } = await waiting(({ routineId }) => ({
      kind: "routine",
      id: routineId,
    }));
    await bearCut(true);
    if (restored) await bearCut(false);
    if (stillBusy) await sweep();
    await itsTurn();
    await bearCut(false);
    expect(place.told).toEqual([]);
    expect(await task.routineRun()).toMatchObject({
      status: "failed",
      error: expect.stringContaining(QUEUED_CUT_REASON),
    });
    expect(await task.card()).toBe("failed");
  }
});

test("正要去占对话时熊宝断开，对话又正忙：一样说没开工，不再等", async () => {
  await bearCut(false);
  let cut = false;
  const here = server({
    hold: (hold) => async (turn) => {
      if (cut) await bearCut(true);
      return hold(turn);
    },
  });
  const task = await answered(here, ({ routineId }) => ({
    kind: "routine",
    id: routineId,
  }));
  const busy = await task.occupy();
  await task.answer();
  await here.sweep();
  cut = true;
  await here.sweep();
  await busy.release();
  await bearCut(false);
  expect(place.told).toEqual([]);
  expect(await task.routineRun()).toMatchObject({
    status: "failed",
    error: QUEUED_CUT_REASON,
  });
  expect(await task.card()).toBe("failed");
  expect((await task.item())?.finishedAt).toBeTruthy();
});

/** 一个自动任务和它的一次触发，停在登录上。 */
async function automation(values: { runCount?: number; maxRuns?: number }) {
  return asAlice(async () => {
    const target = { kind: "waker", agentId: botId, instruction: "提交订单" };
    const [row] = await database
      .insert(automations)
      .values({
        tenantId: alice.id,
        name: "每天提交订单",
        target,
        signedInWith: "own",
        ...values,
      } as typeof automations.$inferInsert)
      .returning();
    const automationId = row?.id as string;
    const [trigger] = await database
      .insert(automationTriggers)
      .values({
        tenantId: alice.id,
        automationId,
        config: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      } as typeof automationTriggers.$inferInsert)
      .returning();
    const [firing] = await database
      .insert(automationFirings)
      .values({
        tenantId: alice.id,
        automationId,
        triggerId: trigger?.id,
        externalId: randomUUID(),
        fingerprint: "seed",
        target,
        status: "failed",
      } as typeof automationFirings.$inferInsert)
      .returning();
    return {
      id: automationId,
      initiator: () => ({
        kind: "routine",
        id: `automation-firing:${firing?.id}`,
      }),
    };
  });
}

test("等的时候本人停用或者删掉那个自动任务：不再做；做完最后一次自己关掉的，照做", async () => {
  const store = createAutomationStore(database);
  for (const [values, callOff, off] of [
    [{}, (id: string) => store.setEnabled(id, false), true],
    [{}, (id: string) => store.softDelete(id), true],
    [
      { runCount: 3, maxRuns: 3 },
      (id: string) => store.setEnabled(id, false),
      false,
    ],
  ] as const) {
    said = [];
    place.told = [];
    const work = await automation(values);
    const { itsTurn } = await waiting(work.initiator);
    await asAlice(async () => {
      await callOff(work.id);
    });
    await itsTurn();
    expect(place.told).toHaveLength(off ? 0 : 1);
    if (off) expect(said).toEqual(failedFor(AUTOMATION_OFF_REASON));
  }
});

test("群里问的登录，等的时候删了群：不再做；群还在的照做", async () => {
  const groups = createGroupStore(database, randomUUID);
  for (const deleted of [true, false]) {
    said = [];
    const { task, itsTurn } = await waiting(undefined, (channel) =>
      asAlice(() => groups.thread(alice.id, channel.id, botId)),
    );
    expect(task.threadId).not.toBe(task.channel.threadId);
    if (deleted)
      await asAlice(async () => {
        await channelStore.softDelete(alice, task.channel.id);
      });
    await itsTurn();
    expect(place.told).toHaveLength(deleted ? 0 : 1);
  }
});

test("在跟的一张卡做到一半等登录：等的时候取消了，不再做；没取消的照做", async () => {
  const delivery = createDelivery(database);
  /** 停下的那一轮是这张卡的第一轮，或者后来接着做的一轮。 */
  const followed = async (task: Task, later: boolean) => {
    const runRef = later ? `run-${randomUUID()}` : task.stoppedRunId;
    const cardId = await board.opened({
      tenantId: alice.id,
      runRef,
      executorAgentId: botId,
      channelRef: task.channel.id,
      title: "提交订单",
      source: "chat",
    });
    const id = String(cardId);
    await delivery.markTracked(alice.id, id, "system", {
      threadRef: task.threadId,
    });
    if (later) {
      await delivery.attachRun(alice.id, id, task.stoppedRunId);
      await delivery.runEnded(alice.id, id, {
        runId: task.stoppedRunId,
        failed: false,
      });
    }
    return id;
  };
  for (const [cancelled, laterRound] of [
    [true, false],
    [true, true],
    [false, false],
  ]) {
    said = [];
    place.told = [];
    const here = server();
    const task = await answered(here);
    const cardId = await followed(task, Boolean(laterRound));
    const busy = await task.occupy();
    await task.answer();
    await here.sweep();
    if (cancelled)
      expect(
        await delivery.cancelTask(alice.id, cardId, `user:${alice.id}`),
      ).toBeTruthy();
    await busy.release();
    await here.sweep();
    expect(place.told).toHaveLength(cancelled ? 0 : 1);
    if (cancelled) expect(said).toEqual(failedFor(CARD_CANCELLED_REASON));
  }
});

test("答的时候例行任务早就停用了：本人照样处理了登录，这一次接着做完", async () => {
  const here = server();
  const task = await answered(here);
  await asAlice(() =>
    createRoutineStore(database).setEnabled(alice.id, task.routineId, false),
  );
  await task.answer();
  await here.sweep();
  expect(place.told).toHaveLength(1);
  expect((await task.routineRun())?.status).toBe("succeeded");
});

test("隔了一天多才轮到（服务停过，或者退回过旧版）：不突然补做，在对话里说", async () => {
  const here = server();
  const task = await answered(here);
  await task.answer();
  await asAlice(() =>
    database
      .update(signInRequests)
      .set({ resolvedAt: sql`now() - interval '25 hours'` })
      .where(eq(signInRequests.id, task.requestId)),
  );
  await here.sweep();
  expect(place.told).toEqual([]);
  expect(said).toEqual([
    `你处理完登录以后，这件事没能接着做：${TOO_LATE_REASON}`,
  ]);
  expect((await task.routineRun())?.status).toBe("failed");
  expect((await task.item())?.finishedAt).toBeTruthy();
});

test("对话已经删了，话写不进去：例行任务照样收好，不会一直等本人", async () => {
  const here = server({
    say: () => {
      throw new Error("This conversation is gone.");
    },
  });
  const task = await answered(here);
  await task.answer();
  await here.sweep();
  expect(place.told).toHaveLength(1);
  expect((await task.routineRun())?.status).toBe("succeeded");
});

test("开工前后数据库断了一下：什么都没做，过一会儿再来，不算失败", async () => {
  let dropped = 0;
  const drop = (times: number) => {
    if (dropped >= times) return;
    dropped += 1;
    throw new Error("Connection closed");
  };
  const here = server({
    offer: () => drop(1),
    before: () => drop(2),
    hold: (hold) => async (turn) => {
      drop(3);
      return hold(turn);
    },
  });
  const task = await answered(here);
  // 排进队列时断的那一下，当场再试；本人答过一次，不能再答。
  await task.answer();
  expect(dropped).toBe(1);
  await here.sweep();
  await here.sweep();
  expect(dropped).toBe(3);
  expect(said).toEqual([]);
  expect((await task.routineRun())?.status).toBe("waiting");
  await here.sweep();
  expect(place.told.map(({ state }) => state)).toEqual(["done"]);
  expect((await task.routineRun())?.status).toBe("succeeded");
});

test("长期目标等着这次登录：交回给目标自己接着做，交回时断了一下也不另开一轮", async () => {
  let dropped = false;
  const goals = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: `goal-${suite}` }),
  });
  const here = server({
    resumeResponsibility: async (...answer) => {
      await goals.resumeWaiting(...answer);
      if (dropped) return;
      dropped = true;
      throw new Error("Connection closed");
    },
  });
  const task = await answered(here);
  const goal = await asAlice(() =>
    goals.create(alice.id, {
      agentId: botId,
      channelId: task.channel.id,
      title: "盯着订单",
      instruction: "看一眼",
      successCriteria: "看过",
      trial: false,
    }),
  );
  const { runIds } = await asAlice(() =>
    goals.ingestEvent({
      ownerUserId: alice.id,
      responsibilityId: goal.id,
      source: "manual",
      externalId: randomUUID(),
      type: "requested",
      payload: {},
    }),
  );
  const ofRun = eq(responsibilityRuns.id, runIds[0] as string);
  await asAlice(() =>
    database
      .update(responsibilityRuns)
      .set({
        status: "waiting",
        waiting: { signInRequestId: task.requestId } as never,
      })
      .where(ofRun),
  );
  await task.answer();
  await here.sweep();
  await here.sweep();
  expect(dropped).toBe(true);
  expect(place.told).toEqual([]);
  expect(said).toEqual([]);
  const [run] = await asAlice(() =>
    database.select().from(responsibilityRuns).where(ofRun),
  );
  expect(run?.status).toBe("queued");
  expect(run?.continuation).toMatchObject({
    waiting: { signInRequestId: task.requestId },
  });
  expect((await task.item())?.finishedAt).toBeTruthy();
});

test("没有停下的一轮等着这次登录：什么也不排", async () => {
  const here = server();
  const [row] = await asAlice(() =>
    database
      .insert(signInRequests)
      .values({
        id: `plain-${suite}`,
        ownerUserId: alice.id,
        botId,
        origin: "https://shop.example.test",
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning(),
  );
  await asAlice(() =>
    here.answered({
      ...row,
      continuation: null,
    } as Parameters<typeof here.answered>[0]),
  );
  const items = await asAlice(() =>
    database
      .select()
      .from(workItems)
      .where(eq(workItems.key, `plain-${suite}`)),
  );
  expect(items).toEqual([]);
});

// 放在最后：停用过一次，这以前答的都算停用以前的，别的测试拿不到这个人的旧答复了。
for (const met of [false, true])
  test(`等的时候整个账号停用又恢复（停用期间${met ? "轮到过" : "没轮到"}）：作废，对话空出来也不做，例行任务和卡都写明`, async () => {
    const here = server();
    const task = await answered(here);
    const busy = await task.occupy();
    await task.answer();
    await here.sweep();
    await suspendTenant(database, alice.id, { id: "operator" });
    if (met) {
      await busy.release();
      await here.sweep();
    }
    await restoreTenant(database, alice.id);
    if (!met) await busy.release();
    await here.sweep();
    await here.sweep();
    expect(place.told).toEqual([]);
    expect(await task.routineRun()).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
      waiting: null,
    });
    expect((await task.item())?.finishedAt).not.toBeNull();
    expect(await task.card()).toBe("failed");
  });
