import { describe, expect, test } from "bun:test";
import { createAgentModelProxy } from "../src/agents/model-proxy/proxy";
import { createAgentModelTokens } from "../src/agents/model-proxy/token";
import {
  AGENT_MODEL_TRANSLATE_ENV,
  agentModelTranslateOn,
  upstreamTarget,
} from "../src/agents/model-proxy/upstream";
import type { AgentUpstream } from "../src/models/runtime-resolver";
import {
  type ModelTokenCallRow,
  sha256Hex,
} from "../src/models/token-metering";

/*
 * 路线图 T-13：外部编码员工模型代理的 Chat Completions 双向协议转换层单测。
 * 覆盖路由判定与回退开关、Responses/Messages 非流式与流式转换、跨 TCP 分片 SSE、
 * tool_calls 交错分片与拆分函数名、思考字段透传、异常断流与 model_token_calls 计量对账。
 */

const KEY = "test-encryption-key-0123456789abcdef";
const REAL_KEY = "sk-compat-real-key";
const TENANT = "user-tenant-a";
const AGENT = "agent-ext-1";
const THREAD = "thread-ext-1";

type Seen = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

function upstreamOf(
  provider: string,
  modelName: string,
  baseUrl: string | null = null,
): AgentUpstream {
  return {
    provider,
    baseUrl,
    modelName,
    apiKey: REAL_KEY,
    metering: {
      tenantId: TENANT,
      agentId: AGENT,
      modelRef: "11111111-1111-4111-8111-111111111111",
      provider,
      modelName,
      credentialId: "22222222-2222-4222-8222-222222222222",
      credentialDigest: sha256Hex("cred"),
      originalModelFingerprint: sha256Hex("fp"),
      originalText: `${provider}/${modelName}`,
    },
  };
}

function streamFromStrings(parts: readonly string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function parseSseFrames(
  raw: string,
): { event: string | null; data: Record<string, unknown> }[] {
  const frames: { event: string | null; data: Record<string, unknown> }[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    frames.push({
      event,
      data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
    });
  }
  return frames;
}

function setup(
  upstream: AgentUpstream,
  respond: (seen: Seen) => Response | Promise<Response>,
  env: Record<string, string | undefined> = {},
) {
  const tokens = createAgentModelTokens({
    encryptionKey: KEY,
    now: () => 1_800_000_000_000,
  });
  const seen: Seen[] = [];
  const rows: ModelTokenCallRow[] = [];
  const proxy = createAgentModelProxy({
    tokens,
    employeeActive: async () => true,
    resolveUpstream: async () => upstream,
    sink: async (row) => {
      rows.push(row);
    },
    env,
    outbound: {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      viaProxy: () => false,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value;
        });
        const entry: Seen = {
          url: String(input),
          headers,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >,
        };
        seen.push(entry);
        return respond(entry);
      }) as typeof fetch,
    },
    log: () => undefined,
  });
  const pass = tokens.issue({
    tenantId: TENANT,
    agentId: AGENT,
    threadId: THREAD,
  }).token;
  const post = (
    wire: "responses" | "messages",
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ) =>
    proxy.forward(
      new Request(`http://xiongbao.test/api/agent-model/v1/${wire}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${pass}`,
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      }),
      wire,
    );
  return { seen, rows, post };
}

