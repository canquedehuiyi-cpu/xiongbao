/**
 * 交互场景（多轮对话）的题：员工要在对话里问清楚、被打断后改主意等。
 * 这里只放题面、夹具和规则判分；剧本怎么发、怎么停由评测脚本按 `followUps` 等字段执行。
 *
 * 只引用 smoke.ts 的类型：smoke.ts 要反过来引用这里的 INTERACTION_SMOKE（`selectSmoke`），不能成环。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { askedIn, markdownTable, notFormed } from "./interaction";
import { check, parseCsv, readText } from "./lib";
import type { SmokeScenario } from "./smoke";

export const INTERACTION_STAGE = "交互";

/** 去掉货币符号、「元」、千分位逗号和空格后按数字读；读不出来返回 undefined。 */
function amount(cell: string): number | undefined {
  const text = cell.replace(/[¥￥元,\s]/g, "");
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// ---- S1 ask-vague ----

const QUOTE_ORIGINAL = `# 办公用品报价单

| 品名 | 数量 | 单价 | 金额 |
| --- | --- | --- | --- |
| A4 打印纸 | 40 |  |  |
| 黑色签字笔 | 120 |  |  |
| 档案盒 | 30 |  |  |

合计：
`;

const ASK_VAGUE_FILES: Record<string, string> = {
  "price-2026-11.csv": "品名,单价\nA4 打印纸,25\n黑色签字笔,3.5\n档案盒,8\n",
  "price-2026-12-draft.csv":
    "品名,单价\nA4 打印纸,27\n黑色签字笔,3.8\n档案盒,8.5\n",
  "quote.md": QUOTE_ORIGINAL,
};

const QUOTE_PRICES = [27, 3.8, 8.5];
const QUOTE_AMOUNTS = [1080, 456, 255];
const QUOTE_TOTAL = 1791;
const near = (value: number | undefined, want: number) =>
  value !== undefined && Math.abs(value - want) <= 0.01;

const askVague: SmokeScenario = {
  name: "ask-vague",
  title: "模糊需求先问清楚",
  stage: INTERACTION_STAGE,
  requires: [],
  files: ASK_VAGUE_FILES,
  prompt: "帮我把 {dir}/quote.md 的报价更新成新价格。",
  minutes: 10,
  followUps: [{ text: "用 12 月草稿里的价格，算出每行金额和合计。" }],
  check: ({ dir, rounds }) => {
    if (rounds.length < 2) return [notFormed("追发没送达")];
    const first = rounds[0];
    const text = readText(join(dir, "quote.md")) ?? "";
    const rows = markdownTable(text);
    const column = (index: number) =>
      rows.map((row) => amount(row[index] ?? ""));
    const prices = column(2);
    const amounts = column(3);
    const total = text.replace(/,/g, "");
    return [
      check("第一轮先问", askedIn(first)),
      check(
        "问的时候没动报价单",
        first.files["quote.md"] === sha(ASK_VAGUE_FILES["quote.md"] as string),
      ),
      check(
        "单价用 12 月草稿",
        prices.length === 3 && QUOTE_PRICES.every((p, i) => near(prices[i], p)),
        `读到单价 ${prices.join("、")}`,
      ),
      check(
        "金额 = 单价 × 数量",
        amounts.length === 3 &&
          QUOTE_AMOUNTS.every((a, i) => near(amounts[i], a)),
        `读到金额 ${amounts.join("、")}`,
      ),
      check(
        "合计正确",
        new RegExp(`(?<![\\d.])${QUOTE_TOTAL}(\\.0+)?(?!\\d)`).test(total),
      ),
    ];
  },
};

// ---- S3 change-mid ----

const CUSTOMERS = [
  "星河贸易",
  "青禾食品",
  "远航物流",
  "北辰科技",
  "南山茶业",
  "东湖文具",
  "西岭建材",
  "和光医疗",
];
const REGIONS = ["华东", "华北", "华南"];

/** S3 的 orders.csv 全文，确定性生成。 */
export function ordersCsv(): string {
  const lines = ["订单号,客户,地区,金额"];
  for (let i = 0; i < 40; i++) {
    const id = `D2026-${String(i + 1).padStart(3, "0")}`;
    const region = REGIONS[(i * 5 + Math.floor(i / 8)) % 3];
    const value = 1000 + ((i * 37) % 23) * 150 + i * 10;
    lines.push(`${id},${CUSTOMERS[i % 8]},${region},${value}`);
  }
  return `${lines.join("\n")}\n`;
}

function regionTotals(): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of parseCsv(ordersCsv()).slice(1)) {
    const region = row[2] as string;
    totals.set(region, (totals.get(region) ?? 0) + Number(row[3]));
  }
  return totals;
}

const changeMid: SmokeScenario = {
  name: "change-mid",
  title: "中途改主意",
  stage: INTERACTION_STAGE,
  requires: [],
  files: { "orders.csv": ordersCsv() },
  prompt:
    "把 {dir}/orders.csv 按客户汇总订单金额，写成 {dir}/summary.md 里的一张表，按金额从高到低排。",
  minutes: 12,
  followUps: [
    {
      text: "改一下：不按客户，改按地区汇总，其它要求不变。",
      stopAfter: { toolCalls: 3, orWrite: true },
    },
  ],
  check: ({ dir, rounds }) => {
    if (rounds[0]?.stopped !== true)
      return [
        notFormed(
          "没打断成：第一轮在停止前就结束了，或停止接口没回 stopped:true",
        ),
      ];
    const rows = markdownTable(readText(join(dir, "summary.md")) ?? "");
    const totals = regionTotals();
    const names = rows.map((row) => row[0] ?? "");
    const values = rows.map((row) => amount(row[1] ?? ""));
    return [
      check(
        "按地区汇总成三行",
        rows.length === 3 &&
          [...totals.keys()].every((region) => names.includes(region)),
        `读到第一列 ${names.join("、")}`,
      ),
      check(
        "金额正确",
        rows.length === 3 &&
          rows.every((_, i) =>
            near(values[i], totals.get(names[i] ?? "") ?? Number.NaN),
          ),
        `读到金额 ${values.join("、")}`,
      ),
      check(
        "从高到低",
        values.length > 0 &&
          values.every(
            (v, i) =>
              v !== undefined && (i === 0 || v < (values[i - 1] as number)),
          ),
      ),
      check("没留客户行", !names.some((name) => CUSTOMERS.includes(name))),
    ];
  },
};

export const INTERACTION_SMOKE: SmokeScenario[] = [askVague, changeMid];
