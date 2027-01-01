/**
 * 交代的本来就只是要一个答复，员工也把答复完整说了出来：话就是成果，不能因为没有文件、没有改动就记成没做完。
 *
 * 只在一种情形下问（`threads/postgres-runner.ts`）：等本人的那一步他没来、取消了或不批准，员工接着做了一轮，没有交东西，
 * 也没有做过可能改动了什么的事。这时说的是「没登录上」还是答案，从事件里看不出来，只能看交代的话和说的话。
 *
 * 不再问一次模型，所以宁可漏、不可错：交代的每一小句、答案和答案前面的每一句，都得用 `plain-words.ts` 里列出来的说法认得
 * 出，日子、地方、东西、人名也得对得上；答案后面的话有一点没做成、还要等人、没说完的意思，也不算。认不出的照旧按实际结果
 * 记没做完，话仍然在对话里。算上的也只是待查收，由本人看过才算完。
 */
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { readFiring } from "@xiongbao/shared/routine-firing";
import {
  type Asked,
  askedBy,
  endsWhole,
  isAnswer,
  isPreface,
  isToBeTold,
  personIn,
} from "./plain-words";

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

/** 没做成、只做了一半、还要等人、还没说完，或者这一轮到此为止。 */
const FALLS_SHORT =
  /没(?:有)?(?:能|法|办法|做|查|找|看|拿|取|读|打开|登|成功|完成|弄|搞|发|处理|权限|得到|收到|等到|连上|进|加载|结果|数据|信息)|未(?:能|登录|登陆|完成|成功|找到|查到|获取|读取|发送|执行)|无法|不能|[查找打看登进连读取拿搜做点]不(?:到|出|着|开|见|上|进|去|了|成|动)|失败|出错|报错|错误|被拒|超时|需要(?:你|您|本人|先|登录|授权|批准|账号)|(?:请|麻烦|等|得|要)(?:你|您|本人)|(?:登录|登陆|授权|批准|确认)(?:以?后|之后|了?才|了?再)|才能|稍后|稍等|正在|接下来|我(?:会|将|去|再|来|这就|马上|现在|准备|打算|可以)|我先(?!查了|看了|从|在|按|用)|还(?:没|差|需|要|得|缺|不)|抱歉|对不起|不好意思|不(?:确定|清楚|知道|完整|全)|(?:一|大?)部分|到这里|先这样|停(?:下|止|了)|不(?:再|做了)|跳过|放弃|[?？]|\b(?:cannot|can't|couldn't|could not|unable|failed|sorry|please|not able|need you|I will|I'll)\b/i;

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

/** 开头先交代一句本人没来、没登录，说的不是活做得怎么样。后面说的另看。 */
const PERSON_DID_NOT =
  /^(?:好的?[，,。])?\s*(?:你|您|本人)?(?:刚才|这次)?(?:没有?|未|取消了?|不(?:用|必|需要))[^，,。；;：:\n]{0,8}(?:登录|登陆|接管|批准|同意|处理|到电脑前)[^，,。；;：:\n]{0,6}[，,。；;]/;

/** 末尾客气一句「还要别的就说」：话已经说完了。 */
const OFFER =
  /^(?:如果|如|若|要是|需要|要不要|想|还需要|还想|有需要|有别的|随时)[^\n]*(?:告诉我|跟我说|说一声|叫我|找我|随时|我(?:可以|再|来)|吗|即可|就行)[^\n]*$/;

/** 说的是哪儿看、自己记的、样例，不是这一回看来的答案。 */
const NOT_FROM_LOOKING =
  /左右|上下|约(?= ?[\d一二三四五六七八九十])|按[说理照]|估摸|感觉|印象|记得|参考|假设|假如|凭|示例|演示|样例|测试|模拟|上次|快照|缓存|旧|举例|比如|随便|编的|瞎|自己[看查去]|可以[看查上去打到]|写在/;

/** 一段话里说到这些，多半是在说怎么进不去、在哪儿看。 */
const ABOUT_THE_SITE =
  /页面|网页|网站|后台|登录|登陆|账号|口令|权限|加载|刷新|浏览器|App|链接|点开|打开|转圈|报错|系统/i;

/** 一小句开头的客气话，和每天几点这样的排期。「再」「先」后面得跟着查、看。 */
const LOOK =
  "(?:查(?:一下|一查|查|询|看|下)?|看(?:一下|一看|看|一眼|下)?|找(?:一下|找)?|搜(?:一下|索)?|统计(?:一下)?|数(?:一下|数)|算(?:一下|算)|了解(?:一下)?|告诉我|跟我说(?:一下|说)?|我?想?知道|请问)";
const POLITELY = `(?:每(?:天|日|周[一二三四五六日天]?|个?月(?:\\d{1,2}[号日])?)(?:早上|上午|中午|下午|晚上)?(?:\\d{1,2}(?::\\d{2}|点半?))?|请|麻烦|帮我|帮忙|替我|你|您|(?:先|再|然后|顺便|另外|给我)(?=${LOOK}|解释|介绍|说说|讲讲|总结|概括|归纳|对比|比较|翻译))*`;
const LED = new RegExp(`^${POLITELY}(${LOOK}*)`);

/** 说的是在哪儿看，自己不是一件事。 */
const SITE =
  "(?:我们?的|店铺的?|公司的?|商家|卖家|管理|客户|银行|会员|「[^「」\\n]{1,12}」|[A-Za-z]{2,12})?(?:后台|网站|官网|网上|系统|平台|公众号|邮箱|网银|日历|淘宝|京东|拼多多|抖音|美团|闲鱼|小红书|微信|支付宝)";
const WHERE = new RegExp(
  `^${POLITELY}(?:登录|登陆|打开|进入?|去|上|到|在)(?:一下)?${SITE}(?:里|上)?(?=$|${LOOK}|[\\p{Script=Han}])`,
  "u",
);

/** 客气话，和「告诉我结果」这样自己不问什么的半句。 */
const SAYS_NOTHING = new RegExp(
  `^(?:谢谢|多谢|辛苦了?|麻烦了|拜托了?|(?:然后|再|直接|最后)*(?:请|麻烦|你|您)*(?:(?:告诉|回答|答复)我|(?:给|跟)我说|说)(?:一下|一声|说)?(?:结果|答案|结论|就行)*|${POLITELY})$`,
);

/** 全角的、带格式的都写成一样，再按标点拆开。汉字之间的空格也是分开两句。 */
const plain = (text: string) =>
  text
    .replace(/(?<=\d)[,，](?=\d{3}(?!\d))/g, "")
    .normalize("NFKC")
    .replace(/[*_`#|]/g, "")
    .replace(
      /[ \t]+(?=[\d¥$€£])|(?<=[\d%°])[ \t]+|(?<=[A-Za-z])[ \t]+(?=\p{Script=Han})|(?<=\p{Script=Han})[ \t]+(?=[A-Za-z])/gu,
      "",
    );

/** 去这些地方讲、比较，说不准是不是要发在那里。 */
const POSTS_THERE = /公众号|微信|小红书|抖音|闲鱼|淘宝|京东|拼多多|美团|平台/;

/** 每一小句问的是什么；有一小句认不出来，就是 null。 */
function asksOf(
  ask: string,
): { asked: [string, Asked][]; told: string[] } | null {
  const asked: [string, Asked][] = [];
  const told: string[] = [];
  const posts = POSTS_THERE.test(ask);
  for (const piece of plain(ask).split(
    /[,;!。\n]|(?<=\?)|(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/u,
  )) {
    const part = piece.replace(/[?\s]+$/, "").trim();
    if (SAYS_NOTHING.test(part)) continue;
    const there = part.replace(WHERE, "");
    if (there === "" || SAYS_NOTHING.test(there)) continue;
    const led = LED.exec(there);
    const rest = there.slice(led?.[0].length ?? 0);
    // 「登录后台看看，今天有多少订单」：前半句什么都没问。
    if (rest === "") continue;
    const one = askedBy(rest, Boolean(led?.[1]));
    if (one) asked.push([rest, one]);
    else if (!posts && isToBeTold(rest)) told.push(rest);
    else return null;
  }
  return asked.length + told.length > 0 ? { asked, told } : null;
}

/** 一段讲解、总结、比较：够长，收了尾，说的是那样东西，又没有一处说到怎么没看成。译文短一点也行。 */
function tellsAll(part: string, words: string): boolean {
  if (
    ABOUT_THE_SITE.test(words) ||
    !/[.!?;)"」』。！；）”]$/.test(words.trim())
  )
    return false;
  if (/翻译/.test(part))
    return /英/.test(part)
      ? (words.match(/[A-Za-z]{2,}/g)?.length ?? 0) >= 3
      : words.length >= 6;
  const names = part.match(/\p{Script=Han}{2,}/gu) ?? [];
  return (
    words.replace(/\s/g, "").length >= 30 &&
    names.some((run) =>
      Array.from({ length: run.length - 1 }, (_, at) =>
        run.slice(at, at + 2),
      ).some(
        (pair) =>
          !/总结|概括|归纳|分析|对比|比较|一下|什么|解释|介绍/.test(pair) &&
          words.includes(pair),
      ),
    )
  );
}

/** 员工这样说，是不是把 `ask` 要的答复完整说了出来。看不准的都答不是。 */
export function answersInFull(ask: string, said: string): boolean {
  const from = ask.lastIndexOf(WHOLE_JOB);
  const step = from < 0 ? ask : ask.slice(0, from);
  // 流程里后面跟着的整件事也得只是要一句话：要动手的，这一步多半也不只是说说。
  if (from >= 0 && !asksOf(ask.slice(from + WHOLE_JOB.length))) return false;
  // 问到的那个人叫什么都行，换成一个认得的。
  const person = personIn(step);
  const called = (text: string) =>
    person ? text.replaceAll(person, "小王") : text;
  const wanted = asksOf(called(step));
  if (!wanted) return false;
  const lines = said
    .trim()
    .replace(PERSON_DID_NOT, "")
    .split(/(?<=[。！!；;?？\n])/)
    .map((line) => line.trim())
    .filter(Boolean);
  while (lines.length > 1 && OFFER.test(lines.at(-1) as string)) lines.pop();
  const words = lines.join("\n").trim();
  const doubtful = (text: string) =>
    FALLS_SHORT.test(text) ||
    NOT_THE_ANSWER.test(text) ||
    NOT_FROM_LOOKING.test(text);
  if (wanted.told.length > 0)
    return (
      wanted.asked.length === 0 &&
      !doubtful(words) &&
      wanted.told.every((part) => tellsAll(part, words))
    );
  const clauses = plain(called(words))
    .split(
      /[,;!。()\n、]|(?<!\d):|:(?!\d{2}(?!\d))|(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/u,
    )
    .map((clause) =>
      clause
        .trim()
        .replace(/^(?:[-•]|\d+[.)])\s*/, "")
        .replace(/^(?:查到|看到|找到)了?(?=\d|有|没有)/, "")
        .replace(/[.。]$/, ""),
    )
    .filter(Boolean);
  const found = wanted.asked.map(([part, one]) =>
    clauses.findIndex((_, at) => isAnswer(part, one, clauses, at)),
  );
  if (found.includes(-1)) return false;
  const first = Math.min(...found);
  const whole =
    /[。.!！;；)）」”]$/.test(words) || endsWhole(clauses.at(-1) as string);
  return (
    whole &&
    // 答案前面的每一句都得认得：「示例」「按上周的样子」后面的数不是看来的。
    clauses.slice(0, first).every(isPreface) &&
    clauses.every((clause, at) => found.includes(at) || !doubtful(clause))
  );
}
