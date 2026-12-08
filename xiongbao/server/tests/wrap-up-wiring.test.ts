import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AbstractAgent } from "@ag-ui/client";
import { type ChatCompletionRequest, LLMock } from "@copilotkit/aimock";
import { wrapUpNotice } from "@xiongbao/shared/run-notices";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { WRAP_UP_ENV, wrapUpOn } from "../src/agents/wrap-up";
import type { RuntimeModel } from "../src/copilot";

/*
 * 收口（服务器接线）：对话里员工第一步接活（验收标准点名 research.md），第二步写好报告，之后一直跑命令核对；
 * 用掉四分之三步数时（第 60 步，报告早在 15 步以前写好），
 * 之后发给模型的工具里没有跑命令的了，带收口那句话，员工改一处就交差。部署开关 `XIONGBAO_WRAP_UP=off` 回到原样。
 * 工具是假的；模型是 LLMock：给它跑命令的工具，它就接着核对；不给，就改报告、再说一句话结束。
 */

const model: RuntimeModel = {
  provider: "openai",
  defaultModel: "gpt-5.6-terra",
};
const bot = {
  id: "researcher",
  name: "Researcher",
  type: "built_in" as const,
  systemPrompt: "Research and write the report.",
};

let llm: LLMock;
let originalBase: string | undefined;
let originalSwitch: string | undefined;
let asked: ChatCompletionRequest[];
let commands: string[];
let edits: number;

beforeEach(async () => {
  llm = new LLMock();
  asked = [];
  commands = [];
  edits = 0;
  originalBase = process.env.OPENAI_BASE_URL;
  originalSwitch = process.env[WRAP_UP_ENV];
  delete process.env[WRAP_UP_ENV];
  process.env.OPENAI_BASE_URL = await llm.start();
});

afterEach(async () => {
  if (originalBase === undefined) delete process.env.OPENAI_BASE_URL;
  else process.env.OPENAI_BASE_URL = originalBase;
  if (originalSwitch === undefined) delete process.env[WRAP_UP_ENV];
  else process.env[WRAP_UP_ENV] = originalSwitch;
  await llm.stop();
});

const offered = (request: ChatCompletionRequest): string[] =>
  (request.tools ?? []).map(
    (tool) => (tool as { function: { name: string } }).function.name,
  );

const CRITERIA = "research.md 写好三家价格对比";

/** 第一步接活、第二步写报告；之后有跑命令的工具就核对，没有了就改一处报告，再之后说一句话。 */
function modelKeepsChecking() {
  let edited = false;
  llm.on({ predicate: () => true }, (request) => {
    asked.push(request);
    const n = asked.length;
    if (n === 1)
      return {
        toolCalls: [
          {
            name: "accept_task",
            arguments: JSON.stringify({ criteria: CRITERIA }),
            id: "call_accept",
          },
        ],
      };
    if (n === 2)
      return {
        toolCalls: [
          {
            name: "computer_write_file",
            arguments: JSON.stringify({
              path: "research.md",
              contents: "# 报告",
            }),
            id: "call_write",
          },
        ],
      };
    if (offered(request).includes("computer_run_command"))
      return {
        toolCalls: [
          {
            name: "computer_run_command",
            arguments: JSON.stringify({ command: `cat /tmp/page.html #${n}` }),
            id: `call_run_${n}`,
          },
        ],
      };
    if (!edited && offered(request).includes("computer_edit_file")) {
      edited = true;
      return {
        toolCalls: [
          {
            name: "computer_edit_file",
            arguments: JSON.stringify({ path: "research.md" }),
            id: "call_edit",
          },
        ],
      };
    }
    return { content: "报告写好了，见 research.md；Kimi 的最大输出没能核实。" };
  });
}

const tool = (name: string, run: () => string): GrantedTool => ({
  name,
  description: name,
  parameters: z.object({}).passthrough(),
  ref: `computer/${name}`,
  execute: async (args) => {
    if (name === "computer_run_command")
      commands.push((args as { command: string }).command);
    return run();
  },
});

function resolver() {
  return createActorAgentResolver({
    loadAgents: async () => [bot],
    model,
    resolveModelApiKey: async () => "synthetic-key",
    loadToolsForActor: () => async () => [
      tool("accept_task", () =>
        JSON.stringify({ accepted: true, criteria: CRITERIA }),
      ),
      tool("computer_write_file", () => '{"ok":true}'),
      tool("computer_read_file", () => "# 报告"),
      tool("computer_edit_file", () => {
        edits += 1;
        return '{"ok":true}';
      }),
      tool("computer_run_command", () => '{"exitCode":0,"stdout":"<html>"}'),
    ],
  });
}

async function chat(text: string) {
  const agent = await resolver().resolveAgentForActor(
    { id: "owner", role: "user" },
    bot.id,
  );
  const run = agent.clone() as AbstractAgent;
  run.threadId = "thread-research";
  run.setMessages([{ id: "ask", role: "user", content: text }]);
  await run.runAgent({});
  return run.messages;
}

describe("对话里交付物早就写好、用掉四分之三步数还在核对", () => {
  test("之后只给读、改的工具，带收口那句话；员工改一处就说完，不再跑命令", async () => {
    modelKeepsChecking();
    await chat("查三家的价格，写进 research.md。");
    const closing = asked.findIndex(
      (request) => !offered(request).includes("computer_run_command"),
    );
    // Step 60 of 80 (three quarters), the 60th request.
    expect(closing).toBe(59);
    const narrowed = asked[closing] as ChatCompletionRequest;
    expect(offered(narrowed).sort()).toEqual(
      [
        "computer_edit_file",
        "computer_read_file",
        "computer_write_file",
      ].sort(),
    );
    // The report was written on step 2; this is step 60.
    expect(JSON.stringify(narrowed.messages.at(-1))).toContain(
      JSON.stringify(wrapUpNotice("research.md", 58)).slice(1, -1),
    );
    expect(narrowed.tool_choice).not.toBe("none");
    // Once closed in on: one edit, then the answer, and no command after.
    expect(commands).toHaveLength(closing - 2);
    expect(edits).toBe(1);
    expect(asked).toHaveLength(closing + 2);
  });

  test("部署开关 off：回到原样，一直给跑命令的工具到最后一步", async () => {
    process.env[WRAP_UP_ENV] = "off";
    modelKeepsChecking();
    await chat("查三家的价格，写进 research.md。");
    const withTools = asked.filter((request) => request.tool_choice !== "none");
    expect(
      withTools.every((request) =>
        offered(request).includes("computer_run_command"),
      ),
    ).toBe(true);
    expect(edits).toBe(0);
  });
});

describe("wrapUpOn", () => {
  test("默认开，只有写 off 才关", () => {
    expect(wrapUpOn({})).toBe(true);
    expect(wrapUpOn({ [WRAP_UP_ENV]: "on" })).toBe(true);
    expect(wrapUpOn({ [WRAP_UP_ENV]: " OFF " })).toBe(false);
  });
});
