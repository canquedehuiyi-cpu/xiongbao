/**
 * 转交出去的一跳，被转交的员工在停用以前就把答案说完了。答案不在哪一段本人看得到的对话里，要靠紧接着排进队列的那一行带回
 * 问的那段对话：活已经做了，恢复以后照样带到，不再做一遍。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type {
  AgentSubscriber,
  RunAgentParameters,
  RunAgentResult,
} from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import { threadRunEvents, workItems } from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  database,
  SaysAll,
  setUp,
  tearDown,
  runner as threadRunner,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);
const queue = createWorkQueue(database);
const ANSWER = "订单都提交了";

/** 说完了，收尾还压着；放开才收。 */
class Closing extends SaysAll {
  readonly over = Promise.withResolvers<void>();
  readonly close = Promise.withResolvers<void>();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const result = await super.runAgent(parameters, subscriber);
    this.over.resolve();
    await this.close.promise;
    return result;
  }
}

/** 甲把一件活转给这位员工；`asking.busy` 时本人正在问的那段对话里说话，答案写不进去。 */
async function hop(w: World, agent = new SaysAll({ agentId: w.bot })) {
  const threadId = `asking-${w.id}`;
  const asking = { busy: false };
  const runner = createHandoffRunner({
    queue,
    owner: `hop-${w.id}`,
    busyRetryFirstMs: 10,
    sign: () => "signed",
    auditStore: { insert: async () => {} } as never,
    delivery: createHandoffDelivery({
      admission: async () => new AbortController().signal,
      agentFor: async () => agent,
      history: async () => [],
      newRunId: () => randomUUID(),
      mintThreadId: () => `answering-${w.id}`,
      lock: {
        acquire: async (on: { runId: string; threadId: string }) =>
          asking.busy && on.threadId === threadId ? null : { runId: on.runId },
        renew: async () => {},
        release: async () => {},
      },
      runner: threadRunner as never,
      board,
      busyWaitMs: 100,
    } as never),
  });
  await runAsTenant(w.id, () =>
    queue.offer({
      kind: HANDOFF_KIND,
      key: `asked-${w.id}:${w.bot}`,
      payload: {
        fromBotId: `${w.id}-asker`,
        toBotId: w.bot,
        actorId: w.id,
        threadId,
        runId: `asked-${w.id}`,
        depth: 1,
        task: "把订单提交了",
      },
    }),
  );
  const sweep = () => asPlatform(() => runner.sweep());
  const until = async (met: () => boolean | Promise<boolean>) => {
    for (let n = 0; n < 40 && !(await met()); n += 1) {
      await sweep();
      await Bun.sleep(25);
    }
  };
  const goingHome = async () =>
    (
      await runAsTenant(w.id, () =>
        database
          .select({
            key: workItems.key,
            finished: workItems.finishedAt,
            why: workItems.lastError,
          })
          .from(workItems)
          .where(
            and(eq(workItems.tenantId, w.id), eq(workItems.kind, HANDOFF_KIND)),
          ),
      )
    ).find(({ key }) => key.startsWith("relay:"));
  const answered = async () => {
    const events = await runAsTenant(w.id, () =>
      database
        .select({ event: threadRunEvents.event })
        .from(threadRunEvents)
        .where(eq(threadRunEvents.threadId, threadId)),
    );
    return events.some(({ event }) => JSON.stringify(event).includes(ANSWER));
  };
  return { agent, asking, sweep, until, goingHome, answered };
}

/** 答案带到了，只做过一遍，带答案的那一行也不说作废。 */
async function arrives(w: World, h: Awaited<ReturnType<typeof hop>>) {
  await h.until(h.answered);
  expect(await h.answered()).toBe(true);
  expect(h.agent.ran).toBe(1);
  expect((await h.goingHome())?.why).not.toBe(VOIDED_REASON);
  for (const { why } of await w.cards()) expect(why).toBeNull();
}

for (const out of ["没有停用（对照）", "停用又恢复", "停用时轮到过，再恢复"])
  test(`答完、还没带回去，${out}`, async () => {
    const w = await world("mail");
    const h = await hop(w);
    await h.until(async () => Boolean(await h.goingHome()));
    if (!out.startsWith("没有")) {
      await w.ban();
      if (out.startsWith("停用时")) {
        await h.sweep();
        expect(await h.answered()).toBe(false);
      }
      await w.back();
    }
    await arrives(w, h);
  }, 30_000);

test("答案要带回的那段对话正忙，等着的时候停用又恢复", async () => {
  const w = await world("mail");
  const h = await hop(w);
  h.asking.busy = true;
  await h.until(async () => Boolean(await h.goingHome()));
  await h.sweep();
  await h.sweep();
  // 放回去再等，不算试过。
  expect((await h.goingHome())?.finished).toBeNull();
  await w.ban();
  await w.back();
  h.asking.busy = false;
  await arrives(w, h);
}, 30_000);

for (const restored of [true, false])
  test(`已经说完、正在收尾时停用${restored ? "又马上恢复" : "，收尾以后才恢复"}`, async () => {
    const w = await world("mail");
    const agent = new Closing({ agentId: w.bot });
    const h = await hop(w, agent);
    const swept = h.until(() => agent.ran > 0);
    await agent.over.promise;
    await w.ban();
    if (restored) await w.back();
    agent.close.resolve();
    await swept;
    if (!restored) {
      await h.sweep();
      await w.back();
    }
    await arrives(w, h);
  }, 30_000);
