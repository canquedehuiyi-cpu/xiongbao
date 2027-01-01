import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import {
  NO_ANSWER_YET,
  NOT_RUN_WHILE_WAITING,
  UNANSWERED,
} from "@xiongbao/shared/approval-outcomes";
import {
  callsWithoutResult,
  sanitizeSeededHistory,
  withAnswersInPlace,
} from "../src/history-sanitize";

/**
 * The filter itself, asserted as a function rather than through either turn path.
 *
 * Both callers reach it through machinery of their own: a routine seeds history off the platform
 * (`routine-run-turn.test.ts`) and a chat turn is handed it by the browser (`copilot.test.ts`). Those
 * files assert that the guard IS applied where it has to be. The rules it applies are asserted once,
 * here, because they are the same rules on both paths and neither path is a good place to enumerate
 * them.
 */

/** History rows are written in the platform's shape and cast once, as the callers do. */
function history(rows: unknown[]): Message[] {
  return rows as Message[];
}

function call(id: string, name = "search", args = "{}") {
  return { id, type: "function", function: { name, arguments: args } };
}

describe("sanitizeSeededHistory", () => {
  test("drops an unanswered call and keeps the answered one, with all text intact", () => {
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "user", content: "Look two things up." },
        {
          id: "m2",
          role: "assistant",
          content: "Looking them up.",
          toolCalls: [call("call_answered"), call("call_dangling")],
        },
        {
          id: "m3",
          role: "tool",
          content: "found x",
          toolCallId: "call_answered",
        },
        { id: "m4", role: "assistant", content: "Here is x." },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
    ]);
    expect(sanitized[1]).toMatchObject({
      content: "Looking them up.",
      toolCalls: [call("call_answered")],
    });
  });

  test("drops an assistant message whose only content was a dangling call", () => {
    // An assistant row with neither text nor tool calls is itself invalid for some providers, so
    // stripping the call is not enough: the husk has to go too.
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "user", content: "Look it up." },
        { id: "m2", role: "assistant", toolCalls: [call("call_dangling")] },
        { id: "m3", role: "user", content: "Anything?" },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual(["m1", "m3"]);
  });

  test("keeps text a message did say, minus the call it cannot complete", () => {
    const sanitized = sanitizeSeededHistory(
      history([
        {
          id: "m1",
          role: "assistant",
          content: "Let me check.",
          toolCalls: [call("call_dangling")],
        },
      ]),
    );

    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]).toEqual({
      id: "m1",
      role: "assistant",
      content: "Let me check.",
    } as unknown as Message);
  });

  test("drops an orphaned tool result", () => {
    // The mirror-image dangle: a result whose call is not in the history at all.
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "user", content: "Hello." },
        { id: "m2", role: "tool", content: "left over", toolCallId: "gone" },
        { id: "m3", role: "assistant", content: "Hello back." },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual(["m1", "m3"]);
  });

  test("a result that lands after a later user message answers nothing", () => {
    const history = [
      { id: "u1", role: "user", content: "do it" },
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "late",
            type: "function",
            function: { name: "x", arguments: "{}" },
          },
        ],
      },
      { id: "u2", role: "user", content: "also this" },
      {
        id: "t1",
        role: "tool",
        toolCallId: "late",
        content: "arrived too late",
      },
    ] as unknown as Message[];
    const out = sanitizeSeededHistory(history);
    expect(out.map((m) => m.id)).toEqual(["u1", "u2"]);
  });

  test("a result ahead of its own call answers nothing", () => {
    // Position, not mere presence: no provider accepts a result that arrives before the call it
    // belongs to, so a history in that order is still a history to be repaired.
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "tool", content: "early", toolCallId: "call_1" },
        { id: "m2", role: "assistant", toolCalls: [call("call_1")] },
      ]),
    );

    expect(sanitized).toEqual([]);
  });

  test("a result that lands after a system row still answers its call", () => {
    /*
     * The model API stops at a user OR a system row, but it checks the CONVERTED messages, and a
     * built-in Bot drops every system row on the way there because neither forwarding flag is set.
     * A skill's instructions arrive as exactly such a row, inserted ahead of the person's message,
     * so a boundary here would drop a call the request carries fine.
     */
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "u1", role: "user", content: "do it" },
        { id: "a1", role: "assistant", toolCalls: [call("call_1")] },
        { id: "s1", role: "system", content: "Use the audit skill." },
        { id: "t1", role: "tool", content: "done", toolCallId: "call_1" },
        { id: "u2", role: "user", content: "and then?" },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "s1",
      "t1",
      "u2",
    ]);
  });

  test("a result ahead of its call is dropped even when a real answer follows", () => {
    // The trailing result answers the call, so the call and that result survive. The leading one
    // answers nothing where it sits, and a `tool` row ahead of any call is a shape a provider
    // refuses on its own — the browser's `repair-history.ts` relocates it; here it is dropped.
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "tool", content: "early", toolCallId: "call_1" },
        { id: "m2", role: "assistant", toolCalls: [call("call_1")] },
        { id: "m3", role: "tool", content: "on time", toolCallId: "call_1" },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual(["m2", "m3"]);
  });

  test("a second answer to a call already answered is dropped", () => {
    const sanitized = sanitizeSeededHistory(
      history([
        { id: "m1", role: "assistant", toolCalls: [call("call_1")] },
        { id: "m2", role: "tool", content: "first", toolCallId: "call_1" },
        { id: "m3", role: "tool", content: "again", toolCallId: "call_1" },
      ]),
    );

    expect(sanitized.map((message) => message.id)).toEqual(["m1", "m2"]);
  });

  test("a clean history passes through unchanged, object for object", () => {
    const clean = history([
      { id: "m1", role: "user", content: "Look it up." },
      {
        id: "m2",
        role: "assistant",
        content: "Looking it up.",
        toolCalls: [call("call_1")],
      },
      { id: "m3", role: "tool", content: "found", toolCallId: "call_1" },
      { id: "m4", role: "assistant", content: "Here it is." },
    ]);
    const snapshot = structuredClone(clean);

    const sanitized = sanitizeSeededHistory(clean);

    // Nothing reordered, nothing rewritten, and not even reallocated, so there is no room for a
    // silent normalization to creep in on the overwhelmingly common healthy-thread path.
    expect(sanitized).toEqual(snapshot);
    for (const [index, message] of sanitized.entries()) {
      expect(message).toBe(clean[index] as Message);
    }
    // And the caller's array was not mutated underneath it.
    expect(clean).toEqual(snapshot);
  });
});

