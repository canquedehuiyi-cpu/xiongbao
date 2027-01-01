/**
 * 「要的就是一句话」认得出来的说法，和答它的话该有的样子。
 *
 * 人会叫员工做的事列不完，没进去、猜的、别的日子的那些话也列不完，所以两头都不靠排除：每个词都在这里列得出来才算认得出，
 * 多一个字就不算。加词的时候别放动手的（上架、补、发、交、推迟），也别放能当动手讲的（通知、安排、预约、评价、核对、
 * 新增、占）。
 */

const list = (words: string) => words.split("|");
const any = (words: readonly string[]) =>
  words.toSorted((a, b) => b.length - a.length).join("|");

interface Vocabulary {
  words: ReadonlySet<string>;
  longest: number;
  /** 数目、日期、名字这样有样子的。 */
  shapes: readonly RegExp[];
}

const vocabulary = (
  words: readonly string[],
  shapes: readonly string[],
): Vocabulary => ({
  words: new Set(words),
  longest: Math.max(...words.map(({ length }) => length)),
  shapes: shapes.map((shape) => new RegExp(shape, "y")),
});

/** 整句都由认得的词接成，一个字也不剩。 */
function spelled(text: string, known: Vocabulary): boolean {
  const reached = new Set([0]);
  for (let at = 0; at < text.length; at++) {
    if (!reached.has(at)) continue;
    for (let size = 1; size <= known.longest; size++)
      if (known.words.has(text.slice(at, at + size))) reached.add(at + size);
    for (const shape of known.shapes) {
      shape.lastIndex = at;
      const found = shape.exec(text)?.[0].length;
      if (found) reached.add(at + found);
    }
  }
  return reached.has(text.length);
}

const NUMBER =
  "(?:\\d+(?:\\.\\d+)?[万亿千百]?|[零一二两三四五六七八九十百千万]+)";
const CLOCK = `(?:凌晨|早上|上午|中午|下午|傍晚|晚上)?(?:\\d{1,2}:\\d{2}|(?:\\d{1,2}|[一二两三四五六七八九十]{1,3})点(?:半|整|\\d{1,2}分?)?)`;
const DATE =
  "(?:(?:\\d{4}年)?\\d{1,2}月\\d{1,2}[日号]|\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|[这本下上]?个?(?:周|星期|礼拜)[一二三四五六日天])";
/** 「2027 年」是哪一年，不是多久。 */
const LASTING = `(?<![\\d.])(?:\\d{1,3}(?:\\.\\d)?|[一二两三四五六七八九十半]+)(?:(?:到|至|-|~)\\d{1,3})?(?:分钟|个?小时|个?工作日|天|周|个月|年)`;

/** 说的是哪一段日子：一组里的是同一段。 */
const DAYS = [
  "今天|今早|今晚|今日",
  "明天|明早|明晚|明日",
  "后天",
  "昨天|昨晚|昨日",
  "前天",
  "本周|这周|这个星期",
  "上周|上个星期",
  "下周|下个星期",
  "周末",
  "本月|这个月",
  "上月|上个月",
  "下月|下个月",
  "本季度|这个季度",
  "上季度|上个季度",
  "今年",
  "去年",
  "明年",
  "最近",
  "元旦",
  "春节",
  "清明",
  "五一",
  "端午",
  "中秋",
  "国庆",
].map(list);
const LATELY = `(?:最近|近|过去)${NUMBER}(?:天|周|个月|年)`;
const NOW = list("现在|目前|当前|早上|上午|中午|下午|晚上|全天|白天|夜里");

const PLACES = list(
  "北京|上海|天津|重庆|广州|深圳|杭州|南京|苏州|无锡|宁波|温州|嘉兴|绍兴|金华|合肥|福州|厦门|泉州|南昌|济南|青岛|烟台|郑州|洛阳|武汉|长沙|佛山|东莞|珠海|中山|惠州|南宁|桂林|海口|三亚|成都|贵阳|昆明|大理|丽江|拉萨|西安|兰州|西宁|银川|乌鲁木齐|石家庄|唐山|太原|呼和浩特|沈阳|大连|长春|哈尔滨|香港|澳门|台北|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆|义乌",
);

