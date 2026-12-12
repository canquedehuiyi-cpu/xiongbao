/**
 * 汇总表的独立核算（规格 2026-12-11-delivery-file-checks §4.3）。
 *
 * 员工交汇总表时在 `workspace_file` 上写口径（`recompute`）：来源文件、筛选、分组、求和、计数。服务器从
 * 来源文件按口径重算，和交上来的表逐组对比。金额一律换成整数（按小数位放大）用 `BigInt` 算，不用浮点。
 * 纯函数：读文件的是证据门，挡不挡回由 `deliver_task` 决定。
 */

import { readTable } from "./file-format-check";

/** `deliver_task` 的 `workspace_file.recompute`：筛选 → 分组 → 求和 / 计数。 */
export type RecomputeSpec = {
  /** 工作区里的来源 CSV / TSV。 */
  source: string;
  /** 列名 → 一个值或几个值：去首尾空白后等于其中之一才保留。全部条件都满足的行才算。 */
  where?: Record<string, string | string[]>;
  /** 分组列，0–3 列；空表示整张表只有一行总计。 */
  group_by: string[];
  /** 求和列，1–5 列，来源和结果里同名。 */
  sum: string[];
  /** 结果表里放笔数的列名。 */
  count_as?: string;
  /** 求和列固定写几位小数（0–6）：写了就逐格查，`210` 和 `210.0` 在要求 2 位时都算不对。 */
  decimals?: number;
  /** 分组时结果表必须有一行总计（第一分组列写「合计」）。总计行写了两行的，不论写没写这条都算不对。 */
  total?: boolean;
};

export type RecomputeVerdict =
  | { result: "passed" }
  | { result: "mismatch"; why: string };

type Amount = { units: bigint; scale: number };

const MAX_SCALE = 6;
const DIFFERENCES_LISTED = 10;
const BAD_ROWS_LISTED = 5;
const TOTAL_ROW = /^(合计|总计|小计|total)$/i;

/**
 * 一个格子里的金额：去千分位逗号、货币符号（¥ ￥ $ 元）和空白；括号或前导负号为负；最多 6 位小数。
 * 空格子是 0；不是数字的给 null。
 */
export function parseAmount(text: string): Amount | null {
  let value = text.replace(/[\s,¥￥$元]/g, "");
  if (value === "") return { units: 0n, scale: 0 };
  let negative = false;
  if (/^\(.*\)$/.test(value)) {
    negative = true;
    value = value.slice(1, -1);
  }
  if (value.startsWith("-")) {
    negative = !negative;
    value = value.slice(1);
  } else if (value.startsWith("+")) value = value.slice(1);
  const match = /^(\d*)(?:\.(\d*))?$/.exec(value);
  if (!match) return null;
  const whole = match[1] ?? "";
  const fraction = match[2] ?? "";
  if (whole === "" && fraction === "") return null;
  if (fraction.length > MAX_SCALE) return null;
  const units = BigInt(`${whole || "0"}${fraction}`);
  return { units: negative ? -units : units, scale: fraction.length };
}

const scaled = (amount: Amount, scale: number) =>
  amount.units * 10n ** BigInt(scale - amount.scale);

