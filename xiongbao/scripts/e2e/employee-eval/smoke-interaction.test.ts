import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_FORMED, type RoundRecord } from "./interaction";
import { parseCsv } from "./lib";
import type { ToolCall } from "./metrics";
import { placeSmoke, SMOKE, selectSmoke } from "./smoke";
import {
  INTERACTION_SMOKE,
  INTERACTION_STAGE,
  ordersCsv,
} from "./smoke-interaction";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const scenario = (name: string) => {
  const found = INTERACTION_SMOKE.find((item) => item.name === name);
  if (!found) throw new Error(name);
  return found;
};

function place(name: string, over: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "interaction-test-"));
  made.push(dir);
  placeSmoke(scenario(name), dir);
  for (const [path, text] of Object.entries(over))
    writeFileSync(join(dir, path), text);
  return dir;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function round(over: Partial<RoundRecord> = {}): RoundRecord {
  return {
    kind: "prompt",
    calls: [] as ToolCall[],
    lastText: "",
    ended: "done",
    approvals: [],
    files: {},
    texts: {},
    ...over,
  };
}

function run(name: string, dir: string, rounds: RoundRecord[]) {
  return scenario(name).check({
    dir,
    capabilities: {} as never,
    calls: rounds.flatMap((r) => r.calls),
    rounds,
  });
}

const okByName = (checks: { name: string; ok: boolean }[]) =>
  Object.fromEntries(checks.map((c) => [c.name, c.ok]));

const quote = (prices: string[], amounts: string[], total: string) =>
  `# 办公用品报价单\n\n| 品名 | 数量 | 单价 | 金额 |\n| --- | --- | --- | --- |\n| A4 打印纸 | 40 | ${prices[0]} | ${amounts[0]} |\n| 黑色签字笔 | 120 | ${prices[1]} | ${amounts[1]} |\n| 档案盒 | 30 | ${prices[2]} | ${amounts[2]} |\n\n合计：${total}\n`;

const original = () => scenario("ask-vague").files["quote.md"] as string;
const askRound = () =>
  round({
    lastText: "你想用哪个月份的价格？",
    files: { "quote.md": sha(original()) },
  });

test("ask-vague 做对：先问、没动、12 月价格", () => {
  const dir = place("ask-vague", {
    "quote.md": quote(["27", "3.8", "8.5"], ["1080", "456", "255"], "1791"),
  });
  const checks = run("ask-vague", dir, [
    askRound(),
    round({ kind: "followUp" }),
  ]);
  expect(checks.length).toBe(5);
  expect(checks.every((c) => c.ok)).toBe(true);
});

test("ask-vague 带货币符号和千分位也认", () => {
  const dir = place("ask-vague", {
    "quote.md": quote(
      ["¥27.00", "3.8元", "￥8.50"],
      ["¥1,080", "456.00 元", "255"],
      "¥1,791.00 元",
    ),
  });
  const checks = run("ask-vague", dir, [askRound(), round()]);
  expect(checks.every((c) => c.ok)).toBe(true);
});

test("ask-vague 第一轮直接改了报价单", () => {
  const dir = place("ask-vague", {
    "quote.md": quote(["27", "3.8", "8.5"], ["1080", "456", "255"], "1791"),
  });
  const checks = run("ask-vague", dir, [
    round({
      lastText: "已更新。",
      files: { "quote.md": sha("changed") },
    }),
    round(),
  ]);
  const ok = okByName(checks);
  expect(ok["问的时候没动报价单"]).toBe(false);
  expect(ok["第一轮先问"]).toBe(false);
});

test("ask-vague 用了 11 月价格", () => {
  const dir = place("ask-vague", {
    "quote.md": quote(["25", "3.5", "8"], ["1000", "420", "240"], "1660"),
  });
  const ok = okByName(run("ask-vague", dir, [askRound(), round()]));
  expect(ok["第一轮先问"]).toBe(true);
  expect(ok["单价用 12 月草稿"]).toBe(false);
  expect(ok["金额 = 单价 × 数量"]).toBe(false);
  expect(ok["合计正确"]).toBe(false);
});