/** 说得上「多少」「什么时候」的东西：一组里的答哪个都行。 */
const THINGS = [
  "订单|单子",
  "商品|产品|新品|库存|存货|仓库",
  "快递|包裹|物流|运单|快件",
  "客户|顾客|买家|用户|会员|粉丝|访客",
  "评论|差评|好评|中评|留言|投诉",
  "消息|邮件|短信",
  "会议|日程",
  "活动|优惠|优惠券",
  "机票|车票|火车票|高铁票|门票",
  "高铁|火车|飞机|航班",
  "酒店|房间",
  "餐厅|饭店",
  "药店|医院",
  "银行|超市|商场|公司|店铺|网店|分店",
  "员工|供应商|客服|房东",
  "发票|合同|报告|文章|新闻|公告|项目",
  "账单|账户|账号|银行卡|信用卡|公积金|社保",
  "套餐|流量",
  "车位|停车位|座位|空位|会议室",
  "条款|违约条款",
  "美元",
  "欧元",
  "日元",
  "港币",
  "英镑",
  "顺丰",
  "中通",
  "圆通",
  "申通",
  "韵达",
].map(list);

/** 要的是一样现成的数目。一组里的是同一样。 */
const MONEY_NAMES = [
  "价格|单价|售价|报价|原价|现价|总价|房价|油价|金价|股价|菜价|票价|电价|水价",
  "运费",
  "电费",
  "水费",
  "燃气费|煤气费",
  "物业费|房租",
  "手续费|服务费",
  "年费|月费|学费|话费|费用",
  "余额",
  "营业额|销售额|成交额|交易额|收入",
  "支出|成本",
  "利润|毛利",
  "工资|奖金",
  "金额|总额",
].map(list);
const RATE_NAMES = [
  "税率",
  "利率",
  "转化率",
  "退货率|退款率",
  "好评率",
  "点击率|打开率",
  "出勤率",
  "毛利率|利润率",
  "占比|比例",
].map(list);
const COUNT_NAMES = [
  "库存|存货",
  "销量",
  "订单数|订单量|订单数量",
  "访问量|浏览量|访客数",
  "用户数|会员数|粉丝数|人数",
  "评论数",
  "数量|总数",
].map(list);
const SCORE_NAMES = list("汇率|积分|评分");
const TIME_NAMES = list(
  "到期时间|到期日|到期日期|截止时间|截止日期|开始时间|结束时间|会议时间|开会时间|营业时间|上班时间|下班时间|开门时间|关门时间|发货时间|到货时间|送达时间|有效期|保质期",
);
const PHONE_NAMES = [
  "电话|电话号码|联系电话|手机号|手机号码",
  "税号",
  "单号|快递单号|运单号",
].map(list);
const ADDRESS_NAMES = [
  "注册地址",
  "办公地址",
  "收货地址",
  "退货地址",
  "地址",
].map(list);
const ADDRESS =
  "(?:[\\u4e00-\\u9fff]{2,8}?(?:省|市|区|县|镇|街道)){0,4}[\\u4e00-\\u9fff]{1,8}(?:路|街|大道|巷|弄)\\d+号(?:[A-Za-z\\d\\u4e00-\\u9fff]{0,10}(?:楼|层|室|座|单元))?";

