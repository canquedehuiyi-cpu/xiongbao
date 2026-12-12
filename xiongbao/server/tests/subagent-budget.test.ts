import { describe, expect, test } from "bun:test";
import { type ChatCompletionRequest, LLMock } from "@copilotkit/aimock";
import {
  readSubagentResult,
  SUBAGENT_BUDGET_ENV,
  SUBAGENT_DEFAULT_MAX_ANSWER_CHARS,
  SUBAGENT_DEFAULT_MAX_TOOL_SEGMENTS,
  SUBAGENT_GUIDANCE,
  SUBAGENT_PARALLEL_TEMPLATE_GUIDANCE,
  SUBAGENT_TOOL,
  subagentGuidance,
  subagentParallelTemplateGuidance,
} from "@xiongbao/shared/subagent";
import { toolSegmentsFor } from "@xiongbao/toolkit/limits";
import type { RunnerLike } from "@xiongbao/toolkit/run-turn";
import { Observable } from "rxjs";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { slimDelegationGuidance } from "../src/agents/slim-guidance";
import {
  createSubagents,
  excerptWithinBudget,
  readSubagentBudget,
  subagentBudgetOn,
} from "../src/agents/subagent";
import { runAsTenant } from "../src/tenant/context";
import type { OutputSink } from "../src/tool-output";

