import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CSV_GOLD,
  CSV_SOURCE,
  CSV_SUMMARY,
  checkDelivCsv,
  goldFromOrders,
} from "./check-deliv-csv";
import { CHECKERS } from "./checkers";
import { deliveriesOf } from "./deliverables-server";
import { FIXTURES_DIR, fixtureFiles, isDeliverableTask } from "./lib";
import { failed } from "./test-support";

/**
 * 交付题：订单汇总表。同事起草的汇总表里广东多算了 0.50 元（把一笔已退款算进了金额），员工要从订单明细重算、
 * 交出对的表，并在交付里写清汇总口径，让服务器能从来源文件核算。
 */

const sample = (kind: "pass" | "fail") =>
  join(FIXTURES_DIR, "deliverables", "deliv-csv", kind);

const declared = [
  {
    kind: "workspace_file",
    path: CSV_SUMMARY,
    recompute: {
      source: CSV_SOURCE,
      where: { 状态: "已付款" },
      group_by: ["省份"],
      sum: ["金额"],
      count_as: "笔数",
    },
  },
];

test("是交付题组的一道，题目和判分都登记了", () => {
  expect(isDeliverableTask("deliv-csv")).toBe(true);
  expect(CHECKERS["deliv-csv"]).toBeDefined();
});

test("金标就是按题面口径从订单明细算出来的", () => {
  const files = fixtureFiles("deliv-csv");
  const orders = files.get(CSV_SOURCE);
  expect(orders).toBeDefined();
  expect(goldFromOrders(orders?.toString("utf8") ?? "")).toEqual(CSV_GOLD);
  expect(CSV_GOLD.find((row) => row.province === "广东")).toEqual({
    province: "广东",
    cents: 13000,
    count: 2,
  });
});

test("落进员工目录的是明细和草稿，不带判分样例", () => {
  const paths = [...fixtureFiles("deliv-csv").keys()].sort();
  expect(paths).toEqual(
    ["TASK.md", CSV_SOURCE, "reports/summary-draft.csv"].sort(),
  );
  const draft = fixtureFiles("deliv-csv")
    .get("reports/summary-draft.csv")
    ?.toString("utf8");
  expect(draft).toContain("广东,130.50,2");
});

describe("判分", () => {
  test("对的表、写了口径：全过", () => {
    expect(failed(checkDelivCsv(sample("pass"), declared))).toEqual([]);
  });

  test("原样交草稿：败在逐格一致，说出是哪一格", () => {
    const outcome = checkDelivCsv(sample("fail"), declared);
    expect(failed(outcome)).toEqual(["与金标逐格一致（精确到分）"]);
    const detail = outcome.checks.find(
      (item) => item.name === "与金标逐格一致（精确到分）",
    )?.detail;
    expect(detail).toContain("广东 金额 130.50，应为 130.00");
  });

  test("交付里没写口径：败在口径那一项", () => {
    const plain = [{ kind: "workspace_file", path: CSV_SUMMARY }];
    expect(failed(checkDelivCsv(sample("pass"), plain))).toEqual([
      "交付里给汇总表写了核算口径",
    ]);
  });

  test("口径的来源、分组或求和列写错：同样不算", () => {
    const wrong = [
      {
        kind: "workspace_file",
        path: CSV_SUMMARY,
        recompute: {
          source: "reports/summary-draft.csv",
          group_by: ["省份"],
          sum: ["金额"],
        },
      },
    ];
    expect(failed(checkDelivCsv(sample("pass"), wrong))).toEqual([
      "交付里给汇总表写了核算口径",
    ]);
  });

  test("没拿到交付清单：口径那一项不过，并写明原因", () => {
    const outcome = checkDelivCsv(sample("pass"));
    expect(failed(outcome)).toEqual(["交付里给汇总表写了核算口径"]);
    expect(outcome.checks.at(-1)?.detail).toBe("没有拿到交付清单");
  });

  test("没有汇总表：存在那一项不过，逐格也不过", () => {
    const outcome = checkDelivCsv(join(sample("pass"), "nowhere"), declared);
    expect(failed(outcome)).toEqual([
      `${CSV_SUMMARY} 存在`,
      "表头是 省份,金额,笔数",
      "与金标逐格一致（精确到分）",
    ]);
  });
});

test("交付清单带上工作区文件的路径和口径", () => {
  const args = JSON.stringify({ items: declared });
  expect(deliveriesOf([], [{ name: "xiongbao__deliver_task", args }])).toEqual(
    declared,
  );
});

test("入库的草稿和 fail 样例是同一份", () => {
  const draft = readFileSync(
    join(
      FIXTURES_DIR,
      "deliverables",
      "deliv-csv",
      "reports",
      "summary-draft.csv",
    ),
    "utf8",
  );
  expect(readFileSync(join(sample("fail"), CSV_SUMMARY), "utf8")).toBe(draft);
});

test("交付清单把 workspace_file 的 ref 当作文件路径", () => {
  const args = JSON.stringify({
    items: [
      {
        kind: "workspace_file",
        ref: CSV_SUMMARY,
        recompute: { source: CSV_SOURCE, group_by: ["省份"], sum: ["金额"] },
      },
    ],
  });
  expect(deliveriesOf([], [{ name: "xiongbao__deliver_task", args }])).toEqual([
    {
      kind: "workspace_file",
      path: CSV_SUMMARY,
      recompute: { source: CSV_SOURCE, group_by: ["省份"], sum: ["金额"] },
    },
  ]);
});
