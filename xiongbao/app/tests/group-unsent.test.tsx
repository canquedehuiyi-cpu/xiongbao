import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GroupChat } from "@/components/channels/group-chat";
import { authKeys } from "@/lib/auth/queries";
import { keepUnsent, newUnsent, unsentAt } from "@/lib/channels/unsent";
import type { GroupMessage } from "@/lib/groups";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/** 群组里发出去的话：断在路上不能悄悄没了，也不能让员工做两遍。 */

const CHANNEL = "group-1";
const place = { accountId: "me", channelId: CHANNEL };
const NativeResponse = globalThis.Response;
const CUT = () => new TypeError("Failed to fetch");

type Question = { id: string; botId: string };
let messages: GroupMessage[] = [];
let questions: Question[] = [];
/** 离开浏览器的每一次写，`路径 内容`。 */
let writes: { path: string; body: Record<string, unknown> }[] = [];
/** 每一次写怎么答；抛出就是断在路上。 */
let on: (path: string, body: Record<string, unknown>) => Response;
let taken: (ids: string[]) => string[] = () => [];
let originalFetch: typeof fetch;

const line = (
  id: string,
  agentId: string | null,
  text: string,
): GroupMessage => ({
  id,
  channelId: CHANNEL,
  ownerUserId: "me",
  agentId,
  text,
  status: "completed",
  createdAt: new Date().toISOString(),
});
const accepted = () => NativeResponse.json({ queued: true }, { status: 202 });

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost",
    );
    if (pathname.endsWith("/taken")) {
      const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
      return NativeResponse.json({
        running: false,
        unclear: false,
        gone: [],
        taken: taken(ids),
      });
    }
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push({ path: pathname, body });
      return on(pathname, body);
    }
    if (pathname === "/api/agents") return NativeResponse.json({ agents: [] });
    if (pathname === `/api/groups/${CHANNEL}`)
      return NativeResponse.json({
        bots: [
          { id: "ann", name: "小安" },
          { id: "bo", name: "小波" },
        ],
        people: [],
        messages,
      });
    if (pathname === "/api/approvals")
      return NativeResponse.json({
        enabled: true,
        requests: [],
        rules: [],
        teamRules: [],
        questions: questions.map(({ id, botId }) => ({
          id,
          botId,
          conversationBotId: botId,
          threadId: `${botId}-thread`,
          channelId: CHANNEL,
          question: `问题 ${id}`,
          why: "",
          createdAt: "2026-12-26T00:00:00.000Z",
        })),
      });
    return NativeResponse.json(
      { error: "not in the fixture" },
      { status: 402 },
    );
  }) as typeof fetch;
});
const signIn = (id: string) =>
  queryClient.setQueryData(authKeys.currentUser(), {
    id,
    email: `${id}@example.test`,
    role: "user",
    onboarding: null,
  });
beforeEach(() => {
  queryClient.clear();
  signIn("me");
  localStorage.clear();
  sessionStorage.clear();
  messages = [line("m-1", null, "早")];
  questions = [];
  writes = [];
  on = accepted;
  taken = () => [];
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  await GlobalRegistrator.unregister();
});

const open = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <GroupChat channelId={CHANNEL} />
    </QueryClientProvider>,
  );
async function say(page: RenderResult, text: string) {
  const user = userEvent.setup({ document });
  await user.type(await page.findByRole("textbox", { name: "消息" }), text);
  await user.click(page.getByRole("button", { name: "发送消息" }));
}
const box = (page: RenderResult) =>
  page.getByRole("textbox", { name: "消息" }).textContent;
const row = (page: RenderResult) =>
  page.container
    .querySelector("[aria-label^='移除排队消息']")
    ?.closest("[data-slot='message']")?.textContent ?? null;

test("没送到：留在对话末尾，写着未发送；按一次用原来的编号发一次，成了就收起", async () => {
  on = () => {
    throw CUT();
  };
  const page = open();
  await say(page, "都报一下进度");
  await page.findByRole("button", { name: /重试发送/ });
  expect(row(page)).toContain("都报一下进度");
  expect(row(page)).toContain("未发送");
  expect(box(page)).toBe("");
  // 说一遍就够了，输入框上方不再另写一行看不懂的错误。
  expect(page.queryByText(/Failed to fetch/)).toBeNull();
  await settleReactWork();
  expect(writes).toHaveLength(1);

  on = (_path, body) => {
    messages = [...messages, line(String(body.id), null, String(body.text))];
    return accepted();
  };
  const retry = page.getByRole("button", { name: /重试发送/ });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(row(page)).toBeNull());
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  await waitFor(() =>
    expect(page.getAllByText("都报一下进度")).toHaveLength(1),
  );
});

test("其实送到了、只是没听到回音：不列成没发出去，群里照常看到它", async () => {
  taken = (ids) => ids;
  on = (_path, body) => {
    messages = [...messages, line(String(body.id), null, String(body.text))];
    throw CUT();
  };
  const page = open();
  await say(page, "开始吧");
  await page.findByText("开始吧");
  await waitFor(() => expect(unsentAt(place)).toEqual([]));
  expect(row(page)).toBeNull();
  expect(box(page)).toBe("");
  expect(writes).toHaveLength(1);
});

