import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import {
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  users,
  workItems,
} from "../src/db/schema";
import {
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
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineStore } from "../src/routines/store";
import { runAsTenant } from "../src/tenant/context";
import { currentSignIn, withWorkSignIn } from "../src/tenant/sign-in-frame";
import {
  type HoldConversation,
  NEVER_FREE_REASON,
  oneAtATime,
  WAIT_AT_MOST_MS,
} from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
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
const asAlice = <T>(body: () => Promise<T>) => runAsTenant(alice.id, body);
const asLoop = <T>(body: () => Promise<T>) => runAsTenant("platform", body);

let botId = "";
let place: Workplace;
let said: string[] = [];
let refusal: string | undefined;
/** 接着做的那一轮算哪种登录的。 */
let signedInWith: string[] = [];

beforeAll(async () => {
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
    refused: async () => refusal,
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
async function answered(here: ReturnType<typeof server>) {
  const channel = await asAlice(() => channelStore.create(alice, [botId]));
  const routineId = `routine_${randomUUID()}`;
  const runId = `run_${randomUUID()}`;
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
      threadId: channel.threadId,
      toolCallId: "call-1",
      continuation: {
        runId: `run-${randomUUID()}`,
        threadId: channel.threadId,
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
        initiator: { kind: "person" },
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
  });
  return {
    channel,
    routineId,
    requestId: request.id,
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
          threadId: channel.threadId,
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
    expect((await task.item())?.finishedAt).toBeTruthy();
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
