import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import type { Message, RunAgentInput } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  CopilotKitProvider as ChatRuntimeProvider,
  useFrontendTool,
  useRenderTool,
} from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { type InfiniteData, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HISTORY_UNREAD } from "@xiongbao/shared/history-unread";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { z } from "zod";
import { ChannelChat } from "@/components/channels/channel-chat";
import { authKeys } from "@/lib/auth/queries";
import {
  type AgentChannel,
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import { unsentAt } from "@/lib/channels/unsent";
import { ComputerTools } from "@/lib/copilot/computer-tools";
import { useConversation } from "@/lib/copilot/conversation";
import { ServerComputerToolsProvider } from "@/lib/copilot/server-computer-tools";
import { deploymentKeys } from "@/lib/deployment/queries";
import {
  currentQuotaGuidance,
  dismissQuotaGuidance,
  subscribeQuotaGuidance,
} from "@/lib/quota/guidance";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * 一轮在服务器上跑着、这一页听不到它：网络断了一下，或者是别的页面开的。这一页要自己接回去，接着看它边做
 * 边写；接不上时说清楚它还在做，问到做完为止。打的字排队等它，绝不再开一轮把它掐断。
 *
 * 下面的「服务器」照真的来：一个对话一本流水，`/connect` 先清空再把流水从头放一遍，这一轮还在跑就接着
 * 往下放，跑完才关。
 */

const NativeResponse = globalThis.Response;
const channel: AgentChannel = {
  id: "rejoin-channel",
  name: "小熊",
  agentIds: ["rejoin-bot"],
  threadId: "rejoin-thread",
  active: true,
  lastMessageAt: "2026-12-26T00:00:00.000Z",
};
const place = { accountId: "user-a", channelId: channel.id };

type Event = { type: string; [key: string]: unknown };
type Stream = { send(event: Event): void; end(): void; cut(): void };

/** 对话的流水、正在跑的那一轮、听着的页面。 */
let log: Event[] = [];
let running: string | null = null;
let streams = new Set<Stream>();
let online = true;
/** 页面开的每一轮；接回来的次数；按停止的次数；问了几次还在不在跑。 */
let runs: RunAgentInput[] = [];
let connects = 0;
let stops = 0;
let asks = 0;
/** 问的次数，没问到的也算；问了不给答案，只给这个状态；答过「没有在跑」以后服务器上接着发生的事。 */
let tried = 0;
let turnsDown: number | null = null;
let onIdle: (() => void) | null = null;
/** 这一轮在另一台服务器上跑：接过去只有它以前的历史，一放完就关。 */
let elsewhereServer = false;
/** 服务器不收这一句：前一件还在做。 */
let refuses: string | null = null;
/** 话到了服务器，回音没到就断了；服务器还在准备，说它在路上。 */
let onItsWay: RunAgentInput | null = null;
/** 服务器说有一轮，还没有东西可接。 */
let preparing = false;
/** 发一句就断，没到服务器。这时还可以顺手做点别的。 */
let losesIt: (() => void) | null = null;
/** 服务器答话，就是接不上。 */
let joinFails = false;
/** 重新读对话读到的。 */
let stored: Message[] = [];
/** 接过来以后历史要等一会儿才到：给了就等它。 */
let historyAfter: Promise<void> | undefined;
/** 接过去的请求，等它放行才有回音，按次序一次一个：没有的就马上答。 */
let connectAfter: (Promise<void> | undefined)[] = [];
/** 网慢：每一次接过去都晚这么久才有回音。 */
let connectTakesMs = 0;
/** 服务器这会儿读不出以前的内容（`history-unread.ts`）。 */
let historyDown = false;
/** 发一句，请求还在路上。 */
let runAfter: Promise<void> | undefined;
let originalFetch: typeof fetch;

function stream(open: (stream: Stream) => unknown): Response {
  const encode = (event: Event) =>
    new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  return new NativeResponse(
    new ReadableStream({
      start(controller) {
        const one: Stream = {
          send: (event) => controller.enqueue(encode(event)),
          end: () => {
            streams.delete(one);
            controller.close();
          },
          cut: () => {
            streams.delete(one);
            controller.error(new TypeError("network error"));
          },
        };
        open(one);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const emit = (...events: Event[]) => {
  for (const event of events) {
    log.push(event);
    for (const one of streams) one.send(event);
  }
};
const startRun = (runId: string, input: Record<string, unknown>) => {
  running = runId;
  emit({ type: "RUN_STARTED", threadId: channel.threadId, runId, input });
};
const endRun = () => {
  const runId = running;
  emit({ type: "RUN_FINISHED", threadId: channel.threadId, runId });
  running = null;
  for (const one of streams) one.end();
};
const goOffline = () => {
  online = false;
  for (const one of streams) one.cut();
};
const goOnline = () => {
  online = true;
  window.dispatchEvent(new Event("online"));
};
/** 正在放的流不再来东西，也不报错、不关上；别的请求都通。 */
const goQuiet = () => streams.clear();
/** 一段话，或者一段话的开头、后面的。 */
const say = (messageId: string, text: string, part: "all" | "open" | "more") =>
  emit(
    ...(part === "more"
      ? []
      : [{ type: "TEXT_MESSAGE_START", messageId, role: "assistant" }]),
    { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text },
    ...(part === "open" ? [] : [{ type: "TEXT_MESSAGE_END", messageId }]),
  );
const writeFile = (toolCallId: string, parentMessageId: string) =>
  emit(
    {
      type: "TOOL_CALL_START",
      toolCallId,
      toolCallName: "computer_run_command",
      parentMessageId,
    },
    {
      type: "TOOL_CALL_ARGS",
      toolCallId,
      delta: JSON.stringify({ command: `write ${toolCallId}` }),
    },
    { type: "TOOL_CALL_END", toolCallId },
  );
/** 要网页自己做的一步：见 `LookAround`。 */
const looksAround = (parentMessageId: string) =>
  emit(
    {
      type: "TOOL_CALL_START",
      toolCallId: "look",
      toolCallName: "look_around",
      parentMessageId,
    },
    { type: "TOOL_CALL_ARGS", toolCallId: "look", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "look" },
  );
/** 服务器在一轮收尾前报的「本轮产物」：不是消息，只在流水里。 */
const produced = (path: string) =>
  emit({
    type: "CUSTOM",
    name: "computer.turn_artifacts",
    value: {
      botId: "rejoin-bot",
      files: [{ path, bytes: 12, modifiedMs: 1, change: "new" }],
      scanned: 1,
      scanTruncated: false,
      omitted: 0,
    },
  });
const wrote = (toolCallId: string) =>
  emit({
    type: "TOOL_CALL_RESULT",
    toolCallId,
    messageId: `result-${toolCallId}`,
    content: JSON.stringify({ exitCode: 0, stdout: "ok" }),
  });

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
      if (pathname.endsWith("/taken")) tried += 1;
      if (!online) throw new TypeError("Failed to fetch");
      if (pathname === "/api/agents")
        return NativeResponse.json({ agents: [] });
      if (pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      if (pathname === "/api/agents/rejoin-bot")
        return NativeResponse.json({
          agent: { id: "rejoin-bot", visibility: "public", canManage: true },
        });
      if (pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (pathname === "/api/plugins/for/rejoin-bot")
        return NativeResponse.json({ skills: [], tools: [] });
      if (pathname === "/api/components/for-agent/rejoin-bot")
        return NativeResponse.json({ components: [] });
      if (pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: {
            "rejoin-bot": { description: "Fixture", capabilities: {} },
          },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (pathname.endsWith("/connect")) {
        connects += 1;
        if (joinFails) throw new TypeError("Failed to fetch");
        await connectAfter.shift();
        await new Promise((resolve) => setTimeout(resolve, connectTakesMs));
        return stream(async (one) => {
          if (historyDown) {
            one.send({ type: "RUN_ERROR", message: HISTORY_UNREAD });
            return one.end();
          }
          one.send({ type: "MESSAGES_SNAPSHOT", messages: [] });
          await historyAfter;
          const begun = log.findLastIndex((e) => e.type === "RUN_STARTED");
          const away = running !== null && elsewhereServer;
          for (const event of away ? log.slice(0, begun) : log) one.send(event);
          if (running === null || away) one.end();
          else streams.add(one);
        });
      }
      if (pathname.endsWith("/run")) {
        const request =
          input instanceof Request ? input : new Request(url, init);
        const body = RunAgentInputSchema.parse(await request.json());
        runs.push(body);
        await runAfter;
        if (losesIt) {
          losesIt();
          throw new TypeError("Failed to fetch");
        }
        return stream((one) => {
          if (refuses !== null) {
            one.send({ type: "RUN_ERROR", message: refuses });
            return one.end();
          }
          streams.add(one);
          startRun(body.runId, body);
        });
      }
      if (pathname.includes("/stop/")) {
        stops += 1;
        endRun();
        return NativeResponse.json({ stopped: true });
      }
      if (pathname.endsWith("/taken")) {
        asks += 1;
        if (turnsDown !== null)
          return NativeResponse.json(
            { error: "核对过于频繁，请稍后再试。" },
            { status: turnsDown },
          );
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        const known = log.flatMap(
          (event) =>
            (event.input as RunAgentInput | undefined)?.messages.map(
              ({ id }) => id,
            ) ?? [],
        );
        const arriving = ids.filter(
          (id) =>
            !known.includes(id) &&
            onItsWay?.messages.some((message) => message.id === id),
        );
        const going = running !== null || preparing || arriving.length > 0;
        if (!going) queueMicrotask(() => onIdle?.());
        return NativeResponse.json({
          running: going,
          taken: ids.filter((id) => known.includes(id)),
          arriving,
          unclear: false,
          gone: [],
        });
      }
      if (/\/threads\/[^/]+\/messages$/.test(pathname))
        return historyDown
          ? NativeResponse.json({ error: "down" }, { status: 503 })
          : NativeResponse.json({ messages: stored });
      return NativeResponse.json(
        { error: "not in the fixture" },
        { status: 404 },
      );
    },
    { preconnect() {} },
  );
});

/** 侧栏名册里这个对话忙不忙：服务器推给每一个开着的页面。 */
function rosterSays(busy: boolean) {
  queryClient.setQueryData<InfiniteData<ChannelPage>>(channelKeys.list(), {
    pages: [
      {
        channels: [
          {
            ...channel,
            summary: null,
            lastMessage: null,
            lastMessageAgentId: null,
            createdAt: channel.lastMessageAt ?? "",
            pinned: false,
            lastReadAt: null,
            busy,
          } satisfies ChannelSummary,
        ],
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });
}

beforeEach(() => {
  log = [];
  running = null;
  streams = new Set();
  online = true;
  elsewhereServer = false;
  historyAfter = undefined;
  connectAfter = [];
  connectTakesMs = 0;
  historyDown = false;
  runAfter = undefined;
  tried = 0;
  turnsDown = null;
  onIdle = null;
  refuses = null;
  onItsWay = null;
  preparing = false;
  losesIt = null;
  joinFails = false;
  stored = [];
  runs = [];
  connects = 0;
  stops = 0;
  asks = 0;
  sessionStorage.clear();
  localStorage.clear();
  queryClient.clear();
  queryClient.setQueryData(authKeys.currentUser(), {
    id: place.accountId,
    email: "a@example.test",
    role: "user",
    onboarding: null,
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: false,
    selfHostBanner: false,
    localEvaluation: false,
    edition: "team",
    chatServerComputerTools: true,
  });
  rosterSays(false);
  startRun("before", {
    threadId: channel.threadId,
    runId: "before",
    messages: [{ id: "hello", role: "user", content: "你好" }],
  });
  say("opening", "你好，我是小熊。", "all");
  endRun();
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

/** 页面自己答的工具：用到它的一轮是好几趟，答完再跑下一趟。 */
function LookAround() {
  useFrontendTool({
    name: "look_around",
    description: "Look at the page.",
    parameters: z.object({}),
    handler: async () => "看过了。",
  });
  useRenderTool({
    name: "offer_button",
    parameters: z.object({}),
    render: () => <CardButton />,
  });
  return null;
}
/** 员工画的卡片上的按钮，按一下就替人说一句。 */
function CardButton() {
  const conversation = useConversation();
  return (
    <button type="button" onClick={() => conversation?.ask("按钮说的话")}>
      卡片按钮
    </button>
  );
}

const open = async () => {
  const page = render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <ServerComputerToolsProvider value>
          <ComputerTools />
          <LookAround />
          <ChannelChat channel={channel} runtimeAgentId="rejoin-bot" />
        </ServerComputerToolsProvider>
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
  // 正在跑的一轮先放完历史，过了接上的时限才画出来。
  await page.findByText("你好，我是小熊。", undefined, { timeout: 4_000 });
  return page;
};
type Page = Awaited<ReturnType<typeof open>>;
async function type(page: Page, text: string, button = "发送消息") {
  const user = userEvent.setup({ document });
  await user.type(page.getByRole("textbox", { name: "消息" }), text);
  await user.click(page.getByRole("button", { name: button }));
}
/** 断了、还没连上时写的那句。 */
const CUT = /网络断了，正在连回去。小熊可能还在做/;
const stopButton = (page: Page) =>
  page.queryByRole("button", { name: "停止员工" });
const asked = (input: RunAgentInput | undefined) =>
  input?.messages.filter(({ role }) => role === "user").map((m) => m.content);
/** 人在页面上看到的全部文字。 */
const seen = (page: Page) => page.container.textContent ?? "";

/** 派一件活，员工写了第一封、话说到一半。 */
async function halfway() {
  const page = await open();
  await type(page, "写两封信");
  await waitFor(() => expect(runs).toHaveLength(1));
  await act(async () => {
    say("step-1", "先写第一封。", "all");
    writeFile("call-1", "step-1");
    wrote("call-1");
    say("step-2", "第一封写好了，", "open");
  });
  await page.findByText(/第一封写好了，/);
  return page;
}
/** 剩下的那一半。 */
function finish() {
  say("step-2", "接着写第二封。", "more");
  writeFile("call-2", "step-2");
  wrote("call-2");
  say("step-3", "两封都写好了。", "all");
  produced("/workspace/第二封.txt");
  endRun();
}
/** 连上，等这一页接回正在跑的那一轮。 */
async function rejoined(page: Page) {
  await act(async () => goOnline());
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 4_000 });
  await waitFor(() => expect(stopButton(page)).toBeTruthy());
}

test("断了一下：说它还在做，没有红字和英文，不列成没发出去；连上就接着显示，能停，不重复", async () => {
  const page = await halfway();
  await act(async () => goOffline());

  await page.findByText(
    "网络断了，正在连回去。小熊可能还在做，先不用重发，连上以后会接着显示。",
  );
  expect(seen(page)).not.toMatch(/没等到|没有发出去|Failed|network|Error/);
  expect(page.queryByRole("alert")).toBeNull();
  expect(page.getByText(/第一封写好了，/)).toBeTruthy();
  expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
  // 还没问到服务器以前，不说它没送到，也不说送到了。
  expect(unsentAt(place).map(({ status }) => status)).toEqual(["checking"]);
  expect(stopButton(page)).toBeNull();

  await rejoined(page);
  expect(page.queryByText(CUT)).toBeNull();
  // 服务器说收到了，存着的那一行马上就没了。
  expect(unsentAt(place)).toEqual([]);
  // 边做边写，不是等做完才出来。
  await act(async () =>
    emit({ type: "TEXT_MESSAGE_CONTENT", messageId: "step-2", delta: "马上" }),
  );
  await page.findByText(/第一封写好了，马上/);

  await act(async () => finish());
  await page.findByText("两封都写好了。");
  await waitFor(() => expect(stopButton(page)).toBeNull());
  expect(page.getAllByText("写两封信")).toHaveLength(1);
  expect(page.getAllByText("先写第一封。")).toHaveLength(1);
  expect(page.getAllByText("两封都写好了。")).toHaveLength(1);
  expect(runs).toHaveLength(1);
  await waitFor(() => expect(unsentAt(place)).toEqual([]));
}, 20_000);

test("断线时做完的步骤和本轮产物也补上，和刷新后看到的一样", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  finish();
  await act(async () => goOnline());

  await page.findByText("两封都写好了。", undefined, { timeout: 4_000 });
  await page.findByText(/第二封\.txt/);
  await waitFor(() => expect(page.queryByText(/还在做/)).toBeNull());
  expect(page.queryByRole("alert")).toBeNull();
  const unrefreshed = seen(page);
  page.unmount();
  queryClient.removeQueries({ queryKey: channelKeys.detail(channel.id) });
  const refreshed = await open();
  await refreshed.findByText(/第二封\.txt/);
  await waitFor(() => expect(seen(refreshed)).toBe(unrefreshed));
  expect(runs).toHaveLength(1);
}, 20_000);

test("断着的时候又打了一句：排队等它，接回来也不掐断，做完才发", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  await type(page, "再加一封给财务", "排队发送");
  await rejoined(page);
  await settleReactWork();
  expect(runs).toHaveLength(1);

  await act(async () => finish());
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 4_000 });
  expect(asked(runs[1])?.slice(-2)).toEqual(["写两封信", "再加一封给财务"]);
  await act(async () => endRun());
}, 20_000);

test("断着的时候按卡片上的按钮：不再开一轮去掐断它，那句话列着等人重发", async () => {
  const page = await halfway();
  await act(async () =>
    emit(
      {
        type: "TOOL_CALL_START",
        toolCallId: "offer",
        toolCallName: "offer_button",
        parentMessageId: "step-2",
      },
      { type: "TOOL_CALL_ARGS", toolCallId: "offer", delta: "{}" },
      { type: "TOOL_CALL_END", toolCallId: "offer" },
      {
        type: "TOOL_CALL_RESULT",
        toolCallId: "offer",
        messageId: "offered",
        content: "ok",
      },
    ),
  );
  const button = await page.findByRole("button", { name: "卡片按钮" });
  await act(async () => goOffline());
  await page.findByText(CUT);
  online = true;
  await act(async () => button.click());
  await waitFor(() =>
    expect(unsentAt(place)).toMatchObject([
      { text: "按钮说的话", status: "unsent" },
    ]),
  );
  expect(runs).toHaveLength(1);
}, 20_000);

test("接回来的时候对话不闪空，历史还在路上就照原来的画着", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  let arrive = () => {};
  historyAfter = new Promise((resolve) => {
    arrive = resolve;
  });
  await act(async () => goOnline());
  await waitFor(() => expect(connects).toBe(2), { timeout: 4_000 });
  await settleReactWork();
  expect(page.getAllByText("写两封信")).toHaveLength(1);
  expect(page.getAllByText(/第一封写好了，/)).toHaveLength(1);
  arrive();
  await waitFor(() => expect(streams.size).toBe(1));
  await act(async () => finish());
  await page.findByText("两封都写好了。");
  expect(page.getAllByText("写两封信")).toHaveLength(1);
}, 20_000);

test("接着又断了一次：再接一次", async () => {
  const page = await halfway();
  for (let times = 0; times < 2; times += 1) {
    await act(async () => goOffline());
    await page.findByText(CUT);
    expect(page.getByText(/第一封写好了，/)).toBeTruthy();
    // 连不上的时候按了也停不了，不摆出来。
    await waitFor(() => expect(stopButton(page)).toBeNull());
    await rejoined(page);
  }
  await act(async () => finish());
  await page.findByText("两封都写好了。");
  expect(page.getAllByText("先写第一封。")).toHaveLength(1);
  expect(runs).toHaveLength(1);
}, 20_000);

test("断了又好，浏览器没有发觉：自己隔一会儿去问，问到了存着的那一行也马上没了", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  expect(unsentAt(place).map(({ status }) => status)).toEqual(["checking"]);
  online = true;
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 4_000 });
  expect(unsentAt(place)).toEqual([]);
  await act(async () => finish());
  await page.findByText("两封都写好了。");
  expect(runs).toHaveLength(1);
}, 20_000);

