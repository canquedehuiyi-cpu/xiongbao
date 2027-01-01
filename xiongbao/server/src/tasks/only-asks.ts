/**
 * 一段话是不是从头到尾都只是在问、叫员工去看（`tasks/answer-only.ts` 问的）。
 *
 * 只认看得明白的：每一小段要么在问、叫它去看，要么说去哪里看，而且没有一个要动手的字。「几单退款了」「还没付款」这样说已经
 * 怎么样了的不算动手。别的一律答不是。列要什么东西、要做什么的说法，列几遍都有漏的；这里漏了，卡上也照实写着员工只答了
 * 一段话（`WORDS_ONLY`）。
 */

const CJK = /[\u4e00-\u9fff]/;
const LINK = /https?:\/\/[^\s，。；、\u4e00-\u9fff]+/gi;

/** 带着疑问的。 */
const QUESTION =
  /[？?几幾谁誰哪吗嗎呢]|多[少久大远高重]|什[么麼]|怎[么麼样樣]|[为為]何|是否|有[没沒]有|是不是|[对對]不[对對]|[了过過到][没沒]|(?:[是多了有]).{0,8}[还還]是/;
/** 叫它去看、讲给他听。 */
const LOOK =
  /查|看(?![板着著好情护護管守齐])|瞧|核[对對实實]|[对對]比|比[较較]|告[诉訴知]我|[说說讲講]{2}|介[绍紹]|解[释釋]|推[荐薦]|向(?:用户|本人|我)?[汇匯][报報]|[请請想][问問]/;
const LOOKS_NEXT = new RegExp(
  `^(?:[再先就都去来來也\\s、]|[帮幫][我忙]?|[给給]我|一下|[顺順][便手]|[请請]|[你您]|我?想)*(?:${LOOK.source})`,
);
/** 去哪里看。后面还有别的字的不是：「打开满减活动」。 */
const PLACE =
  "(?:[^，。？?看查]{0,12}?(?:后台|後台|网站|網站|网页|網頁|页面|頁面|官网|官網|系统|系統|平台|邮箱|郵箱|网银|網銀|店铺|店鋪|首页|首頁|商城|小程序|公众号|淘宝|天猫|京东|拼多多|抖音|快手|美团|饿了么|微信|小红书|点评|携程|OA|ERP|CRM|APP|12306))+";
const GOES = new RegExp(
  `^(?:[先再就都去]|[帮幫][我忙]?|[每今明][天日早晚]|早上|上午|中午|下午|晚上|\\d+[点點:：]\\d*分?)*(?:登[录錄陆陸入]一?下?(?:${PLACE}|$)|(?:打[开開]|[进進][入到]?|去|到|上)${PLACE})(?:[里裡]|上(?![架线線传傳])|[页頁]面?)*`,
  "i",
);
/** 客气话、什么时候看、流程里说整件活的那一行的开头。 */
const ASIDE =
  /^(?:任务|请|請|麻烦[你您]?了?|辛苦[你您]?了?|多?[谢謝]{1,2}[你您了啦]?|please|thanks?(?: you)?|[每天日周月早晚上中下午点點半分时時星期一二三四五六七八九十今明昨\d\s:：]+)$/i;
const GREETS = /^(?:[你您]好|在吗|早|hi|hello|hey)$/i;