test("服务器拒绝了：字还在输入框里，不另外留一条", async () => {
  on = () =>
    NativeResponse.json({ error: "这个群组已经解散。" }, { status: 409 });
  const page = open();
  await say(page, "还在吗");
  await page.findByText("这个群组已经解散。");
  await waitFor(() => expect(box(page)).toBe("还在吗"));
  expect(row(page)).toBeNull();
  expect(unsentAt(place)).toEqual([]);
});

test("走开以后才断的：回来时还在", async () => {
  const gate = Promise.withResolvers<Response>();
  on = () => gate.promise as unknown as Response;
  const page = open();
  await say(page, "走开前发的");
  await waitFor(() => expect(writes).toHaveLength(1));
  page.unmount();
  gate.reject(CUT());
  await waitFor(() => expect(unsentAt(place)).toHaveLength(1));
  const back = open();
  await back.findByRole("button", { name: /重试发送/ });
  expect(row(back)).toContain("走开前发的");
});

test("回答提问时断了：重发仍是回答那个问题，哪怕别的员工后来又问了一个", async () => {
  questions = [{ id: "q-1", botId: "ann" }];
  on = () => {
    throw CUT();
  };
  const page = open();
  await page.findByText("问题 q-1");
  await say(page, "先做市区的");
  await page.findByRole("button", { name: /重试发送/ });
  expect(unsentAt(place)[0]?.sentAs.at(-1)).toBe("person-response:q-1");

  questions = [
    { id: "q-2", botId: "bo" },
    { id: "q-1", botId: "ann" },
  ];
  on = accepted;
  fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
  await waitFor(() => expect(row(page)).toBeNull());
  expect(writes.map(({ path }) => path)).toEqual([
    "/api/approvals/questions/q-1/respond",
    "/api/approvals/questions/q-1/respond",
  ]);
});

test("回答其实收下了、只是没听到回音：字不还回来，也不叫他再说一遍", async () => {
  questions = [{ id: "q-1", botId: "ann" }];
  taken = (ids) => ids;
  on = () => {
    questions = [];
    throw CUT();
  };
  const page = open();
  await page.findByText("问题 q-1");
  await say(page, "先做市区的");
  await waitFor(() => expect(writes).toHaveLength(1));
  await waitFor(() => expect(unsentAt(place)).toEqual([]));
  expect(row(page)).toBeNull();
  expect(box(page)).toBe("");
  expect(page.queryByText(/再试一次/)).toBeNull();
});

test("那个问题已经不在了：当作一句话发到群里，用自己的编号", async () => {
  questions = [{ id: "q-1", botId: "ann" }];
  on = () => {
    throw CUT();
  };
  const page = open();
  await page.findByText("问题 q-1");
  await say(page, "先做市区的");
  await page.findByRole("button", { name: /重试发送/ });

  questions = [];
  on = accepted;
  fireEvent.click(page.getByRole("button", { name: /重试发送/ }));
  await waitFor(() => expect(row(page)).toBeNull());
  expect(writes[1]?.path).toBe(`/api/groups/${CHANNEL}`);
  expect(writes[1]?.body.text).toBe("先做市区的");
  expect(writes[1]?.body.id).not.toContain("person-response:");
});

for (const [how, reply] of [
  [
    "断在路上",
    () => {
      throw CUT();
    },
  ],
  ["答到一半断了", () => new NativeResponse('{"run":{"ru', { status: 201 })],
] as const)
  test(`启动流程时${how}：说不准，请人先去看一眼，不自己再启动一次`, async () => {
    keepUnsent(
      place,
      newUnsent({
        text: "@研发组 做登录页",
        crewTemplateId: "template-1",
        status: "unsent",
        untraceable: "说不准流程开始了没有。",
      }),
    );
    on = reply;
    const page = open();
    fireEvent.click(await page.findByRole("button", { name: /重试发送/ }));
    await page.findByRole("button", { name: /确认重发/ });
    expect(row(page)).toContain("说不准流程开始了没有");
    await settleReactWork();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe(
      "/api/group-pipelines/templates/template-1/runs",
    );
  });

test("换了账号：看不到上一个人没发出去的话；他回来时还在", async () => {
  on = () => {
    throw CUT();
  };
  const mine = open();
  await say(mine, "只给我自己看");
  await mine.findByRole("button", { name: /重试发送/ });
  // 换人是整页重新打开（`SessionWatch`）；这一页画着的时候，它是谁的不会变。
  const reopenedBy = async (id: string) => {
    cleanup();
    signIn(id);
    const page = open();
    await page.findByText("早");
    return page;
  };
  const theirs = await reopenedBy("other");
  expect(row(theirs)).toBeNull();
  expect(theirs.queryByText("只给我自己看")).toBeNull();
  const back = await reopenedBy("me");
  await waitFor(() => expect(row(back)).toContain("只给我自己看"));
});
