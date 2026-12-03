import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { type ChatCompletionRequest, LLMock } from "@copilotkit/aimock";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { ASKED_PERSON_NOTICE } from "@xiongbao/shared/run-notices";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";
import { createTurnRunner } from "@xiongbao/toolkit/run-turn";
import { Observable } from "rxjs";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { ASK_ENDS_TURN_ENV } from "../src/agents/ask-end";
import type { RuntimeModel } from "../src/copilot";

/*
 * 问到人就停（服务器接线）：对话里员工的 `ask_person` 问到了人，下一次问模型时工具关掉、带那句提示，
 * 模型说完这一轮就结束；部署开关 `XIONGBAO_ASK_ENDS_TURN=off` 回到原样；没人看着的例行不受影响。
 * 工具是假的，只回 `ask_person` 问到人时的那句结果；模型是 LLMock。
 */

const model: RuntimeModel = {
  provider: "openai",
  defaultModel: "gpt-5.6-terra",
};
const bot = {
  id: "quoter",
  name: "Quoter",
  type: "built_in" as const,
  systemPrompt: "Keep the quote up to date.",
};

const PUT = `${PUT_TO}the person who asked. Ask it in your own words now, plainly, and stop there.`;

let llm: LLMock;
let originalBase: string | undefined;
let originalSwitch: string | undefined;
let asked: ChatCompletionRequest[];

beforeEach(async () => {
  llm = new LLMock();
  asked = [];
  originalBase = process.env.OPENAI_BASE_URL;
  originalSwitch = process.env[ASK_ENDS_TURN_ENV];
  delete process.env[ASK_ENDS_TURN_ENV];
  process.env.OPENAI_BASE_URL = await llm.start();
});

afterEach(async () => {
  if (originalBase === undefined) delete process.env.OPENAI_BASE_URL;
  else process.env.OPENAI_BASE_URL = originalBase;
  if (originalSwitch === undefined) delete process.env[ASK_ENDS_TURN_ENV];
  else process.env[ASK_ENDS_TURN_ENV] = originalSwitch;
  await llm.stop();
});

const offersTools = (request: ChatCompletionRequest) =>
  request.tool_choice !== "none";

/** 第一次问：调 `ask_person`；之后给工具就去跑命令（不该发生），不给工具就说出问题。 */
function modelAsksThenWorks() {
  llm.on({ predicate: () => true }, (request) => {
    asked.push(request);
    if (asked.length === 1)
      return {
        toolCalls: [
          {
            name: "ask_person",
            arguments: JSON.stringify({
              question: "用 11 月还是 12 月的价格？",
            }),
            id: "call_ask",
          },
        ],
      };
    if (offersTools(request) && asked.length < 4)
      return {
        toolCalls: [
          {
            name: "run_command",
            arguments: JSON.stringify({ command: "edit quote.md" }),
            id: `call_run_${asked.length}`,
          },
        ],
      };
    return { content: "用 11 月现行价，还是 12 月草稿价？" };
  });
}

const askPerson: GrantedTool = {
  name: "ask_person",
  description: "Ask the person.",
  parameters: z.object({ question: z.string() }),
  ref: "bot/ask_person",
  execute: async () => PUT,
};
let commands: string[] = [];
const runCommand: GrantedTool = {
  name: "run_command",
  description: "Run a command.",
  parameters: z.object({ command: z.string() }),
  ref: "computer/run_command",
  execute: async (args) => {
    commands.push((args as { command: string }).command);
    return "done";
  },
};
beforeEach(() => {
  commands = [];
});

function resolver() {
  return createActorAgentResolver({
    loadAgents: async () => [bot],
    model,
    resolveModelApiKey: async () => "synthetic-key",
    loadToolsForActor: () => async () => [askPerson, runCommand],
  });
}

async function chat(text: string) {
  const agent = await resolver().resolveAgentForActor(
    { id: "owner", role: "user" },
    bot.id,
  );
  const run = agent.clone() as AbstractAgent;
  run.threadId = "thread-chat";
  run.setMessages([{ id: "ask", role: "user", content: text }]);
  await run.runAgent({});
  return run.messages;
}

let fired: BaseEvent[] = [];
beforeEach(() => {
  fired = [];
});

async function fire(
  instruction: string,
  initiator: AuditInitiator = { kind: "routine", id: "routine-cycle" },
) {
  const runTurn = createTurnRunner({
    admission: async () => new AbortController().signal,
    intelligence: {
      getOrCreateThread: async () => undefined,
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async () => undefined,
      ɵrenewThreadLock: async () => undefined,
      ɵcleanupThreadLock: async () => undefined,
    },
    runner: {
      run: ({ agent, input }) =>
        new Observable((subscriber) => {
          agent
            .runAgent(input, {
              onEvent: ({ event }) => {
                fired.push(event);
                subscriber.next(event);
              },
            })
            .then(
              () => subscriber.complete(),
              (error) => subscriber.error(error),
            );
        }),
      stop: async () => true,
    },
    // What the server's `buildAgentFor` calls for a routine.
    buildAgentFor: ({ ownerUserId, agentId, initiator }) =>
      resolver().resolveAgentForActor(
        { id: ownerUserId, role: "user" },
        agentId,
        { initiator },
      ),
  });
  return runTurn({
    ownerUserId: "owner",
    routineId: "routine-cycle",
    agentId: bot.id,
    threadId: "thread-routine",
    instruction,
    initiator,
  });
}

describe("对话里员工问到了人", () => {
  test("下一次问模型时工具关掉、带提示；说完这一轮结束，没再跑命令", async () => {
    modelAsksThenWorks();
    await chat("帮我把 quote.md 的报价更新成新价格。");
    expect(asked).toHaveLength(2);
    expect(offersTools(asked[0] as ChatCompletionRequest)).toBe(true);
    expect(asked[1]?.tool_choice).toBe("none");
    expect(JSON.stringify(asked[1]?.messages.at(-1))).toContain(
      ASKED_PERSON_NOTICE.slice(0, 40),
    );
    expect(commands).toEqual([]);
  });

  test("部署开关 off：回到原样，问完照旧给工具", async () => {
    process.env[ASK_ENDS_TURN_ENV] = "off";
    modelAsksThenWorks();
    await chat("帮我把 quote.md 的报价更新成新价格。");
    expect(offersTools(asked[1] as ChatCompletionRequest)).toBe(true);
    expect(commands.length).toBeGreaterThan(0);
  });

  test("没人看着的例行：问完照旧给工具", async () => {
    modelAsksThenWorks();
    await fire("把 quote.md 的报价更新成新价格。");
    expect(offersTools(asked[1] as ChatCompletionRequest)).toBe(true);
  });
});
