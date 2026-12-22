import { describe, expect, test } from "bun:test";
import type { BuiltInAgentConfiguration } from "@copilotkit/runtime/v2";
import {
  ASKED_PERSON_NOTICE,
  TOOL_PICTURE_MARK,
} from "@xiongbao/shared/run-notices";
import { parametersFor } from "../src/granted-tool";
import { answersOnLastStep } from "../src/runtime/last-step";

/*
 * 问到人就停：员工用 `ask_person` 把问题送到了人（结果以 `Put to ` 开头），下一步工具关掉，只让它用自己的话
 * 把问题说出来，这一轮随之结束；对方回答后作为下一轮接着做。问题没送到（拒绝的话）不算问过，照常往下。
 */

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

type Message = { role: string; content: unknown };
type Asked = { prompt: Message[]; toolChoice?: unknown };

/** 只会说一句话的模型；每次被问到都记下整份请求。 */
function speakingModel(asked: Asked[], text = "用哪份价格？") {
  return {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async (options: Asked) => {
      asked.push(options);
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      };
    },
    doStream: async (options: Asked) => {
      asked.push(options);
      const parts = [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: text },
        { type: "text-end", id: "text" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage,
        },
      ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

const call = (id: string, toolName: string, input: unknown = {}): Message => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName, input }],
});
const results = (...items: [string, string, string][]): Message => ({
  role: "tool",
  content: items.map(([id, toolName, value]) => ({
    type: "tool-result",
    toolCallId: id,
    toolName,
    output: { type: "text", value },
  })),
});
const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});
const said = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

const PUT =
  "Put to the person who asked. Ask it in your own words now, plainly, and stop there: do not answer it yourself and do not hand it to another Bot.";
const REFUSED =
  "That did not reach anybody: nobody could be asked just now. Say so plainly, answer only what you can settle yourself, and do not tell them a person has been asked.";

/** 宿主给的判断（服务器认 `ask_person` 的 `Put to ` 结果）；这里用同样形状的一个。 */
const askedPerson = (name: string, result: string) =>
  name === "ask_person" && result.startsWith("Put to ");
const delivered = (name: string, result: string) =>
  name === "deliver_task" && result.includes('"delivered":true');

type Run = Parameters<typeof answersOnLastStep>[2];

function wrappedModel(asked: Asked[], run: Run, text?: string) {
  return (
    answersOnLastStep(
      {
        model: speakingModel(asked, text) as never,
        prompt: "Work.",
        maxSteps: 40,
        tools: [
          {
            name: "computer_run_command",
            description: "Run.",
            parameters: parametersFor({
              type: "object",
              properties: {},
            } as never),
            execute: async () => "ok",
          },
        ],
      } as BuiltInAgentConfiguration,
      {},
      run,
    ) as {
      model: {
        doStream: (o: unknown) => Promise<{ stream: ReadableStream }>;
        doGenerate: (o: unknown) => Promise<{ content: unknown[] }>;
      };
    }
  ).model;
}

const offered = ["computer_run_command", "ask_person", "update_plan"].map(
  (name) => ({
    type: "function",
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  }),
);

