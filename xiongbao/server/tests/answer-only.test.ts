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

/** 看得明白只是在问的。 */
const ASKING = `
登录后台，查一下上周有几单，告诉我
登录后台，查一下明天北京的天气
看看后台昨天的营业额是多少，和前天比多了还是少了
登录网站，看看这个商品还有没有货，多少钱
打开官网页面，查一下客服电话
额度几月份到期？他意图是什么？
Log in and tell me how many orders we had last week
What is the exchange rate today?
查一下今天的金价，告诉我多少钱一克
看看这个商品有没有货，多少钱
登录店铺后台，查询昨日订单数量和销售额，并向用户汇报。
每天早上9点登录后台，看一下昨天有几单退款
你好，麻烦你登录淘宝看看我的快递到哪了，谢谢
打开 https://shop.example.test/login ，看看今天有多少订单
登录后台看看发货了没有
今天几点关门？
查一下截至昨天的订单数
帮我看看京东上这款手机现在多少钱
登录后台，看看还有多少余额
查一下北京、上海明天的天气
Log in to the store and check how many items are in stock.
登录后台，看看付款了没有
登录后台看看今天卖了多少
今天有没有差评？
登录拼多多后台，看看昨天的访客数是多少
查一下我的快递到哪了
帮我查一下明天去上海的高铁最早几点
登录后台，看看谁还没付款
登录网银，查一下余额
看看公司群里今天说了什么
登录后台，查一下库存还剩多少件，哪几款快没货了
打开美团后台，看看评分有没有掉
登录考勤系统，看看我这个月迟到了几次
查一下这个网站的客服电话是多少
What time does the store close today?
Check how many unread emails I have
登录后台，告诉我昨天的转化率
昨天的销售额是多少？和前天比怎么样？
查一下 iPhone 现在的价格
登录后台，看看广告还有多少预算，够用几天`;
/** 要一样东西、要动手的；答应一声、没说清是什么的也在内。 */
const WANTING = `
登录京东，把上个月的发票发我
登录后台，截个屏发我
登录后台录个屏发我
登录网银，把这个月的对账单发我
登录OA，把和华联的合同发我
登录系统，给客户出个报价单
登录后台，把上周的订单明细发我
Log in and send me last month's invoice
Log in and put last week's orders in Google Docs
Log in and send me the PDFs
把合同扫描件发我
给我个模板
出个方案给我
把logo发我
拍个照给我
我要一个网页
给我一个网页
出一个网页
把网页发我
上线一个程序
帮我开发一个小程序
登录后台，点一下续费按钮，看看多少钱
看看库存，不够就补货
登录后台续费
登录后台导出订单
登录后台查一下订单，整理一下
登录后台，把上周的订单导出成 Excel 发我
做一张海报
写一份上周的销售报告
登录后台，查一下昨天的订单，做成表格
登录后台，看看差评，回复一下
登录后台，下载上月账单
我需要上周的订单表
登录后台，上周的订单导出来
上周的订单，登录后台拉一下
登录后台，帮我打印上周的订单
登录后台，给客户退款，看看成功没有
登录后台打开订单页，截图
要PDF版的
登录后台，查上周的订单，存到桌面
can you log in and export the orders?
Log in, get the orders into a spreadsheet
登录后台，改一下价格，看看有没有生效
可以
需要
好的
要
继续
登录后台，看看上个月的工资单
登录后台看看上周的订单，给我拉个清单
登录后台，看看有没有差评，有的话回一下
登录网站查一下价格，帮我下单
登录后台查一下库存，没有就下架
登录后台看一下今天的订单，都发货
登录后台，看看谁没付款，催一下
登录后台，查一下谁没付款，发个短信
登录邮箱，看看有没有新邮件，都回了
登录后台，看看哪些过期了，都删了
登录后台，看看哪些过期了并删掉
登录后台，查询订单并导出
登录后台，查询订单并生成日报
登录后台，看看哪款卖得好，多进点货
登录后台，看看有没有退款申请，都同意了
登录后台，看看有没有退款申请，同意一下
登录后台看看有没有退款申请，有就通过
登录后台看看能不能改价，能的话改成199
登录 12306，看看明天去上海的票，买一张最早的
登录美团，看看哪家近，订个位
登录后台，查一下昨天的销售额，记到本子里
登录后台，查一下昨天的销售额，更新到看板
登录后台，查一下昨天的销售额，同步到飞书
登录后台，查一下昨天的销售额，群里说一声
登录后台，查一下昨天的销售额，告诉小李
登录后台，查一下昨天的销售额，画个趋势
登录后台，查一下昨天的销售额，列一下
登录后台查一下怎么开发票，开一张
登录后台，看看还剩几张券，领了
登录后台，看一下首页，截下来
登录后台，看一下首页，拷一份
登录后台，看一下这个商品的主图，抠出来
登录后台，看看文案，改写一版
登录后台，看看评论，翻译成英文
登录后台，看看数据，分析一下，出结论
can you check the orders and cancel the late ones?
check the inbox and answer everyone
check stock, restock if low
登录后台，看看昨天的数据，弄得漂亮点
登录后台，看看昨天的数据，帮我填到系统里
查一下昨天的订单数，顺便把价格调一下
查一下昨天的订单数顺手调一下价格
看看续费按钮在哪，点了它
看看续费按钮在哪并点一下
登录后台看一下续费多少钱，续上
登录后台看看续费多少钱，合适就续
查一下快递到哪了，催他们快点
看看明天的会几点，帮我请假
看看明天的会几点，改到后天
登录后台，把上周的订单做成表格给我，后台只读，不要改动
看看后台上周有几单，只读，结果发我一个表格
看看合同文件里写的是几号到期，只读，不要改
给新品做一个网页
上周的订单，给我来份明细
Log in and export last week's orders to a spreadsheet`;
const linesOf = (text: string) => text.trim().split("\n");