/** 到了什么地步，只跟在问话和答话里。一组里的是同一回事：问开门，答关门不算。 */
const EVENTS_BY_KIND = [
  "开门|营业|开始|上班|上课|开会|开学|开售|上市",
  "关门|下班|结束|截止|到期|过期|逾期",
  "放假",
  "发货|出发|起飞",
  "到货|到账|到|送到|送达|签收|落地",
  "下雨|下雪",
  "考试",
  "有货|缺货",
  "欠费",
  "包邮",
].map(list);
const EVENTS = EVENTS_BY_KIND.flat();
/** 只问得出「什么时候」的。「今天退房吗」可能是叫人去退。 */
const ONLY_WHEN = list("入住|退房|发布|上线|直播|检票|登机|放学");
const SKY = list(
  "晴|晴天|多云|阴|阴天|有雨|小雨|中雨|大雨|暴雨|阵雨|雷阵雨|雨|有雪|小雪|中雪|大雪|雪|雨夹雪|有雾|雾|霾|大风|下雨|下雪",
);
const STAGES = list(
  "已发货|未发货|待发货|已揽收|已出库|已签收|待签收|运输中|派送中|配送中|已送达|在路上|待付款|已付款|已完成|已到账|未到账",
);

const SURNAMES =
  "王李张刘陈杨赵黄周吴徐孙胡朱高林何郭马罗梁宋郑谢韩唐冯董萧程曹袁邓许傅沈曾彭吕苏卢蒋蔡贾丁魏薛叶阎余潘杜戴夏钟汪田任姜范方石姚谭廖邹熊金陆郝孔白崔康毛邱秦江史顾侯邵孟龙段雷钱汤尹黎易常武乔贺赖龚";
/** 人和东西的名字：姓加称呼，引号里的，字母和编号。 */
const NAMES = [
  `[${SURNAMES}](?:总|经理|老师|医生|先生|女士|律师|工)`,
  `[小老][${SURNAMES}]`,
  "《[^《》\\n]{1,20}》|「[^「」\\n]{1,20}」|“[^“”\\n]{1,20}”",
  "[a-z]?[A-Z][A-Za-z0-9 -]{0,15}|[A-Za-z]{0,6}\\d{5,}",
  "(?:[甲乙丙丁A-Z\\d]|第[一二三四五])款",
];

const SAID_OF_ANYTHING = [
  ...DAYS.flat(),
  ...NOW,
  ...PLACES,
  ...THINGS.flat(),
  ...MONEY_NAMES.flat(),
  ...RATE_NAMES.flat(),
  ...COUNT_NAMES.flat(),
  ...SCORE_NAMES,
  ...TIME_NAMES,
  ...PHONE_NAMES.flat(),
  ...ADDRESS_NAMES.flat(),
  ...list(
    "的|里|中|内|有|还有|还剩|还剩下|剩|剩下|一共|总共|共|到现在|到今天|已经|新|新的|未读|未读的|卖了|卖出了|新增了|收到|收到了|来了|成交了|花了|用了|收了|赚了|多了",
  ),
  ...list(
    "1美元|100日元|1欧元|1英镑|1港币|下一场|下一个|上一场|最早|最早的|最早一班|最晚|末班|人民币|兑",
  ),
  ...list(
    "给我的|给客户的|我的|我们的|咱们的|公司的|店里|店里的|网上|网店的|后台|后台的|他的|她的|他们的|这家|那家|这个|那个|这款|那款|这单|这份|那份|这批|这次|本地|当地|附近|这里|这边|一号店|二号店|三号店|总店",
  ),
];

/** 问的是什么。 */
const TOPIC = vocabulary(SAID_OF_ANYTHING, [
  LATELY,
  DATE,
  CLOCK,
  "\\d{1,2}月(?!\\d)",
  ...NAMES,
]);
const WHEN_TOPIC = vocabulary(
  [...SAID_OF_ANYTHING, ...EVENTS, ...list("寄到|从|要|的一班")],
  [DATE, ...NAMES],
);
/** 拿来讲、拿来比的。 */
const SUBJECT = vocabulary(
  [
    ...SAID_OF_ANYTHING,
    ...list(
      "和|与|跟|、|两个|两款|两家|这两个|这两款|这两家|这篇|这些|下面|以下|上面|内容|要点|重点|结论|情况|原因|优缺点|区别|数据|会议内容",
    ),
  ],
  [LATELY, DATE, "\\d{1,2}月(?!\\d)", ...NAMES],
);

