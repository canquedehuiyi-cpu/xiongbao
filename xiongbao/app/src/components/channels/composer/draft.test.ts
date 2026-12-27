import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Attachment } from "@copilotkit/react-core/v2";
import { chip, type Segment, text } from "prompt-area/helpers";
import {
  applyCommandChips,
  type CommandOption,
  canSendDraft,
  clearStashedDraft,
  enforceSingleAgent,
  peekReturnPoint,
  readStashedDraft,
  saveReturnPoint,
  stashDraft,
  takeReturnPoint,
  toDraft,
} from "./draft";

function agent(id: string, name: string) {
  return chip({ trigger: "@", value: id, displayText: name });
}

function command(id: string, name: string) {
  return chip({ trigger: "/", value: id, displayText: name });
}

function attachment(status: Attachment["status"]): Attachment {
  return {
    id: status,
    type: "image",
    source: { type: "url", value: "https://example.com/a.png" },
    status,
  };
}

describe("toDraft", () => {
  test("flattens chips back into the plain text sent to the runtime", () => {
    const draft = toDraft([
      agent("knowledge", "Knowledge"),
      text(" what changed last week?"),
    ]);

    expect(draft.text).toBe("@Knowledge what changed last week?");
    expect(draft.agentId).toBe("knowledge");
    expect(draft.isEmpty).toBe(false);
  });

  /** A `@` whose value carries the prefix names a crew flow, not an answering coworker. */
  function crew(templateId: string, name: string) {
    return chip({
      trigger: "@",
      value: `crew:${templateId}`,
      displayText: name,
    });
  }

  test("a crew mention is the flow to start, and answers nothing itself", () => {
    const draft = toDraft([crew("tpl-1", "研发流水线"), text(" 把登录页做完")]);

    expect(draft.crewTemplateId).toBe("tpl-1");
    expect(draft.agentId).toBeNull();
    expect(draft.text).toBe("@研发流水线 把登录页做完");
  });

  test("the last crew wins, and a coworker beside it survives its own kind", () => {
    const segments = [
      crew("tpl-old", "旧流程"),
      crew("tpl-new", "研发流水线"),
      agent("reviewer", "阿审"),
      agent("dev", "小开"),
      text(" 开工"),
    ];

    const kept = enforceSingleAgent(segments);

    // One per kind, each the most recent: the collapse is not across kinds, or "@阿审 用@研发流水线"
    // would silently drop the person the message was also addressed to.
    expect(toDraft(kept).crewTemplateId).toBe("tpl-new");
    expect(toDraft(kept).agentId).toBe("dev");
    expect(
      kept.filter(
        (segment) => segment.type === "chip" && segment.trigger === "@",
      ),
    ).toHaveLength(2);
  });

  test("reports no agent when the message does not address one", () => {
    expect(toDraft([text("hello")]).agentId).toBeNull();
  });

  test("collects command chips in the order they were typed", () => {
    const draft = toDraft([
      command("search", "search"),
      text(" "),
      command("summarize", "summarize"),
    ]);

    expect(draft.commandIds).toEqual(["search", "summarize"]);
  });

  test("a skill chip shows its name but sends its command", () => {
    const draft = toDraft([
      command("standup", "Standup notes"),
      text(" for the design team"),
    ]);

    expect(draft.text).toBe("/standup for the design team");
    expect(draft.commandIds).toEqual(["standup"]);
  });

  test("treats whitespace-only content as empty", () => {
    expect(toDraft([text("   ")]).isEmpty).toBe(true);
    expect(toDraft([]).isEmpty).toBe(true);
  });

  test("defaults attachments to empty when called with one argument", () => {
    expect(toDraft([text("hello")]).attachments).toEqual([]);
  });
});

describe("canSendDraft", () => {
  test("holds while an attachment is still uploading", () => {
    const draft = toDraft([text("hi")], [attachment("uploading")]);
    expect(canSendDraft(draft)).toBe(false);
  });

  test("releases once every attachment is ready", () => {
    const draft = toDraft([text("hi")], [attachment("ready")]);
    expect(canSendDraft(draft)).toBe(true);
  });

  test("allows a ready attachment alone, with no text typed", () => {
    const draft = toDraft([], [attachment("ready")]);
    expect(canSendDraft(draft)).toBe(true);
  });

  test("blocks an empty draft with no attachments", () => {
    const draft = toDraft([]);
    expect(canSendDraft(draft)).toBe(false);
  });

  // 新对话上先放着、等对话建好再上传的文件（`deferUploads`），和传好的附件一样算一条消息。
  test("allows files staged for later alone, with no text typed", () => {
    const file = new File(["x"], "shot.png", { type: "image/png" });
    const draft = toDraft([], [], [file]);
    expect(draft.files).toEqual([file]);
    expect(canSendDraft(draft)).toBe(true);
  });

  test("leaves `files` off a draft that has none", () => {
    expect("files" in toDraft([text("hi")])).toBe(false);
  });
});

describe("enforceSingleAgent", () => {
  test("keeps the most recent mention when a second agent is added", () => {
    const segments: Segment[] = [
      agent("knowledge", "Knowledge"),
      text(" and "),
      agent("computer", "Computer"),
      text(" check this"),
    ];

    const result = enforceSingleAgent(segments);

    expect(toDraft(result).agentId).toBe("computer");
    expect(toDraft(result).text).toBe("and @Computer check this");
  });

  test("returns the same array when there is nothing to collapse", () => {
    const segments: Segment[] = [agent("knowledge", "Knowledge"), text(" hi")];
    expect(enforceSingleAgent(segments)).toBe(segments);
  });
});

