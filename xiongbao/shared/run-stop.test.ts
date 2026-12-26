import { expect, test } from "bun:test";
import {
  isBareRunStop,
  onlyEndedEarly,
  RUN_ENDED_EARLY,
  routineTimeoutMessage,
  runStopReasonOf,
  runStopText,
  SEGMENT_LIMIT_MESSAGE,
} from "./run-stop";

/*
 * 一轮被停下（提前结束、步数到顶、超时）和真出错分开（设计稿 2026-11-25-borrowed-improvements 5.2）。
 * 卡片历史、失败交接、复盘日志都用这一处认。
 */
test("认出三种停下", () => {
  expect(runStopReasonOf(RUN_ENDED_EARLY)).toEqual({ reason: "ended_early" });
  // 以前存下的记录是这一句。
  const before = "The Bot stopped before it finished answering. Try again.";
  expect(runStopReasonOf(before)).toEqual({ reason: "ended_early" });
  expect(isBareRunStop(before)).toBe(true);
  expect(runStopReasonOf(SEGMENT_LIMIT_MESSAGE)).toEqual({
    reason: "segment_limit",
  });
  expect(
    runStopReasonOf("The routine's turn was stopped after 1500s."),
  ).toEqual({ reason: "timeout", seconds: 1500 });
  expect(
    runStopReasonOf(
      "The subagent did not finish: The routine's turn was stopped after 90s.",
    ),
  ).toEqual({ reason: "timeout", seconds: 90 });
  expect(runStopReasonOf("ECONNRESET")).toBeNull();
});

test("提前结束不叫人重做：前面的动作可能已经做了", () => {
  expect(RUN_ENDED_EARLY).toContain("请先核对");
  expect(RUN_ENDED_EARLY).not.toMatch(/再试|重试|Try again/);
});

test("自己停下的一条流，收尾时的错误是不是只说了停下", () => {
  // 员工自带的运行时写的，和掐断一条网上来的流时 AG-UI 的客户端写的。
  expect(onlyEndedEarly({ message: RUN_ENDED_EARLY })).toBe(true);
  expect(
    onlyEndedEarly({
      message: "BodyStreamBuffer was aborted",
      code: "abort",
    }),
  ).toBe(true);
  // 停的同时真出了错的，不算。
  expect(onlyEndedEarly({ message: "insufficient_quota" })).toBe(false);
  expect(onlyEndedEarly({ message: SEGMENT_LIMIT_MESSAGE })).toBe(false);
  expect(onlyEndedEarly({})).toBe(false);
});

test("外面包了一层前缀也认得出", () => {
  expect(
    runStopReasonOf(`The subagent did not finish: ${SEGMENT_LIMIT_MESSAGE}`),
  ).toEqual({ reason: "segment_limit" });
  expect(runStopReasonOf(`Error: ${RUN_ENDED_EARLY}`)).toEqual({
    reason: "ended_early",
  });
  expect(runStopReasonOf("")).toBeNull();
  expect(runStopReasonOf("stopped after s")).toBeNull();
});

test("说法", () => {
  expect(runStopText({ reason: "timeout", seconds: 1500 })).toBe(
    "超时 1500 秒",
  );
  expect(runStopText({ reason: "timeout" })).toBe("超时");
  expect(runStopText({ reason: "ended_early" })).toBe("提前结束");
  expect(runStopText({ reason: "segment_limit" })).toBe("步数到顶");
});

test("超时按整句认：碰巧带「stopped after Ns」的别的错误不算停下", () => {
  expect(routineTimeoutMessage(1500)).toBe(
    "The routine's turn was stopped after 1500s.",
  );
  expect(runStopReasonOf(routineTimeoutMessage(42))).toEqual({
    reason: "timeout",
    seconds: 42,
  });
  expect(
    runStopReasonOf("upstream stream stopped after 30s of inactivity"),
  ).toBeNull();
  expect(runStopReasonOf("stopped after 300s")).toBeNull();
  expect(
    runStopReasonOf("The routine's turn was stopped after 5seconds."),
  ).toBeNull();
});

test("只有停下那一句才算「光是停下」，包了前缀或夹在别的话里都不算", () => {
  expect(isBareRunStop(RUN_ENDED_EARLY)).toBe(true);
  expect(isBareRunStop(` ${SEGMENT_LIMIT_MESSAGE}\n`)).toBe(true);
  expect(isBareRunStop(routineTimeoutMessage(1500))).toBe(true);
  expect(
    isBareRunStop(`The subagent did not finish: ${routineTimeoutMessage(90)}`),
  ).toBe(false);
  expect(isBareRunStop(`${SEGMENT_LIMIT_MESSAGE} (proxy said 502)`)).toBe(
    false,
  );
  expect(isBareRunStop("ECONNRESET")).toBe(false);
});
