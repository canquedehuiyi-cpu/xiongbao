import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NextSteps } from "@xiongbao/shared/next-steps";
import { GroupChat, groupTurnEnding } from "@/components/channels/group-chat";
import { addressedNextSteps } from "@/lib/channels/next-step-ending";
import { type GroupMessage, groupKeys } from "@/lib/groups";
import { settleReactWork } from "./settle-react-work";

/**
 * 下一步提示在群聊里的接法（Task 6）：群聊没有 AG-UI 运行，一轮算完是「全员停下」——没有员工的回复还在跑或
 * 排着。本标签页看着这一轮跑完才发一次 `POST next-steps`，带上这一轮怎么结束的：有一条回复出错是「出错」，
 * 有员工跑满步数是「步数用完」，否则是「做完」。开关关着、有问题挂着都不发；打开一个早已跑完的群只读 `GET`
 * 的缓存，且只认为群里最后一行写的那份。
 *
 * 群、员工、收件箱、偏好和下一步提示都在 HTTP 边界上造；GroupChat 和路由是真的。
 */

const CHANNEL = "group-1";
const ADA = "agent-ada";
const GRACE = "agent-grace";
const SUGGESTIONS: [string, string, string] = [
  "检查一遍结果",
  "把结果整理成文件给我",
  "接下来还能做什么",
];

function person(id: string, text = "把三家竞品的报告写完"): GroupMessage {
  return {
    id,
    channelId: CHANNEL,
    ownerUserId: "me",
    agentId: null,
    text,
    status: "completed",
    createdAt: new Date().toISOString(),
  };
}

function reply(
  id: string,
  agentId: string,
  overrides: Partial<GroupMessage> = {},
): GroupMessage {
  return {
    id,
    channelId: CHANNEL,
    ownerUserId: "me",
    agentId,
    text: "写完了。",
    status: "completed",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const steps = (messageId: string): NextSteps => ({
  messageId,
  suggestions: SUGGESTIONS,
  source: "model",
});

let messages: GroupMessage[] = [];
let posts: unknown[] = [];
let gets = 0;
let cached: NextSteps | null = null;
let preferences: Record<string, unknown> = {};
let questions: unknown[] = [];
/** What a message sent from this tab does to the group (`POST /api/groups/:id`). */
let onSend: ((body: { text: string; agentId: string | null }) => void) | null =
  null;
let groupReads = 0;
let client: QueryClient;
let originalFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    if (url.pathname === "/api/me")
      return Response.json({
        user: { id: "me", role: "user", email: "me@example.test" },
      });
    if (url.pathname === "/api/settings/preferences")
      return Response.json({ preferences });
    if (url.pathname === "/api/agents")
      return Response.json({
        agents: [
          { id: ADA, name: "Ada", avatarSeed: ADA },
          { id: GRACE, name: "Grace", avatarSeed: GRACE },
        ],
      });
    if (url.pathname === `/api/channels/${CHANNEL}/next-steps`) {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({
          nextSteps: steps(messages.at(-1)?.id ?? ""),
        });
      }
      gets++;
      return Response.json({ nextSteps: cached });
    }
    if (url.pathname === `/api/groups/${CHANNEL}` && init?.method === "POST") {
      onSend?.(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (url.pathname === `/api/groups/${CHANNEL}`) groupReads++;
    if (url.pathname === `/api/groups/${CHANNEL}`)
      return Response.json({
        bots: [
          { id: ADA, name: "Ada" },
          { id: GRACE, name: "Grace" },
        ],
        people: [
          { userId: "me", email: "me@example.test", name: null, creator: true },
        ],
        messages,
      });
    if (url.pathname === "/api/approvals")
      return Response.json({
        enabled: true,
        requests: [],
        rules: [],
        teamRules: [],
        questions,
      });
    if (url.pathname === "/api/bots/attention")
      return Response.json({ lastPingId: null, bots: [] });
    return Response.json({ error: "not served" }, { status: 404 });
  }) as typeof fetch;
});
beforeEach(() => {
  messages = [];
  posts = [];
  gets = 0;
  cached = null;
  preferences = { messageListEmphasis: "thread", nextStepSuggestions: true };
  questions = [];
  onSend = null;
  groupReads = 0;
});
afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

function conversation() {
  client = new QueryClient();
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <GroupChat channelId={CHANNEL} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

type View = ReturnType<typeof render>;

/** The group as the server has it now: read it again, the way the poll would. */
async function moved(next: GroupMessage[]) {
  messages = next;
  await act(async () => {
    await client.invalidateQueries({ queryKey: groupKeys.detail(CHANNEL) });
  });
}

/** Long enough for anything the turn's end would have asked for. */
const settle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 300)));

const chip = (view: View, name: string) => view.queryByRole("button", { name });

/** A turn this tab watches: both employees running, then each stops. */
async function watchedTurn(last: GroupMessage[]) {
  messages = [
    person("p1"),
    reply("r1", ADA, { text: "", status: "running" }),
    reply("r2", GRACE, { text: "", status: "queued" }),
  ];
  const view = conversation();
  await view.findAllByText("思考中");
  await moved([
    person("p1"),
    reply("r1", ADA),
    reply("r2", GRACE, { text: "", status: "running" }),
  ]);
  await settle();
  // 一位停下、另一位还在跑：这一轮还没完。
  expect(posts).toHaveLength(0);
  await moved(last);
  return view;
}

