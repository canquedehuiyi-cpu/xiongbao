/**
 * 交代的本来就只是要一个答复，员工也把答复完整说了出来：话就是成果，不能因为没有文件、没有改动就记成没做完。
 *
 * 只在一种情形下问（`threads/postgres-runner.ts`）：等本人的那一步他没来、取消了或不批准，员工接着做了一轮，没有交东西，
 * 也没有做过可能改动了什么的事。这时说的是「没登录上」还是答案，从事件里看不出来，只能看交代的话和说的话。
 *
 * 不再问一次模型，所以宁可漏、不可错：交代里有一点要动手、要文件的意思，或者说的话里有一点没做成、还要等人、还没说完的
 * 意思，都不算，照旧按实际结果记没做完。漏掉的，话仍然在对话里。算上的也只是待查收，由本人看过才算完。
 */
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { readFiring } from "@xiongbao/shared/routine-firing";

/** 流程派下来的一步，后面跟着整件事：它只是交代来由。 */
const WHOLE_JOB = "\n\n任务：";

/** 交代的那句外面包着的说明：定时的、自动任务的、流程派下来的一步。前面几步的产出、随触发送来的内容也不是交代。 */
function askIn(text: string): string {
  const said = readFiring(text) ?? text;
  const step = /^这是组里一次流程派给你的一个步骤[^\n]*\n\n([\s\S]*)$/.exec(
    said,
  );
  if (step)
    // 角色的话自己空了一行的，剩下的当成交代来认：多半认不出，照旧记没做完。
    return (step[1] as string)
      .replace(/^本流程中你的角色：[\s\S]*?\n\n/, "")
      .split(
        /\n\n(?:前面步骤的产出：\n|此步骤的输入：\n|注意：[^\n]*这几步没有产出)/,
      )[0] as string;
  const automation =
    /^自动任务「([\s\S]*?)」已触发，请(?:按以下要求执行：\n\n([\s\S]*)|完成这项任务。[\s\S]*)$/.exec(
      said,
    );
  return (
    automation
      ? ((automation[2] ?? automation[1] ?? "").split(
          /\n\n这次由(?:事件入口|API 调用)触发/,
        )[0] as string)
      : said
  ).replace(/\n{2,}/g, "\n");
}

/** 这一轮是为哪句话做的：对话里最后一句人话。 */
export function askOf(messages: readonly Message[]): string {
  const content = messages.findLast(({ role }) => role === "user")?.content;
  if (typeof content === "string") return askIn(content);
  if (!Array.isArray(content)) return "";
  return askIn(
    content
      .map((part) => (part as { text?: unknown }).text)
      .filter((part) => typeof part === "string")
      .join("\n"),
  );
}

/** 员工最后说的话：最后一次用工具以后说的，前面「我先看看」不算。 */
export function lastWordsOf(events: readonly BaseEvent[]): string {
  const from = events.findLastIndex(
    ({ type }) =>
      type === EventType.TOOL_CALL_START ||
      type === EventType.TOOL_CALL_CHUNK ||
      type === EventType.TOOL_CALL_RESULT,
  );
  let said = "";
  for (const event of events.slice(from + 1)) {
    const { type, delta } = event as BaseEvent & { delta?: unknown };
    if (
      (type === EventType.TEXT_MESSAGE_CONTENT ||
        type === EventType.TEXT_MESSAGE_CHUNK) &&
      typeof delta === "string"
    )
      said += delta;
    else if (type === EventType.TEXT_MESSAGE_END) said += "\n";
  }
  return said.trim();
}

/** 模型不是自己说完的：到了长度上限、被拦下、出了岔子（`RUN_FINISHED` 带的 `finishReason`，不是每种员工都带）。 */
export const cutShort = (events: readonly BaseEvent[]): boolean =>
  events.some((event) => {
    if (event.type !== EventType.RUN_FINISHED) return false;
    const reason = (event as { metadata?: { finishReason?: unknown } }).metadata
      ?.finishReason;
    return reason != null && reason !== "stop" && reason !== "tool-calls";
  });