test("接回来以后按停止：停的是正在跑的那一轮，不说出错", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await rejoined(page);
  await userEvent.setup({ document }).click(stopButton(page) as HTMLElement);
  await waitFor(() => expect(stops).toBe(1));
  await waitFor(() => expect(page.queryByText(/还在做/)).toBeNull(), {
    timeout: 4_000,
  });
  expect(stopButton(page)).toBeNull();
  expect(page.queryByRole("alert")).toBeNull();
  expect(runs).toHaveLength(1);
}, 20_000);

test("连接悄悄关上，有一步还没做完：不替它交空结果，也不再开一轮", async () => {
  const page = await open();
  await type(page, "写两封信");
  await waitFor(() => expect(runs).toHaveLength(1));
  await act(async () => {
    say("step-1", "先写第一封。", "all");
    writeFile("call-1", "step-1");
  });
  await page.findByText("先写第一封。");
  await act(async () => {
    for (const one of streams) one.end();
  });
  await waitFor(() => expect(connects + runs.length).toBe(3), {
    timeout: 4_000,
  });
  expect(runs).toHaveLength(1);
  // 没做完的一步照样写着在做，不写成做完了、没有输出。
  const stillGoing = () => {
    expect(seen(page)).toMatch(/正在运行/);
    expect(seen(page)).not.toMatch(/退出码|没有输出/);
  };
  stillGoing();
  // 接回来的那一次也悄悄关上，这回一时连不上。
  await waitFor(() => expect(streams.size).toBe(1));
  await act(async () => {
    for (const one of streams) one.end();
    online = false;
  });
  await page.findByText(CUT);
  stillGoing();
  await act(async () => goOnline());
  await waitFor(() => expect(connects).toBe(3), { timeout: 6_000 });
  stillGoing();
  expect(runs).toHaveLength(1);
  await act(async () => {
    wrote("call-1");
    say("step-3", "两封都写好了。", "all");
    endRun();
  });
  await page.findByText("两封都写好了。");
  expect(runs).toHaveLength(1);
}, 25_000);