/** 要动手、要交出来、要跟别人说的。单个字的都列着，拿不准就当要动手。 */
const ACTS = [
  "把|然[后後](?!再?[查看核告])|[列出][一个個份张張套]|列(?![表车車])|[将將](?![来來近要会會])|替|[让讓]|假",
  "[帮幫](?![我忙你]{0,2}(?:[查看瞧]|核|[对對]比|比|登|打[开開]|[进進]|去|到|推|介|解))",
  "[给給](?!我?(?:[查看算]|[说說讲講]{2}|推|介|解))",
  "告[诉訴知](?!我)|[和跟向对對][^，我]{1,10}?(?:[说說讲講聊谈談]|[汇匯][报報]|解[释釋]|道歉)(?<!向(?:用户|本人)[汇匯][报報])",
  "[说說讲講][一]?[声聲]|(?<![请請想])[问問](?![题題你您])|喊|叫|通知(?!我)|提醒|[转轉](?![化速])|[联聯][系繫]|[电電][话話][给給联聯]|打[电電][话話]",
  "取消|撤|重置|屏蔽|接受|[审審](?!核[中的])|作[废廢]|[上下][架线線]|下[单單载載]|[开開](?![门門始业業放支销銷店])|[关關](?![于於注系係联聯门門])|注[册冊]",
  "退|[换換](?!算)|同意|通[过過](?!率)|批|拒|[驳駁]|催|[订訂](?![单單])|[预預][约約订訂定]|[买買](?!家)|[购購](?!物)|[进進](?:[点點几幾一两兩]|[货貨])|采[购購]",
  "付|充|[续續]|[缴繳]|交(?![易通流多])|提(?![前到示])|申[请請诉訴]|[领領](?![导導])|[抢搶]|[签簽]|[盖蓋]|(?<![汇匯])[报報](?![价價告表警道]|名[截时時费費])",
  "改|修|[调調](?![查])|[设設]|加(?![盟油])|添|[删刪]|清(?![楚明晰])|(?<![满滿])[减減]|填|更新|升[级級]|[标標](?![题題准準])|[备備]注|移|挪|拉|[导導]|[传傳]|同步",
  "[发發](?![现現生展薪布])|[发發]布(?![会會])|寄|送(?![达達])|(?<![收几幾])回(?![头頭来來去到])|(?<![差好中新])[评評](?![分价價论論级級])|[点點](?![钟鐘半0-9一二三四五六七八九十左前以之评評])(?<![扣几幾0-9一二三四五六七八九十两兩零半早晚整重地差网網缺优優]点|[几幾0-9一二三四五六七八九十两兩零半早晚整重地差网網缺优優]點)",
  "[处處]理|解[决決]|[办辦](?![公法])|搞|弄|做|作(?![用息为為])|[写寫]|[画畫]|建(?![议議])|[编編](?![号號])|拟|[擬]|整理|[汇匯彙][总總]|合并|合併|[归歸]|分析|翻",
  "核[销銷]|[确確][认認]收|印(?!店)|[扫掃]|(?<!登)[录錄](?![取用])|拍|截(?![止至])|保存|(?<![库庫])存(?![货貨款量在])|[备備]份|安[装裝排]|[运運]行|停(?![车車])|恢[复復]|投|接[单單]|派|[补補]|拷|抄|抠|[贴貼]|挂|放(?![假心])|[记記](?![得录錄者])|留(?!意)|留意|盯|[变變]成|生成|制|[设設][计計]",
  "打[^，几幾]{0,3}折|[隐隱]?藏|[冻凍]|[启啟]|(?<![大])[约約](?![定多莫数數0-9几幾])|踢|[赶趕]|延|推[迟遲后後]|砍|(?<!折)扣(?![点點多率])|解散|[结結][账賬帐帳清]|[锁鎖]|(?<![日年月订])[冲沖](?!突)|掐|艾特|@",
  "来[几幾一两兩点點份]|要[几幾一两兩份个個]|[几幾一两兩]份|拿(?![到])|[选選]|挑|就(?![是在有])|都(?=[^，]{0,4}了$|[过過]了)|[顺順][便手](?![查看问問告说說])|[并並](?![且不告向说說查看])",
].join("|");
/** 问完紧接着叫它动手，动手的字没列到：「哪几个群没人说话了散掉」「谁占着会议室占一下」。 */
const TAIL = new RegExp(
  `(?:${QUESTION.source}).*(?:(?<![没沒]有)掉|出去|(?<![查看瞧核对對说說讲講问問比])一下|一半)[吗嗎]?[？?]*$`,
);
/** 动手的那几个字后面常跟着的，算在一起。 */
const DONE_TO =
  "(?:款|[货貨]|[单單]|票|信|[复復]|消|架|置|[门門]|名|出[来來去]?|完|好|成|到|上)?";
