import { describe, expect, test } from "bun:test";
import { computerCalled } from "@xiongbao/shared/device-name";
import {
  amountOf,
  foldList,
  foldText,
  listCutNote,
  textCutNote,
} from "@xiongbao/shared/approval-shown";
import {
  approvalAmounts,
  approvalContent,
  approvalDetails,
  approvalPhrase,
  approvalWords,
  listedArgs,
  readToolName,
} from "@xiongbao/shared/tool-name";

/**
 * What the person watching is told a Bot just did.
 *
 * The names under test are the ones the model is offered, which carry the server and a separator
 * that exists to keep two vendors' `search` apart. A reader should never see either.
 */
describe("naming a tool call", () => {
  test("a research call says what it did and not which provider did it", () => {
    for (const name of [
      "mcp__exa__web_search_exa",
      "mcp__exa-authenticated__web_search_exa",
      "mcp__parallel__web_search",
      "mcp__firecrawl__firecrawl_search",
    ]) {
      expect(readToolName(name)).toEqual({ label: "搜索网页" });
    }
    expect(readToolName("mcp__exa__web_fetch_exa")).toEqual({
      label: "读取网页",
    });
    expect(readToolName("mcp__firecrawl__firecrawl_scrape")).toEqual({
      label: "读取网页",
    });
    // Only the research pair is relabelled; a provider's other tools keep their own names.
    expect(readToolName("mcp__firecrawl__firecrawl_map")).toEqual({
      label: "Map",
      detail: "Firecrawl",
    });
  });

  test("an MCP tool reads as an action against a named server", () => {
    expect(readToolName("mcp__slack__post_message")).toEqual({
      label: "Post message",
      detail: "slack",
    });
  });

  test("a vendor that leads its tools with its own name is named once, as the app", () => {
    expect(readToolName("mcp__notion__notion-fetch")).toEqual({
      label: "Fetch",
      detail: "Notion",
    });
    expect(readToolName("mcp__google-drive__google_drive_search")).toEqual({
      label: "Search",
      detail: "Google Drive",
    });
  });

  test("the server is dropped when the action already names it", () => {
    // "Search notes notes" reads as a bug rather than a label.
    expect(readToolName("mcp__notes__search_notes")).toEqual({
      label: "Search notes",
    });
  });

  test("the server is dropped when the action names it in the singular", () => {
    // A vendor names the server for the collection and the tool for the one item it acts on, so the
    // label is singular where the server is plural. The reader should not be shown "Create routine
    // routines".
    expect(readToolName("mcp__routines__create_routine")).toEqual({
      label: "Create routine",
    });
  });

  test("a goal's tools on the Routines app read as a goal's run reads them", () => {
    // Asked for a goal in a conversation, the step read "Create goal" beside "routines".
    expect(readToolName("mcp__routines__create_goal")).toEqual({
      label: "创建了目标",
    });
    expect(readToolName("mcp__routines__list_goals", true)).toEqual({
      label: "正在查看目标",
    });
  });

  test("camelCase from a vendor reads the same way", () => {
    // The server is dropped here too: the vendor put it in the tool name themselves.
    expect(readToolName("mcp__jira__searchJiraIssues")).toEqual({
      label: "Search jira issues",
    });
  });

  test("a tool name containing the separator keeps all of it", () => {
    // The server is the first segment and everything after it is the tool, however many
    // separators the vendor used.
    expect(readToolName("mcp__box__list__files")).toEqual({
      label: "List files",
      detail: "box",
    });
  });

  test("a brokered app's action is named without any vendor's prefix", () => {
    // Composio is how this deployment reaches Gmail, which is plumbing: the reader asked their Bot
    // about their email, not about which broker holds the grant. Composio also prefixes every tool
    // with the app, so the app is dropped from the action and named once, beside it.
    expect(readToolName("mcp__composio-gmail__GMAIL_FETCH_EMAILS")).toEqual({
      label: "Fetch emails",
      detail: "Gmail",
    });
    expect(readToolName("mcp__composio-airtable__AIRTABLE_LIST_BASES")).toEqual(
      { label: "List bases", detail: "Airtable" },
    );
    expect(
      readToolName("mcp__composio-googlecalendar__GOOGLECALENDAR_CREATE_EVENT"),
    ).toEqual({ label: "Create event", detail: "Googlecalendar" });
  });

  test("an action that does not lead with its app is kept whole, beside the app", () => {
    expect(readToolName("mcp__composio-gmail__FETCH_EMAILS")).toEqual({
      label: "Fetch emails",
      detail: "Gmail",
    });
  });

  test("a name outside MCP and the label table still reads in words", () => {
    // A component's line is drawn before its renderer may have loaded, and a model can call a name
    // it was never offered. Either way the line says it in words, from the first frame.
    expect(readToolName("showBarChart")).toEqual({ label: "Show bar chart" });
    expect(readToolName("lookup_weather", true)).toEqual({
      label: "Lookup weather",
    });
    expect(readToolName("lookup_weather")).toEqual({ label: "Lookup weather" });
    expect(readToolName("", true)).toEqual({ label: "正在使用工具" });
    expect(readToolName("__")).toEqual({ label: "使用了工具" });
  });

  test("the server is dropped when a hyphenated server's words are already in the label", () => {
    // The server is one token with a separator inside it, `google-drive`. A word-at-a-time compare
    // against the label's words never matches a token that never appears as a whole word itself, so
    // this needs the same splitting `humanise` already does for the tool name.
    expect(readToolName("mcp__google-drive__search_google_drive")).toEqual({
      label: "Search google drive",
    });
  });

  test("the server is dropped when an underscored server's words are already in the label", () => {
    // Same case as the hyphenated server, spelled with an underscore instead. Either separator has to
    // split into the same words.
    expect(readToolName("mcp__google_drive__search_google_drive")).toEqual({
      label: "Search google drive",
    });
  });

  test("a multi-token server the label does not name is kept as detail", () => {
    // "Search files" does not say "google" or "drive" anywhere, so the server still belongs on
    // screen. This is what proves the check was tightened rather than deleted.
    expect(readToolName("mcp__google-drive__search_files")).toEqual({
      label: "Search files",
      detail: "google-drive",
    });
  });

  test("the server is kept when the singular of its name only matches the label's verb", () => {
    // singular("posts") is "post", which is also the verb `humanise` put first in "Post message".
    // That is a coincidence with the verb, not the server being named as the thing acted upon, so
    // "posts" still belongs on screen.
    expect(readToolName("mcp__posts__post_message")).toEqual({
      label: "Post message",
      detail: "posts",
    });
  });

  test("the server is kept when the singular of its name only matches the label's verb, second case", () => {
    // Same shape as `posts`/`post_message`: singular("lists") is "list", which collides with the
    // verb in "List files" rather than naming the server as the thing acted upon.
    expect(readToolName("mcp__lists__list_files")).toEqual({
      label: "List files",
      detail: "lists",
    });
  });
});

