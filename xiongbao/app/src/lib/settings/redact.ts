/*
 * 诊断详情的脱敏（spec §5.5：诊断详情给工具名、原因码、请求 ID，可复制，已脱敏）。服务器的原话偶尔带着它收到的
 * 请求头或密钥。显示、复制之前都过这里；要截短的原因也是先脱敏再截，否则截断处会留下一段短到认不出来的令牌前半截。
 *
 * 两面都要守：密钥、令牌原文不能出现；工具名、路径、主机名、文件名、请求 ID 要原样留着，遮掉它们诊断详情就没用了。
 * 所以无前缀的长串只遮「像随机生成的」那一种（见 `looksRandom`），不按长度一刀切。
 */

/**
 * 键名：以这些词结尾或就是这些词（`csrf_token`、`client_secret`、`x_api_key`、`X-Api-Key`、`password`）。
 * 前面可以有用 `_`、`-` 连起来的修饰词。
 */
const KEY_NAME =
  "(?:[A-Za-z0-9]+[_-])*(?:token|secret|passw(?:or)?d|pwd|cookie|authorization|credentials?|api[_-]?key|apikey|key)s?";

/**
 * 驼峰写的键名：前面是修饰词（首字母大小写都行），以凭据类的词（首字母大写）结尾：`sessionToken`、
 * `SessionToken`、`clientSecret`、`SecretAccessKey`；`apiKey`、`secretKey` 本身就是一个凭据类的词。
 *
 * 只认单数、只认凭据类的结尾，比下划线那条窄：
 * - 不带复数：`inputTokens=812`、`maxTokens: 4096` 是用量和上限，不是令牌，遮掉了诊断就没用了。
 * - `Key` 只认 `ApiKey`、`SecretKey`、`AccessKey`、`PrivateKey`：`objectKey`、`queryKey`、`sortKey` 是普通字段。
 *
 * 不能并进上面那条：那条不分大小写，分不出 `sessionToken` 和 `sessiontoken`，后者是一个词，不是键名。
 */
const CAMEL_KEY_NAME =
  "(?:[A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*?)??(?:Token|Secret|Passw(?:or)?d|Pwd|Cookie|Authorization|Credential|(?:[Aa]pi|[Ss]ecret|[Aa]ccess|[Pp]rivate)Key)";

/**
 * 分隔符 + 值。值在引号里时整段遮掉（含空格），不在引号里遮到空白或标点为止。值是「Bearer xxx」时交给前一条
 * 规则（它已经遮成 `Bearer ***`）。驼峰那条按大小写匹配，所以这里把三个词的大小写写全。
 */
const VALUE = `(\\s*[=:]\\s*)(?:"([^"]*)"|'([^']*)'|(?!(?:[Bb]earer|BEARER|[Bb]asic|BASIC|[Tt]oken|TOKEN)\\s)(?!\\*\\*\\*)([^\\s"'，。,;&}]+))`;

/** 键 + 分隔符 + 值。键可以带引号（JSON 写法）。 */
const KEY_VALUE = new RegExp(`(["']?)\\b(${KEY_NAME})\\b\\1${VALUE}`, "gi");
const CAMEL_KEY_VALUE = new RegExp(
  `(["']?)\\b(${CAMEL_KEY_NAME})\\b\\1${VALUE}`,
  "g",
);

/**
 * JWT：三段 base64url（`eyJ` 开头的头、载荷、签名），用 `.` 连起来。签名段里常有 `_`、`-`，下面的长串规则
 * 在那里断开，剩下的几截都短于 20 位，会原样漏出来，所以整个 JWT 单独认。
 */
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g;

/** 无前缀的候选长串：20 位以上的字母、数字和 base64 的 `+/=`，两边不再接着这些字符。 */
const LONG_RUN = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/=]{20,}(?![A-Za-z0-9+/=])/g;

/** 纯十六进制串留着的最长位数：请求 ID、追踪 ID 是 24、32 位。 */
const LONGEST_HEX_ID = 32;

/**
 * 这串像不像随机生成的密钥或令牌：
 * - 纯十六进制、不超过 32 位的留着：请求 ID、追踪 ID（24、32 位）都是这个样子。更长的十六进制按令牌遮。
 *   已知的取舍：32 位以内的十六进制密钥也会留着，它和追踪 ID 长得一样，分不出来。
 * - 至少两类字符（大写、小写、数字、`+/=`）。
 * - 有小写字母时，小写连续段平均短于 2.5 个字符：驼峰写的标识符（`GoogleDriveListFilesV2`、路径
 *   `/api/v1/plugins/shared`）一段一个词，随机串的大小写和数字交错得密。
 * - 没有小写字母时，数字至少 4 个。
 */
function looksRandom(run: string): boolean {
  if (/^[0-9a-f]+$/i.test(run)) return run.length > LONGEST_HEX_ID;
  const classes = [/[A-Z]/, /[a-z]/, /\d/, /[+/=]/].filter((pattern) =>
    pattern.test(run),
  ).length;
  if (classes < 2) return false;
  const lower = run.match(/[a-z]+/g);
  if (lower) {
    const average = lower.join("").length / lower.length;
    return average < 2.5;
  }
  return (run.match(/\d/g)?.length ?? 0) >= 4;
}

/** 键和分隔符原样留着，只把值换成 `***`；值带引号时引号也留着。 */
function maskValue(
  _all: string,
  quote: string,
  key: string,
  separator: string,
  doubleQuoted: string | undefined,
  singleQuoted: string | undefined,
): string {
  return `${quote}${key}${quote}${separator}${
    doubleQuoted !== undefined
      ? '"***"'
      : singleQuoted !== undefined
        ? "'***'"
        : "***"
  }`;
}

const RULES: ((text: string) => string)[] = [
  // 「Authorization: Bearer xxx」「Bearer xxx」
  (text) => text.replace(/\b(Bearer|Basic|Token)\s+[^\s"'，。,;]+/gi, "$1 ***"),
  (text) => text.replace(JWT, "***"),
  (text) => text.replace(KEY_VALUE, maskValue),
  (text) => text.replace(CAMEL_KEY_VALUE, maskValue),
  // 常见的密钥前缀：sk-…、ghp_…、github_pat_…、xoxb-…
  (text) =>
    text.replace(
      /\b(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g,
      "***",
    ),
  // AWS 的访问密钥 AKIA…、ASIA…
  (text) => text.replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "***"),
  (text) => text.replace(LONG_RUN, (run) => (looksRandom(run) ? "***" : run)),
];

/** 把看起来像密钥、令牌原文的部分换成 `***`。 */
export function redactDiagnostic(text: string): string {
  return RULES.reduce((out, rule) => rule(out), text);
}
