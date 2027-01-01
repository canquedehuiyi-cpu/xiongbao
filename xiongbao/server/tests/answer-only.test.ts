/**
 * 要的只是一句答复，员工在最后一行写死「每一问都答全了……」，才算交了（`tasks/answer-only.ts`）。
 * 服务器不从话里猜答上了没有：没写的，说得再完整也不算。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { groupFraming, groupTurnMessage } from "../src/channels/group";
import { handedOn } from "../src/channels/group-transcript";
import {
  ANSWER_ASKED,
  ANSWERED_IN_FULL,
  answerHandedIn,
  withAnswerAsked,
} from "../src/tasks/answer-only";

const ASK = "登录后台，查一下明天北京的天气";
const ANSWER = "没等到你登录，我查了公开的：明天北京晴，最高 8 度。";
const CHECKED = "自查：看了中国天气网的公开页面，日期对得上。";
const HANDED_IN = `${ANSWER}\n\n${CHECKED}\n${ANSWERED_IN_FULL}`;

/** 上一件活要过表格，说完了；这一件是 `content`。 */
const asked = (...contents: unknown[]): Message[] =>
  [
    { id: "s", role: "system", content: "做成表格" },
    { id: "u0", role: "user", content: "上回那张表格呢" },
    { id: "a0", role: "assistant", content: "给过你了。" },
    ...contents.flatMap((content, at) => [
      { id: `u${at + 1}`, role: "user", content },
      { id: `a${at + 1}`, role: "assistant", content: "用哪一版的文件？" },
    ]),
  ] as Message[];
let messages = 0;
const says = (...deltas: string[]): BaseEvent[] => {
  messages += 1;
  const messageId = `m${messages}`;
  return [
    { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
    ...deltas.map((delta) => ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta,
    })),
    { type: EventType.TEXT_MESSAGE_END, messageId },
  ] as BaseEvent[];
};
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
const handed = (said: string, ...asks: unknown[]) =>
  answerHandedIn(asked(...(asks.length > 0 ? asks : [ASK])), [
    ...says(said),
    ends("stop"),
  ]);
const without = (text: string, part: string) => text.replace(part, "");

