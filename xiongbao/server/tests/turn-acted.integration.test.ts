/**
 * 一轮里有没有做成过可能改动了什么的事（`tasks/acted.ts`）：看板据此分「没做完」和「请本人看」。接进来的应用按列出来时
 * 登记的说，说不准的都算做过。真的：数据库。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { Glob } from "bun";
import { eq } from "drizzle-orm";
import { DEFERRED_TOOLS, TOOL_BRIEFS } from "../src/agents/prompt-slim";
import { DESKTOP_WRITE_TOOLS } from "../src/approvals/desktop-policy";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema";
import { mcpServers, mcpTools } from "../src/db/schema/plugins";
import { toolNameFor } from "../src/plugins/store-helpers";
import {
  changesNothing,
  type GotTo,
  gotTo,
  mayHaveActed,
} from "../src/tasks/acted";
import { askedBeforeWait, toolsAsked } from "../src/tasks/delivery-stream";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const owner = `acted-${randomUUID()}`;
const server = `own-${randomUUID()}`;
const LONG = "find_every_message_that_mentions_a_customer_by_name";
const app = (tool: string) => toolNameFor(`${server}/${tool}`);

beforeAll(async () => {
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` }),
  );
  await runAsTenant(owner, async () => {
    await database.insert(mcpServers).values({
      id: server,
      title: "邮箱",
      vendor: "example",
      url: "https://mail.example.test/mcp",
      provenance: "custom",
    } as typeof mcpServers.$inferInsert);
    await database.insert(mcpTools).values([
      { serverId: server, name: "search", effect: "read" },
      { serverId: server, name: LONG, effect: "read" },
      { serverId: server, name: "send", effect: "write" },
      { serverId: server, name: "unlabelled" },
    ]);
  });
});

afterAll(async () => {
  await runAsTenant(owner, () =>
    database.delete(mcpServers).where(eq(mcpServers.id, server)),
  );
  await asPlatform(() => database.delete(users).where(eq(users.id, owner)));
  await database.$client.end({ timeout: 5 });
});

const called = (toolCallName: string, content = "ok"): BaseEvent[] => {
  const toolCallId = randomUUID();
  return [
    { type: EventType.TOOL_CALL_START, toolCallId, toolCallName },
    { type: EventType.TOOL_CALL_END, toolCallId },
    { type: EventType.TOOL_CALL_RESULT, toolCallId, content, messageId: "m" },
  ] as BaseEvent[];
};

test.each([
  ["只说了话", [], false],
  [
    "只看不改、只找本人的",
    [
      "computer_snapshot",
      "computer_screenshot",
      "computer_request_help",
      "ask_person",
      "host_read_file",
      "host_list_files",
      "web_fetch",
      "acp/read",
      "mcp__routines__list_triggers",
      app("search"),
    ].flatMap((name) => called(name)),
    false,
  ],
  [
    "只更新了计划、记了记忆、找了工具、爬了公开网页",
    [
      "update_plan",
      "accept_task",
      "save_observed_memory",
      "search_tools",
      "web_crawl",
    ].flatMap((name) => called(name)),
    false,
  ],
  ["下载了文件", called("computer_download_file"), true],
  ["应用的动作，名字长得要截短", called(app(LONG)), false],
  ["点了网页", called("computer_click"), true],
  ["在电脑上写了文件", called("host_write_file"), true],
  ["应用自己说会改东西", called(app("send")), true],
  ["应用没说会不会改", called(app("unlabelled")), true],
  ["列表里没有的动作", called(app("gone")), true],
  ["不认识的工具", called("mail_send"), true],
  ["看过以后又改了", [...called(app("search")), ...called(app("send"))], true],
  [
    "要改的没做成",
    called(app("send"), JSON.stringify({ ok: false, error: "没发出去" })),
    false,
  ],
  [
    "没配好、没生成出来、应用不认这个账号",
    [
      ...called("generate_image", "没有生成：这个部署还没有配置生成图片的服务"),
      ...called("generate_image", "图片没有生成出来：HTTP 500"),
      ...called("generate_video", "视频没有生成出来：prompt was blocked"),
      ...called(
        app("send"),
        "The vendor reported an error: The vendor rejected this credential (401).",
      ),
    ],
    false,
  ],
  [
    "接了活，交付被挡回",
    [
      ...called("accept_task"),
      ...called(
        "deliver_task",
        JSON.stringify({ bounced: true, reason: "缺文件", note: "没交上" }),
      ),
    ],
    false,
  ],
  [
    "应用调到一半断了，做没做说不准",
    called(app("send"), "That tool could not be called: Request timed out"),
    true,
  ],
  [
    "发出去了，没等到确认",
    called(
      "computer_click",
      JSON.stringify({ ok: false, error: "超时", outcomeUnknown: true }),
    ),
    true,
  ],
] as [string, BaseEvent[], boolean][])("%s", async (_name, events, acted) => {
  expect(await runAsTenant(owner, () => mayHaveActed(database, events))).toBe(
    acted,
  );
});

test.each([
  ["一个工具都没叫", [], "same again"],
  [
    "只看过、更新过计划",
    [...called("computer_snapshot"), ...called("update_plan")],
    "same again",
  ],
  [
    "问了本人一句",
    [...called("computer_snapshot"), ...called("ask_person")],
    "not begun",
  ],
  ["接下了活", called("accept_task"), "not begun"],
  [
    "要改的，开头写明被拒了",
    called("mail_send", "Refused. 没有这个权限"),
    "same again",
  ],
  ["点了网页", called("computer_click"), "unclear"],
  ["要改的没做成，说不准", called("mail_send", '{"ok":false}'), "unclear"],
  ["叫了还没等到答复", called("mail_send").slice(0, 2), "unclear"],
  [
    "问过以后又改了",
    [...called("ask_person"), ...called(app("send"))],
    "unclear",
  ],
  ["不认识的工具", called("made_up"), "unclear"],
] as [string, BaseEvent[], GotTo][])(
  "出错停下以前，%s",
  async (_name, events, then) => {
    expect(
      await runAsTenant(owner, () => gotTo(database, toolsAsked(events))),
    ).toBe(then);
  },
);

/** 请本人来以前的对话：`人`是一句交代或回答，别的是员工叫过的工具，冒号后面是它的答复。 */
const talked = (...turns: string[]): Message[] =>
  turns.flatMap((turn, at): Message[] => {
    if (turn === "人")
      return [{ id: `${at}`, role: "user", content: "说的话" }];
    const [name = "", content = "ok"] = turn.split(":");
    return [
      {
        id: `${at}`,
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: `call-${at}`,
            type: "function",
            function: { name, arguments: "{}" },
          },
        ],
      },
      { id: `${at}-r`, role: "tool", toolCallId: `call-${at}`, content },
    ];
  });

