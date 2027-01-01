import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { Message, RunAgentInput } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  CopilotKitProvider as ChatRuntimeProvider,
  useFrontendTool,
} from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChannelChat } from "@/components/channels/channel-chat";
import { stashFirstMessage } from "@/components/channels/transcript-messages";
import { authKeys } from "@/lib/auth/queries";
import type { AgentChannel } from "@/lib/channels/queries";
import { turnFinishedAway } from "@/lib/channels/turns-finished-away";
import {
  forgetUnsentAt,
  keepUnsent,
  newUnsent,
  unsentAt,
} from "@/lib/channels/unsent";
import * as conversation from "@/lib/copilot/conversation";
import * as voiceCall from "@/lib/voice/use-voice-call";
import { queryClient } from "@/query-client";
import { fillStorage } from "./full-storage";
import { settleReactWork } from "./settle-react-work";

/**
 * 一轮进行到一半网络断了：对话页要分得清「员工收到了，还在做」和「根本没送到」，前一种不能让人再发一遍，
 * 后一种不能当作说过的话画着。
 */

const NativeResponse = globalThis.Response;
const channel: AgentChannel = {
  id: "lost-channel",
  name: "Lost",
  agentIds: ["lost-bot"],
  threadId: "lost-thread",
  active: true,
  lastMessageAt: "2026-12-26T00:00:00.000Z",
};
const opening = {
  id: "opening",
  role: "assistant",
  content: "Stored opening",
} satisfies Message;

