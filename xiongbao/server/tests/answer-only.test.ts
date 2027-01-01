/**
 * 要的只是一句答复，员工写明「这就是完整答复」和怎么查的，才算交了（`tasks/answer-only.ts`）。
 * 服务器不从话里猜答上了没有：没写明的，说得再完整也不算。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import {
  ANSWER_ASKED,
  answerHandedIn,
  withAnswerAsked,
} from "../src/tasks/answer-only";
import { NO_FILE_PHRASE } from "../src/tasks/physical-gate";

const ASK = "登录后台，查一下明天北京的天气";
const ANSWER = "结论：明天北京晴，最高 8 度，最低零下 3 度。";
const CHECKED = "自查：看了中国天气网的公开页面，日期对得上。";
const HANDED_IN = `没等到你登录，我查了公开的。\n\n${ANSWER}\n${CHECKED}`;

const asked = (content: unknown): Message[] =>
  [
    { id: "s", role: "system", content: "做成表格" },
    { id: "u0", role: "user", content: "上回那张表格呢" },
    { id: "a0", role: "assistant", content: "给过你了" },
    { id: "u", role: "user", content },
    { id: "a", role: "assistant", content: "文件我看看" },
  ] as Message[];
const says = (...deltas: string[]): BaseEvent[] =>
  [
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
    ...deltas.map((delta) => ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m",
      delta,
    })),
    { type: EventType.TEXT_MESSAGE_END, messageId: "m" },
  ] as BaseEvent[];
const uses = (toolCallName: string): BaseEvent[] =>
  [
    { type: EventType.TOOL_CALL_START, toolCallId: "c", toolCallName },
    { type: EventType.TOOL_CALL_END, toolCallId: "c" },
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "c", content: "好" },
  ] as BaseEvent[];
const ends = (finishReason?: string): BaseEvent =>
  ({
    type: EventType.RUN_FINISHED,
    ...(finishReason ? { metadata: { finishReason } } : {}),
  }) as BaseEvent;
const handed = (said: string, ask: unknown = ASK) =>
  answerHandedIn(asked(ask), [...says(said), ends("stop")]);

describe("写明了的才算", () => {
  test.each([
    ["照说的写", HANDED_IN],
    ["只有这两行", `${ANSWER}\n${CHECKED}`],
    [
      "加粗、列点、半角冒号",
      `- **结论**: 明天北京晴\n- **自查**: 看了公开页面`,
    ],
    ["标题样子", `### 结论：明天北京晴\n> 自查：看了公开页面`],
    ["结论分几行", `结论：\n1. 北京晴\n2. 最高 8 度\n\n${CHECKED}`],
    ["写在一行里", `${ANSWER}${CHECKED}`],
    ["答的就是没有", `结论：今天没有差评，5 条都是好评。\n${CHECKED}`],
    ["答的是还没到", `结论：快递还没到，明天派送。\n${CHECKED}`],
    [
      "结论是全的，只是没再核对一遍",
      `${ANSWER}\n自查：看了中国天气网，没能再找一处核对。`,
    ],
  ])("%s", (_, said) => {
    expect(handed(said)).toBe(true);
  });

  test.each([
    ["说得完整，没写明", "查到了：明天北京晴，最高 8 度，最低零下 3 度。"],
    ["没写怎么查的", ANSWER],
    ["怎么查的是空的", `${ANSWER}\n自查：`],
    ["只写了怎么查的", CHECKED],
    ["结论是空的", `结论：\n${CHECKED}`],
    ["写了结论，又说交不了", `${ANSWER}\n${CHECKED}\n别的交不了。`],
    ["写了结论，又要延期", `${ANSWER}\n${CHECKED}\n申请延到 18:00 再补。`],
    // 便宜的模型真这样写过。
    [
      "结论里写着有的查不到",
      `结论：上个月营业额 86000 元；净利润查不到，后台没给成本。\n${CHECKED}`,
    ],
    [
      "结论里写着有的给不了",
      `结论：上月营业额 86000 元（利润项没有，净赚数给不了）\n${CHECKED}`,
    ],
    ["结论是没查到", `结论：因为没登录，无法查看今天的订单。\n${CHECKED}`],
    ["没登录上", "没有登录上，天气没查到。你登录以后我再查。"],
    ["话里提到结论两个字", `还没有结论：要等你登录。\n${CHECKED}`],
    ["什么都没说", ""],
  ])("不算：%s", (_, said) => {
    expect(handed(said)).toBe(false);
  });

  test("一个字一个字送来的，照样认得出", () => {
    expect(
      answerHandedIn(asked(ASK), [...says(...HANDED_IN), ends("stop")]),
    ).toBe(true);
  });

  test("最后一次用工具以前写的不算，以后写的才算", () => {
    const events = says(HANDED_IN);
    expect(
      answerHandedIn(asked(ASK), [...events, ...uses("computer_snapshot")]),
    ).toBe(false);
    expect(
      answerHandedIn(asked(ASK), [
        ...events,
        ...uses("computer_snapshot"),
        ...says("再看一眼，没登录上。"),
      ]),
    ).toBe(false);
    expect(
      answerHandedIn(asked(ASK), [...uses("computer_snapshot"), ...events]),
    ).toBe(true);
  });

  test.each([
    ["length", false],
    ["content-filter", false],
    ["error", false],
    ["stop", true],
    ["tool-calls", true],
    [undefined, true],
  ] as const)("话是怎么停的：%s", (reason, counts) => {
    expect(answerHandedIn(asked(ASK), [...says(HANDED_IN), ends(reason)])).toBe(
      counts,
    );
  });
});

describe("要的是实物，写了也不算", () => {
  test.each([
    `${ASK}，做成表格`,
    "把这个月的订单导出成文件",
    "给新品做一个网页",
    "整理一份 ppt",
  ])("%s", (ask) => {
    expect(handed(HANDED_IN, ask)).toBe(false);
  });

  test("几段内容里的字也看", () => {
    expect(handed(HANDED_IN, [{ type: "text", text: ASK }])).toBe(true);
    expect(
      handed(HANDED_IN, [
        { type: "text", text: ASK },
        { type: "image", source: {} },
        { type: "text", text: "做成表格" },
      ]),
    ).toBe(false);
  });

  test("只是从文件里读的，写明没有文件产物就算", () => {
    const ask = "看看合同文件里写的是几号到期";
    expect(handed(HANDED_IN, ask)).toBe(false);
    expect(
      handed(`结论：3 月 1 日到期。${NO_FILE_PHRASE}。\n${CHECKED}`, ask),
    ).toBe(true);
    expect(handed(HANDED_IN, `${ask}，只读，不要改`)).toBe(true);
  });
});

test("告诉员工的话加在说明里，原来的说明和对话都不动；用不上了就拿掉", () => {
  type Input = Parameters<typeof withAnswerAsked>[0];
  const zone = { description: "时区", value: "Asia/Shanghai" };
  const input = { messages: asked(ASK), context: [zone] } as unknown as Input;
  const told = withAnswerAsked(input, true);
  expect(told.messages).toBe(input.messages);
  const asks = { description: "接着做", value: ANSWER_ASKED };
  expect(told.context).toEqual([zone, asks]);
  expect(input.context).toHaveLength(1);
  // 又停下来等本人，再接着做：只说一遍，他来了就不说。
  expect(withAnswerAsked(told, true).context).toEqual([zone, asks]);
  expect(withAnswerAsked(told, false).context).toEqual([zone]);
  expect(withAnswerAsked(input, false)).toBe(input);
  expect(
    withAnswerAsked({ messages: [] } as unknown as Input, true).context,
  ).toEqual([asks]);
  // 认的就是这两个开头。
  expect(ANSWER_ASKED).toContain("「结论：」开头");
  expect(ANSWER_ASKED).toContain("「自查：」开头");
});
