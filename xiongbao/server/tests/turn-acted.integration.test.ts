/**
 * 一轮里有没有做成过可能改动了什么的事（`tasks/acted.ts`）：看板据此分「没做完」和「请本人看」。接进来的应用按列出来时
 * 登记的说，说不准的都算做过。真的：数据库。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  DECLINED_BY_PERSON,
  NOT_RUN_WHILE_WAITING,
  notRun,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { NO_ANSWER_CAME } from "@xiongbao/shared/bot-prompt";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { frameFiring } from "@xiongbao/shared/routine-firing";
import {
  INTERRUPTED_NOTICE,
  SEGMENTS_NOTICE,
  timeUpNotice,
} from "@xiongbao/shared/turn-notices";
import { Glob } from "bun";
import { eq } from "drizzle-orm";
import { DEFERRED_TOOLS, TOOL_BRIEFS } from "../src/agents/prompt-slim";
import { wakeUpInstruction } from "../src/agents/wake-up";
import { DESKTOP_WRITE_TOOLS } from "../src/approvals/desktop-policy";
import { questionAnswerId } from "../src/approvals/questions";
import { groupFraming, groupTurnMessage } from "../src/channels/group";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema";
import { mcpServers, mcpTools } from "../src/db/schema/plugins";
import { toolNameFor } from "../src/plugins/store-helpers";
import {
  askedInOtherTurns,
  changesNothing,
  type GotTo,
  gotTo,
  mayHaveActed,
} from "../src/tasks/acted";
import { askedBeforeWait, toolsAsked } from "../src/tasks/delivery-stream";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { COMPACTION_SUMMARY_CONTEXT } from "../src/threads/context-usage";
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

/**
 * 请本人来以前的对话：`人` 是一句交代或回答，`人:` 后面是这句话的编号开头，`人说:` 后面是他的原话；`说` 是员工把话说完了，
 * `说:` 后面是他的原话；别的是员工叫过的工具，冒号后面是它的答复，`没轮到` 是还没有答复。
 */
const talked = (...turns: string[]): Message[] =>
  turns.flatMap((turn, at): Message[] => {
    const [name = "", ...rest] = turn.split(":");
    const content = rest.join(":") || "ok";
    if (name === "人")
      return [
        {
          id: rest.length > 0 ? `${content}:${at}` : `${at}`,
          role: "user",
          content: `第 ${at} 句话`,
        },
      ];
    if (name === "人说") return [{ id: `${at}`, role: "user", content }];
    if (name === "说")
      return [
        {
          id: `${at}`,
          role: "assistant",
          content: rest.length > 0 ? content : "做好了。",
        },
      ];
    const call = {
      id: `${at}`,
      role: "assistant" as const,
      content: "",
      toolCalls: [
        {
          id: `call-${at}`,
          type: "function" as const,
          function: { name, arguments: "{}" },
        },
      ],
    };
    return content === "没轮到"
      ? [call]
      : [
          call,
          { id: `${at}-r`, role: "tool", toolCallId: `call-${at}`, content },
        ];
  });