test("the turn's ending: an error first, then a step limit, else done", () => {
  expect(groupTurnEnding([person("p1"), reply("r1", ADA)])).toBe("done");
  expect(
    groupTurnEnding([
      person("p1"),
      reply("r1", ADA, { status: "failed" }),
      reply("r2", GRACE, { stepLimit: { steps: 80 } }),
    ]),
  ).toBe("error");
  expect(
    groupTurnEnding([
      person("p1"),
      reply("r1", ADA, { stepLimit: { steps: 80 } }),
      reply("r2", GRACE),
    ]),
  ).toBe("limit");
  // 上一轮的错不算这一轮的。
  expect(
    groupTurnEnding([
      person("p0"),
      reply("r0", ADA, { status: "failed" }),
      person("p1"),
      reply("r1", ADA),
    ]),
  ).toBe("done");
  // 还没完的一轮（有人在跑、在排、在等），或者最后一行是人的话：没有结束方式。
  for (const status of ["running", "queued", "waiting"] as const)
    expect(
      groupTurnEnding([
        person("p1"),
        reply("r1", ADA),
        reply("r2", GRACE, { status }),
      ]),
    ).toBeNull();
  expect(groupTurnEnding([person("p1"), reply("r1", ADA), person("p2")])).toBe(
    null,
  );
  expect(groupTurnEnding([])).toBeNull();
});

test("two employees stopping one after the other ask once, when the last one stops", async () => {
  const view = await watchedTurn([
    person("p1"),
    reply("r1", ADA),
    reply("r2", GRACE),
  ]);
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toEqual({ ending: "done" });
  // 第一句是输入框里的灰字，其余两句是上方的按钮。
  expect(
    await view.findByText(SUGGESTIONS[0], undefined, { timeout: 5000 }),
  ).toBeTruthy();
  expect(chip(view, SUGGESTIONS[1])).not.toBeNull();
  expect(chip(view, SUGGESTIONS[2])).not.toBeNull();
  await settle();
  expect(posts).toHaveLength(1);

  // 点按钮只填字，不发送；输入框有字了，灰字和按钮都收起。
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.click(chip(view, SUGGESTIONS[1]) as HTMLElement);
  await waitFor(() =>
    expect(view.getByRole("textbox", { name: "消息" }).textContent).toBe(
      SUGGESTIONS[1],
    ),
  );
  await waitFor(() => expect(chip(view, SUGGESTIONS[2])).toBeNull());
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
}, 15_000);

test("a reply that failed asks for the error ending", async () => {
  await watchedTurn([
    person("p1"),
    reply("r1", ADA, { text: "", status: "failed" }),
    reply("r2", GRACE),
  ]);
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toEqual({ ending: "error" });
}, 15_000);

