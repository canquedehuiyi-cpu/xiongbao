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

/** 交代的那句外面包着的说明：定时的、自动任务的、流程派下来的一步。前面几步的产出、随触发送来的内容也不是交代。 */
function askIn(text: string): string {
  const said = readFiring(text) ?? text;
  const automation =
    /^自动任务「([\s\S]*?)」已触发，请(?:按以下要求执行：\n\n([\s\S]*)|完成这项任务。[\s\S]*)$/.exec(
      said,
    );
  return (automation ? (automation[2] ?? automation[1] ?? "") : said)
    .replace(/^这是组里一次流程派给你的一个步骤[^\n]*\n\n/, "")
    .split(
      /\n\n(?:前面步骤的产出：|此步骤的输入：|注意：|这次由(?:事件入口|API 调用)触发)/,
    )[0] as string;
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

/** 模型到了长度上限，话被截断了（`RUN_FINISHED` 带的 `finishReason`）。 */
export const cutShort = (events: readonly BaseEvent[]): boolean =>
  events.some(
    (event) =>
      event.type === EventType.RUN_FINISHED &&
      (event as { metadata?: { finishReason?: unknown } }).metadata
        ?.finishReason === "length",
  );

/** 问、查、看、算、比、讲。 */
const WANTS_WORDS =
  /[?？]|什么|多少|哪|谁|[几](?:个|点|号|天|次|家|位|月)|怎么|为啥|是不是|是否|有没有|查|看|找|搜|了解|告诉我|跟我说|说说|说一下|讲|介绍|解释|总结|概括|归纳|汇总|统计|分析|比较|对比|算|估|翻译|列出|列一下|推荐|建议|评价|核对|调研|\b(?:what|which|who|when|where|how|why|check|look|find|search|tell me|summari[sz]e|compare|translate)\b/i;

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
  /\d|[:：][\s\S]{4,}|(?:查|看|找|搜|算)(?:到|出)|结果是|答案是|一共|总共|分别是|如下/;

/** 开头先交代一句本人没来、没登录，说的不是活做得怎么样。后面说的另看。 */
const PERSON_DID_NOT =
  /^(?:好的?[，,。])?\s*(?:你|您|本人)?(?:刚才|这次)?(?:没有?|未|取消了?|不(?:用|必|需要))[^，,。；;：:\n]{0,8}(?:登录|登陆|接管|批准|同意|处理|到电脑前)[^，,。；;：:\n]{0,6}[，,。；;]/;

/** 末尾客气一句「还要别的就说」：话已经说完了。 */
const OFFER =
  /^(?:如果|如|若|要是|需要|要不要|想|还需要|还想|有需要|有别的|随时)[^\n]*(?:告诉我|跟我说|说一声|叫我|找我|随时|我(?:可以|再|来)|吗|即可|就行)[^\n]*$/;

/** 说的是在哪儿看，自己不是一件事。「到了」「打开自动续费」不是。 */
const ONLY_WHERE =
  /^(?:请|麻烦|帮我|先|再|你|您)*(?:登录|登陆|打开|进入?|到(?!了|账|货|期)|去)[^，。点按选]{0,10}(?:后台|网站|网页|官网|页面|系统|平台|公众号|邮箱|淘宝|京东)(?:里|上)?$|^(?:please )?(?:log|sign) ?in(?:to)?(?: to)?[\w .'-]{0,30}$/i;

/** 客气话，和「有的话」这样自己不说事的半句。 */
const SAYS_NOTHING =
  /^(?:谢谢|多谢|辛苦了?|麻烦了|拜托了?|好吗|可以吗|行吗|thanks?(?: you)?|please)$|^(?:请|麻烦|帮我|你|您)+$/i;

/** 每一小句都得是要一句话。有一句认不出来的，可能就是要动手：认不出的动作列不完，宁可漏。 */
function everyPartWantsWords(ask: string): boolean {
  // 流程里后面跟着的整件事只是交代来由，照旧只看有没有要动手的词。
  const parts = (ask.split("\n\n")[0] as string)
    .split(/[，,。；;！!\n]|然后|接着|并且|\b(?:and then|and|then)\b/i)
    .map((part) => part.trim())
    .filter((part) => part && !SAYS_NOTHING.test(part));
  return parts.every((part) => WANTS_WORDS.test(part) || ONLY_WHERE.test(part));
}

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
    `都(?!有|是|在|说|讲|能|会|要|去|来|用|卖|包|写|买|做了|谁|哪|什么|多少|怎么|没|不|市|${ASKS})`,
    "给(?!我|出|了|的|过)",
    `(?<!${ASKS}|想问|请问|[有断停慢卡过等想])一下(?!子)`,
    "(?:打|做|弄|搞|点|留|拉|开|贴|画|补|换|加)个",
    "掉(?!了?(?:多少|什么|几|线|电|价|的|没))",
    "(?:换|改|调|变|设|升|降|弄|做|搞|转|拼|合|缩|剪|标|统计|整理|归)成",
    "截(?:个|张)?(?:图|屏)|[张幅][^，。；\\n]{0,8}图|给我[^，。；\\n]{0,6}[图表]|点(?:击|开|选|赞)|按下|勾选|切换|重置|作废|禁用|停机|拉黑|屏蔽|收藏|接单|结账|询价|问价|砍价|充\\s*\\d|转\\s*\\d|拖(?:到|进|动)|腾出|空出|加上(?:他|她|管|好友)|挪",
    "\\b(?:check ?out|put|call|click|share|remove|merge|mark|switch|give me an?|move|reserve|restart|close|message|turn (?:on|off)|refund|renew|reset|add|disable|enable|block|approve|reject|fix|print|set|change|start|stop|forward|invite|notify|ask)\\b",
  ].join("|"),
  "i",
);

