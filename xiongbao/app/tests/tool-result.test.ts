import { describe, expect, test } from "bun:test";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_RESTART,
  CUT_OFF_BY_STOP,
  CUT_OFF_BY_TIME,
  HANDLED_BY_PERSON,
  notCarriedOut,
  OUTCOME_UNKNOWN,
  UNKNOWN_FOR_PERSON,
} from "@xiongbao/shared/approval-outcomes";
import { desktopMessage } from "@xiongbao/shared/desktop-control";
import { HANDED_OVER, PUT_TO } from "../src/lib/copilot/markers";
import {
  asText,
  browserCallFailed,
  DECLINED_BY_PERSON,
  DECLINED_FOR_PERSON,
  flaggedFailure,
  forDisplay,
  outcomeWords,
  refusalOf,
  saidItWentAhead,
  stepOutcome,
  toolResultFailed,
  unofferedTool,
} from "../src/lib/plugins/tool-result";

/**
 * What a tool actually said, recovered from how the transcript carries it.
 *
 * A tool returns a string and the runtime puts it into a message as JSON, so everything arriving at
 * the screen is encoded. Getting this wrong is not only ugly: the refusal marker is matched against
 * the start of this text, and an encoded string starts with a quote.
 */
describe("reading a tool's answer", () => {
  test("a JSON-encoded string is unwrapped, escapes and all", () => {
    const refusal =
      'This deployment\'s policy does not allow that: search_notes on notes is blocked by the rule `mcp.server == "notes"`.';
    expect(asText(JSON.stringify(refusal))).toBe(refusal);
  });

  test("a refusal is still recognisable as one after decoding", () => {
    const encoded = JSON.stringify("Refused. The rule says no.");
    // The check the transcript makes. Against the raw text it is false, which is the bug.
    expect(encoded.startsWith("Refused.")).toBe(false);
    expect(asText(encoded).startsWith("Refused.")).toBe(true);
  });

  test("plain text is left alone", () => {
    expect(asText("Meals under $75 need no receipt.")).toBe(
      "Meals under $75 need no receipt.",
    );
  });

  /*
   * An envelope is not a string, and unwrapping one here would take the vendor's structure apart
   * before forDisplay has had the chance to find the answer inside it.
   */
  test("a JSON object or array is left for forDisplay", () => {
    expect(asText('{"results":"# Found"}')).toBe('{"results":"# Found"}');
    expect(asText("[1,2]")).toBe("[1,2]");
  });

  test("something that only looks like JSON is drawn as it came", () => {
    expect(asText('"unterminated')).toBe('"unterminated');
  });

  test("an encoded envelope is decoded and then unwrapped", () => {
    expect(forDisplay(JSON.stringify('{"results":"# Found\\n\\nBody"}'))).toBe(
      "# Found\n\nBody",
    );
  });
});

/**
 * The two lines a hop draws.
 *
 * Both read an outcome out of the tool's own prose, which is what a server-side tool leaves
 * available, and both read it through `asText` for the reason above: matched against the raw value
 * the prefix never matches, and every accepted hop was drawn as Blocked.
 */
describe("telling an accepted hop from a refused one", () => {
  /*
   * Read from the server's own source, not retyped.
   *
   * These markers cross a network: the server writes the sentence and the transcript reads its first
   * words. Nothing coupled the two ends, so a rewording on the server left every accepted hop drawn
   * as Blocked with the whole suite green — which is the bug both renderers' comments recount. The
   * test imports the browser's copies and asserts they still match the server's.
   */
  const handedOver = HANDED_OVER;
  const putTo = PUT_TO;

  test("an accepted handoff is not a refusal, encoded or not", () => {
    const said = `${handedOver}Knowledge. It will answer in its own conversation.`;
    expect(asText(JSON.stringify(said)).startsWith(handedOver)).toBe(true);
    expect(asText(said).startsWith(handedOver)).toBe(true);
  });

  test("a cap refusing a hop does not start with the marker", () => {
    const said =
      "This turn has already asked 3 Bots, which is as many as this deployment allows.";
    expect(asText(JSON.stringify(said)).startsWith(handedOver)).toBe(false);
  });

  test("a question that reached somebody is not drawn as one that did not", () => {
    const said = `${putTo}the person in this conversation. Ask it in your own words now.`;
    expect(asText(JSON.stringify(said)).startsWith(putTo)).toBe(true);
  });

  test("a route that reached nobody does not start with the marker", () => {
    const said = "The on-call rota is not configured.";
    expect(asText(JSON.stringify(said)).startsWith(putTo)).toBe(false);
  });
});

