/**
 * 本人没来，员工只说了一段话：交代的本来就是要一个答复、也完整说出来了，才算有成果（`tasks/answer-only.ts`）。看不准的
 * 都不算，照旧按实际结果记没做完。
 */
import { expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { frameFiring } from "@xiongbao/shared/routine-firing";
import { automationInstruction } from "../src/automations/waker-executor";
import { stepInstruction } from "../src/pipeline/store";
import {
  answersInFull,
  askOf,
  cutShort,
  lastWordsOf,
} from "../src/tasks/answer-only";

const ASK = "查一下明天北京的天气";
const ANSWER = "查到了：公开网页上写着，明天北京晴，最高 8 度，最低零下 3 度。";

/** 说的正是交代的那件事，又有数目：不该算的，就只因为交代里还有别的。 */
const answering = (ask: string) =>
  `关于「${ask.replace(/[，,。？?\n]|有没有|log in/gi, "")}」：一共 12 项，最高 8 元，周五 9 点。`;

test.each([
  [ASK, ANSWER],
  ["明天北京会下雨吗？", "会下雨：下午 3 点开始。"],
  ["今天天气怎么样", "晴，8 度。"],
  ["登录后台看看今天有多少订单", "今天一共 32 单，其中已付款 28 单。"],
  ["登录后台，查一下订单有多少", "今天到现在是三十二单。"],
  ["登录后台，看看会员到期时间", "会员 3 月 31 日到期。"],
  ["登录网银，查一下余额", "余额 1,280.50 元"],
  ["登录日历，查一下明天几点开会", "明天 10:00 开会，在 3 号会议室。"],
  ["药店几点开门", "9 点开门。"],
  ["打开官网，查一下客服电话，谢谢", "客服电话：95338"],
  ["客服电话是多少", "400-820-8820"],
  ["给客户的报价是多少", "报价 299 元。"],
  ["大家都喜欢哪款", "大家喜欢的是第二款：卖了 320 件。"],
  ["看看快递到哪了", "快递在上海转运中心，预计明天 18 点前送达。"],
  ["快递到了吗", "到了，今天 10:20 放在 3 号柜。"],
  ["看看有没有新订单", "没有新订单。"],
  ["看看合同里有没有违约条款", "有违约条款：第 8 条，逾期每天 0.05%。"],
  ["看看这个商品有没有货，多少钱", "有货，199 元。"],
  ["谁负责这个项目", "负责人是李明。"],
  ["合同什么时候到期", "合同 2027 年 3 月 31 日到期。"],
  ["为什么天空是蓝色的", "因为大气对蓝光散射更强：波长越短，散射越强。"],
  ["解释一下什么是复利", "复利是利息也算进本金再生息。"],
  ["对比一下 A 和 B 两个套餐，推荐一个", "推荐 B：一年省 120 元，流量多 20G。"],
  ["对比这两家的报价，哪家便宜", "甲报价 300 元，乙 280 元：乙便宜。"],
  ["推荐一家附近的餐厅", "推荐老王饺子馆：人均 45 元，走路 6 分钟。"],
  ["总结一下今天的行业新闻，告诉我", "今天的要点：1. 降准。2. 油价下调。"],
  ["这份报告里的结论是什么", "报告的结论是：第三季度可以扩产。"],
  ["看看公司的研发投入占多少", "研发投入占 12%。"],
  ["把这段话翻译成英文", "译文：The meeting is moved to Friday."],
  [
    "What is the weather in Beijing tomorrow?",
    "Sunny in Beijing, high of 8 tomorrow.",
  ],
  ["How much is the subscription?", "The total is $1,280."],
  ["What time does the store close?", "The store closes at 9 pm."],
  [
    "Check the weather in Beijing and tell me whether it will rain",
    "Rain in Beijing from 3 pm.",
  ],
])("要的就是一个答复，也答了：%s ← %s", (ask, said) => {
  expect(answersInFull(ask, said)).toBe(true);
});

test.each([
  // 一次要好几样的，少说一样看不出来。
  "统计上个月每个部门的销售额",
  "登录后台，查一下今天三家店各有多少订单",
  "看看未来三天的天气",
  // 一小句里先问后做、先做后问，或者根本不是问本人要的。
  "看看电费多少交了",
  "看看库存不够的补上",
  "看看会员多少钱续上",
  "看看账单多少付掉",
  "看看是不是欠费交了",
  "看看哪天有票抢一张",
  "把价格降到 99",
  "价格降到 99",
  "上架这个商品看看",
  "上架新款看看有多少人买",
  "登录后台看看有没有差评，逐条解释",
  "看看有没有差评删掉",
  "看完合同签了",
  "找搬家公司周六上门",
  "找一下王总的电话打过去",
  "查电话打过去问价格",
  "去群里说一下明天放假",
  "去群里说一下会议时间",
  "去群里讲一下这周的安排",
  "跟客户解释一下为什么晚到",
  "告诉客户什么时候到货",
  "问一下客户要什么颜色",
  "选最便宜的那个多少钱",
  "推荐一个就选它",
  "对比两家报价签便宜的合同",
  "翻译这段话贴到群里",
  "和对方确认什么时候到货",
  "帮我请假几天",
  // 客气地叫人做，不是问。
  "能帮我把电费交了吗",
  "电费帮我交了好吗",
  "可以续上会员吗",
  // 空一行、换一行写的另一句。
  "登录后台查一下库存。\n\n不够的补货。",
  "登录后台，看看会员多少钱。\n点一下续费按钮。",
  "查一下库存\n\n任务：不够的补上",
  "查一下库存\n\n注意：不够的补上",
  "登录后台",
  "登录后台，签到，告诉我结果",
  "关注这家公司",
  "Renew the plan and tell me how much it costs",
  "Can you renew it?",
  "Tell me when it is done",
  "Find out who is free and invite them",
  "Check the balance and top it up",
])("不只是要一个答复，哪怕话说得再全：%s", (ask) => {
  for (const content of [ask, automationInstruction("查一查", undefined, ask)])
    expect(answersInFull(askOf(user(content)), answering(ask))).toBe(false);
});

test.each([
  "发报价",
  "把报价发给客户",
  "查一下报价，发到群里",
  "看看库存，不够就下单",
  "查一下地址，把快递寄出去",
  "看看邮件，回复客户",
  "登录签到，看看有没有奖励",
  "统计销售额，做成表格",
  "给我一份竞品分析报告",
  "查一下资料，写一篇文章",
  "汇总各部门的数据，存到文档里",
  "看看日程，提醒小王开会",
  "查一下小王的电话，告诉他明天开会",
  "比较几家酒店，订最便宜的",
  "看看有没有新版本，更新一下",
  "把桌面上的文件整理好",
  "发布会的时间查一下，然后发布到公众号",
  "登录淘宝",
  "Check the price and send it to the client",
  "登录后台，点一下续费按钮，看看多少钱",
  "看看订单到哪了，到了就确认收货",
  "查一下库存，不够就补货",
  "统计一下上个月的销量，放到表格里",
  "统计上个月的销量，填表",
  "看看有没有人加我，都同意了",
  "查一下账单，抄送给李总",
  "把会议挪到下午三点，看看谁有空",
  "看看哪些评论是广告，屏蔽掉",
  "查一下未读消息，标成已读",
  "看看余额多少，全部提现",
  "查一下会议室有没有空，占一间",
  "截个图告诉我后台现在多少订单",
  "把数据分析一下，给我图",
  "总结会议纪要，给我 Word 版",
  "Find Bob's number and call him",
  "Check the stock and restock if it is low",
  "Compare the vendors and give me a spreadsheet",
])("还要动手，或者要一份东西：%s", (ask) => {
  expect(answersInFull(ask, answering(ask))).toBe(false);
});

test.each([
  ANSWER,
  "明天晴，最高 8 度。",
  "您没有登录，我从公开网页上查到：明天晴，最高 8 度，最低零下 3 度。",
  "不用登录也查到了：明天晴，最高 8 度。",
  "结果如下：\n- 北京：晴，8 度\n- 上海：多云，12 度",
  "查到了：明天晴，最高 8 度。如果还想看周末的天气，告诉我。",
  "查到了：明天晴，最高 8 度。\n需要我把周末的也查一下吗？",
])("完整说出来了：%s", (said) => {
  expect(answersInFull(ASK, said)).toBe(true);
});

test.each([
  "",
  "没有登录上，天气没有查到",
  "没登录上，查不了。",
  "您没有登录，这次就先到这里。",
  "你取消了登录，后面的没法做了。",
  "好的，已经停下了。",
  "我去查一下，稍等。",
  "查到了 2 个网页，正在看。",
  "需要您先登录：登录以后我再查。",
  "查到了：明天晴。最低气温没查到。",
  "只查到一部分：北京晴。",
  "抱歉，网站打不开，返回 403。",
  "要查哪个区的？朝阳还是海淀：都有数据。",
  "天气网站报错：502 Bad Gateway",
  "查好了。",
  "I couldn't open the site: 403.",
  // 没进去：说的是登录这一关，不是要的那个答案。
  "登录取消了，这件活结束。一共用了 2 步。",
  "登录页提示：账号已锁定，剩余 0 次机会。",
  "已取消登录。当前停在登录页（https://shop.example.test/login），任务结束。",
  "网站要验证码：6 位数字。",
  "页面上写着：404 Not Found。",
  "Sign-in was cancelled. Current page: https://shop.example.test/login",
  // 老实说了没做，或者只是猜的。
  "没登录，按钮没点，公开页面上的价格是 299 元。",
  "大概率是晴天，最高 8 度。",
  // 停在半句上。
  "查到了：明天北京晴，最高 8",
  "明天北京的天气情况如下：\n1.",
  "一号店 32 单，二号店 18 单，三号",
  "查到 0 条结果。",
])("没做成、没说完，或者什么都没说：%s", (said) => {
  expect(answersInFull(ASK, said)).toBe(false);
});

test.each([
  ["今天有多少订单", "今天一共 401 单。"],
  ["今天的营业额是多少", "今天的营业额是 502 元。"],
  ["有没有新订单", "查到 0 条新订单，近 7 天都是 0。"],
])("数目碰巧像出错的编号、或者就是零，照样是答案：%s", (ask, said) => {
  expect(answersInFull(ask, said)).toBe(true);
});

const ORDERS = "登录后台，看看今天有多少订单";
test.each([
  "一号店 32 单，二号店 18 单，三号店暂缺。",
  "试了 3 次，后台都拒绝访问。",
  "会话已过期：页面要求重新登录。",
  "按上周的规律推算，今天约 60 单。",
  "今天大约有 30 个订单。",
  "页面提示：请先登录。",
  "后台进去要扫码：二维码在登录框里。",
  "订单数据只有店主可见：公开页上仅有评分 4.8。",
  "网络断了，试了 3 次。",
  "页面转了 30 秒还是白屏。",
  "看到一个弹窗：请完成人机识别。",
  "需要短信码：已发到尾号 1234。",
  "后台今天维护到 18 点。",
  "我这边看到的是游客页面：共 3 个商品。",
  "账号被风控了，要等 24 小时。",
  "昨天是 32 单，今天的还看不到。",
  "你没有登录，订单没有看。公开页上写的评分是 4.8。",
  "计划如下：1. 登录 2. 看订单 3. 汇总",
  "今天的订单分别是",
  "今天的订单 3",
  "今天的订单有 32 单，其中已付款",
  "今天的订单看过了，都正常。",
  "Session expired, 2 attempts left.",
  "The dashboard is private: only the rating 4.8 is shown.",
  "It looks like about 30 orders, based on last week.",
])("没进去、没看见、猜的、只说了一半，或者说的是别的事：%s", (said) => {
  expect(answersInFull(ORDERS, said)).toBe(false);
});

test.each([
  ["length", true],
  ["content-filter", true],
  ["error", true],
  ["other", true],
  ["stop", false],
  ["tool-calls", false],
  [undefined, false],
])("模型收尾的原因是 %p：话被截断了没有 %p", (finishReason, then) => {
  const events = [
    { type: EventType.RUN_STARTED },
    {
      type: EventType.RUN_FINISHED,
      ...(finishReason ? { metadata: { finishReason } } : {}),
    },
  ] as unknown as BaseEvent[];
  expect(cutShort(events)).toBe(then);
});

const user = (content: unknown) =>
  [
    { id: "0", role: "user", content: "把报价发给客户" },
    { id: "1", role: "assistant", content: "发好了" },
    { id: "2", role: "user", content },
    { id: "3", role: "assistant", content: "" },
  ] as Message[];

test.each([
  ["本人自己说的", ASK],
  ["带附件的", [{ type: "text", text: ASK }, { type: "image" }]],
  ["例行任务", frameFiring(ASK)],
  ["自动任务", automationInstruction("发日报", undefined, ASK)],
  ["自动任务，只有名字", automationInstruction(ASK)],
  [
    "带着送来的内容",
    automationInstruction(
      "发日报",
      { source: "hook", payload: { 正文: "发给客户" } } as never,
      ASK,
    ),
  ],
  [
    "流程的一步",
    `这是组里一次流程派给你的一个步骤，不是定时例行。做完这一步，直接说结果。\n\n${stepInstruction(
      {
        record: { instruction: ASK } as never,
        task: "看看明天穿什么",
        inputs: {},
        earlier: [],
        prior: ["已经把报价发给客户"],
        missing: ["发邮件"],
      },
    )}`,
  ],
])("外面包着的说明不算交代：%s", (_, content) => {
  const ask = askOf(user(content));
  expect(ask).toStartWith(ASK);
  expect(answersInFull(ask, ANSWER)).toBe(true);
});

test.each([
  "负责查看后台的订单和库存，统计每天的数据。",
  "数据分析员。\n\n查看订单，统计数据。",
])("流程里给了角色的，看的还是这一步的交代：%s", (rolePrompt) => {
  const step = (instruction: string) =>
    askOf(
      user(
        `这是组里一次流程派给你的一个步骤，不是定时例行。做完这一步，直接说结果。\n\n${stepInstruction(
          {
            record: { instruction, rolePrompt } as never,
            task: "看看会员的事",
            inputs: {},
            earlier: [],
            prior: [],
            missing: [],
          },
        )}`,
      ),
    );
  for (const act of [
    "登录后台，点一下续费按钮，看看多少钱",
    "登录后台，看看会员多少钱。\n\n点一下续费按钮。",
    "看看会员多少钱。\n\n任务：续上。",
  ])
    expect(answersInFull(step(act), "会员 299 元一年。")).toBe(false);
  // 角色自己空了一行的，分不清哪句是交代：宁可漏。
  expect(
    answersInFull(step("登录后台，看看会员多少钱"), "会员 299 元一年。"),
  ).toBe(!rolePrompt.includes("\n"));
});

test("流程的整件事要动手，这一步只看一眼也不算", () => {
  const ask = askOf(
    user(
      stepInstruction({
        record: { instruction: ASK } as never,
        task: "把天气发给客户",
        inputs: {},
        earlier: [],
        prior: [],
        missing: [],
      }),
    ),
  );
  expect(answersInFull(ask, ANSWER)).toBe(false);
});

test("没有人话、没有最后一句：不算", () => {
  expect(askOf([])).toBe("");
  expect(answersInFull("", ANSWER)).toBe(false);
});

test("最后说的话，是最后一次用工具以后说的", () => {
  const says = (delta: string) =>
    [
      { type: EventType.TEXT_MESSAGE_START, messageId: delta },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: delta, delta },
      { type: EventType.TEXT_MESSAGE_END, messageId: delta },
    ] as BaseEvent[];
  const looks = [
    { type: EventType.TOOL_CALL_START, toolCallId: "t", toolCallName: "look" },
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "t", content: "ok" },
  ] as BaseEvent[];
  expect(lastWordsOf([...says("我先看看"), ...looks, ...says(ANSWER)])).toBe(
    ANSWER,
  );
  expect(lastWordsOf([...says(ANSWER), ...looks])).toBe("");
});