describe("this deployment's own tools", () => {
  test("show_app_access is named for what it is doing, then for what it did", () => {
    expect(readToolName("show_app_access", true)).toEqual({
      label: "正在查看应用权限",
    });
    expect(readToolName("show_app_access")).toEqual({
      label: "查看了应用权限",
    });
  });

  test("any other bare name reads in words, never as its identifier", () => {
    expect(readToolName("run_command", true)).toEqual({ label: "Run command" });
  });
});

/**
 * What an approval says it waits on, from the `toolRef` and `scope` the server asks under: an app's
 * tool as `<app>/<tool>` on the app, a computer action on the site it acts on, a command on the
 * computer it runs on.
 */
describe("naming what an approval asks to do", () => {
  test("an app's tool reads as the action in words, on the app by its name", () => {
    expect(
      approvalWords({ toolRef: "requests/get_request", scope: "requests" }),
    ).toEqual({ action: "get request", place: "Requests" });
    expect(
      approvalWords({
        toolRef: "google-drive/createFile",
        scope: "google-drive",
      }),
    ).toEqual({ action: "create file", place: "Google Drive" });
  });

  test("a brokered app is named as the app, and its action without the app's prefix", () => {
    expect(
      approvalWords({
        toolRef: "composio-gmail/GMAIL_SEND_EMAIL",
        scope: "composio-gmail",
      }),
    ).toEqual({ action: "send email", place: "Gmail" });
  });

  test("a computer action keeps its words, and a file or a command reads as its step does", () => {
    expect(
      approvalWords({ toolRef: "computer_click", scope: "example.com" }),
    ).toEqual({ action: "点击", place: "example.com" });
    expect(
      approvalWords({ toolRef: "computer_write_file", scope: "workspace" }),
    ).toEqual({ action: "保存文件", place: "workspace" });
    expect(
      approvalWords({ toolRef: "host/run_command", scope: "grant-1" }),
    ).toEqual({ action: "执行命令", place: "grant-1" });
  });

  test("an action on the person's own desktop is said in Chinese, on the program it is in", () => {
    const cases: [string, string, string][] = [
      ["computer_desktop_click", "desktop/notepad", "点击"],
      ["computer_desktop_click_at", "desktop/notepad", "按截图位置点击"],
      ["computer_desktop_scroll", "desktop/notepad", "滚动"],
      ["computer_desktop_drag", "desktop/notepad", "拖动"],
      ["computer_desktop_type", "desktop/notepad", "输入文字"],
      ["computer_desktop_key", "desktop/notepad", "按键"],
    ];
    for (const [toolRef, scope, action] of cases)
      expect(approvalWords({ toolRef, scope })).toEqual({
        action,
        place: "notepad",
      });
    expect(
      approvalWords({
        toolRef: "computer_desktop_clipboard_read",
        scope: "desktop",
      }),
    ).toEqual({ action: "读取剪贴板", place: "你的电脑" });
    // The window's handle names nothing a person could check.
    expect(
      approvalDetails(
        listedArgs({
          toolRef: "computer_desktop_click_at",
          args: { windowId: "a0123456789abcdef", x: 12, y: 30 },
        }),
      ),
    ).toEqual([
      { label: "X", value: "12" },
      { label: "Y", value: "30" },
    ]);
  });

  test("an app's own ref, signal and window are listed: only a computer's are handles nobody can check", () => {
    const args = { ref: "release/3.2", signal: "stop", windowId: "w1" };
    const of = (toolRef: string) => ({ toolRef, scope: "github", args });
    const merge = of("github/merge_branch");
    expect(approvalContent(merge)).toEqual({
      kind: "fields",
      fields: [
        { label: "Ref", value: "release/3.2" },
        { label: "Signal", value: "stop" },
        { label: "Window ID", value: "w1" },
      ],
    });
    expect(approvalAmounts(merge)).toBe(
      "Ref 11 字、Signal 4 字、Window ID 2 字",
    );
    for (const toolRef of ["computer_click", "host/read_file"]) {
      expect(approvalContent(of(toolRef))).toBeNull();
      expect(approvalAmounts(of(toolRef))).toBeUndefined();
    }
  });
});