/**
 * The two ends of a phrase that crosses a network.
 *
 * The server writes the sentence; the transcript reads its first words to decide whether to draw a
 * hop or a boundary. One declaration in `shared/handoff-markers.ts` means the two cannot disagree
 * about the phrase, so what is left to hold is how the transcript READS a result — which is what
 * this block does. That the sentences still begin with these markers is asserted where the sentences
 * are written: `server/tests/agent-handoff-tool.test.ts` and `agent-escalation.test.ts`.
 */
describe("the markers the server and the transcript both use", () => {
  /*
   * A result that is neither a string nor absent used to mean success to one renderer and a refusal
   * to the other, for the same situation. Anything unrecognisable is not success: a boundary that
   * held drawn as a Bot getting on with it is the worse of the two mistakes.
   */
  test("an unrecognisable result is never drawn as success", () => {
    expect(saidItWentAhead({ some: "object" }, HANDED_OVER)).toBe(false);
    expect(saidItWentAhead(42, PUT_TO)).toBe(false);
  });

  test("a result that has not arrived yet is left to the caller's status", () => {
    expect(saidItWentAhead(undefined, HANDED_OVER)).toBe(true);
  });
});

/*
 * 失败和成功分开。前缀是服务端两道工具门写的：plugins/tools.ts 的
 * "The vendor reported an error:" 和 "That tool could not be called"。拒绝有自己的标记，不算失败。
 */
describe("telling a failed tool from a successful one", () => {
  test("vendor errors are failures, encoded or not", () => {
    const answer = "The vendor reported an error:\npermission denied";
    expect(toolResultFailed(answer)).toBe(true);
    expect(toolResultFailed(JSON.stringify(answer))).toBe(true);
  });

  test("a call that could not be made is a failure", () => {
    expect(toolResultFailed("That tool could not be called.")).toBe(true);
    expect(
      toolResultFailed("That tool could not be called: connection reset"),
    ).toBe(true);
  });

  test("a folder operation that could not be completed is a failure", () => {
    expect(
      toolResultFailed(
        "That host operation could not be completed: ENOENT: no such file",
      ),
    ).toBe(true);
  });

  test("ordinary results, refusals and running calls are not failures", () => {
    expect(toolResultFailed("Found 12 results.")).toBe(false);
    expect(toolResultFailed("Refused. The rule says no.")).toBe(false);
    expect(toolResultFailed(undefined)).toBe(false);
  });
});

/*
 * 一步到底做成了没有。桌面上动手的一步以前没做成也画成打了勾的「在你电脑上点击了」：
 * 下面四种没做成的答复，都是服务端和设备端真实的说法。
 */
