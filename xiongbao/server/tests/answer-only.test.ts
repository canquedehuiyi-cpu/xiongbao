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

test.each([
  ASK,
  "明天北京会下雨吗？",
  "登录后台看看今天有多少订单",
  "登录后台，查一下订单有多少",
  "打开官网，查一下客服电话，谢谢",
  "对比一下 A 和 B 两个套餐，推荐一个",
  "看看合同里有没有违约条款",
  "总结一下今天的行业新闻，告诉我",
  "统计上个月每个部门的销售额",
  "这份报告里的结论是什么",
  "报名截止时间是哪天",
  "对比这两家的报价，哪家便宜",
  "把这段话翻译成英文",
  "看看公司的研发投入占多少",
  "What is the weather in Beijing tomorrow?",
])("要的就是一个答复：%s", (ask) => {
  expect(answersInFull(ask, ANSWER)).toBe(true);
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
  expect(answersInFull(ask, ANSWER)).toBe(false);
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

test.each([
  ["length", true],
  ["stop", false],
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