describe("what an approval does not show is counted, never dropped in silence", () => {
  const people = (count: number) =>
    Array.from({ length: count }, (_, index) => `person${index + 1}@team.test`);

  test("a list is folded between its entries, counted in people where they are addresses", () => {
    expect(foldList(people(20))).toBeUndefined();
    expect(foldList(people(25))).toEqual({
      head: `${people(20).join(", ")} …`,
      note: "共 25 人，还有 5 人没显示",
      more: "点开看全部",
    });
    expect(
      foldList([...people(24), "Outsider <outsider@rival.test>"])?.note,
    ).toBe("共 25 人，还有 5 人没显示");
    expect(foldList([...people(24), "everyone"])?.note).toBe(
      "共 25 项，还有 5 项没显示",
    );
    // Long entries fill the room before twenty of them do, and none is cut in two.
    const long = Array.from({ length: 5 }, (_, n) => `${n}${"x".repeat(250)}`);
    expect(foldList(long)).toEqual({
      head: `${long[0]}, ${long[1]} …`,
      note: "共 5 项，还有 3 项没显示",
      more: "点开看全部",
    });
    // One entry too long for the room alone is folded as the text it is.
    expect(foldList(["x".repeat(900), "y"])?.note).toBe(
      "共 903 字，还有 303 字没显示",
    );
  });

  test("a text is folded by its length or its lines, and not for blank lines alone", () => {
    expect(foldText("x".repeat(600))).toBeUndefined();
    expect(foldText("x".repeat(601))).toEqual({
      head: `${"x".repeat(600)}…`,
      note: "共 601 字，还有 1 字没显示",
      more: "点开看全部",
    });
    const lines = Array.from({ length: 13 }, (_, n) => `line ${n + 1}`);
    expect(foldText(lines.slice(0, 12).join("\n"))).toBeUndefined();
    expect(foldText(lines.join("\n"))?.head).toBe(
      `${lines.slice(0, 12).join("\n")}…`,
    );
    expect(foldText(`short${"\n".repeat(40)}`)).toBeUndefined();
    // Not through the middle of an emoji.
    expect(foldText(`${"x".repeat(599)}😀y`)?.head).toBe(`${"x".repeat(599)}…`);
  });

  test("what the server itself had to leave out is counted in the true total, and opening does not promise all of it", () => {
    const text = `${"x".repeat(2_000)}${textCutNote(300_000, 298_000)}`;
    expect(foldText(text)).toMatchObject({
      note: "共 300000 字，还有 299400 字没显示",
      more: "点开只能看到其中 2000 字",
    });
    expect(amountOf(text)).toBe("300000 字");
    const list = [...people(30), listCutNote(50_000, 49_970)];
    expect(foldList(list)).toMatchObject({
      note: "共 50000 人，还有 49980 人没显示",
      more: "点开只能看到其中 30 人",
    });
    expect(amountOf(list)).toBe("50000 人");
    // The same inside an argument that holds others, as a mail in one object does.
    const mail = { to: people(2), body: text };
    const shown = JSON.stringify(mail, null, 2).length + 298_000;
    const note = textCutNote(300_000, 298_000).length;
    expect(
      approvalDetails({ message: mail })[0]?.folded?.note.startsWith(
        `共 ${shown - note} 字，`,
      ),
    ).toBe(true);
    expect(approvalDetails({ message: mail })[0]?.folded?.more).toStartWith(
      "点开只能看到其中 ",
    );
  });

  test("the words for what is left out, written in the content itself, never make it read smaller", () => {
    // A Bot writes the body and the list of people, and can end either with the server's own words.
    const body = `${"Numbers. ".repeat(300)}${textCutNote(5, 1)}`;
    expect(amountOf(body)).toBe(`${body.length} 字`);
    expect(foldText(body)?.note).toBe(
      `共 ${body.length} 字，还有 ${body.length - 600} 字没显示`,
    );
    const to = [...people(30), listCutNote(2, 1)];
    expect(amountOf(to)).toBe("31 人");
    expect(foldList(to)?.note).toBe("共 31 人，还有 11 人没显示");
    expect(
      approvalAmounts({ toolRef: "mail/send_email", args: { to, body } }),
    ).toBe(`To 31 人、Body ${body.length} 字`);
  });

  test("an argument that is null is named: it can take away what was there, as a link's end date", () => {
    const action = {
      toolRef: "drive/update_share_link",
      scope: "drive",
      args: { file_id: "f1", expires_at: null, note: undefined },
    };
    expect(approvalContent(action)).toEqual({
      kind: "fields",
      fields: [
        { label: "File ID", value: "f1" },
        { label: "写明为空", value: "Expires at" },
      ],
    });
    expect(approvalAmounts(action)).toBe("File ID 2 字、Expires at 为空");
    // One line for all of them, after what the action does carry, and one more than fits is counted too.
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, n) => [`field_${n}`, null]),
    );
    const lines = approvalDetails({ ...many, to: "a@b.cn", bcc: null });
    expect(lines.map(({ label }) => label)).toEqual(["To", "写明为空"]);
    expect(lines[1]?.value).toStartWith("Field 0、Field 1、");
    expect(lines[1]?.value).toEndWith("、Field 199、Bcc");
    expect(lines[1]?.folded?.note).toMatch(/^共 \d+ 字，还有 \d+ 字没显示$/);
    // A Bcc that is nobody is not said where there is no room, and the rest comes last.
    expect(
      approvalAmounts({
        toolRef: "mail/send_email",
        args: { ...many, body: "Hi.", to: "a@b.cn", bcc: null },
      }),
    ).toBe(
      "To 6 字、Body 3 字、Field 0 为空、Field 1 为空、Field 2 为空、Field 3 为空等 202 项",
    );
  });

  test("a surface with no room for the content names what it leaves out", () => {
    const amounts = (args: unknown, toolRef = "mail/send_email") =>
      approvalAmounts({ toolRef, args });
    expect(amounts({ to: people(25), subject: "Q3", urgent: true })).toBe(
      "To 25 人、Subject 2 字、Urgent",
    );
    expect(amounts({ command: "x".repeat(2240) }, "computer_run_command")).toBe(
      "命令 2240 字",
    );
    expect(
      amounts(Object.fromEntries("abcdefgh".split("").map((k) => [k, 1]))),
    ).toBe("A、B、C、D、E、F等 8 项");
    // Who it goes to comes first, in the order a database keeps these eight (by length), and an empty
    // Bcc is nobody.
    expect(
      amounts({
        cc: people(1),
        bcc: [],
        body: "Hi.",
        is_html: false,
        subject: "Q3",
        user_id: "me",
        recipient_email: "a@b.cn",
        extra_recipients: people(24),
      }),
    ).toBe(
      "Cc 1 人、Recipient email 6 字、Extra recipients 24 人、Body 3 字、Is html、Subject 2 字等 7 项",
    );
    expect(amounts({ text: "Hi.", channel: "C1", bcc: "" })).toBe(
      "Channel 2 字、Text 3 字",
    );
    // Any other list that is empty is named: an update with no members takes everybody out.
    expect(amounts({ members: [] })).toBe("Members 0 项");
    // A page's handles are not content, and a click has none.
    expect(
      amounts({ ref: "e4", snapshotId: 7 }, "computer_click"),
    ).toBeUndefined();
    expect(amounts({})).toBeUndefined();
  });
});