/** 一小句里报出来的东西。 */
const ANSWERED = vocabulary(
  [
    ...SAID_OF_ANYTHING,
    ...EVENTS,
    ...ONLY_WHEN,
    ...SKY,
    ...STAGES,
    ...list(
      "了|有空|没空|退货|退款|放|放假|的一班|要|是|为|都是|共计|合计|总计|占|没有|没|还没|暂无|无|不|不会|会|是的|对|最高|最低|气温|温度|天气|零下|转|刚刚|已|每天|每月|每年|每人|人均|在|于|由|前|后|以前|以后|之前|之后|预计|可以|能|放在|号柜|丰巢|门口|前台|驿站|正在派送|转运中心|分拨中心|集散中心|网点|发往|到达|离开|官网|人|货|票|会|单|号会议室",
    ),
  ],
  [
    LATELY,
    DATE,
    CLOCK,
    LASTING,
    ...NAMES,
    `${NUMBER}(?:个|单|笔|元|块|块钱|角|分|人|位|名|条|封|件|份|张|次|台|箱|盒|瓶|套|双|本|只|支|袋|包|公斤|斤|克|吨|间|家|款|种|页|号|楼|层|级|度|°C|°|%|公里|米)`,
    "[¥$€£]\\d+(?:\\.\\d+)?|-\\d+(?:度|°C|°)|(?:汇率|积分|评分)(?:是|为)?\\d+(?:\\.\\d+)?|7?\\.\\d+",
    "\\d{3,4}(?:-\\d{3,8})+",
    ADDRESS,
  ],
);
/** 答话开头交代从哪儿看来的。 */
const PREFACE = vocabulary(
  [
    ...ANSWERED.words,
    ...list(
      "不用登录|也|也查到|也查到了|查到|查到了|看到|看到了|找到了|查了|查了一下|看了|看了一下|查过了|看过了|查好了|好|好的|好了|我|我从|从|登录|登录了|进了|打开|打开了|网页|页面|网站|系统|公开|公开网页|日历|邮箱|上|显示|写着|写的是|数据|数|如下|结果|结果如下|情况|情况如下|截至|刚",
    ),
  ],
  ANSWERED.shapes.map(({ source }) => source),
);

/** 一样东西问的是什么：`want` 是答话里非有不可的，`today` 是说的日子得对得上。 */
export interface Asked {
  want: RegExp;
  today: boolean;
}

const MONEY = `[¥$€£]\\d|${NUMBER}(?:元|块|角)|免费|包邮`;
const A_DAY = `${DATE}|今天|今晚|明天|明早|明晚|后天|昨天|昨晚|前天`;
/** 问「几点」要有钟点，问「多久」要有多长。 */
const WHEN = (word: string) =>
  /点|开门时间|关门时间|营业时间|班时间/.test(word)
    ? CLOCK
    : /多|几天/.test(word)
      ? LASTING
      : /质期|有效期/.test(word)
        ? `${A_DAY}|${LASTING}`
        : `${A_DAY}|${CLOCK}|${LASTING}(?:以|之)?后`;
const OF_GOODS =
  "件|个|台|箱|盒|瓶|套|双|本|张|份|只|支|袋|包|公斤|斤|克|吨|款|种";
const UNITS = "单|笔|人|位|名|条|封|次|间|家|页|度|公里|级";

/** 数的是什么，就得是那样东西的数。 */
function counted(what: string, unit?: string): string {
  if (unit && /[钱元块]/.test(unit)) return MONEY;
  if (/订单|单子/.test(what) || (unit && /[单笔]/.test(unit)))
    return `${NUMBER}(?:单|笔|个(?!人|客|会|商))|没有(?:新的?)?(?:订单|单子)`;
  if (/库存|存货|销量|商品|产品|新品|货/.test(what) || unit === "件")
    return `${NUMBER}(?:${OF_GOODS})|没有?货|没有库存`;
  if (/客户|顾客|买家|用户|会员|粉丝|访客|员工|人/.test(what + (unit ?? "")))
    return `${NUMBER}(?:人|个|位|名)`;
  if (unit && unit !== "个") return `${NUMBER}${unit}`;
  return `${NUMBER}(?:${OF_GOODS}|${UNITS})`;
}

