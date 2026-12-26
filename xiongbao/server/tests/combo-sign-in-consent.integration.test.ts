import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import { createDatabase } from "../src/db/client";
import { routineRuns, routines, users, workItems } from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import {
  createSignInTurns,
  SIGN_IN_TURN_KIND,
} from "../src/passwords/carry-on";
import { createSignInResumer } from "../src/passwords/resume";
import { createSignInService } from "../src/passwords/service";
import { createPasswordStore } from "../src/passwords/store";
import { runAsTenant } from "../src/tenant/context";
import { currentSignIn, withWorkSignIn } from "../src/tenant/sign-in-frame";
import {
  type HoldConversation,
  oneAtATime,
} from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import {
  conversationServer,
  type Workplace,
} from "./support/conversation-server";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * #177 和 #170 接在一起：本人已经处理完「请登录网站」，接着做的一轮还在等对话；这时服务换了新版本的协议。
 * 没同意不等于停用：这件事留着、不算试过，同意以后接着做一次，不写成「没能接着做」。
 * 接法和 `sign-in-carry-on` 一样，真的 PostgreSQL、队列、运行器和登录请求，只有模型是假的。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice: AgentActor = { id: `combo-consent-${suite}`, role: "user" };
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
    name: `combo-consent-${randomUUID().slice(0, 8)}`,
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
    owner: `combo-consent-${randomUUID()}`,
    request: store.request,
    hold: faults.hold?.(hold) ?? hold,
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

afterAll(() => configureConsentGate(undefined));

/** 公布一版新的协议：以前同意过的都要重新确认。 */
const publish = () => {
  const legal = createLegalConsent(database, {
    version: `combo-${randomUUID()}`,
    contentDigest: "digest",
  });
  configureConsentGate(legal);
  return legal;
};

test("等对话时换了协议：留着不算试过，同意以后接着做一次", async () => {
  const first = publish();
  await asAlice(() => first.accept(alice.id));
  const before = server();
  const task = await answered(before);
  const busy = await task.occupy();
  await task.answer();
  await before.sweep();
  await busy.release();

  // 重启，带着新的一版协议。
  const now = publish();
  const after = server();
  await after.sweep();
  await after.sweep();
  expect(place.told).toEqual([]);
  expect(said).toEqual([]);
  expect((await task.routineRun())?.status).toBe("waiting");
  expect(await task.item()).toMatchObject({ attempts: 0, finishedAt: null });

  await asAlice(() => now.accept(alice.id));
  await after.sweep();
  await after.sweep();
  expect(place.told.map(({ state }) => state)).toEqual(["done"]);
  expect(await task.routineRun()).toMatchObject({
    status: "succeeded",
    error: null,
  });
});