test("一轮里的后一趟断了：也接回去，不当成做完了", async () => {
  const page = await open();
  await type(page, "看一眼页面");
  await waitFor(() => expect(runs).toHaveLength(1));
  await act(async () => {
    say("look-1", "我看一眼。", "all");
    looksAround("look-1");
    endRun();
  });
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 4_000 });
  await act(async () => say("look-2", "看到了，", "open"));
  await page.findByText(/看到了，/);
  await act(async () => goOffline());
  await page.findByText(CUT);
  expect(page.queryByRole("alert")).toBeNull();
  expect(seen(page)).not.toMatch(/没等到|没有发出去/);
  await rejoined(page);
  await act(async () => {
    say("look-2", "没什么问题。", "more");
    endRun();
  });
  await page.findByText("看到了，没什么问题。");
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 4_000 });
  expect(runs).toHaveLength(2);
}, 20_000);

test.each([
  ["名册说在忙", true],
  ["名册还没说", false],
])(
  "打开页面时就在跑的那一轮，接着看的时候断了：一样接回去（%s）",
  async (_, known) => {
    begunElsewhere();
    say("pc-1", "正在写第一封，", "open");
    rosterSays(known);
    const page = await open();
    await page.findByText(/正在写第一封，/, undefined, { timeout: 4_000 });
    await act(async () => goOffline());
    await page.findByText(CUT);
    await rejoined(page);
    await act(async () => {
      say("pc-1", "写完了。", "more");
      endRun();
      rosterSays(false);
    });
    await page.findByText("正在写第一封，写完了。");
    await waitFor(() => expect(stopButton(page)).toBeNull(), {
      timeout: 4_000,
    });
    expect(runs).toHaveLength(0);
  },
  20_000,
);