describe("upstreamTarget 路由与开关", () => {
  test("原生兼容端点维持 passthrough，纯 Chat Completions 厂商与私有地址走转换模式", () => {
    expect(agentModelTranslateOn({})).toBe(true);
    expect(agentModelTranslateOn({ [AGENT_MODEL_TRANSLATE_ENV]: "OFF" })).toBe(
      false,
    );

    expect(
      upstreamTarget("responses", "deepseek", null, { translate: true }),
    ).toEqual({
      url: "https://api.deepseek.com/responses",
      auth: "bearer",
      headers: {},
      mode: "passthrough",
    });
    expect(
      upstreamTarget("messages", "deepseek", null, { translate: true }),
    ).toEqual({
      url: "https://api.deepseek.com/anthropic/v1/messages",
      auth: "bearer",
      headers: {},
      mode: "passthrough",
    });
    expect(
      upstreamTarget("responses", "openai", null, { translate: true }),
    ).toEqual({
      url: "https://api.openai.com/v1/responses",
      auth: "bearer",
      headers: {},
      mode: "passthrough",
    });
    expect(
      upstreamTarget("messages", "anthropic", null, { translate: true }),
    ).toEqual({
      url: "https://api.anthropic.com/v1/messages",
      auth: "x-api-key",
      headers: {},
      mode: "passthrough",
    });

    expect(
      upstreamTarget("responses", "zhipu", null, { translate: true }),
    ).toEqual({
      url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      auth: "bearer",
      headers: {},
      mode: "chat-completions",
    });
    expect(
      upstreamTarget("messages", "moonshot", null, { translate: true }),
    ).toEqual({
      url: "https://api.moonshot.cn/v1/chat/completions",
      auth: "bearer",
      headers: {},
      mode: "chat-completions",
    });
    expect(
      upstreamTarget("messages", "qwen", null, { translate: true }),
    ).toEqual({
      url: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
      auth: "bearer",
      headers: {},
      mode: "chat-completions",
    });
    expect(
      upstreamTarget(
        "responses",
        "vllm",
        "https://vllm.example.com/v1/chat/completions",
        { translate: true },
      ),
    ).toEqual({
      url: "https://vllm.example.com/v1/chat/completions",
      auth: "bearer",
      headers: {},
      mode: "chat-completions",
    });

    expect(
      upstreamTarget("responses", "anthropic", null, { translate: true }),
    ).toBeNull();
    expect(
      upstreamTarget("messages", "google", null, { translate: true }),
    ).toBeNull();
    expect(
      upstreamTarget("responses", "zhipu", null, { translate: false }),
    ).toBeNull();
  });
});

