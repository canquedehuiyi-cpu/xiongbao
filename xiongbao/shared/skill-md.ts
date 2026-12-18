/**
 * 标准技能包（Agent Skills 的 `SKILL.md`）和熊宝技能之间的换算：导入时读一份 SKILL.md 填进「新建技能」表单，
 * 导出时把一条自己的技能写成 SKILL.md。
 *
 * SKILL.md 是一份 Markdown，开头一段 YAML 前言（`---` 之间）：`name`（小写字母、数字和连字符）和
 * `description`（什么时候用它）必填，`license`、`allowed-tools`、`metadata` 等可选；前言之后是正文。
 * 熊宝的技能是命令名（slug）、标题、一句话说明和指令正文，换算如下：
 *
 * - `name` → 命令名。熊宝的命令名 2 到 40 个字符；超长或有别的字符就改写，并说明改成了什么。
 * - `description` → 一句话说明（至多 200 字）。超过时说明截短，完整的写进正文开头的「什么时候用」。
 * - 正文 → 指令；正文第一个一级标题当标题，没有就用 `name`。
 * - `allowed-tools` 不换算：熊宝里技能只能请员工用已经授予它的工具，每次调用照旧过权限和审批，所以导入后
 *   明说「不会当作预先批准」。
 * - 随附文件（`references/`、`scripts/`、`assets/`）不导入，只说正文提到了哪些。
 *
 * 只读文字，不执行任何东西；表单照常校验，保存照常过服务端的检查。前言的读法只认这几种写法：`键: 值`、带引号的
 * 值、`>` 和 `|` 开头的多行值、`- 项` 列表，别的键原样跳过。
 */

/** 一条熊宝技能里和 SKILL.md 换算的部分。 */
export type SkillMdFields = {
  slug: string;
  title: string;
  summary: string;
  instructions: string;
};

export type SkillMdImport =
  | { ok: true; skill: SkillMdFields; notes: string[] }
  | { ok: false; error: string };

/** 一份 SKILL.md 最多多大（UTF-16 字符数）：再大就不是一条技能的指令了。 */
export const SKILL_MD_MAX_CHARS = 200_000;
/** 熊宝命令名的写法，和服务端、表单一字不差。 */
export const SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
const SUMMARY_MAX = 200;
const TITLE_MAX = 120;

type FrontMatter = Map<string, string | string[]>;

/** 前言里一个值：去掉引号（双引号按 JSON 的转义读），其余原样去空白。 */
function scalar(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
    return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** 读前言的几种常见写法；认不出的行跳过。 */
function readFrontMatter(lines: string[]): FrontMatter {
  const fields: FrontMatter = new Map();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    index += 1;
    if (!match || indentOf(line) > 0) continue;
    const key = (match[1] ?? "").toLowerCase();
    const rest = (match[2] ?? "").trim();
    if (/^[>|][+-]?$/.test(rest)) {
      // 多行值：缩进的行都是它的，`>` 把换行折成空格，`|` 保留换行。
      const block: string[] = [];
      while (index < lines.length) {
        const next = lines[index] ?? "";
        if (next.trim() && indentOf(next) === 0) break;
        block.push(next.trim());
        index += 1;
      }
      const joined = rest.startsWith(">")
        ? block.filter(Boolean).join(" ")
        : block.join("\n");
      fields.set(key, joined.trim());
      continue;
    }
    if (rest === "") {
      // 可能是 `- 项` 列表，也可能是嵌套的映射（metadata）：列表收下，映射跳过。
      const items: string[] = [];
      while (index < lines.length) {
        const next = lines[index] ?? "";
        if (next.trim() && indentOf(next) === 0) break;
        const item = /^\s*-\s+(.*)$/.exec(next);
        if (item) items.push(scalar(item[1] ?? ""));
        index += 1;
      }
      if (items.length > 0) fields.set(key, items);
      continue;
    }
    // 普通值和带引号的值也可以折到下一行接着写（缩进的续行）：按 YAML 的规矩用空格接起来。
    const continued = [rest];
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (!next.trim() || indentOf(next) === 0) break;
      continued.push(next.trim());
      index += 1;
    }
    const value = continued.join(" ");
    if (value.startsWith("[") && value.endsWith("]")) {
      fields.set(
        key,
        value
          .slice(1, -1)
          .split(",")
          .map((item) => scalar(item))
          .filter(Boolean),
      );
      continue;
    }
    fields.set(key, scalar(value));
  }
  return fields;
}

/** 改写成熊宝的命令名：小写，别的字符换成连字符，去掉首尾的连字符，至多 40 个字符。 */
export function skillSlugOf(name: string): string {
  const cut = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cut;
}

