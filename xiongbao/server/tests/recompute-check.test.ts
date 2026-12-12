import { describe, expect, test } from "bun:test";
import {
  parseAmount,
  type RecomputeSpec,
  recompute,
} from "../src/tasks/recompute-check";

const utf8 = (text: string) => new TextEncoder().encode(text);
const byProvince: RecomputeSpec = {
  source: "data/orders.csv",
  group_by: ["省份"],
  sum: ["金额"],
  count_as: "笔数",
};
const check = (
  source: string,
  result: string,
  spec: RecomputeSpec = byProvince,
) =>
  recompute({
    spec,
    resultPath: "reports/按省汇总.csv",
    result: utf8(result),
    source: utf8(source),
  });
const whyOf = (verdict: ReturnType<typeof recompute>) => {
  if (verdict.result !== "mismatch")
    throw new Error(`expected a mismatch, got ${JSON.stringify(verdict)}`);
  return verdict.why;
};

const orders = "省份,金额\n广东,120.50\n广东,9.50\n";

describe("parseAmount", () => {
  test("thousands separators and currency signs", () => {
    expect(parseAmount("¥1,200.50")).toEqual({ units: 120050n, scale: 2 });
    expect(parseAmount("$3")).toEqual({ units: 3n, scale: 0 });
    expect(parseAmount("8元")).toEqual({ units: 8n, scale: 0 });
    expect(parseAmount(" ￥ 0.125 ")).toEqual({ units: 125n, scale: 3 });
  });

  test("refunds are negative", () => {
    expect(parseAmount("(20.00)")).toEqual({ units: -2000n, scale: 2 });
    expect(parseAmount("-5")).toEqual({ units: -5n, scale: 0 });
  });

  test("an empty cell is 0 and words are not numbers", () => {
    expect(parseAmount("")).toEqual({ units: 0n, scale: 0 });
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount("1.2.3")).toBeNull();
    expect(parseAmount("1.1234567")).toBeNull();
  });
});

