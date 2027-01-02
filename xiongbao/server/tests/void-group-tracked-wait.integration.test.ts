/**
 * 群里一位的活已经在跟进（`accept_task`），停下来请本人到电脑前。接着做的一轮有自己的编号，建了日程以后说到一半，或者又停下来
 * 请本人一次，账号停用又恢复：卡上和群里那一行都不能请人再说一遍。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq } from "drizzle-orm";
import { type Observable, of } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { tasks } from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { createDelivery } from "../src/tasks/delivery";
import { runAsTenant } from "../src/tenant/context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
} from "../src/tenant/voided";
import { groupWorld } from "./support/group-world";
import {
  database,
  SaysHalf,
  setUp,
  snapshotOf,
  tearDown,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

beforeAll(setUp);
afterAll(tearDown);

class UsesThenSays extends SaysHalf {
  private readonly stored = Promise.withResolvers<void>();
  reached = () => this.stored.resolve();
  gone = this.stored.promise;
  override run(input: RunAgentInput): Observable<BaseEvent> {
    if (this.ran > 0) return super.run(input);
    this.ran += 1;
    const { threadId, runId } = input;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      ...callOf("calendar_create", undefined, runId),
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

for (const tracked of [false, true])
  for (const when of ["马上恢复", "停下以后才恢复", "那台服务器没了"] as const)
    test(`${tracked ? "跟进中的卡" : "普通的卡"}，${when}`, async () => {
      const late = when === "停下以后才恢复";
      const gone = when === "那台服务器没了";
      const w = await world("mail");
      const agent = new UsesThenSays({ agentId: w.bot });
      let done = 0;
      const group = await groupWorld(w, {
        shared: true,
        agent,
        more: {
          runTurn: async (turn: { runId: string; threadId: string }) => {
            // 和 `accept_task` 一样，在这一轮里开始跟进：真的 `delivery.markTracked`。
            if (tracked) {
              const [card] = await runAsTenant(w.id, () =>
                database
                  .select()
                  .from(tasks)
                  .where(eq(tasks.runRef, turn.runId)),
              );
              await createDelivery(database).markTracked(
                w.id,
                card?.id as string,
                "system",
                { threadRef: turn.threadId },
              );
            }
            const wait = await w.store.open({
              ownerUserId: w.id,
              botId: w.bot,
              kind: "help",
              requestId: w.handoff.id,
              label: "请登录",
              toolCallId: "call-1",
              threadId: turn.threadId,
              continuation: {
                ...snapshotOf(w, { runId: turn.runId, cardRef: turn.runId }),
                threadId: turn.threadId,
              },
            });
            throw new HeadlessToolSuspension("等本人", {
              kind: "computer",
              waitId: wait?.id,
            });
          },
        },
      });
      const turn = createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () =>
          [
            {
              definition: {
                name: "calendar_create",
                description: "",
                parameters: {},
              },
              execute: async () => {
                done += 1;
                return "建好了";
              },
            },
          ] as never[],
      });
      w.resumeDeps.continueTurn = ({ waitKey, snapshot, result, messageId }) =>
        group.groups.continueWaiting(waitKey, async (hooks) => {
          if (gone) {
            // 接着做的一轮有自己的编号：建了日程、步骤存下了，服务器没了，这里再也不会有答复。
            done += 1;
            await storeSteps(database, {
              person: w.id,
              bot: group.bots[0] as string,
              threadId: snapshot.threadId,
              runId: randomUUID(),
              steps: callOf("calendar_create", "建好了"),
            });
            agent.reached();
            return new Promise<never>(() => undefined);
          }
          return turn({
            ...hooks,
            ownerUserId: w.id,
            routineId: "computer-wait",
            agentId: group.bots[0] as string,
            threadId: snapshot.threadId,
            instruction: "",
            initiator: { kind: "person" },
            continuation: { snapshot, result, messageId },
          });
        });
      const key = await group.say("@Ada 登录日历，建一个客户会，再发纪要");
      await group.drain();
      expect(await group.lines(key)).toMatchObject([{ status: "waiting" }]);
      w.handoff.status = "completed";
      const carriedOn = w.tick();
      await (gone ? agent.gone : agent.half);
      expect(done).toBe(1);
      await w.ban();
      if (!late) await w.back();
      await checkRunningTurnsForTests();
      if (!gone)
        await Promise.race([
          carriedOn.catch(() => undefined),
          Bun.sleep(3_000),
        ]);
      if (late) await w.back();
      agent.goOn();
      await Bun.sleep(300);
      const lines = await group.lines(key);
      const cards = await w.cards();
      expect({ card: cards[0]?.why, line: lines[0]?.text }).toEqual({
        card: VOIDED_ACTION_REASONS.maybe,
        line: GROUP_WAITING_ENDED,
      });
    }, 30_000);

/** 接着做的一轮：先建日程，再一次请本人到电脑前。 */
class CreatesThenAsks extends SaysHalf {
  override run(input: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const { threadId, runId } = input;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      ...callOf(
        this.ran === 1 ? "calendar_create" : "computer_request_help",
        undefined,
        `${runId}-${this.ran}`,
      ),
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

for (const tracked of [false, true])
  test(`${tracked ? "跟进中的卡" : "普通的卡"}，接着做的一轮建了日程，又停下来请本人到电脑前，停用又恢复`, async () => {
    const w = await world("mail");
    const agent = new CreatesThenAsks({ agentId: w.bot });
    let done = 0;
    const stop = async (run: {
      runId: string;
      cardRef: string;
      threadId: string;
      toolCallId: string;
      requestId: string;
    }) => {
      const wait = await w.store.open({
        ownerUserId: w.id,
        botId: w.bot,
        kind: "help",
        requestId: run.requestId,
        label: "请登录",
        toolCallId: run.toolCallId,
        threadId: run.threadId,
        continuation: {
          ...snapshotOf(w, { runId: run.runId, cardRef: run.cardRef }),
          threadId: run.threadId,
        },
      });
      throw new HeadlessToolSuspension("等本人", {
        kind: "computer",
        waitId: wait?.id,
      });
    };
    const group = await groupWorld(w, {
      shared: true,
      agent,
      more: {
        runTurn: async (turn: { runId: string; threadId: string }) => {
          if (tracked) {
            const [card] = await runAsTenant(w.id, () =>
              database.select().from(tasks).where(eq(tasks.runRef, turn.runId)),
            );
            await createDelivery(database).markTracked(
              w.id,
              card?.id as string,
              "system",
              { threadRef: turn.threadId },
            );
          }
          return stop({
            runId: turn.runId,
            cardRef: turn.runId,
            threadId: turn.threadId,
            toolCallId: "call-1",
            requestId: w.handoff.id,
          });
        },
      },
    });
    w.resumeDeps.continueTurn = ({ waitKey, snapshot, result, messageId }) =>
      group.groups.continueWaiting(waitKey, (hooks) =>
        createTurnRunner({
          ...w.ports,
          buildAgentFor: async () => agent,
          toolsForTurn: async () =>
            [
              {
                definition: {
                  name: "calendar_create",
                  description: "",
                  parameters: {},
                },
                execute: async () => {
                  done += 1;
                  return "建好了";
                },
              },
              {
                definition: {
                  name: "computer_request_help",
                  description: "",
                  parameters: {},
                },
                execute: async (
                  _args: unknown,
                  { toolCallId }: { toolCallId: string },
                ) =>
                  stop({
                    runId: randomUUID(),
                    cardRef: (snapshot as { cardRef?: string })
                      .cardRef as string,
                    threadId: snapshot.threadId,
                    toolCallId,
                    requestId: `${w.handoff.id}-2`,
                  }),
              },
            ] as never[],
        })({
          ...hooks,
          ownerUserId: w.id,
          routineId: "computer-wait",
          agentId: group.bots[0] as string,
          threadId: snapshot.threadId,
          instruction: "",
          initiator: { kind: "person" },
          continuation: { snapshot, result, messageId },
        }),
      );
    const key = await group.say("@Ada 登录日历，建一个客户会，再去商城发纪要");
    await group.drain();
    expect(await group.lines(key)).toMatchObject([{ status: "waiting" }]);
    w.handoff.status = "completed";
    await w.tick().catch(() => undefined);
    await Bun.sleep(300);
    expect(done).toBe(1);
    expect(await group.lines(key)).toMatchObject([{ status: "waiting" }]);
    await w.ban();
    await w.back();
    const lines = await group.lines(key);
    const cards = await w.cards();
    expect({ card: cards[0]?.why, line: lines[0]?.text }).toEqual({
      card: VOIDED_ACTION_REASONS.maybe,
      line: GROUP_WAITING_ENDED,
    });
  }, 30_000);