test("接不上正在跑的那一轮：不反复去接，问到它做完再把写好的补上", async () => {
  elsewhereServer = true;
  const page = await halfway();
  await act(async () => goOffline());
  await act(async () => goOnline());
  await page.findByText(/你的话小熊收到了，还在做/, undefined, {
    timeout: 4_000,
  });
  const before = asks;
  await waitFor(() => expect(asks).toBeGreaterThan(before), { timeout: 6_000 });
  expect(connects).toBe(2);
  // 接过来的只有以前的历史：自己的话和它写到一半的都还在。
  expect(page.getAllByText("写两封信")).toHaveLength(1);
  expect(page.getByText(/第一封写好了，/)).toBeTruthy();
  await type(page, "做完告诉我", "排队发送");
  expect(runs).toHaveLength(1);
  await act(async () => finish());
  await page.findByText("两封都写好了。", undefined, { timeout: 6_000 });
  expect(page.queryByText(/还在做/)).toBeNull();
  await waitFor(() => expect(runs).toHaveLength(2));
  await act(async () => endRun());
}, 25_000);

/** 别的页面或手机上开了一轮。名册先说忙，服务器随后才有这一轮，真的就是这个次序。 */
const begunElsewhere = () =>
  startRun("elsewhere", {
    threadId: channel.threadId,
    runId: "elsewhere",
    messages: [
      { id: "hello", role: "user", content: "你好" },
      { id: "opening", role: "assistant", content: "你好，我是小熊。" },
      { id: "from-pc", role: "user", content: "电脑上派的活" },
    ],
  });

