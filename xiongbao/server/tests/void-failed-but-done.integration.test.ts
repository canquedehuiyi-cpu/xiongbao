/**
 * 做了，或者可能做了一部分，工具却答了一句「没成」：点到了提交、页面还没加载完；命令收到了、连接断了；子代理发了邮件、后来没
 * 做完。员工接着说到一半，账号停用又恢复，不能只说「请重新交代」。
 *
 * 真的：数据库、电脑这一路的答复（网关、传输、工具）、子代理、对话运行器、看板。假的：那台电脑和模型。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
  type RunAgentParameters,
} from "@ag-ui/client";
import { HeadlessToolsMiddleware } from "@xiongbao/toolkit/headless-tools";
import type { RunnerLike } from "@xiongbao/toolkit/run-turn";
import { Observable } from "rxjs";
import { unfinishedFromLog } from "../../agent-computer/src/action-failure";
import { createSubagents } from "../src/agents/subagent";
import { botSeat } from "../src/computer/computer-key";
import { createComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import { tasks } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { asPersonChat } from "../src/threads/unattended-card";
import {
  database,
  runner,
  setUp,
  talks,
  tearDown,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

beforeAll(setUp);
afterAll(tearDown);
const { maybe } = VOIDED_ACTION_REASONS;

const CLICK_LOADING = [
  "click: Timeout 10000ms exceeded.",
  "Call log:",
  "  - waiting for locator('aria-ref=f1e13')",
  `    - locator resolved to <button type="submit">提交订单</button>`,
  "  - attempting click action",
  "    - performing click action",
  "    - click action done",
  "    - waiting for scheduled navigations to finish",
  "",
].join("\n");

function toolsOn(url: string, timeoutMs?: number) {
  const gateway = createComputerGateway({
    provider: {
      name: "test",
      isolation: "per-person",
      locate: async () => url,
      status: async (seat: { botId: string }) => ({
        botId: seat.botId,
        state: "ready",
      }),
      list: async () => [],
      stop: async () => ({ wasRunning: true }),
      reset: async () => ({ cleared: true }),
    } as never,
    auditStore: { insert: async () => {} } as never,
    policy: () => ({ mode: "enforce", allow: ["true"], deny: [] }),
    ...(timeoutMs ? { timeoutMs } : {}),
  } as never);
  return createHeadlessComputerTools({
    gateway,
    seat: botSeat("bot"),
    actor: {
      id: "owner",
      userId: "owner",
      initiator: { kind: "person" },
    } as never,
  });
}

/** 头一段调一个工具，第二段说到一半。 */
class CallsThenHalf extends AbstractAgent {
  private readonly at = Promise.withResolvers<void>();
  half = this.at.promise;
  segment = 0;
  constructor(
    private readonly tool: string,
    private readonly args: object,
  ) {
    super({ agentId: "x" });
  }
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.segment += 1;
    const first = this.segment === 1;
    return new Observable<BaseEvent>((out) => {
      const say = (...events: object[]) => {
        for (const event of events) out.next(event as BaseEvent);
      };
      say({ type: EventType.RUN_STARTED, threadId, runId });
      if (first) {
        say(
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call-1",
            toolCallName: this.tool,
          },
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: "call-1",
            delta: JSON.stringify(this.args),
          },
          { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
          { type: EventType.RUN_FINISHED, threadId, runId },
        );
        out.complete();
        return;
      }
      say(
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: `m-${runId}`,
          role: "assistant",
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: `m-${runId}`,
          delta: "我看看页面",
        },
      );
      this.at.resolve();
    });
  }
}

async function turnWith(
  tool: string,
  args: object,
  tools: ReturnType<typeof toolsOn>,
) {
  const w = await world();
  await talks(w);
  const threadId = `thread-${w.id}`;
  const agent = new CallsThenHalf(tool, args);
  agent.agentId = w.bot;
  agent.use(new HeadlessToolsMiddleware(tools as never));
  const input = {
    threadId,
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: "把订单交了" }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  } as RunAgentInput;
  agent.threadId = threadId;
  agent.messages = input.messages;
  runAsTenant(w.id, () =>
    asPersonChat(() =>
      runner
        .run({ threadId, agent, input } as never)
        .subscribe({ error: () => undefined }),
    ),
  );
  await agent.half;
  await Bun.sleep(200);
  await w.ban();
  await Bun.sleep(300);
  await w.back();
  return { cards: await w.cards() };
}

test("点了提交、表单正在发，电脑说已经点上了：先看看", async () => {
  let clicks = 0;
  const unfinished = unfinishedFromLog(CLICK_LOADING);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => {
      clicks += 1;
      return Response.json(
        { error: unfinished?.message, unfinished: unfinished?.reason },
        { status: 409 },
      );
    },
  });
  try {
    const { cards } = await turnWith(
      "computer_click",
      { ref: "f1e13", snapshotId: 1 },
      toolsOn(`http://127.0.0.1:${server.port}`),
    );
    expect(clicks).toBe(1);
    expect(cards).toEqual([{ status: "failed", why: maybe }]);
  } finally {
    server.stop(true);
  }
}, 30_000);

