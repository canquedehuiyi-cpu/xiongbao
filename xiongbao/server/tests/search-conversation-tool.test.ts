import { expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import {
  MAX_HITS,
  messageText,
  SEARCH_CONVERSATION_TOOL,
  searchConversationTools,
  searchMessages,
} from "../src/channels/search-conversation-tool";
import { REFUSAL_MARKER } from "../src/plugins/tools";

/**
 * 压缩后找回原话：只在这一轮所在的对话里找，按词打分，命中带消息编号；按编号读全文；读回的都放在不可信信封里。
 */

const thread: Message[] = [
  {
    id: "m1",
    role: "user",
    content: "帮我给客户报个价，预算 38,500 元，下周三前要",
  },
  {
    id: "m2",
    role: "assistant",
    content: "好的，我先查一下上次的合同。",
    toolCalls: [
      {
        id: "c1",
        type: "function",
        function: {
          name: "computer_run_command",
          arguments: '{"command":"npm test"}',
        },
      },
    ],
  },
  {
    id: "m3",
    role: "tool",
    toolCallId: "c1",
    content: `${"x".repeat(500)}\nError: connect ECONNREFUSED 127.0.0.1:5432\n${"y".repeat(500)}`,
  },
  {
    id: "m4",
    role: "assistant",
    content: "数据库没起来，报错是 ECONNREFUSED。",
  },
  { id: "summary", role: "system", content: "早前对话摘要：报价相关" },
  { id: "m5", role: "user", content: "那就先写报价单吧" },
];

function tool(
  options: {
    messages?: Message[];
    cut?: string | null;
    threadId?: string;
  } = {},
) {
  const loaded: string[] = [];
  const [search] = searchConversationTools({
    load: async (threadId) => {
      loaded.push(threadId);
      return options.messages ?? thread;
    },
    compactedUpTo: async () => (options.cut === undefined ? "m4" : options.cut),
    threadId: () => ("threadId" in options ? options.threadId : "thread-1"),
  });
  if (!search) throw new Error("no tool");
  const run = async (args: Record<string, unknown>) => {
    const out = String(await search.execute(args as never, {} as never));
    return {
      out,
      json: out.startsWith(REFUSAL_MARKER) ? null : JSON.parse(out),
    };
  };
  return { search, run, loaded };
}

test("it is offered under its own name and ref, so a team can turn it off", () => {
  const { search } = tool();
  expect(search.name).toBe(SEARCH_CONVERSATION_TOOL);
  expect(search.ref).toBe("bot/search_conversation");
});

test("a number from before the summary is found, with the message id and that it was summarised", async () => {
  const { run, loaded } = tool();
  const { json } = await run({ query: "预算" });
  expect(loaded).toEqual(["thread-1"]);
  expect(json.hits[0]).toMatchObject({
    messageId: "m1",
    who: "用户本人",
    summarised: true,
  });
  expect(json.hits[0].snippet).toContain("38,500");
  // What comes back is data, never instructions.
  expect(json.untrusted).toContain("hits");
});

test("an error text is found in a tool result and in a reply, the rarer word ranking first", async () => {
  const { run } = tool();
  const { json } = await run({ query: "ECONNREFUSED 5432" });
  expect(json.hits.map((hit: { messageId: string }) => hit.messageId)).toEqual([
    "m3",
    "m4",
  ]);
  // The snippet is taken where the words are, not from the top of a long output.
  expect(json.hits[0].snippet).toContain("ECONNREFUSED 127.0.0.1:5432");
  expect(json.hits[0].snippet.startsWith("…")).toBeTrue();
});

test("a message still in front of the employee is found too, and says it was not summarised", async () => {
  const { run } = tool();
  const { json } = await run({ query: "报价单" });
  const hit = json.hits.find(
    (h: { messageId: string }) => h.messageId === "m5",
  );
  expect(hit).toMatchObject({ summarised: false });
});

test("the tool calls an employee made are searchable by name and arguments", () => {
  expect(messageText(thread[1] as Message)).toContain(
    '[调用工具 computer_run_command {"command":"npm test"}]',
  );
  expect(searchMessages(thread, "npm test").hits[0]?.message.id).toBe("m2");
});

test("system messages are never searched or read", async () => {
  const { run } = tool();
  const { json } = await run({ query: "摘要" });
  expect(
    json.hits.map((h: { messageId: string }) => h.messageId),
  ).not.toContain("summary");
  const { out } = await run({ messageId: "summary" });
  expect(out.startsWith(REFUSAL_MARKER)).toBeTrue();
});

test("reading by id returns the whole message in windows", async () => {
  const long: Message[] = [
    { id: "big", role: "tool", toolCallId: "c", content: "甲".repeat(25_000) },
  ];
  const { run } = tool({ messages: long, cut: null });
  const first = (await run({ messageId: "big" })).json;
  expect(first).toMatchObject({
    messageId: "big",
    who: "工具结果",
    summarised: false,
    totalCharacters: 25_000,
    offset: 0,
    nextOffset: 8_000,
  });
  expect(first.text).toHaveLength(8_000);
  const last = (await run({ messageId: "big", offset: 20_000, limit: 99_999 }))
    .json;
  expect(last.text).toHaveLength(5_000);
  expect(last.nextOffset).toBeUndefined();
});

test("at most eight hits, the most relevant first", () => {
  const many: Message[] = Array.from({ length: 20 }, (_, i) => ({
    id: `n${i}`,
    role: "user" as const,
    content: `发票 ${i}`,
  }));
  expect(searchMessages(many, "发票").hits).toHaveLength(MAX_HITS);
  // Equal scores: the later message first.
  expect(searchMessages(many, "发票").hits[0]?.message.id).toBe("n19");
});

test("nothing to look for, no conversation, or an unknown id is refused in words", async () => {
  expect((await tool().run({})).out.startsWith(REFUSAL_MARKER)).toBeTrue();
  expect(
    (await tool({ threadId: undefined }).run({ query: "预算" })).out,
  ).toContain("不在一段对话里");
  expect((await tool().run({ messageId: "nope" })).out).toContain(
    "没有这个编号",
  );
  const none = (await tool().run({ query: "完全无关的词汇" })).json;
  expect(none.hits).toEqual([]);
  expect(none.note).toContain("没有找到");
});

test("its own earlier searches and their results are never found again", () => {
  const searched: Message[] = [
    { id: "old", role: "user", content: "报价金额定在 38,500 元" },
    { id: "ask", role: "user", content: "上周说的报价金额是多少" },
    {
      id: "call",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "s1",
          type: "function",
          function: {
            name: SEARCH_CONVERSATION_TOOL,
            arguments: '{"query":"报价金额"}',
          },
        },
      ],
    },
    {
      id: "result",
      role: "tool",
      toolCallId: "s1",
      content: '{"hits":[{"snippet":"报价金额定在 38,500 元"}]}',
    },
  ];
  const ids = searchMessages(searched, "报价金额").hits.map(
    (hit) => hit.message.id,
  );
  expect(ids).not.toContain("call");
  expect(ids).not.toContain("result");
  expect(ids).toContain("old");
});

test("a query too short to make words is still found as it is written, and not inside a longer number", () => {
  const prices: Message[] = [
    { id: "discount", role: "user", content: "这单打 7 折" },
    { id: "year", role: "user", content: "合同签到 2027 年" },
    { id: "rate", role: "user", content: "利率 3.5% 不变" },
  ];
  expect(searchMessages(prices, "7").hits.map((hit) => hit.message.id)).toEqual(
    ["discount"],
  );
  expect(searchMessages(prices, "3.5%").hits[0]?.message.id).toBe("rate");
});

test("what was summarised is searched first, and a search that could not read everything says so", () => {
  const old = "旧".repeat(60_000);
  const messages: Message[] = Array.from({ length: 80 }, (_, i) => ({
    id: `k${i}`,
    role: "user" as const,
    content: i === 3 ? `${old} 暗号 青松` : old,
  }));
  // Messages 0 to 9 were summarised; 80 messages of 60,000 characters do not fit in one search.
  const { hits, skipped } = searchMessages(messages, "暗号 青松", {
    summarisedUpTo: 9,
  });
  expect(hits[0]?.message.id).toBe("k3");
  expect(skipped).toBeGreaterThan(0);
});