describe("whether a step was done", () => {
  const CLICK = "computer_desktop_click_at";
  const voided =
    "这次批准已经不算数了：批准之后电脑重新连接过服务器，或者过了 15 分钟还没开始。这一步没有执行；还需要的话请重新发起。";
  const cut =
    "The connection to the machine went away; the action outcome is unknown.";

  test("a click whose approval no longer counted was not done", () => {
    expect(stepOutcome(CLICK, JSON.stringify(voided))).toBe("failed");
    expect(outcomeWords(CLICK, "failed", voided)).toBe(voided);
  });

  test("a click on a computer that was off was not done", () => {
    const off = notCarriedOut("The machine is not connected.");
    expect(stepOutcome(CLICK, JSON.stringify(off))).toBe("failed");
    expect(outcomeWords(CLICK, "failed", off)).toStartWith("没有执行：");
  });

  test("a click whose answer was lost is unknown, neither done nor failed", () => {
    for (const said of [
      cut,
      OUTCOME_UNKNOWN,
      JSON.stringify({ ok: false, error: desktopMessage("outcome_unknown") }),
    ]) {
      expect(stepOutcome(CLICK, said)).toBe("unknown");
      expect(outcomeWords(CLICK, "unknown", said)).toBe(UNKNOWN_FOR_PERSON);
    }
  });

  test("a click the computer refused was not done, and says why", () => {
    const refused = JSON.stringify({
      ok: false,
      error: desktopMessage("stopped"),
    });
    expect(stepOutcome(CLICK, refused)).toBe("failed");
    expect(outcomeWords(CLICK, "failed", refused)).toBe(
      desktopMessage("stopped"),
    );
  });

  test("a click that went through, or that the person did, was done", () => {
    const done = JSON.stringify({ ok: true, physical: true, note: "x" });
    expect(stepOutcome(CLICK, done)).toBe("done");
    expect(stepOutcome(CLICK, JSON.stringify(done))).toBe("done");
    expect(stepOutcome(CLICK, HANDLED_BY_PERSON)).toBe("done");
    // Still running: nothing to say yet.
    expect(stepOutcome(CLICK, undefined)).toBe("done");
  });

  test("any own tool that answers ok:false failed; a connector's own format is left alone", () => {
    const no = JSON.stringify({ ok: false, error: "no such branch" });
    expect(stepOutcome("git_push", no)).toBe("failed");
    expect(outcomeWords("git_push", "failed", no)).toBe("no such branch");
    // Not cut down to the one sentence when the answer carries its output too.
    const more = JSON.stringify({ ok: false, error: "exit 1", stdout: "3 ok" });
    expect(outcomeWords("git_push", "failed", more)).toBe(more);
    expect(stepOutcome("mcp__chat__post", no)).toBe("done");
    expect(stepOutcome("git_push", "Pushed.")).toBe("done");
    expect(
      stepOutcome("mcp__chat__post", "The vendor reported an error: x"),
    ).toBe("failed");
  });

  test("a step cut off by a restart, a Stop or the turn's time may have happened when it reached a computer or an app", () => {
    const answered = (error: string) => JSON.stringify({ ok: false, error });
    const send = "mcp__composio-gmail__GMAIL_SEND_EMAIL";
    for (const cutOff of [CUT_OFF_BY_STOP, CUT_OFF_BY_TIME])
      for (const name of [
        CLICK,
        "computer_app_call",
        "computer_run_command",
        "computer_write_file",
        "computer_click",
        "git_commit",
        "host_exec",
        send,
      ])
        expect([name, stepOutcome(name, answered(cutOff))]).toEqual([
          name,
          "unknown",
        ]);
    expect(stepOutcome(send, answered(CUT_OFF_BY_RESTART))).toBe("unknown");
    expect(stepOutcome("git_push", answered(CUT_OFF_BY_RESTART))).toBe(
      "unknown",
    );
    // Looking something up changes nothing: it just did not come back.
    for (const name of ["web_search", "host_read_file", "computer_read_file"])
      expect([name, stepOutcome(name, answered(CUT_OFF_BY_STOP))]).toEqual([
        name,
        "failed",
      ]);
    // Nor does a call the Bot was still writing when the turn stopped, whatever it was for.
    for (const name of [CLICK, "computer_run_command", send])
      expect([name, stepOutcome(name, answered(CUT_OFF_BEFORE_START))]).toEqual(
        [name, "failed"],
      );
    // Only a step on the person's computer sends them there to look.
    expect(outcomeWords(CLICK, "unknown", "")).toContain("请在电脑上看一眼");
    expect(outcomeWords(send, "unknown", "")).toBe(
      "已经开始执行，但熊宝无法确定它是否完成，没有再执行一次。",
    );
  });

  test("a step whose tool says it may have happened is unknown, whatever its words", () => {
    const said = JSON.stringify({
      ok: false,
      error: "「Notes」在 60 秒内没有返回。",
      outcomeUnknown: true,
    });
    expect(stepOutcome("computer_app_call", said)).toBe("unknown");
    expect(stepOutcome("computer_apps", said)).toBe("failed");
  });

  test("an approved step whose work ran out of tries was not done, as it says now and as it said up to 0.2.28", () => {
    const send = "mcp__composio-gmail__GMAIL_SEND_EMAIL";
    for (const said of [
      notCarriedOut("the disk is full"),
      "This action could not be carried out: the disk is full. It was not run by this recovery attempt.",
    ]) {
      expect(stepOutcome(send, said)).toBe("failed");
      expect(outcomeWords(send, "failed", said)).toBe(
        "没有执行：这一步没能完成（the disk is full）。",
      );
    }
  });

  test("a local app that says its own call failed failed, in the app's words", () => {
    const answer = JSON.stringify({
      ok: true,
      isError: true,
      content: [{ type: "text", text: "No such note." }],
    });
    expect(stepOutcome("computer_app_call", answer)).toBe("failed");
    expect(outcomeWords("computer_app_call", "failed", answer)).toBe(
      "No such note.",
    );
    expect(stepOutcome("computer_app_call", JSON.stringify({ ok: true }))).toBe(
      "done",
    );
  });

  test("the approval service's sentences are the person's own, also inside a tool's envelope", () => {
    const waiting = JSON.stringify({ ok: false, error: ALREADY_WAITING });
    expect(stepOutcome("computer_run_command", waiting)).toBe("failed");
    expect(outcomeWords("computer_run_command", "failed", waiting)).toBe(
      "这一步已经在等你答复了。",
    );
  });
});

