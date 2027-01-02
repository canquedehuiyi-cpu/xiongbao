import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { and, eq, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { HEARTBEAT_PREFIX } from "../src/agents/light-model";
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
  channelAgents,
  channels,
  groupTaskRuns,
  heartbeatRuns,
  responsibilities,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  tasks,
  users,
  wakerFlowRequests,
  wakerFlows,
  wakerGroups,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { giveUpWaiting } from "../src/devices/queue";
import { createHeartbeatStore } from "../src/heartbeat/store";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import {
  AUTOMATION_OFF_REASON,
  CARD_CANCELLED_REASON,
  CONVERSATION_GONE_REASON,
  CUT_OFF_REASON,
  createSignInTurns,
  HANDED_OVER_REASON,
  OUT_OF_GROUP_REASON,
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
import { GROUP_RUN_PREFIX } from "../src/pipeline/initiator";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineStore } from "../src/routines/store";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { ACCOUNT_REVOKER } from "../src/tenant/bans";
import { runAsTenant } from "../src/tenant/context";
import {
  currentSignIn,
  type SignedInWith,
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
/** 群里等着的那一行，替哪次登录收掉的。 */
let rowsEnded: string[] = [];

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
  rowsEnded = [];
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
    /** 在看板上收卡以前。 */
    board?: () => void;
    /** 接着做的一轮没轮到员工就结束了，它是这样答的。 */
    ended?: { replyText: string; stopped?: true };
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
          if (faults.ended) return faults.ended;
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
        board: {
          finished: async (...ended) => {
            faults.board?.();
            await board.finished(...ended);
          },
        },
        endGroupWait: async (id) => rowsEnded.push(id),
        failedUnheard: failed,
      })(request),
  });
  return {
    ...turns,
    hold,
    stopTenant: here.runner.stopTenant.bind(here.runner),
    /** 到点的都开工，做完再回来。 */
    async sweep() {
      await dueNow();
      await Promise.all(await asLoop(() => turns.tick()));
    },
  };
}

type Task = Awaited<ReturnType<typeof answered>>;

const cardOf = async (runRef: string) =>
  (
    await asAlice(() =>
      database.select().from(tasks).where(eq(tasks.runRef, runRef)),
    )
  )[0];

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
  initiator?: (work: { routineId: string }) => {
    kind: string;
    id: string;
    origin?: { kind: string; id: string };
  },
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
    await board.finished({
      tenantId: alice.id,
      runRef: runId,
      deliverableRef: { kind: "deliverable", id: "上半截做出来的表" },
    });
  });
  return {
    channel,
    threadId,
    routineId,
    stoppedRunId,
    requestId: request.id,
    card: async () => (await cardOf(runId))?.status,
    made: async () => (await cardOf(runId))?.deliverableRef,
    /** 本人点了取消，员工照样接着说下去。`via`：处理的时候是凭哪种登录进来的。 */
    answer: (via: SignedInWith = "own") =>
      asAlice(() =>
        withWorkSignIn(alice.id, via, () =>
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
    // 停下来等登录以前做出来的，还在卡上。
    expect(await task.made()).toMatchObject({ id: "上半截做出来的表" });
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

/** 熊宝账号断开或者恢复，和生产里的先后一样。`interrupted`：断开记下了，服务就停了，活还没来得及暂停。 */
async function bearCut(disabled: boolean, interrupted = false) {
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
  if (interrupted) return;
  await pauseAccountWork({ database, abortRun }, alice.id);
}

test("等着时熊宝断开，看例行任务是凭哪种登录安排的，不看登录是凭哪种进来处理的：邮箱安排的照做", async () => {
  for (const arranged of ["own", "xiongbao", null] as const)
    for (const what of ["没断开", "断开了", "断开又恢复"]) {
      place.told = [];
      await bearCut(false);
      const here = server();
      const task = await answered(here, ({ routineId }) => ({
        kind: "routine",
        id: routineId,
      }));
      await asAlice(() =>
        database
          .update(routines)
          .set({ signedInWith: arranged })
          .where(eq(routines.id, task.routineId)),
      );
      const busy = await task.occupy();
      await task.answer(arranged === "own" ? "xiongbao" : "own");
      await here.sweep();
      if (what !== "没断开") await bearCut(true);
      if (what === "断开又恢复") await bearCut(false);
      await busy.release();
      await here.sweep();
      await bearCut(false);
      const goesOn = arranged === "own" || what === "没断开";
      expect(place.told).toHaveLength(goesOn ? 1 : 0);
      expect((await task.routineRun())?.status).toBe(
        goesOn ? "succeeded" : "failed",
      );
      // 它再安排的活也跟着它。
      if (goesOn) expect(signedInWith.at(-1)).toBe(arranged ?? "unknown");
    }
});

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
    if (stillBusy) {
      await sweep();
      // 不用等到对话空出来。
      expect((await task.item())?.finishedAt).toBeTruthy();
    }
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
  // 群里等着的那一行是留给下一次再来的，不来了就收掉。
  expect(rowsEnded).toEqual([task.requestId]);
});

/** 一个自动任务和它的一次触发，停在登录上。 */
async function automation(values: {
  runCount?: number;
  maxRuns?: number;
  enabled?: boolean;
  endDate?: Date;
}) {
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
      triggerId: trigger?.id as string,
      firingId: firing?.id as string,
      initiator: () => ({
        kind: "routine",
        id: `automation-firing:${firing?.id}`,
      }),
    };
  });
}