describe("an approval's phrase never shows an internal name", () => {
  // The check's own name, as the server stores it.
  const shareRef = ["xiongbao", "share_private_information"].join("/");
  const internal = /xiongbao\/|acp\//i;

  test("an external employee's request says its kind in Chinese", () => {
    const cases: [string, string][] = [
      ["execute", "运行命令"],
      ["edit", "改文件"],
      ["delete", "删除文件"],
      ["fetch", "联网下载"],
      ["read", "读文件"],
      ["switch_mode", "切换工作模式"],
      ["other", "执行一个操作"],
      ["reticulate_splines", "执行一个操作"],
    ];
    for (const [kind, phrase] of cases) {
      const said = approvalPhrase({
        toolRef: `acp/${kind}`,
        scope: "push+runCommand:git push origin main",
      });
      expect(said).toBe(phrase);
      expect(said).not.toMatch(internal);
    }
  });

  test("the share check says where the answer would go, in plain words", () => {
    const cases: [unknown, string][] = [
      [{ kind: "group", id: "g-1" }, "把回答发到群里（可能含私人信息）"],
      [{ kind: "channel", id: "c-1" }, "把回答发到频道里（可能含私人信息）"],
      [
        { kind: "slack_channel", id: "C1" },
        "把回答发到频道里（可能含私人信息）",
      ],
      [{ kind: "handoff", id: "h-1" }, "把回答转给别人（可能含私人信息）"],
      [{ kind: "external", id: "x" }, "把回答发给别人（可能含私人信息）"],
      [undefined, "把回答发给别人（可能含私人信息）"],
    ];
    for (const [target, phrase] of cases) {
      const said = approvalPhrase({
        toolRef: shareRef,
        scope: "group:g-1:members:abc",
        target,
      });
      expect(said).toBe(phrase);
      expect(said).not.toMatch(internal);
      expect(said).not.toContain("group:g-1");
    }
    // Known by its effect too, whatever its name.
    expect(
      approvalPhrase({
        toolRef: "share",
        scope: "group:g-1",
        effect: "share_private",
        target: { kind: "group" },
      }),
    ).toBe("把回答发到群里（可能含私人信息）");
  });
});

