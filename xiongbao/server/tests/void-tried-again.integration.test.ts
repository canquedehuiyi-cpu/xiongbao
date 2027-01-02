/**
 * 一件事不止一轮：清单上的任务本人按了「再试一次」，或者员工做了一半转交给另一位。账号停用又恢复，作废的那一轮自己也许什么都
 * 没做，但前面那一轮发过邮件：不能只说「请重新交代」，照做就会再发一封。前面只看了看的，照旧。
 *
 * 真的：任务的巡查和「再试一次」、转交的记录、数据库、停用和恢复。假的：员工那一轮（只记下它用过哪个工具）。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { HANDOFF_KIND } from "../src/agents/handoff";
import {
  checkRunningTurnsForTests,
  configureBotLifecycle,
  guardBotTurn,
} from "../src/agents/lifecycle";
import { channels, tasks, workItems } from "../src/db/schema";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { reasonOfRun } from "../src/tenant/void-actions";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { steadyRunId } from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import {
  database,
  setUp,
  talks,
  tearDown,
  type World,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

const rooms: string[] = [];
beforeAll(() => {
  setUp();
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    voidedReasonOf: (userId, runRef) =>
      runAsTenant(userId, () =>
        reasonOfRun(database, userId, runRef, undefined),
      ),
  });
});
afterAll(async () => {
  await asPlatform(() =>
    database.delete(channels).where(inArray(channels.id, rooms)),
  );
  await tearDown();
});

async function person() {
  const w = await world();
  await talks(w);
  rooms.push(`c-${w.id}`);
  const own = <T>(work: () => Promise<T>) => runAsTenant(w.id, work);
  /** 员工的一轮用过这个工具。 */
  const used = (tool: string, runId: string) =>
    storeSteps(database, {
      person: w.id,
      bot: w.bot,
      threadId: `thread-${w.id}`,
      runId,
      steps: callOf(tool, "好了"),
    });
  return { w, own, used };
}

const BEFORE = [
  ["建了日程", "calendar_create", VOIDED_ACTION_REASONS.maybe],
  ["只看了看", "web_fetch", VOIDED_REASON],
] as const;

/** 清单上的一件任务，和做它的巡查；`turn` 是员工的一轮。 */
async function listed(w: World, turn: (runId: string) => Promise<never>) {
  const store = createTaskStore(database);
  const queue = createWorkQueue(database);
  const runner = createTaskRunner({
    database,
    store,
    channels: { create: () => Promise.reject(new Error("用不着")) },
    actorFor: async (id: string) => ({ id, role: "user" as const }),
    queue,
    owner: w.id,
    scopeFor: async (ownerUserId, channelId, agentId) => ({
      ownerUserId,
      channelId,
      agentId,
      threadId: `thread-${w.id}`,
    }),
    runTask: (_scope, { runId }) => turn(runId),
    retryMs: 0,
  });
  const task = await runAsTenant(w.id, () =>
    database.transaction((tx) =>
      store.create(
        {
          ownerUserId: w.id,
          agentId: w.bot,
          channelId: `c-${w.id}`,
          title: "发报价",
          why: null,
          origin: "check_in",
          suggestionId: null,
          sourceApp: null,
          sourceLink: null,
        },
        tx,
      ),
    ),
  );
  return { runner, queue, store, taskId: task?.id as string };
}

for (const [name, tool, why] of BEFORE)
  for (const begun of [false, true])
    test(`任务头一次${name}以后没做成，本人按了再试一次，${begun ? "正做着" : "还排着"}时停用又恢复`, async () => {
      const { w, own, used } = await person();
      const ran: string[] = [];
      let again = false;
      const { runner, queue, store, taskId } = await listed(
        w,
        async (runId) => {
          ran.push(runId);
          if (!again) {
            await used(tool, runId);
            throw new Error("overloaded");
          }
          await guardBotTurn({ ownerUserId: w.id, agentId: w.bot });
          await w.ban();
          await w.back();
          await checkRunningTurnsForTests();
          throw new Error("The headless turn was cancelled.");
        },
      );
      await own(() =>
        database.insert(workItems).values({
          kind: PROACTIVE_TASK_KIND,
          key: `task:${taskId}`,
          payload: { ownerUserId: w.id, taskId, text: "发报价", runs: 2 },
        } as never),
      );
      const failure = async () =>
        (await own(() => store.get(w.id, taskId))).failure;
      for (let pass = 0; pass < 40 && !(await failure()); pass += 1) {
        // 没做成的那一轮，巡查照样往外抛。
        await asPlatform(() => runner.sweep()).catch(() => undefined);
        await runner.idle();
      }
      const first = ran.length;
      expect(first).toBeGreaterThan(0);

      again = true;
      const { claim } = queue;
      // 还排着的那种，先不让它开工。
      if (!begun) queue.claim = (async () => []) as never;
      await own(() => runner.again(w.id, taskId));
      await runner.idle();
      queue.claim = claim;
      if (!begun) {
        await w.ban();
        await w.back();
      }
      expect(ran.length).toBe(begun ? first + 1 : first);
      expect(await failure()).toBe(why);
    }, 30_000);

for (const [name, tool, why] of BEFORE)
  for (const begun of [false, true])
    test(`一位员工${name}，把后半截转交给另一位，${begun ? "正做着" : "还没开工"}时停用又恢复：转交的记录怎么说`, async () => {
      const { w, own, used } = await person();
      const runId = randomUUID();
      const threadId = `thread-${w.id}`;
      await used(tool, runId);
      const key = `hop-${w.id}`;
      const hop = and(
        eq(workItems.tenantId, w.id),
        eq(workItems.kind, HANDOFF_KIND),
      );
      await own(async () => {
        const [asking] = await database
          .insert(tasks)
          .values({
            title: "发报价，再记到表里",
            status: "awaiting_review",
            source: "chat",
            runRef: runId,
            executorAgentId: w.bot,
            quotaUnits: 1,
            threadRef: threadId,
          } as never)
          .returning({ id: tasks.id });
        await database.insert(workItems).values({
          kind: HANDOFF_KIND,
          key,
          payload: {
            fromBotId: w.bot,
            toBotId: w.bot,
            actorId: w.id,
            threadId,
            runId,
            depth: 1,
            task: "记到表里",
          },
          ...(begun && {
            attempts: 1,
            claimedBy: "没了的那台",
            leaseUntil: new Date(Date.now() + 60_000),
          }),
        } as never);
        if (begun)
          await database.insert(tasks).values({
            title: "记到表里",
            status: "running",
            source: "handoff",
            runRef: steadyRunId(HANDOFF_KIND, key, 1),
            parentTaskId: asking?.id,
            executorAgentId: w.bot,
            quotaUnits: 1,
            channelRef: `c-${w.id}`,
          } as never);
      });
      await w.ban();
      await w.back();
      const rows = await own(() =>
        database
          .select({ why: workItems.lastError })
          .from(workItems)
          .where(hop),
      );
      expect(rows).toEqual([{ why }]);
    }, 30_000);