describe("recompute", () => {
  test("the 130.50 case from production is caught", () => {
    expect(whyOf(check(orders, "省份,金额,笔数\n广东,130.50,2\n"))).toContain(
      "广东：金额 交的是 130.50，按来源算是 130.00（2 笔）",
    );
  });

  test("the corrected table passes", () => {
    expect(check(orders, "省份,金额,笔数\n广东,130.00,2\n")).toEqual({
      result: "passed",
    });
    // 130 and 130.00 are the same amount.
    expect(check(orders, "省份,金额,笔数\n广东,130,2\n")).toEqual({
      result: "passed",
    });
  });

  test("a wrong count is caught", () => {
    expect(whyOf(check(orders, "省份,金额,笔数\n广东,130.00,3\n"))).toContain(
      "广东：笔数 交的是 3，按来源算是 2",
    );
  });

  test("refunds, thousands separators and currency signs add up exactly", () => {
    const source =
      '省份,金额\n广东,"¥1,200.50"\n广东,(20.00)\n广东,-5\n广东,$0.10\n';
    expect(check(source, "省份,金额,笔数\n广东,1175.60,4\n")).toEqual({
      result: "passed",
    });
  });

  test("where keeps rows matching any listed value", () => {
    const source =
      "省份,状态,金额\n广东,已支付,10\n广东,已退款,-3\n广东,已取消,100\n";
    const spec = { ...byProvince, where: { 状态: ["已支付", "已退款"] } };
    expect(check(source, "省份,金额,笔数\n广东,7,2\n", spec)).toEqual({
      result: "passed",
    });
    expect(
      check(source, "省份,金额,笔数\n广东,10,1\n", {
        ...byProvince,
        where: { 状态: "已支付" },
      }),
    ).toEqual({ result: "passed" });
  });

  test("no grouping means one total row", () => {
    const spec: RecomputeSpec = {
      source: "data/orders.csv",
      group_by: [],
      sum: ["金额"],
    };
    expect(check(orders, "金额\n130.00\n", spec)).toEqual({ result: "passed" });
    expect(whyOf(check(orders, "金额\n130.50\n", spec))).toContain(
      "金额 交的是 130.50，按来源算是 130.00",
    );
  });

  test("a missing group and an extra group are both reported", () => {
    const source = "省份,金额\n广东,1\n浙江,2\n";
    const why = whyOf(check(source, "省份,金额,笔数\n广东,1,1\n上海,2,1\n"));
    expect(why).toContain("缺少分组「浙江」");
    expect(why).toContain("多出分组「上海」");
  });

  test("the total row must equal the groups", () => {
    const source = "省份,金额\n广东,120.50\n浙江,9.50\n";
    expect(
      check(
        source,
        "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n合计,130.00,2\n",
      ),
    ).toEqual({ result: "passed" });
    expect(
      whyOf(
        check(
          source,
          "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n合计,140.00,2\n",
        ),
      ),
    ).toContain("合计：金额 交的是 140.00，按来源算是 130.00");
    expect(
      check(
        source,
        "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\nTotal,130,2\n",
      ),
    ).toEqual({ result: "passed" });
  });

  test("a non-number in the source names its rows", () => {
    const source = "省份,金额\n广东,1\n广东,2\n广东,abc\n";
    expect(whyOf(check(source, "省份,金额,笔数\n广东,3,3\n"))).toContain(
      "data/orders.csv 第 4 行「金额」不是数字",
    );
  });

  test("missing columns are named", () => {
    expect(whyOf(check(orders, "省份,金额\n广东,130.00\n"))).toContain(
      "缺少列「笔数」",
    );
    expect(
      whyOf(check("省份,价格\n广东,1\n", "省份,金额,笔数\n广东,1,1\n")),
    ).toContain("data/orders.csv 缺少列「金额」");
  });

  test("a broken source table is a mismatch that says so", () => {
    expect(
      whyOf(check("省份,金额\n广东,1,2\n", "省份,金额,笔数\n广东,1,1\n")),
    ).toContain("来源文件");
  });

  test("a source with BOM is recomputed the same", () => {
    const source = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(orders)]);
    expect(
      recompute({
        spec: byProvince,
        resultPath: "reports/按省汇总.csv",
        result: utf8("﻿省份,金额,笔数\n广东,130.00,2\n"),
        source,
      }),
    ).toEqual({ result: "passed" });
  });

  test("group values are compared trimmed", () => {
    expect(
      check(
        "省份,金额\n 广东 ,120.50\n广东,9.50\n",
        "省份,金额,笔数\n广东 ,130.00,2\n",
      ),
    ).toEqual({ result: "passed" });
  });

  test("an empty cell in the result counts as 0", () => {
    const source = "省份,金额\n广东,0\n";
    expect(check(source, "省份,金额,笔数\n广东,,1\n")).toEqual({
      result: "passed",
    });
  });

  test("only the first ten differences are listed", () => {
    const provinces = Array.from({ length: 12 }, (_, index) => `省${index}`);
    const source = `省份,金额\n${provinces.map((name) => `${name},1`).join("\n")}\n`;
    const result = `省份,金额,笔数\n${provinces.map((name) => `${name},2,1`).join("\n")}\n`;
    const why = whyOf(check(source, result));
    expect(why.match(/交的是/g)?.length).toBe(10);
    expect(why.endsWith("等 12 处")).toBe(true);
  });

  test("a listed group with 0 笔 is not an extra group", () => {
    const paid: RecomputeSpec = { ...byProvince, where: { 状态: "已支付" } };
    const source = "省份,状态,金额\n广东,已支付,10\n浙江,已取消,5\n";
    // 浙江 has rows but none paid; 上海 is not in the source at all. Both are honest 0 rows.
    expect(
      check(source, "省份,金额,笔数\n广东,10,1\n浙江,,0\n上海,0.00,\n", paid),
    ).toEqual({ result: "passed" });
    // A group the source has no rows for but that claims money or rows is still extra.
    const why = whyOf(
      check(source, "省份,金额,笔数\n广东,10,1\n上海,3,1\n", paid),
    );
    expect(why).toContain("多出分组「上海」");
  });

  test("blank rows Excel leaves behind are not a group", () => {
    const source = "省份,金额\r\n广东,120.50\r\n,\r\n广东,9.50\r\n,,\r\n";
    expect(check(source, "省份,金额,笔数\r\n广东,130.00,2\r\n,,\r\n")).toEqual({
      result: "passed",
    });
  });

  test("group values containing the separator stay separate groups", () => {
    const two: RecomputeSpec = { ...byProvince, group_by: ["甲", "乙"] };
    const source = "甲,乙,金额\nx / y,z,10\nx,y / z,20\n";
    expect(whyOf(check(source, "甲,乙,金额,笔数\nx / y,z,30,2\n", two))).toBe(
      "x / y / z：金额 交的是 30，按来源算是 10（1 笔）；x / y / z：笔数 交的是 2，按来源算是 1；缺少分组「x / y / z」",
    );
  });

  test("a total rounded to the cent matches a source with more decimals", () => {
    const source = "省份,金额\n广东,1.234\n广东,1.234\n";
    // 2.468 rounds half-up to 2.47.
    expect(check(source, "省份,金额,笔数\n广东,2.47,2\n")).toEqual({
      result: "passed",
    });
    // Rounded wrong is still wrong, and the message gives the rounded figure.
    const why = whyOf(check(source, "省份,金额,笔数\n广东,2.46,2\n"));
    expect(why).toContain("交的是 2.46");
    expect(why).toContain("2.47");
    // A whole-number total is not taken as rounding: 2 is not 2.468.
    expect(whyOf(check(source, "省份,金额,笔数\n广东,2,2\n"))).toContain(
      "交的是 2.000",
    );
  });

  describe("business checks (交付前审计 F06)", () => {
    const source = "省份,金额\n广东,120.50\n浙江,9.50\n";
    test("two total rows are refused even when both are right", () => {
      expect(
        whyOf(
          check(
            source,
            "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n合计,130.00,2\n总计,130.00,2\n",
          ),
        ),
      ).toBe("总计行出现了不止一次");
    });
    test("total: true needs a total row", () => {
      const spec = { ...byProvince, total: true };
      expect(
        whyOf(
          check(source, "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n", spec),
        ),
      ).toBe(
        "reports/按省汇总.csv 缺少总计行：第一分组列写「合计」，下面各列写总数",
      );
      expect(
        check(
          source,
          "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n合计,130.00,2\n",
          spec,
        ),
      ).toEqual({ result: "passed" });
      // Without the flag a table with no total row is still fine.
      expect(
        check(source, "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n"),
      ).toEqual({ result: "passed" });
    });
    test("decimals fixes the places of every amount", () => {
      const spec = { ...byProvince, decimals: 2 };
      expect(
        check(source, "省份,金额,笔数\n广东,120.50,1\n浙江,9.50,1\n", spec),
      ).toEqual({ result: "passed" });
      const why = whyOf(
        check(
          source,
          "省份,金额,笔数\n广东,120.5,1\n浙江,9.50,1\n合计,130,2\n",
          spec,
        ),
      );
      expect(why).toContain("广东：金额 交的是「120.5」，要求写 2 位小数");
      expect(why).toContain("合计：金额 交的是「130」，要求写 2 位小数");
      expect(why).not.toContain("浙江");
      // Without decimals the same values pass: 120.5 is 120.50.
      expect(
        check(
          source,
          "省份,金额,笔数\n广东,120.5,1\n浙江,9.50,1\n合计,130,2\n",
        ),
      ).toEqual({ result: "passed" });
    });
    test("decimals 0 or 1 accepts the total rounded to that many places (Codex 复审 #121)", () => {
      const fine = "省份,金额\n广东,1.26\n";
      expect(
        check(fine, "省份,金额,笔数\n广东,1,1\n", {
          ...byProvince,
          decimals: 0,
        }),
      ).toEqual({ result: "passed" });
      expect(
        check(fine, "省份,金额,笔数\n广东,1.3,1\n", {
          ...byProvince,
          decimals: 1,
        }),
      ).toEqual({ result: "passed" });
      expect(
        whyOf(
          check(fine, "省份,金额,笔数\n广东,1.2,1\n", {
            ...byProvince,
            decimals: 1,
          }),
        ),
      ).toContain("四舍五入是 1.3");
    });
  });
});