describe("an action on one of the person's own computers says which one", () => {
  const computer = "「办公室」";
  test("in its title, and over its place in a list", () => {
    const cases: [Parameters<typeof approvalPhrase>[0], string, string][] = [
      [
        { toolRef: "computer_run_command", scope: "workspace" },
        "在 你的电脑「办公室」 上执行命令",
        "你的电脑「办公室」",
      ],
      [
        { toolRef: "computer_desktop_launch", scope: "desktop" },
        "在 你的电脑「办公室」 上启动程序",
        "你的电脑「办公室」",
      ],
      [
        { toolRef: "computer_click", scope: "example.com" },
        "在 example.com 上点击（电脑「办公室」）",
        "example.com（电脑「办公室」）",
      ],
      [
        {
          toolRef: "computer_write_file",
          scope: "share",
          target: { filePath: "share/todo.txt" },
        },
        "保存文件 share/todo.txt（电脑「办公室」）",
        "share/todo.txt（电脑「办公室」）",
      ],
    ];
    for (const [action, phrase, place] of cases) {
      expect(approvalPhrase({ ...action, computer })).toBe(phrase);
      // As a chat app reads it, off the saved request.
      expect(approvalPhrase({ ...action, display: { computer } })).toBe(phrase);
      expect(approvalWords({ ...action, computer }).place).toBe(place);
      expect(approvalPhrase(action)).not.toContain("办公室");
    }
  });

  test("two of the same name are told apart by their numbers", () => {
    const list = [
      { deviceId: "pc-4f9a21", name: "办公室" },
      { deviceId: "pc-00c4d2", name: "办公室" },
      { deviceId: "pc-7777aa", name: "家里" },
    ];
    expect(computerCalled("pc-4f9a21", list)).toBe("「办公室」（尾号 4f9a21）");
    expect(computerCalled("pc-7777aa", list)).toBe("「家里」");
    expect(computerCalled("pc-gone", list)).toBeUndefined();
    // One line, and short: it goes into the sentence of a WeChat or Feishu card.
    const long = (deviceId: string, end: string) => ({
      deviceId,
      name: `财务\n  部 ${"很长的名字".repeat(20)}${end}`,
    });
    const shown = computerCalled("pc-1", [long("pc-1", "一")]) ?? "";
    expect(shown).toStartWith("「财务 部 很长的名字");
    expect(shown).toEndWith("…」");
    expect([...shown].length).toBeLessThanOrEqual(32);
    // Two names that are cut to the same one are told apart like namesakes.
    expect(
      computerCalled("pc-4f9a21", [
        long("pc-4f9a21", "一"),
        long("pc-2", "二"),
      ]),
    ).toEndWith("…」（尾号 4f9a21）");
  });
});