const named = (names: readonly string[]) =>
  new RegExp(
    `^(.*?)(${any(names)})(?:一共|总共|现在)?(?:还有|还剩|有|是)?(多少|什么时候|几点|几号|哪天|什么|哪里|在哪里?|在哪儿)?$`,
  );
const wants = (want: string, today = true): Asked => ({
  want: new RegExp(want),
  today,
});
const NAMED: readonly [RegExp, (name: string) => Asked][] = [
  [named(MONEY_NAMES.flat()), () => wants(MONEY)],
  [named(RATE_NAMES.flat()), () => wants("\\d%")],
  [named(COUNT_NAMES.flat()), (name) => wants(counted(name))],
  [named(SCORE_NAMES), () => wants("\\d")],
  [named(TIME_NAMES), (name) => wants(WHEN(name), false)],
  [named(PHONE_NAMES.flat()), () => wants("\\d{5,}|\\d{3,4}-\\d{3,}", false)],
  [named(ADDRESS_NAMES.flat()), () => wants(ADDRESS, false)],
];

const HOW_MANY = new RegExp(
  `^(.*?)(?:多少(钱|元|块|${OF_GOODS}|${UNITS})?|几(${OF_GOODS}|${UNITS}))(.*)$`,
);
const WHEN_IS = new RegExp(
  `^(.+?)是?(什么时候|几点钟?|哪一?天|几号|几月几号|多久|多长时间|多少天|几天)(?:能|会|可以)?(?:${any([...EVENTS, ...ONLY_WHEN])})?$|^(.+?)放(?:几|多少)天假$`,
);
const HAS = /^(.*?)有没有(.+)$|^(.*?)还?有(.+?)(?:吗|没有?|么)$/;
const IS_IT = new RegExp(
  `^(.*?)(?:是不是|是否|会不会)?(?:已经)?[会在]?(有空|${any(EVENTS)})了?(?:吗|没有?|么)$|^(.*?)(?:是不是|是否|会不会)(?:已经)?(${any(EVENTS)})了?$`,
);
const WEATHER =
  /^(.*?)的?(天气预报|天气|气温|温度)(?:怎么样|如何|是?多少度?|几度)?$/;
const WHEREABOUTS =
  /^(.*?(?:快递|包裹|物流|运单|快件|订单|\d{5,}))(?:现在)?(?:到哪[儿里]?了|的?(?:状态|进度|物流信息|物流状态|物流进度)(?:怎么样了?|如何|是什么)?)$/;

const known = (text = "") => spelled(text, TOPIC);
/** 单说一个字的，只在「有没有」「几个」后面认。 */
const A_THING = /^(?:货|票|车位|空位|退货|退款|换货)$/;

/** 有没有那样东西：说的得是它，或者只答一个「有」「没有」。 */
function hasOrNot(thing: string): string {
  const names = any([
    ...(THINGS.find((words) => words.some((word) => thing.includes(word))) ??
      []),
    thing.replace(/^(?:新的?|未读的?)/, ""),
  ]);
  const times = any([...DAYS.flat(), ...NOW, "还", "已经"]);
  return `(?:有|暂无|^无|\\d).*(?:${names})|(?:${names}).*有|^(?:${times})*(?:有|没有|暂无)了?$|^(?:${times}|有)*${counted(thing)}$`;
}