test("等的时候本人停用或者删掉那个自动任务：不再做，过了截止日期、连着失败太多次也一样；做完最后一次自己关掉的，照做", async () => {
  const store = createAutomationStore(database);
  type Work = Awaited<ReturnType<typeof automation>>;
  const off = ({ id }: Work) => store.setEnabled(id, false);
  const remove = ({ id }: Work) => store.softDelete(id);
  /** 过了截止日期又触发一次，它发现到期，自己关掉。 */
  const expire = async ({ id, triggerId }: Work) => {
    await database
      .update(automations)
      .set({ endDate: new Date(Date.now() - 1_000) })
      .where(eq(automations.id, id));
    const fired = await store.beginFiring({
      automationId: id,
      triggerId,
      externalId: randomUUID(),
      fingerprint: "after",
    } as Parameters<typeof store.beginFiring>[0]);
    expect(fired).toEqual({ status: "stopped", reason: "end_date" });
  };
  const trip = async ({ id, firingId }: Work) =>
    expect(await store.tripBreaker(id, firingId, 1)).toBe(true);
  /** 本人已经停用了，不算是连着失败停的。 */
  const failAgain = async ({ id, firingId }: Work) =>
    expect(await store.tripBreaker(id, firingId, 1)).toBe(false);
  const lastRunDone = { runCount: 3, maxRuns: 3, enabled: false };
  const over = { endDate: new Date(Date.now() - 1_000) };
  for (const [what, values, meanwhile, done] of [
    ["停用", {}, off, false],
    ["删掉", {}, remove, false],
    ["停用又打开", {}, reopened, true],
    ["截止日期过了才停用", over, off, false],
    ["停用以后才过截止日期", {}, offAnd(expireOnly), false],
    ["停用以后又失败，凑满了次数", {}, offAnd(failAgain), false],
    // 它自己关掉的，和本人关的分不清：不做，在对话里说。
    ["过了截止日期又触发，自己关掉", {}, expire, false],
    ["连着失败太多次，自己关掉", {}, trip, false],
    ["做完最后一次", lastRunDone, off, true],
    ["做完最后一次，又把次数调大、打开", lastRunDone, reopen, true],
    ["做完最后一次，又把次数调大、打开、停用", lastRunDone, onAndOff, false],
    ["做完最后一次，又删掉", lastRunDone, remove, false],
    ["答的时候早停用了", { enabled: false }, off, true],
    ["答的时候早停用了，又删掉", { enabled: false }, remove, false],
  ] as const) {
    said = [];
    place.told = [];
    const work = await automation(values);
    const { itsTurn } = await waiting(work.initiator);
    await asAlice(async () => {
      await meanwhile(work);
    });
    await itsTurn();
    expect([what, place.told.length]).toEqual([what, done ? 1 : 0]);
    expect(said.length).toBe(1);
    if (!done) expect(said).toEqual(failedFor(AUTOMATION_OFF_REASON));
  }

  async function reopened({ id }: Work) {
    await store.setEnabled(id, false);
    await store.setEnabled(id, true);
  }
  async function reopen({ id }: Work) {
    await store.update(id, { maxRuns: 5 });
    await store.setEnabled(id, true);
  }
  async function onAndOff(work: Work) {
    await reopen(work);
    await off(work);
  }
  async function expireOnly({ id }: Work) {
    await database.update(automations).set(over).where(eq(automations.id, id));
  }
  function offAnd(then: (work: Work) => Promise<void>) {
    return async (work: Work) => {
      await off(work);
      await then(work);
    };
  }
});

