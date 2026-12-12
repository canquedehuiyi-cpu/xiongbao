import { expect, test } from "bun:test";
import type { Database } from "../src/db/client";
import {
  createEvidenceGate,
  fixLinesFor,
  isStrictTestKind,
  isTestKind,
  passEvidenceIn,
  recomputeNotDeclared,
  refusedPathText,
  requiredItemMet,
  requiredItemsOf,
} from "../src/tasks/evidence-gate";

/**
 * 「必需：…」 in a card's criteria names what a hand-in must mention (spec 2026-11-15-delivery-loop §5).
 * An item is cut out by punctuation, and by 「和」「及」 only where they stand apart: inside a word they
 * are part of it, and a one-character item would be met by almost any hand-in.
 */
test("required items are split on punctuation, and on 和 / 及 only when they stand apart", () => {
  expect(requiredItemsOf("三家都核对完。必需：A家、B家，C家")).toEqual([
    "A家",
    "B家",
    "C家",
  ]);
  expect(requiredItemsOf("必需: 发票/收据; 其余随意")).toEqual([
    "发票",
    "收据",
  ]);
  expect(requiredItemsOf("必需：涉及金额、发票和收据")).toEqual([
    "涉及金额",
    "发票和收据",
  ]);
  expect(requiredItemsOf("必需：汇总表 和 原始凭证 及 说明")).toEqual([
    "汇总表",
    "原始凭证",
    "说明",
  ]);
  expect(requiredItemsOf("必需：三家等")).toEqual(["三家"]);
  expect(requiredItemsOf("结论写清楚")).toEqual([]);
  expect(requiredItemsOf(null)).toEqual([]);
});

/*
 * 必需项的比对（第二轮压步数）：标点、括号、引号、空格不影响；整项是子串，或拆出的各段（长度 >= 2）都出现。
 * 完全没提到的仍然算缺。
 */
test("a required item is met when its punctuation differs, or when each of its parts is named", () => {
  expect(requiredItemMet("汇总表", "交付物：汇总表.xlsx")).toBe(true);
  // 测试类必需项要有通过证据：光写「已跑」不算（交付前审计 F01）。
  expect(requiredItemMet("单元测试(unit)", "已跑 单元测试 “unit”")).toBe(false);
  expect(
    requiredItemMet("单元测试(unit)", "已跑 单元测试 “unit”：12 pass 0 fail", [
      "已跑 单元测试 “unit”：12 pass 0 fail",
    ]),
  ).toBe(true);
  expect(requiredItemMet("README 更新", "更新了 README 文件")).toBe(true);
  expect(requiredItemMet("A-B  Report", "a b report 已核对")).toBe(true);
});

test("a required item nobody mentions is still missing", () => {
  expect(requiredItemMet("发票", "交付物：汇总表 自查：核对了三家")).toBe(
    false,
  );
  expect(requiredItemMet("README 更新", "更新了文档")).toBe(false);
  // 单个汉字的段不算：只提到「更」不能让「更新日志」对上。
  expect(requiredItemMet("更 新", "更改了配置")).toBe(false);
});

test("a Chinese part with no spaces is met when most of its two-character pairs are named", () => {
  expect(
    requiredItemMet(
      "compare.md 五个项目小节齐全且数据有出处",
      "compare.md：五个项目小节齐全，数据都有出处",
    ),
  ).toBe(true);
  expect(requiredItemMet("代码改名完成", "改名完成：calcPrice→lineTotal")).toBe(
    true,
  );
  // Too few pairs named: still missing.
  expect(requiredItemMet("汇总表列齐全", "写了检索日期")).toBe(false);
  // A part without Han characters still has to be named whole.
  expect(requiredItemMet("compare.md 小节齐全", "report.md 小节齐全")).toBe(
    false,
  );
});

/* 测试类必需项：自查或交付物标题里有测试/校验通过的证据就算对上（同一条里，不跨条拼）。 */
const met = (required: string, ...segments: string[]) =>
  requiredItemMet(required, segments.join(" "), segments);

test("测试类必需项认真实写法的通过证据", () => {
  expect(met("测试通过", "bun test：exit 0，1 pass / 0 fail")).toBe(true);
  expect(
    met("bun test 通过记录", "bun test 通过记录：退出码 0，1 pass / 0 fail"),
  ).toBe(true);
  expect(
    met(
      "验证记录",
      "验证记录（干净跑）：rm -rf .cache out && bun run import，exit=0",
    ),
  ).toBe(true);
  expect(met("bun test 通过", "bun test v1.4.4 … 1 pass 0 fail")).toBe(true);
  expect(met("pytest 通过", "pytest -q：12 passed")).toBe(true);
});

