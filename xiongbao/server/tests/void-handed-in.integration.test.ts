/**
 * 这一轮已经交了成果、也被接受了（看板上「等你验收」），正说最后一两句客套话时停用。活已经交了，不再写成作废、请他重新
 * 交代，也不给「再试一次」：照着做一遍，订单就提交了两次。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { channelAgents, channels, routines, tasks } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { createDelivery } from "../src/tasks/delivery";
import { DELIVER_TASK } from "../src/tasks/delivery-tools";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { createTaskTurn } from "../src/tasks/turn";
import { entryCardRefOf, roundOnCard } from "../src/tasks/turn-cards";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  COMPUTER,
  database,
  SaysAll,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);
const queue = createWorkQueue(database);
const delivery = createDelivery(database);

/** 真的把活交到看板上，再说一句客套话；说到一半停在那里，放开或被停下才收尾。 */
class HandsIn extends SaysAll {
  readonly handedIn = Promise.withResolvers<void>();
  readonly #go = Promise.withResolvers<void>();
  #cut = () => {};
  constructor(readonly w: World) {
    super({ agentId: w.bot });
  }
  finish = () => this.#go.resolve();
  override abortRun = () => this.#cut();
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const { w } = this;
    return new Observable<BaseEvent>((out) => {
      const say = (...events: object[]) => {
        for (const event of events) out.next(event as BaseEvent);
      };
      this.#cut = () => out.complete();
      say({ type: EventType.RUN_STARTED, threadId, runId });
      void (async () => {
        await runAsTenant(w.id, async () => {
          const entryRef = entryCardRefOf(runId);
          let card = null as Awaited<ReturnType<typeof delivery.cardOfRun>>;
          for (let n = 0; n < 40 && !card; n += 1) {
            card = await delivery.cardOfRun(w.id, {
              runId,
              agentId: w.bot,
              ...(entryRef ? { entryRef } : {}),
            });
            if (!card) await Bun.sleep(25);
          }
          if (!card) throw new Error("没有这一轮的卡");
          await delivery.accept(w.id, card.id, {
            runId,
            threadRef: threadId,
            actor: `agent:${w.bot}`,
            dueAt: null,
          });
          roundOnCard(runId, w.id, card.id);
          const merged = await delivery.delivered(w.id, card.id, {
            runId,
            agentId: w.bot,
            actor: `agent:${w.bot}`,
            deliverable: { notes: ["订单都提交了"] } as never,
          });
          if (!merged) throw new Error("没交上");
        });
        const toolCallId = `deliver-${runId}`;
        const messageId = `reply-${runId}`;
        say(
          {
            type: EventType.TOOL_CALL_START,
            toolCallId,
            toolCallName: DELIVER_TASK,
          },
          { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
          { type: EventType.TOOL_CALL_END, toolCallId },
          {
            type: EventType.TOOL_CALL_RESULT,
            messageId: `result-${runId}`,
            toolCallId,
            content: JSON.stringify({ delivered: true }),
          },
          { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: "订单都提交了，成果在上面",
          },
        );
        await Bun.sleep(50);
        this.handedIn.resolve();
        await this.#go.promise;
        say(
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: "，请验收。",
          },
          { type: EventType.TEXT_MESSAGE_END, messageId },
          { type: EventType.RUN_FINISHED, threadId, runId },
        );
        out.complete();
      })().catch((error) => {
        this.handedIn.reject(error);
        out.error(error);
      });
    });
  }
}

const MOMENTS = [
  "没有停用（对照）",
  "停用又马上恢复，随后被停下",
  "停用又马上恢复，没被停下、照常说完",
  "停用，停下收尾以后才恢复",
  "停用，一直停着",
] as const;
type Moment = (typeof MOMENTS)[number];
async function closing(
  w: World,
  agent: HandsIn,
  when: Moment,
  done: Promise<unknown>,
) {
  await agent.handedIn.promise;
  if (when !== MOMENTS[0]) await w.ban();
  if (when === MOMENTS[1] || when === MOMENTS[2]) await w.back();
  if (when === MOMENTS[0] || when === MOMENTS[2]) agent.finish();
  else await checkRunningTurnsForTests();
  await done;
  await Bun.sleep(300);
  if (when === MOMENTS[3]) await w.back();
}
const cards = (w: World) =>
  runAsTenant(w.id, () =>
    database
      .select({
        status: tasks.status,
        why: tasks.lastError,
        tracked: tasks.tracked,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, w.id)),
  );
