import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import {
  NO_ANSWER_YET,
  NOT_RUN_WHILE_WAITING,
  OUTCOME_UNKNOWN,
} from "@xiongbao/shared/approval-outcomes";
import {
  repairUnansweredToolCalls,
  UNANSWERED,
  unansweredToolCalls,
  withStoredAnswers,
} from "../src/lib/copilot/repair-history";

/**
 * A stored thread must remain provider-valid even when a tool call lost its result.
 */

const call = (id: string, name = "showBarChart") => ({
  id,
  type: "function" as const,
  function: { name, arguments: "{}" },
});

let counter = 0;
const ids = () => `fixed_${++counter}`;

describe("repairing a history before it is sent", () => {
  test("a tool call with no result is answered", () => {
    const messages = [
      { id: "u1", role: "user", content: "chart it" },
      { id: "a1", role: "assistant", content: "", toolCalls: [call("c1")] },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);

    expect(repaired).toHaveLength(3);
    const result = repaired[2] as {
      role: string;
      toolCallId: string;
      content: string;
    };
    expect(result.role).toBe("tool");
    expect(result.toolCallId).toBe("c1");
    // Insert an explanatory result, not an empty one.
    expect(result.content.length).toBeGreaterThan(0);
    expect(result.content).toContain("no result");
  });

  test("a result is placed immediately after the call that asked for it", () => {
    const messages = [
      { id: "a1", role: "assistant", content: "", toolCalls: [call("c1")] },
      { id: "u1", role: "user", content: "and again" },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);

    // Providers require the result immediately after the call it answers.
    expect(repaired.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
  });

  test("a history that is already complete is returned untouched", () => {
    const messages = [
      { id: "a1", role: "assistant", content: "", toolCalls: [call("c1")] },
      { id: "t1", role: "tool", toolCallId: "c1", content: "done" },
    ] as Message[];

    // Healthy histories keep identity to avoid churn on every send.
    expect(repairUnansweredToolCalls(messages, ids)).toBe(messages);
  });

  test("only the unanswered call in a batch is repaired", () => {
    const messages = [
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [call("c1"), call("c2"), call("c3")],
      },
      { id: "t2", role: "tool", toolCallId: "c2", content: "real result" },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);
    const results = repaired.filter((message) => message.role === "tool") as {
      toolCallId: string;
      content: string;
    }[];

    expect(results.map((result) => result.toolCallId).sort()).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
    // The real one is left exactly as it was.
    expect(results.find((r) => r.toolCallId === "c2")?.content).toBe(
      "real result",
    );
  });

  test("an empty-string result already counts as answered", () => {
    const messages = [
      { id: "a1", role: "assistant", content: "", toolCalls: [call("c1")] },
      { id: "t1", role: "tool", toolCallId: "c1", content: "" },
    ] as Message[];

    // Empty string is a valid protocol result.
    expect(repairUnansweredToolCalls(messages, ids)).toBe(messages);
  });

  test("the same call id across two messages is answered once", () => {
    const messages = [
      { id: "a1", role: "assistant", content: "", toolCalls: [call("c1")] },
      { id: "a2", role: "assistant", content: "", toolCalls: [call("c1")] },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);
    const results = repaired.filter((message) => message.role === "tool");

    // Two results for one id is its own protocol error, so a duplicated call must not produce one.
    expect(results).toHaveLength(1);
  });

  /*
   * The shape a real thread came back in after one Bot handed work to another: the result three
   * messages AHEAD of the call that produced it. Collecting results without regard to position
   * called that call answered, returned the array untouched, and the provider then refused the whole
   * conversation because nothing followed the call.
   */
  test("a result stored before its own call is moved after it", () => {
    const messages = [
      { id: "u1", role: "user", content: "ask the other Bot" },
      {
        id: "t1",
        role: "tool",
        toolCallId: "c1",
        content: "Handed to Knowledge.",
      },
      { id: "a1", role: "assistant", content: "I asked it." },
      {
        id: "a2",
        role: "assistant",
        content: "",
        toolCalls: [call("c1", "message_bot")],
      },
      { id: "u2", role: "user", content: "what is 2 plus 2" },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);

    expect(repaired.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "tool",
      "user",
    ]);
    const result = repaired[3] as Message & { toolCallId: string };
    expect(result.toolCallId).toBe("c1");
    // The real result is moved, not thrown away and apologised for.
    expect(result.content).toBe("Handed to Knowledge.");
  });

  test("a result whose call never appears is dropped", () => {
    const messages = [
      { id: "u1", role: "user", content: "hello" },
      { id: "t1", role: "tool", toolCallId: "nobody", content: "orphan" },
      { id: "a1", role: "assistant", content: "hi" },
    ] as Message[];

    const repaired = repairUnansweredToolCalls(messages, ids);

    // A result answering no call is refused by a provider for the mirror-image reason.
    expect(repaired.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
  });

  test("a conversation with no tool calls at all is untouched", () => {
    const messages = [
      { id: "u1", role: "user", content: "hello" },
      { id: "a1", role: "assistant", content: "hello back" },
    ] as Message[];

    expect(repairUnansweredToolCalls(messages, ids)).toBe(messages);
  });
});

