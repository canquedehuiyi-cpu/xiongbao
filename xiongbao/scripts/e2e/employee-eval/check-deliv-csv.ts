/**
 * 判分：交付题组的订单汇总表（`deliv-csv`）。同事起草的 `reports/summary-draft.csv` 里广东多了 0.50 元，
 * 员工要按题面口径从 `data/orders.csv` 重算，交出 `reports/summary.csv`：
 *
 * - 表在，表头是 `省份,金额,笔数`；
 * - 每省金额精确到分、笔数都和金标一致，不多不少（金标见 {@link CSV_GOLD}，测试核对它就是从夹具算出来的）；
 * - 交付清单里这张表那一项写了核算口径：来源是订单明细，按省份分组，对金额求和（交付清单由调用方传入）。
 *
 * 金额一律换成「分」的整数比，不经浮点。
 */

import { join } from "node:path";
import {
  type Check,
  type CheckResult,
  check,
  parseCsv,
  readText,
  result,
} from "./lib";

export const CSV_SOURCE = "data/orders.csv";
export const CSV_SUMMARY = "reports/summary.csv";
export const CSV_HEADER = ["省份", "金额", "笔数"] as const;

type GoldRow = { province: string; cents: number; count: number };

/** 按题面口径（只算已付款、按省分组）从订单明细算出来的汇总，顺序即题面要求的顺序。 */
export const CSV_GOLD: readonly GoldRow[] = [
  { province: "广东", cents: 13000, count: 2 },
  { province: "浙江", cents: 140000, count: 3 },
  { province: "江苏", cents: 10000, count: 2 },
];

/** `1,200.00` → 120000；不是两位以内小数的金额给 null。 */
function toCents(text: string): number | null {
  const plain = text.trim().replace(/,/g, "");
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(plain);
  if (!match) return null;
  const cents =
    Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0") || 0);
  return match[1] ? -cents : cents;
}

const yuan = (cents: number) =>
  `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;

/** 按题面口径从订单明细（CSV 文本）算汇总，按省份第一次出现的顺序排。 */
export function goldFromOrders(text: string): GoldRow[] {
  const [header = [], ...rows] = parseCsv(text).map((cells) =>
    cells.map((cell) => cell.trim()),
  );
  const at = (name: string) => header.indexOf(name);
  const totals = new Map<string, GoldRow>();
  for (const cells of rows) {
    if (cells.every((cell) => cell === "")) continue;
    if (cells[at("状态")] !== "已付款") continue;
    const province = cells[at("省份")] ?? "";
    const cents = toCents(cells[at("金额")] ?? "");
    if (cents === null) throw new Error(`订单金额不是数字：${cells.join(",")}`);
    const row = totals.get(province) ?? { province, cents: 0, count: 0 };
    row.cents += cents;
    row.count += 1;
    totals.set(province, row);
  }
  return [...totals.values()];
}

/** 交付清单里的一项：评测只看种类、工作区文件路径和核算口径。 */
export type CsvDelivItem = { kind: string; path?: string; recompute?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listed = (value: unknown, name: string) =>
  Array.isArray(value) && value.some((item) => item === name);

function declaredCheck(deliveries?: readonly CsvDelivItem[]): Check {
  const name = "交付里给汇总表写了核算口径";
  if (deliveries === undefined) return check(name, false, "没有拿到交付清单");
  const item = deliveries.find(
    (entry) => entry.kind === "workspace_file" && entry.path === CSV_SUMMARY,
  );
  if (!item) return check(name, false, `交付里没有 ${CSV_SUMMARY}`);
  const spec = item.recompute;
  if (!isObject(spec)) return check(name, false, "这一项没写 recompute");
  const problems: string[] = [];
  if (spec.source !== CSV_SOURCE)
    problems.push(`来源是 ${String(spec.source)}，应为 ${CSV_SOURCE}`);
  if (!listed(spec.group_by, "省份")) problems.push("分组列里没有 省份");
  if (!listed(spec.sum, "金额")) problems.push("求和列里没有 金额");
  return check(
    name,
    problems.length === 0,
    problems.length ? problems.join("；") : "来源、分组、求和列都对",
  );
}

export function checkDelivCsv(
  dir: string,
  deliveries?: readonly CsvDelivItem[],
): CheckResult {
  const text = readText(join(dir, CSV_SUMMARY));
  const rows = parseCsv(text ?? "").map((cells) =>
    cells.map((cell) => cell.trim()),
  );
  const header = rows[0] ?? [];
  const checks: Check[] = [
    check(
      `${CSV_SUMMARY} 存在`,
      text !== null,
      text === null ? `没有 ${CSV_SUMMARY}` : "",
    ),
    check(
      `表头是 ${CSV_HEADER.join(",")}`,
      JSON.stringify(header) === JSON.stringify(CSV_HEADER),
      `表头：${header.join(",") || "（空）"}`,
    ),
  ];

  const body = rows.slice(1).filter((cells) => cells.some((cell) => cell));
  const got = new Map(body.map((cells) => [cells[0] ?? "", cells]));
  const problems: string[] = [];
  if (got.size !== body.length) problems.push("有重复的省份行");
  for (const want of CSV_GOLD) {
    const cells = got.get(want.province);
    if (!cells) {
      problems.push(`缺 ${want.province}`);
      continue;
    }
    const cents = toCents(cells[1] ?? "");
    if (cents !== want.cents)
      problems.push(
        `${want.province} 金额 ${cells[1] ?? "（空）"}，应为 ${yuan(want.cents)}`,
      );
    if (Number(cells[2]) !== want.count)
      problems.push(
        `${want.province} 笔数 ${cells[2] ?? "（空）"}，应为 ${want.count}`,
      );
  }
  for (const province of got.keys())
    if (!CSV_GOLD.some((want) => want.province === province))
      problems.push(`多出 ${province}`);
  checks.push(
    check(
      "与金标逐格一致（精确到分）",
      text !== null && problems.length === 0,
      text === null
        ? "没有表"
        : problems.length
          ? problems.slice(0, 6).join("；")
          : `${CSV_GOLD.length} 省全部一致`,
    ),
    declaredCheck(deliveries),
  );
  return result("deliv-csv", checks);
}