describe("Responses (Codex) <-> Chat Completions", () => {
  test("非流式请求与响应双向转换、DeepSeek 代理补 reasoning_content 与计量对账", async () => {
    const t = setup(
      upstreamOf("openrouter", "deepseek/deepseek-reasoner"),
      () =>
        Response.json({
          id: "chatcmpl-123",
          model: "deepseek/deepseek-reasoner",
          created: 1_800_000_001,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                reasoning_content: "先查看目录",
                content: "马上检查。",
                tool_calls: [
                  {
                    id: "call_ls_1",
                    type: "function",
                    function: { name: "run_cmd", arguments: '{"cmd":"ls"}' },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            total_tokens: 165,
            prompt_tokens_details: { cached_tokens: 80 },
            completion_tokens_details: { reasoning_tokens: 20 },
          },
        }),
    );

    const res = await t.post("responses", {
      model: "ignored-client-model",
      instructions: "遵守仓库规范",
      max_output_tokens: 512,
      tool_choice: { type: "function", name: "run_cmd" },
      tools: [
        {
          type: "function",
          name: "run_cmd",
          description: "执行命令",
          parameters: {
            type: "object",
            properties: { cmd: { type: "string" } },
          },
        },
      ],
      input: [
        { role: "developer", content: "保持简洁" },
        { role: "user", content: [{ type: "input_text", text: "列出文件" }] },
        {
          type: "function_call",
          call_id: "call_prev",
          name: "run_cmd",
          arguments: '{"cmd":"pwd"}',
        },
        {
          type: "function_call_output",
          call_id: "call_prev",
          output: "/workspace",
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(t.seen).toHaveLength(1);
    const sent = t.seen[0];
    if (!sent) throw new Error("expected upstream request");
    expect(sent.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent.body.model).toBe("deepseek/deepseek-reasoner");
    expect(sent.body.max_tokens).toBe(512);
    expect(sent.body.tool_choice).toEqual({
      type: "function",
      function: { name: "run_cmd" },
    });
    expect(sent.body.messages).toEqual([
      { role: "system", content: "遵守仓库规范" },
      { role: "system", content: "保持简洁" },
      { role: "user", content: "列出文件" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "",
        tool_calls: [
          {
            id: "call_prev",
            type: "function",
            function: { name: "run_cmd", arguments: '{"cmd":"pwd"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_prev", content: "/workspace" },
    ]);

    const body = (await res.json()) as {
      id: string;
      status: string;
      output_text: string;
      output: Record<string, unknown>[];
      usage: Record<string, unknown>;
    };
    expect(body.id).toBe("resp_chatcmpl-123");
    expect(body.status).toBe("completed");
    expect(body.output_text).toBe("马上检查。");
    expect(body.output).toHaveLength(3);
    expect(body.output[0]).toMatchObject({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "先查看目录" }],
    });
    expect(body.output[1]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: "马上检查。" }],
    });
    expect(body.output[2]).toMatchObject({
      type: "function_call",
      call_id: "call_ls_1",
      name: "run_cmd",
      arguments: '{"cmd":"ls"}',
    });
    expect(body.usage).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 80 },
      output_tokens: 45,
      output_tokens_details: { reasoning_tokens: 20 },
      total_tokens: 165,
    });

    expect(t.rows).toHaveLength(1);
    const metered = t.rows[0];
    if (!metered) throw new Error("expected metered row");
    expect(metered.outcome).toBe("completed");
    expect(metered.inputTokens).toBe(120);
    expect(metered.cachedInputTokens).toBe(80);
    expect(metered.outputTokens).toBe(45);
    expect(metered.reasoningTokens).toBe(20);
    expect(metered.totalTokens).toBe(165);
  });

  test("流式 SSE：跨行分片、拆分函数名、思考字段与尾部独立 usage 块正确转换", async () => {
    const rawSse = [
      'data: {"id":"c1","model":"glm-4.5","choices":[{"index":0,"delta":{"reasoning":"思"}}]}\r\n\r\n',
      'data: {"id":"c1","model":"glm-4.5","choices":[{"index":0,"delta":{"reasoning":"考中","content":"好"}}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_","arguments":""}}]}}]}\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":18,"total_tokens":68}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    // 故意按 19 字节切分，制造任意跨 JSON/CRLF 边界。
    const slices: string[] = [];
    for (let i = 0; i < rawSse.length; i += 19) {
      slices.push(rawSse.slice(i, i + 19));
    }
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      streamFromStrings(slices),
    );
    const res = await t.post("responses", { input: "读 a.ts", stream: true });
    expect(res.status).toBe(200);
    const sent = t.seen[0];
    if (!sent) throw new Error("expected upstream request");
    expect(sent.body.stream_options).toEqual({ include_usage: true });

    const frames = parseSseFrames(await res.text());
    const completed = frames.find((f) => f.event === "response.completed");
    if (!completed) throw new Error("expected response.completed");
    const payload = completed.data.response as {
      output_text: string;
      output: Record<string, unknown>[];
      usage: Record<string, unknown>;
    };
    expect(payload.output_text).toBe("好");
    expect(payload.output).toHaveLength(3);
    expect(payload.output[0]).toMatchObject({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "思考中" }],
    });
    expect(payload.output[2]).toMatchObject({
      type: "function_call",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.ts"}',
    });
    expect(payload.usage).toEqual({
      input_tokens: 50,
      output_tokens: 18,
      total_tokens: 68,
    });
    expect(t.rows[0]?.outcome).toBe("completed");
    expect(t.rows[0]?.totalTokens).toBe(68);
  });

  test("流式异常断流（无 finish_reason）：发出 response.incomplete 且计量 outcome 记为 unknown", async () => {
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      streamFromStrings([
        'data: {"id":"c-cut","choices":[{"index":0,"delta":{"content":"半截"}}]}\n\n',
      ]),
    );
    const res = await t.post("responses", { input: "写代码", stream: true });
    const frames = parseSseFrames(await res.text());
    expect(frames.some((f) => f.event === "response.completed")).toBe(false);
    const incomplete = frames.find((f) => f.event === "response.incomplete");
    if (!incomplete) throw new Error("expected response.incomplete");
    expect(incomplete.data.response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "stream_interrupted" },
    });
    expect(t.rows[0]?.outcome).toBe("unknown");
  });
});