/*
 * The second parameter is the interrupt resume, and it exists because the runtime answers those
 * calls AFTER this pass has run. Dropping one would leave the appended tool result pointing at a
 * call that is no longer in the conversation: the same error, reached from the other side.
 */
describe("a call answered elsewhere survives", () => {
  test("an id named by the caller is kept, and the message is the very same object", () => {
    const rows = history([
      { id: "m1", role: "user", content: "Book it." },
      {
        id: "m2",
        role: "assistant",
        content: "Asking first.",
        toolCalls: [call("interrupt_1", "confirm")],
      },
    ]);

    const sanitized = sanitizeSeededHistory(rows, new Set(["interrupt_1"]));

    expect(sanitized).toHaveLength(2);
    expect(sanitized[1]).toBe(rows[1] as Message);
  });

  test("it also saves a message that would otherwise have been dropped as a husk", () => {
    const rows = history([
      { id: "m1", role: "assistant", toolCalls: [call("interrupt_1")] },
    ]);

    expect(sanitizeSeededHistory(rows, new Set(["interrupt_1"]))).toHaveLength(
      1,
    );
    // And without the resume it is the husk case again, which is what makes the parameter load-bearing.
    expect(sanitizeSeededHistory(rows)).toEqual([]);
  });

  test("only the named ids are spared, alongside the ones the history answers", () => {
    const sanitized = sanitizeSeededHistory(
      history([
        {
          id: "m1",
          role: "assistant",
          content: "Two things.",
          toolCalls: [
            call("interrupt_1"),
            call("call_answered"),
            call("call_dangling"),
          ],
        },
        { id: "m2", role: "tool", content: "ok", toolCallId: "call_answered" },
      ]),
      new Set(["interrupt_1"]),
    );

    expect(sanitized[0]).toMatchObject({
      toolCalls: [call("interrupt_1"), call("call_answered")],
    });
  });

  test("an empty set is the default, and changes nothing", () => {
    const rows = history([
      { id: "m1", role: "assistant", toolCalls: [call("call_dangling")] },
    ]);

    expect(sanitizeSeededHistory(rows, new Set())).toEqual(
      sanitizeSeededHistory(rows),
    );
  });

  /*
   * 卡片还等着，本人先说了别的话：那时补上的是「还没有结果」，真正的答案存在后面。网页发消息时会挪到调用旁边；
   * 例行任务和别的渠道直接读存下来的对话，走的是这里。
   */
  test.each([
    ["there was none yet", NO_ANSWER_YET],
    ["none came back", UNANSWERED],
    ["it was not run", NOT_RUN_WHILE_WAITING],
    ["nothing at all", ""],
  ])("the real answer takes the place of the one that said %s", (_n, said) => {
    const rows = history([
      { id: "u1", role: "user", content: "Save it." },
      { id: "a1", role: "assistant", toolCalls: [call("c1"), call("c2")] },
      { id: "t1", role: "tool", content: said, toolCallId: "c1" },
      { id: "t2", role: "tool", content: "found", toolCallId: "c2" },
      { id: "u2", role: "user", content: "What day is it?" },
      { id: "a2", role: "assistant", content: "Friday." },
      // 另一个标签页后来也补了一句：它同样不是答案。
      { id: "t3", role: "tool", content: UNANSWERED, toolCallId: "c1" },
      { id: "approval:1", role: "tool", content: "saved", toolCallId: "c1" },
      { id: "u3", role: "user", content: "Thanks." },
    ]);
    const sanitized = sanitizeSeededHistory(rows);
    expect(sanitized.map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "approval:1",
      "t2",
      "u2",
      "a2",
      "u3",
    ]);
    // 真正的那条原样放过来，没有改写。
    expect(sanitized[2]).toBe(rows[7] as Message);
  });

  test("with no real answer, the one that says so stays; a real one never gives way to a later second one", () => {
    const waiting = history([
      { id: "a1", role: "assistant", toolCalls: [call("c1")] },
      { id: "t1", role: "tool", content: NO_ANSWER_YET, toolCallId: "c1" },
      { id: "u2", role: "user", content: "And?" },
    ]);
    expect(sanitizeSeededHistory(waiting)).toEqual(waiting);
    const answered = history([
      { id: "a1", role: "assistant", toolCalls: [call("c1")] },
      { id: "t1", role: "tool", content: "saved", toolCallId: "c1" },
      { id: "u2", role: "user", content: "And?" },
      { id: "t2", role: "tool", content: "again", toolCallId: "c1" },
    ]);
    expect(
      sanitizeSeededHistory(answered).map((message) => message.id),
    ).toEqual(["a1", "t1", "u2"]);
  });
});