describe("要的不只是一句答复，写了也不算", () => {
  test("从头到尾只是在问的才算，到点交代的也一样", () => {
    for (const ask of linesOf(ASKING))
      for (const content of [ask, frameFiring(ask)])
        expect([content, after(["user", content])]).toEqual([content, true]);
  });

  test("别的一律不算", () => {
    for (const ask of linesOf(WANTING))
      for (const content of [ask, frameFiring(ask)])
        expect([content, after(["user", content])]).toEqual([content, false]);
  });

  test("流程的一步带着整件活的那一行、前面步骤的产出：都只是在问才算", () => {
    const step = (rest: string) =>
      `这是组里一次流程派给你的一个步骤，不是定时例行。做完这一步，直接说结果。\n\n${ASK}\n\n${rest}`;
    for (const [rest, counts] of [
      [`任务：${ASK}`, true],
      ["任务：给客户做一份出行方案", false],
      [`任务：${ASK}\n\n前面步骤的产出：\n1. 报价单做好了`, false],
    ] as const)
      expect([rest, after(["user", step(rest)])]).toEqual([rest, counts]);
  });

  test("自动任务、流程的一步：去掉前后的说明再看", () => {
    for (const before of [
      "自动任务「每日巡店」已触发，请按以下要求执行：\n\n",
      "这是组里一次流程派给你的一个步骤，不是定时例行。做完这一步，直接说结果。\n\n",
    ])
      for (const [ask, counts] of [
        [ASK, true],
        ["登录后台，把昨天的订单导出来", false],
      ] as const)
        expect(
          after(
            ["user", "把上周的订单做成表格"],
            ["assistant", "放好了。"],
            ["user", before + ask],
          ),
        ).toBe(counts);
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
      "一共三张单。需要我把明细导出来发给你吗？",
      "三张单。要我整理好发你吗？",
    ])
      for (const then of ["需要", "整理一下发我", "麻烦你了", "多久能好？"])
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
            { id: "u2", role: "user", content: "昨天呢？" },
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

  test("前面那一段压缩成了摘要，看不见他说过什么：不算，到点交代的除外", () => {
    const summed = (ask: string) =>
      answerHandedIn(
        {
          messages: asked(ask),
          context: [
            { description: COMPACTION_SUMMARY_CONTEXT, value: "聊过天气。" },
          ],
        },
        [...says(HANDED_IN), ends("stop")],
      );
    expect(summed(ASK)).toBe(false);
    expect(summed(frameFiring(ASK))).toBe(true);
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
      ...["\n", " \n", "，有问题", "麻烦你", "继续", "还需要", " ", "呀"],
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
    expect(handedOver(`@小王 ${ASK}，告诉我`, "其余的你们看。")).toBe(true);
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
    expect(after(["user", [text(ASK), image]])).toBe(false);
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