const HANDED_IN = {
  status: "awaiting_review",
  why: null,
  tracked: true,
} as const;
const turnOf = (w: World, agent: HandsIn) =>
  createTurnRunner({
    ...w.ports,
    buildAgentFor: async () => agent,
    toolsForTurn: async () => [COMPUTER],
  });

for (const when of MOMENTS)
  test(`例行任务已经交了成果、正说客套话，${when}`, async () => {
    const w = await world("mail");
    const store = createRoutineStore(database);
    const routineId = `r-${w.id}`;
    await runAsTenant(w.id, () =>
      database.insert(routines).values({
        id: routineId,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: `c-${w.id}`,
        instruction: "每天去商城提交订单",
        cron: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 3_600_000),
        signedInWith: "own",
      }),
    );
    const agent = new HandsIn(w);
    const runner = createRoutineRunner({
      routineStore: store,
      channelStore: {
        get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
        signalBusy: async () => {},
        recordActivity: async () => {},
      } as never,
      board,
      accessRevokedOf: (userId: string, since?: number) =>
        accessLost(database, userId, since),
      runTurn: turnOf(w, agent),
    } as never);
    const { runId } = await runAsTenant(w.id, () => store.insertRun(routineId));
    await closing(
      w,
      agent,
      when,
      asPlatform(() => runner.run(runId)),
    );
    const [run] = await runAsTenant(w.id, () =>
      store.listRuns(w.id, routineId),
    );
    expect({ status: run?.status, error: run?.error ?? null }).toEqual({
      status: "succeeded",
      error: null,
    });
    expect(await cards(w)).toEqual([HANDED_IN]);
  }, 30_000);

for (const when of MOMENTS.slice(0, 4) as Moment[])
  test(`从巡检结果开的任务已经交了成果、正说客套话，${when}`, async () => {
    const w = await world("mail");
    const store = createTaskStore(database);
    const channelId = `c-${w.id}`;
    const taskId = await runAsTenant(w.id, async () => {
      await database
        .insert(channels)
        .values({ id: channelId, name: "对话", description: "" });
      await database
        .insert(channelAgents)
        .values({ channelId, agentId: w.bot });
      const task = await database.transaction((tx) =>
        store.create(
          {
            ownerUserId: w.id,
            agentId: w.bot,
            channelId,
            title: "提交订单",
            why: null,
            origin: "check_in",
            suggestionId: null,
            sourceApp: null,
            sourceLink: null,
          },
          tx,
        ),
      );
      await queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: `task:${task?.id}`,
        payload: {
          ownerUserId: w.id,
          taskId: task?.id,
          text: "把订单提交了",
          runs: 2,
        },
      });
      return task?.id as string;
    });
    const agent = new HandsIn(w);
    const runner = createTaskRunner({
      database,
      store,
      channels: { create: () => Promise.reject(new Error("用不着")) },
      actorFor: async (id: string) => ({ id, role: "user" }),
      queue,
      owner: `xn-${w.id}`,
      scopeFor: async (
        ownerUserId: string,
        channel: string,
        agentId: string,
      ) => ({
        ownerUserId,
        channelId: channel,
        agentId,
        threadId: `thread-${w.id}`,
      }),
      runTask: createTaskTurn({
        channels: {
          recordActivity: async () => {},
          signalBusy: async () => {},
        } as never,
        actorFor: async (id: string) => ({ id, role: "user" }) as never,
        runTurn: turnOf(w, agent),
      } as never),
      retryMs: 0,
    } as never);
    await closing(
      w,
      agent,
      when,
      asPlatform(async () => {
        for (let n = 0; n < 10 && !agent.ran; n += 1)
          await runner.sweep().catch(() => undefined);
        await runner.idle();
      }),
    );
    // 「再试一次」没有可试的。
    await runAsTenant(w.id, () => runner.again(w.id, taskId)).catch(() => {});
    agent.finish();
    await runner.idle();
    const task = await runAsTenant(w.id, () => store.get(w.id, taskId));
    expect(task?.failure).toBeNull();
    expect(agent.ran).toBe(1);
    expect(await cards(w)).toEqual([HANDED_IN]);
  }, 30_000);