/** 说的是已经怎么样了、谁、什么时候、怎么做，不是叫它去做：「还没付款的」「有几单退款」「发货了吗」。 */
const STATE = new RegExp(
  [
    `(?:有(?:[几幾]|多少)[^，]?|[还還]?[没沒]有?(?:人|[谁誰])?|已[经經]?|未|待|[谁誰]|怎[么麼]|[为為]什[么麼]|什[么麼][时時]候|[几幾][点點号號天])(?:${ACTS})${DONE_TO}(?=$|[的吗嗎呢没沒？?、])`,
    `(?<!都)(?:${ACTS})${DONE_TO}我?[了过過](?=[吗嗎没沒几幾多什])`,
    "退款(?=到|多少|金[额額])",
  ].join("|"),
  "g",
);
const ACT = new RegExp(ACTS);
/** 「能帮我……吗」：里面的动作是叫它做的，不是说已经怎么样了。 */
const ASKS_HELP = /^[你您]?(?:能|可以|可不可以|[会會])(?:不能)?[帮幫替]/;

/** 英文的问句，看开头；「How about …」「Are you able to …」是叫它做。 */
const EN_QUESTION =
  /^(?:(?:and|also|please|hi|hey|hello) )*(?:how(?! about)|what(?! if| about)|who|whose|when|where|which|why(?! not| don)|is(?! it possible)|are(?! you)|was|were|did|does|has|have (?:we|they|i)|do (?:we|they|i)|any)\b/i;