test("早就开着的页面，别处开了一轮：看得到它在做，能停，打的字排队，不掐断", async () => {
  const page = await open();
  expect(stopButton(page)).toBeNull();
  await act(async () => rosterSays(true));
  await settleReactWork();
  begunElsewhere();
  await waitFor(() => expect(stopButton(page)).toBeTruthy(), {
    timeout: 4_000,
  });
  await page.findByText("电脑上派的活");
  await act(async () => say("pc-1", "正在写第一封，", "open"));
  await page.findByText(/正在写第一封，/);

  await type(page, "手机上加的一句", "排队发送");
  await settleReactWork();
  expect(runs).toHaveLength(0);
  await act(async () => {
    emit(
      { type: "TEXT_MESSAGE_CONTENT", messageId: "pc-1", delta: "写完了。" },
      { type: "TEXT_MESSAGE_END", messageId: "pc-1" },
    );
    endRun();
    rosterSays(false);
  });
  await page.findByText("正在写第一封，写完了。");
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 4_000 });
  expect(asked(runs[0])).toEqual(["你好", "电脑上派的活", "手机上加的一句"]);
  await act(async () => endRun());
}, 20_000);

test("这一页还不知道别处在忙就发了，服务器没收：跟上正在跑的那一轮，不掐断它", async () => {
  const page = await open();
  await act(async () => rosterSays(true));
  // 问过几次都说没有，就不再问了；名册没变，真有了也不会再来叫。
  await waitFor(() => expect(asks).toBe(4), { timeout: 10_000 });
  begunElsewhere();
  refuses = "这位员工还在忙，这句话没有交给它。等它做完再发，或者先让它停下。";
  await type(page, "抢着发的一句");
  await page.findByText("电脑上派的活", undefined, { timeout: 4_000 });
  // 没收的那句话回到输入框里，再按一下是排队。
  expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe(
    "抢着发的一句",
  );
  expect(page.getByRole("button", { name: "排队发送" })).toBeTruthy();
  expect(runs).toHaveLength(1);
  expect(running).toBe("elsewhere");
  await act(async () => {
    say("pc-1", "做完了。", "all");
    endRun();
    rosterSays(false);
  });
  await page.findByText("做完了。");
  expect(runs).toHaveLength(1);
}, 30_000);

test("别处那一轮接着又来一轮：也跟着，不漏", async () => {
  const page = await open();
  begunElsewhere();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(stopButton(page)).toBeTruthy(), {
    timeout: 4_000,
  });
  await act(async () => {
    say("pc-1", "第一件做完了。", "all");
    endRun();
  });
  await page.findByText("第一件做完了。");
  startRun("elsewhere-2", {
    threadId: channel.threadId,
    runId: "elsewhere-2",
    messages: [{ id: "from-pc-2", role: "user", content: "电脑上派的第二件" }],
  });
  await page.findByText("电脑上派的第二件", undefined, { timeout: 8_000 });
  await waitFor(() => expect(stopButton(page)).toBeTruthy());
  await act(async () => {
    endRun();
    rosterSays(false);
  });
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 4_000 });
}, 25_000);

test("接回来时历史从头再放：以前那次额度用完的提示不再弹一遍", async () => {
  startRun("refused", { messages: [] });
  emit({
    type: "RUN_ERROR",
    message: "本月的次数用完了。",
    code: "quota_exceeded",
    rawEvent: {
      error: "本月的次数用完了。",
      code: "quota_exceeded",
      metric: "tasksPerMonth",
      used: 50,
      limit: 50,
      plan: "Free",
      upgradeUrl: "/plans",
    },
  });
  running = null;
  const unsubscribe = subscribeQuotaGuidance(() => undefined);
  try {
    const page = await open();
    dismissQuotaGuidance();
    begunElsewhere();
    await act(async () => rosterSays(true));
    await page.findByText("电脑上派的活", undefined, { timeout: 4_000 });
    expect(currentQuotaGuidance()).toBeNull();
    await act(async () => {
      endRun();
      rosterSays(false);
    });
  } finally {
    unsubscribe();
  }
}, 20_000);

test("名册说忙、服务器说这个对话里没有在跑的：页面不锁住，话照发", async () => {
  const page = await open();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(asks).toBeGreaterThan(0));
  await settleReactWork();
  expect(stopButton(page)).toBeNull();
  await type(page, "在吗");
  await waitFor(() => expect(runs).toHaveLength(1));
  await act(async () => endRun());
}, 20_000);

test("接回来以后它出错收尾：说员工已经开始了，不叫人照原话再发", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await rejoined(page);
  await act(async () => {
    emit({ type: "RUN_ERROR", message: "模型限流了，请稍后再试。" });
    running = null;
    for (const one of streams) one.end();
  });
  await page.findByText(
    "模型限流了，请稍后再试。这一轮员工已经开始了，先看看做到哪了，再决定要不要重新发送。",
    undefined,
    { timeout: 4_000 },
  );
  await waitFor(() => expect(stopButton(page)).toBeNull());
  expect(page.getByRole("textbox", { name: "消息" }).textContent).toBe("");
  expect(page.queryByRole("button", { name: /重试|重发/ })).toBeNull();
  expect(runs).toHaveLength(1);
}, 20_000);

