/**
 * 「前面的动作有没有做过」要从这一轮走过的步骤里认，这里是不好认的几种：这一轮停下来时还有别的在做，要页面来做的，说没做成其实
 * 做了一部分的，没来得及存下的，存得不像样的。拿不准的都说先看看，我们自己的话说没开始的照旧请本人重新交代。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq, sql } from "drizzle-orm";
import { type Observable, of } from "rxjs";
import { WAKE_UP_KIND } from "../src/agents/light-model";
import { tasks, threadRunLiveness, threadRuns } from "../src/db/schema";
import { HELD_EVENT_COUNT } from "../src/recovery/interrupted-runs";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { steadyRunId } from "../src/threads/one-at-a-time";
import { asPersonChat } from "../src/threads/unattended-card";
import {
  database,
  runner,
  SaysHalf,
  setUp,
  talks,
  tearDown,
  type World,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

beforeAll(setUp);
afterAll(tearDown);

const { maybe } = VOIDED_ACTION_REASONS;
const ends = (outcome?: object) =>
  ({ type: EventType.RUN_FINISHED, ...(outcome && { outcome }) }) as BaseEvent;
/** 这一轮停下来等本人：结尾里写着等的是哪一样。`more`：连同要接着做的那些一起存着，很长。 */
const waitsFor = (toolCallId: string, more = "") =>
  ends({
    type: "interrupt",
    interrupts: [{ id: toolCallId, toolCallId, metadata: { more } }],
  });

/** 一张开着的卡，和它那一轮存下的步骤。 */
async function cardWith(w: World, steps: readonly (BaseEvent | string)[]) {
  const runId = randomUUID();
  await storeSteps(database, {
    person: w.id,
    bot: w.bot,
    threadId: `thread-${w.id}`,
    runId,
    steps,
  });
  await runAsTenant(w.id, () =>
    database.insert(tasks).values({
      title: "把订单交了",
      status: "running",
      source: "chat",
      runRef: runId,
      threadRef: `thread-${w.id}`,
      executorAgentId: w.bot,
      quotaUnits: 1,
    } as never),
  );
  return runId;
}

const asksHelp = callOf("computer_request_help", undefined, "a");
const waits = waitsFor("a-computer_request_help");
for (const [name, steps, why] of [
  [
    "请本人到电脑前，旁边还有一个子代理在做",
    [...asksHelp, ...callOf("run_subagent", undefined, "b"), waits],
    maybe,
  ],
  [
    "请本人到电脑前，同一步里排在后面的没有开始",
    [...asksHelp, ...callOf("calendar_create", undefined, "b"), waits],
    VOIDED_REASON,
  ],
  [
    "停下来等批准，要接着做的存得很长",
    [
      ...callOf("calendar_create"),
      waitsFor("call-calendar_create", "x".repeat(5_000)),
    ],
    VOIDED_REASON,
  ],
  [
    "子代理没做完，用过工具",
    callOf("run_subagent", '{"error":"没有做完","steps":2}'),
    maybe,
  ],
  [
    "子代理没做完，什么都没用过",
    callOf("run_subagent", '{"error":"没有做完","steps":0}'),
    VOIDED_REASON,
  ],
  [
    "外部员工的命令跑到一半出错",
    callOf("acp/execute", "失败：已下单\n后面出错"),
    maybe,
  ],
  [
    "外部员工的命令出错了，什么都没打印",
    callOf("acp/execute", "失败。"),
    maybe,
  ],
  ["外部员工的文件没改成", callOf("acp/edit", "失败：没有权限"), maybe],
] as const)
  test(`${name}，停用又恢复`, async () => {
    const w = await world();
    await cardWith(w, steps);
    await w.ban();
    await w.back();
    expect(await w.cards()).toEqual([{ status: "failed", why }]);
  }, 30_000);

