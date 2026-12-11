import { expect, test } from "bun:test";
import { runFailureLines } from "./wakerflow-failure";

test("每一步的状态都列出来，失败那步带上产品自己的那句原因", () => {
  expect(
    runFailureLines({
      status: "failed",
      steps: [
        { id: "s1", state: "done" },
        {
          id: "s2",
          state: "failed",
          error: "agent_9 这一轮没有给出任何内容，流水线停在这里。",
        },
      ],
    }),
  ).toEqual([
    "run status: failed",
    "step 1 (s1): done",
    "step 2 (s2): failed: agent_9 这一轮没有给出任何内容，流水线停在这里。",
  ]);
});

test("抛出来的异常可能带着提供方的原文：只打印异常名和长度", () => {
  const providerBody =
    'AI_RetryError: Failed after 3 attempts. Last error: {"error":{"message":"Rate limit reached","type":"tokens"}}';
  const [, line] = runFailureLines({
    status: "failed",
    steps: [{ id: "s1", state: "failed", error: providerBody }],
  });
  expect(line).toBe(
    `step 1 (s1): failed: AI_RetryError（原文不打印，${providerBody.length} 字）`,
  );
  expect(line).not.toContain("Rate limit");
});

test("中文里夹着网址或 JSON 的也当原文，不打印", () => {
  const [, line] = runFailureLines({
    status: "failed",
    steps: [
      {
        id: "s1",
        state: "failed",
        error: '请求失败：{"error":"余额不足"} https://api.example.com',
      },
    ],
  });
  expect(line).toStartWith("step 1 (s1): failed: 错误（原文不打印，");
});

test("中文的异常原文也不能证明是产品写的：对不上产品句式的一律不打印", () => {
  const upstream = "上游服务返回：模型过载，请稍后再试";
  const [, line] = runFailureLines({
    status: "failed",
    steps: [{ id: "s1", state: "failed", error: upstream }],
  });
  expect(line).toBe(
    `step 1 (s1): failed: 错误（原文不打印，${upstream.length} 字）`,
  );
});

test("产品的句子后面接了外部内容：只打印产品的前半句", () => {
  const tail = "HTTP 502 来自上游的一段说明";
  const [, line] = runFailureLines({
    status: "failed",
    steps: [
      {
        id: "s1",
        state: "failed",
        error: `工具 web_fetch 报告失败：${tail}`,
      },
    ],
  });
  expect(line).toBe(
    `step 1 (s1): failed: 工具 web_fetch 报告失败：（后面 ${tail.length} 字原文不打印）`,
  );
});

test("没记原因的说没有；只看第一行", () => {
  const lines = runFailureLines({
    status: "failed",
    steps: [
      { id: "a", state: "failed" },
      {
        id: "b",
        state: "failed",
        error: "这个条件判断没有「否则」的去向。\n第二行不打印",
      },
    ],
  });
  expect(lines[1]).toBe("step 1 (a): failed: 没有记录原因");
  expect(lines[2]).toBe("step 2 (b): failed: 这个条件判断没有「否则」的去向。");
});