test("刚发出去就断了，服务器说在路上：开工了才去接，接上就看得到", async () => {
  const page = await open();
  losesIt = () => {
    onItsWay = runs.at(-1) ?? null;
  };
  await type(page, "写两封信");
  await page.findByText(/正在确认小熊收到你的话没有/);
  await waitFor(() => expect(asks).toBeGreaterThan(2), { timeout: 4_000 });
  expect(connects).toBe(1);
  await act(async () => {
    const input = runs[0] as RunAgentInput;
    onItsWay = null;
    startRun(input.runId, { ...input });
    say("step-1", "先写第一封。", "all");
  });
  await page.findByText("先写第一封。", undefined, { timeout: 8_000 });
  expect(stopButton(page)).toBeTruthy();
  expect(connects).toBe(2);
  await act(async () => endRun());
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 4_000 });
  expect(page.getAllByText("写两封信")).toHaveLength(1);
  expect(unsentAt(place)).toEqual([]);
  expect(runs).toHaveLength(1);
}, 25_000);

test("后一趟到了服务器、这一页没听到就断了：连上时它已经做完，答话一出来，没等到回话那句就收掉", async () => {
  const page = await open();
  await type(page, "看一眼页面");
  await waitFor(() => expect(runs).toHaveLength(1));
  losesIt = () => {
    losesIt = null;
    online = false;
    const body = runs.at(-1) as RunAgentInput;
    startRun(body.runId, body);
    say("look-2", "看到了，没什么问题。", "all");
    endRun();
  };
  await act(async () => {
    say("look-1", "我看一眼。", "all");
    looksAround("look-1");
    endRun();
  });
  await page.findByText(/没等到员工的回话/, undefined, { timeout: 4_000 });
  await act(async () => goOnline());
  await page.findByText("看到了，没什么问题。", undefined, { timeout: 4_000 });
  await waitFor(() => expect(page.queryByText(/没等到/)).toBeNull());
  expect(stopButton(page)).toBeNull();
  expect(runs).toHaveLength(2);
}, 20_000);

test("别处开的一轮还在准备，接过去是空的：过一会儿再接，不是接一次就算了", async () => {
  const page = await open();
  preparing = true;
  await act(async () => rosterSays(true));
  await page.findByText("小熊正在忙，做完会出现在这里。");
  expect(stopButton(page)).toBeTruthy();
  await waitFor(() => expect(connects).toBe(3), { timeout: 4_000 });
  await act(async () => {
    begunElsewhere();
    preparing = false;
    say("pc-1", "正在写第一封，", "open");
  });
  await page.findByText(/正在写第一封，/, undefined, { timeout: 8_000 });
  await act(async () => {
    endRun();
    rosterSays(false);
  });
  // 接上以后一下子就做完了：听完了就放开，不当作又没接到，再等 4 秒。
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 2_500 });
}, 25_000);

test("一句没送到，这时别处正好开着一轮：这一句列成没发出去，那一轮照样跟上", async () => {
  const page = await open();
  losesIt = () => {
    begunElsewhere();
    rosterSays(true);
  };
  await type(page, "没送到的一句");
  await page.findByRole("button", { name: /重试发送/ });
  await page.findByText("电脑上派的活", undefined, { timeout: 4_000 });
  await waitFor(() => expect(stopButton(page)).toBeTruthy());
  expect(unsentAt(place)).toMatchObject([
    { text: "没送到的一句", status: "unsent" },
  ]);
  await act(async () => {
    say("pc-1", "做完了。", "all");
    endRun();
    rosterSays(false);
  });
  await page.findByText("做完了。");
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 4_000 });
  expect(runs).toHaveLength(1);
}, 20_000);

test("做完了、服务器也答话，就是接不上：改成读一遍，不一直占着", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  finish();
  stored = [
    { id: "hello", role: "user", content: "你好" },
    { id: "opening", role: "assistant", content: "你好，我是小熊。" },
    runs[0]?.messages.at(-1) as Message,
    { id: "step-3", role: "assistant", content: "两封都写好了。" },
  ];
  joinFails = true;
  await act(async () => goOnline());
  await page.findByText("两封都写好了。", undefined, { timeout: 8_000 });
  expect(page.getByText(/第一封写好了，/)).toBeTruthy();
  expect(page.queryByText(CUT)).toBeNull();
  await type(page, "谢谢");
  await waitFor(() => expect(runs).toHaveLength(2));
  await act(async () => endRun());
}, 20_000);

test("话没送到就断了：服务器上没有这一轮，列成没发出去，不说它还在做", async () => {
  const page = await open();
  goOffline();
  await type(page, "没送到的一句");
  await waitFor(
    () =>
      expect(unsentAt(place)).toMatchObject([
        { text: "没送到的一句", status: "checking" },
      ]),
    { timeout: 6_000 },
  );
  expect(page.queryByText(/小熊还在做/)).toBeNull();
  await act(async () => goOnline());
  await page.findByRole("button", { name: /重试发送/ }, { timeout: 8_000 });
  expect(page.queryByText(/小熊还在做/)).toBeNull();
  await settleReactWork();
  expect(runs).toHaveLength(0);
}, 20_000);

/** 浏览器说网络好了，这一页马上问了一次：不等到下一次该问的时候（4 秒）。 */
async function asksAtOnce() {
  const before = tried;
  window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(tried).toBeGreaterThan(before), {
    timeout: 2_500,
  });
  // 答案也到了。
  await settleReactWork();
}
/** 接上以后过了 1.5 秒的时限，这条连接就一直留着，听到那一轮完。 */
const pastTheDeadline = () =>
  new Promise((resolve) => setTimeout(resolve, 1_700));

test("接回来的连接悄悄没声了：问到它做完就放开，缺的补上，排队的话发出去", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await rejoined(page);
  await type(page, "做完告诉我", "排队发送");
  goQuiet();
  finish();
  await page.findByText("两封都写好了。", undefined, { timeout: 25_000 });
  expect(page.queryByRole("alert")).toBeNull();
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 10_000 });
  expect(asked(runs[1])?.slice(-2)).toEqual(["写两封信", "做完告诉我"]);
  await act(async () => endRun());
}, 60_000);