describe("Messages (Claude Code) <-> Chat Completions", () => {
  test("非流式转换：tool_result 重排、cached_tokens 差值防重复计量、不透传 anthropic-* 头、上游错误转包", async () => {
    const t = setup(upstreamOf("moonshot", "kimi-k2"), () =>
      Response.json({
        id: "chatcmpl-m1",
        model: "kimi-k2",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "先看测试",
              content: "我来运行测试。",
              tool_calls: [
                {
                  id: "toolu_1",
                  type: "function",
                  function: { name: "bash", arguments: "{broken json" },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 30,
          total_tokens: 230,
          prompt_tokens_details: { cached_tokens: 150 },
          completion_tokens_details: { reasoning_tokens: 10 },
        },
      }),
    );

    const res = await t.post(
      "messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        system: [{ type: "text", text: "你是资深工程师" }],
        stop_sequences: ["END"],
        tool_choice: {
          type: "any",
          disable_parallel_tool_use: true,
        },
        tools: [
          {
            name: "bash",
            description: "执行 shell",
            input_schema: { type: "object", properties: {} },
          },
        ],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "检查状态" },
              {
                type: "tool_use",
                id: "toolu_0",
                name: "bash",
                input: { cmd: "git status" },
              },
            ],
          },
          {
            role: "user",
            content: [
              { type: "text", text: "顺便跑下测试" },
              { type: "tool_result", tool_use_id: "toolu_0", content: "clean" },
            ],
          },
        ],
      },
      {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
    );

    expect(res.status).toBe(200);
    const sent = t.seen[0];
    if (!sent) throw new Error("expected upstream request");
    expect(sent.url).toBe("https://api.moonshot.cn/v1/chat/completions");
    expect(sent.headers).not.toHaveProperty("anthropic-version");
    expect(sent.headers).not.toHaveProperty("anthropic-beta");
    expect(sent.body.tool_choice).toBe("required");
    expect(sent.body.parallel_tool_calls).toBe(false);
    expect(sent.body.stop).toEqual(["END"]);
    // tool 消息必须排在同一 user 轮的文本消息之前。
    expect(sent.body.messages).toEqual([
      { role: "system", content: "你是资深工程师" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "检查状态",
        tool_calls: [
          {
            id: "toolu_0",
            type: "function",
            function: { name: "bash", arguments: '{"cmd":"git status"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "toolu_0", content: "clean" },
      { role: "user", content: "顺便跑下测试" },
    ]);

    const body = (await res.json()) as {
      type: string;
      stop_reason: string;
      content: Record<string, unknown>[];
      usage: Record<string, unknown>;
    };
    expect(body.type).toBe("message");
    expect(body.stop_reason).toBe("tool_use");
    expect(body.content).toEqual([
      { type: "thinking", thinking: "先看测试" },
      { type: "text", text: "我来运行测试。" },
      {
        type: "tool_use",
        id: "toolu_1",
        name: "bash",
        input: { _raw: "{broken json" },
      },
    ]);
    // 200 - 150 = 50，确保下游不再重复叠加 cached_tokens。
    expect(body.usage).toEqual({
      input_tokens: 50,
      cache_read_input_tokens: 150,
      output_tokens: 30,
    });
    expect(t.rows[0]?.inputTokens).toBe(200);
    expect(t.rows[0]?.cachedInputTokens).toBe(150);
    expect(t.rows[0]?.reasoningTokens).toBe(10);
    expect(t.rows[0]?.totalTokens).toBe(230);

    // 上游 OpenAI 风格 429 错误转换为 Anthropic 错误结构。
    const errProxy = setup(upstreamOf("qwen", "qwen3-coder-plus"), () =>
      Response.json(
        { error: { message: "rate limit hit", type: "rate_limit_error" } },
        { status: 429 },
      ),
    );
    const errRes = await errProxy.post("messages", { messages: [] });
    expect(errRes.status).toBe(429);
    expect(await errRes.json()).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message: "rate limit hit" },
    });
  });

  test("流式 SSE：交错并行 tool_calls 按顺序输出完整块，无 finish_reason 断流不发 message_stop", async () => {
    const t = setup(upstreamOf("qwen", "qwen3-coder-plus"), () =>
      streamFromStrings([
        'data: {"id":"m-stream","model":"qwen3-coder-plus","choices":[{"index":0,"delta":{"reasoning_content":"规划两步"}}]}\n\n',
        'data: {"id":"m-stream","choices":[{"index":0,"delta":{"content":"并行读取。"}}]}\n\n',
        'data: {"id":"m-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t0","function":{"name":"read","arguments":"{\\"p\\":"}}]}}]}\n\n',
        'data: {"id":"m-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"t1","function":{"name":"read","arguments":"{\\"p\\":\\"b\\"}"}}]}}]}\n\n',
        'data: {"id":"m-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"id":"m-stream","choices":[],"usage":{"prompt_tokens":90,"completion_tokens":25,"total_tokens":115,"prompt_tokens_details":{"cached_tokens":30}}}\n\n',
      ]),
    );
    const res = await t.post("messages", { messages: [], stream: true });
    const frames = parseSseFrames(await res.text());
    const starts = frames.filter((f) => f.event === "content_block_start");
    expect(starts.map((f) => f.data.index)).toEqual([0, 1, 2, 3]);
    expect(
      starts.map((f) => (f.data.content_block as { type: string }).type),
    ).toEqual(["thinking", "text", "tool_use", "tool_use"]);
    const toolDeltas = frames
      .filter(
        (f) =>
          f.event === "content_block_delta" &&
          (f.data.delta as { type: string }).type === "input_json_delta",
      )
      .map((f) => ({
        index: f.data.index,
        json: (f.data.delta as { partial_json: string }).partial_json,
      }));
    expect(toolDeltas).toEqual([
      { index: 2, json: '{"p":"a"}' },
      { index: 3, json: '{"p":"b"}' },
    ]);
    const msgDelta = frames.find((f) => f.event === "message_delta");
    if (!msgDelta) throw new Error("expected message_delta");
    expect(msgDelta.data).toMatchObject({
      delta: { stop_reason: "tool_use" },
      usage: {
        input_tokens: 60,
        cache_read_input_tokens: 30,
        output_tokens: 25,
      },
    });
    expect(frames[frames.length - 1]?.event).toBe("message_stop");
    expect(t.rows[0]?.outcome).toBe("completed");
    expect(t.rows[0]?.inputTokens).toBe(90);

    const cut = setup(upstreamOf("qwen", "qwen3-coder-plus"), () =>
      streamFromStrings([
        'data: {"id":"m-cut","choices":[{"index":0,"delta":{"content":"未完"}}]}\n\n',
      ]),
    );
    const cutFrames = parseSseFrames(
      await (await cut.post("messages", { messages: [], stream: true })).text(),
    );
    expect(cutFrames.some((f) => f.event === "message_stop")).toBe(false);
    expect(cutFrames[cutFrames.length - 1]?.event).toBe("error");
    expect(cut.rows[0]?.outcome).toBe("unknown");
  });
});

