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

export type LegalMaterials = {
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

/** What a template leaves behind when nobody filled it in. */
const PLACEHOLDERS: readonly RegExp[] = [
  /待(?:填写|补充|完善|确认|定稿)/,
  /\b(?:TODO|TBD|FIXME|lorem ipsum)\b/i,
  /[xX×＊]{3,}/,
  /某某|某公司|示例公司|XX\s*公司/i,
  /\{\{|\$\{/,
  /example\.(?:com|org|net|cn)/i,
  // 【公司名称】, [请填写…]: a slot, not a Markdown link, which has its address right behind it.
  /[【[［](?:(?:请|此处|填写|插入)[^】\]］\n]{0,30}|[^】\]］\n]{0,10}(?:名称|全称|日期|邮箱|电话|地址|网址|姓名|号码))[】\]］](?!\()/,
];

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

const PROVINCES =
  "京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼";
const ICP = new RegExp(
  `^[${PROVINCES}]ICP(?:备|证)(\\d{6,12})号(?:-\\d{1,3}[A-Z]?)?$`,
);
const POLICE = new RegExp(`^[${PROVINCES}]公网安备\\s?(\\d{14})号$`);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;
const RESERVED_DOMAIN =
  /(?:^|\.)(?:example\.[a-z]+|example|test|invalid|localhost|local)$/i;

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
  // An unquoted 2027-01-01 or 1.0 is not a string in YAML; what the person wrote is still what counts.
  const text = (value: unknown): string =>
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : typeof value === "string" || typeof value === "number"
        ? String(value).trim()
        : "";
  /** One value: said to be missing, a placeholder, or wrong, and never more than one of them. */
  const value = (
    raw: unknown,
    label: string,
    valid: (value: string) => boolean = () => true,
    wrong = "写得不对",
  ): string => {
    const written = text(raw);
    if (!written) problems.push(`${label}：还没有填写`);
    else if (placeholderIn(written))
      problems.push(`${label}：「${written}」是占位内容`);
    else if (!valid(written)) problems.push(`${label}：「${written}」${wrong}`);
    return written;
  };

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
  const address = value(operator.address, "联系地址（operator.address）");
  const contactEmail = text(operator.contact_email);
  const contactPhone = text(operator.contact_phone);
  if (!contactEmail && !contactPhone)
    problems.push(
      "联系方式（operator.contact_email 或 operator.contact_phone）：至少填一项",
    );
  if (contactEmail)
    value(
      contactEmail,
      "联系邮箱（operator.contact_email）",
      (written) =>
        EMAIL.test(written) &&
        !RESERVED_DOMAIN.test(written.slice(written.lastIndexOf("@") + 1)),
      "不是能收信的邮箱地址",
    );
  if (contactPhone)
    value(
      contactPhone,
      "联系电话（operator.contact_phone）",
      (written) => {
        const digits = written.replace(/[\s()+-]/g, "");
        return /^\d{7,15}$/.test(digits) && !madeUpDigits(digits);
      },
      "不是有效的电话号码",
    );
  const icpNumber = value(
    settings.icp_number,
    "ICP 备案号（icp_number）",
    (written) => {
      const digits = ICP.exec(written)?.[1];
      return digits !== undefined && !madeUpDigits(digits);
    },
    "不是有效的备案号，应与工信部备案系统里的写法一致",
  );
  const policeNumber = text(settings.police_number);
  if (policeNumber)
    value(
      policeNumber,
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
    mentions: { what: string; any: readonly string[] }[],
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
    for (const { what, any } of mentions) {
      const wanted = any.filter(Boolean);
      if (wanted.length > 0 && !wanted.some((each) => written.includes(each)))
        problems.push(`${label}：正文里没有写明${what}`);
    }
    return written;
  };
  const privacy = document(files.privacy, "隐私政策（privacy.md）", [
    { what: "运营主体全称", any: [name] },
    { what: "联系方式", any: [contactEmail, contactPhone] },
    { what: "怎样注销账号", any: ["注销"] },
  ]);
  const terms = document(files.terms, "用户协议（terms.md）", [
    { what: "运营主体全称", any: [name] },
  ]);

  if (problems.length > 0) return { materials: null, problems };
  return {
    problems: [],
    materials: {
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