describe("applyCommandChips", () => {
  const commands: CommandOption[] = [
    { id: "search", name: "search", kind: "chip" },
    {
      id: "summarize",
      name: "summarize",
      kind: "prompt",
      prompt: "Summarize this channel.",
    },
    { id: "clear", name: "clear", kind: "action" },
  ];

  test("expands a prompt command into editable text", () => {
    const { segments, actions } = applyCommandChips(
      [command("summarize", "summarize")],
      commands,
    );

    expect(toDraft(segments).text).toBe("Summarize this channel.");
    expect(toDraft(segments).commandIds).toEqual([]);
    expect(actions).toHaveLength(0);
  });

  test("removes an action command and defers its side effect", () => {
    let ran = false;
    const { segments, actions } = applyCommandChips(
      [command("clear", "clear")],
      commands.map((entry) =>
        entry.id === "clear" ? { ...entry, run: () => (ran = true) } : entry,
      ),
    );

    expect(toDraft(segments).isEmpty).toBe(true);
    expect(actions).toHaveLength(1);
    expect(ran).toBe(false);

    for (const action of actions) {
      action();
    }
    expect(ran).toBe(true);
  });

  test("leaves chip commands alone and returns the same array", () => {
    const segments: Segment[] = [
      command("search", "search"),
      text(" invoices"),
    ];
    const result = applyCommandChips(segments, commands);

    expect(result.segments).toBe(segments);
    expect(result.actions).toHaveLength(0);
  });

  test("keeps a chip for a command that is no longer registered", () => {
    const { segments } = applyCommandChips([command("search", "search")], []);
    expect(toDraft(segments).commandIds).toEqual(["search"]);
  });
});

describe("回到原来的对话", () => {
  afterEach(() => {
    takeReturnPoint();
    clearStashedDraft("c1");
    clearStashedDraft("c2");
  });

  test("记下返回点后能看到，取走以后就没有了", () => {
    expect(peekReturnPoint()).toBeNull();
    saveReturnPoint("c1");
    expect(peekReturnPoint()).toEqual({ channelId: "c1" });
    expect(peekReturnPoint()).toEqual({ channelId: "c1" });
    expect(takeReturnPoint()).toEqual({ channelId: "c1" });
    expect(takeReturnPoint()).toBeNull();
  });

  test("再记一次就换成新的那段对话", () => {
    saveReturnPoint("c1");
    saveReturnPoint("c2");
    expect(takeReturnPoint()).toEqual({ channelId: "c2" });
  });

  test("草稿的字和传好的附件按对话存下，读不清掉，清掉以后读不到", () => {
    const ready = attachment("ready");
    stashDraft("c1", {
      segments: [agent("a1", "阿审"), text(" 整理这份附件")],
      attachments: [ready, attachment("uploading")],
    });
    const first = readStashedDraft("c1");
    expect(first?.segments).toEqual([
      agent("a1", "阿审"),
      text(" 整理这份附件"),
    ]);
    // 还在上传的附件存不下来，只存传好的。
    expect(first?.attachments).toEqual([ready]);
    expect(readStashedDraft("c1")).toEqual(first);
    expect(readStashedDraft("c2")).toBeNull();
    clearStashedDraft("c1");
    expect(readStashedDraft("c1")).toBeNull();
  });

  test("没有字也没有附件时不存，并清掉旧的", () => {
    stashDraft("c1", { segments: [text("旧的")], attachments: [] });
    stashDraft("c1", { segments: [], attachments: [attachment("uploading")] });
    expect(readStashedDraft("c1")).toBeNull();
  });

  test("只有附件也存", () => {
    stashDraft("c1", { segments: [], attachments: [attachment("ready")] });
    expect(readStashedDraft("c1")?.attachments).toHaveLength(1);
  });

  test("切换对话留下的草稿过了一小时还在，过了半天才丢；返回点一小时就过期", () => {
    const start = Date.now();
    const now = spyOn(Date, "now").mockReturnValue(start);
    try {
      saveReturnPoint("c1");
      stashDraft("c1", { segments: [text("写到一半")], attachments: [] });
      now.mockReturnValue(start + 2 * 60 * 60 * 1000);
      expect(peekReturnPoint()).toBeNull();
      expect(readStashedDraft("c1")?.segments).toEqual([text("写到一半")]);
      now.mockReturnValue(start + 13 * 60 * 60 * 1000);
      expect(readStashedDraft("c1")).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  test("不同账号和工作区的草稿与返回点互相隔离，取消只清自己的", () => {
    const scopeA = { accountId: "user-a", workspaceId: "ws-1" };
    const scopeB = { accountId: "user-b", workspaceId: "ws-1" };
    const scopeA2 = { accountId: "user-a", workspaceId: "ws-2" };
    const ready = attachment("ready");

    saveReturnPoint("c1", scopeA);
    stashDraft(
      "c1",
      { segments: [text("甲的草稿")], attachments: [ready] },
      scopeA,
    );

    expect(peekReturnPoint(scopeB)).toBeNull();
    expect(readStashedDraft("c1", scopeB)).toBeNull();
    expect(peekReturnPoint(scopeA2)).toBeNull();
    expect(readStashedDraft("c1", scopeA2)).toBeNull();
    expect(peekReturnPoint(scopeA)).toEqual({ channelId: "c1" });
    expect(readStashedDraft("c1", scopeA)?.segments).toEqual([
      text("甲的草稿"),
    ]);
    expect(readStashedDraft("c1", scopeA)?.attachments).toEqual([ready]);

    clearStashedDraft("c1", scopeB);
    expect(readStashedDraft("c1", scopeA)?.segments).toEqual([
      text("甲的草稿"),
    ]);
    takeReturnPoint(scopeA);
    clearStashedDraft("c1", scopeA);
    expect(readStashedDraft("c1", scopeA)).toBeNull();
  });
});