/*
 * 调用了自己没有的工具。只认运行时自己的两种原话：AI SDK 的 NoSuchToolError
 * （本仓库 node_modules 里的 ai 包可查到原文），以及 LangGraph 预置 ToolNode 的报错。
 */
describe("a Bot asking for a tool it was never offered", () => {
  test("the AI SDK's wording, with or without the runtime's Error prefix", () => {
    const said =
      "Model tried to call unavailable tool 'web_search'. Available tools: computer_navigate, computer_read.";
    expect(unofferedTool(said)).toBe(true);
    expect(unofferedTool(`Error: ${said}`)).toBe(true);
    expect(unofferedTool(JSON.stringify(`Error: ${said}`))).toBe(true);
  });

  test("LangGraph's prebuilt ToolNode wording", () => {
    expect(
      unofferedTool(
        "Error: web_search is not a valid tool, try one of [computer_read].",
      ),
    ).toBe(true);
  });

  test("read through the Claude Agent SDK harness's failure wrapper", () => {
    const wrapped = JSON.stringify({
      error: true,
      content:
        "Model tried to call unavailable tool 'web_search'. Available tools: a, b.",
    });
    expect(unofferedTool(wrapped)).toBe(true);
  });

  test("anything else is drawn as it came", () => {
    expect(unofferedTool("Error: the page did not load.")).toBe(false);
    expect(
      unofferedTool("I tried to call unavailable tool 'x'. It said no."),
    ).toBe(false);
    expect(unofferedTool(undefined)).toBe(false);
  });
});

/*
 * 主人拒绝的步骤。审批服务给被拒的一步的答复就是写给 Bot 的那句话，不带拒绝标记；
 * 被当成工具结果画出来，一次被拒的文件写入就读成了「写好了」。
 */
