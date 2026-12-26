/**
 * 组合验证：整账号停用的那一刻，没人看着的一轮（定时任务、长期目标、转交……）正说到一半。只给组合验证分支用，不合并。
 *
 * 停下是对的；停下以后要说没做完，不能把说了一半的话当成答案交回去，记成做完了。
 * 人只有邮箱登录，没有绑熊宝账号：和熊宝账号断不断开没有关系。
 *
 * 真的：数据库、对话运行器、无人值守的一轮、开工前后的检查。假的：模型。停下一轮的有两个五秒一次的检查，谁先看到不一定，
 * 所以一次停好几个人，一个都不许记成做完。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { inArray } from "drizzle-orm";
import { EMPTY } from "rxjs";
import {
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createDatabase } from "../src/db/client";
import { agents, revokedAccess, users } from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people = createPeopleStore(database, []);
const made: string[] = [];
const address = (id: string) => `${id}@half.test`;
beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  }),
);
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(inArray(revokedAccess.email, made.map(address)));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 说了半句就等着的员工：停下它才收尾，和真的一样照常收尾。 */
class HalfSaid extends AbstractAgent {
  readonly said = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  finish = () => this.#finish.resolve();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const { threadId, runId } = parameters as RunAgentInput;
    const messageId = `reply-${runId}`;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    emit({
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role: "assistant",
    });
    emit({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "我先看看",
    });
    emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    this.messages = [
      ...this.messages,
      { id: messageId, role: "assistant", content: "我先看看" },
    ] as typeof this.messages;
    this.said.resolve();
    await this.#finish.promise;
    emit({ type: EventType.RUN_FINISHED, threadId, runId });
    return { result: undefined, newMessages: [] };
  }
  override abortRun(): void {
    this.finish();
  }
  run() {
    return EMPTY;
  }
}

/** 一个只有邮箱登录的人，他的一轮正说到一半。 */
async function halfWay() {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: address(id) }),
  );
  await runAsTenant(id, () =>
    database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    }),
  );
  const agent = new HalfSaid({ agentId });
  const turn = createTurnRunner({
    admission: ({ ownerUserId, agentId: bot, signal }) =>
      guardBotTurn({ ownerUserId, agentId: bot, signal }),
    intelligence: {
      getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
        thread: { id: threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (lock: {
        threadId: string;
        runId: string;
      }) => ({ ...lock, joinToken: "test" }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: new PostgresAgentRunner(database) as never,
    buildAgentFor: async () => agent,
  });
  const runId = randomUUID();
  const ended = runAsTenant(id, () =>
    turn({
      ownerUserId: id,
      routineId: "chat",
      runId,
      agentId,
      threadId: `thread-${runId}`,
      instruction: "查一下订单",
    }),
  ).then(
    ({ replyText }) => `当成答案交回去了：${replyText}`,
    () => "没做完",
  );
  await agent.said.promise;
  return { id, agent, ended };
}

const AT_ONCE = 6;
test.each([
  ["运营后台停用", (id: string) => suspendTenant(database, id, { id: "boss" })],
  ["成员页移除", (id: string) => asPlatform(() => people.revoke(id, "boss"))],
  [
    "停用马上又恢复",
    async (id: string) => {
      await suspendTenant(database, id, { id: "boss" });
      await restoreTenant(database, id);
    },
  ],
] as const)(
  "%s时正说到一半：停得下来，写成没做完",
  async (_, stop) => {
    const turns = [];
    for (let n = 0; n < AT_ONCE; n += 1) {
      turns.push(await halfWay());
      await Bun.sleep(600);
    }
    // 开工前后的那个检查，全部人共用一个，从第一轮算起五秒一次；对话运行器的每一轮各算各的。刚过第五秒再停，
    // 后几轮就是对话运行器的先看到。
    await Bun.sleep(5_300 - 600 * AT_ONCE);
    for (const { id } of turns) await stop(id);
    const ends = await Promise.all(
      turns.map(({ ended }) =>
        Promise.race([ended, Bun.sleep(12_000).then(() => "一直没停")]),
      ),
    );
    for (const { agent } of turns) agent.finish();
    expect(ends).toEqual(ends.map(() => "没做完"));
  },
  30_000,
);

test("没停用的照常答完", async () => {
  const { agent, ended } = await halfWay();
  agent.finish();
  expect(await ended).toBe("当成答案交回去了：我先看看");
});