test("测试类必需项：失败、没提测试、跨条拼都不算", () => {
  expect(met("测试通过", "bun test：2 fail")).toBe(false);
  expect(met("测试通过", "bun test：1 pass, 2 fail")).toBe(false);
  expect(met("测试通过", "bun test 未通过")).toBe(false);
  expect(met("测试通过", "汇总表已生成，格式正确")).toBe(false);
  // 测试词在一条、通过字样在另一条：不拼。
  expect(met("测试通过", "跑了 bun test", "文件已保存，exit 0")).toBe(false);
  // 点名 bun test 的必需项，证据里是别的命令且没有 test/测试 字样。
  expect(met("bun test 通过", "校验脚本 exit 0")).toBe(false);
});

test("非测试类必需项的行为不变", () => {
  expect(met("README 更新", "bun test：exit 0，1 pass / 0 fail")).toBe(false);
  expect(met("README 更新", "更新了 README 文件")).toBe(true);
});

test("passEvidenceIn", () => {
  expect(passEvidenceIn("go test ./... ok")).toBe(true);
  expect(passEvidenceIn("vitest 全绿")).toBe(true);
  expect(passEvidenceIn("npm test：3 failed")).toBe(false);
  expect(passEvidenceIn("exit 0")).toBe(false);
});

/*
 * 挡回原因里写被拒的路径本身，但只写前 200 个字（v0.2.17 修复评审）：ref 最长 4000 字，原样写进原因会
 * 把一句话撑成一屏。超出的部分用「…」结尾；按字符截，不把一个汉字或表情切成半个。
 */
test("a refused path is quoted in full up to 200 characters, and cut with … past that", () => {
  expect(refusedPathText("/workspace/测试-test.txt")).toBe(
    "/workspace/测试-test.txt",
  );
  expect(refusedPathText(`  /a/b.txt  `)).toBe("/a/b.txt");
  const exact = `/${"路".repeat(199)}`;
  expect(refusedPathText(exact)).toBe(exact);
  const long = `/${"径".repeat(3999)}`;
  const cut = refusedPathText(long);
  expect([...cut]).toHaveLength(201);
  expect(cut.endsWith("…")).toBe(true);
  expect(cut.startsWith(`/${"径".repeat(199)}`)).toBe(true);
  // 表情是两个 UTF-16 单位：截在字符边界上，不留半个。
  const emoji = `/${"😀".repeat(300)}`;
  expect([...refusedPathText(emoji)]).toHaveLength(201);
  expect(refusedPathText(emoji)).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/,
  );
});

/*
 * 挡回时逐项给出照抄的改法：每个缺项一行，原样引用缺项名；测试类要求同一条里写命令和通过结果。
 */
const exampleOf = (line: string) => line.match(/例如「([^」]*)」/)?.[1] ?? "";

test("fixLinesFor writes one copyable line per missing item, quoting it verbatim", () => {
  const [plain, testKind] = fixLinesFor(["汇总表", "测试通过"]);
  expect(plain).toContain("「汇总表」开头");
  expect(testKind).toContain("同一条 checks");
  expect(testKind).toContain("<命令> → <输出>");
  expect(testKind).not.toContain("bun test 5 pass");
});

test("following the fix line makes the item met", () => {
  for (const item of ["汇总表", "测试通过"]) {
    const [line] = fixLinesFor([item]);
    const example = exampleOf(line)
      .replace("<命令>", "bun test")
      .replace("<输出>", "5 pass / 0 fail");
    expect(example).not.toBe("");
    expect(requiredItemMet(item, example, [example])).toBe(true);
  }
  expect(isTestKind("测试通过")).toBe(true);
});

test("the unfilled test-kind example does not pass; filled with a real command and output it does", () => {
  for (const item of ["bun test", "单元测试", "pytest"]) {
    expect(isTestKind(item)).toBe(true);
    const example = exampleOf(fixLinesFor([item])[0] ?? "");
    expect(example).not.toBe("");
    // named 留空：只看「测试证据」这条路（点名一项本身在别处另算）。
    expect(requiredItemMet(item, "", [example])).toBe(false);
    expect(passEvidenceIn(example)).toBe(false);
    const filled = example
      .replace("<命令>", "bun test")
      .replace("<输出>", "5 pass / 0 fail");
    expect(requiredItemMet(item, "", [filled])).toBe(true);
  }
});

test("the gate's verdict is unchanged: same ok and missing as before, now with fix", async () => {
  const gate = createEvidenceGate({} as Database, {
    appProbe: async () => ({ status: 200 }),
  });
  const verdict = await gate.checkEvidence({
    tenantId: "t1",
    taskId: "k1",
    threadRef: null,
    items: [{ kind: "app", ref: "", title: "待办", port: 8000 }],
    checks: ["打开首页看过了"],
    criteria: "必需：汇总表、测试通过",
    agentId: "a1",
  });
  expect(verdict.ok).toBe(false);
  if (verdict.ok) return;
  expect(verdict.missing).toEqual(["汇总表", "测试通过"]);
  expect(verdict.reason).toBe(
    "验收标准里的必需项没对上：缺 汇总表、测试通过。在交付物标题或自查里逐一写到再交。",
  );
  expect(verdict.fix).toHaveLength(verdict.missing?.length ?? -1);
});