/** 步骤五秒才存一次：服务器没了，或者这一轮在另一台上，最后做的那一步库里看不到。 */
for (const [name, status, count, why] of [
  ["还在另一台服务器上做", "running", 3, maybe],
  ["被重启打断了", "interrupted", 3, maybe],
  ["做完了，步骤都存下了", "finished", 3, VOIDED_REASON],
  ["只占着对话、没有开始", "running", HELD_EVENT_COUNT, VOIDED_REASON],
] as const)
  test(`存下的步骤里只看了网页，这一轮${name}`, async () => {
    const w = await world();
    const runId = await cardWith(w, callOf("web_fetch", "页面上写着"));
    await runAsTenant(w.id, async () => {
      await database
        .update(threadRuns)
        .set({ eventCount: count })
        .where(eq(threadRuns.id, runId));
      await database.insert(threadRunLiveness).values({ runId, status });
    });
    await w.ban();
    await w.back();
    expect(await w.cards()).toEqual([{ status: "failed", why }]);
  }, 30_000);

/** 头一轮叫了一样要页面来做的工具，就收尾了。 */
class Calls extends AbstractAgent {
  constructor(
    agentId: string,
    private readonly tool: string,
  ) {
    super({ agentId });
  }
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      ...callOf(this.tool),
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}
for (const [tool, why] of [
  ["computer_click", maybe],
  ["save_skill", maybe],
  ["comparison_table", VOIDED_REASON],
] as const)
  test(`${tool} 是页面做的，带着结果的下一轮说到一半，停用又恢复`, async () => {
    const w = await world();
    await talks(w);
    const threadId = `thread-${w.id}`;
    const go = (agent: AbstractAgent, messages: unknown[]) => {
      const input = {
        threadId,
        runId: randomUUID(),
        messages,
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      } as unknown as RunAgentInput;
      agent.threadId = threadId;
      agent.messages = input.messages;
      return new Promise<void>((resolve) => {
        runAsTenant(w.id, () =>
          asPersonChat(() =>
            runner
              .run({ threadId, agent, input } as never)
              .subscribe({ complete: resolve, error: () => resolve() }),
          ),
        );
      });
    };
    const asked = { id: "u1", role: "user", content: "把订单交了" };
    await go(new Calls(w.bot, tool), [asked]);
    await Bun.sleep(300);
    const second = new SaysHalf({ agentId: w.bot });
    void go(second, [
      asked,
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: `call-${tool}`,
            type: "function",
            function: { name: tool, arguments: "{}" },
          },
        ],
      },
      { id: "t1", role: "tool", toolCallId: `call-${tool}`, content: "好了" },
    ]);
    await second.half;
    await Bun.sleep(200);
    await w.ban();
    await w.back();
    await runner.stopTenant(w.id, { keepOwn: false });
    second.goOn();
    await Bun.sleep(300);
    expect((await w.cards()).map((card) => card.why)).toContain(why);
  }, 30_000);

/** 库里存着少见的样子，恢复照样做得完：不能因为一句原因写不进去，就把人关在外面。 */
const comesBack = async (w: World) => {
  await w.ban();
  await w.back();
  expect(await isAccessRevoked(database, w.id)).toBe(false);
};
for (const [name, shape] of [
  ["旧版写成的数组", (wake: object) => JSON.stringify([wake, "{}"])],
  ["存成了文字", (wake: object) => JSON.stringify(JSON.stringify(wake))],
] as const)
  test(`跟进那一行是${name}，建过日程：人照样回得来`, async () => {
    const w = await world();
    const key = `wake-${w.id}`;
    const at = new Date().toISOString();
    const wake = { ownerUserId: w.id, agentId: w.bot, reason: "x", dueAt: at };
    await asPlatform(() =>
      database.execute(sql`insert into work_items (tenant_id, kind, key, payload, attempts, claimed_by, lease_until)
        values (${w.id}, ${WAKE_UP_KIND}, ${key}, ${shape({ ...wake, scheduledAt: at })}::text::jsonb, 1, 'gone', now() + interval '1 minute')`),
    );
    await storeSteps(database, {
      person: w.id,
      bot: w.bot,
      threadId: `thread-${w.id}`,
      runId: steadyRunId(WAKE_UP_KIND, key),
      steps: callOf("calendar_create", "建好了"),
    });
    await comesBack(w);
  }, 30_000);
test("存下的一步工具名不是文字：人照样回得来，卡上说先看看", async () => {
  const w = await world();
  const [start, ...rest] = callOf("web_fetch", "页面上写着");
  await cardWith(w, [{ ...start, toolCallName: 7 } as never, ...rest]);
  await comesBack(w);
  expect(await w.cards()).toEqual([{ status: "failed", why: maybe }]);
}, 30_000);