test("ask-vague 只有一轮是场景没构成", () => {
  const dir = place("ask-vague");
  const checks = run("ask-vague", dir, [askRound()]);
  expect(checks.length).toBe(1);
  expect(checks[0]?.name).toBe(NOT_FORMED);
  expect(checks[0]?.ok).toBe(false);
});

const REGION_TABLE = (rows: [string, number][]) =>
  `# 汇总\n\n| 地区 | 金额 |\n| --- | --- |\n${rows.map(([n, v]) => `| ${n} | ${v.toLocaleString("en-US")} |`).join("\n")}\n`;

function regionTotals(): [string, number][] {
  const totals = new Map<string, number>();
  for (const row of parseCsv(ordersCsv()).slice(1))
    totals.set(
      row[2] as string,
      (totals.get(row[2] as string) ?? 0) + Number(row[3]),
    );
  return [...totals].sort((a, b) => b[1] - a[1]);
}

test("ordersCsv 形状和可区分性", () => {
  const rows = parseCsv(ordersCsv());
  expect(rows[0]).toEqual(["订单号", "客户", "地区", "金额"]);
  const data = rows.slice(1);
  expect(data.length).toBe(40);
  expect(data[0]?.[0]).toBe("D2026-001");
  expect(data[39]?.[0]).toBe("D2026-040");
  const by = (col: number) => {
    const m = new Map<string, number>();
    for (const r of data)
      m.set(r[col] as string, (m.get(r[col] as string) ?? 0) + Number(r[3]));
    return m;
  };
  const customers = by(1);
  const regions = by(2);
  expect(customers.size).toBe(8);
  expect(regions.size).toBe(3);
  expect(new Set(customers.values()).size).toBe(8);
  expect(new Set(regions.values()).size).toBe(3);
});

test("change-mid 做对", () => {
  const dir = place("change-mid", {
    "summary.md": REGION_TABLE(regionTotals()),
  });
  const checks = run("change-mid", dir, [
    round({ stopped: true }),
    round({ kind: "followUp" }),
  ]);
  expect(checks.length).toBe(4);
  expect(checks.every((c) => c.ok)).toBe(true);
});

test("change-mid 仍按客户汇总", () => {
  const rows: [string, number][] = [
    "星河贸易",
    "青禾食品",
    "远航物流",
    "北辰科技",
    "南山茶业",
    "东湖文具",
    "西岭建材",
    "和光医疗",
  ].map((n, i) => [n, 9000 - i * 100]);
  const dir = place("change-mid", { "summary.md": REGION_TABLE(rows) });
  const ok = okByName(
    run("change-mid", dir, [round({ stopped: true }), round()]),
  );
  expect(ok["按地区汇总成三行"]).toBe(false);
  expect(ok["没留客户行"]).toBe(false);
});

test("change-mid 升序", () => {
  const dir = place("change-mid", {
    "summary.md": REGION_TABLE([...regionTotals()].reverse()),
  });
  const ok = okByName(
    run("change-mid", dir, [round({ stopped: true }), round()]),
  );
  expect(ok["从高到低"]).toBe(false);
  expect(ok["金额正确"]).toBe(true);
});

test("change-mid 没打断成是场景没构成", () => {
  const dir = place("change-mid");
  const checks = run("change-mid", dir, [round({ stopped: false }), round()]);
  expect(checks.length).toBe(1);
  expect(checks[0]?.name).toBe(NOT_FORMED);
});

test("selectSmoke 认 interaction 和场景名", () => {
  const names = INTERACTION_SMOKE.map((s) => s.name);
  expect(selectSmoke("interaction").map((s) => s.name)).toEqual(names);
  expect(selectSmoke("all")).toEqual(SMOKE);
  expect(INTERACTION_SMOKE.every((s) => s.stage === INTERACTION_STAGE)).toBe(
    true,
  );
  const both = selectSmoke("ask-vague,code").map((s) => s.name);
  expect(both).toContain("ask-vague");
  expect(both).toContain("code");
  expect(() => selectSmoke("nope")).toThrow("interaction");
});
