import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The legal materials a deployment publishes: the privacy policy, the terms, and who is behind them.
 *
 * They live in the tenant package, in `legal/`: `legal.yaml` says who operates the service and which
 * version this is, `privacy.md` and `terms.md` are the texts. The repository carries `legal.yaml` with
 * every value empty and neither text, because only the company that runs the service can write them.
 *
 * ONE CHECK, TWO READERS. The release workflow refuses a commercial version while anything is missing
 * (`scripts/ci/legal-materials.mjs`), and the server publishes nothing until the same check passes
 * (`server/src/legal/materials.ts`), so a half-filled template is never shown to anybody as a policy.
 *
 * WHAT IT CAN AND CANNOT TELL. It finds what is absent, malformed or still a placeholder: a company
 * code whose check digit is wrong, a text that never names the company. It cannot tell whether a text is
 * right in law, which is for the person who signs it off.
 *
 * No dependencies beyond the runtime's: the release's first job runs this before anything is installed.
 */

/**
 * Said of a complete set that calls itself a test one (`test_only: true` in legal.yaml): made-up texts for
 * trying the consent page out. A deployment publishes them; no commercial version is built with them.
 */
export const TEST_ONLY =
  "这一份写着只供测试（legal.yaml 里的 test_only: true），对外提供服务以前要换成真实的";

export type LegalMaterials = {
  /** Whether `legal.yaml` calls this set a test one. */
  testOnly: boolean;
  version: string;
  /** `YYYY-MM-DD`. */
  effectiveDate: string;
  operator: {
    name: string;
    creditCode: string;
    address: string;
    contactEmail: string | null;
    contactPhone: string | null;
  };
  icpNumber: string;
  policeNumber: string | null;
  privacy: string;
  terms: string;
};

export type LegalFiles = {
  /** `legal.yaml`, parsed. Undefined when the file is absent or is not YAML. */
  settings: unknown;
  privacy: string | undefined;
  terms: string | undefined;
};

export type LegalCheck =
  | { materials: LegalMaterials; problems: [] }
  | { materials: null; problems: string[] };

/** Shorter than this, a text is a stub: real ones run to thousands of characters. */
const SHORTEST_TEXT = 500;

/** A bracket's two ends, half-width, full-width and 【】, and not a Markdown link's text. */
const OPEN = "[【［\\[]";
const CLOSE = "[】］\\]](?!\\s*[(\\[:])";

/**
 * What a template leaves behind when nobody filled it in.
 *
 * SHAPES, NOT WORDS. A real policy puts 【】 round a notice (【请您注意】) or a kind of data (【手机号码】)
 * and says 待确认 of a request, so none of those is a slot. What is one: a bracket with nothing in it, an
 * instruction to fill something in, or the name of a thing about the company itself.
 */
