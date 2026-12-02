import { describe, expect, test } from "bun:test";
import { endingOf, nextStepsAreCurrent } from "./next-step-ending";

describe("endingOf", () => {
  test("a turn with nothing wrong is done", () => {
    expect(endingOf({ errored: false, stepLimited: false })).toBe("done");
  });

  test("a turn that ran out of steps is limit", () => {
    expect(endingOf({ errored: false, stepLimited: true })).toBe("limit");
  });

  test("an error wins over running out of steps", () => {
    expect(endingOf({ errored: true, stepLimited: false })).toBe("error");
    expect(endingOf({ errored: true, stepLimited: true })).toBe("error");
  });
});

describe("nextStepsAreCurrent", () => {
  const turn = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant" },
  ];

  test("the suggestions for the last message are current", () => {
    expect(nextStepsAreCurrent(turn, "a1")).toBe(true);
  });

  test("anything said after that message makes them stale", () => {
    expect(
      nextStepsAreCurrent([...turn, { id: "u2", role: "user" }], "a1"),
    ).toBe(false);
    expect(
      nextStepsAreCurrent([...turn, { id: "a2", role: "assistant" }], "a1"),
    ).toBe(false);
  });

  test("rows nobody said, after it, do not", () => {
    expect(
      nextStepsAreCurrent([...turn, { id: "x1", role: "activity" }], "a1"),
    ).toBe(true);
  });

  test("a message this conversation does not hold is not current", () => {
    expect(nextStepsAreCurrent(turn, "elsewhere")).toBe(false);
    expect(nextStepsAreCurrent([], "a1")).toBe(false);
  });
});