/** 停在半句上：冒号、逗号、顿号，或者没有收尾的标点又停在数字、列表号、刚起头的一两个字上。 */
const BROKEN_OFF =
  /(?:[:：，,、]|\d[.、]?|[（(「『"“]|\d[^，。、]*[，、][\u4e00-\u9fff]{1,2})$/;

/** 说的是登录、验证这一关，不是要的那个答案。 */
const ABOUT_THE_DOOR =
  /验证码|登录页|锁定|只有登录|(?:账号|密码)[^，。\n]{0,4}缺|没(?:有)?(?:点|办|续|登)|(?:登录|登陆|任务|这件活|这次)[^，。\n]{0,8}(?:取消|结束|到此)|(?:结束|取消)了|已取消|[:：]\s*(?:登录|登陆)|\b(?:40[134]|50[0-4])\b(?! ?(?:[单元个件条人份笔块家次天吨米万]|公里|%))|应该(?:是|已经)|大概率|估计|照平时|\b(?:log ?in|sign[- ]?in|cancel+ed|skipped|did not|didn't|no results?|forbidden|not found)\b/i;

/** 什么都没查到。问的就是有没有、有多少，这才是答案。 */
const FOUND_NOTHING = /(?:查|找|搜)到 ?(?:了 ?)?(?:0|零) ?[条个份笔封家项]/;
const ASKS_WHETHER = /有没有|有无|是否|多少|几[个条份笔封家项]/;

/** 员工这样说，是不是把 `ask` 要的答复完整说了出来。看不准的都答不是。 */
export function answersInFull(ask: string, said: string): boolean {
  if (!WANTS_WORDS.test(ask) || WANTS_MORE.test(ask)) return false;
  if (!everyPartWantsWords(ask)) return false;
  if (DOES_SOMETHING.test(ask.split("\n\n")[0] as string)) return false;
  const lines = said
    .trim()
    .replace(PERSON_DID_NOT, "")
    .split(/(?<=[。！!；;?？\n])/)
    .map((line) => line.trim())
    .filter(Boolean);
  while (lines.length > 1 && OFFER.test(lines.at(-1) as string)) lines.pop();
  // 网址不是答案。
  const words = lines.join("\n").replace(/https?:\/\/[^\s，。）)]+/g, "");
  return (
    SAYS_SOMETHING.test(words) &&
    !FALLS_SHORT.test(words) &&
    !BROKEN_OFF.test(words) &&
    !ABOUT_THE_DOOR.test(words) &&
    (!FOUND_NOTHING.test(words) || ASKS_WHETHER.test(ask))
  );
}