const PLACEHOLDERS: readonly RegExp[] = [
  /\b(?:TODO|TBD|FIXME|lorem ipsum)\b/i,
  // Not the middle of a masked number: 138××××0000.
  /(?<!\d)[xX×＊]{3,}(?!\d)/,
  // XX 天, XX省XX市, XX科技有限公司.
  /(?<![A-Za-z0-9])[xX×]{2}(?![A-Za-z0-9])\s*(?:省|市|区|县|镇|路|街|号|年|月|日|天|[^\s，。、；]{0,12}公司)/,
  /某某|示例公司/,
  /\{\{|\$\{/,
  /example\.(?:com|org|net|cn)/i,
  // 待填写 standing where a value goes: a line of its own, after a colon, or in brackets.
  /(?:^|[：:【［[（(])[ \t　]*(?:待(?:填写|填|补充|完善|确认|定稿|定)|暂无)[ \t　]*(?=$|[】］\]）)。；;，,])/m,
  // 【　】, 【●】, （　　）. A task list's "- [ ]" is not one.
  new RegExp(`(?<![-*+] )${OPEN}[\\s　●•○◯■□_＿.…·*]*${CLOSE}`),
  /[（(][ \t　_＿]{2,}[）)]/,
  // 【请填写…】, [此处插入…]
  new RegExp(
    `${OPEN}(?:请|在)?(?:此处|填写|填入|输入|插入|补充|替换)[^】］\\]\\n]{0,30}${CLOSE}`,
  ),
  // 【公司名称】, 【运营主体全称】, <公司名称>
  new RegExp(
    `${OPEN}(?:公司|运营主体|运营者|运营方|主体|平台|产品|软件|网站|应用|App)[^】］\\]\\n]{0,12}(?:名称|全称|简称|所在地|地址|邮箱|电话|网址|域名)${CLOSE}`,
    "i",
  ),
  /[<＜](?:公司|运营|主体|平台|产品|软件|网站|应用|联系)[^>＞\n]{0,12}[>＞]/,
  // 联系电话：【电话】: the slot of the value the colon announces.
  new RegExp(
    `[：:为是由][ \\t　]*${OPEN}(?:联系(?:人|电话|邮箱|地址|方式)|(?:电子)?邮箱|电话|地址|姓名|日期)${CLOSE}`,
  ),
];

/** The same for a single value, where a whole answer can also just be a way of not answering. */
const NOT_AN_ANSWER = /^(?:无|没有|未知|不详|待.{0,4}|n\/?a|none|null)$/i;

function placeholderIn(text: string): string | undefined {
  for (const pattern of PLACEHOLDERS) {
    const found = pattern.exec(text);
    if (found) return found[0];
  }
  // A blank to fill in by hand. A line that is nothing but underscores is a Markdown rule.
  for (const line of text.split("\n")) {
    const blank = /_{3,}/.exec(line);
    if (blank && !/^\s*_{3,}\s*$/.test(line)) return blank[0];
  }
  return undefined;
}

/** Digits nobody was ever given: one digit repeated, or counted up or down. */
function madeUpDigits(digits: string): boolean {
  return (
    /^(\d)\1+$/.test(digits) ||
    "01234567890123456789".includes(digits) ||
    "98765432109876543210".includes(digits)
  );
}

const CREDIT_CODE_ALPHABET = "0123456789ABCDEFGHJKLMNPQRTUWXY";

/** A unified social credit code, by its own check character (GB 32100-2015). */
export function validCreditCode(code: string): boolean {
  if (!/^[0-9A-HJ-NPQRTUWXY]{18}$/.test(code)) return false;
  let sum = 0;
  let weight = 1;
  for (const character of code.slice(0, 17)) {
    sum += CREDIT_CODE_ALPHABET.indexOf(character) * weight;
    weight = (weight * 3) % 31;
  }
  return CREDIT_CODE_ALPHABET[(31 - (sum % 31)) % 31] === code[17];
}

// Four provinces go by two characters, and the two registers do not always pick the same one: 蜀 and 川,
// 黔 and 贵, 滇 and 云, 陇 and 甘.
const PROVINCES =
  "京津沪渝冀豫云滇辽黑湘皖鲁新苏浙赣鄂桂甘陇晋蒙陕吉闽贵黔粤青藏川蜀宁琼";
/** 京ICP备12345678号-1, or, where a telecom licence is what the site is listed under, 粤B2-20230101-1. */
const ICP = new RegExp(
  `^[${PROVINCES}](?:ICP(?:备|证)(\\d{6,12})号|[AB]\\d(?:\\.[AB]\\d)*-(\\d{8}))(?:-\\d{1,4}[A-Z]?)?$`,
);
const POLICE = new RegExp(`^[${PROVINCES}]公网安备\\s?(\\d{14})号$`);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;
const RESERVED_DOMAIN =
  /(?:^|\.)(?:example\.[a-z]+|example|test|invalid|localhost|local)$/i;

/** A number as it is dialled: full-width characters, spaces, brackets and dashes taken out. */
const dialled = (written: string): string =>
  written.normalize("NFKC").replace(/[\s()+‐‑–—-]/g, "");

/** A Chinese landline or mobile with an optional extension, an international one, or a 95xxx service number. */
function realPhone(written: string): boolean {
  const digits = dialled(written).replace(/(?:转|分机|ext\.?)\d{1,6}$/i, "");
  return /^(?:\d{7,15}|9[56]\d{3,4})$/.test(digits) && !madeUpDigits(digits);
}

function realDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().startsWith(value)
  );
}

export function checkLegalMaterials(files: LegalFiles): LegalCheck {
  const problems: string[] = [];
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const settings = record(files.settings);
  const operator = record(settings.operator);
  // An unquoted 2027-01-01 may be a date in YAML; the day the person wrote is what counts.
  const text = (value: unknown): string =>
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : typeof value === "string"
        ? value.trim()
        : "";
  /** One value: said to be missing, a placeholder, or wrong, and never more than one of them. */
  const value = (
    raw: unknown,
    label: string,
    valid: (value: string) => boolean = () => true,
    wrong = "写得不对",
  ): string => {
    // YAML has already made a number of it: a phone's leading 0, the end of 1.10 and the last digits of a
    // company code are gone, and what is left is not what the person wrote.
    if (typeof raw === "number") {
      problems.push(`${label}：请给这个值加上英文引号，不加会丢掉数字`);
      return "";
    }
    const written = text(raw);
    if (!written) problems.push(`${label}：还没有填写`);
    else if (
      placeholderIn(written) ||
      NOT_AN_ANSWER.test(written) ||
      !/[\p{L}\p{N}]/u.test(written)
    )
      problems.push(`${label}：「${written}」是占位内容`);
    else if (!valid(written)) problems.push(`${label}：「${written}」${wrong}`);
    return written;
  };
  /** One that may be left out, and is checked as strictly when it is not. */
  const optional = (...given: Parameters<typeof value>): string =>
    typeof given[0] === "number" || text(given[0]) ? value(...given) : "";

  const testOnly = settings.test_only ?? false;
  if (typeof testOnly !== "boolean")
    problems.push("只供测试（test_only）：只能写 true 或 false，不加引号");
  const version = value(settings.version, "版本号（version）");
  const effectiveDate = value(
    settings.effective_date,
    "生效日期（effective_date）",
    realDate,
    "不是 YYYY-MM-DD 格式的日期",
  );
  const name = value(
    operator.name,
    "运营主体全称（operator.name）",
    (written) => written.length >= 4,
    "太短，请写营业执照上的全称",
  );
  const creditCode = value(
    operator.credit_code,
    "统一社会信用代码（operator.credit_code）",
    validCreditCode,
    "不是有效的统一社会信用代码（校验位不符）",
  );
  const address = value(
    operator.address,
    "联系地址（operator.address）",
    (written) => written.length >= 6,
    "太短，请写能收到信的完整地址",
  );
  const contactEmail = optional(
    operator.contact_email,
    "联系邮箱（operator.contact_email）",
    (written) =>
      EMAIL.test(written) &&
      !RESERVED_DOMAIN.test(written.slice(written.lastIndexOf("@") + 1)),
    "不是能收信的邮箱地址",
  );
  const contactPhone = optional(
    operator.contact_phone,
    "联系电话（operator.contact_phone）",
    realPhone,
    "不是有效的电话号码",
  );
  if (![operator.contact_email, operator.contact_phone].some((raw) => raw))
    problems.push(
      "联系方式（operator.contact_email 或 operator.contact_phone）：至少填一项",
    );
  const icpNumber = value(
    settings.icp_number,
    "ICP 备案号（icp_number）",
    (written) => {
      const found = ICP.exec(written);
      const digits = found?.[1] ?? found?.[2];
      return digits !== undefined && !madeUpDigits(digits);
    },
    "不是有效的备案号，应与工信部备案系统里的写法一致",
  );
  const policeNumber = optional(
    settings.police_number,
    "公安备案号（police_number）",
    (written) => {
      const digits = POLICE.exec(written)?.[1];
      return digits !== undefined && !madeUpDigits(digits);
    },
    "不是有效的公安备案号",
  );

  /** One text: present, long enough to be one, free of slots, and about this company. */
  const document = (
    raw: string | undefined,
    label: string,
    mentions: { what: string; any: readonly string[]; phone?: string }[],
  ): string => {
    const written = raw?.trim() ?? "";
    if (!written) {
      problems.push(`${label}：还没有正文`);
      return written;
    }
    if (written.replace(/\s/g, "").length < SHORTEST_TEXT)
      problems.push(`${label}：正文不足 ${SHORTEST_TEXT} 字，不像完整文本`);
    const slot = placeholderIn(written);
    if (slot) problems.push(`${label}：正文里还有占位内容「${slot}」`);
    for (const { what, any, phone } of mentions) {
      const wanted = any.filter(Boolean);
      const said =
        wanted.some((each) => written.includes(each)) ||
        // However the text spaces it: 010-5027 1836 is the number in legal.yaml too.
        (!!phone && dialled(written).includes(dialled(phone)));
      if ((wanted.length > 0 || phone) && !said)
        problems.push(`${label}：正文里没有写明${what}`);
    }
    return written;
  };
  const privacy = document(files.privacy, "隐私政策（privacy.md）", [
    { what: "运营主体全称", any: [name] },
    { what: "联系方式", any: [contactEmail], phone: contactPhone },
    { what: "怎样注销账号", any: ["注销"] },
  ]);
  const terms = document(files.terms, "用户协议（terms.md）", [
    { what: "运营主体全称", any: [name] },
  ]);

  if (problems.length > 0) return { materials: null, problems };
  return {
    problems: [],
    materials: {
      testOnly: testOnly === true,
      version,
      effectiveDate,
      operator: {
        name,
        creditCode,
        address,
        contactEmail: contactEmail || null,
        contactPhone: contactPhone || null,
      },
      icpNumber,
      policeNumber: policeNumber || null,
      privacy,
      terms,
    },
  };
}

/** The three files under a tenant package's `legal/`, each undefined when it is not there. */
export function readLegalFiles(packageDirectory: string): LegalFiles {
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(join(packageDirectory, "legal", file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  let settings: unknown;
  try {
    settings = Bun.YAML.parse(read("legal.yaml") ?? "");
  } catch {
    // Not YAML: every value reads as missing, which is what the check then says.
    settings = undefined;
  }
  return { settings, privacy: read("privacy.md"), terms: read("terms.md") };
}