test.each([
  ["只看过", ["人", "computer_snapshot"], false],
  ["发过邮件", ["人", "mail_send", "computer_snapshot"], true],
  [
    "上一件活发过、也说完了，这一件没有",
    ["人", "mail_send", "说", "人", "look"],
    false,
  ],
  [
    "发过以后没说完就断了，再来一遍：还是同一件活",
    ["人", "mail_send", "人", "look"],
    true,
  ],
  ...[INTERRUPTED_NOTICE, SEGMENTS_NOTICE, timeUpNotice(25)].map(
    (notice): [string, string[], boolean] => [
      `发过以后这一轮停了，写着「${notice.slice(0, 12)}…」，他又说了一句`,
      ["人", "mail_send", `说:${notice}`, "人", "look"],
      true,
    ],
  ),
  ...["继续", "继续。", "请继续", "接着做", "接着发完", "再试一次", "重试"].map(
    (words): [string, string[], boolean] => [
      `发过以后话说到一半就断了，他说「${words}」`,
      [
        "人",
        "mail_send",
        "说:已经发给华东三家了，接着",
        `人说:${words}`,
        "look",
      ],
      true,
    ],
  ),
  [
    "发过以后话说到一半就断了，同样的话再发一遍",
    [
      "人说:把报价发给三家客户",
      "mail_send",
      "说:已经发给华东三家了，接着",
      "人说: 把报价发给三家客户 ",
      "look",
    ],
    true,
  ],
  [
    "说完了又另外交代一件，和更早那一件的话一样",
    [
      "人说:查一下天气",
      "mail_send",
      "说",
      "人说:看看订单",
      "look",
      "说",
      "人说:查一下天气",
      "look",
    ],
    false,
  ],
  [
    "发过以后问了他一句，他答了：还是同一件活",
    ["人", "mail_send", `ask_person:${PUT_TO}本人`, "人", "look"],
    true,
  ],
  [
    "问他的时候又说了一句，也是同一件活",
    ["人", "mail_send", `ask_person:${PUT_TO}本人`, "说", "人", "look"],
    true,
  ],
  ...[
    "可以",
    "好的。",
    "发吧",
    "嗯",
    "用第二版",
    "对，就这样",
    "乙先不发，丙按原价发，抬头写公司名",
  ].map((words): [string, string[], boolean] => [
    `发过一家，话里问他别的发不发，他答「${words}」`,
    [
      "人",
      "mail_send",
      "说:甲已经发了。乙、丙也用这一版发吗？",
      `人说:${words}`,
      "look",
    ],
    true,
  ]),
  [
    "发过一家，说等他定了再发别的",
    [
      "人",
      "mail_send",
      "说:甲已经发了，等你定了用哪一版再发乙、丙。",
      "人",
      "look",
    ],
    true,
  ],
  [
    "发完了，客套一句「需要的话告诉我」：他再说的是新的一件",
    ["人", "mail_send", "说:都发了，别的需要的话告诉我。", "人", "look"],
    false,
  ],
  [
    "先答应一声，接着另外交代一件长的",
    [
      "人",
      "mail_send",
      "说",
      "人说:好的，再帮我看看明天去上海的高铁最早几点",
      "look",
    ],
    false,
  ],
  [
    "每天同一条自动任务：昨天发过、说完了，今天的是新的一件",
    [
      `人说:${frameFiring("把昨天的报表发给老板")}`,
      "mail_send",
      "说:发好了。还要抄送别人吗？",
      `人说:${frameFiring("把昨天的报表发给老板")}`,
      "look",
    ],
    false,
  ],
  [
    "心跳每次的话都一样：上次发过，这次的是新的一件",
    ["人:heartbeat", "mail_send", "说", "人:heartbeat", "look"],
    false,
  ],
  [
    "自动任务发过以后没说完就断了，又来一遍：还是那一件",
    [
      `人说:${frameFiring("把昨天的报表发给老板")}`,
      "mail_send",
      `人说:${frameFiring("把昨天的报表发给老板")}`,
      "look",
    ],
    true,
  ],
  [
    "再往前那一件发过，问答只连着这一件",
    ["人", "mail_send", "说", "人", `ask_person:${PUT_TO}本人`, "人", "look"],
    false,
  ],
  [
    "发过、说完了，后来催办叫起来的",
    ["人", "mail_send", "说", "人:task-nudge", "look"],
    true,
  ],
  [
    "发过、说完了，本人答了早先的一个提问",
    ["人", "mail_send", "说", `人:${questionAnswerId("q")}`, "look"],
    true,
  ],
  [
    "发过、说完了，本人在卡上又回了一句",
    ["人", "mail_send", "说", "人:card-user", "look"],
    true,
  ],
  [
    "和停下来等的那一步同一口气叫的，还没有轮到",
    ["人", "look", "mail_send:没轮到"],
    false,
  ],
])("请本人来以前动过手没有：%s", (_name, turns, sent) => {
  expect(
    askedBeforeWait(talked(...turns)).some(({ name }) => name === "mail_send"),
  ).toBe(sent);
});

const followUp = frameFiring(
  wakeUpInstruction({
    reason: "看看乙回了没有",
    scheduledAt: "2027-01-01T08:00:00.000Z",
  } as Parameters<typeof wakeUpInstruction>[0]),
);
const daily = frameFiring("把昨天的报表发给老板");
/** 群组里的一轮：开头是身份说明，后面拼着群聊记录。 */
const inGroup = (...text: string[]) =>
  `人说:${
    groupTurnMessage(
      "group-user:1",
      [groupFraming("小王", ["小李"], { handoffTool: true }), ...text].join(
        "\n\n",
      ),
      [{ id: "g1", agentId: null, text: "把报价发给三家客户？" }],
    ).content
  }`;