let runs: RunAgentInput[] = [];
let stored: Message[] = [];
let answerRun: (input: RunAgentInput) => Response | Promise<Response>;
type Taken = {
  running?: boolean;
  taken?: string[];
  arriving?: string[];
  unclear?: boolean;
} | null;
let taken: (ids: string[]) => Taken | Promise<Taken>;
let stops: string[] = [];
/** 点名交给别的员工的。 */
let dispatches: unknown[] = [];
/** 服务器收下点名交给别人的这一句以前，等的是什么。 */
let beforeDispatched: () => Promise<void>;
/** 员工在等本人回答的、等他批准的。没给就读不到。 */
let inbox: { requests?: unknown[]; questions?: { id: string }[] } | null;
/** 读这段对话：默认马上读到 `stored`。 */
let readStored: () => Response | Promise<Response>;
const asStored = () => NativeResponse.json({ messages: stored });
let originalFetch: typeof fetch;

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const sse = (events: unknown[]) =>
  new NativeResponse(events.map(frame).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const started = ({ threadId, runId }: RunAgentInput) => ({
  type: "RUN_STARTED",
  threadId,
  runId,
});
const finished = (input: RunAgentInput) =>
  sse([started(input), { ...started(input), type: "RUN_FINISHED" }]);
/** 开跑了，说到一半断了。`quietly` 是连接正常关上，其余是浏览器报网络错误。 */
const cutOff = (input: RunAgentInput, quietly = false) =>
  new NativeResponse(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(frame(started(input))));
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (quietly) controller.close();
        else controller.error(new TypeError("network error"));
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

/** 开跑了，一直没完，直到 `cut`：网络断了。 */
function held() {
  let broken: () => void = () => undefined;
  return {
    answer: (input: RunAgentInput) =>
      new NativeResponse(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame(started(input))));
            broken = () => controller.error(new TypeError("network error"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    cut: () => broken(),
  };
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost",
      );
      const { pathname } = url;
      if (pathname === "/api/agents")
        return NativeResponse.json({
          agents: [
            { id: "lost-bot", name: "小王", visibility: "public" },
            { id: "other-bot", name: "小李", visibility: "public" },
          ],
        });
      if (pathname.endsWith("/dispatch")) {
        dispatches.push(JSON.parse(String(init?.body)));
        await beforeDispatched();
        return NativeResponse.json({ taskId: "t", runId: "r", queued: true });
      }
      if (pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      if (pathname === "/api/agents/lost-bot")
        return NativeResponse.json({
          agent: { id: "lost-bot", visibility: "public", canManage: true },
        });
      if (pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (pathname === "/api/plugins/for/lost-bot")
        return NativeResponse.json({ skills: [], tools: [] });
      if (pathname === "/api/components/for-agent/lost-bot")
        return NativeResponse.json({ components: [] });
      if (pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: { "lost-bot": { description: "Fixture", capabilities: {} } },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (pathname.endsWith("/connect"))
        return sse([
          { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
          { type: "MESSAGES_SNAPSHOT", messages: stored },
          { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
        ]);
      if (pathname.endsWith("/run")) {
        const request =
          input instanceof Request ? input : new Request(url, init);
        const body = RunAgentInputSchema.parse(await request.json());
        runs.push(body);
        return await answerRun(body);
      }
      if (pathname.endsWith("/taken")) {
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        const said = await taken(ids);
        if (said === null) throw new TypeError("Failed to fetch");
        return NativeResponse.json({
          running: false,
          taken: [],
          unclear: false,
          gone: [],
          arriving: [],
          ...said,
        });
      }
      if (pathname === "/api/approvals" && inbox)
        return NativeResponse.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [],
          ...inbox,
        });
      if (/\/questions\/[^/]+\/respond$/.test(pathname)) {
        inbox = { ...inbox, questions: [] };
        return NativeResponse.json({ continueHere: true });
      }
      if (/\/stop\/[^/]+$/.test(pathname)) {
        stops.push(pathname);
        return NativeResponse.json({ stopped: true });
      }
      if (/\/threads\/[^/]+\/messages$/.test(pathname))
        return await readStored();
      return NativeResponse.json(
        { error: "not in the fixture" },
        { status: 404 },
      );
    },
    { preconnect() {} },
  );
});

beforeEach(() => {
  runs = [];
  stops = [];
  dispatches = [];
  beforeDispatched = async () => undefined;
  inbox = null;
  readStored = asStored;
  stored = [opening];
  answerRun = finished;
  taken = () => ({});
  sessionStorage.clear();
  localStorage.clear();
  queryClient.clear();
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user-a",
    email: "a@example.test",
    role: "user",
    onboarding: null,
  });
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

function open() {
  return render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <ChannelChat channel={channel} runtimeAgentId="lost-bot" />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
}
async function say(
  page: ReturnType<typeof open>,
  text: string,
  button = "发送消息",
) {
  const user = userEvent.setup({ document });
  await user.type(page.getByRole("textbox", { name: "消息" }), text);
  await user.click(page.getByRole("button", { name: button }));
}
const said = (input: RunAgentInput | undefined) =>
  input?.messages.filter(({ role }) => role === "user").map((m) => m.content);

test("没连上就断了：这句话不在对话里，列成未发送；重发只有一次，不带着旧的那条", async () => {
  answerRun = () => {
    throw new TypeError("Failed to fetch");
  };
  const page = open();
  await page.findByText(opening.content);
  await say(page, "把合同发给法务");

  await page.findByRole("button", { name: /重试发送/ });
  expect(page.getAllByText("把合同发给法务")).toHaveLength(1);
  expect(page.queryByText(/网络断了/)).toBeNull();
  expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe("");

  answerRun = finished;
  (await page.findByRole("button", { name: /重试发送/ })).click();
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(said(runs[1])).toEqual(["把合同发给法务"]);
  await waitFor(() =>
    expect(page.queryByRole("button", { name: /重试发送/ })).toBeNull(),
  );
  expect(page.getAllByText("把合同发给法务")).toHaveLength(1);
});

for (const quietly of [false, true])
  test(`员工收到了、还在做时断了（${quietly ? "连接悄悄关上" : "网络错误"}）：说还在做，不让重发，新打的字排队等它做完`, async () => {
    answerRun = (input) => cutOff(input, quietly);
    let running = true;
    taken = (ids) => ({ running, taken: ids });
    const page = open();
    await page.findByText(opening.content);
    await say(page, "整理 300 个文件");

    await page.findByText(/收到了，还在做/);
    expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
    expect(page.getAllByText("整理 300 个文件")).toHaveLength(1);

    await say(page, "做完告诉我", "排队发送");
    await settleReactWork();
    expect(runs).toHaveLength(1);

    answerRun = finished;
    running = false;
    stored = [
      opening,
      { id: "asked", role: "user", content: "整理 300 个文件" },
      { id: "done", role: "assistant", content: "都整理好了" },
    ];
    await waitFor(() => expect(runs).toHaveLength(2), { timeout: 8_000 });
    expect(said(runs[1])?.at(-1)).toBe("做完告诉我");
    await page.findByText("都整理好了");
    expect(page.queryByText(/还在做/)).toBeNull();
  }, 15_000);

test("刚按发送就断了，服务器说它在路上：不写没送到，也没有重发的按钮；问清楚以后才算收到", async () => {
  answerRun = () => {
    throw new TypeError("Failed to fetch");
  };
  const page = open();
  await page.findByText(opening.content);
  // 第一次问得太早，答了没收到；按下重试时它已经到了。
  await say(page, "把报价发给客户");
  const retry = await page.findByRole("button", { name: /重试发送/ });
  taken = (ids) => ({ running: true, arriving: ids });
  retry.click();
  await waitFor(() =>
    expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull(),
  );
  await settleReactWork();
  expect(runs).toHaveLength(1);
  expect(
    unsentAt({ accountId: "user-a", channelId: channel.id }),
  ).toMatchObject([{ text: "把报价发给客户", status: "checking" }]);
  expect(page.queryByText(/员工没有看到/)).toBeNull();

  taken = (ids) => ({ taken: ids });
  window.dispatchEvent(new Event("online"));
  await waitFor(() =>
    expect(unsentAt({ accountId: "user-a", channelId: channel.id })).toEqual(
      [],
    ),
  );
  expect(runs).toHaveLength(1);
});

test("断线以后员工还在做：有停止按钮，按下就叫服务器停这段对话", async () => {
  answerRun = (input) => cutOff(input);
  let running = true;
  taken = (ids) => ({ running, taken: ids });
  const page = open();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await page.findByText(/收到了，还在做/);

  (await page.findByRole("button", { name: "停止员工" })).click();
  await waitFor(() => expect(stops).toHaveLength(1));
  expect(stops[0]).toEndWith(`/stop/${channel.threadId}`);
  running = false;
  await waitFor(
    () => expect(page.queryByRole("button", { name: "停止员工" })).toBeNull(),
    { timeout: 8_000 },
  );
  expect(runs).toHaveLength(1);
}, 15_000);

for (const begun of ["一句一句说的", "一次给全的", false])
  test(`服务器说这一轮出错了，${begun ? `员工已经开始了（${begun}）：说先看看做到哪了` : "员工什么都没说没做：只说原因"}`, async () => {
    answerRun = (input) =>
      sse([
        started(input),
        // 自己接进来的员工，有的只在最后给一份完整的对话。没说话的一份和原来的一样。
        ...(begun === "一句一句说的"
          ? []
          : [
              {
                type: "MESSAGES_SNAPSHOT",
                messages: [
                  ...input.messages,
                  ...(begun
                    ? [
                        {
                          id: "m-1",
                          role: "assistant",
                          content: "华东三家已经发了",
                        },
                      ]
                    : []),
                ],
              },
            ]),
        ...(begun === "一句一句说的"
          ? [
              {
                type: "TEXT_MESSAGE_START",
                messageId: "m-1",
                role: "assistant",
              },
              {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: "m-1",
                delta: "华东三家已经发了",
              },
              { type: "TEXT_MESSAGE_END", messageId: "m-1" },
            ]
          : []),
        { type: "RUN_ERROR", message: "模型限流了，请稍后再试。" },
      ]);
    const page = open();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    const why = await page.findByText(/模型限流了/);
    await waitFor(() =>
      expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe(
        "给全部客户发报价",
      ),
    );
    expect(why.textContent).toBe(
      begun
        ? "模型限流了，请稍后再试。这一轮员工已经开始了，先看看做到哪了，再决定要不要重新发送。"
        : "模型限流了，请稍后再试。",
    );
  });

test("出错那一轮员工什么都没说，只是别的员工的话这时到了：不说已经开始了", async () => {
  let end: () => void = () => undefined;
  answerRun = (input) =>
    new NativeResponse(
      new ReadableStream({
        start(controller) {
          const write = (event: unknown) =>
            controller.enqueue(new TextEncoder().encode(frame(event)));
          write(started(input));
          end = () => {
            write({
              type: "RUN_ERROR",
              message: "模型限流了，请稍后再试。",
            });
            controller.close();
          };
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const page = open();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await waitFor(() => expect(runs).toHaveLength(1));
  stored = [
    opening,
    { id: "other", role: "assistant", content: "另一位员工：合同看过了" },
  ];
  turnFinishedAway(channel.id);
  await page.findByText("另一位员工：合同看过了");
  end();
  await page.findByText("模型限流了，请稍后再试。");
  await settleReactWork();
  expect(page.queryByText(/已经开始了/)).toBeNull();
});

test("没有送到，在跑的是别的一轮：马上写未发送、可以重发，不请人去停那一轮", async () => {
  answerRun = () => {
    throw new TypeError("Failed to fetch");
  };
  taken = () => ({ running: true });
  const page = open();
  await page.findByText(opening.content);
  await say(page, "把报价发给客户");
  await page.findByRole("button", { name: /重试发送/ });
  expect(page.queryByText(/正在确认/)).toBeNull();
  expect(page.queryByRole("button", { name: "停止员工" })).toBeNull();
});

test("升级时旧的进程不说有没有在路上：有一轮在跑就先等，不叫人重发", async () => {
  answerRun = () => {
    throw new TypeError("Failed to fetch");
  };
  taken = () => ({ running: true, arriving: undefined });
  const page = open();
  await page.findByText(opening.content);
  await say(page, "把报价发给客户");
  await page.findByText(/正在确认/);
  await settleReactWork();
  expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
});

test("浏览器存不下：排着队的那一句也说关掉就没了", async () => {
  const restore = fillStorage();
  try {
    let release: () => void = () => undefined;
    answerRun = (input) =>
      new Promise((resolve) => {
        release = () => resolve(finished(input));
      });
    const page = open();
    await page.findByText(opening.content);
    await say(page, "整理 300 个文件");
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "做完告诉我", "排队发送");
    await page.findByText("排队中");
    expect(page.getAllByText(/浏览器存不下它/)).toHaveLength(1);
    answerRun = finished;
    release();
    await waitFor(() => expect(runs).toHaveLength(2));
    await waitFor(() => expect(page.queryByText(/浏览器存不下它/)).toBeNull());
  } finally {
    restore();
  }
});

test("浏览器存不下、网也断了、问不到服务器：发出去的那一句说关掉就没了", async () => {
  const restore = fillStorage();
  try {
    answerRun = () => {
      throw new TypeError("Failed to fetch");
    };
    taken = () => null;
    const page = open();
    await page.findByText(opening.content);
    await say(page, "把报价发给客户");
    await page.findByText(/浏览器存不下它/);
    expect(
      unsentAt({ accountId: "user-a", channelId: channel.id }),
    ).toMatchObject([{ text: "把报价发给客户", status: "checking" }]);
  } finally {
    forgetUnsentAt({ accountId: "user-a", channelId: channel.id });
    restore();
  }
});

/** 通话里替本人交代一件活，和语音那一头按下去是同一个函数。 */
function onTheCall() {
  const real = voiceCall.useVoiceCall;
  let options: Parameters<typeof real>[0] | undefined;
  const hook = spyOn(voiceCall, "useVoiceCall").mockImplementation((given) => {
    options = given;
    return real(given);
  });
  return {
    asks: (words: string, signal = new AbortController().signal) => {
      if (!options) throw new Error("还没有通话");
      return options.askAgent(words, signal).then(
        (reply) => reply,
        (error: Error) => error.message,
      );
    },
    over: () => hook.mockRestore(),
  };
}

test("通话里交代的断了线、员工还在做：再交代一件先等它做完，不会一起做", async () => {
  const call = onTheCall();
  try {
    answerRun = (input) => cutOff(input);
    let running = true;
    taken = (ids) => ({ running, taken: ids });
    const page = open();
    await page.findByText(opening.content);
    expect(await call.asks("给全部客户发报价")).toContain("not known yet");
    await page.findByText(/收到了，还在做/);
    expect(await call.asks("给全部客户发报价")).toContain("still working");
    expect(runs).toHaveLength(1);

    answerRun = finished;
    running = false;
    await waitFor(() => expect(page.queryByText(/还在做/)).toBeNull(), {
      timeout: 8_000,
    });
    await call.asks("再查一下库存");
    expect(runs).toHaveLength(2);
  } finally {
    call.over();
  }
}, 15_000);

for (const from of ["新对话的第一句", "通话里交代的"])
  test(`${from}断了线、员工还在做：排着的下一句等它做完，不会一断线就自己发出去`, async () => {
    const call = onTheCall();
    try {
      const line = held();
      answerRun = line.answer;
      let running = true;
      taken = async (ids) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { running, taken: ids };
      };
      const first = "给全部客户发报价";
      if (from === "新对话的第一句") {
        stored = [];
        stashFirstMessage(channel.id, first);
      }
      const page = open();
      if (from === "通话里交代的") {
        await page.findByText(opening.content);
        void call.asks(first);
      }
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, "发完告诉我", "排队发送");
      await page.findByText("排队中");

      answerRun = finished;
      line.cut();
      await page.findByText(/收到了，还在做/);
      await settleReactWork();
      expect(runs).toHaveLength(1);

      running = false;
      await waitFor(() => expect(runs).toHaveLength(2), { timeout: 8_000 });
      expect(said(runs[1])?.at(-1)).toBe("发完告诉我");
    } finally {
      call.over();
    }
  }, 15_000);

test("断了线、也问不到服务器：排着的下一句不发；连上以后知道上一句做完了才发", async () => {
  const line = held();
  answerRun = line.answer;
  taken = () => null;
  const page = open();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await waitFor(() => expect(runs).toHaveLength(1));
  answerRun = finished;
  line.cut();
  await page.findByText(/网络断了/);
  // 这时打的也先排着，不顶掉说不定还在做的那一轮。
  await say(page, "发完告诉我", "排队发送");
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  expect(runs).toHaveLength(1);
  expect(page.queryByRole("button", { name: "停止员工" })).toBeNull();

  taken = (ids) => ({ taken: ids });
  window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 8_000 });
  expect(said(runs[1])?.at(-1)).toBe("发完告诉我");
}, 20_000);

