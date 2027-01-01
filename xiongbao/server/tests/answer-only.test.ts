/**
 * 要的只是一句答复，员工在最后一行写死「每一问都答全了……」，才算交了（`tasks/answer-only.ts`）。
 * 服务器不从话里猜答上了没有：没写的，说得再完整也不算。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { frameFiring } from "@xiongbao/shared/routine-firing";
import { wakeUpInstruction } from "../src/agents/wake-up";
import { groupFraming, groupTurnMessage } from "../src/channels/group";
import { handedOn } from "../src/channels/group-transcript";
import {
  ANSWER_ASKED,
  ANSWERED_IN_FULL,
  answerHandedIn,
  withAnswerAsked,
} from "../src/tasks/answer-only";
import { whereWorkBegan } from "../src/tasks/work-began";
import { COMPACTION_SUMMARY_CONTEXT } from "../src/threads/context-usage";

const ASK = "登录后台，查一下明天北京的天气";
const ANSWER = "没等到你登录，我查了公开的：明天北京晴，最高 8 度。";
const CHECKED = "自查：看了中国天气网的公开页面，日期对得上。";
const HANDED_IN = `${ANSWER}\n\n${CHECKED}\n${ANSWERED_IN_FULL}`;

/** 本人说过 `contents` 这几句，员工每回反问一句。 */
const asked = (...contents: unknown[]): Message[] =>
  [
    { id: "s", role: "system", content: "做成表格" },
    { id: "u0", role: "user", content: "你好" },
    { id: "a0", role: "assistant", content: "你好，有什么要查的？" },
    ...contents.flatMap((content, at) => [
      { id: `u${at + 1}`, role: "user", content },
      { id: `a${at + 1}`, role: "assistant", content: "用哪一版？" },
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
const handed = (said: string) =>
  answerHandedIn({ messages: asked(ASK) }, [...says(said), ends("stop")]);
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
      answerHandedIn({ messages: asked(ASK) }, [
        ...says(...HANDED_IN),
        ends("stop"),
      ]),
    ).toBe(true);
  });

  test("只看最后一段话：后来又用了工具、又改了口的，不算", () => {
    const first = says(HANDED_IN);
    const look = uses("computer_snapshot");
    const count = (...events: BaseEvent[]) =>
      answerHandedIn({ messages: asked(ASK) }, events);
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
    expect(
      answerHandedIn({ messages: asked(ASK) }, [
        ...says(HANDED_IN),
        ends(reason),
      ]),
    ).toBe(counts);
  });
});

/** 说过这几句以后，员工把答复交了。 */
const after = (...turns: [Message["role"], unknown][]) =>
  answerHandedIn(
    {
      messages: turns.map(([role, content], at) => ({
        id: `t${at}`,
        role,
        content,
      })) as Message[],
    },
    [...says(HANDED_IN), ends("stop")],
  );

