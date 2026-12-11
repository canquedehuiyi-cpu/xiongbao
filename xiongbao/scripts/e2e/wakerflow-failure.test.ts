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

test("没记原因、或只有第一行有用：只看第一行，最多 160 字", () => {
  const long = `这一步失败了，${"原因".repeat(200)}\n第二行不打印`;
  const lines = runFailureLines({
    status: "failed",
    steps: [
      { id: "a", state: "failed" },
      { id: "b", state: "failed", error: long },
    ],
  });
  expect(lines[1]).toBe("step 1 (a): failed: 没有记录原因");
  expect(lines[2]?.length).toBeLessThanOrEqual(
    "step 2 (b): failed: ".length + 161,
  );
  expect(lines[2]).not.toContain("第二行");
});