describe("a step that was refused or declined", () => {
  test("the reason behind the refusal marker is a boundary's no", () => {
    expect(refusalOf("Refused. The rule says no.")).toEqual({
      reason: "The rule says no.",
      declined: false,
    });
  });

  test("the approval service's answer for a declined step is the person's no", () => {
    expect(refusalOf(DECLINED_BY_PERSON)).toEqual({
      reason: DECLINED_FOR_PERSON,
      declined: true,
    });
    // The plugin door puts the marker in front of the same sentence when it refuses at once.
    expect(refusalOf(`Refused. ${DECLINED_BY_PERSON}`)).toEqual({
      reason: DECLINED_FOR_PERSON,
      declined: true,
    });
  });

  test("the folder door's wrapper around the person's no is still the person's no", () => {
    expect(
      refusalOf(
        `That host operation could not be completed: ${DECLINED_BY_PERSON}`,
      ),
    ).toEqual({ reason: DECLINED_FOR_PERSON, declined: true });
    // The computer tools' own envelope, for a repeat of what the person said no to.
    expect(
      refusalOf(JSON.stringify({ ok: false, error: DECLINED_BY_PERSON })),
    ).toEqual({ reason: DECLINED_FOR_PERSON, declined: true });
    // Any other folder failure is a failure, not a refusal.
    expect(
      refusalOf("That host operation could not be completed: ENOENT"),
    ).toBeUndefined();
  });

  test("an ordinary answer, or none, is not a refusal", () => {
    expect(refusalOf("Saved notes.txt")).toBeUndefined();
    expect(refusalOf(undefined)).toBeUndefined();
    // Quoting the sentence inside a longer answer is not the service answering.
    expect(refusalOf(`The file said: ${DECLINED_BY_PERSON}`)).toBeUndefined();
  });
});

/*
 * gallery 调用没画出东西。三种失败各有标记：Claude Agent SDK 适配器的包装、
 * Claude Code 的 <tool_use_error>、运行时库自己的 "Error: "。
 */
describe("a gallery call that failed instead of drawing", () => {
  test("only the harness's exact wrapper is a flagged failure", () => {
    expect(flaggedFailure('{"error": true, "content": "bad args"}')).toBe(
      "bad args",
    );
    // An API's own error object printed by a command is not the harness's wrapper.
    expect(
      flaggedFailure('{"error": true, "content": "x", "message": "y"}'),
    ).toBeUndefined();
    expect(flaggedFailure('{"error": "true", "content": "x"}')).toBeUndefined();
    expect(flaggedFailure("not json")).toBeUndefined();
  });

  test("each of the three marks is a failure", () => {
    expect(
      browserCallFailed('{"error": true, "content": "InputValidationError"}'),
    ).toBe(true);
    expect(
      browserCallFailed(
        "<tool_use_error>InputValidationError</tool_use_error>",
      ),
    ).toBe(true);
    expect(browserCallFailed("Error: arguments did not parse")).toBe(true);
  });

  test("a confirmation, a refusal or a running call is not", () => {
    expect(browserCallFailed("It is now on screen for the person.")).toBe(
      false,
    );
    expect(browserCallFailed("Not shown: Data table. No.")).toBe(false);
    expect(browserCallFailed(undefined)).toBe(false);
  });
});

/*
 * X6（Entra 代表用户调用）的拒绝：服务端在标记后面写一句给本人看的中文（`server/src/plugins` 的
 * Entra 拒绝句子），对话里原样显示这一句，不当成执行失败。
 */
test("an Entra refusal is said in the server's own Chinese sentence", () => {
  const sentence =
    "「HR」要用你的 Microsoft 账号，但 XiongBao 还没有你的 Microsoft 登录。请先在浏览器里用 Microsoft 登录 XiongBao 一次，再重新提问。";
  expect(refusalOf(`Refused. ${sentence}`)).toEqual({
    reason: sentence,
    declined: false,
  });
  expect(toolResultFailed(`Refused. ${sentence}`)).toBe(false);
});