/*
 * 交付前审计 F01（2026-12-12）：「必需：bun test」时，自查写失败、没跑、换了别的命令，都不能算对上；
 * 必需项分几行写的，每一行都要解析出来。
 */
test("a named test item is not met by a line that says it failed, did not run, or ran another command", () => {
  const item = "bun test";
  expect(met(item, "bun test 失败，1 fail")).toBe(false);
  expect(met(item, "bun test 未运行")).toBe(false);
  expect(met(item, "没有执行 bun test")).toBe(false);
  expect(met(item, "npm test 8 pass 0 fail")).toBe(false);
  expect(met(item, "跑了测试，8 pass 0 fail")).toBe(false);
  expect(met(item, "bun test 8 pass 0 fail")).toBe(true);
  expect(met("运行测试", "运行测试未通过")).toBe(false);
  expect(met("运行测试", "运行测试：bun test 3 pass 0 fail")).toBe(true);
});

test("check-type items still read plainly, but not where the line says it was not done", () => {
  expect(met("核对三家报价", "核对三家报价：已逐家对照")).toBe(true);
  expect(met("核对三家报价", "核对三家报价：未完成")).toBe(false);
  expect(met("验证链接", "验证链接失败，2 个打不开")).toBe(false);
});

test("every 必需 line is read, not only the first", () => {
  expect(requiredItemsOf("必需：bun test\n必需：提供截图")).toEqual([
    "bun test",
    "提供截图",
  ]);
  expect(requiredItemsOf("说明。必需：汇总表。另外必需：截图、日志")).toEqual([
    "汇总表",
    "截图",
    "日志",
  ]);
  expect(requiredItemsOf("必需：A家\n必需：A家")).toEqual(["A家"]);
});

/*
 * 审查 F01 #3：项名带交付物名词（报告、用例、计划、方案、清单……）的不是测试命令：交了那份东西就算对上，
 * 走「先看通过证据、再字面比对」。
 */
test("a deliverable named after tests is not a strict test item, and is met by handing it in", () => {
  for (const item of [
    "测试报告",
    "测试用例清单",
    "测试计划",
    "A/B test 方案",
    "自测记录",
    "测试截图",
  ])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: false,
    });
  for (const item of ["bun test", "单元测试", "运行测试", "自测"])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: true,
    });
  expect(met("测试报告", "测试报告 reports/测试报告.docx")).toBe(true);
  expect(met("测试用例清单", "测试用例清单 cases/测试用例清单.xlsx")).toBe(
    true,
  );
  // QA 报告本身记着失败用例，照样算交了。
  expect(met("测试报告", "测试报告：3 条用例失败，已记录原因")).toBe(true);
  // 改法也按交付物写，不让员工去写「跑的命令和通过输出」。
  expect(fixLinesFor(["测试报告"])[0]).toContain("「测试报告」开头");
});

/*
 * 审查 F01 #4：「非必需：」「不必需：」后面的不是必需项。
 */
test("items after 非必需 or 不必需 are not required", () => {
  expect(requiredItemsOf("必需：汇总表。非必需：图表")).toEqual(["汇总表"]);
  expect(requiredItemsOf("非必需：图表。必需：汇总表")).toEqual(["汇总表"]);
  expect(requiredItemsOf("必需：汇总表。不必需：图表")).toEqual(["汇总表"]);
});

/*
 * 审查 F01 #5：校验、核对一类只丢掉「这一项本身没做、没过」的那条；顺带提到失败、跳过的照常比对。
 */
test("a check item is dropped only where the line says that item itself was not done", () => {
  expect(
    met("数据校验", "x", "数据校验：发现 3 条失败记录已修正，全部一致"),
  ).toBe(true);
  expect(met("金额核对", "金额核对：跳过表头后 120 行与原表一致")).toBe(true);
  for (const line of [
    "数据校验：未通过",
    "数据校验 失败",
    "数据校验没跑",
    "未做数据校验",
    "没有数据校验",
    "跳过数据校验",
  ])
    expect({ line, met: met("数据校验", line) }).toEqual({ line, met: false });
  expect(met("金额核对", "金额核对：跳过")).toBe(false);
});

/*
 * 审查 F01 跟进 #1：项名里点了测试命令的绝不当交付物；没点命令时，交付物名词要是项名的中心词（在结尾）才算。
 * 「用例全部通过」「用例通过」说的是测试结果，不是一份东西。
 */
