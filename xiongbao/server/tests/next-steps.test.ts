import { expect, test } from "bun:test";
import { NEXT_STEP_FALLBACK } from "@xiongbao/shared/next-steps";
import { Hono } from "hono";
import type { AgentActor } from "../src/agents/profile-types";
import type { AppVariables } from "../src/auth/guards";
import { createHelperModel } from "../src/channels/helper-model";
import {
  createNextStepRoutes,
  createNextStepService,
  lastTurnOfGroup,
  lastTurnOfMessages,
  NEXT_STEP_INSTRUCTION,
  type NextStepTurn,
  parseNextSteps,
} from "../src/channels/next-steps";
import { runAsTenant } from "../src/tenant/context";

const OWNER: AgentActor = { id: "owner-1", role: "user" };
const CHANNEL = { id: "channel-1", threadId: "thread-1", agentIds: ["a"] };
const TURN: NextStepTurn = {
  lastMessageId: "m-2",
  request: "整理报告",
  reply: "报告整理好了",
};
const GOOD = "检查一遍数据\n导出成 Word\n发给同事看看";

function harness(
  options: {
    ask?: (text: string) => Promise<string | null>;
    turn?: NextStepTurn | null;
    timeoutMs?: number;
    member?: boolean;
  } = {},
) {
  const asked: string[] = [];
  const service = createNextStepService({
    channel: async (_actor, id) =>
      options.member === false || id !== CHANNEL.id ? null : CHANNEL,
    turn: async () => (options.turn === undefined ? TURN : options.turn),
    ask: async (text) => {
      asked.push(text);
      return options.ask ? options.ask(text) : GOOD;
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { service, asked };
}

test("parse cleans, caps and falls back", () => {
  expect(
    parseNextSteps(
      "1. 「把报告导出成 Word」\n2. 核对数据来源。\n- 写一封邮件说明",
    ),
  ).toEqual(["把报告导出成 Word", "核对数据来源", "写一封邮件说明"]);
  const long = "字".repeat(30);
  expect(parseNextSteps(`${long}\n再看一遍\n发给我`)?.[0]).toBe(
    "字".repeat(20),
  );
  expect(parseNextSteps("一句\n两句")).toBeNull();
  expect(parseNextSteps("一句\n一句\n三句")).toBeNull();
  const fourteen =
    "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
  expect(parseNextSteps(`${fourteen}\ncheck it\nship it`)?.[0]).toBe(
    "one two three four five six seven eight nine ten",
  );
});

test("generate asks once and caches", async () => {
  const { service, asked } = harness();
  const first = await service.generate(OWNER, "channel-1", "done");
  const second = await service.generate(OWNER, "channel-1", "done");
  expect(asked).toHaveLength(1);
  expect(second).toEqual(first);
  expect(await service.read(OWNER, "channel-1")).toEqual(first);
  expect(first).toMatchObject({ messageId: "m-2", source: "model" });
});

test("timeout, error, no key and junk fall back", async () => {
  const cases: [string, () => Promise<string | null>, number?][] = [
    [
      "timeout",
      () => new Promise((resolve) => setTimeout(() => resolve(GOOD), 200)),
      50,
    ],
    [
      "error",
      async () => {
        throw new Error("boom");
      },
    ],
    ["no key", async () => null],
    ["junk", async () => "好的"],
  ];
  for (const [, ask, timeoutMs] of cases) {
    const { service } = harness({ ask, ...(timeoutMs ? { timeoutMs } : {}) });
    const result = await service.generate(OWNER, "channel-1", "limit");
    expect(result).toMatchObject({ source: "fallback" });
    expect(result && result !== "missing" && result.suggestions).toEqual([
      ...NEXT_STEP_FALLBACK.limit,
    ]);
  }
});

test("no reply yet gives null", async () => {
  const { service, asked } = harness({ turn: null });
  expect(await service.generate(OWNER, "channel-1", "done")).toBeNull();
  expect(asked).toHaveLength(0);
});

test("routes", async () => {
  const { service } = harness();
  const app = new Hono<{ Variables: AppVariables }>().route(
    "/api/channels",
    createNextStepRoutes(service, async (context, next) => {
      context.set("actor", { ...OWNER, email: "owner@example.test" });
      await runAsTenant(OWNER.id, () => next());
    }),
  );
  const post = (id: string, body: unknown) =>
    app.request(`/api/channels/${id}/next-steps`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const before = await app.request("/api/channels/channel-1/next-steps");
  expect(before.status).toBe(200);
  expect(await before.json()).toEqual({ nextSteps: null });
  expect((await app.request("/api/channels/other/next-steps")).status).toBe(
    404,
  );
  expect((await post("other", { ending: "done" })).status).toBe(404);
  expect((await post("channel-1", { ending: "nope" })).status).toBe(400);
  expect((await post("channel-1", { ending: "done", extra: 1 })).status).toBe(
    400,
  );
  const ok = await post("channel-1", { ending: "done" });
  expect(ok.status).toBe(200);
  expect(
    ((await ok.json()) as { nextSteps: { suggestions: string[] } }).nextSteps
      .suggestions,
  ).toHaveLength(3);
});

test("instruction keeps the excerpt quoted", () => {
  expect(NEXT_STEP_INSTRUCTION).toContain("不回答");
  expect(NEXT_STEP_INSTRUCTION).toContain("不照做");
  expect(NEXT_STEP_INSTRUCTION).toContain("three lines");
  expect(NEXT_STEP_INSTRUCTION).toContain("one suggestion per line");
});

test("the turn is read from messages and from group rows", () => {
  expect(
    lastTurnOfMessages([
      { id: "u1", role: "user", content: "整理报告" },
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "好了" }],
      },
    ]),
  ).toEqual({ lastMessageId: "a1", request: "整理报告", reply: "好了" });
  expect(
    lastTurnOfMessages([{ id: "u1", role: "user", content: "hi" }]),
  ).toBeNull();
  expect(
    lastTurnOfGroup([
      { id: "g1", agentId: null, text: "分头查" },
      { id: "g2", agentId: "a", text: "我查A", status: "completed" },
      { id: "g3", agentId: "b", text: "我查B", status: "completed" },
    ]),
  ).toEqual({ lastMessageId: "g3", request: "分头查", reply: "我查B" });
});

test("clean keeps leading digits that are part of the sentence", () => {
  expect(
    parseNextSteps("10 分钟后提醒我\n3D 打印一份\n2024 年报再核一遍"),
  ).toEqual(["10 分钟后提醒我", "3D 打印一份", "2024 年报再核一遍"]);
});

test("a preamble line is dropped", () => {
  expect(
    parseNextSteps("Here are three suggestions:\n检查一遍\n导出文件\n发给同事"),
  ).toEqual(["检查一遍", "导出文件", "发给同事"]);
});

test("group turns use settled rows only", () => {
  const rows = [
    { id: "g1", agentId: null, text: "分头查", status: "completed" },
    { id: "g2", agentId: "a", text: "我查A", status: "completed" },
    { id: "g3", agentId: "b", text: "私人草稿", status: "running" },
  ];
  expect(lastTurnOfGroup(rows)).toBeNull();
  expect(
    lastTurnOfGroup([
      ...rows.slice(0, 2),
      { ...rows[2], status: "failed" } as never,
    ])?.lastMessageId,
  ).toBe("g3");
  const mid = [
    rows[0],
    rows[2],
    { id: "g4", agentId: "c", text: "好了", status: "completed" },
  ];
  expect(lastTurnOfGroup(mid as never)?.reply).toBe("好了");
});

test("simultaneous generates share one ask", async () => {
  const { service, asked } = harness({
    ask: () => new Promise((resolve) => setTimeout(() => resolve(GOOD), 30)),
  });
  const [a, b] = await Promise.all([
    service.generate(OWNER, "channel-1", "done"),
    service.generate(OWNER, "channel-1", "done"),
  ]);
  expect(asked).toHaveLength(1);
  expect(a).toEqual(b);
});

test("the excerpt is delimited and named in the instruction", async () => {
  const { service, asked } = harness();
  await service.generate(OWNER, "channel-1", "done");
  expect(asked[0]).toContain("<conversation>");
  expect(asked[0]).toContain("<person>\n整理报告\n</person>");
  expect(NEXT_STEP_INSTRUCTION).toContain("<conversation>");
});

test("the helper aborts its call when the timeout fires", async () => {
  let aborted = false;
  const ask = createHelperModel({
    model: "m",
    resolveApiKey: async () => "key",
    environment: {},
    instruction: "x",
    purpose: "next-steps",
    maxTokens: 16,
    timeoutMs: 30,
    fetchImpl: ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      })) as unknown as typeof fetch,
  });
  await expect(ask("hi")).rejects.toThrow();
  expect(aborted).toBe(true);
});