/** 按小数位写出来：`13000n` 两位 → `130.00`。 */
function shown(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units)
    .toString()
    .padStart(scale + 1, "0");
  const text =
    scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${text}` : text;
}

/** 一组的求和：每列的合计和出现过的最多小数位，以及笔数。 */
type Tally = { sums: Amount[]; count: number };

function add(tally: Tally, amounts: Amount[]) {
  tally.count++;
  amounts.forEach((amount, index) => {
    const held = tally.sums[index] as Amount;
    const scale = Math.max(held.scale, amount.scale);
    tally.sums[index] = {
      units: scaled(held, scale) + scaled(amount, scale),
      scale,
    };
  });
}

/** `amount` rounded half-up (away from zero) to `scale` decimals; `scale` is below the amount's. */
function rounded(amount: Amount, scale: number): bigint {
  const factor = 10n ** BigInt(amount.scale - scale);
  const size = amount.units < 0n ? -amount.units : amount.units;
  const kept = size / factor + ((size % factor) * 2n >= factor ? 1n : 0n);
  return amount.units < 0n ? -kept : kept;
}

/** A row whose every cell is empty: what Excel leaves behind, not a group or a record. */
const blank = (row: string[]) => row.every((value) => value.trim() === "");

const emptyTally = (columns: number): Tally => ({
  sums: Array.from({ length: columns }, () => ({ units: 0n, scale: 0 })),
  count: 0,
});

/**
 * 一组分组值的键：按 JSON 编码，值里本身带「 / 」的两组（「x / y」「z」和「x」「y / z」）不会并成一组。
 * 给人看的写法另由 {@link groupLabel} 拼。
 */
function groupKey(values: readonly string[]): string {
  return JSON.stringify(values);
}

/** 一组分组值给人看的写法：「广东 / 深圳」。 */
function groupLabel(values: readonly string[]): string {
  return values.join(" / ");
}

/** 按口径从来源重算，和交上来的结果表对比。 */
export function recompute(input: {
  spec: RecomputeSpec;
  resultPath: string;
  result: Uint8Array;
  source: Uint8Array;
}): RecomputeVerdict {
  const { spec, resultPath } = input;
  const mismatch = (why: string): RecomputeVerdict => ({
    result: "mismatch",
    why,
  });

  const source = readTable(spec.source, input.source);
  if ("problem" in source) return mismatch(`来源文件：${source.problem}`);
  const result = readTable(resultPath, input.result);
  if ("problem" in result) return mismatch(result.problem);

  const where = Object.entries(spec.where ?? {}).map(
    ([column, wanted]) =>
      [
        column,
        new Set(
          (Array.isArray(wanted) ? wanted : [wanted]).map((v) => v.trim()),
        ),
      ] as const,
  );
  const missing = (header: string[], path: string, columns: string[]) =>
    [...new Set(columns)]
      .filter((column) => !header.includes(column))
      .map((column) => `${path} 缺少列「${column}」`);
  const absent = [
    ...missing(source.header, spec.source, [
      ...spec.group_by,
      ...spec.sum,
      ...where.map(([column]) => column),
    ]),
    ...missing(result.header, resultPath, [
      ...spec.group_by,
      ...spec.sum,
      ...(spec.count_as ? [spec.count_as] : []),
    ]),
  ];
  if (absent.length > 0) return mismatch(absent.join("；"));

  const at = (header: string[], column: string) => header.indexOf(column);
  const cell = (row: string[], index: number) => (row[index] ?? "").trim();

  // 来源：筛选、分组、求和。
  const groups = new Map<string, Tally>();
  const overall = emptyTally(spec.sum.length);
  const badRows: string[] = [];
  source.rows.forEach((row, index) => {
    if (blank(row)) return;
    const kept = where.every(([column, wanted]) =>
      wanted.has(cell(row, at(source.header, column))),
    );
    if (!kept) return;
    const amounts: Amount[] = [];
    for (const column of spec.sum) {
      const amount = parseAmount(cell(row, at(source.header, column)));
      if (!amount) {
        badRows.push(`${spec.source} 第 ${index + 2} 行「${column}」不是数字`);
        return;
      }
      amounts.push(amount);
    }
    const key = groupKey(
      spec.group_by.map((column) => cell(row, at(source.header, column))),
    );
    const tally = groups.get(key) ?? emptyTally(spec.sum.length);
    add(tally, amounts);
    groups.set(key, tally);
    add(overall, amounts);
  });
  if (badRows.length > 0) {
    const more =
      badRows.length > BAD_ROWS_LISTED ? `，等 ${badRows.length} 行` : "";
    return mismatch(`${badRows.slice(0, BAD_ROWS_LISTED).join("；")}${more}`);
  }

  // 结果表：每行一组；分组时第一分组列是「合计」之类的行是总计行。
  const differences: string[] = [];
  const rows = result.rows.filter((row) => !blank(row));
  const compare = (
    label: string,
    row: string[],
    tally: Tally,
    into: string[] = differences,
  ) => {
    const prefix = label ? `${label}：` : "";
    spec.sum.forEach((column, index) => {
      const raw = cell(row, at(result.header, column));
      const handed = parseAmount(raw);
      const expected = tally.sums[index] as Amount;
      if (!handed) {
        into.push(`${prefix}${column} 交的是「${raw}」，不是数字`);
        return;
      }
      if (spec.decimals !== undefined && handed.scale !== spec.decimals)
        into.push(
          `${prefix}${column} 交的是「${raw}」，要求写 ${spec.decimals} 位小数`,
        );
      const scale = Math.max(handed.scale, expected.scale);
      if (scaled(handed, scale) === scaled(expected, scale)) return;
      // A total written to the cent (or finer) is read as rounded half-up from a source with more
      // decimals: 1.234 + 1.234 = 2.468 is 2.47. A whole number is not taken as rounding.
      // 口径写明了小数位（decimals），按那个位数四舍五入，0 位、1 位也算（Codex 复审 #121）。
      if (
        (handed.scale >= 2 || spec.decimals === handed.scale) &&
        handed.scale < expected.scale
      ) {
        const near = rounded(expected, handed.scale);
        if (handed.units === near) return;
        into.push(
          `${prefix}${column} 交的是 ${shown(handed.units, handed.scale)}，按来源算是 ${shown(expected.units, expected.scale)}，四舍五入是 ${shown(near, handed.scale)}（${tally.count} 笔）`,
        );
        return;
      }
      into.push(
        `${prefix}${column} 交的是 ${shown(scaled(handed, scale), scale)}，按来源算是 ${shown(scaled(expected, scale), scale)}（${tally.count} 笔）`,
      );
    });
    if (spec.count_as) {
      const raw = cell(row, at(result.header, spec.count_as));
      // An empty count beside a group with no rows reads as 0, like an empty amount.
      const counted = raw === "" && tally.count === 0 ? "0" : raw;
      if (counted !== String(tally.count))
        into.push(
          `${prefix}${spec.count_as} 交的是 ${raw || "空"}，按来源算是 ${tally.count}`,
        );
    }
  };

  if (spec.group_by.length === 0) {
    if (rows.length !== 1)
      differences.push(
        `${resultPath} 应该只有一行总计，交的有 ${rows.length} 行`,
      );
    else compare("", rows[0] as string[], overall);
  } else {
    const first = at(result.header, spec.group_by[0] as string);
    const seen = new Set<string>();
    let totals = 0;
    for (const row of rows) {
      if (TOTAL_ROW.test(cell(row, first))) {
        // 两行总计哪怕数一样也是错表：读的人不知道该信哪一行（交付前审计 F06）。
        if (++totals > 1) differences.push("总计行出现了不止一次");
        else compare(cell(row, first), row, overall);
        continue;
      }
      const values = spec.group_by.map((column) =>
        cell(row, at(result.header, column)),
      );
      const key = groupKey(values);
      const label = groupLabel(values);
      if (seen.has(key)) {
        differences.push(`分组「${label}」出现了不止一次`);
        continue;
      }
      seen.add(key);
      const tally = groups.get(key);
      if (!tally) {
        // A group the source has no rows for is fine when the table says so: 0 and 0 笔.
        const claims: string[] = [];
        compare(label, row, emptyTally(spec.sum.length), claims);
        if (claims.length > 0) differences.push(`多出分组「${label}」`);
        continue;
      }
      compare(label, row, tally);
    }
    for (const key of groups.keys())
      if (!seen.has(key))
        differences.push(`缺少分组「${groupLabel(JSON.parse(key))}」`);
    if (spec.total && totals === 0)
      differences.push(
        `${resultPath} 缺少总计行：第一分组列写「合计」，下面各列写总数`,
      );
  }

  if (differences.length === 0) return { result: "passed" };
  const more =
    differences.length > DIFFERENCES_LISTED
      ? `，等 ${differences.length} 处`
      : "";
  return mismatch(
    `${differences.slice(0, DIFFERENCES_LISTED).join("；")}${more}`,
  );
}