test("an item naming a test command, or saying the cases pass, is a strict test item", () => {
  for (const item of [
    "bun test 全部用例通过",
    "pytest 用例全部通过",
    "回归测试用例全部通过",
    "测试用例通过",
    "pytest 用例",
    "bun test 用例记录",
    "jest 测试报告",
  ])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: true,
    });
  for (const item of ["自测截图", "测试报告（docx）", "test report"])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: false,
    });
  // 点了命令：自查里写着没跑的，既不算通过证据，也不退回字面比对。
  expect(met("bun test 全部用例通过", "bun test 全部用例通过（还没跑）")).toBe(
    false,
  );
  expect(met("pytest 用例全部通过", "pytest 用例全部通过：没跑")).toBe(false);
  expect(met("pytest 用例", "pytest 用例：没跑")).toBe(false);
  expect(met("回归测试用例全部通过", "回归测试用例全部通过：未运行")).toBe(
    false,
  );
  // 改法按测试写，要写命令和通过输出。
  expect(fixLinesFor(["pytest 用例全部通过"])[0]).toContain("实际跑的命令");
});

/*
 * 审查 F01 跟进 #2：单字「表」不再算交付物；只认表格、报表、汇总表这类完整的词。
 */
test("a lone 表 inside a word does not make the item a deliverable", () => {
  for (const item of [
    "测试表现良好",
    "代表性场景测试",
    "测试表达式解析",
    "自测（含表单）",
  ])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: true,
    });
  for (const item of ["测试统计表", "自测表格", "测试对照表", "测试结果汇总表"])
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: false,
    });
});

/*
 * 审查 F01 跟进 #3：只有「跳过」要看后面是不是到此为止（「跳过表头」是做法）；其余没做、没过的词紧跟项名就算没做。
 */
test("not-done words right after the item count even when more text follows, except 跳过", () => {
  for (const line of [
    "数据校验未通过的有 3 条",
    "数据校验失败3条",
    "数据校验：未完成全部",
    "数据校验没跑完",
  ])
    expect({ line, met: met("数据校验", line) }).toEqual({ line, met: false });
  expect(met("金额核对", "金额核对：跳过表头后 120 行与原表一致")).toBe(true);
});

test("a deliverable followed by a short status word is still a deliverable", () => {
  for (const item of ["测试报告已上传", "自测截图已附", "测试用例清单完整"]) {
    expect({ item, strict: isStrictTestKind(item) }).toEqual({
      item,
      strict: false,
    });
  }
  expect(met("测试报告已上传", "x", "测试报告已上传：report.docx")).toBe(true);
  expect(met("测试用例清单完整", "x", "测试用例清单完整，共 30 条")).toBe(true);
});

test("an earlier 'not run' clause that a later passing clause answers is not a 'not run' claim", () => {
  expect(
    passEvidenceIn("之前没跑过，现在 bun test 全部通过 12 pass 0 fail"),
  ).toBe(true);
  expect(passEvidenceIn("修复了没跑通的用例，现在 bun test 全部通过")).toBe(
    true,
  );
  expect(passEvidenceIn("bun test 12 pass 0 fail（未运行的 0 个）")).toBe(true);
  // Still a claim that nothing ran:
  expect(passEvidenceIn("bun test 全部用例通过（还没跑）")).toBe(false);
  expect(passEvidenceIn("pytest 用例全部通过，还没跑")).toBe(false);
  expect(passEvidenceIn("pytest 用例全部通过：没跑")).toBe(false);
});

test("a required 核算 needs a summary table to declare recompute (交付前审计 F06)", () => {
  const table = { kind: "workspace_file" as const, ref: "reports/汇总.csv" };
  const declared = {
    ...table,
    recompute: { source: "data/o.csv", group_by: [], sum: ["金额"] },
  };
  expect(recomputeNotDeclared(["从来源核算合计"], [table])).toEqual({
    item: "从来源核算合计",
    paths: ["reports/汇总.csv"],
  });
  expect(recomputeNotDeclared(["重算对账"], [table, declared])).toBeUndefined();
  // Nothing to recompute: a Word report, or no 核算 item at all.
  expect(
    recomputeNotDeclared(
      ["从来源核算合计"],
      [{ kind: "workspace_file", ref: "reports/说明.docx" }],
    ),
  ).toBeUndefined();
  expect(recomputeNotDeclared(["bun test"], [table])).toBeUndefined();
  // 只说对账、没提合计汇总：交的可能是逐笔差异清单，recompute 写不出口径（Codex 复审 #121）。
  expect(
    recomputeNotDeclared(
      ["与银行流水对账，列出差异"],
      [{ kind: "workspace_file", ref: "reports/差异清单.csv" }],
    ),
  ).toBeUndefined();
  expect(recomputeNotDeclared(["重算各省汇总"], [table])).toEqual({
    item: "重算各省汇总",
    paths: ["reports/汇总.csv"],
  });
});