test("没断过线，连接悄悄没声了：一样放开、补上，不说没发出去，也不再发一遍", async () => {
  const page = await halfway();
  goQuiet();
  // 还在做的时候问几次都不动它：一步要做很久，本来就没有新东西。
  for (let times = 0; times < 3; times += 1) await asksAtOnce();
  expect(connects).toBe(1);
  expect(stopButton(page)).toBeTruthy();
  finish();
  // 只说一次做完了还不算，可能最后几个字还在路上。
  await asksAtOnce();
  expect(connects).toBe(1);
  await asksAtOnce();
  await page.findByText("两封都写好了。", undefined, { timeout: 15_000 });
  await page.findByText(/第二封\.txt/);
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 5_000 });
  expect(seen(page)).not.toMatch(/没等到|没有发出去|网络断了/);
  expect(page.getAllByText("写两封信")).toHaveLength(1);
  expect(runs).toHaveLength(1);
}, 40_000);

test("早就开着的页面接上别处的一轮，连接悄悄没声了：也放开，排队的话发出去", async () => {
  const page = await open();
  begunElsewhere();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 4_000 });
  await page.findByText("电脑上派的活");
  await type(page, "手机上加的一句", "排队发送");
  goQuiet();
  await act(async () => {
    say("pc-1", "做完了。", "all");
    endRun();
    rosterSays(false);
  });
  await asksAtOnce();
  await asksAtOnce();
  await page.findByText("做完了。", undefined, { timeout: 15_000 });
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  expect(asked(runs[0])?.slice(-2)).toEqual(["电脑上派的活", "手机上加的一句"]);
  await act(async () => endRun());
}, 40_000);

test("接过去的请求一直没有回音，那一轮做完了：不当作都接到了，再接一次补上", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  connectAfter = [new Promise(() => {})];
  await act(async () => goOnline());
  await waitFor(() => expect(connects).toBe(2), { timeout: 4_000 });
  await pastTheDeadline();
  finish();
  await asksAtOnce();
  await asksAtOnce();
  await page.findByText("两封都写好了。", undefined, { timeout: 15_000 });
  await page.findByText(/第二封\.txt/);
  expect(runs).toHaveLength(1);
}, 40_000);

test("自己的一句还在去服务器的路上：服务器说没有在跑，不当成做完了", async () => {
  const page = await open();
  let arrive = () => {};
  runAfter = new Promise((resolve) => {
    arrive = resolve;
  });
  await type(page, "写两封信");
  await waitFor(() => expect(runs).toHaveLength(1));
  for (let times = 0; times < 3; times += 1) {
    window.dispatchEvent(new Event("online"));
    await settleReactWork();
  }
  arrive();
  await waitFor(() => expect(streams.size).toBe(1));
  await act(async () => {
    say("step-1", "两封都写好了。", "all");
    endRun();
  });
  await page.findByText("两封都写好了。");
  expect(connects).toBe(1);
}, 20_000);

test("字一直在来的时候不去问服务器：问得多了，别的对话就问不到了", async () => {
  const page = await halfway();
  const before = tried;
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    await act(async () =>
      emit({ type: "TEXT_MESSAGE_CONTENT", messageId: "step-2", delta: "写" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect(tried).toBe(before);
  await act(async () => finish());
  await page.findByText("两封都写好了。");
}, 30_000);

test("网慢，断着的时候它限流停下了：接过去的请求晚 2.5 秒才有回音，原因和本轮产物照样出来", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  produced("/workspace/第一封.txt");
  emit({ type: "RUN_ERROR", message: "模型限流了，请稍后再试。" });
  running = null;
  connectTakesMs = 2_500;
  await act(async () => goOnline());
  await page.findByText(
    /模型限流了，请稍后再试。这一轮员工已经开始了/,
    undefined,
    { timeout: 20_000 },
  );
  await page.findByText(/第一封\.txt/);
  expect(runs).toHaveLength(1);
}, 40_000);

test("断着的时候它做完了，第一次接过去没有回音：不当作接全了，再接一次", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await page.findByText(CUT);
  finish();
  connectAfter = [new Promise(() => {})];
  await act(async () => goOnline());
  await page.findByText("两封都写好了。", undefined, { timeout: 25_000 });
  await page.findByText(/第二封\.txt/);
  expect(connects).toBe(3);
  expect(runs).toHaveLength(1);
}, 50_000);

test("断得久，问得稀了：浏览器说网络好了就马上问，不等下一次", async () => {
  const page = await open();
  begunElsewhere();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 4_000 });
  await act(async () => goOffline());
  // 马上、1 秒、2 秒，再往后每 4 秒一次。
  const before = tried;
  await waitFor(() => expect(tried).toBe(before + 4), { timeout: 20_000 });
  await act(async () => goOnline());
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 2_500 });
  await act(async () => {
    endRun();
    rosterSays(false);
  });
  await waitFor(() => expect(stopButton(page)).toBeNull(), { timeout: 5_000 });
}, 40_000);

test("刚听说别处开工就断了网：说明白，这时说的话排队；连上就跟上那一轮，不掐断它", async () => {
  const page = await open();
  online = false;
  await act(async () => rosterSays(true));
  await page.findByText(CUT);
  expect(stopButton(page)).toBeNull();
  await type(page, "手机上加的一句", "排队发送");
  // 连上的时候那一轮还在准备：问到了，就不再说网络断了。
  preparing = true;
  await act(async () => goOnline());
  await page.findByText("小熊正在忙，做完会出现在这里。", undefined, {
    timeout: 4_000,
  });
  expect(stopButton(page)).toBeTruthy();
  begunElsewhere();
  preparing = false;
  await page.findByText("电脑上派的活", undefined, { timeout: 8_000 });
  expect(runs).toHaveLength(0);
  await act(async () => {
    endRun();
    rosterSays(false);
  });
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  expect(asked(runs[0])?.slice(-2)).toEqual(["电脑上派的活", "手机上加的一句"]);
  await act(async () => endRun());
}, 40_000);

test("刚听说别处开工，服务器嫌问得太多、暂时不答：话也先排着，不说网络断了；答了没有在跑就发出去", async () => {
  const page = await open();
  turnsDown = 429;
  await act(async () => rosterSays(true));
  await page.findByText("小熊正在忙，做完会出现在这里。");
  await type(page, "手机上加的一句", "排队发送");
  await settleReactWork();
  expect(runs).toHaveLength(0);
  expect(page.queryByText(CUT)).toBeNull();
  turnsDown = null;
  await act(async () => rosterSays(false));
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  await act(async () => endRun());
}, 30_000);