describe("要的是一样东西，写了也不算", () => {
  test.each([
    "登录后台，查一下上周有几单，告诉我",
    "看看后台昨天的营业额是多少，和前天比多了还是少了",
    "登录网站，看看这个商品还有没有货，多少钱",
    "打开官网页面，查一下客服电话",
    "额度几月份到期？他意图是什么？",
    "Log in and tell me how many orders we had last week",
  ])("只是问一句：%s", (ask) => {
    expect([ask, after(["user", ask])]).toEqual([ask, true]);
  });

  test.each([
    ...[`${ASK}，做成表格`, "把这个月的订单导出成文件", "给新品做一个网页"],
    ...["整理一份 ppt", "登录后台，把上周的订单导出成 Excel 发我"],
    ...["把上周的订单导出 CSV", "写一份上周的销售报告，要 PDF"],
    ...["给上周的订单做个表", "把上周的订单整理成一张表发我", "做成报表"],
    ...["把首页截图发我", "做一张海报", "上周的订单，给我来份明细"],
    "Log in and export last week's orders to a spreadsheet",
    // 说了只读，说的也可能是后台。
    "登录后台，把上周的订单做成表格给我，后台只读，不要改动",
    "看看后台上周有几单，只读，结果发我一个表格",
    // 说的是看哪一份，也当要。
    "看看合同文件里写的是几号到期，只读，不要改",
  ])("%s", (ask) => {
    expect([ask, after(["user", ask])]).toEqual([ask, false]);
  });

  test("要过一次，后面说什么都还当要：可能还是那一张", () => {
    for (const said of [
      ...["后台登录不上，表格先停在这里。", "表格放在工作区里了。"],
      ...["要先给你看看样子吗？", "需要的话，我现在登录后台去导出，可以吗？"],
    ])
      for (const then of [
        ...["可以。", "就这么办", "不用，直接做吧", "我登录好了，你再看看"],
        ...["为什么少了两单？补上", "把退款的也统计进去", "什么时候能给我？"],
        ...["上周有几单？", ASK],
      ])
        expect([
          then,
          after(
            ["user", "把上周的订单做成表格"],
            ["assistant", said],
            ["user", then],
          ),
        ]).toEqual([then, false]);
  });

  test("中间岔开说了别的，员工又接着做原来那件：还当要", () => {
    for (const then of [
      "继续做刚才那个",
      frameFiring(
        wakeUpInstruction({
          scheduledAt: "2027-01-01T00:00:00.000Z",
          reason: "再登录后台试一次",
        } as Parameters<typeof wakeUpInstruction>[0]),
      ),
      frameFiring("把上次没做完的做完"),
    ])
      expect(
        after(
          ["user", "把上周的订单做成表格"],
          ["assistant", "后台登录不上，我明早再试。"],
          ["user", "今天天气怎么样？"],
          ["assistant", "晴。"],
          ["user", then],
        ),
      ).toBe(false);
  });

  test("员工提过要不要做的，他怎么答都当要；还没问到他的不算", () => {
    for (const offer of [
      "一共三张单。需要我整理成表格发给你吗？",
      "一共三张单。需要的话，我可以整理成 Excel 发给你。",
      "一共三张单。我也可以做个网页。",
    ])
      for (const then of ["需要", "整理一下发我", "麻烦你了", "不用"])
        expect(
          after(["user", "上周有几单？"], ["assistant", offer], ["user", then]),
        ).toBe(false);
    expect(
      after(
        ["user", "上周有几单？"],
        ["assistant", "一共三张单，在官网页面上看到的。"],
        ["user", "昨天呢？"],
        ["assistant", "我先打开后台的订单表看看。"],
      ),
    ).toBe(true);
  });

  test("用工具问的、接活时写下的也看，看电脑的不看", () => {
    const used = (name: string, args: object) =>
      answerHandedIn(
        {
          messages: [
            { id: "u1", role: "user", content: "上周有几单？" },
            {
              id: "a1",
              role: "assistant",
              toolCalls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
            { id: "r1", role: "tool", toolCallId: "c1", content: "好" },
            { id: "a2", role: "assistant", content: "等你定。" },
            { id: "u2", role: "user", content: "要" },
          ] as Message[],
        },
        [...says(HANDED_IN), ends("stop")],
      );
    expect(used("ask_person", { question: "要不要做成表格？" })).toBe(false);
    expect(used("ask_person", { question: "看哪一天的？" })).toBe(true);
    expect(used("computer_navigate", { url: "https://a.test/report" })).toBe(
      true,
    );
  });

  test("前面那一段压缩成了摘要：摘要里提过的也当要", () => {
    const summed = (value: string) =>
      answerHandedIn(
        {
          messages: asked(ASK),
          context: [{ description: COMPACTION_SUMMARY_CONTEXT, value }],
        },
        [...says(HANDED_IN), ends("stop")],
      );
    expect(summed("本人要上周订单的表格，还没做完。")).toBe(false);
    expect(summed("聊过天气。")).toBe(true);
  });

  test("到点交代的每次都把话说全：只看它自己，不看对话里以前的", () => {
    const fires = (instruction: string) =>
      after(
        ["user", "把上周的订单做成表格"],
        ["assistant", "放在工作区里了。"],
        ["user", frameFiring(instruction)],
        ["assistant", "我先登录后台。"],
      );
    expect(fires("登录后台，查一下昨天有几单，告诉我")).toBe(true);
    expect(fires("登录后台，把昨天的订单导出来")).toBe(false);
    expect(fires("照老样子，把昨天的也发我")).toBe(false);
  });

  test("写得很长的交代、回复也看得快：一直占着，别人的活都得等", () => {
    const long = [
      ...["\n", " \n", "，有问题", "麻烦你", "继续", "还需要", "表示"],
    ].map((piece) => piece.repeat(20_000));
    const started = performance.now();
    for (const words of long) {
      after(["user", words], ["assistant", words], ["user", "上周有几单？"]);
      whereWorkBegan([
        { id: "u", role: "user", content: "上周有几单？" },
        { id: "a", role: "assistant", content: words },
        { id: "u2", role: "user", content: `${words}查一下` },
      ]);
      handed(`${ANSWER}\n${"。".repeat(200_000)}x`);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("群组里：开头的说明和它自己的名字不算，群聊里谁提过都算", () => {
    const inGroup = (said: string, row = "大家好", self = "小王") =>
      answerHandedIn(
        {
          messages: [
            groupTurnMessage(
              "group-user:1",
              `${groupFraming(self, ["小李"])}\n\n${said}`,
              [{ id: "g1", agentId: null, text: row }],
            ),
          ],
        },
        [...says(HANDED_IN), ends("stop")],
      );
    expect(inGroup(`@小王 ${ASK}`)).toBe(true);
    expect(inGroup("@文档助手，上周有几单？", "大家好", "文档助手")).toBe(true);
    expect(inGroup(`@小王 ${ASK}，做成表格`)).toBe(false);
    expect(inGroup("@小王把上周的订单做成表格")).toBe(false);
    // 原来是叫别的员工做的。
    const table = "@小李 登录后台，把上周的订单做成表格";
    expect(inGroup("@小王 你来做吧", table)).toBe(false);
    // 别的员工转过来的，前后几段都看。
    const handedOver = (said: string, rest: string) =>
      inGroup(handedOn("小李", said, rest));
    expect(handedOver(`@小王 ${ASK}，告诉大家`, "其余的你们看。")).toBe(true);
    expect(
      handedOver(
        "@小王 你登录后台把剩下的做完",
        "上周的订单要做成表格，我做了一半。",
      ),
    ).toBe(false);
  });

  test("几段内容里的字也看，附了东西的也当要", () => {
    const image = { type: "image", source: {} };
    const text = (words: string) => ({ type: "text", text: words });
    expect(after(["user", [text(ASK)]])).toBe(true);
    expect(after(["user", [text(ASK), text("做成表格")]])).toBe(false);
    expect(after(["user", [text("照这样改好"), image]])).toBe(false);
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