test("命令已经跑起来，连接断了：先看看", async () => {
  let ran = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        // 命令收到了，也跑了；答复没出来连接就断了。
        ran += 1;
        socket.terminate();
      },
    },
  });
  try {
    const { cards } = await turnWith(
      "computer_run_command",
      { command: "curl -X POST https://shop.example/orders" },
      toolsOn(`http://127.0.0.1:${server.port}`),
    );
    expect(ran).toBeGreaterThan(0);
    expect(cards).toEqual([{ status: "failed", why: maybe }]);
  } finally {
    server.stop(true);
  }
}, 30_000);

class Scripted extends AbstractAgent {
  constructor(private readonly calls: Message[]) {
    super({ agentId: "bot" });
  }
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ) {
    const input = parameters as RunAgentInput;
    const emit = (event: object) => subscriber?.onEvent?.({ event } as never);
    await emit({
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    });
    this.messages = [...this.messages, ...this.calls] as never;
    await emit({ type: EventType.RUN_ERROR, message: "模型服务出错" });
    return { result: undefined, newMessages: [] };
  }
  override run(): Observable<BaseEvent> {
    throw new Error("unused");
  }
  override clone() {
    return this;
  }
}

test("子代理发了邮件，后来模型出错没做完：先看看", async () => {
  const w = await world();
  const helper = new Scripted([
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "s1",
          type: "function",
          function: {
            name: "mcp__mail__send",
            arguments: JSON.stringify({ to: "boss@example.test" }),
          },
        },
      ],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: "s1",
      content: JSON.stringify({ ok: true }),
    },
  ] as Message[]);
  const answer = await runAsTenant(w.id, () =>
    createSubagents({
      turn: {
        admission: async ({ signal }: { signal?: AbortSignal }) =>
          signal ?? new AbortController().signal,
        intelligence: {
          getOrCreateThread: async () => undefined,
          getThreadMessages: async () => ({ messages: [] }),
          ɵacquireThreadLock: async () => undefined,
          ɵrenewThreadLock: async () => undefined,
          ɵcleanupThreadLock: async () => undefined,
        },
        runner: {
          run: ({ agent: running, input }: never) =>
            new Observable((observer) => {
              (running as AbstractAgent)
                .runAgent(input, {
                  onEvent: ({ event }: { event: BaseEvent }) =>
                    observer.next(event),
                } as never)
                .then(
                  () => observer.complete(),
                  (error) => observer.error(error),
                );
            }),
          stop: async () => true,
        } as unknown as RunnerLike,
      } as never,
      buildAgentFor: async () => helper,
      withdrawApprovals: async () => undefined,
    })
      .toolForRun({
        actorId: w.id,
        botId: w.bot,
        threadId: `thread-${w.id}`,
        initiator: { kind: "person" },
      } as never)
      .execute({ task: "给老板发邮件", answer: "发了没有" }, {
        toolCallId: "call-run_subagent",
        signal: new AbortController().signal,
      } as never),
  );
  const runId = randomUUID();
  await storeSteps(database, {
    person: w.id,
    bot: w.bot,
    threadId: `thread-${w.id}`,
    runId,
    steps: callOf("run_subagent", String(answer)),
  });
  await runAsTenant(w.id, () =>
    database.insert(tasks).values({
      title: "给老板发邮件",
      status: "running",
      source: "chat",
      runRef: runId,
      threadRef: `thread-${w.id}`,
      executorAgentId: w.bot,
      quotaUnits: 1,
    } as never),
  );
  await w.ban();
  await w.back();
  const cards = await w.cards();
  expect(cards).toEqual([{ status: "failed", why: maybe }]);
}, 30_000);

test("被挡住、没点到：照旧请他重新交代", async () => {
  const covered = unfinishedFromLog(
    CLICK_LOADING.replace("    - click action done\n  ", "  ").replace(
      "waiting for scheduled navigations to finish",
      '<div class="mask"></div> intercepts pointer events',
    ),
  );
  expect(covered?.reason).toBe("covered");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () =>
      Response.json(
        { error: covered?.message, unfinished: covered?.reason },
        { status: 409 },
      ),
  });
  try {
    const { cards } = await turnWith(
      "computer_click",
      { ref: "f1e13", snapshotId: 1 },
      toolsOn(`http://127.0.0.1:${server.port}`),
    );
    expect(cards).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  } finally {
    server.stop(true);
  }
}, 30_000);

test("那台电脑没开，命令没有送到：照旧请他重新交代", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const url = `http://127.0.0.1:${server.port}`;
  await server.stop(true);
  const { cards } = await turnWith(
    "computer_run_command",
    { command: "curl -X POST https://shop.example/orders" },
    toolsOn(url),
  );
  expect(cards).toEqual([{ status: "failed", why: VOIDED_REASON }]);
}, 30_000);
