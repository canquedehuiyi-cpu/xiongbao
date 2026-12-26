import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import {
  createAcpTranslator,
  diffCounts,
  translateUpdate,
} from "../src/agents/acp/translate";
import { editedFiles } from "../src/tasks/diff-summary";
import { deliverableFromEvents } from "../src/tasks/projector";

/*
 * 外部员工的 `session/update` → 线程事件（translate.ts）。
 */

type Loose = BaseEvent & Record<string, unknown>;
const types = (events: BaseEvent[]) => events.map((event) => event.type);
const chunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});

describe("translateUpdate", () => {
  test("message chunks become one text message", () => {
    const translator = createAcpTranslator({ idPrefix: "run-1" });
    const events = [
      ...translator.update(chunk("你好，")),
      ...translator.update(chunk("我先看一下")),
      ...translator.update(chunk("代码。")),
      ...translator.close(),
    ] as Loose[];
    expect(types(events)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
    ]);
    const ids = new Set(events.map((event) => event.messageId));
    expect(ids.size).toBe(1);
    expect(events[0]?.role).toBe("assistant");
    expect(
      events
        .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((event) => event.delta)
        .join(""),
    ).toBe("你好，我先看一下代码。");

    // A single update on its own is a whole message.
    expect(types(translateUpdate(chunk("好")))).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
    ]);
    // Empty and non-text chunks say nothing.
    expect(translateUpdate(chunk(""))).toEqual([]);
    expect(
      translateUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", data: "…" },
      }),
    ).toEqual([]);
  });

  test("a tool call between chunks splits the text into two messages", () => {
    const translator = createAcpTranslator({ idPrefix: "run-1" });
    const events = [
      ...translator.update(chunk("先读文件。")),
      ...translator.update({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "Read login.ts",
        kind: "read",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "export {}" },
          },
        ],
      }),
      ...translator.update(chunk("找到原因了。")),
      ...translator.close(),
    ] as Loose[];
    expect(types(events)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
    ]);
    const starts = events.filter(
      (event) => event.type === EventType.TEXT_MESSAGE_START,
    );
    expect(starts[0]?.messageId).not.toBe(starts[1]?.messageId);
  });

  test("tool_call kinds map to acp/<kind> tool calls with results", () => {
    const translator = createAcpTranslator({ idPrefix: "run-1" });
    const started = translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-7",
      title: "Run bun test",
      kind: "execute",
      status: "pending",
      rawInput: { command: "bun test" },
    }) as Loose[];
    expect(types(started)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
    ]);
    expect(started[0]?.toolCallId).toBe("run-1:call-7");
    expect(started[0]?.toolCallName).toBe("acp/execute");
    expect(JSON.parse(String(started[1]?.delta))).toMatchObject({
      title: "Run bun test",
      kind: "execute",
      rawInput: { command: "bun test" },
    });

    // In progress: nothing yet. Completed: one result, never a second.
    expect(
      translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-7",
        status: "in_progress",
      }),
    ).toEqual([]);
    const done = translator.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-7",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "12 pass" } },
      ],
    }) as Loose[];
    expect(types(done)).toEqual([EventType.TOOL_CALL_RESULT]);
    expect(done[0]?.toolCallId).toBe("run-1:call-7");
    expect(done[0]?.role).toBe("tool");
    expect(String(done[0]?.content)).toContain("12 pass");
    expect(
      translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-7",
        status: "completed",
      }),
    ).toEqual([]);

    // A failed call says so; an unknown kind is `other`; an update for a call never seen (the
    // device compacted it) starts it first.
    const failed = translator.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-8",
      title: "Fetch docs",
      kind: "Weird Kind!",
      status: "failed",
    }) as Loose[];
    expect(types(failed)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
    ]);
    expect(failed[0]?.toolCallName).toBe("acp/other");
    expect(String(failed[3]?.content)).toContain("失败");

    // A call still open when the turn ends gets a result, so nothing is left for a browser to run.
    translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-9",
      title: "Search",
      kind: "search",
      status: "in_progress",
    });
    const closed = translator.close() as Loose[];
    expect(types(closed)).toEqual([EventType.TOOL_CALL_RESULT]);
    expect(closed[0]?.toolCallId).toBe("run-1:call-9");
  });

  test("a finished call carries the duration its device reported, and only that", () => {
    const translator = createAcpTranslator({ idPrefix: "run-6" });
    translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Run bun test",
      kind: "execute",
      rawInput: { command: "bun test" },
    });
    const done = translator.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      rawOutput: { exitCode: 0, elapsedMs: 2400 },
    }) as Loose[];
    expect(types(done)).toEqual([
      EventType.CUSTOM,
      EventType.TOOL_CALL_RESULT,
    ]);
    expect(done[0]?.name).toBe("acp.elapsed");
    expect(done[0]?.value).toEqual({
      toolCallId: "run-6:call-1",
      elapsedMs: 2400,
    });

    // 没成功的那一步更要写它跑了多久：800 毫秒就报 800 毫秒。
    translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-2",
      kind: "execute",
    });
    expect(
      translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-2",
        status: "failed",
        rawOutput: { exitCode: 1, elapsedMs: 800 },
      }),
    ).toMatchObject([
      {
        type: EventType.CUSTOM,
        name: "acp.elapsed",
        value: { toolCallId: "run-6:call-2", elapsedMs: 800 },
      },
      { type: EventType.TOOL_CALL_RESULT },
    ]);

    /*
     * 结果里没有读数就没有这一条：一段文字的 rawOutput、负数、字符串的数字、`NaN`、`Infinity`、
     * 干脆没有 rawOutput——翻译器自己不掐表，前端宁可什么都不显示。
     */
    const unreadable: unknown[] = [
      "跑了 2 秒",
      { elapsedMs: -1 },
      { elapsedMs: "2400" },
      { elapsedMs: Number.NaN },
      { elapsedMs: Number.POSITIVE_INFINITY },
      undefined,
    ];
    for (let index = 0; index < unreadable.length; index++) {
      const toolCallId = `call-plain-${index}`;
      translator.update({
        sessionUpdate: "tool_call",
        toolCallId,
        kind: "read",
      });
      const rawOutput = unreadable[index];
      expect(
        types(
          translator.update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            ...(rawOutput === undefined ? {} : { rawOutput }),
          }),
        ),
      ).toEqual([EventType.TOOL_CALL_RESULT]);
    }

    // 还在跑、没有结束的那一步也不发：耗时是结束才有的事实。
    translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-3",
      kind: "execute",
    });
    expect(
      types(
        translator.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-3",
          status: "in_progress",
          rawOutput: { elapsedMs: 500 },
        }),
      ),
    ).toEqual([]);
  });

  test("a raw input too long to send is marked, with the length it had", () => {
    const translator = createAcpTranslator({ idPrefix: "run-7" });
    const big = { contents: "x".repeat(9000) };
    const started = translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-big",
      title: "Write a file",
      kind: "edit",
      locations: [{ path: "notes/todo.txt" }],
      rawInput: big,
    }) as Loose[];
    const args = JSON.parse(String(started[1]?.delta)) as Record<
      string,
      unknown
    >;
    expect(args.rawInput).toBeUndefined();
    expect(args.rawInputTruncated).toBe(true);
    expect(args.rawInputLength).toBe(JSON.stringify(big).length);
    expect(args.locations).toEqual([{ path: "notes/todo.txt" }]);

    // 装得下的原样给出，不带截断标记，也不带长度：前端没有需要解释的事。
    const small = JSON.parse(
      String(
        (translator.update({
          sessionUpdate: "tool_call",
          toolCallId: "call-small",
          title: "Read a file",
          kind: "read",
          rawInput: { path: "notes/todo.txt" },
        }) as Loose[])[1]?.delta,
      ),
    ) as Record<string, unknown>;
    expect(small.rawInput).toEqual({ path: "notes/todo.txt" });
    expect(small.rawInputTruncated).toBeUndefined();
    expect(small.rawInputLength).toBeUndefined();
  });

  test("edit diffs are summarised per file with added/removed counts", () => {
    const translator = createAcpTranslator({ idPrefix: "run-2" });
    const events = translator.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-3",
      title: "Edit login.ts",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "src/login.ts",
          oldText: "a\nb\nc\nd\n",
          newText: "a\nB\nc\nd\ne\n",
        },
        {
          type: "diff",
          path: "src/new.ts",
          oldText: null,
          newText: "one\ntwo\nthree",
        },
        {
          type: "diff",
          path: "src/gone.ts",
          oldText: "x\ny",
          newText: "",
        },
      ],
    }) as Loose[];
    const diff = events.find(
      (event) => event.type === EventType.CUSTOM && event.name === "acp.diff",
    );
    expect(diff?.value).toEqual({
      toolCallId: "run-2:call-3",
      files: [
        { path: "src/login.ts", added: 2, removed: 1 },
        { path: "src/new.ts", added: 3, removed: 0 },
        { path: "src/gone.ts", added: 0, removed: 2 },
      ],
      status: "completed",
    });
    // The result names the files too.
    const result = events.find(
      (event) => event.type === EventType.TOOL_CALL_RESULT,
    );
    expect(String(result?.content)).toContain("src/login.ts");

    expect(diffCounts("same\n", "same\n")).toEqual({ added: 0, removed: 0 });
    expect(diffCounts("a\nb\nc", "c\nb\na")).toEqual({ added: 2, removed: 2 });
  });

  test("a change that waits for permission while a run takes over is told whole, and once, by the run after it", () => {
    const edit = (id: string, path: string, status: string) => ({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: `Edit ${path}`,
      kind: "edit",
      status,
      content: [{ type: "diff", path, oldText: "a\n", newText: "a\nb\n" }],
    });
    const later = (id: string, status: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status,
    });
    const first = createAcpTranslator({ idPrefix: "run-5" });
    const begun = [
      ...first.update(edit("allowed", "src/a.ts", "pending")),
      ...first.update(edit("refused", "src/b.ts", "pending")),
      ...first.update(edit("over", "src/c.ts", "completed")),
    ];
    const next = createAcpTranslator({
      idPrefix: "run-6",
      unfinished: first.unfinished(),
    });
    const ended = [
      ...next.update(later("allowed", "in_progress")),
      ...next.update(later("allowed", "completed")),
      ...next.update(later("refused", "failed")),
    ];
    expect(editedFiles([...begun, ...first.close(), ...ended])).toEqual([
      { path: "src/c.ts", added: 1, removed: 0 },
      { path: "src/a.ts", added: 1, removed: 0 },
    ]);
    expect(next.unfinished().size).toBe(0);
  });

  test("only an edit that completed counts as changed: a failed or unfinished call's diff is not", () => {
    const edit = (id: string, path: string, status?: string) => ({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: `Edit ${path}`,
      kind: "edit",
      ...(status ? { status } : {}),
      content: [{ type: "diff", path, oldText: "a\n", newText: "a\nb\n" }],
    });
    const translator = createAcpTranslator({ idPrefix: "run-3" });
    const events = [
      // Failed in the same update that carried its diff.
      ...translator.update(edit("failed-at-once", "src/a.ts", "failed")),
      // Its diff while in progress, then failed with no content.
      ...translator.update(edit("failed-later", "src/b.ts", "in_progress")),
      ...translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "failed-later",
        status: "failed",
      }),
      // Its diff while in progress, then completed with no content: a real change.
      ...translator.update(edit("done-later", "src/c.ts", "in_progress")),
      ...translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "done-later",
        status: "completed",
      }),
      // Completed in the update that carried its diff.
      ...translator.update(edit("done-at-once", "src/d.ts", "completed")),
      // Never finished: the turn closes on it.
      ...translator.update(edit("unfinished", "src/e.ts", "in_progress")),
      ...translator.close(),
    ] as Loose[];
    // The failed calls still say they failed, in the transcript.
    const failed = events.filter(
      (event) =>
        event.type === EventType.TOOL_CALL_RESULT &&
        String(event.content).startsWith("失败"),
    );
    expect(failed.map((event) => event.toolCallId)).toEqual([
      "run-3:failed-at-once",
      "run-3:failed-later",
    ]);
    const changed = [
      { path: "src/c.ts", added: 1, removed: 0 },
      { path: "src/d.ts", added: 1, removed: 0 },
    ];
    expect(editedFiles(events)).toEqual(changed);
    // The board's 改动汇总 reads the same way.
    expect(deliverableFromEvents(events)?.components).toEqual([
      { name: "acp.diff", args: { files: changed } },
    ]);
    // A turn whose only edit failed changed nothing at all.
    const lone = createAcpTranslator({ idPrefix: "run-4" });
    const nothing = [
      ...lone.update(edit("only", "src/a.ts", "failed")),
      ...lone.close(),
    ];
    expect(editedFiles(nothing)).toEqual([]);
    expect(deliverableFromEvents(nothing)).toBeUndefined();
  });

  test("a plan becomes an acp.plan custom event", () => {
    const entries = [
      { content: "读代码", priority: "high", status: "completed" },
      { content: "改登录", priority: "high", status: "in_progress" },
    ];
    const events = translateUpdate({
      sessionUpdate: "plan",
      entries,
    }) as Loose[];
    expect(events).toEqual([
      { type: EventType.CUSTOM, name: "acp.plan", value: entries } as Loose,
    ]);
    // Anything else (mode changes, commands, thoughts, garbage) says nothing.
    expect(translateUpdate({ sessionUpdate: "current_mode_update" })).toEqual(
      [],
    );
    expect(translateUpdate(null)).toEqual([]);
    expect(translateUpdate("nope")).toEqual([]);
  });
});