describe("写死了才算", () => {
  test.each([
    ["照说的写", HANDED_IN],
    [
      "少了句号、加了粗",
      `${ANSWER}\n**${CHECKED}**\n**${ANSWERED_IN_FULL.slice(0, -1)}**\n`,
    ],
    ["列着写怎么查的", `${ANSWER}\n- 自查: 看了公开页面\n${ANSWERED_IN_FULL}`],
    ["答的就是没有", `今天没有差评。\n${CHECKED}\n${ANSWERED_IN_FULL}`],
    ["答的是还没到", `快递还没到，明天派送。\n${CHECKED}\n${ANSWERED_IN_FULL}`],
    [
      "没能再找一处核对，不碍事",
      `${ANSWER}\n自查：只看了这一处，没能再核对一遍。\n${ANSWERED_IN_FULL}`,
    ],
  ])("%s", (_, said) => {
    expect(handed(said)).toBe(true);
  });

  test.each([
    ["说得完整，没写那一句", without(HANDED_IN, ANSWERED_IN_FULL)],
    ["没写怎么查的", without(HANDED_IN, CHECKED)],
    ["怎么查的是空的", `${ANSWER}\n自查：\n${ANSWERED_IN_FULL}`],
    ["结论是没做完", `结论：未完成，订单要你登录以后再查。\n${CHECKED}`],
    [
      "只答了一半",
      `结论：明天北京晴；今天的订单数未查到（后台未登录）。\n${CHECKED}`,
    ],
    [
      "写了以后又说还缺一样",
      `${HANDED_IN}\n今天有几单没有查：后台要你登录才看得到，这一项还缺着。`,
    ],
    [
      "换了个说法",
      `${ANSWER}\n${CHECKED}\n每一问都答全了，没有需要你动手的，只差一个文件。`,
    ],
    ["夹在一句话里", `${ANSWER}\n${CHECKED}\n还不能说${ANSWERED_IN_FULL}`],
    [
      "引来的别人的话",
      `这件事没有办成。昨天的报告是这样写的：\n> ${CHECKED}\n> ${ANSWERED_IN_FULL}`,
    ],
    [
      "代码块里的样子",
      `这件事没有办成。答全了才这样写：\n\`\`\`\n${CHECKED}\n${ANSWERED_IN_FULL}\n\`\`\``,
    ],
    ["没登录上", "没有登录上，天气没查到。你登录以后我再查。"],
    ["什么都没说", ""],
  ])("不算：%s", (_, said) => {
    expect(handed(said)).toBe(false);
  });

  test("一个字一个字送来的，照样认得出", () => {
    expect(
      answerHandedIn(asked(ASK), [...says(...HANDED_IN), ends("stop")]),
    ).toBe(true);
  });

  test("只看最后一段话：后来又用了工具、又改了口的，不算", () => {
    const first = says(HANDED_IN);
    const look = uses("computer_snapshot");
    const count = (...events: BaseEvent[]) =>
      answerHandedIn(asked(ASK), events);
    expect(count(...first, ...look)).toBe(false);
    expect(count(...first, ...look, ...says("再看一眼，没登录上。"))).toBe(
      false,
    );
    expect(count(...first, ...says("订单数这一项我没有查，缺这个数。"))).toBe(
      false,
    );
    expect(count(...look, ...first)).toBe(true);
    expect(count(...says("我先看看。"), ...says(HANDED_IN))).toBe(true);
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

  test("先交代要表格，又答了员工问的一句：还是要表格", () => {
    expect(handed(HANDED_IN, `${ASK}，做成表格`, "第二版")).toBe(false);
    expect(handed(HANDED_IN, ASK, "第二版")).toBe(true);
  });

  test("前面一句写明只读，后面又要表格：还是要表格", () => {
    expect(handed(HANDED_IN, `${ASK}，只读，不要改`, "再做成表格")).toBe(false);
  });

  test("前面写明只读，后面只说是哪一张：不是要表格", () => {
    expect(
      handed(
        HANDED_IN,
        "看看订单表格，上周有几单，只读，不要改",
        "共享盘里 2026 年的订单表格",
      ),
    ).toBe(true);
  });

  test("要过表格，员工说了打算怎么做，他短短地答应：还是要表格", () => {
    for (const plan of [
      "我先登录后台把订单导出来，再整理。",
      "需要的话，我现在登录后台去导出，可以吗？",
      "后台有问题，要你先登录一下，现在登录可以吗？",
    ])
      for (const words of ["可以。", "好", "行，做吧", "就这么办", "ok"])
        expect(
          answerHandedIn(
            [
              { id: "u1", role: "user", content: "把上周的订单做成表格" },
              { id: "a1", role: "assistant", content: plan },
              { id: "u2", role: "user", content: words },
            ] as Message[],
            [...says(HANDED_IN), ends("stop")],
          ),
        ).toBe(false);
  });

  test("上一件要过表格，说完了客气了一句：再交代的是新的一件，要的不是表格", () => {
    const told = (closing: string) =>
      answerHandedIn(
        [
          { id: "u1", role: "user", content: "把上周的订单做成表格" },
          { id: "a1", role: "assistant", content: closing },
          { id: "u2", role: "user", content: ASK },
        ] as Message[],
        [...says(HANDED_IN), ends("stop")],
      );
    expect(told("表格放在工作区里了。还需要别的吗？")).toBe(true);
    expect(told("表格放在工作区里了，有问题告诉我。")).toBe(true);
    expect(told("表格按天还是按周？")).toBe(false);
  });

  test("群组里：别人说的、开头的说明不算他要的；他自己说的算", () => {
    const inGroup = (said: string) =>
      answerHandedIn(
        [
          groupTurnMessage(
            "group-user:1",
            `${groupFraming("小王", ["小李"])}\n\n${said}`,
            [{ id: "g1", agentId: null, text: "小李把订单做成表格" }],
          ),
        ],
        [...says(HANDED_IN), ends("stop")],
      );
    expect(inGroup(`@小王 ${ASK}`)).toBe(true);
    expect(inGroup(`@小王 ${ASK}，做成表格`)).toBe(false);
    expect(inGroup("@文档助手 上周有几单？说个数就行")).toBe(true);
    // 答员工问的：问的那一句不算他要的，他答应了才算。
    const answers = (said: string) =>
      inGroup(`In response to your question: 要做成表格吗？\n\n${said}`);
    expect(answers("不用，说个数就行")).toBe(true);
    expect(answers("要")).toBe(false);
    // 别的员工转过来的：只看叫它做的那一段。
    const handed = (said: string) =>
      inGroup(
        handedOn("小李", said, "我那份表格已经做好了。\n\n其余的你们看。"),
      );
    expect(handed(`@小王 ${ASK}，告诉大家`)).toBe(true);
    expect(handed(`@小王 ${ASK}，\n\n做成表格`)).toBe(false);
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

  test("写明只读的，提到文件也算", () => {
    const ask = "看看合同文件里写的是几号到期";
    expect(handed(HANDED_IN, ask)).toBe(false);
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
  // 认的就是这两样。
  expect(ANSWER_ASKED).toContain("「自查：」开头");
  expect(ANSWER_ASKED).toContain(`「${ANSWERED_IN_FULL}」`);
});