for (const from of ["输入框里发的", "新对话的第一句"])
  test(`${from}先说在路上、后来没有收下：排着的下一句不会丢下它自己先发，重发了它才跟着发`, async () => {
    const line = held();
    answerRun = line.answer;
    let arriving = true;
    taken = (ids) => (arriving ? { running: true, arriving: ids } : {});
    const first = "把报价发给客户";
    if (from === "新对话的第一句") {
      stored = [];
      stashFirstMessage(channel.id, first);
    }
    const page = open();
    if (from === "输入框里发的") {
      await page.findByText(opening.content);
      await say(page, first);
    }
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "发完告诉我", "排队发送");
    line.cut();
    await page.findByText(/正在确认/);
    arriving = false;
    answerRun = finished;
    const retry = await page.findByRole(
      "button",
      { name: /重试发送/ },
      { timeout: 8_000 },
    );
    // 隔一会儿问一次的那一问也答过了。
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(runs).toHaveLength(1);
    await page.findByText("排队中");

    retry.click();
    await waitFor(() => expect(runs).toHaveLength(3));
    expect(runs.slice(1).map((run) => said(run)?.at(-1))).toEqual([
      first,
      "发完告诉我",
    ]);
  }, 25_000);

for (const hungUp of [true, false])
  test(`通话里交代的，服务器太忙没收下${hungUp ? "，这时已经挂断：留在未发送里" : "：交还给通话那一头，不留两份"}`, async () => {
    const call = onTheCall();
    try {
      const line = new AbortController();
      answerRun = async () => {
        if (hungUp) line.abort();
        return NativeResponse.json({ error: "busy" }, { status: 503 });
      };
      const page = open();
      await page.findByText(opening.content);
      await call.asks("给全部客户发报价", line.signal);
      await settleReactWork();
      expect(
        unsentAt({ accountId: "user-a", channelId: channel.id }),
      ).toMatchObject(
        hungUp ? [{ text: "给全部客户发报价", status: "unsent" }] : [],
      );
      if (hungUp) await page.findByRole("button", { name: /重试发送/ });
    } finally {
      call.over();
    }
  });

test("走开以后才断的：回来时列成未发送，没有悄悄没了", async () => {
  let cut: () => void = () => undefined;
  answerRun = () =>
    new Promise((_resolve, reject) => {
      cut = () => reject(new TypeError("Failed to fetch"));
    });
  const page = open();
  await page.findByText(opening.content);
  await say(page, "走开前发的");
  await waitFor(() => expect(runs).toHaveLength(1));
  page.unmount();
  cut();
  await waitFor(() =>
    expect(
      unsentAt({ accountId: "user-a", channelId: channel.id }),
    ).toMatchObject([{ text: "走开前发的", status: "unsent" }]),
  );

  const back = open();
  await back.findByRole("button", { name: /重试发送/ });
  expect(back.getAllByText("走开前发的")).toHaveLength(1);
});

test("新对话的第一句没送到：只列一条未发送", async () => {
  stored = [];
  answerRun = () => {
    throw new TypeError("Failed to fetch");
  };
  stashFirstMessage(channel.id, "第一句话");
  const page = open();
  await page.findByRole("button", { name: /重试发送/ });
  expect(page.getAllByText("第一句话")).toHaveLength(1);
});

/** 网页自己会做的一步：员工叫它，这一趟就结束，网页做完再开下一趟。 */
function PageTool() {
  useFrontendTool({
    name: "look_here",
    description: "Look at this page",
    handler: async () => "看过了",
  });
  return null;
}
const openWithTool = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <PageTool />
        <ChannelChat channel={channel} runtimeAgentId="lost-bot" />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
const looks = (input: RunAgentInput) =>
  sse([
    started(input),
    {
      type: "TOOL_CALL_START",
      toolCallId: "look-1",
      toolCallName: "look_here",
    },
    { type: "TOOL_CALL_ARGS", toolCallId: "look-1", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "look-1" },
    { ...started(input), type: "RUN_FINISHED" },
  ]);