/** 英文的叫它去看。 */
const EN_LOOK =
  /^(?:(?:and|also|please|hi|hey|hello) )*(?:(?:log|sign) ?in (?:to [\w' ]{1,30} )?and )?(?:check(?! me| in\b| out\b)|look(?! after)|see(?! to)|find out|tell me|let me know|compare)\b/i;
const EN_GOES =
  /^(?:please )?(?:(?:log|sign) ?in(?: to (?:the |our |my )?[\w ]{1,30})?|(?:open|go to) (?:the |our |my )?(?:[\w]+ ){0,2}(?:site|website|page|backend|admin|dashboard|portal|store|shop|inbox|mailbox|app))$/i;
const EN_ACT =
  /\b(?:send|e-?mail|give|get me|forward|share|attach|put|make|create|build|write|draft|export|download|upload|fill|add|change|update|delete|remove|reply|respond|answer (?:them|every|all)|post|publish|buy|pay|book|renew|cancel|click|press|submit|save|print|scan|record|take|draw|design|prepare|generate|compile|organi[sz]e|convert|turn|need|want|refund|approve|reject|accept|restock|reorder|order (?:\d|some|more|the|a|an|it|them)|ship (?:it|them|the)|call|message|text|ask|remind|invite|notify|schedule|set|fix|move|copy|pull|push|sync|translate|then|let (?!me know)|tell (?!me)|do it|go ahead|apply|enable|disable|activate|start|stop|pause|resume|close|lower|raise|increase|reduce|redeem|transfer|wake|every(?:one)?|handle|resolve|clear|mark|sign (?!in)|list (?:it|them))\b/i;

/** 英文的叫它去看，后面又接着一件不是看的：「Check who hasn't signed and chase them」。 */
const EN_MORE =
  /\b(?:and|then|also)\b(?! (?:how|what|who|whose|when|where|which|why|whether|if|check|see|find out|tell me|let me know|compare)\b)/i;

/** 说到一样东西：表、文件、单据、图。 */
const THING =
  /文件|檔案|文[档檔稿案]|稿|[表錶]|[报報](?:告|表)|[周日月季年简]报|簡報|幻灯|投影片|课件|演示|海报|海報|(?<![企试意地])[图圖](?!书)|照片|相片|截[屏圖]|录屏|视频|影片|音频|录[音像]|附件|压缩包|菜单|菜單|名片|价签|標籤|标签|脚本|代码|程序(?<!小程序)|(?<![订訂下])[单單](?:子|据)|[清名账帳资資购購货貨][单單]|[发發]票|合同|协议|明细|明細|扫描件|电子版|执照|证书|模板|方案|标书|二维码|[\u4e00-\u9fff]版(?![本块])|\b(?:files?|documents?|docx?s?|reports?|tables?|(?:spread)?sheets?|workbooks?|excel|xlsx?|csvs?|pdfs?|word|pptx?|slides?|decks?|presentations?|charts?|graphs?|images?|pictures?|photos?|png|jpe?g|logo|screenshots?|posters?|videos?|audio|recordings?|attachments?|invoices?|contracts?|receipts?|statements?|proposals?|templates?|zip|html|scripts?|notion)\b/i;

/** 提到一样要交的东西。 */
export const namesThing = (said: string): boolean => THING.test(said);
/** 提到要动手、要跟别人说的。太长的当有，不逐字去找。 */
export const namesAct = (said: string): boolean =>
  said.length > 20_000 ||
  ACT.test(said.replace(STATE, " ")) ||
  EN_ACT.test(said);

/** 平常说话时这样讲，是要它以后一直做、等着做，答这一次不算完。 */
const FROM_NOW_ON =
  /每(?![个個件款位家])|以[后後]|(?<![今明昨前后後每])天天|定期|定[时時]|随[时時]|一直|[关關]注|留意|盯|[低高超少多大小][于於过過][^，]{0,10}(?:就|告[诉訴]|[说說])|有新[^，]*(?:就|告[诉訴]|[说說])|了(?:就|再)?(?:告[诉訴]|[说說]|通知)|\b(?:every|each|daily|weekly|monthly|whenever|keep (?:an eye|me)|watch|monitor|from now on|if|as soon as|once)\b/i;

const partsOf = (said: string): string[] =>
  said
    .replace(LINK, " 网站 ")
    .split(/[，。！!；;：\n]|,(?!\d)|[.:](?=\s|$)|(?<=[？?])/)
    .map((part) =>
      part
        .replace(/[\s~～呀啊哦吧]+$/u, "")
        .replace(/^\s*(?:[请請](?![问問假])|麻烦[你您]?|[劳勞]驾)\s*/u, "")
        .trim(),
    )
    .filter((part) => part !== "");

/** 这一小段只是在问、叫它去看。 */
function asks(part: string): boolean {
  if (!CJK.test(part)) {
    // 问句里的动作说的是别人做没做；后面又接着一件的才是叫它做。
    if (EN_QUESTION.test(part))
      return !/\b(?:and|then|also|so|if|please)\b/i.test(part.slice(3));
    const look = EN_LOOK.exec(part);
    return (
      look !== null &&
      !EN_ACT.test(part) &&
      !EN_MORE.test(part.slice(look[0].length))
    );
  }
  const rest = part.replace(GOES, "");
  // 「登录后台……看看」：中间还有话的，那是叫它先做一件事。
  if (rest !== part && LOOK.test(rest) && !LOOKS_NEXT.test(rest)) return false;
  return (
    (QUESTION.test(rest) || LOOK.test(rest)) &&
    !ACT.test(ASKS_HELP.test(rest) ? rest : rest.replace(STATE, " ")) &&
    !TAIL.test(rest) &&
    !EN_ACT.test(rest)
  );
}

/** 这一小段只说去哪里看。 */
const goes = (part: string): boolean =>
  CJK.test(part)
    ? GOES.test(part) && /^[看一下吧\s]*$/.test(part.replace(GOES, ""))
    : part === "" || EN_GOES.test(part);

/** `standing`：到点由服务器交代的，「每天早上九点」说的是它什么时候来。 */
export function onlyAsks(said: string, standing = false): boolean {
  // 写了这么长，不会只是在问；也不在长话里逐字找。
  if (said.length > 1_000) return false;
  const parts = partsOf(said);
  if (parts.length > 0 && parts.every((part) => GREETS.test(part))) return true;
  return (
    !namesThing(said) &&
    (standing || !FROM_NOW_ON.test(said)) &&
    parts.some(asks) &&
    parts.every(
      (part) =>
        asks(part) || goes(part) || GREETS.test(part) || ASIDE.test(part),
    )
  );
}