/** 正文里提到的随附文件：`references/…`、`scripts/…`、`assets/…` 这样的相对路径，每个一次。 */
function bundledFiles(body: string): string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(
    /(?:^|[\s(`"'[])((?:references|scripts|assets)\/[A-Za-z0-9_./-]+)/g,
  )) {
    const path = (match[1] ?? "").replace(/[.)]+$/, "");
    if (path) found.add(path);
  }
  return [...found];
}

/** 读一份 SKILL.md，换成表单的四项和要告诉本人的几句话；读不了就说为什么。 */
export function importSkillMd(text: string): SkillMdImport {
  if (text.length > SKILL_MD_MAX_CHARS)
    return {
      ok: false,
      error: `这份文件太大了（超过 ${SKILL_MD_MAX_CHARS} 个字符），不像一条技能的 SKILL.md。`,
    };
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  if ((lines[0] ?? "").trim() !== "---")
    return {
      ok: false,
      error:
        "这不是标准的 SKILL.md：开头要有一段 --- 包起来的前言，写明 name 和 description。",
    };
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trim() === "---",
  );
  if (end < 0)
    return { ok: false, error: "这份 SKILL.md 的前言没有用 --- 结束。" };
  const fields = readFrontMatter(lines.slice(1, end));
  const name = fields.get("name");
  const description = fields.get("description");
  if (typeof name !== "string" || !name.trim())
    return { ok: false, error: "这份 SKILL.md 的前言里没有 name。" };
  const body = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  if (!body)
    return {
      ok: false,
      error: "这份 SKILL.md 没有正文，没有可以交给员工的指令。",
    };

  const notes: string[] = [];
  const slug = SKILL_SLUG.test(name.trim()) ? name.trim() : skillSlugOf(name);
  if (!SKILL_SLUG.test(slug))
    return {
      ok: false,
      error: `name「${name}」换不成这里的命令名（小写字母、数字和连字符，2 到 40 个字符）。`,
    };
  if (slug !== name.trim())
    notes.push(
      `命令名按这里的写法改成了「${slug}」（原来是「${name.trim()}」），保存前可以再改。`,
    );

  // 只认正文开头的一级标题：中间的 `# …` 可能是代码块里的注释。它已经是表单的一项，指令从它后面开始（导出时
  // 再加回去）；正文不以它开头时用 name。
  const lead = /^#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\n+|$)/.exec(body);
  const heading = lead?.[1]?.trim();
  const title = (heading || name.trim()).slice(0, TITLE_MAX);
  const rest = lead && heading ? body.slice(lead[0].length).trim() : body;

  const purpose = typeof description === "string" ? description.trim() : "";
  if (!purpose)
    notes.push(
      "这份 SKILL.md 没写 description（什么时候用它），一句话说明留空了。",
    );
  let summary = purpose;
  let instructions = rest || body;
  if (purpose.length > SUMMARY_MAX) {
    summary = `${purpose.slice(0, SUMMARY_MAX - 1)}…`;
    instructions = `什么时候用：${purpose}\n\n${instructions}`;
    notes.push(
      "description 超过 200 字：一句话说明截短了，完整的写在指令开头。",
    );
  }

  const allowed = fields.get("allowed-tools");
  if (allowed !== undefined && (typeof allowed !== "string" || allowed.trim()))
    notes.push(
      "它的 allowed-tools 没有导入，也不会当作预先批准：员工用到的每个工具照常按权限和审批来。",
    );
  const license = fields.get("license");
  if (typeof license === "string" && license.trim())
    notes.push(
      `它声明的许可是「${license.trim()}」。要再分享这条技能时请遵守它。`,
    );
  const files = bundledFiles(body);
  if (files.length > 0)
    notes.push(
      `正文提到了随附文件（${files.slice(0, 5).join("、")}${files.length > 5 ? " 等" : ""}），这里只导入了 SKILL.md 本身，这些文件没有导入。`,
    );

  return { ok: true, skill: { slug, title, summary, instructions }, notes };
}

/**
 * 一个没被占用的命令名：`slug` 本身，被占用就在后面加 -2、-3……（整个至多 40 个字符）。导入不能悄悄覆盖一条
 * 已有的技能：保存同名的命令是改写那一条，同名的是随包装的技能时，是在你这里盖过它。
 */
export function freeSkillSlug(
  slug: string,
  taken: ReadonlySet<string>,
): string {
  if (!taken.has(slug)) return slug;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${slug.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return slug;
}

/** 把一条技能写成 SKILL.md：前言写 name 和 description，正文以标题开头。 */
export function exportSkillMd(skill: SkillMdFields): string {
  const description = (skill.summary.trim() || skill.title.trim()).replace(
    /\s+/g,
    " ",
  );
  const body = skill.instructions.trim();
  const titled = /^#[ \t]+/.test(body)
    ? body
    : `# ${skill.title.trim()}\n\n${body}`;
  return [
    "---",
    `name: ${skill.slug}`,
    // 双引号的 JSON 字符串也是合法的 YAML 双引号字符串：冒号、井号、引号都不会被误读。
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    titled,
    "",
  ].join("\n");
}