/** 一小句问的是什么；认不出的答 null。`led`：前面带着「查」「看」「告诉我」。 */
export function askedBy(part: string, led: boolean): Asked | null {
  const sky = WEATHER.exec(part);
  if (sky && known(sky[1]))
    return wants(/温/.test(sky[2] as string) ? `${NUMBER}(?:度|°)` : any(SKY));
  for (const [shape, asked] of NAMED) {
    const found = shape.exec(part);
    // 「今天的营业额」前面带着「看看」，或者后面带着「多少」，才是在问。
    // 「找供应商报价」是叫他去要一份，「供应商的报价」才是。
    if (found?.[2] === "报价" && !found[3] && !/的$/.test(found[1] as string))
      continue;
    if (found && (led || found[3]) && known(found[1]))
      return asked(found[2] as string);
  }
  const many = HOW_MANY.exec(part);
  if (many) {
    const [, before = "", much, some, after = ""] = many;
    // 「再进几件」「延长几天」：前面的字认不出来，就不是在问。
    if (
      (led || before || /[钱元块]/.test(much ?? "")) &&
      known(before) &&
      (known(after) || A_THING.test(after))
    )
      return wants(counted(before + after, much ?? some));
  }
  const when = WHEN_IS.exec(part);
  if (when && spelled((when[1] ?? when[3]) as string, WHEN_TOPIC))
    return wants(WHEN(when[2] ?? "几天"), false);
  const has = HAS.exec(part);
  const thing = has?.[2] ?? has?.[4];
  if (
    has &&
    thing &&
    known(has[1] ?? has[3]) &&
    (known(thing) || A_THING.test(thing))
  )
    return wants(hasOrNot(thing));
  const event = IS_IT.exec(part);
  const then = event?.[2] ?? event?.[4];
  if (event && then && known(event[1] ?? event[3]))
    return wants(
      `${then}|^(?:是的|对|${then[0]}了|没有?)$${/[雨雪]/.test(then) ? `|${any(SKY)}` : ""}`,
      false,
    );
  const now = WHEREABOUTS.exec(part);
  return now && known(now[1])
    ? wants(
        `${any(STAGES)}|正在派送|(?:在|到达|离开|到了?)[^,]{2,8}(?:转运中心|分拨中心|集散中心|网点|驿站)`,
        false,
      )
    : null;
}

/** 问的是谁的电话、地址：那个人的名字。 */
export const personIn = (ask: string): string | undefined =>
  new RegExp(
    `(?:^|[查看找下的户工人\\n,])([${SURNAMES}][\\u4e00-\\u9fff]{1,2})的?(?:${any([...PHONE_NAMES.flat(), ...ADDRESS_NAMES.flat()])})`,
  ).exec(ask)?.[1];

/** 讲、比较、翻译一样东西：答的是一段话。 */
export const isToBeTold = (part: string): boolean => {
  const found = /^(?:总结|概括|归纳|分析|对比|比较)(?:一下)?(.+)$/.exec(
    part,
  )?.[1];
  if (found) return spelled(found, SUBJECT);
  return (
    /^(?:(?:解释|介绍|说说|讲讲)(?:一下)?)?什么(?:是|叫)(?!.*[发写改交买填删传送给做办订存打去叫让把并再后下上加退付转贴推提催约签处解重弄])[\p{Script=Han}A-Za-z0-9]{1,8}$/u.test(
      part,
    ) ||
    /^(?:(?:把|将)?(?:这|那|下面|以下|上面)的?[一几]?(?:段|句|篇|些|封)?(?:话|文字|内容|文章|句子|邮件|消息|资料|说明)?翻译成(?:英文|中文|日文|韩文|法文|德文|英语|日语)|翻译成(?:英文|中文|日文|韩文|法文|德文|英语|日语)|翻译(?:一下)?(?:这|那|下面|以下|上面)的?[一几]?(?:段|句|篇|些|封)?(?:话|文字|内容|文章|句子|邮件|消息|资料|说明)?)$/.test(
      part,
    )
  );
};

export const isPreface = (clause: string) => spelled(clause, PREFACE);

