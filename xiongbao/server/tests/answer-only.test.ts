/**
 * 要的只是一句答复，员工在最后一行写死「每一问都答全了……」，才算交了（`tasks/answer-only.ts`）。
 * 服务器不从话里猜答上了没有：没写的，说得再完整也不算。
 */
import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { answerToQuestion } from "@xiongbao/shared/question-answer";
import { frameFiring } from "@xiongbao/shared/routine-firing";
import { TURN_ARTIFACTS_EVENT } from "../../shared/turn-artifacts";
import { wakeUpInstruction } from "../src/agents/wake-up";
import { groupFraming, groupTurnMessage } from "../src/channels/group";
import { handedOn } from "../src/channels/group-transcript";
import {
  ANSWER_ASKED,
  ANSWERED_IN_FULL,
  answerHandedIn,
  leftFiles,
  WORDS_ONLY,
  WORDS_UNSURE,
  withAnswerAsked,
  wordsOnly,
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
登录后台，看看广告还有多少预算，够用几天
今天有几单
昨天卖了多少钱
昨天营业额多少？
明天天气怎么样
快递到哪了
这个月房租什么时候交
我的会员什么时候到期
会员几号到期？
今天汇率多少
现在几点了
店里今天几点关门
最近有什么活动吗
有没有人退款
昨天退了几单
退款到账了吗
这个商品多少钱
哪款卖得最好
上个月哪款卖得最好？
库存还有多少
还剩几件蓝色的
今天谁上班
客户回复了吗
买家回复我了没有
今天有新评价吗
差评写了什么
昨天的订单是谁下的
这个活动报名截止到哪天
供应商电话多少
供应商发货了吗
货发了没有
我的包裹发出来了吗
包裹什么时候能到
广告花了多少钱
今天广告花了多少
推广费还剩多少
粉丝涨了多少
抖音粉丝有多少
上周访客多少
转化率多少
客单价多少
为什么昨天单量掉了
为什么这单没发
平台扣点多少
淘宝扣点是多少
这个月扣了多少佣金
物流公司电话多少
附近哪里有打印店
高铁票还有吗
明天的票还有没有
今天的报价是多少
报价单过期了没有
工资什么时候发
淘宝开店要交多少保证金
微信怎么收款
地图上我家店评分多少
我家店在美团上评分多少
想知道昨天卖了多少
我想问一下昨天卖了多少
请问昨天卖了多少
今天拍了几单
今天直播间有多少人
What's the weather tomorrow?
How much did we make yesterday?
How many orders need shipping?
Did the customer reply?
Has the payment arrived?
Has my package shipped?
Did my payment go through?
When does my subscription renew?
What is the delivery address?
Who posted the last review?
What's our return rate?
How much does it cost to ship to Shanghai?
How do I add a product?`;
/** 要一样东西、要动手的；答应一声、没说清是什么的也在内。 */
const WANTING = `
看看哪款卖不动打个八折
看看有没有骂人的评论隐藏掉
查一下哪几个账号离职了冻结一下
看看哪条广告最烧钱掐了
看看服务器是不是卡住了重启一下
查一下王总下周什么时候有空约个饭
查一下三号会议室有没有人占一下
看看直播间谁在捣乱踢出去
看看那几张优惠券哪天到期延长一周
看看明天的会能不能推迟半小时
看看广告预算还剩多少砍一半
查一下今天谁没打卡扣他半天工资
查一下哪几个群没人说话了解散掉
看看购物车里哪件降价了结账
查一下昨天谁没来上班跟他聊聊
Check which ads are losing money and kill them
Check whether the AC is on and switch it off
Check who hasn't signed yet and chase them
Check my phone balance and top it up with 50
See who is in the waiting room and admit them
Look up the cheapest flight to Shanghai and grab it
Tell me how many leads came in and assign them to Tom
看看哪些商品过季了隐藏
查一下谁欠费了锁掉账号
看看群里谁没确认艾特一下
看看这笔账平不平冲一下
Check which listings are sold out and hide them
Look at the queue and prioritize the VIPs
Find out who hasn't paid and charge them
See which coupons are unused and extend them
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
Log in and export last week's orders to a spreadsheet
查一下库存没货的下架
查一下库存 没货的下架
看看有没有退款申请都同意了
看看谁还没付款催一下
看看哪些订单超时了取消掉
登录后台看看有没有退款申请有就通过
帮我看看哪家便宜就在哪家下单
哪个便宜买哪个
哪家近就订哪家
哪个卖得好就多进哪个
帮我买几箱纸巾
帮我进几箱可乐
幫我買幾箱紙巾
帮我订几张明天去上海的高铁票
帮我约几个客户明天见面
帮我加几个好友
帮我充几百块话费
今天的订单能帮我发货吗
能帮我发货吗？
能帮我把货发了吗？
今天有几单没发货都发货
能不能帮我退款？
能帮我退款吗
这单能帮我取消吗？
能帮我取消这个订单吗
可以帮我改一下价格吗
能帮我改下地址吗
能幫我取消訂單嗎
能帮我下单吗？
帮我下单好吗
能帮我续费吗？
能帮我付一下水电费吗？
帮我交一下电费行吗？
能帮我订个酒店吗？
能帮我预约明天的理发吗
能不能帮我抢张票？
能帮我报个名吗？
能帮我请个假吗？
能帮我打个电话给供应商吗？
能帮我联系一下供应商吗
能帮我投诉这个商家吗？
能帮我申请退货吗
能帮我拉黑这个买家吗？
帮我点3杯奶茶行吗
帮我点两份外卖好吗
明天7点叫我起床好吗
明早8点喊我一声好吗？
能帮我定个闹钟吗
能帮我做菜单吗？
能帮我做网页吗？
能帮我做名片吗
能帮我写封感谢信吗？
能帮我写代码吗？
你能帮我建群吗？
能帮我翻译一下这封邮件吗
能帮我上架新品吗？
能帮我上个新品吗
能帮我开个店吗？
能把这个下架吗
这款能下架吗？
没问题就下单
没问题就付款
没问题的话就提交
没什么问题就付了吧
有问题的订单都取消
有问题的退掉
还是取消吧
还是改成199吧
还是换顺丰
还是下架吧
還是取消吧
你看着处理吧
看着点后台有新单就接
看到有新订单就接单
看到差评就申诉
看见退款就同意
有人问就说没货
有人问价就报199
问一下供应商这批货几号到
帮我问问客户地址对不对
问问小李明天来不来
帮我问下房东能不能便宜点
帮我问一下买家要什么颜色
告诉小李今天有几单
告诉客户什么时候到货
告诉买家快递到哪了
告诉大家明天几点开门
跟客户说一下几点能到
跟客户解释一下为什么迟了
跟老板汇报一下今天卖了多少
向王总汇报今天的销售额
跟买家说说什么时候能发货
群里说一声明天几点开门
群里问一下谁明天上班
给客户打电话问问收到货没有
检查一下没问题就提交
检查一下库存不够的补上
核对一下不对的改过来
核对一下账不平的调平
价格看着不对改一下
标题换个好看的
店铺名字改好看些
首页背景换个好看的
没人看的商品都下架
谁没付款就取消谁的订单
有几单退几单
要多少就下多少
比较急先下单
登录后台处理差评，看看还有几条
登录后台处理一下售后，看看还剩几单
打开美团接单，看看有几单
登录后台上架新品，看看有没有问题
登录后台下架这款，看看成功没有
登录后台取消那个订单，看看成功没有
登录后台确认收货，看看还有几单没到
登录后台核销这张券，看看还剩几张
登录后台报名活动，看看几号截止
打开满减活动，看看有没有生效
打开拼单功能，看看有没有生效
打开店铺的营业开关，看看客人能不能下单
进入后台清空购物车，看看还有没有
登录后台重置密码，看看能不能用
登录后台撤回昨天的活动，看看成功没有
登录后台屏蔽这个买家，看看生效没有
登录后台同意退款，看看到账没有
登录后台通过这个申请，看看还有几个
登录后台接受订单，看看有几单
登录后台换个头像，看看好不好看
登录后台调一下库存，看看对不对
登录后台调价，看看生效没有
登录后台充值，看看到账没有
登录后台转账，看看到账没有
打开微信联系客户，问问他要不要货
打开抖音点赞这条视频，看看有多少赞
打开抖音关注这个号，看看有多少粉丝
查一下快递到哪了催一下
查一下昨天有几单记到账本里
查一下今天有几单更新到看板
查一下库存同步到飞书
查一下昨天的销售额登记一下
查一下明天天气告诉小李
查一下哪款快没货了多进点
查一下那个差评申诉一下
查一下怎么注册然后注册一个
查一下怎么退款然后退了
看看明天的票买最早的
看看明天的会改到后天
看看附近哪家评分高订个位
看看这个商品多少钱合适就买
看看这个价格行不行，不行就问问别家
看看哪些过期了都删了
看看哪些过期了删掉
看看哪几个差评能删就删
看看购物车里有什么都买了
看看有没有优惠券领一下
看看有没有优惠券有就领
看看哪个客服在忙转给别人
看看邮箱有没有新邮件都标成已读
看看店铺活动怎么报名帮我报上
看一下那个退货申请批一下
看一下这个申请没问题就批了
看下后台有没有待审核的都过了
帮我看下有没有新单有就接
帮我查查哪个供应商便宜跟他订十箱
查一下地址错的改过来
查一下地址 错的改过来
查一下订单（没付款的取消）
查一下订单、取消没付款的
查一下订单然后取消没付款的
查一下订单再取消没付款的
查下库存，看看哪几款没货，查完下架没货的
为什么还没下架？赶紧查一下下架
怎么还不退款啊？快点看看退了
怎么还没发货？你看看今天能不能发货
价格怎么是99？看着改成199
這個訂單怎麼還沒取消？幫我看看取消掉
這幾單能幫我退款嗎
查一下庫存沒貨的下架
看看誰沒付款催一下
看看有没有退宽申请都同义了
帮我看着点快递到了告诉我
帮我算算这个月该发多少工资发了
能录入一下今天的订单吗？
能帮我录一下今天的账吗
能帮我排一下下周的班吗？
能帮我排个班吗？
帮我排下周谁上班
能更新一下库存吗
能帮我安装一下软件吗？
能帮我重启一下电脑吗？
能帮我备份一下吗？
能帮我清理一下电脑吗
能帮我关店吗？
能不能先停掉这个广告？
广告能停掉吗？
能帮我开个直播吗？
能帮我置顶这条吗？
do it please
Do the refund for order 1023
Please do the refund
Can you refund order 1023?
Could you refund this customer?
Can you approve the pending refunds?
Can you approve it?
Can you restock the blue ones?
Can you order two more boxes?
Could you order lunch for us?
Can you reorder whatever is running low?
Can you call the supplier?
Can you message the buyer?
Can you text Tom?
Can you let Tom know when we open?
Tell the customer when it ships
Tell Tom how many orders we had
Ask the supplier when it arrives
Ask Tom which size he wants
Remind me when the order ships
Remind me when it is 3pm
Wake me when it is done
Check stock then restock the low ones
Check the orders then refund the late ones
Check which one is cheaper then order it
Check me in for tomorrow's flight
Check in guest Wang
Check out my cart
Approve the refunds that are pending
Restock the items that are low
Refund the order that was late
Hide the products that are out of stock
The price is wrong please fix it
There are 3 refund requests please approve them
Look up flights to Shanghai then reserve the earliest
Look after the inbox today
See to the refunds
Can you translate this page?
Can you schedule a meeting with Tom?
Can you set the price to 199?
Can you block this buyer?
Could you move the meeting to Friday?
Would you mind closing the store early today?
Can you close the store?
Log in to the store, restock what is low
Go to the store page, is it live? Unlist it if it is
Log in, approve whatever is pending
Open the promo, see if it works
Fix whatever is broken
Is it possible to refund this?
Why is this still listed? Do unlist it
Check my calendar, move whatever is on Friday
看看订单到哪了，到了就确认收货
把商品价格调成 99，告诉我现在多少钱
登录后台点一下续费按钮，看看多少钱
点击『确认』按钮，然后告诉我结果
统计一下上个月的销量，放到表格里
统计上个月的销量，填表
看看有没有新订单，有的话接单
查一下库存，不够就补货
查查他在不在线，在的话叫他来开会
看看有没有人加我，都同意了
帮我选一个最便宜的套餐，切换过去
查一下谁没交作业，挨个打电话
看看余额多少，全部提现
查一下账单，抄送给李总
看看这条视频讲什么，点个赞
看看有没有可疑登录，有就拉黑
查一下哪个域名快到期，续上
看看哪些评论是广告，屏蔽掉
查一下服务器，卡住了就杀掉进程
看看有没有发票没报销的，报销一下
看看购物车，结账
查一下快递，到了就签收
看看今天的任务，勾选已完成的
看看简历，合适的约面试
看看哪些合同快到期，续签
看一下张三的权限，给他加上管理员
把会议挪到下午三点，看看谁有空
查一下这笔钱到账没有，到账了就放款
看看违规商品，下架
看看新商品，上架三款
查一下未读消息，标成已读
核对发票金额，对不上就驳回
帮我看看邮箱，把垃圾邮件清掉
看看哪家便宜，帮我选好锁定
把这份合同的要点列出来，做成一页纸
总结会议纪要，给我 Word 版
把数据分析一下，给我图
查一下竞品，给我个表
给我一张对比图，看看哪家便宜
总结一下，出个 PDF
查一下资料，弄个 PPT
截图看看首页长什么样
截个图告诉我后台现在多少订单
Click the confirm button and tell me the result
Find Bob's number and call him
Check the stock and restock if it is low
Look up the invoice and mark it as paid
Find the best plan and switch to it
Summarize the meeting and share it with the team
Find the spam comments and remove them
Check which accounts are inactive and disable them
Look at the PR and merge it
Compare the vendors and give me a spreadsheet
What is the price? Put it in the sheet
看看后台有没有新订单，有就接一下
查一下余额，不足就充值
查一下哪些客户到期了，续一下
看看有没有差评，回一下
看看谁没交费，催一下
查一下库存够不够，不够就补
看看哪个便宜，就买哪个
查一下还有没有票，有票就抢一张
看看几点有会，到点叫我
告诉我多少钱，然后付掉
查一下张三在不在，在就转给他
看看有没有人申请加群，有就过
看看哪个航班便宜，帮我占个座
看看有没有积分，有就兑了
看看今天签到没有，没有就签一下
看看有没有红包，有就领了
查一下哪个会议冲突了，错开
看看直播开了没，没开就开
查查哪些链接失效了，换成新的
看看电脑卡不卡，卡就重启
看看空调开没开，开着就关了
看看后台有几个人在排队，叫下一个
查一下这周排班，有空档就补上
看看有几个客户没跟进，跟进一下
查一下有没有更便宜的，有的话换过去
看看这个月业绩怎么样，跟老板说一声
看看有没有漏发的，漏的补寄
看看客服在不在，问问他能不能便宜点
看看哪些没盖章，盖一下
查一下哪几单没发货，发一下
看看库存，少的进点货
看看库存还有多少，低于10件的下单补上
看看抖音评论，好的点赞
看看群里有没有人发广告，踢了
看看报名的人，合适的录用
登录后台，看看有没有待办，顺手办了
看看今天的价格，比昨天低就下手
看看有没有空位，有就占上
查一下工资发了没，没发问一下财务
看看有没有异常登录，有就踢下线
看看有没有新版本，有就升
看看谁的生日，送个祝福
看看有没有错别字，有就纠正
看看这句英文对不对，翻成中文
看看房间定了没有，没有就定一间
看看有几个文件夹，归拢一下
看看哪些订单超时了，赔付
查一下会员到期没有，到期了就再开一年
看看有没有优惠，有就用上
看看哪个仓库近，从那儿调货
看看哪些是老客户，打个标
看看这个号码是谁的，拉进通讯录
看看积分多少，换杯咖啡
看看店开没开门，没开就打烊
看看有几个没交作业，点名批评
查一下他回了没有，没回再跟他说说
看看哪些没签收，签掉
看看有哪些要审核，过掉
看看有几个申请，放行
看看几个人要来，订位
看看哪个好，下单
看看余额，提现
看看门锁了没，没锁就锁上
看看有没有到货，到了就入库
看看有哪些没开票，开了
看看有没有人点错，纠正过来
看看还有没有名额，报上
看看几号能约上，约好
看看几点有号，挂一个
看看到账没有，到了就销账
看看他在不在，在就请他来
看看多少钱，合适就拿下
看看多少钱，合适就要了
看看多少钱，便宜就来一个
看看多少钱，不贵就整一个
看看多少钱，行就走流程
看看多少钱，没问题就走付款
看看谁没到把他们名字念一遍
看看有没有人在线客服接一下
看看有没有人排号叫一声
查一下谁的生日快到了买束花
看看哪几个账号没人用停用
查一下哪几张图没人用腾出来
看看哪个快用哪个寄
看看几点的票便宜抢几点的
看看有没有人要就卖给他
看看哪个接口挂了拉起来
看看哪个服务卡住了杀掉
看看有没有漏水关一下阀门
查一下快递到哪了到了签收
看看有没有漏掉的补齐
看看这个月的房租交了没没交交一下
看看有没有人投诉安抚一下
看看有没有人投诉哄哄他
看看哪个客户快流失了挽回一下
看看老板在不在在的话找他签字
看看门开着没开着就锁
看看直播间有没有人问价报一下价
看看哪个最便宜拿一个
看看还有几天到期提前弄好
看看哪个域名没人要抢注
看看谁还没加群拉进来
看看哪条没读读给我听
看看哪些没核销核掉
看看哪个仓缺货调过去
看看多少钱划算就来两件
看看有没有差价差价退我
Check who is late and ping them
Look at the calendar and block an hour
Check the cart, and check out
See which seats are free and grab one
Check what is trending and retweet it
Look at the queue and drain it
Check whether the build is red and rerun it
What is the cheapest flight? Grab it
Which tickets are stale? Nudge the owners
Who is on call? Page them
How many are left? Top up to 100
Check the balance, top up
See who replied; thank them
Look up the SKU, bump it to 20
Which ones are spam? Nuke them
Who hasn't paid? Chase them`;
const linesOf = (text: string) => text.trim().split("\n");

describe("要的不只是一句答复，写了也不算", () => {
  test("从头到尾只是在问的才算，到点交代的也一样", () => {
    for (const ask of linesOf(ASKING))
      for (const content of [ask, frameFiring(ask)])
        expect([content, after(["user", content])]).toEqual([content, true]);
  });

  test("别的一律不算，逗号写没写、是不是用问的口气说都一样", () => {
    for (const ask of linesOf(WANTING))
      for (const how of [
        ask,
        ask.replaceAll("，", ""),
        ask.replaceAll("，", " "),
        ask.replaceAll("，", "、"),
        `能帮我${ask}吗？`,
      ])
        for (const content of [how, frameFiring(how)])
          expect([content, after(["user", content])]).toEqual([content, false]);
  });

  test("要它以后一直做、等着做的，答这一次不算；到点由服务器交代的，说的就是这一次", () => {
    for (const ask of [
      "每天早上9点登录后台，看一下昨天有几单退款",
      "以后每天查一下昨天有几单告诉我",
      "每小时看一下有没有新订单，告诉我",
    ]) {
      expect([ask, after(["user", ask])]).toEqual([ask, false]);
      expect([ask, after(["user", frameFiring(ask)])]).toEqual([ask, true]);
    }
    for (const ask of [
      "有新订单就告诉我几单",
      "库存低于10件告诉我",
      "降价了告诉我",
    ])
      expect([ask, after(["user", ask])]).toEqual([ask, false]);
  });

  test("员工问他要不要做，他答应了：不算", () => {
    for (const [ask, offer, ...answers] of [
      [
        "昨天有几单退款？",
        "有一单申请退款，金额 58 元。要不要同意？",
        ...["没问题", "还是退了吧", "你看着办吧", "现在呢？"],
      ],
      ["有没有超时没付款的订单？", "有三单超时。需要我取消吗？", "没问题"],
      ["明天去上海的高铁最早几点？", "6:12 的 G102。要不要订？", "没问题"],
      ["Are there any refund requests?", "Two. Shall I refund them?", "Do it"],
    ] as [string, string, ...string[]][])
      for (const answer of answers)
        expect([
          answer,
          after(["user", ask], ["assistant", offer], ["user", answer]),
        ]).toEqual([answer, false]);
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
    expect(used("ask_person", { question: "要不要取消？" })).toBe(false);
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
      after([
        "user",
        `${groupFraming("小王", ["小李"])}\n\n${handedOn(words, words, words)}`,
      ]);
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
    for (const before of [
      "@小李 登录后台，把没付款的订单都取消",
      "@小李 登录后台，同意那笔退款",
    ])
      expect(inGroup("@小王 怎么还没好？", before)).toBe(false);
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
    expect(
      handedOver("@小王 你看看剩下几单", "没付款的订单要取消，我取消了一半。"),
    ).toBe(false);
  });

  test.each([
    "发给谁？",
    "发给谁？\n1. 张三\n2. 李四",
    "邮件里写着：\n\n「请付款」\n\n要付吗？",
  ])(
    "群组里隔了一句别的才答员工的提问，接着的还是问的那件活：%j",
    (question) => {
      const inGroup = (id: string, said: string) =>
        groupTurnMessage(
          `group-user:${id}`,
          `${groupFraming("小王", ["小李"])}\n\n${said}`,
          [],
        );
      const messages = [
        inGroup("1", "把订单登记到台账，再把合同发出去"),
        {
          id: "a",
          role: "assistant",
          toolCalls: [
            {
              id: "c",
              type: "function",
              function: {
                name: "ask_person",
                arguments: JSON.stringify({ question }),
              },
            },
          ],
        },
        { id: "t", role: "tool", toolCallId: "c", content: PUT_TO },
        inGroup("2", "今天几号？"),
        { id: "a2", role: "assistant", content: "1 月 1 日。" },
        inGroup("3", answerToQuestion(question, "张三")),
      ] as Message[];
      expect(whereWorkBegan(messages)).toBe(0);
    },
  );

  test("几段内容里的字也看，附了东西的也当要", () => {
    const image = { type: "image", source: {} };
    const text = (words: string) => ({ type: "text", text: words });
    expect(after(["user", [text(ASK)]])).toBe(true);
    expect(after(["user", [text(ASK), text("做成表格")]])).toBe(false);
    expect(after(["user", [text(ASK), image]])).toBe(false);
  });
});

test("算交了的，卡上写明只有一段话，再是它说的：要的是不是只有这些，由本人看", () => {
  const spoken = [...says("我先看看。"), ...says(HANDED_IN)];
  expect(wordsOnly(spoken)).toEqual({
    kind: "deliverable",
    wordsOnly: true,
    components: [],
    attachments: [],
    notes: [WORDS_ONLY, `${ANSWER}\n${CHECKED}`],
  });
  const long = wordsOnly(says("长".repeat(5_000))).notes?.[1] ?? "";
  expect(long.length).toBeLessThan(1_100);
  expect(long).toEndWith("全文在对话里");
  // 正好断在一个表情中间：半个字存不进数据库，卡就停在原来的样子。
  for (const lead of [998, 999, 1_000])
    expect(
      wordsOnly(
        says(`${"长".repeat(lead)}😀后面还有`),
      ).notes?.[1]?.isWellFormed(),
    ).toBe(true);
  // 说不准有没有动过手：不说「没有动手」，叫他先核对。
  const [unsure, same] = wordsOnly(spoken, true).notes ?? [];
  expect(unsure).toBe(WORDS_UNSURE);
  expect(unsure).not.toContain("没有动手");
  expect(unsure).toContain("核对");
  expect(same).toBe(`${ANSWER}\n${CHECKED}`);
});

test("这一轮结束时电脑上多了文件：看得出来", () => {
  const files = (...paths: string[]) =>
    [
      ...says(HANDED_IN),
      {
        type: EventType.CUSTOM,
        name: TURN_ARTIFACTS_EVENT,
        value: { files: paths.map((path) => ({ path })) },
      },
    ] as BaseEvent[];
  expect(leftFiles(files("reports/订单.xlsx"))).toBe(true);
  expect(leftFiles(files())).toBe(false);
  expect(leftFiles(says(HANDED_IN))).toBe(false);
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