test.each([
  ["员工自己约的跟进", ["说:甲已经发了。", `人说:${followUp}`]],
  [
    "还有一句没答，员工自己约的跟进先到了",
    ["说:甲已经发了。乙用哪一版？", `人说:${followUp}`],
  ],
  ["只回了一个文件", ["说:甲已经发了。", "人说:  "]],
  ["点着名叫它继续", ["说:甲已经发了。", "人说:@小王 继续"]],
  ["英文叫它继续", ["说:甲已经发了。", "人说:go on"]],
  ["在群组里叫它继续", ["说:甲已经发了。", inGroup("@小王 接着发")]],
  [
    "在群组里答它问的",
    ["说:甲已经发了。乙、丙也发吗？", inGroup("可以，发吧")],
  ],
  [
    "在群组里同样的话再说一遍",
    [inGroup("发给三家"), "说:甲已经发了。", inGroup("发给三家")],
  ],
  ["它请他确认，没带问号", ["说:甲已经发了，乙的请你确认。", "人说:2"]],
  ["它要他回一句，没带问号", ["说:甲已经发了。乙的回复我一声。", "人说:行"]],
  ...[
    ...["可以。", "行，发吧", "没问题", "没意见", "就这么办", "那就发", "都发"],
    ...[
      "2",
      "第二个",
      "用第二版",
      "OK",
      "go ahead",
      "looks good",
      "👍",
      "沒問題",
    ],
  ].map((words): [string, string[]] => [
    `没带问号，他短短地答应「${words}」`,
    ["说:甲已经发了，乙、丙打算用这一版。", `人说:${words}`],
  ]),
  ...[
    "说:甲已经发了。乙的邮箱有问题，要不要换成新邮箱再发？",
    "说:甲已经发了。需要的话，我把乙、丙也发了，可以吗？",
    "说:甲已经发了。还有其他两家，现在发吗？",
  ].map((said): [string, string[]] => [
    `像客套、其实在问：「${said.slice(2)}」`,
    [said, "人说:老客户打九五折再发"],
  ]),
] as [string, string[]][])(
  "发过邮件，接着说的还是那件活：%s",
  (_name, turns) => {
    const first = turns[0]?.startsWith("人说:") ? [] : ["人"];
    const [before, ...rest] = turns;
    expect(
      askedBeforeWait(
        talked(
          ...first,
          ...(first.length > 0 ? [] : [before as string]),
          "mail_send",
          ...(first.length > 0 ? turns : rest),
          "look",
        ),
      ).some(({ name }) => name === "mail_send"),
    ).toBe(true);
  },
);

test.each([
  ["老客户打九五折再发", "说:甲已经发了。乙、丙打算用这一版。"],
  ["把剩下两家也发了", "说:甲已经发了，接着"],
  ["查一下明天的天气", "说:都发了。还有什么需要的告诉我。"],
  ["对比一下两家的报价", "说:都发了，有问题随时联系我。"],
])(
  "看不出是不是接着那件活说的「%s」：这件活里不算，整段对话里查得到，不能说什么都没有改动",
  (words, said) => {
    const messages = talked("人", "mail_send", said, `人说:${words}`, "look");
    const sent = (ever?: boolean) =>
      askedBeforeWait(messages, [], ever).some(
        ({ name }) => name === "mail_send",
      );
    expect([sent(), sent(true)]).toEqual([false, true]);
  },
);

test.each(["人:task-nudge", "人:card-user", `人说:${followUp}`])(
  "接着做的是更早的一件，中间隔着别的事：分不清是哪一件，整段都算（%#）",
  (wakes) => {
    expect(
      askedBeforeWait(
        talked("人", "mail_send", "说", "人", "look", "说", wakes, "look"),
      ).some(({ name }) => name === "mail_send"),
    ).toBe(true);
  },
);

test("每天的自动任务，上一次话说到一半就断了：这次还是新的一件，以前发过的查得到", () => {
  const messages = talked(
    `人说:${daily}`,
    "mail_send",
    "说:已经发给老板了，接着",
    `人说:${daily}`,
    "look",
  );
  expect(
    [false, true].map((ever) =>
      askedBeforeWait(messages, [], ever).some(
        ({ name }) => name === "mail_send",
      ),
    ),
  ).toEqual([false, true]);
});

test("前面压缩成了摘要，看不出动过手没有：按可能动过算，直到又新交代了一件", async () => {
  const context = [{ description: COMPACTION_SUMMARY_CONTEXT, value: "摘要" }];
  const far = async (...turns: string[]) =>
    gotTo(database, askedBeforeWait(talked(...turns), context));
  expect(await far("computer_snapshot")).toBe("unclear");
  expect(await far("人", "computer_snapshot")).toBe("unclear");
  expect(await far("说", "人", "computer_snapshot")).not.toBe("unclear");
});