test("听说别处在忙，服务器却不让看这段对话：不锁住这一页", async () => {
  const page = await open();
  turnsDown = 403;
  await act(async () => rosterSays(true));
  await waitFor(() => expect(tried).toBe(1));
  await settleReactWork();
  expect(page.queryByText(/正在忙|网络断了/)).toBeNull();
  await type(page, "在吗");
  await waitFor(() => expect(runs).toHaveLength(1));
  await act(async () => endRun());
}, 20_000);

test("两个页面都在别处那一轮后面排了一句：那边先发，这边接着等它，不掐断；中间不说它正在忙", async () => {
  const page = await open();
  begunElsewhere();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 4_000 });
  await type(page, "手机上加的一句", "排队发送");
  await pastTheDeadline();
  // 这一页问到「做完了」的那一刻，电脑上排着的那句到了服务器。
  let saidBusy = false;
  const watching = new MutationObserver(() => {
    saidBusy ||= /正在忙/.test(seen(page));
  });
  onIdle = () => {
    onIdle = null;
    startRun("elsewhere-2", {
      threadId: channel.threadId,
      runId: "elsewhere-2",
      messages: [{ id: "from-pc-2", role: "user", content: "电脑上加的一句" }],
    });
  };
  await act(async () => {
    say("pc-1", "两封都写好了。", "all");
    endRun();
    watching.observe(page.container, { childList: true, subtree: true });
  });
  await page.findByText("电脑上加的一句", undefined, { timeout: 8_000 });
  watching.disconnect();
  expect(saidBusy).toBe(false);
  await waitFor(() => expect(stopButton(page)).toBeTruthy());
  expect(runs).toHaveLength(0);
  await act(async () => {
    say("pc-2", "加好了。", "all");
    endRun();
    rosterSays(false);
  });
  await page.findByText("加好了。");
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  expect(asked(runs[0])?.slice(-2)).toEqual([
    "电脑上加的一句",
    "手机上加的一句",
  ]);
  await act(async () => endRun());
}, 40_000);

test("原因里已经叫人先核对了：不再接一句意思一样的", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await rejoined(page);
  await act(async () => {
    emit({ type: "RUN_ERROR", message: RUN_ENDED_EARLY });
    running = null;
    for (const one of streams) one.end();
  });
  await page.findByText(RUN_ENDED_EARLY, undefined, { timeout: 4_000 });
  expect(seen(page)).not.toMatch(/这一轮员工已经开始了/);
}, 20_000);

const passing = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
/** 接上别处开着的一轮，接稳了。 */
async function followsElsewhere(page: Page) {
  begunElsewhere();
  await act(async () => rosterSays(true));
  await waitFor(() => expect(stopButton(page)).toBeTruthy(), {
    timeout: 4_000,
  });
  await act(async () => say("pc-1", "正在写第一封，", "open"));
  await pastTheDeadline();
}
const pressStop = (page: Page) =>
  userEvent.setup({ document }).click(stopButton(page) as HTMLElement);

test("停别处的一轮时正好断网，停止没送到：连上以后照实看得到它还在做，能再停", async () => {
  const page = await open();
  await followsElsewhere(page);
  online = false;
  await pressStop(page);
  await act(async () => goOffline());
  await passing(1_000);
  await act(async () => goOnline());
  await waitFor(() => expect(stopButton(page)).toBeTruthy(), {
    timeout: 8_000,
  });
  // 服务器没听到停止，那一轮照做。
  expect(stops).toBe(0);
  expect(running).toBe("elsewhere");
  await pressStop(page);
  await waitFor(() => expect(stops).toBe(1));
}, 40_000);

test("停过别处的前一轮，跟着后一轮时断网：后一轮没人停过，排着的一句接着排，不算没发出去", async () => {
  const page = await open();
  await followsElsewhere(page);
  onIdle = () => {
    onIdle = null;
    startRun("elsewhere-2", {
      threadId: channel.threadId,
      runId: "elsewhere-2",
      messages: [{ id: "from-pc-2", role: "user", content: "电脑上加的一句" }],
    });
  };
  await pressStop(page);
  await page.findByText("电脑上加的一句", undefined, { timeout: 8_000 });
  await pastTheDeadline();
  await type(page, "手机上加的一句", "排队发送");
  await act(async () => goOffline());
  await passing(3_000);
  await act(async () => goOnline());
  await waitFor(() => expect(streams.size).toBe(1), { timeout: 8_000 });
  expect(running).toBe("elsewhere-2");
  expect(unsentAt(place)).toEqual([]);
  expect(runs).toHaveLength(0);
  await act(async () => {
    say("pc-2", "加好了。", "all");
    endRun();
    rosterSays(false);
  });
  await waitFor(() => expect(runs).toHaveLength(1), { timeout: 10_000 });
  expect(asked(runs[0])?.at(-1)).toBe("手机上加的一句");
  await act(async () => endRun());
}, 50_000);

test("十步同时在做，连接悄悄关上又接回来：十步都还写着在做，没有几步改口", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await rejoined(page);
  await pastTheDeadline();
  await act(async () => {
    for (let n = 0; n < 10; n += 1) writeFile(`many-${n}`, "step-2");
  });
  const going = () => seen(page).match(/正在运行/g)?.length;
  await waitFor(() => expect(going()).toBe(10));
  const [before] = streams;
  await act(async () => before?.end());
  await waitFor(
    () => {
      expect(streams.size).toBe(1);
      expect(streams.has(before as never)).toBe(false);
    },
    { timeout: 8_000 },
  );
  await passing(1_000);
  expect(going()).toBe(10);
}, 40_000);

test("断着的时候它做完了，接回来时服务器读不出以前的内容：排着的一句留着，不带着少了一截的对话发出去", async () => {
  const page = await halfway();
  await act(async () => goOffline());
  await type(page, "做完告诉我", "排队发送");
  finish();
  historyDown = true;
  await act(async () => goOnline());
  await waitFor(
    () =>
      expect(unsentAt(place).map(({ status, text }) => [status, text])).toEqual(
        [["unsent", "做完告诉我"]],
      ),
    { timeout: 9_000 },
  );
  expect(runs).toHaveLength(1);
}, 20_000);