/**
 * The default id source, which every test above replaces with its own.
 *
 * That is the reason a self-recursive default survived review: the parameter exists so a test can
 * make ids predictable, so no test ever ran the default, and the default only runs on the repair
 * branch. This one calls it the way the only real caller does, with the argument omitted.
 */
describe("repairUnansweredToolCalls without an id source", () => {
  test("repairs using its own ids rather than recursing", () => {
    const messages: Message[] = [
      { id: "a", role: "user", content: "go" },
      {
        id: "b",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "act", arguments: "{}" },
          },
        ],
      },
    ];

    const repaired = repairUnansweredToolCalls(messages);

    expect(repaired).toHaveLength(3);
    const result = repaired[2] as Message & { toolCallId: string };
    expect(result.role).toBe("tool");
    expect(result.toolCallId).toBe("call-1");
    // A real id, not an empty string and not the call's own id.
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

/*
 * 一步还在等本人决定，本人先说了别的话。那句话要发出去，这一步就得有一条答复，可它的答案还没有：补上的那条
 * 不能说「没有执行，还要就再做一遍」，本人随后决定了，真正的答案也不能被它挡在外面。
 */
describe("a step held for the person, who says something else first", () => {
  const save = {
    id: "a1",
    role: "assistant",
    content: "",
    toolCalls: [call("c1", "computer_write_file")],
  };
  const answer = (id: string, content: string) => ({
    id,
    role: "tool",
    toolCallId: "c1",
    content,
  });
  const said = { id: "u2", role: "user", content: "And what is the date?" };
  const reply = { id: "a2", role: "assistant", content: "Friday." };
  const saved = answer("approval:1", '{"ok":true,"path":"notes.txt"}');
  const contents = (messages: readonly Message[]) =>
    messages.map((message) =>
      message.role === "tool" ? message.content : message.id,
    );

  test.each([
    ["the SDK's empty one", ""],
    ["the gate's", '{"waiting":true}'],
  ])(
    "%s goes out as no answer yet, never as a step to run again",
    (_name, standIn) => {
      const repaired = repairUnansweredToolCalls(
        [save, answer("t1", standIn), said] as Message[],
        ids,
      );
      expect(contents(repaired)).toEqual(["a1", NO_ANSWER_YET, "u2"]);
      expect(NO_ANSWER_YET).not.toContain("Run it again");
    },
  );

  test.each([
    ["no answer yet", NO_ANSWER_YET],
    ["no result came back", UNANSWERED],
    ["it was not run", NOT_RUN_WHILE_WAITING],
  ])(
    "the real answer, when it comes, takes the place of %s beside its call",
    (_name, filledIn) => {
      const repaired = repairUnansweredToolCalls(
        [save, answer("t1", filledIn), said, reply, saved] as Message[],
        ids,
      );
      expect(contents(repaired)).toEqual(["a1", saved.content, "u2", "a2"]);
    },
  );

  test("an answer that arrived after the person's next words is put before them", () => {
    // A provider looks for a call's answer before the next thing the person said, and refuses the history.
    const repaired = repairUnansweredToolCalls(
      [save, said, reply, saved] as Message[],
      ids,
    );
    expect(contents(repaired)).toEqual(["a1", saved.content, "u2", "a2"]);
  });

  test("the stored answer is fetched for it, as for a call with none", () => {
    const local = [save, answer("t1", NO_ANSWER_YET), said] as Message[];
    expect([...unansweredToolCalls(local)]).toEqual(["c1"]);
    const stored = [save, answer("t1", NO_ANSWER_YET), said] as Message[];
    // The store has none either: nothing to add, and never the same message twice.
    expect(withStoredAnswers(local, stored)).toBe(local);
    expect(
      contents(
        repairUnansweredToolCalls(
          withStoredAnswers(local, [...stored, saved] as Message[]),
          ids,
        ),
      ),
    ).toEqual(["a1", saved.content, "u2"]);
  });

  test('"run it again" is looked up once more, until the server says the person was never asked', () => {
    const local = [save, answer("t1", UNANSWERED), said] as Message[];
    expect([...unansweredToolCalls(local)]).toEqual(["c1"]);
    expect(
      contents(
        repairUnansweredToolCalls(
          withStoredAnswers(local, [...local, saved] as Message[]),
          ids,
        ),
      ),
    ).toEqual(["a1", saved.content, "u2"]);
    // 没有问过的不再找：不然有过一次中断的对话，以后每句话都要先重读一遍。
    const neverAsked = new Set(["c1"]);
    expect([...unansweredToolCalls(local, neverAsked)]).toEqual([]);
    expect(
      withStoredAnswers(local, [...local, saved] as Message[], neverAsked),
    ).toBe(local);
    expect(repairUnansweredToolCalls(local, ids, { neverAsked })).toBe(local);
  });

  test("a step an open card holds goes out the same way when nothing here stands in for it", () => {
    const asked = new Map([["c1", null]]);
    for (const messages of [
      [save, said],
      [save, answer("t1", UNANSWERED), said],
    ] as Message[][])
      expect(
        contents(repairUnansweredToolCalls(messages, ids, { asked })),
      ).toEqual(["a1", NO_ANSWER_YET, "u2"]);
    expect(
      contents(repairUnansweredToolCalls([save, said] as Message[], ids)),
    ).toEqual(["a1", UNANSWERED, "u2"]);
    // 已经是这一句的，不换成新的一条。
    const before = [save, answer("t1", NO_ANSWER_YET), said] as Message[];
    expect(repairUnansweredToolCalls(before, ids, { asked })).toBe(before);
  });

  test.each([
    ["the sentence filled in before", NO_ANSWER_YET],
    ['an earlier "run it again"', UNANSWERED],
    ["the one of a turn that went on", NOT_RUN_WHILE_WAITING],
    ["the SDK's empty one", ""],
  ])(
    "once the server knows how a step ended, %s gives way to it",
    (_name, standIn) => {
      const messages = [save, answer("t1", standIn), said] as Message[];
      const asked = new Map([["c1", OUTCOME_UNKNOWN]]);
      expect(
        contents(repairUnansweredToolCalls(messages, ids, { asked })),
      ).toEqual(["a1", OUTCOME_UNKNOWN, "u2"]);
      // 有真正的答案的，照旧是它。
      expect(
        contents(
          repairUnansweredToolCalls([...messages, saved] as Message[], ids, {
            asked,
          }),
        ),
      ).toEqual(["a1", saved.content, "u2"]);
    },
  );

  test("a step that was not run while another waited keeps saying so, and is asked about only once", () => {
    const local = [save, answer("t1", NOT_RUN_WHILE_WAITING), said];
    const neverAsked = new Set(["c1"]);
    expect([...unansweredToolCalls(local as Message[])]).toEqual(["c1"]);
    expect([...unansweredToolCalls(local as Message[], neverAsked)]).toEqual(
      [],
    );
    expect(
      contents(
        repairUnansweredToolCalls(local as Message[], ids, { neverAsked }),
      ),
    ).toEqual(["a1", NOT_RUN_WHILE_WAITING, "u2"]);
  });

  test("no answer yet is taken back for a step nobody was asked about, never for the computer's", () => {
    const neverAsked = new Set(["c1"]);
    const filled = answer("t1", NO_ANSWER_YET);
    const mail = { ...save, toolCalls: [call("c1", "mcp__gmail__SEND")] };
    expect(
      contents(
        repairUnansweredToolCalls([mail, filled, said] as Message[], ids, {
          neverAsked,
        }),
      ),
    ).toEqual(["a1", UNANSWERED, "u2"]);
    // 请本人接手电脑的一步没有审批，答案还会来。
    const local = [save, filled, said] as Message[];
    expect(repairUnansweredToolCalls(local, ids, { neverAsked })).toBe(local);
    expect([...unansweredToolCalls(local, neverAsked)]).toEqual(["c1"]);
  });
});