for (const how of ["说到一半断了", "还没开始说就断了"])
  test(`网页上的一步做完、员工接着做时${how}：一样先问，排着的下一句不顶掉它`, async () => {
    const line = held();
    let cut: () => void = () => undefined;
    answerRun = (input) => {
      if (runs.length === 1) return looks(input);
      if (how === "说到一半断了") {
        cut = () => line.cut();
        return line.answer(input);
      }
      return new Promise((_resolve, reject) => {
        cut = () => reject(new TypeError("Failed to fetch"));
      });
    };
    let running = true;
    taken = (ids) => ({ running, taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await waitFor(() => expect(runs).toHaveLength(2));
    await say(page, "发完告诉我", "排队发送");
    await page.findByText("排队中");

    answerRun = finished;
    cut();
    await page.findByText(/收到了，还在做/);
    await page.findByRole("button", { name: "停止员工" });
    await settleReactWork();
    expect(runs).toHaveLength(2);

    running = false;
    await waitFor(() => expect(runs).toHaveLength(3), { timeout: 8_000 });
    expect(said(runs[2])?.at(-1)).toBe("发完告诉我");
    expect(page.queryByText(/网络断了/)).toBeNull();
  }, 15_000);

test("网页上的一步做完、下一趟没有到服务器：说没等到回话，不悄悄停在那里", async () => {
  answerRun = (input) => {
    if (runs.length === 1) return looks(input);
    throw new TypeError("Failed to fetch");
  };
  taken = (ids) => ({ taken: ids });
  const page = openWithTool();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await waitFor(() => expect(runs).toHaveLength(2));
  await page.findByText(/网络断了，没等到员工的回话/);
  await settleReactWork();
  page.getByText(/网络断了，没等到员工的回话/);
  // 第一句员工收到了，不能请人再发一遍。
  expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
  expect(unsentAt({ accountId: "user-a", channelId: channel.id })).toEqual([]);
});

/** 送完这些以后连接断了，不是正常关上。 */
/** 网页上的一步做完，接着的一趟还没开始，连接就好好地关上了。 */
function thenClosed() {
  let close: () => void = () => undefined;
  answerRun = (input) => {
    if (runs.length === 1) return looks(input);
    if (runs.length > 2) return finished(input);
    return new Promise((resolve) => {
      close = () => resolve(sse([]));
    });
  };
  return () => close();
}

for (const running of [true, false])
  test(`网页上的一步做完，下一趟还没开始连接就好好地关上了，员工${running ? "还在做：排着的下一句不顶上去" : "没接着做：说没等到回话，不悄悄停在那里"}`, async () => {
    const close = thenClosed();
    taken = (ids) => ({ running, taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await waitFor(() => expect(runs).toHaveLength(2));
    if (running) {
      await say(page, "发完告诉我", "排队发送");
      await page.findByText("排队中");
    }
    close();
    if (running) {
      await settle(1_500);
      expect(runs).toHaveLength(2);
    } else
      await page.findByText(/没等到员工的回话/, undefined, { timeout: 3_000 });
  }, 15_000);

test("通话里交代的，网页上的一步做完，下一趟还没开始连接就好好地关上了：不对通话那一头说做完了", async () => {
  const call = onTheCall();
  try {
    const close = thenClosed();
    taken = (ids) => ({ running: true, taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    const told = call.asks("给全部客户发报价");
    await waitFor(() => expect(runs).toHaveLength(2));
    await settle(200);
    close();
    expect(await told).toContain("not known yet");
  } finally {
    call.over();
  }
}, 15_000);

const thenReset = (events: unknown[]) => {
  let next = 0;
  return new NativeResponse(
    new ReadableStream({
      async pull(controller) {
        const event = events[next++];
        if (event)
          return controller.enqueue(new TextEncoder().encode(frame(event)));
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.error(new TypeError("network error"));
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
const replies = (messageId: string, delta: string) => [
  { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId, delta },
  { type: "TEXT_MESSAGE_END", messageId },
];

test("员工都说完了连接才断：不说没等到回话，通话那一头也拿得到它说的", async () => {
  const call = onTheCall();
  try {
    answerRun = (input) =>
      runs.length === 1
        ? looks(input)
        : thenReset([
            started(input),
            ...replies("m-1", "报价都发好了"),
            { ...started(input), type: "RUN_FINISHED" },
          ]);
    taken = (ids) => ({ taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    expect(await call.asks("给全部客户发报价")).toBe("报价都发好了");
    await settleReactWork();
    expect(runs).toHaveLength(2);
    expect(page.queryByText(/网络断了/)).toBeNull();
  } finally {
    call.over();
  }
});

test("断线的时候没等到回话，重新读到了：那句「没等到」就收掉", async () => {
  answerRun = (input) => {
    if (runs.length === 1) return looks(input);
    stored = [
      opening,
      { id: "asked", role: "user", content: "给全部客户发报价" },
      { id: "done", role: "assistant", content: "报价都发好了" },
    ];
    throw new TypeError("Failed to fetch");
  };
  taken = async (ids) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { taken: ids };
  };
  const page = openWithTool();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await page.findByText(/网络断了，没等到员工的回话/);
  await page.findByText("报价都发好了");
  await waitFor(() => expect(page.queryByText(/网络断了/)).toBeNull());
});

for (const [status, error, reads] of [
  [500, "busy", "（HTTP 500）"],
  [503, "busy", "（HTTP 503）"],
  [402, "这个月的额度用完了。", "：这个月的额度用完了。先看看"],
  [409, '模型 "乙" 不可用，请换一个。', '：模型 "乙" 不可用，请换一个。先看看'],
  // 服务器自己出了岔子，它说的是给机器看的。
  [500, "读取失败: connect busy 10.0.0.5:5432", "（HTTP 500）"],
  [409, "读取失败\n at busy (/app/client.ts:88)", "（HTTP 409）"],
] as const)
  test(`网页上的一步做完，服务器答 ${status} 没接着做：写明做完了一步，不把机器话给人看，也不叫人重新发送`, async () => {
    answerRun = (input) =>
      runs.length === 1
        ? looks(input)
        : NativeResponse.json({ error, message: "没接着做 busy" }, { status });
    taken = (ids) => ({ taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await page.findByText(/员工做完一步，服务器没有接着往下做/);
    await settleReactWork();
    const line = page.getByText(/要它接着做就说一句「继续」/).textContent;
    expect(line).toContain(reads);
    expect(line).not.toContain("重新发送");
    expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe("");
    expect(page.queryByText(/"error"|busy/)).toBeNull();
    expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
  });

/** 员工最后停在要网页做的一步上，服务器存着的就到这里。 */
const onAStep = (name = "look_here"): Message[] => [
  opening,
  { id: "asked", role: "user", content: "给全部客户发报价" },
  {
    id: "step",
    role: "assistant",
    content: "我先看一眼页面",
    toolCalls: [
      {
        id: "look-1",
        type: "function",
        function: { name, arguments: "{}" },
      },
    ],
  },
];
const askedFor = (status: string) => ({
  id: "ap-1",
  status,
  createdAt: new Date().toISOString(),
  action: {
    botId: "lost-bot",
    toolRef: "look_here",
    effect: "write",
    scope: "here",
    threadId: channel.threadId,
    toolCallId: "look-1",
    args: {},
    target: null,
  },
});
const STOPPED_THERE = /断线的时候员工停在这一步上，没有接着做/;

for (const [how, says] of [
  ["没有接着做", true],
  ["那一步在等本人批准", false],
  ["那一步在别处批准了，服务器正接着做", false],
  ["不知道有没有在等批准", false],
  ["这段对话这时读不到", false],
  ["是本人按的停止", false],
  ["那一步在等本人登录网站", false],
  ["那一步在请本人到电脑前", false],
] as const)
  test(`断线以后员工停在要网页做的一步上，${how}：${says ? "写明它没有接着做，接着说了一句就收掉" : "不说它没有接着做"}`, async () => {
    answerRun = (input) => cutOff(input);
    let running = true;
    taken = (ids) => ({ running, taken: ids });
    const page = openWithTool();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await page.findByText(/收到了，还在做/);
    inbox = how.startsWith("不知道")
      ? null
      : {
          requests: how.includes("批准")
            ? [askedFor(how.includes("等") ? "pending" : "approved")]
            : [],
        };
    if (how.includes("停止"))
      (await page.findByRole("button", { name: "停止员工" })).click();
    const readable = !how.includes("读不到");
    if (!readable)
      readStored = () =>
        NativeResponse.json({ error: "busy" }, { status: 503 });
    stored = onAStep(
      how.includes("登录")
        ? "computer_request_sign_in"
        : how.includes("电脑前")
          ? "computer_request_help"
          : undefined,
    );
    running = false;
    if (readable)
      await page.findByText("我先看一眼页面", undefined, { timeout: 8_000 });
    else
      await waitFor(() => expect(page.queryByText(/还在做/)).toBeNull(), {
        timeout: 8_000,
      });
    if (says) await page.findByText(STOPPED_THERE);
    else {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(page.queryByText(STOPPED_THERE)).toBeNull();
      expect(page.queryAllByText(/停在等你处理的这一步上/)).toHaveLength(
        /登录|电脑前/.test(how) ? 1 : 0,
      );
    }
    expect(runs).toHaveLength(1);
    if (!says) return;
    answerRun = finished;
    await say(page, "继续");
    await waitFor(() => expect(runs).toHaveLength(2));
    await waitFor(() => expect(page.queryByText(STOPPED_THERE)).toBeNull());
  }, 20_000);

test("写明停在一步上以后，服务器又自己接着做了：那句就收掉，不叫人再说一句「继续」", async () => {
  answerRun = (input) => cutOff(input);
  taken = (ids) => ({ taken: ids });
  inbox = {};
  const chat = (work?: unknown) => (
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <PageTool />
        <ChannelChat
          channel={{ ...channel, work } as AgentChannel}
          runtimeAgentId="lost-bot"
        />
      </ChatRuntimeProvider>
    </QueryClientProvider>
  );
  const page = render(chat());
  await page.findByText(opening.content);
  stored = onAStep();
  await say(page, "给全部客户发报价");
  await page.findByText(STOPPED_THERE, undefined, { timeout: 8_000 });
  const since = new Date().toISOString();
  page.rerender(
    chat([{ kind: "turn", key: "t", botId: "lost-bot", botName: null, since }]),
  );
  await waitFor(() => expect(page.queryByText(STOPPED_THERE)).toBeNull());
}, 20_000);

for (const then of ["等本人批准", "本人按了停止"])
  test(`断了的那一轮还在重新读，下一句已经开始做、停在${then}：不说它是断线停下的`, async () => {
    const asks = [
      {
        type: "TOOL_CALL_START",
        toolCallId: "look-2",
        toolCallName: "send_mail",
      },
      { type: "TOOL_CALL_ARGS", toolCallId: "look-2", delta: "{}" },
    ];
    let go: () => void = () => undefined;
    answerRun = (input) =>
      runs.length === 1
        ? thenReset([started(input), ...replies("m-1", "报价都发好了")])
        : new NativeResponse(
            new ReadableStream({
              async start(controller) {
                const send = (event: unknown) =>
                  controller.enqueue(new TextEncoder().encode(frame(event)));
                for (const event of [started(input), ...asks]) send(event);
                await new Promise<void>((resolve) => {
                  go = resolve;
                });
                send({ type: "TOOL_CALL_END", toolCallId: "look-2" });
                send({
                  ...started(input),
                  type: "RUN_FINISHED",
                  ...(then === "等本人批准"
                    ? {
                        outcome: {
                          type: "interrupt",
                          interrupts: [{ id: "i-1", reason: "approval" }],
                        },
                      }
                    : {}),
                });
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
    taken = (ids) => ({ taken: ids });
    inbox = {};
    const page = open();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await page.findByText("报价都发好了");
    await waitFor(() =>
      expect(page.queryByRole("button", { name: "停止员工" })).toBeNull(),
    );
    await say(page, "再发一封给法务");
    await waitFor(() => expect(runs).toHaveLength(2));
    // 断了的那一轮要读好几次才算读完。
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    if (then === "本人按了停止") {
      (await page.findByRole("button", { name: "停止员工" })).click();
      await waitFor(() => expect(stops).toHaveLength(1));
    } else {
      const { action, ...request } = askedFor("pending");
      inbox = {
        requests: [{ ...request, action: { ...action, toolCallId: "look-2" } }],
      };
    }
    go();
    await waitFor(() =>
      expect(page.queryByRole("button", { name: "停止员工" })).toBeNull(),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(page.queryByText(STOPPED_THERE)).toBeNull();
  }, 20_000);

test("断线以后重新读对话，读到一半又来了新消息：等后一次读完再说，员工答完了就不说它停在一步上", async () => {
  answerRun = (input) => cutOff(input);
  let running = true;
  taken = (ids) => ({ running, taken: ids });
  inbox = {};
  const page = openWithTool();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  stored = onAStep();
  turnFinishedAway(channel.id);
  await page.findByText("我先看一眼页面");

  let reads = 0;
  readStored = async () => {
    reads += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return asStored();
  };
  stored = [
    ...onAStep(),
    { id: "seen", role: "tool", toolCallId: "look-1", content: "看过了" },
    { id: "done", role: "assistant", content: "报价都发好了" },
  ];
  running = false;
  await waitFor(() => expect(reads).toBe(1), { timeout: 8_000 });
  turnFinishedAway(channel.id);
  let wrong = false;
  const until = Date.now() + 2_000;
  while (Date.now() < until) {
    wrong ||= page.queryByText(STOPPED_THERE) !== null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await page.findByText("报价都发好了");
  expect(wrong).toBe(false);
}, 20_000);

for (const at of ["第一趟", "第二趟"])
  test(`员工叫网页做一步，${at}说完、连接就断了，网页没有做：写明停在这一步上，不悄悄写进行中`, async () => {
    const asks = (input: RunAgentInput, toolCallId: string) =>
      thenReset([
        started(input),
        { type: "TOOL_CALL_START", toolCallId, toolCallName: "look_here" },
        { type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" },
        { type: "TOOL_CALL_END", toolCallId },
        { ...started(input), type: "RUN_FINISHED" },
      ]);
    const total = at === "第一趟" ? 1 : 2;
    answerRun = (input) =>
      runs.length < total ? looks(input) : asks(input, "look-2");
    taken = (ids) => ({ taken: ids });
    inbox = {};
    const page = openWithTool();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await page.findByText(STOPPED_THERE, undefined, { timeout: 5_000 });
    expect(runs).toHaveLength(total);
    expect(page.queryByText(/网络断了/)).toBeNull();
    expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
  }, 15_000);

test("这一趟停在等本人批准的一步上，连接才断：有它的卡，不说没等到回话", async () => {
  answerRun = (input) =>
    thenReset([
      started(input),
      {
        type: "TOOL_CALL_START",
        toolCallId: "look-1",
        toolCallName: "look_here",
      },
      { type: "TOOL_CALL_ARGS", toolCallId: "look-1", delta: "{}" },
      { type: "TOOL_CALL_END", toolCallId: "look-1" },
      {
        ...started(input),
        type: "RUN_FINISHED",
        outcome: {
          type: "interrupt",
          interrupts: [{ id: "i-1", reason: "approval" }],
        },
      },
    ]);
  taken = (ids) => ({ taken: ids });
  inbox = { requests: [askedFor("pending")] };
  const page = openWithTool();
  await page.findByText(opening.content);
  await say(page, "给全部客户发报价");
  await waitFor(() => expect(runs).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(page.queryByText(/网络断了/)).toBeNull();
  expect(page.queryByText(STOPPED_THERE)).toBeNull();
}, 15_000);

test("断线以后服务器说不准收到没有：列成说不准，不跟着下一句再交一遍", async () => {
  answerRun = (input) => cutOff(input);
  taken = () => null;
  const page = open();
  await page.findByText(opening.content);
  await say(page, "把报价发给客户");
  await page.findByText(/网络断了/);
  await waitFor(() =>
    expect(
      unsentAt({ accountId: "user-a", channelId: channel.id }),
    ).toMatchObject([{ status: "checking" }]),
  );
  taken = () => ({ unclear: true });
  answerRun = finished;
  const user = userEvent.setup({ document });
  await user.type(page.getByRole("textbox", { name: "消息" }), "今天几号");
  // 还在确认时写着「排队发送」。
  await user.click(
    await page.findByRole("button", { name: "发送消息" }, { timeout: 8_000 }),
  );
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(said(runs[1])).toEqual(["今天几号"]);
}, 20_000);

for (const gone of ["另一个窗口先问到了", "本人把那一行移除了"])
  test(`断线以后${gone}，员工还在做：这一页照样说在做，有停止按钮`, async () => {
    const here = { accountId: "user-a", channelId: channel.id };
    answerRun = (input) => cutOff(input);
    taken = () => null;
    const page = open();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await page.findByText(/网络断了/);
    await waitFor(() => expect(unsentAt(here)).toHaveLength(1), {
      timeout: 5_000,
    });
    if (gone === "另一个窗口先问到了") {
      const key = Object.keys(localStorage).find((name) =>
        localStorage.getItem(name)?.includes("给全部客户发报价"),
      );
      if (!key) throw new Error("没有存下");
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    } else forgetUnsentAt(here);

    let running = true;
    taken = (ids) => ({ running, taken: ids });
    await page.findByText(/收到了，还在做/, undefined, { timeout: 8_000 });
    await page.findByRole("button", { name: "停止员工" });
    expect(page.queryByText(/网络断了/)).toBeNull();
    running = false;
    await waitFor(() => expect(page.queryByText(/还在做/)).toBeNull(), {
      timeout: 8_000,
    });
  }, 25_000);

const busyServer = () =>
  NativeResponse.json({ error: "busy" }, { status: 503 });
for (const from of ["排着队的", "新对话的第一句"])
  test(`${from}服务器太忙没收下：只列一条未发送，不画成说过的，也不跟着下一句交给员工`, async () => {
    const refused = "把报价发给客户";
    if (from === "新对话的第一句") {
      stored = [];
      stashFirstMessage(channel.id, refused);
      answerRun = busyServer;
    } else {
      const answers = [
        async (input: RunAgentInput) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return finished(input);
        },
        busyServer,
      ];
      answerRun = (input) => (answers[runs.length - 1] ?? finished)(input);
    }
    const page = open();
    if (from === "排着队的") {
      await page.findByText(opening.content);
      await say(page, "整理 300 个文件");
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, refused, "排队发送");
    }
    await page.findByRole("button", { name: /重试发送/ });
    await waitFor(() => expect(page.getAllByText(refused)).toHaveLength(1));

    answerRun = finished;
    const before = runs.length;
    await say(page, "今天几号");
    await waitFor(() => expect(runs).toHaveLength(before + 1));
    expect(said(runs.at(-1))).not.toContain(refused);
    expect(said(runs.at(-1))?.at(-1)).toBe("今天几号");
    page.getByRole("button", { name: /重试发送/ });
  }, 15_000);

for (const from of ["输入框里发的", "通话里交代的"])
  test(`${from}服务器太忙没收下，后面排着一句：列成未发送，下一句不丢下它自己先走`, async () => {
    const call = onTheCall();
    try {
      let refuse: () => void = () => undefined;
      answerRun = () =>
        new Promise((resolve) => {
          refuse = () => resolve(busyServer());
        });
      const first = "把合同里的甲方改成新公司";
      const page = open();
      await page.findByText(opening.content);
      const told =
        from === "通话里交代的" ? call.asks(first) : await say(page, first);
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, "改好发给客户", "排队发送");
      await page.findByText("排队中");
      answerRun = finished;
      refuse();

      const retry = await page.findByRole("button", { name: /重试发送/ });
      if (from === "通话里交代的")
        expect(await told).toContain("lists it as not sent");
      expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe("");
      expect(page.getAllByText(first)).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(runs).toHaveLength(1);
      await page.findByText("排队中");

      retry.click();
      await waitFor(() => expect(runs).toHaveLength(3));
      expect(said(runs[1])).toEqual([first]);
      expect(said(runs[2])).toEqual([first, "改好发给客户"]);
    } finally {
      call.over();
    }
  }, 15_000);

for (const again of ["服务器还在忙", "服务器说明原因退回"])
  test(`前一句没收下、后面排着一句，又在通话里交代了一件，${again}也没收下：排着的还是等前一句`, async () => {
    const call = onTheCall();
    try {
      const first = "把合同里的甲方改成新公司";
      let refuse: () => void = () => undefined;
      answerRun = () =>
        new Promise((resolve) => {
          refuse = () => resolve(busyServer());
        });
      const page = open();
      await page.findByText(opening.content);
      await say(page, first);
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, "改好发给客户", "排队发送");
      await page.findByText("排队中");
      answerRun = (input) =>
        again === "服务器还在忙"
          ? busyServer()
          : sse([
              started(input),
              { type: "RUN_ERROR", message: "没有可用的模型。" },
            ]);
      refuse();
      await page.findByRole("button", { name: /重试发送/ });
      await call.asks("再查一下库存");
      expect(runs).toHaveLength(2);
      answerRun = finished;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(runs).toHaveLength(2);
      await page.findByText("排队中");
    } finally {
      call.over();
    }
  }, 15_000);

test("前一句没收下、后面排着一句，又在通话里交代了一件，断了线、后来知道做完了：排着的不再等前一句", async () => {
  const call = onTheCall();
  try {
    let refuse: () => void = () => undefined;
    answerRun = () =>
      new Promise((resolve) => {
        refuse = () => resolve(busyServer());
      });
    const page = open();
    await page.findByText(opening.content);
    await say(page, "把合同里的甲方改成新公司");
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "查一下库存", "排队发送");
    await page.findByText("排队中");
    answerRun = (input) =>
      runs.length === 2 ? cutOff(input) : finished(input);
    taken = (ids) => ({ taken: ids });
    refuse();
    await page.findByRole("button", { name: /重试发送/ });
    await call.asks("今天几号");
    await waitFor(() => expect(runs).toHaveLength(3), { timeout: 8_000 });
    expect(said(runs[2])?.at(-1)).toBe("查一下库存");
    page.getByRole("button", { name: /重试发送/ });
  } finally {
    call.over();
  }
}, 15_000);

/** 前一句服务器太忙没收下，后面排着一句。 */
async function refusedWithOneBehind(page: ReturnType<typeof open>) {
  let refuse: () => void = () => undefined;
  answerRun = () =>
    new Promise((resolve) => {
      refuse = () => resolve(busyServer());
    });
  await page.findByText(opening.content);
  await say(page, "把报价发给客户");
  await waitFor(() => expect(runs).toHaveLength(1));
  await say(page, "发完把合同也寄给他", "排队发送");
  await page.findByText("排队中");
  answerRun = finished;
  refuse();
  return await page.findByRole("button", { name: /重试发送/ });
}
/** 别的窗口往浏览器里写了、删了一条。 */
function anotherWindow(key: string, row: unknown): void {
  if (row === null) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(row));
  window.dispatchEvent(new StorageEvent("storage", { key }));
}
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("按了重发、还在再问一次的时候，别的窗口报到了一下：排着的下一句还是等前一句", async () => {
  const page = open();
  const retry = await refusedWithOneBehind(page);
  taken = async () => {
    await settle(800);
    return {};
  };
  retry.click();
  await settle(200);
  anotherWindow("xiongbao:unsent:user-a:default:another:m", {
    place: {
      accountId: "user-a",
      workspaceId: "default",
      channelId: "another",
    },
    message: newUnsent({ text: "别的对话", status: "sending" }),
    holder: { page: "another-window", at: Date.now() },
  });
  await waitFor(() => expect(runs).toHaveLength(3), { timeout: 5_000 });
  expect(said(runs[1])).toEqual(["把报价发给客户"]);
  expect(said(runs[2])).toEqual(["把报价发给客户", "发完把合同也寄给他"]);
}, 15_000);

for (const how of ["做完了", "没了声音"])
  test(`前一句由另一个窗口重发、正在做：这边排着的下一句不顶上去，那边${how}才发`, async () => {
    const page = open();
    await refusedWithOneBehind(page);
    const first = unsentAt({ accountId: "user-a", channelId: channel.id })[0];
    const key = Object.keys(localStorage).find((name) =>
      name.endsWith(first?.id ?? "-"),
    ) as string;
    const row = JSON.parse(localStorage.getItem(key) as string);
    const gone = how === "没了声音";
    // 一分半没有报到就算没了；这一页自己每 20 秒看一眼，浏览器不会来说。
    const at = Date.now() - (gone ? 99_000 : 0);
    taken = (ids) => ({ taken: ids });
    anotherWindow(key, {
      ...row,
      message: { ...row.message, status: "sending" },
      holder: { page: "another-window", at },
    });
    await settle(gone ? 500 : 1_500);
    expect(runs).toHaveLength(1);
    await page.findByText("排队中");
    if (!gone) anotherWindow(key, null);
    await waitFor(() => expect(runs).toHaveLength(2), { timeout: 45_000 });
    expect(said(runs[1])?.at(-1)).toBe("发完把合同也寄给他");
  }, 60_000);

for (const how of ["这边按重试时才知道", "在另一个窗口里重发、那边收了尾"])
  test(`前一句其实收到了、员工还在做，${how}：排着的下一句等它做完才发，不顶掉它`, async () => {
    const page = open();
    const retry = await refusedWithOneBehind(page);
    let running = true;
    taken = (ids) => ({ running, taken: ids });
    if (how.startsWith("这边")) retry.click();
    else {
      const first = unsentAt({ accountId: "user-a", channelId: channel.id })[0];
      const key = Object.keys(localStorage).find((name) =>
        name.endsWith(first?.id ?? "-"),
      ) as string;
      const row = JSON.parse(localStorage.getItem(key) as string);
      anotherWindow(key, {
        ...row,
        message: { ...row.message, status: "sending" },
        holder: { page: "another-window", at: Date.now() },
      });
      await settle(300);
      anotherWindow(key, null);
    }
    await settle(1_500);
    expect(runs).toHaveLength(1);
    await page.findByText("排队中");
    running = false;
    await waitFor(() => expect(runs).toHaveLength(2), { timeout: 10_000 });
    expect(said(runs[1])?.at(-1)).toBe("发完把合同也寄给他");
  }, 30_000);

test("员工还没开始，连接就好好地关上了（别处注销了）：这句话留着，问清楚以后列成未发送，重新打开也在", async () => {
  const words = "给全部客户发报价";
  const page = open();
  answerRun = () => sse([]);
  await page.findByText(opening.content);
  await say(page, words);
  await page.findByRole("button", { name: /重试发送/ });
  expect(page.getAllByText(words)).toHaveLength(1);
  page.unmount();
  const back = open();
  await back.findByRole("button", { name: /重试发送/ });
  expect(back.getAllByText(words)).toHaveLength(1);
  expect(runs).toHaveLength(1);
}, 15_000);

test("前一句没收下、后面排着一句，再点名交给别的员工：只交代新的这句，排着的还在等", async () => {
  const page = open();
  await refusedWithOneBehind(page);
  const box = page.getByRole("textbox", { name: "消息" });
  // 和在菜单里选了一位一样：框里是一个带编号的小块。
  box.innerHTML =
    '<span contenteditable="false" data-chip-trigger="@" data-chip-value="other-bot" data-chip-display="小李">@小李</span> 帮我查库存';
  fireEvent.input(box);
  await userEvent
    .setup({ document })
    .click(page.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(dispatches).toHaveLength(1));
  await settle(500);
  expect(dispatches).toMatchObject([
    { agentId: "other-bot", text: "@小李 帮我查库存" },
  ]);
  expect(runs).toHaveLength(1);
  await page.findByText("排队中");
}, 15_000);

test("通话里交代的好好做完了，这时问不到服务器：排着的一句马上发，不再等", async () => {
  const call = onTheCall();
  try {
    let done: () => void = () => undefined;
    answerRun = (input) =>
      runs.length > 1
        ? finished(input)
        : new Promise((resolve) => {
            done = () => resolve(finished(input));
          });
    taken = () => null;
    const page = open();
    await page.findByText(opening.content);
    void call.asks("给全部客户发报价");
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "发完告诉我", "排队发送");
    await page.findByText("排队中");
    done();
    await waitFor(() => expect(runs).toHaveLength(2), { timeout: 5_000 });
  } finally {
    call.over();
  }
}, 15_000);

test("前一句由别的窗口重发、员工还在做，还没问清楚时点名交给别的员工：排着的一句不顶上去", async () => {
  const page = open();
  await refusedWithOneBehind(page);
  const first = unsentAt({ accountId: "user-a", channelId: channel.id })[0];
  const key = Object.keys(localStorage).find((name) =>
    name.endsWith(first?.id ?? "-"),
  ) as string;
  const row = JSON.parse(localStorage.getItem(key) as string);
  taken = async (ids) => {
    await settle(2_500);
    return { running: true, taken: ids };
  };
  anotherWindow(key, {
    ...row,
    message: { ...row.message, status: "sending" },
    holder: { page: "another-window", at: Date.now() },
  });
  await settle(300);
  anotherWindow(key, null);
  const box = page.getByRole("textbox", { name: "消息" });
  box.innerHTML =
    '<span contenteditable="false" data-chip-trigger="@" data-chip-value="other-bot" data-chip-display="小李">@小李</span> 帮我查库存';
  fireEvent.input(box);
  await userEvent
    .setup({ document })
    .click(page.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(dispatches).toHaveLength(1));
  await settle(4_000);
  expect(runs).toHaveLength(1);
}, 30_000);

/** 做到一半，服务器替别的窗口说的一句收掉了它：连接好好地收尾，只写明没有做到头。 */
function supersedable() {
  let end: () => void = () => undefined;
  const answer = (input: RunAgentInput) =>
    new NativeResponse(
      new ReadableStream({
        start(controller) {
          const put = (event: unknown) =>
            controller.enqueue(new TextEncoder().encode(frame(event)));
          put(started(input));
          end = () => {
            const outcome = { type: "cancelled" };
            put({ ...started(input), type: "RUN_FINISHED", outcome });
            controller.close();
          };
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  return { answer, end: () => end() };
}

/** 列在那里的那一句，另一个窗口用新编号又发了一次，正拿着它。回的是它在浏览器里的键。 */
function resentElsewhere(): string {
  const first = unsentAt({ accountId: "user-a", channelId: channel.id })[0];
  const key = Object.keys(localStorage).find((name) =>
    name.endsWith(first?.id ?? "-"),
  ) as string;
  const row = JSON.parse(localStorage.getItem(key) as string);
  const sentAs = [...row.message.sentAs, "sent-again-elsewhere"];
  anotherWindow(key, {
    ...row,
    message: { ...row.message, status: "sending", sentAs },
    holder: { page: "another-window", at: Date.now() },
  });
  return key;
}

for (const then of ["再打一句", "通话里又交代一件", "按了卡片上的按钮"])
  test(`别的窗口重发了前一句、员工正在做，这边排着一句在等，本人这时${then}：不把那边的活打断，做完了才发`, async () => {
    const call = onTheCall();
    const card = onACard();
    try {
      const page = open();
      await refusedWithOneBehind(page);
      const key = resentElsewhere();
      await settle(200);
      let running = true;
      taken = (ids) => ({
        running,
        taken: ids.filter((id) => id === "sent-again-elsewhere"),
      });
      anotherWindow(key, null);
      // 员工在忙：停得下来，也不说这一页断过线。
      await page.findByRole("button", { name: "停止员工" });
      expect(page.queryByText(/刚才断了一下/)).toBeNull();
      if (then === "再打一句") await say(page, "顺便问下几点了", "排队发送");
      else if (then === "通话里又交代一件")
        void call.asks("再查一下库存").catch(() => undefined);
      else card.press("再查一下库存");
      await settle(1_500);
      expect(runs).toHaveLength(1);
      running = false;
      await waitFor(() => expect(runs).toHaveLength(2), { timeout: 15_000 });
      expect(said(runs[1])?.at(-1)).toStartWith("发完把合同也寄给他");
    } finally {
      card.over();
      call.over();
    }
  }, 30_000);

test("问服务器的时候，排着的一句被别的窗口接过去发了，还没通知到这一页：这边不再发一遍", async () => {
  const page = open();
  await refusedWithOneBehind(page);
  const heard = Promise.withResolvers<object>();
  let asked = 0;
  taken = () => {
    asked += 1;
    return heard.promise;
  };
  const keyOf = (text: string) =>
    Object.keys(localStorage).find((name) =>
      localStorage.getItem(name)?.includes(text),
    ) as string;
  // 前一句在别的窗口里收了尾，这一页去问能不能发下一句。
  anotherWindow(keyOf("把报价发给客户"), null);
  await waitFor(() => expect(asked).toBeGreaterThan(0));
  const key = keyOf("发完把合同也寄给他");
  const row = JSON.parse(localStorage.getItem(key) as string);
  localStorage.setItem(
    key,
    JSON.stringify({
      ...row,
      message: { ...row.message, status: "sending", sentAs: ["sent-there"] },
      holder: { page: "another-window", at: Date.now() },
    }),
  );
  heard.resolve({});
  await settle(1_000);
  expect(runs).toHaveLength(1);
}, 15_000);

/** 排着的一句在等别的窗口重发的那一句。 */
async function waitingElsewhere(page: ReturnType<typeof open>) {
  await refusedWithOneBehind(page);
  const key = resentElsewhere();
  await settle(200);
  const there = { running: true };
  taken = (ids) => ({
    running: there.running,
    taken: ids.filter((id) => id === "sent-again-elsewhere"),
  });
  anotherWindow(key, null);
  await page.findByRole("button", { name: "停止员工" });
  return there;
}

for (const then of ["收下了", "没收下"])
  test(`排着的一句在等别处的活，这时点名交给别的员工，${then}：交到那位手里，不并进排着的`, async () => {
    const page = open();
    const there = await waitingElsewhere(page);
    if (then === "没收下")
      beforeDispatched = () => Promise.reject(new TypeError("Failed to fetch"));
    const box = page.getByRole("textbox", { name: "消息" });
    box.innerHTML =
      '<span contenteditable="false" data-chip-trigger="@" data-chip-value="other-bot" data-chip-display="小李">@小李</span> 帮我查库存';
    fireEvent.input(box);
    await userEvent
      .setup({ document })
      .click(page.getByRole("button", { name: "排队发送" }));
    await waitFor(() => expect(dispatches).toHaveLength(1));
    there.running = false;
    if (then === "没收下") {
      await page.findByText(/帮我查库存/);
      await page.findByRole("button", { name: /重试发送/ });
      return;
    }
    await waitFor(() => expect(runs).toHaveLength(2), { timeout: 15_000 });
    expect(said(runs[1])?.at(-1)).toBe("发完把合同也寄给他");
  }, 30_000);

test("排着的一句在等别处的活，后来一直问不到服务器：按停止、移除排着的以后，再打的一句发得出去", async () => {
  const page = open();
  await waitingElsewhere(page);
  taken = () => null;
  page.getByRole("button", { name: "停止员工" }).click();
  await waitFor(() => expect(stops).toHaveLength(1));
  page.getByRole("button", { name: /移除排队消息/ }).click();
  await waitFor(() => expect(page.queryByText("排队中")).toBeNull());
  await say(page, "再来一句");
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(said(runs[1])?.at(-1)).toBe("再来一句");
}, 20_000);

for (const when of ["还在别的窗口手里", "刚收了尾、还没问清楚"])
  test(`前一句由别的窗口重发，${when}时再打一句按发送：接着排，不把它打断`, async () => {
    const page = open();
    await refusedWithOneBehind(page);
    taken = async (ids) => {
      await settle(2_500);
      return {
        running: true,
        taken: ids.filter((id) => id === "sent-again-elsewhere"),
      };
    };
    const key = resentElsewhere();
    await settle(300);
    if (when !== "还在别的窗口手里") anotherWindow(key, null);
    await say(page, "顺便问下几点了");
    await waitFor(() => expect(page.getAllByText("排队中")).toHaveLength(2));
    await settle(3_000);
    expect(runs).toHaveLength(1);
  }, 20_000);

test("前一句没收下、在这里重发了、好好做完了，这时问不到服务器：排着的一句马上发，不再等", async () => {
  const page = open();
  const retry = await refusedWithOneBehind(page);
  let done: () => void = () => undefined;
  answerRun = (input) =>
    runs.length > 2
      ? finished(input)
      : new Promise((resolve) => {
          done = () => resolve(finished(input));
        });
  retry.click();
  await waitFor(() => expect(runs).toHaveLength(2));
  await settle(200);
  taken = () => null;
  done();
  await waitFor(() => expect(runs).toHaveLength(3), { timeout: 2_500 });
  expect(said(runs[2])?.at(-1)).toBe("发完把合同也寄给他");
}, 15_000);

for (const from of ["通话里交代的", "输入框里发的"])
  test(`${from}一件正在做、后面排着一句，别的窗口又说了一句、把它顶掉了：先问清楚，那边做完才发`, async () => {
    const call = onTheCall();
    try {
      const page = open();
      await page.findByText(opening.content);
      const line = supersedable();
      answerRun = line.answer;
      if (from === "通话里交代的") void call.asks("查一下库存");
      else await say(page, "查一下库存");
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, "查完告诉我", "排队发送");
      await page.findByText("排队中");
      let running = true;
      taken = (ids) => ({ running, taken: ids });
      answerRun = finished;
      line.end();
      await settle(1_500);
      expect(runs).toHaveLength(1);
      await page.findByText("排队中");
      expect(page.queryByText(/刚才断了一下/)).toBeNull();
      // 那边还在做：这时再打的一句接着排，不把那边的打断。
      page.getByRole("button", { name: "停止员工" });
      await say(page, "顺便问下几点了", "排队发送");
      await settle(1_500);
      expect(runs).toHaveLength(1);
      running = false;
      await waitFor(() => expect(runs).toHaveLength(2), { timeout: 10_000 });
      expect(said(runs[1])?.at(-1)).toBe("查完告诉我\n顺便问下几点了");
    } finally {
      call.over();
    }
  }, 30_000);

test("前一句没收下、后面排着一句，通话里一件正在做时，别的窗口重发了前一句、顶掉了它：排着的不顶掉重发的那一句", async () => {
  const call = onTheCall();
  try {
    const page = open();
    await refusedWithOneBehind(page);
    const line = supersedable();
    answerRun = line.answer;
    void call.asks("再查一下库存");
    await waitFor(() => expect(runs).toHaveLength(2));
    taken = (ids) => ({
      running: true,
      taken: ids.filter((id) => id === "sent-again-elsewhere"),
    });
    const key = resentElsewhere();
    await settle(200);
    answerRun = finished;
    line.end();
    await settle(1_500);
    // 那边收了尾，那一句从这里的单子上没了，员工还在做。
    anotherWindow(key, null);
    await settle(1_500);
    expect(runs).toHaveLength(2);
    await page.findByText("排队中");
  } finally {
    call.over();
  }
}, 20_000);

test("点名交给了别的员工、对方正在做，后面排着一句：安静地等，不说刚才断了一下，也不说是这位员工收到了", async () => {
  const page = open();
  await page.findByText(opening.content);
  const accepted = Promise.withResolvers<void>();
  beforeDispatched = () => accepted.promise;
  let running = true;
  taken = (ids) => ({ running, taken: ids });
  const box = page.getByRole("textbox", { name: "消息" });
  box.innerHTML =
    '<span contenteditable="false" data-chip-trigger="@" data-chip-value="other-bot" data-chip-display="小李">@小李</span> 帮我查库存';
  fireEvent.input(box);
  await userEvent
    .setup({ document })
    .click(page.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(dispatches).toHaveLength(1));
  await say(page, "今天几号", "排队发送");
  await page.findByText("排队中");
  accepted.resolve();
  await settle(1_500);
  expect(runs).toHaveLength(0);
  expect(page.queryByText(/刚才断了一下/)).toBeNull();
  await say(page, "还有几点了", "排队发送");
  await settle(1_500);
  expect(runs).toHaveLength(0);
  running = false;
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  expect(said(runs[0])?.at(-1)).toBe("今天几号\n还有几点了");
}, 30_000);

for (const then of ["连不上", "没收到", "收到了"])
  test(`按了停止，服务器一直没有回音，后来断了、问它${then}：这句话不会悄悄没了`, async () => {
    const words = "给全部客户发报价，附上新的价目表";
    let broken: () => void = () => undefined;
    answerRun = () =>
      new Promise((_resolve, reject) => {
        broken = () => reject(new TypeError("Failed to fetch"));
      });
    taken = (ids) => {
      if (then === "连不上") return null;
      if (then === "没收到") return {};
      stored = [opening, { id: ids[0] ?? "", role: "user", content: words }];
      return { taken: ids };
    };
    const page = open();
    await page.findByText(opening.content);
    await say(page, words);
    await waitFor(() => expect(runs).toHaveLength(1));
    (await page.findByRole("button", { name: "停止员工" })).click();
    await waitFor(() => expect(stops).toHaveLength(1));
    broken();
    if (then === "没收到")
      await page.findByRole("button", { name: /重试发送/ });
    const unheard = /你按了停止，服务器一直没有回音/;
    if (then === "连不上") await page.findByText(unheard);
    else await waitFor(() => expect(page.queryByText(unheard)).toBeNull());
    await settle(300);
    expect(page.getAllByText(words)).toHaveLength(1);
    expect(page.queryByText(/刚才断了一下|没等到员工的回话/)).toBeNull();

    page.unmount();
    const back = open();
    await back.findByText(opening.content);
    await waitFor(() => expect(back.getAllByText(words)).toHaveLength(1));
    expect(runs).toHaveLength(1);
  }, 15_000);

test("在抽屉里答了员工的问题，问题已经关了、服务器太忙没接着做：答的话列成未发送，重发了员工就收到", async () => {
  inbox = {
    questions: [
      {
        id: "q1",
        botId: "lost-bot",
        channelId: channel.id,
        threadId: channel.threadId,
        question: "去哪个城市？",
        parts: [{ header: "城市", question: "去哪个城市？" }],
        createdAt: "2026-12-26T00:00:00.000Z",
      } as { id: string },
    ],
  };
  answerRun = busyServer;
  const page = open();
  const user = userEvent.setup({ document });
  await user.type(
    await page.findByRole("textbox", { name: /城市，用你自己的话回答/ }),
    "芝加哥，预算三千",
  );
  await user.click(page.getByRole("button", { name: "发送回答" }));

  const retry = await page.findByRole("button", { name: /重试发送/ });
  expect(page.getAllByText(/芝加哥，预算三千/)).toHaveLength(1);
  expect(runs).toHaveLength(1);
  answerRun = finished;
  retry.click();
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(String(said(runs[1])?.at(-1))).toContain("芝加哥，预算三千");
  await waitFor(() =>
    expect(unsentAt({ accountId: "user-a", channelId: channel.id })).toEqual(
      [],
    ),
  );
});

/** 对话里卡片上的按钮：按下去就是替本人说一句。 */
function onACard() {
  let press: (words: string) => void = () => {
    throw new Error("还没有画出来");
  };
  const hook = spyOn(conversation, "ConversationProvider").mockImplementation(
    ({ ask, children }) => {
      press = ask;
      return <>{children}</>;
    },
  );
  return {
    press: (words: string) => press(words),
    over: () => hook.mockRestore(),
  };
}

test("员工忙着时按了卡片上的按钮，没有接：不拦着先排的那一句", async () => {
  const card = onACard();
  try {
    let release: () => void = () => undefined;
    answerRun = (input) =>
      new Promise((resolve) => {
        release = () => resolve(finished(input));
      });
    const page = open();
    await page.findByText(opening.content);
    await say(page, "给全部客户发报价");
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "发完告诉我", "排队发送");
    await page.findByText("排队中");
    card.press("先帮我招一个会计");
    await page.findByText(/这位员工还在忙/);

    answerRun = finished;
    release();
    await waitFor(() => expect(runs).toHaveLength(2));
    expect(said(runs[1])).toEqual(["给全部客户发报价", "发完告诉我"]);
    // 没接的那一句还列着，由本人决定。
    page.getByText("先帮我招一个会计");
  } finally {
    card.over();
  }
});

test("还没弄清上一句收到没有时按了卡片上的按钮：说没有发，不说员工在忙；上一句没送到，排着的照样等它", async () => {
  const card = onACard();
  const call = onTheCall();
  try {
    const line = held();
    answerRun = line.answer;
    taken = () => null;
    const page = open();
    await page.findByText(opening.content);
    await say(page, "把报价发给客户");
    await waitFor(() => expect(runs).toHaveLength(1));
    await say(page, "发完告诉我", "排队发送");
    answerRun = finished;
    line.cut();
    await page.findByText(/网络断了/);

    card.press("先帮我招一个会计");
    await page.findByText(/还没弄清上一句话员工收到没有/);
    expect(page.queryByText(/这位员工还在忙/)).toBeNull();
    const told = await call.asks("再查一下库存");
    expect(told).toContain("not known yet");
    expect(told).toContain("not sent");
    expect(told).not.toContain("stop button");

    taken = () => ({});
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        expect(page.getAllByRole("button", { name: /重试发送/ }).length).toBe(
          2,
        ),
      { timeout: 8_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(runs).toHaveLength(1);
    await page.findByText("排队中");
  } finally {
    call.over();
    card.over();
  }
}, 25_000);

for (const from of ["新对话的第一句", "卡片上的按钮"])
  test(`${from}被服务器说明原因退回：排着的下一句先等问清楚，没收下就不带着它走`, async () => {
    const card = onACard();
    try {
      const first = "把报价发给客户";
      let refuse: () => void = () => undefined;
      answerRun = (input) =>
        new Promise((resolve) => {
          refuse = () =>
            resolve(
              sse([
                started(input),
                { type: "RUN_ERROR", message: "没有可用的模型。" },
              ]),
            );
        });
      taken = async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return {};
      };
      if (from === "新对话的第一句") {
        stored = [];
        stashFirstMessage(channel.id, first);
      }
      const page = open();
      if (from === "卡片上的按钮") {
        await page.findByText(opening.content);
        card.press(first);
      }
      await waitFor(() => expect(runs).toHaveLength(1));
      await say(page, "发完告诉我", "排队发送");
      await page.findByText("排队中");
      answerRun = finished;
      refuse();
      await page.findByRole("button", { name: /重试发送/ });
      await settleReactWork();
      expect(runs).toHaveLength(1);
      await page.findByText("排队中");

      (await page.findByRole("button", { name: /重试发送/ })).click();
      await waitFor(() => expect(runs).toHaveLength(3));
      expect(said(runs[1])?.at(-1)).toBe(first);
      expect(said(runs[2])).toEqual([first, "发完告诉我"]);
    } finally {
      card.over();
    }
  }, 15_000);

test("重新打开时还在确认的一句，后来知道没送到、在跑的是别的一轮：不再说正在确认，也不给停止按钮", async () => {
  const here = { accountId: "user-a", channelId: channel.id };
  keepUnsent(
    here,
    newUnsent({
      text: "把报价发给客户",
      status: "checking",
      sentAs: ["sent-before"],
    }),
    false,
  );
  taken = (ids) => ({ running: true, arriving: ids });
  const page = open();
  await page.findByText(/正在确认.*收到你的话没有/);
  taken = () => ({ running: true });
  await page.findByRole("button", { name: /重试发送/ }, { timeout: 8_000 });
  await waitFor(() =>
    expect(page.queryByText(/正在确认.*收到你的话没有/)).toBeNull(),
  );
  expect(page.queryByRole("button", { name: "停止员工" })).toBeNull();
}, 15_000);

test("重新打开时还在确认的一句，后来知道没送到：这时排在它后面的不丢下它自己先走", async () => {
  keepUnsent(
    { accountId: "user-a", channelId: channel.id },
    newUnsent({
      text: "把合同里的甲方改成新公司",
      status: "checking",
      sentAs: ["sent-before"],
    }),
    false,
  );
  taken = (ids) => ({ running: true, arriving: ids });
  const page = open();
  await page.findByText(/正在确认.*收到你的话没有/);
  await say(page, "改好发给客户", "排队发送");
  await page.findByText("排队中");
  taken = () => ({});
  const retry = await page.findByRole(
    "button",
    { name: /重试发送/ },
    { timeout: 8_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(runs).toHaveLength(0);
  retry.click();
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(runs.map((run) => said(run)?.at(-1))).toEqual([
    "把合同里的甲方改成新公司",
    "改好发给客户",
  ]);
}, 20_000);