/** 这些词后面跟着它们，说的是一件事的情况，不是叫人去做。 */
const AS_A_NOUN =
  "(?!截止|时间|日期|费|条件|人数|情况|结果|进度|流程|材料|资本|地址|量|数|率|价|规则|要求|方式|方法|记录|状态|了多少|了几|了没|多少|的)";

/** 要动手，或者要一份东西。 */
const WANTS_MORE = new RegExp(
  [
    "(?<![开研批沙头出突爆触并引蒸])发(?!现|生|展|票|言|音|烧|明|达|源|动|布会|薪|行|挥|热|炎|育|货情况|货了)",
    `(?:提交|上传|下载|发布|更新|同步|备份|安装|卸载|升级|部署|运行|执行|处理|取消|测试|配置|设置|报名|申请|注册|预约|预订|预定|支付|付款|缴费|充值|退款|退货|审批|批准|签到|打卡|登记|投票|投递|授权|开通)${AS_A_NOUN}`,
    "寄|递交|上交|交给|交付|转(?:给|告|达|账|成|换|为|发)|传(?:给|到)|导出|导入|回(?:复|信|电|他|她|邮件|消息)",
    "通知(?!里|中|的|说)|提醒|联系(?!方式|人|电话)|催|邀请|告诉(?!我)|约(?:个|一|他|她|时间)",
    "写(?!了什么|的是什么|着)|改(?!了什么|了哪)|删|保存|存(?:成|到|进|为|好)|记(?:到|进|下|一笔|账)|记录(?:下|到|进|一下)|录(?:入|制|屏|下)|填|新?建(?!议|筑|设)|做(?!什么|法)|制作|生成|画(?:一|个|张|出|成)|拍(?:照|一|张|下)|剪辑|打印|排版|整理|合并|拆分|替换|添加|加(?:到|入|上|进|购)|移(?:到|动|走)|清(?:理|空|除)|归档|设(?:为|成|定)|调(?:整|高|低|价)|修(?:复|改|好)|启动|重启|关(?:掉|闭|机)",
    "买|下单|(?<![一查看找])下(?:一?个?)订单|订(?!单|阅)|付(?:给|掉|清)|缴|退(?:订|掉)|签(?:收|字|署|名)|领(?:取|券)|抢|开(?:票|发票|户|具)|安排(?:一下|个|好|人)|办(?:理|好|完|一)|完成|搞定|跟进|盯|监控",
    "(?:成|给我|要|出|(?<![这那])[份张篇个版])[^，。；\\n]{0,12}(?:文件|文档|表格|报告|附件|图片|图表|截图|视频|音频|海报|幻灯片|方案|脚本|excel|word|ppt|pdf|csv)",
    "\\b(?:send|e-?mail|reply|post|submit|buy|order|book|pay|write|create|make|update|edit|delete|upload|download|fill|install|run|schedule|cancel|sign up|register)\\b",
  ].join("|"),
  "i",
);