test("升级以前排上的，等的时候本人停用、删掉了那个任务：照样认得出，不再做", async () => {
  const automationStore = createAutomationStore(database);
  const routineStore = createRoutineStore(database);
  for (const [what, done] of [
    ["停用例行任务", false],
    ["停用自动任务", false],
    ["删掉自动任务", false],
    ["都开着", true],
  ] as const) {
    said = [];
    place.told = [];
    const work = await automation({});
    const { task, itsTurn } = await waiting(
      what === "停用例行任务"
        ? ({ routineId }) => ({ kind: "routine", id: routineId })
        : work.initiator,
    );
    await asAlice(async () => {
      // 那时只记着还开着的是哪一个。
      await database
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} || ${JSON.stringify({
            standing: {
              channelId: task.channel.id,
              ...(what === "停用例行任务"
                ? { routineId: task.routineId }
                : { automationId: work.id }),
            },
          })}::text::jsonb`,
        })
        .where(eq(workItems.key, task.requestId));
      if (what === "停用例行任务")
        await routineStore.setEnabled(alice.id, task.routineId, false);
      if (what === "停用自动任务")
        await automationStore.setEnabled(work.id, false);
      if (what === "删掉自动任务") await automationStore.softDelete(work.id);
    });
    await itsTurn();
    expect([what, place.told.length]).toEqual([what, done ? 1 : 0]);
  }
});

test("等的时候例行任务停用了：不做，连着失败了很多次也一样；转交出去的一跳，来处的例行任务停用了也不做", async () => {
  const routineStore = createRoutineStore(database);
  const off = (routineId: string) =>
    asAlice(() => routineStore.setEnabled(alice.id, routineId, false));

  const tired = await waiting(({ routineId }) => ({
    kind: "routine",
    id: routineId,
  }));
  await asAlice(() =>
    database.insert(routineRuns).values(
      Array.from({ length: 10 }, () => ({
        id: `run_${randomUUID()}`,
        routineId: tired.task.routineId,
        status: "failed" as const,
      })),
    ),
  );
  await off(tired.task.routineId);
  await tired.itsTurn();
  expect(place.told).toEqual([]);
  expect(said).toEqual(failedFor(ROUTINE_OFF_REASON));

  said = [];
  place.told = [];
  const { routineId: asked } = await answered(server());
  const hop = await waiting(() => ({
    kind: "handoff",
    id: "hop-1",
    origin: { kind: "routine", id: asked },
  }));
  await off(asked);
  await hop.itsTurn();
  expect(place.told).toEqual([]);
  expect(said).toEqual(failedFor(ROUTINE_OFF_REASON));
});

test("群里问的登录，等的时候删了群、把员工移出去：不再做，说清是哪一种；群还在的照做", async () => {
  const groups = createGroupStore(database, randomUUID);
  const spare = await asAlice(() =>
    Promise.all(
      ["大熊", "老熊"].map((name) =>
        profiles.create(alice, {
          name,
          title: "测试员工",
          roleDescription: "Mock only.",
          visibility: "private",
        }),
      ),
    ),
  );
  for (const [change, reason] of [
    [
      (id: string) => channelStore.softDelete(alice, id),
      CONVERSATION_GONE_REASON,
    ],
    [
      (id: string) => groups.removeBots(alice.id, id, [botId]),
      OUT_OF_GROUP_REASON,
    ],
    // 别的成员问的：移走员工的人删不到他名下的那条线程。
    [
      (id: string) =>
        database
          .delete(channelAgents)
          .where(
            and(
              eq(channelAgents.channelId, id),
              eq(channelAgents.agentId, botId),
            ),
          ),
      OUT_OF_GROUP_REASON,
    ],
    [async () => undefined, undefined],
  ] as const) {
    place.told = [];
    const { task, itsTurn } = await waiting(undefined, (channel) =>
      asAlice(async () => {
        await database
          .insert(channelAgents)
          .values(
            spare.map(({ id }) => ({ channelId: channel.id, agentId: id })),
          );
        return groups.thread(alice.id, channel.id, botId);
      }),
    );
    expect(task.threadId).not.toBe(task.channel.threadId);
    await asAlice(async () => {
      await change(task.channel.id);
    });
    await itsTurn();
    expect(place.told).toHaveLength(reason ? 0 : 1);
    if (reason)
      expect((await task.routineRun())?.error).toBe(failedFor(reason)[0]);
  }
});

test("在跟的一张卡做到一半等登录：等的时候取消、移交了，不再做，说清是哪一种；都没有的照做", async () => {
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
  const cancel = (cardId: string) =>
    delivery.cancelTask(alice.id, cardId, `user:${alice.id}`);
  const handOver = async (cardId: string) => {
    const other = await asAlice(() =>
      profiles.create(alice, {
        name: "大熊",
        title: "测试员工",
        roleDescription: "Mock only.",
        visibility: "private",
      }),
    );
    const { threadId } = await asAlice(() =>
      channelStore.create(alice, [other.id]),
    );
    return delivery.reassign(alice.id, cardId, {
      agentId: other.id,
      threadRef: threadId,
      actor: `user:${alice.id}`,
    });
  };
  /** 同一段对话里另一张不相干的卡。 */
  const cancelOther = async (_cardId: string, task: Task) =>
    cancel(
      await followed({ ...task, stoppedRunId: `run-${randomUUID()}` }, false),
    );
  for (const [change, reason, laterRound] of [
    [cancel, CARD_CANCELLED_REASON, false],
    [cancel, CARD_CANCELLED_REASON, true],
    [handOver, HANDED_OVER_REASON, false],
    [handOver, HANDED_OVER_REASON, true],
    [cancelOther, undefined, false],
    [undefined, undefined, false],
  ] as const) {
    said = [];
    place.told = [];
    const here = server();
    const task = await answered(here);
    const cardId = await followed(task, laterRound);
    const busy = await task.occupy();
    await task.answer();
    await here.sweep();
    if (change) expect(await change(cardId, task)).toBeTruthy();
    await busy.release();
    await here.sweep();
    expect(place.told).toHaveLength(reason ? 0 : 1);
    if (reason) expect(said).toEqual(failedFor(reason));
  }
});

test("等的时候本人按了停止、暂停过员工：不再做，说清是哪一种；停止在处理登录以前的照做", async () => {
  const lifecycle = createBotLifecycleStore(database);
  const stops = (threadId: string) =>
    asAlice(() =>
      database.transaction((transaction) =>
        giveUpWaiting(transaction, alice.id, { threadId }),
      ),
    );
  for (const [takeBack, why] of [
    [({ threadId }: Task) => stops(threadId), "你就按了停止"],
    [
      () =>
        asAlice(async () => {
          await lifecycle.pause(alice.id, botId);
          await lifecycle.resume(alice.id, botId);
        }),
      "这位员工就被暂停了",
    ],
  ] as const) {
    said = [];
    const { task, itsTurn } = await waiting();
    await takeBack(task);
    await itsTurn();
    expect(place.told).toEqual([]);
    expect(said).toEqual(
      failedFor(`还没轮到，${why}。还要做的话，再发一条消息说一声就行。`),
    );
    expect((await task.routineRun())?.status).toBe("failed");
    expect(await task.card()).toBe("failed");
  }
  // 暂停记在员工名下，这个文件里都是同一位：不留给后面的测试。
  await asAlice(() =>
    database.delete(workItems).where(eq(workItems.kind, "work.taken-back")),
  );
  said = [];
  const here = server();
  const task = await answered(here);
  await stops(task.threadId);
  // 登录处理完的时间只记到毫秒。
  await Bun.sleep(2);
  await task.answer();
  await here.sweep();
  expect(place.told).toHaveLength(1);
  expect((await task.routineRun())?.status).toBe("succeeded");
});

test("等的时候本人关掉了员工的心跳：那次醒来的活不再做，说清原因，又打开也一样；处理登录以前就关了的照做", async () => {
  const beats = createHeartbeatStore(database, {
    queue: { offer: async () => "queued" },
  });
  const beating = (enabled: boolean) =>
    asAlice(() => beats.apply(alice.id, botId, { enabled }));
  /** 心跳开着，醒来的一次。 */
  const beat = async () => {
    await beating(true);
    const id = randomUUID();
    await asAlice(() =>
      database.insert(heartbeatRuns).values({
        id,
        ownerUserId: alice.id,
        agentId: botId,
        scheduledFor: new Date(),
      }),
    );
    return { kind: "routine", id: `${HEARTBEAT_PREFIX}${id}` };
  };
  for (const openedAgain of [false, true]) {
    said = [];
    const by = await beat();
    const { task, itsTurn } = await waiting(() => by);
    await beating(false);
    if (openedAgain) await beating(true);
    await itsTurn();
    expect(place.told).toEqual([]);
    expect(said).toEqual(
      failedFor(
        "还没轮到，这位员工的心跳就关掉了。还要做的话，再发一条消息说一声就行。",
      ),
    );
    expect(await task.card()).toBe("failed");
  }
  const by = await beat();
  const here = server();
  const task = await answered(here, () => by);
  await beating(false);
  // 登录处理完的时间只记到毫秒。
  await Bun.sleep(2);
  await task.answer();
  await here.sweep();
  expect(place.told).toHaveLength(1);
});

/** 一个自动任务跑了一次流程，`by`：流程里的一步。 */
async function flowOfAutomation() {
  const { id: automationId, firingId } = await automation({});
  return asAlice(async () => {
    const [group] = await database
      .insert(wakerGroups)
      .values({ name: `组-${randomUUID()}` } as typeof wakerGroups.$inferInsert)
      .returning({ id: wakerGroups.id });
    const [run] = await database
      .insert(groupTaskRuns)
      .values({
        groupId: group?.id,
        steps: [],
      } as unknown as typeof groupTaskRuns.$inferInsert)
      .returning({ id: groupTaskRuns.id });
    const [flow] = await database
      .insert(wakerFlows)
      .values({
        createdBy: alice.id,
        ownerUserId: alice.id,
        idea: "整理",
        name: "整理",
      } as typeof wakerFlows.$inferInsert)
      .returning({ id: wakerFlows.id });
    await database.insert(wakerFlowRequests).values({
      requestId: firingId,
      flowId: flow?.id,
      kind: "run",
      fingerprint: "seed",
      runId: run?.id,
    } as typeof wakerFlowRequests.$inferInsert);
    return {
      automationId,
      runId: run?.id as string,
      by: {
        kind: "routine" as const,
        id: `${GROUP_RUN_PREFIX}${run?.id}`,
      },
    };
  });
}

test("等的时候本人停掉了跑流程的自动任务，或者中止了这次流程：流程的一步和转交给同事的都不再做，又打开也一样；处理登录以前就停了的照做", async () => {
  const enabled = (automationId: string, on: boolean) =>
    asAlice(() => createAutomationStore(database).setEnabled(automationId, on));
  const switchedOff = failedFor(
    "还没轮到，这个自动任务就停用或删除了。还要做的话，再发一条消息说一声就行。",
  );
  for (const handed of [false, true]) {
    const waitingStep = async () => {
      said = [];
      place.told = [];
      const flow = await flowOfAutomation();
      const turn = await waiting(() =>
        handed ? { kind: "handoff", id: "someone", origin: flow.by } : flow.by,
      );
      return { ...flow, ...turn };
    };
    for (const openedAgain of [false, true]) {
      const { automationId, task, itsTurn } = await waitingStep();
      await enabled(automationId, false);
      if (openedAgain) await enabled(automationId, true);
      await itsTurn();
      expect([place.told, said]).toEqual([[], switchedOff]);
      expect(await task.card()).toBe("failed");
    }
    const aborted = await waitingStep();
    await asAlice(() =>
      database
        .update(groupTaskRuns)
        .set({ status: "aborted" })
        .where(eq(groupTaskRuns.id, aborted.runId)),
    );
    await aborted.itsTurn();
    expect(place.told).toEqual([]);
  }
  const { automationId, by } = await flowOfAutomation();
  const here = server();
  const task = await answered(here, () => by);
  await enabled(automationId, false);
  // 登录处理完的时间只记到毫秒。
  await Bun.sleep(2);
  await task.answer();
  await here.sweep();
  expect(place.told).toHaveLength(1);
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

test("等的时候换了新版协议：本人同意以前留着，不算试过，也不说没做成；同意以后接着做，做一次", async () => {
  const here = server();
  const task = await answered(here);
  const busy = await task.occupy();
  await task.answer();
  await here.sweep();
  const consent = createLegalConsent(database, {
    version: `carry-on-${suite}`,
    contentDigest: "test",
  });
  configureConsentGate(consent);
  try {
    await busy.release();
    // 换版本要重启，接着做的是另一台。
    const after = server();
    await after.sweep();
    await after.sweep();
    expect([place.told, said]).toEqual([[], []]);
    expect(await task.item()).toMatchObject({ attempts: 0, finishedAt: null });
    expect((await task.routineRun())?.status).toBe("waiting");

    await consent.accept(alice.id);
    await Promise.all([after.sweep(), here.sweep()]);
    await after.sweep();
    expect(place.told.map(({ state }) => state)).toEqual(["done"]);
    expect((await task.routineRun())?.status).toBe("succeeded");
    expect(said).toHaveLength(1);
  } finally {
    configureConsentGate(undefined);
  }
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

/** 一个长期目标，在自己的对话里做到一半，它的一轮等着这次登录。 */
async function goalWaiting(
  here: (
    goals: ReturnType<typeof createResponsibilityStore>,
  ) => ReturnType<typeof server>,
  arranged: SignedInWith = "own",
) {
  let goalId = "";
  let goalThread = "";
  const goals = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: goalThread }),
  });
  const turns = here(goals);
  const task = await answered(
    turns,
    () => ({ kind: "responsibility", id: goalId }),
    async ({ id: channelId, threadId }) => {
      goalThread = threadId;
      const goal = await asAlice(() =>
        goals.create(alice.id, {
          agentId: botId,
          channelId,
          title: "盯着订单",
          instruction: "看一眼",
          successCriteria: "看过",
          trial: false,
        }),
      );
      goalId = goal.id;
      return threadId;
    },
  );
  const { runIds } = await asAlice(() =>
    goals.ingestEvent({
      ownerUserId: alice.id,
      responsibilityId: goalId,
      source: "manual",
      externalId: randomUUID(),
      type: "requested",
      payload: {},
    }),
  );
  const runId = runIds[0] as string;
  const ofRun = eq(responsibilityRuns.id, runId);
  await asAlice(async () => {
    await database
      .update(responsibilities)
      .set({ signedInWith: arranged })
      .where(eq(responsibilities.id, goalId));
    await database
      .update(responsibilityRuns)
      .set({
        status: "waiting",
        waiting: { signInRequestId: task.requestId } as never,
      })
      .where(ofRun);
    await board.opened({
      tenantId: alice.id,
      runRef: runId,
      executorAgentId: botId,
      channelRef: task.channel.id,
      title: "看一眼",
      source: "responsibility",
    });
    await board.finished({ tenantId: alice.id, runRef: runId });
  });
  return {
    task,
    here: turns,
    goalCard: async () => (await cardOf(runId))?.status,
    pause: () =>
      asAlice(() =>
        database
          .update(responsibilities)
          .set({ status: "paused", accountPausedAt: new Date() })
          .where(eq(responsibilities.id, goalId)),
      ),
    goalRun: async () =>
      (
        await asAlice(() =>
          database.select().from(responsibilityRuns).where(ofRun),
        )
      )[0],
  };
}

test("长期目标等着这次登录：交回给目标自己接着做，交回时断了一下也不另开一轮", async () => {
  let dropped = false;
  const { task, here, goalRun } = await goalWaiting((goals) =>
    server({
      resumeResponsibility: async (...answer) => {
        await goals.resumeWaiting(...answer);
        if (dropped) return;
        dropped = true;
        throw new Error("Connection closed");
      },
    }),
  );
  await task.answer();
  await here.sweep();
  await here.sweep();
  expect(dropped).toBe(true);
  expect(place.told).toEqual([]);
  expect(said).toEqual([]);
  const run = await goalRun();
  expect(run?.status).toBe("queued");
  expect(run?.continuation).toMatchObject({
    waiting: { signInRequestId: task.requestId },
    // They said no to it: it goes on as the turn that had waited.
    resumed: { turn: expect.any(String) },
    answeredAt: expect.any(String),
  });
  expect((await task.item())?.finishedAt).toBeTruthy();
});

test("长期目标等着的登录刚处理完，熊宝就断开：收成没做完、说明原因，不一直等本人；邮箱安排的照常交回", async () => {
  for (const [arranged, what] of [
    ["xiongbao", "断开了"],
    ["xiongbao", "断开又恢复"],
    ["xiongbao", "断开时服务中断，没来得及暂停"],
    ["own", "断开了"],
    ["own", "只留熊宝登录的地方，邮箱安排的也停"],
  ] as const) {
    said = [];
    await bearCut(false);
    const { task, here, goalRun, goalCard, pause } = await goalWaiting(
      (goals) => server({ resumeResponsibility: goals.resumeWaiting }),
      arranged,
    );
    await task.answer("xiongbao");
    await bearCut(true, what.includes("中断"));
    if (what.includes("只留")) await pause();
    if (what.includes("恢复")) await bearCut(false);
    await here.sweep();
    await bearCut(false);
    expect((await task.item())?.finishedAt).toBeTruthy();
    const own = arranged === "own" && !what.includes("只留");
    expect(await goalRun()).toMatchObject(
      own
        ? { status: "queued", error: null }
        : { status: "skipped", error: QUEUED_CUT_REASON },
    );
    expect(await goalCard()).toBe(own ? "awaiting_review" : "failed");
    expect(said).toEqual(own ? [] : [QUEUED_CUT_REASON]);
  }
});

test("长期目标的一轮因断开收到一半，数据库断了一下：再来一次收完，不另开一轮", async () => {
  for (const broken of ["board", "say"] as const) {
    said = [];
    place.told = [];
    await bearCut(false);
    let once = true;
    const breaks = () => {
      if (!once) return;
      once = false;
      throw new Error("Connection closed");
    };
    const { task, here, goalRun, goalCard } = await goalWaiting(
      (goals) =>
        server({
          resumeResponsibility: goals.resumeWaiting,
          [broken]: breaks,
        }),
      "xiongbao",
    );
    await task.answer("xiongbao");
    await bearCut(true);
    await bearCut(false);
    await here.sweep();
    expect(once).toBe(false);
    await asAlice(() =>
      database
        .update(workItems)
        .set({ leaseUntil: sql`now() - interval '1 second'` })
        .where(eq(workItems.key, task.requestId)),
    );
    await here.sweep();
    expect(await goalRun()).toMatchObject({
      status: "skipped",
      error: QUEUED_CUT_REASON,
    });
    expect(await goalCard()).toBe("failed");
    expect(said).toEqual([QUEUED_CUT_REASON]);
    expect(place.told).toEqual([]);
    expect((await task.item())?.finishedAt).toBeTruthy();
  }
});

test("接着做的一轮还没轮到员工就被本人停下：卡不留在「待查收」", async () => {
  const here = server({ ended: { replyText: RUN_ENDED_EARLY, stopped: true } });
  const task = await answered(here);
  await task.answer();
  await here.sweep();
  expect(await task.routineRun()).toMatchObject({
    status: "failed",
    error: RUN_ENDED_EARLY,
  });
  expect(await task.card()).toBe("failed");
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
    // 停下来等登录以前做出来的，还在卡上。
    expect(await task.made()).toMatchObject({ id: "上半截做出来的表" });
  });

for (const when of ["停住以后才恢复", "停下以前已经恢复"])
  test(`登录处理完接着做到一半，因熊宝账号停用整个人停用，${when}：例行任务和卡都写作废，不说成断开`, async () => {
    const here = server();
    place.doneAfterMs = null;
    const task = await answered(here, ({ routineId }) => ({
      kind: "routine",
      id: routineId,
    }));
    await task.answer("xiongbao");
    const going = here.sweep();
    while (place.told.length === 0) await Bun.sleep(10);
    await suspendTenant(database, alice.id, { id: ACCOUNT_REVOKER });
    endRunsAtCut(alice.id);
    const back = () => restoreTenant(database, alice.id, ACCOUNT_REVOKER);
    if (when === "停下以前已经恢复") await back();
    await here.stopTenant(alice.id);
    await going;
    if (when === "停住以后才恢复") await back();
    await here.sweep();
    expect(place.told.map(({ state }) => state)).toEqual(["aborted"]);
    expect(await task.routineRun()).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
      waiting: null,
    });
    expect(await task.card()).toBe("failed");
    expect(said).toEqual([]);
  });

for (const what of ["没轮到", "轮到过", "熊宝账号也停着，轮到过"])
  test(`长期目标等着的登录处理完了，整个账号停用又恢复（停用期间${what}）：作废，写明停用过，不说成断开，也不再做`, async () => {
    const { task, here, goalRun, goalCard } = await goalWaiting(
      (goals) => server({ resumeResponsibility: goals.resumeWaiting }),
      "xiongbao",
    );
    await task.answer("xiongbao");
    if (what.includes("熊宝")) await bearCut(true, true);
    await suspendTenant(database, alice.id, { id: "operator" });
    if (what !== "没轮到") await here.sweep();
    await bearCut(false);
    await restoreTenant(database, alice.id);
    await here.sweep();
    expect(await goalRun()).toMatchObject({
      status: "skipped",
      error: VOIDED_REASON,
      waiting: null,
    });
    expect(await goalCard()).toBe("failed");
    expect((await task.item())?.finishedAt).toBeTruthy();
    expect(place.told).toEqual([]);
    expect(said).toEqual([]);
  });

for (const met of [false, true])
  test(`派给员工的活停在登录上，他登录好了，整个停用又恢复（停用期间${met ? "轮到过" : "没轮到"}）：对话列表不再说在等他`, async () => {
    const here = server();
    const task = await answered(here);
    const last = () =>
      asAlice(async () => {
        const [row] = await database
          .select({ text: channels.lastMessage })
          .from(channels)
          .where(eq(channels.id, task.channel.id));
        return row?.text;
      });
    await asAlice(() =>
      database
        .update(channels)
        .set({
          lastMessage: "请登录商城，我在等你",
          lastMessageSourceId: `dispatch:${task.stoppedRunId}`,
        })
        .where(eq(channels.id, task.channel.id)),
    );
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
    expect(place.told).toEqual([]);
    expect(await last()).toBe(VOIDED_REASON);
  });