/*
 * 路线图 T-09：子代理确定性并行编排模板与运行预算控制（默认 15 轮工具上限、3,000 字正文上限，
 * 通过 XIONGBAO_SUBAGENT_BUDGET=off 一键回退到旧行为）。
 */

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function createSubagentFixture(options: {
  reply?: string;
  toolRoundsBeforeReply?: number;
  sink?: OutputSink;
  env?: Record<string, string | undefined>;
}) {
  const llm = new LLMock({ host: "127.0.0.1", port: 0 });
  const userPrompts: string[] = [];
  let modelCalls = 0;
  llm.on({ predicate: () => true }, (request: ChatCompletionRequest) => {
    modelCalls += 1;
    const body = request as unknown as {
      messages: { role: string; content?: unknown }[];
    };
    const firstUser = body.messages.find((message) => message.role === "user");
    if (firstUser && typeof firstUser.content === "string") {
      userPrompts.push(firstUser.content);
    }
    const targetRounds = options.toolRoundsBeforeReply ?? 0;
    if (modelCalls <= targetRounds) {
      return {
        toolCalls: [
          {
            id: `call-${modelCalls}`,
            name: "ping_source",
            arguments: JSON.stringify({ step: modelCalls }),
          },
        ],
      };
    }
    return { content: options.reply ?? `第 ${modelCalls} 轮完成` };
  });
  const originalBase = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = `${await llm.start()}/v1`;
  const resolver = createActorAgentResolver({
    loadAgents: async () => [
      { id: "bot", name: "员工", type: "built_in", systemPrompt: "做事。" },
    ],
    model: { provider: "openai", defaultModel: "gpt-5.5" },
    resolveModelApiKey: async () => "test-key",
    loadToolsForActor: () => async () => [
      {
        name: "ping_source",
        ref: "bot/ping_source",
        description: "Return a short source marker.",
        parameters: z.object({ step: z.number() }),
        execute: async (input: unknown) => {
          const step =
            typeof input === "object" && input !== null && "step" in input
              ? Number((input as { step: unknown }).step)
              : 0;
          return `ok-${step}`;
        },
      },
    ],
  });
  const runner: RunnerLike = {
    run: ({ agent, input }) =>
      new Observable((observer) => {
        agent
          .runAgent(input, { onEvent: ({ event }) => observer.next(event) })
          .then(
            () => observer.complete(),
            (error) => observer.error(error),
          );
      }),
    stop: async () => true,
  };
  const subagents = createSubagents({
    turn: {
      admission: async ({ signal }) => signal ?? new AbortController().signal,
      intelligence: {
        getOrCreateThread: async () => undefined,
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async () => undefined,
        ɵrenewThreadLock: async () => undefined,
        ɵcleanupThreadLock: async () => undefined,
      },
      runner,
    },
    buildAgentFor: async ({ ownerUserId, agentId, initiator }) =>
      resolver.resolveAgentForActor(
        { id: ownerUserId, role: "user" },
        agentId,
        { initiator, subagent: true },
      ),
    withdrawApprovals: async () => undefined,
    ...(options.sink ? { outputSinkFor: () => options.sink } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const tool = subagents.toolForRun({
    actorId: "owner",
    botId: "bot",
    threadId: "conversation",
    initiator: { kind: "person" },
  });
  return {
    userPrompts,
    calls: () => modelCalls,
    ask: () =>
      runAsTenant(
        "owner",
        () =>
          tool.execute(
            {
              task: "采集 3 家竞品价格",
              answer: "Markdown 表格：品牌、价格、来源",
            },
            {
              toolCallId: "sub-budget-1",
              signal: new AbortController().signal,
            },
          ) as Promise<string>,
      ),
    async [Symbol.asyncDispose]() {
      await llm.stop();
      if (originalBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = originalBase;
    },
  };
}

describe("readSubagentBudget 与提示词模板", () => {
  test("默认开启 15 轮与 3,000 字上限，设 off（忽略大小写和空格）回到旧值", () => {
    expect(subagentBudgetOn({})).toBe(true);
    expect(readSubagentBudget({})).toEqual({
      enabled: true,
      maxToolSegments: SUBAGENT_DEFAULT_MAX_TOOL_SEGMENTS,
      maxAnswerChars: SUBAGENT_DEFAULT_MAX_ANSWER_CHARS,
    });
    expect(SUBAGENT_DEFAULT_MAX_TOOL_SEGMENTS).toBe(15);
    expect(SUBAGENT_DEFAULT_MAX_ANSWER_CHARS).toBe(3_000);

    for (const raw of ["off", "OFF", " Off "]) {
      const env = { [SUBAGENT_BUDGET_ENV]: raw };
      expect(subagentBudgetOn(env)).toBe(false);
      expect(readSubagentBudget(env)).toEqual({
        enabled: false,
        maxToolSegments: toolSegmentsFor("subagent"),
        maxAnswerChars: null,
      });
    }
  });

  test("并行编排模板仅给持有 run_subagent 的运行，且不修改 SUBAGENT_GUIDANCE 原文", () => {
    expect(subagentParallelTemplateGuidance([])).toBeUndefined();
    expect(subagentParallelTemplateGuidance(["web_fetch"])).toBeUndefined();
    expect(subagentParallelTemplateGuidance([SUBAGENT_TOOL])).toBe(
      SUBAGENT_PARALLEL_TEMPLATE_GUIDANCE,
    );
    expect(SUBAGENT_PARALLEL_TEMPLATE_GUIDANCE).toContain("3 个及以上");
    expect(SUBAGENT_PARALLEL_TEMPLATE_GUIDANCE).toContain("Markdown 表格");
    expect(SUBAGENT_PARALLEL_TEMPLATE_GUIDANCE).toContain("JSON");
    expect(subagentGuidance([SUBAGENT_TOOL])).toBe(SUBAGENT_GUIDANCE);

    const slimOn = slimDelegationGuidance([SUBAGENT_TOOL], {});
    const slimOff = slimDelegationGuidance([SUBAGENT_TOOL], {
      [SUBAGENT_BUDGET_ENV]: "off",
    });
    expect(slimOn).toContain("≥3独立项并行");
    expect(slimOn).toContain("≤3000字");
    expect(slimOff).not.toContain("≥3独立项并行");
  });

  test("excerptWithinBudget 严格遵守字符与字节上限，保留头尾且不拆断代理对", () => {
    const emojiBody = `START\n${"🚀".repeat(2_000)}\nEND`;
    const cut = excerptWithinBudget(emojiBody, 500, 700);
    expect(cut.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(700);
    expect(cut).toContain("START");
    expect(cut).toContain("END");
    expect(hasLoneSurrogate(cut)).toBe(false);

    const tiny = excerptWithinBudget("🚀".repeat(20), 5);
    expect(tiny.length).toBeLessThanOrEqual(5);
    expect(hasLoneSurrogate(tiny)).toBe(false);
  });
});

describe("createSubagents 预算执行", () => {
  const mediumAsciiReply = `HEAD_MARKER\n${"a".repeat(3_400)}\nTAIL_MARKER`;

  test("超过 3,000 字但不足 16KB 时：有 sink 仍落盘全文并回传 3,000 字以内摘录", async () => {
    const saved: string[] = [];
    await using f = await createSubagentFixture({
      reply: mediumAsciiReply,
      env: {},
      sink: async (file) => {
        saved.push(file.contents);
        return "tool-outputs/sub-budget-1.txt";
      },
    });
    const raw = await f.ask();
    const result = readSubagentResult(raw);
    if (!result || !("answer" in result)) throw new Error("expected answer");
    expect(saved).toEqual([mediumAsciiReply]);
    expect(result.savedTo).toBe("tool-outputs/sub-budget-1.txt");
    expect(result.truncated).toContain("computer_read_file");
    expect(result.answer.length).toBeLessThanOrEqual(3_000);
    expect(result.answer).toContain("HEAD_MARKER");
    expect(result.answer).toContain("TAIL_MARKER");
    expect(f.userPrompts[0]).toContain("15 tool rounds");
    expect(f.userPrompts[0]).toContain("3000 characters");
  });

  test("超过 3,000 字且无 sink 时：默认截断并标注 threadId；设为 off 时原样返回且不注入预算句", async () => {
    await using cappedFixture = await createSubagentFixture({
      reply: mediumAsciiReply,
      env: {},
    });
    const capped = readSubagentResult(await cappedFixture.ask());
    if (!capped || !("answer" in capped)) throw new Error("expected answer");
    expect(capped.answer.length).toBeLessThanOrEqual(3_000);
    expect(capped.answer).toContain("HEAD_MARKER");
    expect(capped.answer).toContain("TAIL_MARKER");
    expect(capped).not.toHaveProperty("savedTo");
    expect(capped.truncated).toContain(capped.threadId);

    await using offFixture = await createSubagentFixture({
      reply: mediumAsciiReply,
      env: { [SUBAGENT_BUDGET_ENV]: "off" },
    });
    const unCapped = readSubagentResult(await offFixture.ask());
    if (!unCapped || !("answer" in unCapped))
      throw new Error("expected answer");
    expect(unCapped.answer).toBe(mediumAsciiReply);
    expect(unCapped).not.toHaveProperty("savedTo");
    expect(unCapped).not.toHaveProperty("truncated");
    expect(offFixture.userPrompts[0]).not.toContain("15 tool rounds");
  });

  test("默认最大工具轮次限制在 15 轮，关闭开关后允许跑完 16 轮以上", async () => {
    await using cappedFixture = await createSubagentFixture({
      toolRoundsBeforeReply: 17,
      env: {},
    });
    const capped = readSubagentResult(await cappedFixture.ask());
    if (!capped || !("error" in capped))
      throw new Error("expected capped error");
    expect(cappedFixture.calls()).toBeLessThanOrEqual(16);

    await using offFixture = await createSubagentFixture({
      toolRoundsBeforeReply: 17,
      env: { [SUBAGENT_BUDGET_ENV]: "off" },
    });
    const finished = readSubagentResult(await offFixture.ask());
    if (!finished || !("answer" in finished))
      throw new Error("expected off fixture to finish");
    expect(finished.answer).toBe("第 18 轮完成");
    expect(finished.steps).toBe(17);
  });
});
