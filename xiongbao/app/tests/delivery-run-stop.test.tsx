import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import {
  RUN_ENDED_EARLY,
  routineTimeoutMessage,
  SEGMENT_LIMIT_MESSAGE,
} from "@xiongbao/shared/run-stop";
import { VOIDED_WORDS } from "@xiongbao/shared/voided-work";
import { type EventLine, eventLine } from "@/lib/tasks/delivery";
import { couldNotFinish } from "@/lib/tasks/queries";
import { EventLineText } from "@/routes/_authed/_app/tasks.$taskId";
import { LastError } from "@/skins/xiongbao/delivery-actions";
import { settleReactWork } from "./settle-react-work";

/**
 * 卡片历史里一轮的结局（借鉴改进 PR 2，规格 §5.2）：被停下（提前结束、步数到顶、超时）念成「这一轮被停下了：
 * <原因>」，不用 warn 样式；真出错的照旧是琥珀色的「这一轮出错了」。
 */
let registeredHere = false;

beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const lineOf = (detail: Record<string, unknown>): EventLine => {
  const line = eventLine(
    { kind: "run_failed", actor: "system", detail },
    {
      now: new Date(),
      title: "整理本周发票",
      nameOf: () => "分析员",
      agentId: "agent-analyst",
    },
  );
  if (!line) throw new Error("run_failed 应该念成一行");
  return line;
};

test("三种停下各念成「这一轮被停下了：<原因>」，没有 warn；光是那一句时也没有技术细节", () => {
  expect(lineOf({ error: SEGMENT_LIMIT_MESSAGE })).toEqual({
    text: "这一轮被停下了：步数到顶",
  });
  expect(lineOf({ error: RUN_ENDED_EARLY })).toEqual({
    text: "这一轮被停下了：提前结束",
  });
  expect(lineOf({ error: routineTimeoutMessage(1500) })).toEqual({
    text: "这一轮被停下了：超时 1500 秒",
  });
});

test("包了前缀的停下仍念成停下，原文折叠在技术细节里；碰巧带「stopped after」的出错照旧是出错", () => {
  const wrapped = `The subagent did not finish: ${routineTimeoutMessage(90)}`;
  expect(lineOf({ error: wrapped })).toEqual({
    text: "这一轮被停下了：超时 90 秒",
    technical: wrapped,
  });
  const lookalike = "upstream stream stopped after 30s of inactivity";
  expect(lineOf({ error: lookalike })).toEqual({
    text: "",
    warn: "这一轮出错了",
    rest: "",
    technical: lookalike,
  });
});

test("真出错的照旧是 warn 的「这一轮出错了」，原文折叠在技术细节里", () => {
  expect(lineOf({ error: "ECONNRESET" })).toEqual({
    text: "",
    warn: "这一轮出错了",
    rest: "",
    technical: "ECONNRESET",
  });
  expect(lineOf({ error: "模型连接中断了" })).toEqual({
    text: "",
    warn: "这一轮出错了",
    rest: "：模型连接中断了",
  });
});

test("账号停用时停下的不是出错：历史里和卡片顶部都只说那一句，不写出错", () => {
  for (const why of VOIDED_WORDS) {
    expect(lineOf({ reason: "account_cut", error: why })).toEqual({
      text: why,
    });
    const top = render(<LastError raw={why} />);
    expect(top.container.textContent).toBe(why);
    expect(top.container.querySelector("details")).toBeNull();
    expect(couldNotFinish(why)).toBe(`没能完成：${why}`);
    cleanup();
  }
});

test("被接替、换人不受影响", () => {
  expect(
    lineOf({ reason: "superseded", error: SEGMENT_LIMIT_MESSAGE }),
  ).toEqual({ text: "这一轮被后来的一轮接替了" });
  expect(lineOf({ reason: "reassigned" })).toEqual({
    text: "换人接手，原来那一轮停下了",
  });
});

test("卡片历史里：停下的一行不带 warn 样式，出错的一行带", () => {
  const stopped = render(
    <EventLineText line={lineOf({ error: SEGMENT_LIMIT_MESSAGE })} />,
  );
  expect(stopped.container.textContent).toBe("这一轮被停下了：步数到顶");
  expect(stopped.container.querySelector("b")).toBeNull();
  expect(stopped.container.querySelector("details")).toBeNull();
  stopped.unmount();

  const failed = render(
    <EventLineText line={lineOf({ error: "ECONNRESET" })} />,
  );
  const warn = failed.container.querySelector("b");
  expect(warn).not.toBeNull();
  expect(warn?.textContent).toBe("这一轮出错了");
  expect(warn?.className).toContain("text-(--wb-amber)");
  expect(failed.container.textContent?.startsWith("这一轮出错了")).toBe(true);
  expect(failed.container.querySelector("details")?.textContent).toContain(
    "ECONNRESET",
  );
});

/*
 * 卡片顶部那一行（看板卡和详情页都用 `LastError`）：被停下时不说出错，用提醒色写「上一轮被停下了：<原因>」，
 * 和流水同一个说法；真出错照旧是红字。
 */
test("卡片顶部：被停下写「上一轮被停下了：步数到顶」，提醒色，不是红字", () => {
  const view = render(<LastError raw={SEGMENT_LIMIT_MESSAGE} />);
  const line = view.container.querySelector("[data-run-stop]");
  expect(line).not.toBeNull();
  expect(view.container.textContent).toBe("上一轮被停下了：步数到顶");
  expect(line?.className).toContain("text-(--wb-amber-fg)");
  expect(view.container.innerHTML).not.toContain("--wb-danger-fg");
  expect(view.container.querySelector("details")).toBeNull();
  expect(view.container.textContent).not.toContain("出错");
});

test("卡片顶部：包了前缀的停下也说停下，原文折叠在技术细节里", () => {
  const wrapped = `The subagent did not finish: ${routineTimeoutMessage(90)}`;
  const view = render(<LastError raw={wrapped} />);
  const said = view.container.querySelector("[data-run-stop] > span");
  expect(said).not.toBeNull();
  expect(said?.textContent).toBe("上一轮被停下了：超时 90 秒");
  expect(said?.className).toContain("text-(--wb-amber-fg)");
  expect(view.container.querySelector("details code")?.textContent).toBe(
    wrapped,
  );
  expect(view.container.textContent).not.toContain("出错");
});

test("卡片顶部：真出错照旧是红字「上一轮出错了」，原文在技术细节里", () => {
  const view = render(<LastError raw="ECONNRESET" />);
  expect(view.container.querySelector("[data-run-stop]")).toBeNull();
  const said = view.container.querySelector("span");
  expect(said).not.toBeNull();
  expect(said?.textContent).toBe("上一轮出错了");
  expect(said?.className).toContain("text-(--wb-danger-fg)");
  expect(view.container.querySelector("details code")?.textContent).toBe(
    "ECONNRESET",
  );
  view.unmount();

  const plain = render(<LastError raw="模型服务暂时不可用" />);
  expect(plain.container.textContent).toBe("上一轮出错：模型服务暂时不可用");
  expect(plain.container.querySelector("p")?.className).toContain(
    "text-(--wb-danger-fg)",
  );
});
