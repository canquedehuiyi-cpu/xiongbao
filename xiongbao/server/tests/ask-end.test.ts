import { describe, expect, test } from "bun:test";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import {
  ASK_ENDS_TURN_ENV,
  askEndsTurnOn,
  askedPerson,
} from "../src/agents/ask-end";
import {
  askTheirOwnPerson,
  ESCALATE_TOOL,
  escalationTool,
} from "../src/agents/escalation";

const FROM = {
  botId: "assistant",
  actorId: "user-1",
  runId: "run-1",
  threadId: "thread-1",
  depth: 0,
};

describe("问到人之后这一轮只许再说一句（服务器的判断和开关）", () => {
  test("ask_person 问到了人才算", () => {
    expect(
      askedPerson(
        ESCALATE_TOOL,
        `${PUT_TO}the person who asked. Ask it in your own words now, plainly, and stop there.`,
      ),
    ).toBe(true);
  });

  test("真的 ask_person 问到人的结果，认得出", async () => {
    const tool = escalationTool({ from: FROM, route: askTheirOwnPerson });
    const said = await tool.execute({ question: "用哪份价格？" });
    expect(askedPerson(tool.name, String(said))).toBe(true);
    // 员工自带的运行时把结果再包一层 JSON 才发出来。
    expect(askedPerson(tool.name, JSON.stringify(String(said)))).toBe(true);
  });

  test("真的 ask_person 没送到（路由出错、问题是空的），不算", async () => {
    const failing = escalationTool({
      from: FROM,
      route: async () => {
        throw new Error("rota down");
      },
    });
    expect(
      askedPerson(
        failing.name,
        String(await failing.execute({ question: "用哪份？" })),
      ),
    ).toBe(false);
    const blank = escalationTool({ from: FROM, route: askTheirOwnPerson });
    expect(
      askedPerson(blank.name, String(await blank.execute({ question: "  " }))),
    ).toBe(false);
  });

  test("没送到（拒绝的话）不算", () => {
    expect(
      askedPerson(
        ESCALATE_TOOL,
        "That did not reach anybody: nobody could be asked just now.",
      ),
    ).toBe(false);
    expect(
      askedPerson(
        ESCALATE_TOOL,
        "That was not put to anybody: say what you need a person to answer.",
      ),
    ).toBe(false);
  });

  test("别的工具不算，哪怕结果也以 Put to 开头", () => {
    expect(askedPerson("message_bot", `${PUT_TO}someone.`)).toBe(false);
  });

  test("部署开关：默认开，只有 off 才关", () => {
    expect(ASK_ENDS_TURN_ENV).toBe("XIONGBAO_ASK_ENDS_TURN");
    expect(askEndsTurnOn({})).toBe(true);
    expect(askEndsTurnOn({ XIONGBAO_ASK_ENDS_TURN: "on" })).toBe(true);
    expect(askEndsTurnOn({ XIONGBAO_ASK_ENDS_TURN: "off" })).toBe(false);
    expect(askEndsTurnOn({ XIONGBAO_ASK_ENDS_TURN: " OFF " })).toBe(false);
  });
});