test.each([
  ["只看过", ["人", "computer_snapshot"], false],
  ["发过邮件", ["人", "mail_send", "computer_snapshot"], true],
  ["上一件活发过，这一件没有", ["人", "mail_send", "人", "look"], false],
  [
    "发过以后问了他一句，他答了：还是同一件活",
    ["人", "mail_send", `ask_person:${PUT_TO}本人`, "人", "look"],
    true,
  ],
  [
    "再往前那一件发过，问答只连着这一件",
    ["人", "mail_send", "人", `ask_person:${PUT_TO}本人`, "人", "look"],
    false,
  ],
])("请本人来以前动过手没有：%s", (_name, turns, sent) => {
  expect(
    askedBeforeWait(talked(...turns)).some(({ name }) => name === "mail_send"),
  ).toBe(sent);
});

test("查不到工具会不会改东西的，按可能动过手算", async () => {
  const broken = {
    select: () => {
      throw new Error("连不上");
    },
  } as unknown as typeof database;
  expect(await gotTo(broken, [{ name: app("search") }])).toBe("unclear");
});

/** 做成了就算可能改动了什么的，说不准的也在这里。 */
const ACTS = new Set([
  "cancel_follow_up",
  "check_video",
  "complete_goal",
  "computer_app_call",
  "computer_app_enable",
  "computer_click",
  "computer_desktop_click",
  "computer_desktop_click_at",
  "computer_desktop_clipboard_write",
  "computer_desktop_drag",
  "computer_desktop_focus",
  "computer_desktop_key",
  "computer_desktop_launch",
  "computer_desktop_scroll",
  "computer_desktop_type",
  "computer_edit_file",
  "computer_key",
  "computer_run_command",
  "computer_type",
  "computer_write_file",
  "create_goal",
  "create_trigger",
  "delete_trigger",
  "deliver_task",
  "generate_image",
  "generate_video",
  "git_branch",
  "git_commit",
  "host_run_command",
  "host_write_file",
  "message_bot",
  "open_pull_request",
  "pause_goal",
  "pause_trigger",
  "plan_project_wiki",
  "post_to_group",
  "render_chart",
  "resume_goal",
  "resume_trigger",
  "run_goal",
  "run_subagent",
  "schedule_follow_up",
  "update_goal",
  "write_project_wiki_page",
]);

/**
 * 长得像工具、用不着归类的：把一句话读成规则时要模型填的表、语音通话自己的工具、批准卡上的名字，和后台看一看时的三个
 * （那种运行没有卡，也不找本人到电脑前）。
 */
const NOT_SORTED =
  /_reading$|^(?:ask_agent|computer_desktop_session|suggest_next_step|clear_next_step|form_memory)$/;

test("自带的每个工具都归了类：做成了算不算做了事", async () => {
  const names = new Set([
    ...Object.keys(DEFERRED_TOOLS),
    ...Object.keys(TOOL_BRIEFS),
    ...DESKTOP_WRITE_TOOLS,
  ]);
  const root = join(import.meta.dir, "../..");
  for (const dir of ["server/src", "toolkit/src", "shared"])
    for (const file of new Glob("**/*.ts").scanSync(join(root, dir))) {
      // 接进来的应用、招聘和例行任务两个自带应用，按应用目录和列出来时登记的算。
      if (/\.test\.ts$|^db\/|^plugins\/|node_modules/.test(file)) continue;
      const source = await Bun.file(join(root, dir, file)).text();
      for (const [, named, constant, made] of source.matchAll(
        /\bname: "([a-z]+(?:_[a-z]+)+)",\s(?=[\s\S]{0,900}?\b(?:description|parameters|inputSchema)\b)|\bconst \w*TOOL\w*(?:: \w+)? =\s+"([a-z]+(?:_[a-z]+)+)"|\btool\(\s*"([a-z]+(?:_[a-z]+)+)"/g,
      ))
        names.add((named ?? constant ?? made) as string);
    }
  const unsorted = [...names].filter(
    (name) =>
      !NOT_SORTED.test(name) && !ACTS.has(name) && !changesNothing(name),
  );
  // 新加的工具：只看、只问本人、只记自己进度的写进 `tasks/acted.ts`，其余写进上面的 ACTS。
  expect(unsorted).toEqual([]);
  expect([...ACTS].filter(changesNothing)).toEqual([]);
  // 找法本身没坏。
  expect(names.size).toBeGreaterThan(80);
});
