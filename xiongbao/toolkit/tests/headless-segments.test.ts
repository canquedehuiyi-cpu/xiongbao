import { expect, test } from "bun:test";
import {
  type BaseEvent,
  EventType,
  HttpAgent,
  type RunAgentInput,
} from "@ag-ui/client";
import { CUT_OFF_BEFORE_START } from "@xiongbao/shared/approval-outcomes";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import {
  type HeadlessToolContext,
  HeadlessToolsMiddleware,
  stopSignal,
} from "../src/headless-tools";
import { TURN_LIMITS, toolSegmentsFor } from "../src/limits";

/*
 * 期五: how many rounds of headless tool calls one turn may take. A working turn (a board card's, an
 * unattended one, a subagent's) gets 80, the order of a person's chat (40 steps, extended once by as
 * many again); a light one (a check-in, a patrol) keeps 30.
 */

/** A remote Bot that asks for one more `probe` every time it is run, `asks` times, then answers. */
function botAsking(asks: number) {
  let requests = 0;
  const agent = new HttpAgent({
    agentId: "bot",
    url: "https://agent.example/ag-ui",
    fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body)) as RunAgentInput;
      requests += 1;
      const id = `probe-${requests}`;
      const body: BaseEvent[] =
        requests <= asks
          ? ([
              {
                type: EventType.TOOL_CALL_START,
                toolCallId: id,
                toolCallName: "probe",
                parentMessageId: `message-${id}`,
              },
              { type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: "{}" },
              { type: EventType.TOOL_CALL_END, toolCallId: id },
            ] as BaseEvent[])
          : ([
              {
                type: EventType.TEXT_MESSAGE_START,
                messageId: "reply",
                role: "assistant",
              },
              {
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: "reply",
                delta: "done",
              },
              { type: EventType.TEXT_MESSAGE_END, messageId: "reply" },
            ] as BaseEvent[]);
      const events = [
        {
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        },
        ...body,
        {
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        },
      ];
      return new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { agent, requests: () => requests };
}

async function turn(asks: number, maxSegments?: number) {
  const { agent, requests } = botAsking(asks);
  let executed = 0;
  agent.use(
    new HeadlessToolsMiddleware(
      [
        {
          definition: {
            name: "probe",
            description: "Look once more.",
            parameters: { type: "object", properties: {} },
          },
          execute: async () => {
            executed += 1;
            return { ok: true };
          },
        },
      ],
      undefined,
      maxSegments === undefined ? undefined : { maxSegments },
    ),
  );
  agent.threadId = "thread";
  // The limit ends the run with an error, which reaches a subscriber as RUN_ERROR or a rejection.
  let ended: string | undefined;
  const outcome = await agent
    .runAgent(
      { runId: "run", tools: [] },
      {
        onEvent: ({ event }) => {
          if (event.type === EventType.RUN_ERROR)
            ended = String((event as { message?: unknown }).message);
        },
      },
    )
    .then(
      () => ended ?? "answered",
      (error: Error) => ended ?? error.message,
    );
  return { outcome, executed, requests: requests() };
}

test("the two ceilings: 30 rounds for a light turn, 80 for a working one", () => {
  expect(TURN_LIMITS.toolSegments).toBe(30);
  expect(TURN_LIMITS.workToolSegments).toBe(80);
  expect(toolSegmentsFor("board")).toBe(80);
  expect(toolSegmentsFor("unattended")).toBe(80);
  expect(toolSegmentsFor("subagent")).toBe(80);
  expect(toolSegmentsFor("check-in")).toBe(30);
  expect(toolSegmentsFor("patrol")).toBe(30);
});

test("a light turn still stops after its 30th round, as it always did", async () => {
  expect(await turn(30)).toEqual({
    outcome: "answered",
    executed: 30,
    requests: 31,
  });
  expect(await turn(31)).toEqual({
    outcome: "The headless tool continuation limit was reached.",
    executed: 30,
    requests: 31,
  });
});