test.each([
  ["本人不批准，再来一遍会再问他一次", DECLINED_BY_PERSON, "not begun"],
  ["一样的还在等他批准", ALREADY_WAITING, "not begun"],
  ["停下时还没开始", CUT_OFF_BEFORE_START, "same again"],
  ["还没轮到", NOT_RUN_WHILE_WAITING, "same again"],
  ["不用再问，撤回了", WITHDRAWN_APPROVALS_OFF, "same again"],
  ["有规则允许了，撤回了", WITHDRAWN_RULE_ALLOWS, "same again"],
  ["没等到答复，说不准", NO_ANSWER_CAME, "unclear"],
  [
    "话接着往下说了，它的答复一直没来，说不准",
    // 网页补上的那一句（`app/src/lib/copilot/repair-history.ts` 的 `UNANSWERED`）。
    notRun(
      "no result came back for this call before the conversation moved on.",
    ),
    "unclear",
  ],
  ["被规则挡下", "Refused. Not allowed here.", "same again"],
] as [string, string, GotTo][])(
  "答复写明没有做的，不算动过手；说不准的算：%s",
  async (_, result, then) => {
    expect(await gotTo(database, [{ name: app("send"), result }])).toBe(then);
  },
);

test("查不到工具会不会改东西的，按可能动过手算", async () => {
  const broken = {
    select: () => {
      throw new Error("连不上");
    },
  } as unknown as typeof database;
  expect(await gotTo(broken, [{ name: app("search") }])).toBe("unclear");
});

test.each([
  ["编号各不相同", 20_000, false],
  ["编号每一轮都从头编起，答的都一样", 10, true],
  ["编号每一轮都从头编起，答的各不一样", 10, false],
  ["编号全都一样，答的各不一样", 1, false],
])(
  "对话里有两万步，%s：一眼就查完，不把整台服务器占住",
  async (_, ids, same) => {
    const calls = Array.from({ length: 20_000 }, (_, step) => ({
      runId: `r${Math.floor(step / 10)}`,
      at: Math.floor(step / 10),
      step,
      id: `call_${step % ids}`,
      content: same ? "登录页" : `第 ${step} 页`,
    }));
    // 每一轮带进来他的一句话，第 1000 轮那一句交代的是手上这件活。
    const said = (at: number) => `u${at}`;
    const answers = [
      calls.flatMap((call) => [
        ...(call.step % 10 === 0
          ? [
              {
                ...call,
                id: null,
                type: EventType.RUN_STARTED,
                brought: [said(call.at)],
                said: [said(call.at)],
              },
            ]
          : []),
        {
          ...call,
          type: EventType.TOOL_CALL_START,
          name: "computer_snapshot",
        },
        { ...call, type: EventType.TOOL_CALL_RESULT },
      ]),
      [],
    ];
    const query = (rows: object[] | undefined): object =>
      Object.assign(
        Promise.resolve(rows),
        Object.fromEntries(
          ["from", "innerJoin", "where", "orderBy", "limit"].map((part) => [
            part,
            () => query(rows),
          ]),
        ),
      );
    const stored = calls.flatMap(({ step, id, content }) => [
      {
        id: `a-${step}`,
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id,
            type: "function",
            function: { name: "computer_snapshot", arguments: "{}" },
          },
        ],
      },
      {
        id: `t-${step}`,
        role: "tool",
        toolCallId: id,
        content,
      },
    ]) as Message[];
    const from = performance.now();
    const asked = await askedInOtherTurns(
      { select: () => query(answers.shift()) } as unknown as typeof database,
      {
        threadId: "t",
        stopped: {
          runId: "r1000",
          toolCallId: "call_0",
          toolName: "computer_snapshot",
        },
        known: [
          { id: said(999), role: "user", content: "看看昨天的订单" },
          { id: "a", role: "assistant", content: "看过了。" },
          { id: said(1000), role: "user", content: "把报价发给客户" },
        ],
        runId: undefined,
        stored: () => stored,
      },
    );
    // 一步一步去整份里找，要几秒到十几秒；这里几十毫秒。
    expect(performance.now() - from).toBeLessThan(2_000);
    expect(asked).toHaveLength(calls.length);
    expect(asked.filter(({ late }) => late)).toHaveLength(10_000);
    expect(asked.every(({ name }) => changesNothing(name))).toBe(true);
  },
  60_000,
);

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
