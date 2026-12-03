import { describe, expect, test } from "bun:test";
import { TOOL_BRIEFS } from "../src/agents/prompt-slim";
import {
  omitsAnswerFormat,
  SLIM_ANSWER_FORMAT,
  SLIM_DELIVERY,
  SLIM_HOW_TO_WORK,
  SLIM_HOW_TO_WORK_SERIAL,
  SLIM_SOURCES,
  SLIM_SUBAGENTS,
} from "../src/agents/slim-guidance";

/*
 * token 第五轮：每一步都发的固定提示词再压短。这里钉两件事：各段的字符数上限（以后谁往里加话，先想想是不是该
 * 按条件出现），和压短之后安全底线、交付规则的要点一条没少。
 */

describe("固定提示词各段不超过上限", () => {
  test.each([
    ["SLIM_SOURCES", SLIM_SOURCES, 950],
    ["SLIM_ANSWER_FORMAT", SLIM_ANSWER_FORMAT, 800],
    ["SLIM_SUBAGENTS", SLIM_SUBAGENTS, 880],
    ["SLIM_DELIVERY", SLIM_DELIVERY, 1_200],
    ["ask_person 短描述", TOOL_BRIEFS.ask_person?.description ?? "", 450],
    ["run_subagent 短描述", TOOL_BRIEFS.run_subagent?.description ?? "", 220],
  ])("%s", (_name, text, limit) => {
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(limit);
  });
});

describe("压短之后要点还在", () => {
  test("交付：不经文件分享站、逐项核对、说清没做完的", () => {
    expect(SLIM_DELIVERY).toContain("file-sharing, transfer or paste site");
    expect(SLIM_DELIVERY).toContain("Checked item by item");
    expect(SLIM_DELIVERY).toContain("Honest about the rest");
    // 第十二轮（用户 2026-11-22 批准）：核对靠任务目录里的独立计算，不到目录外翻参考答案。
    expect(SLIM_DELIVERY).toContain(
      "never search outside it (system directories, processes and environment, databases",
    );
    expect(SLIM_DELIVERY).toContain(
      "for a reference answer, grader or expected result",
    );
    expect(SLIM_DELIVERY).toContain(
      "clickable in a channel that cannot show it",
    );
  });

  test("做事方法：出问题先原样跑入口命令读完整报错；验收项满足就停手交付", () => {
    // 三方实测（2026-12）：第一次踩坑在第 20 步才真跑入口命令；跑飞的运行在验收项满足后还在打磨。
    for (const text of [SLIM_HOW_TO_WORK, SLIM_HOW_TO_WORK_SERIAL]) {
      expect(text).toContain(
        "run its entry command once as is and read the whole error before reading code",
      );
      expect(text).toContain(
        "Once the acceptance criteria are met, stop polishing",
      );
    }
  });

  test("子代理：需要批准的事自己做；最多 5 个；不能再派", () => {
    expect(SLIM_SUBAGENTS).toContain("needing the person's approval");
    expect(SLIM_SUBAGENTS).toContain("At most 5");
    expect(SLIM_SUBAGENTS).toContain("cannot start subagents");
  });

  test("子代理：能拆成几个各要多轮查阅的独立部分时主动派，同一步发出，带例子", () => {
    // 三方实测（2026-12）39 次运行一次没派：短写法开头只说「小事自己做」，没有主动派的条件和例子。
    expect(SLIM_SUBAGENTS).toContain("delegate proactively");
    expect(SLIM_SUBAGENTS).toContain(
      "independent parts that each need several rounds of reading",
    );
    expect(SLIM_SUBAGENTS).toContain("researching several companies");
    expect(SLIM_SUBAGENTS).toContain("one subagent per part in one step");
    expect(TOOL_BRIEFS.run_subagent?.description).toContain("主动派");
    expect(TOOL_BRIEFS.run_subagent?.description).toContain("分别调研几家");
  });

  test("来源：没读过的不当成查过的；要据以行动的数字说没核对", () => {
    expect(SLIM_SOURCES).toContain("never present it as looked up");
    expect(SLIM_SOURCES).toContain(
      "I have not checked this against your own policy",
    );
  });

  test("提问：什么时候才问人", () => {
    const ask = TOOL_BRIEFS.ask_person?.description ?? "";
    expect(ask).toContain("hard to undo");
    expect(ask).toContain("stop and wait");
  });

  test("子代理短描述：需要批准的操作交还给你", () => {
    expect(TOOL_BRIEFS.run_subagent?.description).toContain(
      "需要批准的操作子代理会停下",
    );
  });
});

describe("omitsAnswerFormat：只在看板卡的一轮不放「回答格式」", () => {
  test("看板卡的一轮：是；别的一律不是", () => {
    expect(omitsAnswerFormat(true, {})).toBe(true);
    expect(omitsAnswerFormat(false, {})).toBe(false);
    expect(omitsAnswerFormat(undefined, {})).toBe(false);
  });
  test("回退：XIONGBAO_HEADLESS_ANSWER_FORMAT=on", () => {
    expect(
      omitsAnswerFormat(true, { XIONGBAO_HEADLESS_ANSWER_FORMAT: "on" }),
    ).toBe(false);
  });
});