/** 没做成、只做了一半、还要等人、还没说完，或者这一轮到此为止。 */
const FALLS_SHORT =
  /没(?:有)?(?:能|法|办法|做|查|找|看|拿|取|读|打开|登|成功|完成|弄|搞|发|处理|权限|得到|收到|等到|连上|进|加载|结果|数据|信息)|未(?:能|登录|登陆|完成|成功|找到|查到|获取|读取|发送|执行)|无法|不能|[查找打看登进连读取拿搜做点]不(?:到|出|着|开|见|上|进|去|了|成|动)|失败|出错|报错|错误|被拒|超时|需要(?:你|您|本人|先|登录|授权|批准|账号)|(?:请|麻烦|等|得|要)(?:你|您|本人)|(?:登录|登陆|授权|批准|确认)(?:以?后|之后|了?才|了?再)|才能|稍后|稍等|正在|接下来|我(?:会|将|去|再|来|这就|马上|现在|准备|打算|可以)|我先(?!查了|看了|从|在|按|用)|还(?:没|差|需|要|得|缺|不)|抱歉|对不起|不好意思|不(?:确定|清楚|知道|完整|全)|(?:一|大?)部分|到这里|先这样|停(?:下|止|了)|不(?:再|做了)|跳过|放弃|[?？]|\b(?:cannot|can't|couldn't|could not|unable|failed|sorry|please|not able|need you|I will|I'll)\b/i;

/** 说出了一点实在的：有数目，冒号后面有内容，或者说明白查到了、是什么。 */
const SAYS_SOMETHING =
  /\d|[零一二两三四五六七八九十百千万半][个点号天次家位月楼层条件度岁年种分折站单份元块百千万]|[:：][\s\S]{2,}|(?:查|看|找|搜|算)(?:到|出)|是[^，,。；;否\n]{2,}|一共|总共|如下|\b(?:is|are|was|were)\b/i;

/** 开头先交代一句本人没来、没登录，说的不是活做得怎么样。后面说的另看。 */
const PERSON_DID_NOT =
  /^(?:好的?[，,。])?\s*(?:你|您|本人)?(?:刚才|这次)?(?:没有?|未|取消了?|不(?:用|必|需要))[^，,。；;：:\n]{0,8}(?:登录|登陆|接管|批准|同意|处理|到电脑前)[^，,。；;：:\n]{0,6}[，,。；;]/;

/** 末尾客气一句「还要别的就说」：话已经说完了。 */
const OFFER =
  /^(?:如果|如|若|要是|需要|要不要|想|还需要|还想|有需要|有别的|随时)[^\n]*(?:告诉我|跟我说|说一声|叫我|找我|随时|我(?:可以|再|来)|吗|即可|就行)[^\n]*$/;

/** 一小句开头的客气话。 */
const POLITELY =
  "(?:请问|请|麻烦|帮我|帮忙|给我|替我|你|您|先|再|也|顺便|另外|还有|我?想(?:知道|问|了解)(?:一下)?)*";

/** 说的是在哪儿看，自己不是一件事。「到了」「打开自动续费」不是。 */
const WHERE =
  "(?:登录|登陆|打开|进入?|上|到(?!了|账|货|期)|去|在)[^，。点按选发交]{0,10}(?:后台|网站|网页|官网|网上|页面|系统|平台|公众号|邮箱|网银|日历|淘宝|京东|拼多多)(?:里|上)?";

/** 客气话，和「告诉我结果」这样自己不问什么的半句。 */
const SAYS_NOTHING =
  /^(?:谢谢|多谢|辛苦了?|麻烦了|拜托了?|好吗|可以吗|行吗|thanks?(?: you)?|please)$|^(?:请|麻烦|帮我|你|您|直接|再|然后)*(?:(?:告诉|回答|答复)我|(?:给|跟)我说|说)(?:一下|一声|说)?(?:结果|答案|结论)?$|^(?:请|麻烦|帮我|你|您)+$|^let me know$/i;

/** 带头的问和查。「说明」「小说」「预算」里的不是。 */
const TO_ASK =
  "(?:查(?:一下|一查|查|询|看|到|出|清楚)*|看(?:一下|一看|看|一眼|下)*|找(?:一下|找|到|出)*|搜(?:一下|索|搜)*|算(?:一下|算|出)*|数(?:一下|数)|核对(?:一下)?|核实(?:一下)?|检查(?:一下)?|了解(?:一下)?|统计(?:一下)?|告诉我(?:一下)?|跟我说(?:一下|说)?|说(?:一下|说))";

/** 话题：问的是什么。里面又带一个查、问、说的，是两件事连着写，不认。 */
const TOPIC =
  "(?:(?!查|看|找|搜|(?<![访顾疑学])问(?![题卷])|(?<!小)说(?!明)|(?<![预结打总划])算|解释|介绍|讲(?!座)|告诉|确认|咨询|打听|联系(?!方式|人|电话)|沟通|商量|打给|打过去|选(?!项|手|修)|挑|签(?!名)|贴|定下|付款(?!条件|方式|时间)|[，,。；;！!?？\\n]).){0,24}?";

/** 问到头了的样子：后面再跟着什么，就不是单单一句问话。 */
const QUESTION = [
  "多少(?:钱|个|单|人|元|块|件|条|天|次|份|斤|度|公里|分|位|家|种|页|字|订单|客户|库存|用户|粉丝|积分|余额|优惠|票|利润)?(?:一?(?:个|克|斤|年|月|天|晚|次|份|件|张|平米?|公斤|小时|个月))?",
  "几(?:个|点|号|天|次|家|位|月份?|楼|层|条|件|度|岁|年|种|分|折|站|单|份|人|小时|分钟|星期)(?:开门|关门|开始|结束|开会|上班|下班|开场|营业|起飞|到站?|截止|放假|订单|客户|人|钱)?",
  "多(?:久|长|远|大|高|重|贵|深|宽|快|厚|长时间)",
  "什么(?:时候|时间|地方|样子?|情况|原因|意思|内容|价格?|价位|牌子|颜色|天气|状态|进度|区别|不同|优惠|活动|问题|规定|要求|条件|材料|新闻|消息|变化|车|菜|日子|节日?)?",
  "(?:什么时候|哪天|几号|几点|几月)(?:开始|结束|到期|截止|开门|关门|开会|放假|上班|下班|到货?|发货|发布|上市|开售|举行|考试|出发|起飞|开学)",
  "什么(?:是|叫)[^，。]{1,12}",
  "到哪(?:儿|里)?了",
  "谁(?:负责|管)[^，。]{1,8}",
  "哪[个家款][^，。]{1,4}(?:最|更|比较)(?:便宜|贵|好|划算|近|早|晚|快|好吃|好用)",
  "(?:怎么样?|如何|咋样|怎样)",
  "怎么(?:走|去|办理|用|收费|算|回事|卖|坐车?|计算|样了)",
  "哪(?:天|个|家|款|里|儿|些|种|位|年|月|班|一?[个家款天种]|几[个家款天种])?(?:比较|更|最)?(?:便宜|贵|好|划算|近|早|晚|快|慢|大|小|多|少|高|低|热门|合适|受欢迎|好吃|好用)?(?:一些|一点)?",
  "(?:是)?谁(?:负责|有空|值班|在|的|来|赢了?)?",
  "有没有(?:[^，。]{0,6}(?:订单|消息|邮件|评论|差评|留言|通知|票|货|库存|优惠|活动|折扣|空位|空房|空|条款|风险|问题|变化|新版本|投诉|欠费|逾期|会议?|会|安排|快递|预约|人加我|货源|车位|座位|名额|雨|雪|课|假))",
  "(?:是不是|是否)(?:已经)?(?:到期|过期|欠费|放假|营业|正常|在线|下雨|下雪|涨价?|跌|降价|有效|上班|上课|开门|到账|到货|签收|包邮|有货|缺货|免费|通过)了?",
  "(?:为什么|为啥)[^，。]{1,16}",
]
  .map((tail) => `(?:${tail})`)
  .join("|");

/** 「快递到了吗」。「能帮我交了吗」「续上好吗」是客气地叫人做，不是。 */
const WHETHER = `(?!.*(?:帮|替|能|可以|可否|麻烦|要不要|好吗|行吗|成吗))${TOPIC}吗`;

/** 查的是一样现成的消息，后面不用再带问的词。 */
const KNOWN_THING =
  "(?:天气(?:预报)?|气温|温度|[价油房金股菜票]价|价格|报价|售价|汇率|利率|余额|库存|销量|销售额|营业额|收入|利润|成本|费用?|税率|订单[数量]|[数人总]数|数量|总额|金额|比例|占比|涨幅|电话|号码|手机号|地址|位置|时间|日期|比分|排名|名次|成绩|分数|进度|状态|情况|结果|评分|口碑|参数|规格|型号|版本号?|政策|规定|要求|条件|流程|规则|行情|走势|新闻|消息|动态|热搜|头条|路线|班次|航班|车次|快递|物流|保质期|有效期|到期日|联系方式)(?:是多少|是什么)?";

/** 讲、总结、比较的对象。 */
const SUBJECT =
  "(?:新闻|消息|内容|要点|重点|观点|意见|反馈|评论|评价|差评|好评|会议|纪要|记录|文章|报告|合同|资料|论文|视频|数据|情况|表现|原因|优缺点|优劣|区别|不同|差别|话|邮件|通知|公告|政策|条款|公司|产品|功能|套餐|品牌|城市|景点|项目|软件|意思|报价|[价运电水]费|[费价]用|价格|酒店|方案|手机|车型|型号|版本|平台|规则|流程|[这那几两][个家款种]|[A-Za-z0-9])";

/** 整个一小句就是要一句话。 */
const ASKS_ONE_THING = new RegExp(
  `^${POLITELY}(?:${WHERE})?${POLITELY}(?:${[
    `${TO_ASK}?${TOPIC}(?:${QUESTION})(?:呢|啊|呀)?`,
    `${TO_ASK}?${WHETHER}`,
    `${TO_ASK}${TOPIC}${KNOWN_THING}`,
    `(?:总结|概括|归纳|梳理|分析|解释|介绍|讲(?:讲|解)?|说说|对比|比较|评价|解读)(?:一下)?${TOPIC}${SUBJECT}`,
    `(?:解释|介绍|讲讲?|说说)(?:一下)?(?:什么是|为什么|为啥)[^，。]{1,16}`,
    `推荐(?:一下)?(?:[一几两]?[个款家本些种部首])[^，。]{0,8}`,
    `给(?:我)?[点个些](?:建议|意见)`,
    `(?:把|将)?(?:这|那|下面|以下|上面)[^，。]{0,8}翻译成[^，。]{0,3}[文语话]`,
    `翻译(?:一下)?(?:这|那|下面|以下|上面)(?:几?[段句篇份些个封条行])?(?:的?(?:英文|中文|外文))?(?:话|文字|内容|文章|句子|邮件|消息|单词|词|资料|说明)?`,
    `翻译成[^，。]{0,3}[文语话]`,
  ].join("|")})[?？]?$`,
);

/** 「帮我请假几天」：帮的不是问和查，就是叫人去做。 */
const HELPS_OTHERWISE = new RegExp(
  `(?:帮我|帮忙|替我|给我)(?!${WHERE}|${TO_ASK}|总结|概括|归纳|梳理|分析|解释|介绍|讲|对比|比较|评价|解读|推荐|翻译|[把将先再也点个些这])`,
);

/** `Tell me when it is done` 等的是一件要做的事，不是问。 */
const ASKS_IN_ENGLISH =
  /^(?!.*\b(?:you|after|before|until|once|done|ready|finished)\b)(?:please |so |also )?(?:(?:check|see|find(?: out)?|look up|search for|tell me|show me|let me know) )?(?:(?:what|which|who|when|where|how|why|whether)(?:'s)?\b[^,;]*|(?:is|are|was|were|does|did|has|have) (?:the|there|it|my|our|this|that|today|tomorrow|any)\b[^,;]*\?|(?<=(?:check|find|find out|look up|tell me) )(?:the |my |our )[\w' -]{0,40}(?:weather|price|balance|rate|number|address|time|date|status|score|stock|total)(?: (?:in|of|for|on|at|today|tomorrow|now)\b[\w' -]{0,30})?)\??$/i;

const WHERE_IN_ENGLISH =
  /^(?:please )?(?:log|sign) ?in(?:to)?(?: to)?[\w .'-]{0,30}$/i;

/** 一次要好几样的：少说了一样，从话里看不出来。比较和推荐除外，要的是一个结论。 */
const SEVERAL =
  /各|每(?!年|月|天|日|次|公斤|斤|克|股|晚|人|平|小时|吨|升)|分别|所有|全部|逐|挨个|[两三四五六七八九十几\d]+(?:家|款|项|门|位|[个种](?!月|小时|钟|一?点))|(?:未来|接下来|这)[两三四五六七八九十几\d]+(?:天|周|个月)|\b(?:each|every|all|both)\b/i;
const TO_COMPARE = /对比|比较|推荐|哪|\bcompare\b/i;

/**
 * 每一小句都整句认得出是要一句话，才算。只认句子里有没有「查」「多少」不行：「看看电费多少交了」里也有。认不出的可能
 * 就是要动手，动作又列不完，所以宁可漏。
 */
function onlyAsks(ask: string): boolean {
  const parts = ask
    .replace(/(?<=\p{Script=Han})[ \t]+|[ \t]+(?=\p{Script=Han})/gu, "")
    .split(
      /[，,。；;！!\n]|(?<=[?？])|然后|接着|并且|\b(?:and then|and|then)\b/i,
    )
    .map((part) => part.trim())
    .filter((part) => part && !SAYS_NOTHING.test(part));
  const asked = parts.filter(
    (part) => !ONLY_WHERE.test(part) && !WHERE_IN_ENGLISH.test(part),
  );
  return (
    asked.length > 0 &&
    asked.every(
      (part) =>
        (ASKS_ONE_THING.test(part) || ASKS_IN_ENGLISH.test(part)) &&
        !HELPS_OTHERWISE.test(part) &&
        (!SEVERAL.test(part) || TO_COMPARE.test(ask)),
    )
  );
}

const ONLY_WHERE = new RegExp(`^${POLITELY}${WHERE}$`);

const ASKS =
  "查|看|找|搜|算|数|读|说|讲|念|列|比|估|总结|对比|比较|分析|统计|翻译|解释|介绍|核对|核实|检查|了解|概括|归纳|汇总|推荐|评价|评估|调研|搜索|告诉我";

/**
 * 一小句里夹着要动手的意思：不靠列动词，看句子怎么搭。「把……怎么样」「不够就……」「并……」「都……了」「给他……」「……一下」
 * 「打个……」「……掉」，后面跟着的又不是问和查。
 */
const DOES_SOMETHING = new RegExp(
  [
    "(?:把|将(?!要|会|来|在|近))(?![^，。；\\n]*(?:翻译|总结|概括|归纳|汇总|统计|列|解释|对比|比较|分析|介绍|讲|说|念|算))(?![^，。；\\n]{0,6}告诉我)",
    `就(?!是|行|可以|好|有|在|会|能|要|这|那|想|${ASKS})`,
    `(?<![合一])并(?!且|不|没|非|购|发症|列|入|${ASKS})`,
    `都(?![^，。；\\n]{0,4}(?:哪|什么|谁|多少))(?!有|是|在|说|讲|能|会|要|去|来|用|卖|包|写|买|做了|谁|哪|什么|多少|怎么|没|不|市|${ASKS})`,
    "给(?!我|出|了|的|过|[^，。；\\n]{1,6}的)",
    `(?<!${ASKS}|想问|请问|[有断停慢卡过等想])一下(?!子)`,
    "(?:打|做|弄|搞|点|留|拉|开|贴|画|补|换|加)个",
    "掉(?!了?(?:多少|什么|几|线|电|价|的|没))",
    "(?:换|改|调|变|设|升|降|弄|做|搞|转|拼|合|缩|剪|标|统计|整理|归)成",
    "截(?:个|张)?(?:图|屏)|[张幅][^，。；\\n]{0,8}图|给我[^，。；\\n]{0,6}[图表]|(?<![几\\d一二三四五六七八九十])点(?:击|开|选|赞)|按下|勾选|切换|重置|作废|禁用|停机|拉黑|屏蔽|收藏|接单|结账|询价|问价|砍价|充\\s*\\d|转\\s*\\d|拖(?:到|进|动)|腾出|空出|加上(?:他|她|管|好友)|挪",
    "(?<!\\b(?:does|did) [\\w ]{1,24})\\b(?:check ?out|put|call|click|share|remove|merge|mark|switch|give me an?|move|reserve|restart|close|message|turn (?:on|off)|refund|renew|reset|add|disable|enable|block|approve|reject|fix|print|set|change|start|stop|forward|invite|notify|ask)\\b",
  ].join("|"),
  "i",
);

/** 停在半句上：冒号、逗号、刚起头的一两个字，或者另起一行只有一个列表号。 */
const BROKEN_OFF =
  /(?:[:：，,、（(「『"“]|\d[^，。、]*[，、][\u4e00-\u9fff]{1,2}|分别[是为]?|如下|其中[^，。]{0,6}|包括|以下|[是为有和与及]|\b(?:the|is|are|and|of|a|an|to))$|(?:^|\n)\s*(?:\d+[.、]|[-*•])$/i;

/** 停在一个数目上，又没有收尾：「最高 8」后面可能还有一位。号码，和整句就是一个数目的，不是。 */
const ENDS_ON_A_NUMBER = /\d$/;
const WHOLE_NUMBER =
  /(?:\d{5,}|\d{3,4}(?:-\d{3,4})+)$|^(?:[^，,。；;\n]{0,12}[:：]\s*)?[\d.,]+$/;

/** 说的是登录、验证这一关，没看见，或者是猜的，不是要的那个答案。 */
const NOT_THE_ANSWER = new RegExp(
  [
    "验证|扫码|二维码|登录[页框窗]|锁定|只有登录|(?:重新|先|请)登[录陆]|(?:账号|密码)[^，。\\n]{0,4}缺|过期|失效|作废|拒绝|拦|权限|不可见|不(?:让|给|允许|公开|对外)|(?:只有|仅有?|仅限|只对)[^，。]{0,8}(?:可见|能看|可看|可查|查看|开放|评分)|会员(?:可见|专享|才|可看)",
    "(?:登录|登陆|任务|这件活|这次)[^，。\\n]{0,8}(?:取消|结束|到此)|(?:结束|取消)了|已取消|[:：]\\s*(?:登录|登陆)",
    "风控|网络|断网|白屏|弹窗|人机|短信|维护|恢复|游客|不对|空的|停[留在]|第一步|[用走]了 ?\\d+ ?步|计划如下|步骤如下",
    "没(?!关系|问题|变)|未(?!来|成年)|暂缺|暂无|缺失|空白|不详|待(?:查|补|定|确认)|(?:只|仅)(?:读|看|查|取|统计)了?",
    "应该(?:是|已经)|大概|估计|照平时|可能|也许|或许|猜|推[算测断]|大约|大致|差不多|为准|往年|通常|一般(?:来说|是)|按(?:上[周月次]|以往|经验|平时|惯例|照?往常)",
    "\\b(?:40[134]|50[0-4])\\b(?! ?(?:[单元个件条人份笔块家次天吨米万]|公里|%))",
    "\\b(?:log(?:ged)? ?in|sign(?:ed)?[- ]?in|cancel+ed|skipped|did not|(?:did|was|were|have|has|is|are|does|do|wo)n't|not|no results?|forbidden|denied|expired|access|captcha|verif\\w*|private|password|blocked|unknown|unavailable|missing|probably|maybe|perhaps|likely|guess\\w*|estimate\\w*|assum\\w*|based on|roughly|usually)\\b",
  ].join("|"),
  "i",
);

/** 什么都没查到。问的就是有没有、有多少，这才是答案。 */
const FOUND_NOTHING = /(?:查|找|搜)到 ?(?:了 ?)?(?:0|零) ?[条个份笔封家项]/;
const ASKS_WHETHER = /有没有|有无|是否|是不是|吗|多少|几[个条份笔封家项]/;

/** 问的是一个数目，话里就得有数目。 */
const ASKS_A_NUMBER =
  /多少|几[个点号天次家位月楼层条件度岁年种分折站单份]|多[久长远高重贵]|[价油房金股票]价|价格|报价|汇率|余额|库存|销量|销售额|营业额|电话|号码|how (?:much|many|long|far)|price|rate\b|balance/i;
const HAS_A_NUMBER =
  /\d|[零一二两三四五六七八九十百千万半][个点号天次家位月楼层条件度岁年种分折站单份元块百千万]|免费/;

/** 问「有没有」的那样东西。 */
const whether = (ask: string) =>
  /有没有[^，。；？?\n]{0,6}?([\u4e00-\u9fff]{1,2})(?=[，,。；;？?\n]|$)/.exec(
    ask,
  )?.[1];

/** 问有没有，答没有：就是答案，不是没看到。 */
function withoutPlainNo(ask: string, words: string): string {
  const thing = whether(ask);
  return thing
    ? words.replace(
        new RegExp(
          `(?:目前|今天|现在|近\\S{1,4})?(?:没有|暂无|无)[^，。；\\n]{0,6}${thing}`,
        ),
        `${thing}的答案是：无`,
      )
    : words;
}

/** 交代里这些话不是在说要的是什么。 */
const NOT_THE_SUBJECT = new RegExp(
  `${WHERE}|告诉我|跟我说|帮我|请问|谢谢|麻烦|一[下共]|多少|什么|怎么样?|如何|有没有|是不是|是否|为什么|哪|几|[查看找搜算请的吗呢了]|\\b(?:what|which|who|when|where|how|why|whether|much|many|long|is|are|was|were|does|did|the|my|our|this|that|please|check|find|out|look|up|tell|me|log|sign|in|to|for|of|on|at|and)\\b`,
  "gi",
);

/** 说的是要的那件事。进不去、断了网、报了错的，说的是别的事：那样的话列不完，就看它提没提要的东西。 */
function speaksOfIt(ask: string, words: string): boolean {
  const said = words.replace(/\s+/g, "").toLowerCase();
  const subject = ask.replace(NOT_THE_SUBJECT, " ").toLowerCase();
  const names = (subject.match(/\p{Script=Han}{2,}/gu) ?? []).flatMap((run) =>
    Array.from({ length: run.length - 1 }, (_, at) => run.slice(at, at + 2)),
  );
  names.push(...(subject.match(/[a-z][a-z0-9]+/g) ?? []));
  const thing = whether(ask);
  if (thing) names.push(thing);
  return (
    names.length === 0 ||
    names.some((name) => said.includes(name)) ||
    // 只答了那个数、那个天气、那个缘由、那句译文。
    (ASKS_A_NUMBER.test(ask) && /^\D{0,3}\d|[$€£¥] ?\d/.test(words)) ||
    (/多少钱|[价费]/.test(ask) && /\d ?[元块万]/.test(words)) ||
    (/单/.test(ask) && /[\d一二两三四五六七八九十百千万] ?单/.test(words)) ||
    (/天气|气温|温度|weather/i.test(ask) &&
      /晴|阴|多云|[雨雪]|\d ?(?:度|℃|°)|sunny|rain|cloud/i.test(words)) ||
    (/吗|有没有|是不是|是否/.test(ask) &&
      /^(?:是的?|对|不?会|有|没有|到了|开|在)[^，,。：:]{0,4}[，,。：:]/.test(
        words,
      )) ||
    (/为什么|为啥|why/i.test(ask) && /因为|由于|because/i.test(words)) ||
    /翻译|translate/i.test(ask)
  );
}

/** 员工这样说，是不是把 `ask` 要的答复完整说了出来。看不准的都答不是。 */
export function answersInFull(ask: string, said: string): boolean {
  const from = ask.lastIndexOf(WHOLE_JOB);
  // 流程里后面跟着的整件事只是交代来由，只看有没有要动手的意思。
  const step = from < 0 ? ask : ask.slice(0, from);
  if (WANTS_MORE.test(ask) || DOES_SOMETHING.test(step) || !onlyAsks(step))
    return false;
  const lines = said
    .trim()
    .replace(PERSON_DID_NOT, "")
    .split(/(?<=[。！!；;?？\n])/)
    .map((line) => line.trim())
    .filter(Boolean);
  while (lines.length > 1 && OFFER.test(lines.at(-1) as string)) lines.pop();
  // 网址不是答案。
  const words = withoutPlainNo(
    step,
    lines.join("\n").replace(/https?:\/\/[^\s，。）)]+/g, ""),
  );
  return (
    SAYS_SOMETHING.test(words) &&
    speaksOfIt(step, words) &&
    (!ASKS_A_NUMBER.test(step) || HAS_A_NUMBER.test(words)) &&
    !FALLS_SHORT.test(words) &&
    !BROKEN_OFF.test(words) &&
    (!ENDS_ON_A_NUMBER.test(words) || WHOLE_NUMBER.test(words)) &&
    !NOT_THE_ANSWER.test(words) &&
    (!FOUND_NOTHING.test(words) || ASKS_WHETHER.test(step))
  );
}