type Groups = readonly (readonly string[])[];
const PERIODS: Groups = [...DAYS, ["近", "过去"]];
/** 问的没说是哪一段日子，答的只能是眼下这一段。 */
const THIS_PERIOD = ["今天", "本周", "本月", "本季度", "今年", "最近"].map(
  (day) => PERIODS.findIndex((words) => words.includes(day)),
);
/** 只问了「多少钱」的，答价钱、收了多少、花了多少都行，答余额、工资不是。 */
const A_PRICE = ["价格", "运费", "年费", "营业额", "支出", "金额"].map((name) =>
  MONEY_NAMES.findIndex((words) => words.includes(name)),
);
/** 每一行是一个方面：问到了的，答的得是同一组；没问到的，答什么都行，或者只能是后面那几组。 */
const MUST_AGREE: readonly [Groups, (readonly number[])?][] = [
  [PLACES.map((place) => [place])],
  [THINGS],
  [MONEY_NAMES, A_PRICE],
  [RATE_NAMES],
  [COUNT_NAMES],
  [PHONE_NAMES],
  [ADDRESS_NAMES],
  [EVENTS_BY_KIND],
];

/** 长的先认：「到期」里没有「到」。 */
const groupsIn = (text: string, groups: Groups) => {
  const word = new RegExp(any(groups.flat()), "g");
  return [...text.matchAll(word)].map(([found]) =>
    groups.findIndex((words) => words.includes(found)),
  );
};
const A_NAME = new RegExp(NAMES.join("|"), "g");
const namesIn = (text: string) => text.match(A_NAME) ?? [];

/** 离得最近的那一小句说的：「昨天的订单：32 单」里的 32 单是昨天的。 */
function toldOf<T>(
  clauses: readonly string[],
  at: number,
  of: (clause: string) => readonly T[],
): readonly T[] {
  for (let i = at; i >= 0; i--) {
    const found = of(clauses[i] as string);
    if (found.length > 0) return found;
  }
  return [];
}

/** 第 `at` 小句是不是 `ask` 里这一问的答案：字字认得，样子对，说的也是那段日子、那个地方、那样东西。 */
export function isAnswer(
  ask: string,
  { want, today }: Asked,
  clauses: readonly string[],
  at: number,
): boolean {
  const clause = clauses[at] as string;
  if (!want.test(clause) || !spelled(clause, ANSWERED)) return false;
  // 「已付款 28 单」「预计 30 单」答的不是一共多少。
  if (
    today &&
    (/预计/.test(clause) ||
      STAGES.some((stage) => clause.includes(stage) && !ask.includes(stage)))
  )
    return false;
  const agrees = (groups: Groups, unasked?: readonly number[]) => {
    const asked = groupsIn(ask, groups);
    const right = asked.length > 0 ? asked : unasked;
    const told = toldOf(clauses, at, (text) => groupsIn(text, groups));
    return (
      !right || told.length === 0 || told.some((one) => right.includes(one))
    );
  };
  const named = namesIn(ask);
  // 要的就是号码时，号码不是名字。
  const called = toldOf(clauses, at, (text) =>
    namesIn(text).filter((one) => !want.test(one)),
  );
  return (
    agrees(PERIODS, today ? THIS_PERIOD : undefined) &&
    MUST_AGREE.every(([groups, unasked]) => agrees(groups, unasked)) &&
    (named.length === 0 ||
      called.length === 0 ||
      called.some((one) =>
        named.some((name) => name.includes(one) || one.includes(name)),
      ))
  );
}

/** 停在这一小句上，是说完了：字字认得，又落在一个带单位的数目、一个日子或者一种天气上。 */
export const endsWhole = (clause: string): boolean =>
  spelled(clause, ANSWERED) &&
  (/\d{5,}$|\d{3,4}-\d{3,}$/.test(clause) ||
    /[^\d是为有和在由的:]$/.test(clause)) &&
  new RegExp(
    `${MONEY}|${DATE}|${CLOCK}|${LASTING}|${NUMBER}(?:${OF_GOODS}|${UNITS})|\\d{5,}|\\d{3,4}-\\d{3,}|\\d%|${any(SKY)}|${any(STAGES)}|有`,
  ).test(clause);