async function step(
  asked: Asked[],
  prompt: Message[],
  run: Run,
  text?: string,
) {
  const started = await wrappedModel(asked, run, text).doStream({
    prompt,
    tools: offered,
  });
  const parts: { type: string }[] = [];
  const reader = started.stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

const lastText = (prompt: Message[]) => JSON.stringify(prompt.at(-1));

const asking = (value = PUT): Message[] => [
  user("帮我把报价更新成新价格"),
  call("c1", "computer_run_command"),
  results(["c1", "computer_run_command", "两份价格文件"]),
  call("a1", "ask_person", { question: "用哪份价格？" }),
  results(["a1", "ask_person", value]),
];

describe("问到人之后，这一步只许说话", () => {
  test("问到人：工具关掉、带提示，模型说一句就结束", async () => {
    const asked: Asked[] = [];
    const parts = await step(asked, asking(), { answersAfter: askedPerson });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
    expect(lastText(asked[0]?.prompt ?? [])).toContain(
      "your tools are now off",
    );
    expect(parts.some((part) => part.type === "text-delta")).toBe(true);
  });

  test("同一批里还有截图：结果后面跟着的图片不是人说的话，照样只许说话", async () => {
    const asked: Asked[] = [];
    await step(
      asked,
      [
        user("帮我把报价更新成新价格"),
        call("a1", "ask_person", { question: "用哪份价格？" }),
        results(
          ["s1", "computer_desktop_snapshot", "{}"],
          ["a1", "ask_person", PUT],
        ),
        user(`${TOOL_PICTURE_MARK} The window as tool call s1 saw it:`),
      ],
      { answersAfter: askedPerson },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
  });

  test("问完说的话像要接着干、计划还没做完：也不追问，说完就结束", async () => {
    const asked: Asked[] = [];
    const prompt: Message[] = [
      user("帮我把报价更新成新价格"),
      call("p1", "update_plan", {
        items: [
          { text: "读两份价格", status: "completed" },
          { text: "填报价单", status: "pending" },
        ],
      }),
      results(["p1", "update_plan", "ok"]),
      ...asking().slice(1),
    ];
    await step(
      asked,
      prompt,
      { answersAfter: askedPerson },
      "我现在就去改报价单。",
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
  });

  test("非流式调用同样关掉工具、问一次就结束", async () => {
    const asked: Asked[] = [];
    const generated = await wrappedModel(asked, {
      answersAfter: askedPerson,
    }).doGenerate({ prompt: asking(), tools: offered });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
    expect(JSON.stringify(generated.content)).toContain("用哪份价格");
  });

  test("没人看着的运行：问完照旧往下（其他段、交付提醒照常）", async () => {
    const asked: Asked[] = [];
    await step(asked, asking(), {
      answersAfter: askedPerson,
      unattended: true,
    });
    expect(asked[0]?.toolChoice).not.toEqual({ type: "none" });
  });

  test("提示说清楚：工具已关、用自己的话问、问完就停", () => {
    expect(ASKED_PERSON_NOTICE).toContain("tools are now off");
    expect(ASKED_PERSON_NOTICE).toContain("in your own words");
    expect(ASKED_PERSON_NOTICE).toContain("until they reply");
  });

  test("问题没送到（拒绝的话）：不算问过，工具照常", async () => {
    const asked: Asked[] = [];
    await step(asked, asking(REFUSED), { answersAfter: askedPerson });
    expect(asked[0]?.toolChoice).not.toEqual({ type: "none" });
  });

  test("没给这个钩子：照常", async () => {
    const asked: Asked[] = [];
    await step(asked, asking(), {});
    expect(asked[0]?.toolChoice).not.toEqual({ type: "none" });
  });

  test("同一步里还调了别的工具：照样认出问到了人", async () => {
    const asked: Asked[] = [];
    const prompt: Message[] = [
      user("帮我把报价更新成新价格"),
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "computer_run_command",
            input: {},
          },
          {
            type: "tool-call",
            toolCallId: "a1",
            toolName: "ask_person",
            input: {},
          },
        ],
      },
      results(["c1", "computer_run_command", "ok"], ["a1", "ask_person", PUT]),
    ];
    await step(asked, prompt, { answersAfter: askedPerson });
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
  });

  test("问过、说过、对方又发了新消息：新的一轮照常", async () => {
    const asked: Asked[] = [];
    await step(
      asked,
      [...asking(), said("用 11 月还是 12 月的价格？"), user("用 12 月草稿的")],
      { answersAfter: askedPerson },
    );
    expect(asked[0]?.toolChoice).not.toEqual({ type: "none" });
  });

  test("同一步里交付被接受又问到了人：先让员工把问题说出来", async () => {
    const asked: Asked[] = [];
    await step(
      asked,
      [
        user("把活做完交付"),
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "d1",
              toolName: "deliver_task",
              input: {},
            },
            {
              type: "tool-call",
              toolCallId: "a1",
              toolName: "ask_person",
              input: {},
            },
          ],
        },
        results(
          ["d1", "deliver_task", JSON.stringify({ delivered: true })],
          ["a1", "ask_person", PUT],
        ),
      ],
      { answersAfter: askedPerson, endsTurnAfter: delivered },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
  });

  test("和交付收尾同时开着：交付被接受仍然直接结束，不问模型", async () => {
    const asked: Asked[] = [];
    await step(
      asked,
      [
        user("把活做完交付"),
        call("d1", "deliver_task", { items: [] }),
        results(["d1", "deliver_task", JSON.stringify({ delivered: true })]),
      ],
      { answersAfter: askedPerson, endsTurnAfter: delivered },
    );
    expect(asked).toHaveLength(0);
  });
});