test("a working turn goes on past the 31st round and stops only at 80", async () => {
  expect(await turn(31, 80)).toEqual({
    outcome: "answered",
    executed: 31,
    requests: 32,
  });
  expect(await turn(80, 80)).toEqual({
    outcome: "answered",
    executed: 80,
    requests: 81,
  });
  expect(await turn(81, 80)).toEqual({
    outcome: "The headless tool continuation limit was reached.",
    executed: 80,
    requests: 81,
  });
}, 20_000);

test("a tool that stops with its outcome unknown says so in a field, and an ordinary failure does not", async () => {
  const answer = async (failure: Error) => {
    const { agent } = botAsking(1);
    agent.use(
      new HeadlessToolsMiddleware([
        {
          definition: {
            name: "probe",
            description: "Act once.",
            parameters: { type: "object", properties: {} },
          },
          execute: async () => {
            throw failure;
          },
        },
      ]),
    );
    agent.threadId = "thread";
    const results: string[] = [];
    await agent.runAgent(
      { runId: "run", tools: [] },
      {
        onEvent: ({ event }) => {
          if (event.type === EventType.TOOL_CALL_RESULT)
            results.push(String((event as { content?: unknown }).content));
        },
      },
    );
    return results.map((content) => JSON.parse(content));
  };
  expect(await answer(new Error("no such file"))).toEqual([
    { ok: false, error: "no such file" },
  ]);
  expect(
    await answer(
      Object.assign(new Error("the computer went away"), {
        outcomeUnknown: true,
      }),
    ),
  ).toEqual([
    { ok: false, error: "the computer went away", outcomeUnknown: true },
  ]);
});

test("a stop that lands while a tool runs is kept: that tool's answer stands, nothing starts after it", async () => {
  const run: string[] = [];
  const heard: unknown[] = [];
  let requests = 0;
  const agent = new HttpAgent({
    agentId: "bot",
    url: "https://agent.example/ag-ui",
    fetch: async (_url, init) => {
      const input = JSON.parse(String(init?.body)) as RunAgentInput;
      const at = { threadId: input.threadId, runId: input.runId };
      requests += 1;
      const events = [
        { type: EventType.RUN_STARTED, ...at },
        ...["first", "second"].flatMap((name) => [
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: `${name}-${requests}`,
            toolCallName: name,
            parentMessageId: `message-${requests}`,
          },
          { type: EventType.TOOL_CALL_END, toolCallId: `${name}-${requests}` },
        ]),
        { type: EventType.RUN_FINISHED, ...at },
      ];
      return new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const tool = (name: string, then?: () => void) => ({
    definition: {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    },
    execute: async (
      _args: unknown,
      { signal, stopped: calledOff }: HeadlessToolContext,
    ) => {
      run.push(name);
      then?.();
      heard.push([signal.aborted, calledOff?.aborted]);
      return `${name} done`;
    },
  });
  const stopped = stopSignal(agent);
  agent.use(
    new HeadlessToolsMiddleware(
      [tool("first", () => agent.abortRun()), tool("second")],
      undefined,
      { stopped, calledOff: stopped },
    ),
  );
  agent.threadId = "thread";
  const events: BaseEvent[] = [];
  await agent
    .runAgent(
      { runId: "run", tools: [] },
      { onEvent: ({ event }) => void events.push(event) },
    )
    .catch(() => undefined);

  expect(run).toEqual(["first"]);
  // It hears of the stop, for one that only waits, and its result is still wanted, for one that acts.
  expect(heard).toEqual([[false, true]]);
  expect(requests).toBe(1);
  expect(
    events.flatMap((event) =>
      event.type === EventType.TOOL_CALL_RESULT ? [event.content] : [],
    ),
  ).toEqual([
    "first done",
    JSON.stringify({ ok: false, error: CUT_OFF_BEFORE_START }),
  ]);
  expect(events.at(-1)).toMatchObject({
    type: EventType.RUN_ERROR,
    message: RUN_ENDED_EARLY,
  });
});