describe("what the server knows of a step the conversation has no result for", () => {
  const rows = history([
    { id: "u1", role: "user", content: "Send both." },
    {
      id: "a1",
      role: "assistant",
      toolCalls: [call("done"), call("open"), call("read"), call("seen")],
    },
    { id: "t1", role: "tool", toolCallId: "done", content: UNANSWERED },
    { id: "t4", role: "tool", toolCallId: "seen", content: "found x" },
    { id: "u2", role: "user", content: "And now?" },
  ]);

  test("only a step with no result counts, also where something stands in its place", () => {
    expect(callsWithoutResult(rows)).toEqual(["done", "open", "read"]);
    expect(
      callsWithoutResult([
        ...rows,
        ...history([
          { id: "t9", role: "tool", toolCallId: "done", content: "Sent." },
        ]),
      ]),
    ).toEqual(["open", "read"]);
  });

  test("its answer goes in beside the call, and a step not done yet is not to be repeated", () => {
    const filled = withAnswersInPlace(
      rows,
      new Map([
        ["done", "Sent to a@example.com."],
        ["open", null],
        ["seen", "never used"],
        ["elsewhere", "never used"],
      ]),
    );
    expect(
      filled.map((message) =>
        message.role === "tool"
          ? [message.toolCallId, message.content]
          : message.id,
      ),
    ).toEqual([
      "u1",
      "a1",
      ["done", "Sent to a@example.com."],
      ["open", NO_ANSWER_YET],
      ["seen", "found x"],
      "u2",
    ]);
    // 没问过的那一步照旧：整个拿掉。
    expect(sanitizeSeededHistory(filled)[1]).toMatchObject({
      toolCalls: [call("done"), call("open"), call("seen")],
    });
    expect(withAnswersInPlace(rows)).toBe(rows);
    // 「还没有结果」和真正的答案编号不同：存过前一条，后一条照样存得进去。
    const idOf = (known: string | null) =>
      withAnswersInPlace(rows, new Map([["open", known]])).find(
        (message) => message.role === "tool" && message.toolCallId === "open",
      )?.id;
    expect(idOf(null)).not.toBe(idOf("Saved."));
  });

  test("a result that came after the person's next words moves up beside its call, whatever stands there", () => {
    const late = history([
      { id: "t9", role: "tool", toolCallId: "done", content: "Sent." },
      { id: "t8", role: "tool", toolCallId: "open", content: "Saved." },
      { id: "t7", role: "tool", toolCallId: "open", content: "Saved." },
    ]);
    const placed = withAnswersInPlace(
      [...rows, ...late],
      new Map([["done", "not the conversation's own"]]),
    );
    expect(placed.map(({ id }) => id)).toEqual([
      "u1",
      "a1",
      "t9",
      "t8",
      "t4",
      "u2",
    ]);
    expect(placed[2]).toBe(late[0] as Message);
    expect(sanitizeSeededHistory(placed)[1]).toMatchObject({
      toolCalls: [call("done"), call("open"), call("seen")],
    });
  });
});