test("with the setting off nothing is asked for and nothing is offered", async () => {
  preferences = { messageListEmphasis: "thread", nextStepSuggestions: false };
  const view = await watchedTurn([
    person("p1"),
    reply("r1", ADA),
    reply("r2", GRACE),
  ]);
  await settle();
  expect(posts).toHaveLength(0);
  expect(gets).toBe(0);
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a question waiting in this group holds the next steps back", async () => {
  questions = [
    {
      id: "q-1",
      botId: GRACE,
      conversationBotId: GRACE,
      threadId: "grace-group-thread",
      channelId: CHANNEL,
      question: "报告要中文还是英文？",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  const view = await watchedTurn([
    person("p1"),
    reply("r1", ADA),
    reply("r2", GRACE, { text: "报告要中文还是英文？" }),
  ]);
  expect(
    await view.findByText("报告要中文还是英文？", { selector: "*" }),
  ).toBeTruthy();
  await settle();
  expect(posts).toHaveLength(0);
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a reply waiting on its owner asks once it has gone out, not before", async () => {
  await watchedTurn([
    person("p1"),
    reply("r1", ADA),
    reply("r2", GRACE, { text: "", status: "waiting", waitKind: "share" }),
  ]);
  await settle();
  expect(posts).toHaveLength(0);
  await moved([person("p1"), reply("r1", ADA), reply("r2", GRACE)]);
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toEqual({ ending: "done" });
  await settle();
  expect(posts).toHaveLength(1);
}, 15_000);

test("opening a group that already finished only reads what was left for its last line", async () => {
  messages = [person("p1"), reply("r1", ADA), reply("r2", GRACE)];
  cached = steps("r2");
  const view = conversation();
  expect(
    await view.findByText(SUGGESTIONS[0], undefined, { timeout: 5000 }),
  ).toBeTruthy();
  expect(chip(view, SUGGESTIONS[1])).not.toBeNull();
  await settle();
  expect(posts).toHaveLength(0);
}, 15_000);

test("next steps written for an earlier line are not offered", async () => {
  messages = [
    person("p1"),
    reply("r1", ADA),
    person("p2", "再查一家"),
    reply("r2", GRACE),
  ];
  cached = steps("r1");
  const view = conversation();
  await view.findByText("再查一家");
  await waitFor(() => expect(gets).toBe(1));
  await settle();
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
  expect(posts).toHaveLength(0);
}, 15_000);

test("a turn sent from here that fails before any read sees it running still asks once", async () => {
  // 上一轮跑满了步数；按「继续」发出去，这一轮在第一次重读之前就出错收尾了，员工在跑的样子一次也没读到。
  messages = [person("p0"), reply("r0", ADA, { stepLimit: { steps: 80 } })];
  onSend = (body) => {
    messages = [
      ...messages,
      person("p1", body.text),
      reply("r1", ADA, { text: "", status: "failed" }),
    ];
  };
  const view = conversation();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  const again = await view.findByRole(
    "button",
    { name: "继续" },
    { timeout: 5000 },
  );
  await settle();
  expect(posts).toHaveLength(0);

  await user.click(again);
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toEqual({ ending: "error" });

  // 之后的轮询读到的还是这个收尾的样子：不再要。
  const reads = groupReads;
  await moved(messages);
  await moved(messages);
  expect(groupReads).toBeGreaterThan(reads);
  await settle();
  expect(posts).toHaveLength(1);
}, 15_000);

test("a polling read of the same finished turn does not ask again", async () => {
  await watchedTurn([person("p1"), reply("r1", ADA), reply("r2", GRACE)]);
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  for (let read = 0; read < 3; read++) await moved([...messages]);
  await settle();
  expect(posts).toHaveLength(1);
}, 15_000);

test("cached next steps stay hidden while a turn runs or a reply waits", async () => {
  // 缓存里有为 r2 写的一份；r2 还在跑，或者停在等主人确认：都不出。
  for (const status of ["running", "waiting"] as const) {
    messages = [
      person("p1"),
      reply("r1", ADA),
      reply("r2", GRACE, {
        text: "",
        status,
        ...(status === "waiting" ? { waitKind: "share" as const } : {}),
      }),
    ];
    cached = steps("r2");
    const view = conversation();
    await waitFor(() => expect(gets).toBeGreaterThan(0), { timeout: 5000 });
    await settle();
    expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
    expect(chip(view, SUGGESTIONS[1])).toBeNull();
    cleanup();
    gets = 0;
  }
  expect(posts).toHaveLength(0);
}, 15_000);

test("next steps after one employee's turn are addressed to it; after several, to no one", () => {
  const names = new Map([
    [ADA, "Ada"],
    [GRACE, "Grace"],
  ]);
  const one = [person("p1"), reply("r1", ADA)];
  expect(addressedNextSteps(SUGGESTIONS, one, names)).toEqual([
    "@Ada 检查一遍结果",
    "@Ada 把结果整理成文件给我",
    "@Ada 接下来还能做什么",
  ]);
  // 两位都回过：原样，由全员接。
  expect(
    addressedNextSteps(SUGGESTIONS, [...one, reply("r2", GRACE)], names),
  ).toEqual([...SUGGESTIONS]);
  // 只看最后一条人说的话之后：上一轮 Grace 说过不算。
  expect(
    addressedNextSteps(
      SUGGESTIONS,
      [person("p0"), reply("r0", GRACE), ...one],
      names,
    )[0],
  ).toBe("@Ada 检查一遍结果");
  // 名字查不到、还没有员工回话、句子已经点了名：都不加。
  expect(addressedNextSteps(SUGGESTIONS, one, new Map())).toEqual([
    ...SUGGESTIONS,
  ]);
  expect(addressedNextSteps(SUGGESTIONS, [person("p1")], names)).toEqual([
    ...SUGGESTIONS,
  ]);
  expect(addressedNextSteps(["@Grace 你来看看"], one, names)).toEqual([
    "@Grace 你来看看",
  ]);
});

test("a step limit hit by one employee offers 继续 to that employee only, and sends it that way", async () => {
  messages = [person("p1"), reply("r1", ADA, { stepLimit: { steps: 80 } })];
  cached = {
    messageId: "r1",
    suggestions: ["继续", "先说说做到哪了", "换个思路试试"],
    source: "fallback",
  };
  let sent: { text: string; agentId: string | null } | null = null;
  onSend = (body) => {
    sent = body;
  };
  const view = conversation();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  const second = await view.findByRole(
    "button",
    { name: "@Ada 先说说做到哪了" },
    { timeout: 5000 },
  );
  expect(chip(view, "@Ada 换个思路试试")).not.toBeNull();
  expect(chip(view, "先说说做到哪了")).toBeNull();

  await user.click(second);
  const box = view.getByRole("textbox", { name: "消息" });
  await waitFor(() => expect(box.textContent).toBe("@Ada 先说说做到哪了"));
  await user.click(box);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(sent).not.toBeNull(), { timeout: 5000 });
  expect((sent as unknown as { text: string }).text).toBe(
    "@Ada 先说说做到哪了",
  );
}, 15_000);