describe("转换模式边界保护", () => {
  test("Responses 携带 previous_response_id 时直接返回 400 且不请求上游", async () => {
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      Response.json({ shouldNotBeCalled: true }),
    );
    const res = await t.post("responses", {
      input: "继续",
      previous_response_id: "resp_prev_123",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("invalid_request_error");
    expect(t.seen).toHaveLength(0);
  });

  test("Responses text.format 转换为 response_format，不支持或残缺格式返回 400", async () => {
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      Response.json({
        id: "c-fmt",
        model: "glm-4.5",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"ok":true}' },
            finish_reason: "stop",
          },
        ],
      }),
    );

    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    };
    const r1 = await t.post("responses", {
      input: "返回 JSON",
      text: {
        format: {
          type: "json_schema",
          name: "check_result",
          description: "校验结果",
          schema,
          strict: true,
        },
      },
    });
    expect(r1.status).toBe(200);
    expect(t.seen[0]?.body.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "check_result",
        description: "校验结果",
        schema,
        strict: true,
      },
    });

    const r2 = await t.post("responses", {
      input: "返回对象",
      text: { format: { type: "json_object" } },
    });
    expect(r2.status).toBe(200);
    expect(t.seen[1]?.body.response_format).toEqual({ type: "json_object" });

    const r3 = await t.post("responses", {
      input: "使用不支持格式",
      text: {
        format: { type: "grammar", syntax: "lark", definition: "s: 'a'" },
      },
    });
    expect(r3.status).toBe(400);
    expect(t.seen).toHaveLength(2);

    const r4 = await t.post("responses", {
      input: "缺少 schema",
      text: { format: { type: "json_schema", name: "broken" } },
    });
    expect(r4.status).toBe(400);
    expect(t.seen).toHaveLength(2);
  });

  test("Anthropic tool_result 与 Responses function_call_output 的图片保留为关联 user 消息的 image_url", async () => {
    const t = setup(upstreamOf("qwen", "qwen3-coder-plus"), () =>
      Response.json({
        id: "c-img",
        model: "qwen3-coder-plus",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "已看到截图" },
            finish_reason: "stop",
          },
        ],
      }),
    );
    const res = await t.post("messages", {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_shot",
              name: "screenshot",
              input: {},
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_shot",
              content: [
                { type: "text", text: "captured 1280x720" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "iVBORw0KGgo=",
                  },
                },
                {
                  type: "image",
                  source: { type: "url", url: "https://example.com/view.png" },
                },
              ],
            },
            { type: "text", text: "请检查按钮位置" },
          ],
        },
      ],
    });
    expect(res.status).toBe(200);
    const sentMessages = t.seen[0]?.body.messages as Array<
      Record<string, unknown>
    >;
    expect(sentMessages).toHaveLength(3);
    const toolMsg = sentMessages[1];
    expect(toolMsg?.role).toBe("tool");
    expect(toolMsg?.tool_call_id).toBe("toolu_shot");
    expect(String(toolMsg?.content)).toContain("captured 1280x720");
    expect(String(toolMsg?.content)).not.toContain("iVBORw0KGgo=");
    expect(sentMessages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "Attached image(s) returned by tool_result (toolu_shot):",
        },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
        },
        {
          type: "image_url",
          image_url: { url: "https://example.com/view.png" },
        },
        { type: "text", text: "请检查按钮位置" },
      ],
    });

    const rRes = await t.post("responses", {
      input: [
        {
          type: "function_call",
          call_id: "call_shot",
          name: "screenshot",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "call_shot",
          output: [
            { type: "input_text", text: "ok" },
            {
              type: "input_image",
              image_url: "data:image/png;base64,AAAA",
              detail: "high",
            },
          ],
        },
      ],
    });
    expect(rRes.status).toBe(200);
    const rMessages = t.seen[1]?.body.messages as Array<
      Record<string, unknown>
    >;
    expect(rMessages).toHaveLength(3);
    expect(String(rMessages[1]?.content)).not.toContain("AAAA");
    expect(rMessages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "Attached image(s) returned by function_call_output (call_shot):",
        },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,AAAA", detail: "high" },
        },
      ],
    });
  });

  test("上游 message.refusal 与流式 delta.refusal 在 Responses 与 Messages 两侧完整保留", async () => {
    const nonStream = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      Response.json({
        id: "c-ref",
        model: "glm-4.5",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              refusal: "无法协助执行该危险操作。",
            },
            finish_reason: "stop",
          },
        ],
      }),
    );

    const respJson = (await (
      await nonStream.post("responses", { input: "test" })
    ).json()) as {
      status: string;
      output_text: string;
      output: Array<{ type: string; content: Array<Record<string, unknown>> }>;
    };
    expect(respJson.status).toBe("completed");
    expect(respJson.output_text).toBe("");
    expect(respJson.output[0]?.type).toBe("message");
    expect(respJson.output[0]?.content).toEqual([
      { type: "refusal", refusal: "无法协助执行该危险操作。" },
    ]);

    const msgJson = (await (
      await nonStream.post("messages", { messages: [] })
    ).json()) as { content: Array<Record<string, unknown>> };
    expect(msgJson.content).toEqual([
      { type: "text", text: "无法协助执行该危险操作。" },
    ]);

    const streamProxy = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      streamFromStrings([
        'data: {"id":"s-ref","model":"glm-4.5","choices":[{"index":0,"delta":{"refusal":"无法"}}]}\n\n',
        'data: {"id":"s-ref","model":"glm-4.5","choices":[{"index":0,"delta":{"refusal":"协助"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const respFrames = parseSseFrames(
      await (
        await streamProxy.post("responses", { input: "test", stream: true })
      ).text(),
    );
    expect(
      respFrames
        .filter((frame) => frame.event === "response.refusal.delta")
        .map((frame) => frame.data.delta),
    ).toEqual(["无法", "协助"]);
    const respDone = respFrames.find(
      (frame) => frame.event === "response.completed",
    );
    const doneResponse = respDone?.data.response as {
      output: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(doneResponse.output[0]?.content).toEqual([
      { type: "refusal", refusal: "无法协助" },
    ]);

    const msgFrames = parseSseFrames(
      await (
        await streamProxy.post("messages", { messages: [], stream: true })
      ).text(),
    );
    expect(
      msgFrames
        .filter((frame) => frame.event === "content_block_delta")
        .map((frame) => frame.data.delta),
    ).toEqual([
      { type: "text_delta", text: "无法" },
      { type: "text_delta", text: "协助" },
    ]);
    expect(msgFrames[msgFrames.length - 1]?.event).toBe("message_stop");
  });

  test("不支持的工具类型、tool_choice 与自定义工具历史项直接返回 400 且不请求上游", async () => {
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      Response.json({ shouldNotBeCalled: true }),
    );
    const rejectedResponses = [
      {
        input: "patch file",
        tools: [{ type: "custom", name: "apply_patch" }],
      },
      {
        input: "patch file",
        tool_choice: { type: "custom", name: "apply_patch" },
      },
      {
        input: [
          {
            type: "custom_tool_call",
            call_id: "ct_1",
            name: "apply_patch",
            input: "*** Begin Patch",
          },
        ],
      },
      {
        input: [
          {
            type: "custom_tool_call_output",
            call_id: "ct_1",
            output: "ok",
          },
        ],
      },
    ];
    for (const payload of rejectedResponses) {
      const res = await t.post("responses", payload);
      expect(res.status).toBe(400);
    }

    const rejectedMessages = [
      {
        messages: [{ role: "user", content: "search" }],
        tools: [{ type: "web_search_20250305", name: "web_search" }],
      },
      {
        messages: [{ role: "user", content: "search" }],
        tool_choice: { type: "unsupported_mode" },
      },
    ];
    for (const payload of rejectedMessages) {
      const res = await t.post("messages", payload);
      expect(res.status).toBe(400);
    }
    expect(t.seen).toHaveLength(0);
  });

  test("不支持的文件、音频、未知图片源与非标准内容块返回 400，Anthropic output_config.format 正常映射", async () => {
    const t = setup(upstreamOf("qwen", "qwen3-coder-plus"), () =>
      Response.json({
        id: "c-out",
        model: "qwen3-coder-plus",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"ok":true}' },
            finish_reason: "stop",
          },
        ],
      }),
    );

    const rejectedResponses = [
      {
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "总结 PDF" },
              { type: "input_file", file_id: "file_123" },
            ],
          },
        ],
      },
      {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", file_id: "file_img_123" }],
          },
        ],
      },
      {
        input: [
          {
            type: "function_call_output",
            call_id: "call_1",
            output: [{ type: "input_file", file_id: "file_pdf" }],
          },
        ],
      },
    ];
    for (const payload of rejectedResponses) {
      const res = await t.post("responses", payload);
      expect(res.status).toBe(400);
    }

    const rejectedMessages = [
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "总结 PDF" },
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: "JVBERi0=",
                },
              },
            ],
          },
        ],
      },
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "file", file_id: "file_img" },
              },
            ],
          },
        ],
      },
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [{ type: "document", source: { type: "file" } }],
              },
            ],
          },
        ],
      },
      {
        messages: [
          {
            role: "assistant",
            content: [{ type: "server_tool_use", id: "srv_1", name: "search" }],
          },
        ],
      },
    ];
    for (const payload of rejectedMessages) {
      const res = await t.post("messages", payload);
      expect(res.status).toBe(400);
    }
    expect(t.seen).toHaveLength(0);

    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    };
    const okRes = await t.post("messages", {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "redacted_thinking", data: "opaque" },
            { type: "text", text: "好的" },
          ],
        },
        { role: "user", content: "输出 JSON" },
      ],
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema },
      },
    });
    expect(okRes.status).toBe(200);
    expect(t.seen[0]?.body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "output", schema, strict: true },
    });
  });

  test("Responses 流式转换始终强制开启 stream_options.include_usage=true 保障计量", async () => {
    const t = setup(upstreamOf("zhipu", "glm-4.5"), () =>
      streamFromStrings([
        'data: {"id":"s-u","model":"glm-4.5","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"s-u","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const r1 = await t.post("responses", {
      input: "hi",
      stream: true,
      stream_options: {},
    });
    expect(r1.status).toBe(200);
    await r1.text();
    expect(t.seen[0]?.body.stream_options).toEqual({ include_usage: true });

    const r2 = await t.post("responses", {
      input: "hi",
      stream: true,
      stream_options: { include_usage: false, continuous_usage_stats: true },
    });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(t.seen[1]?.body.stream_options).toEqual({
      continuous_usage_stats: true,
      include_usage: true,
    });
  });
});
