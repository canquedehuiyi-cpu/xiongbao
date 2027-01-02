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
} from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  render,
  renderHook,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DECLINED_BY_PERSON } from "@xiongbao/shared/approval-outcomes";
import { OFFER_CONNECT_COMPUTER_TOOL } from "@xiongbao/shared/connect-computer";
import {
  connectAppRefusal,
  SHOW_APP_ACCESS_TOOL,
} from "@xiongbao/shared/connect-prompt";
import { desktopMessage } from "@xiongbao/shared/desktop-control";
import { HISTORY_UNREAD } from "@xiongbao/shared/history-unread";
import { STEP_LIMIT_EVENT } from "@xiongbao/shared/step-limit";
import { SEARCH_TOOLS } from "@xiongbao/shared/tool-search";
import { TURN_LIMIT_EVENT } from "@xiongbao/shared/turn-notices";
import { z } from "zod";
import { ChannelChat } from "@/components/channels/channel-chat";
import { COMPUTER_READY_MESSAGE } from "@/components/channels/connect-computer-card";
import type { AppAccess } from "@/lib/app-access/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import type { AgentChannel } from "@/lib/channels/queries";
import {
  beginWatchedTurn,
  giveUpWaiting,
  turnStopped,
  useTurnEnd,
} from "@/lib/channels/turn-end";
import {
  carryOnMessage,
  sentByItself,
  UNSURE_CARRIED_ON,
} from "@/lib/copilot/carry-on";
import { deploymentKeys } from "@/lib/deployment/queries";
import { deviceKeys } from "@/lib/devices/queries";
import { forgetSession } from "@/lib/session-memory";
import { TEAM_BOT_CONSENT_MARKER } from "@/lib/team-bots";
import { queryClient } from "@/query-client";
import { appAccess } from "./app-access-fixture";
import { settleReactWork } from "./settle-react-work";

/**
 * 员工说要用到你的电脑（或者一个应用），画出连接卡片，这一轮结束；过后电脑自己上线，应用能用了。真的对话页（`ChannelChat`）和
 * AG-UI 核心，对着一个照真实样子答话的运行时。
 *
 * 只有一种情况页面替本人说「请继续」：他刚在这张卡上按过，这一轮在这一页里正常说完了，除了画这一张卡什么都没做，也没有
 * 什么在等他答复；开口以前服务器再说一次它还是最后一轮、他也没有收回这件事。别的一律只给「继续」，卡片上也不许先写
 * 「员工会接着做」。
 */

/** 页面自己发出的那一句：写明不是他在答话。 */
const COMPUTER_BY_ITSELF = sentByItself(COMPUTER_READY_MESSAGE);

const BOT = "carry-bot";
const channel: AgentChannel = {
  id: "carry-a",
  name: "Carry",
  agentIds: [BOT],
  threadId: "carry-a-thread",
  active: true,
  lastMessageAt: "2026-12-01T00:00:00.000Z",
};
const laptop = {
  id: "d1",
  deviceId: "laptop-1",
  name: "我的笔记本",
  pairedAt: channel.lastMessageAt,
  inUse: true,
};
const NativeResponse = globalThis.Response;

type Run = { threadId: string; runId: string };
/** 第一轮怎么答；之后的都答一句。 */
let answer: (run: Run, body: RunAgentInput) => Response;
let runs: RunAgentInput[] = [];
/** 按了停止，运行时把开着的那一趟收掉。 */
let stopped: (() => void) | null = null;
let devices: unknown[] = [];
/** `/use` 带了什么去问；答「该由他说」（员工暂停了、活取消或者换人了、他在别处另选了一台）。 */
let used: unknown[] = [];
let takenBack = false;
/** 「用这一台」先不回话，等到放行。 */
let useHeld: Promise<void> | undefined;
/** 按了停止，告诉过服务器哪几段对话里等电脑的不用做了。 */
let gaveUp: { asked: string; ago: number; runId?: string }[] = [];
/** 说「停止」的头几次没有说成，怎么没说成的。 */
let stopFails = 0;
let stopFailsAs: "slow" | "offline" | 502 | 403 = "slow";
/** 页面替他说的那一句，头几次没有送到服务器。 */
let sayFails = 0;
/** 服务器怎么不收的：直接拒绝，或者没有开始那一轮就报错（额度用完、没有模型）。 */
type NotTaken =
  | 503
  | "quota_exceeded"
  | "model_not_connected"
  | "legal_consent_required";
let sayFailsAs: NotTaken = 503;
/** 送出去以后断的：没有回话、回话开了头就断、员工收下了一直没有出声（服务器等不下去）、开始了才断（运行时说的，或者连接自己断）。 */
type Broken = "no answer" | "cut" | "stalled" | "begun" | "under way";
let sayBreaks: Broken | null = null;
/** 服务器读不出这段对话以前的内容：哪一句都不收，来读的也答不上。 */
let unread = false;
/** 断了以后问过服务器哪几句；服务器答都收到了，那一轮还在做。没开的时候答不上来。 */
let asked: string[][] = [];
let atWork = false;
/** 这一轮跑起来以后，收件箱里有什么。 */
let waiting: { requests: unknown[]; questions: unknown[] } | "unreadable";
/** 刷新以后读回来的历史。 */
let replay: unknown[] = [];
/** 回到还在跑的一轮：接着看它的那条连接。 */
let joined: (() => Response) | null = null;
/** 他的 Gmail 现在怎么样；服务器说那一轮还是不是最后一轮。 */
let gmail: AppAccess;
let stillLast = true;
let originalFetch: typeof fetch;
let originalSocket: typeof WebSocket;

class QuietSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  send() {}
  close() {}
}

const frame = (events: unknown[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const sse = (events: unknown[]) =>
  new NativeResponse(frame(events), {
    headers: { "content-type": "text/event-stream" },
  });
const said = (id: string, text: string) => [
  { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: text },
  { type: "TEXT_MESSAGE_END", messageId: id },
];
const called = (id: string, name: string, result?: string) => [
  {
    type: "TOOL_CALL_START",
    toolCallId: id,
    toolCallName: name,
    parentMessageId: `m-${id}`,
  },
  { type: "TOOL_CALL_ARGS", toolCallId: id, delta: "{}" },
  { type: "TOOL_CALL_END", toolCallId: id },
  ...(result === undefined
    ? []
    : [
        {
          type: "TOOL_CALL_RESULT",
          messageId: `r-${id}`,
          toolCallId: id,
          role: "tool",
          content: JSON.stringify(result),
        },
      ]),
];
let cards = 0;
/** 画出连接卡片，再说一句。每次都是新的一张。 */
const offers = () => {
  cards += 1;
  return [
    ...called(
      `offer-${cards}`,
      OFFER_CONNECT_COMPUTER_TOOL,
      "对方面前有一张卡片。",
    ),
    ...said(`t-${cards}`, "要连上你的电脑才能做。"),
  ];
};

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  originalSocket = globalThis.WebSocket;
  // 请设备端打开它的窗口、去登录 Gmail：这里没有真的窗口。
  window.open = (() => null) as typeof window.open;
  globalThis.WebSocket = QuietSocket as unknown as typeof WebSocket;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        "http://localhost",
      );
      const request = input instanceof Request ? input : new Request(url, init);
      const { pathname } = url;
      if (pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: { [BOT]: { description: "Fixture", capabilities: {} } },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (pathname.endsWith("/connect")) return joined?.() ?? sse(replay);
      if (pathname.endsWith("/run")) {
        const body = RunAgentInputSchema.parse(await request.json());
        runs.push(body);
        if (unread)
          return sse([{ type: "RUN_ERROR", message: HISTORY_UNREAD }]);
        const run = { threadId: body.threadId, runId: body.runId };
        const lastWords = body.messages.findLast(
          (message) => message.role === "user",
        )?.content;
        if (
          ![COMPUTER_READY_MESSAGE, carryOnMessage("Gmail")].some((words) =>
            String(lastWords).startsWith(words),
          )
        )
          return answer(run, body);
        if (sayFails-- > 0)
          return sayFailsAs === 503
            ? NativeResponse.json({}, { status: 503 })
            : sse([
                { type: "RUN_ERROR", message: "没有开始", code: sayFailsAs },
              ]);
        if (sayBreaks === "no answer") throw new TypeError("Failed to fetch");
        if (sayBreaks === "cut")
          return new NativeResponse(
            new ReadableStream({
              start: (controller) =>
                controller.error(new TypeError("network error")),
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        if (sayBreaks === "stalled")
          return sse([
            {
              type: "RUN_ERROR",
              message: "这位员工没有回应",
              code: "AGENT_STREAM_STALLED",
            },
          ]);
        if (sayBreaks === "under way")
          return new NativeResponse(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    frame([{ type: "RUN_STARTED", ...run }]),
                  ),
                );
                await new Promise((soon) => setTimeout(soon, 20));
                controller.error(new TypeError("network error"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        if (sayBreaks)
          return sse([
            { type: "RUN_STARTED", ...run },
            { type: "RUN_ERROR", message: "连接断了" },
          ]);
        return sse([
          { type: "RUN_STARTED", ...run },
          ...said(`again-${runs.length}`, "我接着做了。"),
          { type: "RUN_FINISHED", ...run },
        ]);
      }
      if (/\/agent\/[^/]+\/stop\/[^/]+$/.test(pathname)) {
        stopped?.();
        return NativeResponse.json({ stopped: true });
      }
      if (/^\/api\/threads\/[^/]+\/stopped$/.test(pathname)) {
        gaveUp.push({
          asked: `${request.method} ${pathname}`,
          ...(await request.json()),
        });
        if (stopFails-- > 0) {
          if (stopFailsAs === "offline") throw new TypeError("Failed to fetch");
          if (stopFailsAs !== "slow")
            return NativeResponse.json({}, { status: stopFailsAs });
          await new Promise((over) => setTimeout(over, 300));
          return NativeResponse.json({}, { status: 503 });
        }
        return new NativeResponse(null, { status: 204 });
      }
      if (pathname === `/api/threads/${channel.threadId}/last-turn`)
        return NativeResponse.json({
          last:
            stillLast && url.searchParams.get("runId") === runs.at(-1)?.runId,
        });
      if (pathname.startsWith(`/api/plugins/for/${BOT}/apps/`))
        return NativeResponse.json({ app: gmail });
      if (pathname === "/api/plugins/connections")
        return NativeResponse.json({ connections: [], redirectUri: null });
      if (pathname === "/api/team-bots/consents")
        return NativeResponse.json({ consents: [], everyBot: [] });
      if (/\/threads\/[^/]+\/messages$/.test(pathname))
        return unread
          ? NativeResponse.json({}, { status: 500 })
          : NativeResponse.json({ messages: [] });
      if (pathname === "/api/me")
        return NativeResponse.json({
          user: {
            id: "person",
            name: "Sam",
            email: "sam@example.com",
            role: "admin",
            onboarding: null,
          },
        });
      if (pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      // 发话以前要等这几样读完；读不到会重试，等上一秒。
      if (pathname === `/api/plugins/for/${BOT}`)
        return NativeResponse.json({ skills: [], tools: [] });
      if (pathname === `/api/components/for-agent/${BOT}`)
        return NativeResponse.json({ components: [] });
      if (pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (pathname === "/api/settings/preferences")
        return NativeResponse.json({ preferences: {} });
      if (pathname === "/api/agents")
        return NativeResponse.json({ agents: [] });
      if (pathname === `/api/agents/${BOT}`)
        return NativeResponse.json({
          agent: { id: BOT, visibility: "public", canManage: true },
        });
      if (pathname === "/api/devices") return NativeResponse.json({ devices });
      if (/^\/api\/devices\/[^/]+\/use$/.test(pathname)) {
        const said = await request.json();
        used.push(said);
        await useHeld;
        return takenBack && said.byItself
          ? NativeResponse.json({ not: "theirs" })
          : new NativeResponse(null, { status: 204 });
      }
      if (pathname === "/api/approvals") {
        if (waiting === "unreadable" && runs.length > 0)
          return NativeResponse.json({ error: "读不到" }, { status: 500 });
        return NativeResponse.json({
          enabled: true,
          rules: [],
          teamRules: [],
          requests: [],
          questions: [],
          ...(runs.length > 0 && waiting !== "unreadable" ? waiting : {}),
        });
      }
      if (pathname === "/api/devices/cards")
        return new NativeResponse(null, { status: 204 });
      if (atWork && pathname.endsWith("/taken")) {
        const { ids } = (await request.json()) as { ids: string[] };
        asked.push(ids);
        return NativeResponse.json({ taken: ids, gone: [], running: true });
      }
      if (/\/api\/channels\/[^/]+\/(activity|busy)$/.test(pathname))
        return new NativeResponse(null, { status: 204 });
      return NativeResponse.json({ error: "Not found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
});
beforeEach(() => {
  runs = [];
  used = [];
  takenBack = false;
  useHeld = undefined;
  gaveUp = [];
  stopFails = 0;
  stopFailsAs = "slow";
  sayFails = 0;
  sayFailsAs = 503;
  sayBreaks = null;
  unread = false;
  asked = [];
  atWork = false;
  replay = [];
  joined = null;
  stopped = null;
  gmail = appAccess({ state: "not_connected" });
  stillLast = true;
  waiting = { requests: [], questions: [] };
  devices = [{ ...laptop, online: false }];
  window.xiongbaoDevice = { version: "0.2.29", deviceId: laptop.deviceId };
  queryClient.clear();
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: false,
    selfHostBanner: false,
    localEvaluation: false,
    edition: "team",
    chatServerComputerTools: false,
  });
});
afterEach(async () => {
  cleanup();
  await settleReactWork();
  delete window.xiongbaoDevice;
  localStorage.clear();
  forgetSession();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalSocket;
  GlobalRegistrator.unregister();
});

/** 他在选择卡上选了：答最后等着的那一次调用，和 `useDecisionTool` 一样，同一次调用再来就顶掉前一个。 */
let choose: ((answer: unknown) => void) | null = null;

/** 由页面自己回答的工具：用到它的一轮是两趟，问一趟、答完再一趟。 */
function LookAround() {
  useFrontendTool({
    name: "askChoice",
    description: "Ask the person to pick one.",
    parameters: z.object({}),
    // 回到对话时会把没答的这一种再问一次。
    type: "human-in-the-loop",
    handler: () =>
      new Promise((resolve) => {
        choose = resolve;
      }),
  } as Parameters<typeof useFrontendTool>[0]);
  useFrontendTool({
    name: SEARCH_TOOLS,
    description: "Look at the page.",
    parameters: z.object({}),
    handler: async () => "看过了。",
  });
  useFrontendTool({
    name: "break_down",
    description: "Fail on the page.",
    parameters: z.object({}),
    handler: async () => {
      throw new Error("页面上的这一步出错了");
    },
  });
  return null;
}

/** 有的卡片上有去设置页的链接。 */
const router = createRouter({
  history: createMemoryHistory({ initialEntries: ["/"] }),
  routeTree: createRootRoute(),
});
const page = (open = true) => (
  <QueryClientProvider client={queryClient}>
    <RouterContextProvider router={router as never}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <LookAround />
        {open ? <ChannelChat channel={channel} runtimeAgentId={BOT} /> : null}
      </ChatRuntimeProvider>
    </RouterContextProvider>
  </QueryClientProvider>
);
type View = ReturnType<typeof render>;
const appOf = (view: View) =>
  view.container.querySelector("[data-app-access]")?.getAttribute("data-state");
const cardOf = (view: View) =>
  view.container.querySelector("[data-connect-computer]")?.textContent ?? "";
const pause = (ms = 150) =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));
const words = () =>
  runs.map(
    (run) =>
      run.messages.findLast((message) => message.role === "user")?.content,
  );

/** 说一句，等到卡片画出来。 */
async function ask(view: View, drawn = () => cardOf(view) !== "") {
  const user = userEvent.setup({ document });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }, { timeout: 5000 }),
    "把 3 个数字加到桌面的 报告.txt 末尾",
  );
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(drawn()).toBe(true), { timeout: 5000 });
  return user;
}

async function gmailReady() {
  gmail = appAccess({ state: "ready" });
  await act(() => queryClient.invalidateQueries());
}

async function comesOnline(online = true) {
  devices = [{ ...laptop, online }];
  await act(() =>
    queryClient.invalidateQueries({ queryKey: deviceKeys.list() }),
  );
}

/** 他在卡片上点了连接：这台就在列表里，只是没连上。 */
const pressConnect = async (view: View) =>
  userEvent
    .setup({ document })
    .click(await view.findByRole("button", { name: "重新连接这台电脑" }));

/** 他点过连接，电脑也上线了，话还是由他按了才说。 */
async function waitsForThem(view: View) {
  await pressConnect(view);
  await pause(20);
  expect(cardOf(view)).not.toContain("员工会接着做");
  await comesOnline();
  await pause();
  expect(words()).toHaveLength(1);
  expect(used).toEqual([]);
  await view.findByRole("button", { name: "继续刚才的事" });
}

/** 员工只画了一张连接卡片，这一轮正常说完。 */
const plainTurn = (run: Run) =>
  sse([
    { type: "RUN_STARTED", ...run },
    ...offers(),
    { type: "RUN_FINISHED", ...run },
  ]);

test("nobody pressed: an old computer that comes online says nothing for them, however well the turn ended", async () => {
  answer = plainTurn;
  const view = render(page());
  await ask(view);
  await pause();
  expect(cardOf(view)).toContain("连上后在这里点「继续刚才的事」");
  expect(cardOf(view)).not.toContain("员工会接着做");
  await comesOnline();
  const go = await view.findByRole("button", { name: "继续刚才的事" });
  await pause();
  expect(words()).toHaveLength(1);
  expect(used).toEqual([]);
  await userEvent.setup({ document }).click(go);
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
}, 20_000);

test("connected from the card, and the employee paused, the task cancelled or handed over since: theirs to press", async () => {
  answer = plainTurn;
  takenBack = true;
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  await comesOnline();
  await waitFor(() => expect(used).toHaveLength(1));
  const go = await view.findByRole("button", { name: "继续刚才的事" });
  // 睡一下再醒，也不再去问。
  await comesOnline(false);
  await comesOnline();
  await pause();
  expect(used).toHaveLength(1);
  expect(words()).toHaveLength(1);
  await userEvent.setup({ document }).click(go);
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
}, 20_000);

test("connected from the card after a turn that ended as turns do: the task goes on by itself, once, naming the turn it follows", async () => {
  answer = plainTurn;
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  await comesOnline();
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_BY_ITSELF));
  expect(used).toEqual([
    {
      card: `offer-${cards}`,
      conversation: channel.id,
      byItself: true,
      press: expect.any(Number),
      after: { threadId: channel.threadId, runId: runs[0]?.runId },
    },
  ]);
  await pause();
  await comesOnline(false);
  await comesOnline();
  await pause();
  expect(words()).toHaveLength(2);
}, 20_000);

for (const how of [
  503,
  "quota_exceeded",
  "model_not_connected",
  "legal_consent_required",
] as const)
  test(`the server did not take the sentence (${how}): the card does not say the employee is on it, and theirs to press again`, async () => {
    answer = (run) => {
      replay = [
        { type: "RUN_STARTED", ...run },
        ...offers(),
        { type: "RUN_FINISHED", ...run },
      ];
      return sse(replay);
    };
    sayFails = 1;
    sayFailsAs = how;
    const view = render(page());
    await ask(view);
    await pressConnect(view);
    await comesOnline();
    await waitFor(() => expect(words()).toHaveLength(2));
    await view.findByRole("button", { name: "继续刚才的事" });
    expect(cardOf(view)).not.toContain("员工接着做");
    // 没送到的那一句不留在对话里，看起来像说过了一样。
    expect(view.queryByText(COMPUTER_BY_ITSELF)).toBeNull();
    // 睡一下再醒，走开再回来，都不再自己说。
    await comesOnline(false);
    await comesOnline();
    view.rerender(page(false));
    view.rerender(page());
    const go = await view.findByRole("button", { name: "继续刚才的事" });
    await pause();
    expect(words()).toHaveLength(2);
    await userEvent.setup({ document }).click(go);
    await waitFor(() => expect(words()).toHaveLength(3));
    expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE);
    await waitFor(() => expect(cardOf(view)).toContain("员工接着做"));
  }, 20_000);

for (const known of [false, true])
  test(`the server cannot read the conversation${known ? ", which the page knows from the sentence before" : ""}: 「继续刚才的事」 was not sent, is theirs to press again, and goes out once`, async () => {
    answer = plainTurn;
    const view = render(page());
    const user = await ask(view);
    await comesOnline();
    const offered = () =>
      view.findByRole("button", { name: "继续刚才的事" }, { timeout: 5000 });
    await offered();
    await pause();
    unread = true;
    if (known) {
      await user.type(
        view.getByRole("textbox", { name: "消息" }),
        "顺便说一句",
      );
      await user.click(view.getByRole("button", { name: "发送消息" }));
      await waitFor(() => expect(words().at(-1)).toBe("顺便说一句"));
      await pause(600);
    }
    await user.click(await offered());
    await pause(600);
    // 每一句都发到了服务器，它都没有收。
    expect(words()).toHaveLength(known ? 3 : 2);
    await offered();
    expect(cardOf(view)).not.toContain("员工接着做");
    expect(cardOf(view)).not.toContain("不确定");
    unread = false;
    await user.click(await offered());
    await waitFor(() => expect(words()).toHaveLength(known ? 4 : 3), {
      timeout: 5000,
    });
    expect(
      runs
        .at(-1)
        ?.messages.filter(({ content }) => content === COMPUTER_READY_MESSAGE),
    ).toHaveLength(1);
    await waitFor(() => expect(cardOf(view)).toContain("员工接着做"));
  }, 20_000);

test("the connection broke after the turn had begun: it reached the server, so it is not said again", async () => {
  answer = plainTurn;
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  sayBreaks = "begun";
  await comesOnline();
  await waitFor(() => expect(words()).toHaveLength(2));
  await pause();
  expect(view.queryByRole("button", { name: "继续刚才的事" })).toBeNull();
}, 20_000);

for (const how of ["no answer", "cut", "stalled"] as const)
  test(`the line broke (${how}) before anything came back: the server may be at it, so the card says it does not know and nothing is said twice`, async () => {
    answer = plainTurn;
    const view = render(page());
    await ask(view);
    await pressConnect(view);
    sayBreaks = how;
    await comesOnline();
    await waitFor(() => expect(cardOf(view)).toContain(UNSURE_CARRIED_ON));
    // 说了什么还看得见，不收走，也不说员工已经在做。
    expect(view.getByText(COMPUTER_BY_ITSELF)).toBeTruthy();
    expect(cardOf(view)).not.toContain("员工接着做");
    sayBreaks = null;
    await comesOnline(false);
    await comesOnline();
    view.unmount();
    const back = render(page());
    await pause();
    expect(words()).toHaveLength(2);
    expect(back.queryByRole("button", { name: "继续刚才的事" })).toBeNull();
  }, 20_000);

for (const how of ["under way", "cut"] as const)
  test(`the line broke (${how}) on what the page said for them, and the server is at it: the page says so, and what they type next waits`, async () => {
    answer = plainTurn;
    atWork = true;
    const view = render(page());
    const user = await ask(view);
    await pressConnect(view);
    sayBreaks = how;
    await comesOnline();
    await waitFor(() => expect(asked).not.toEqual([]));
    await pause();
    // 卡片问这一句到了没有，页面跟着那一轮也问；问的都是这一句，也不会问个不停。
    expect(new Set(asked.flat()).size).toBe(1);
    expect(asked.length).toBeLessThanOrEqual(3);
    await user.type(
      await view.findByRole("textbox", { name: "消息" }),
      "标题也改一下",
    );
    await user.keyboard("{Enter}");
    await pause();
    expect(words()).toHaveLength(2);
    expect(view.getByText("标题也改一下")).toBeTruthy();
  }, 20_000);

test("a turn of several runs is judged by its last, and the computer may be on before it is over", async () => {
  let finish = () => {};
  answer = (run) => {
    if (runs.length === 1)
      return sse([
        { type: "RUN_STARTED", ...run },
        ...called("look-1", SEARCH_TOOLS),
        { type: "RUN_FINISHED", ...run },
      ]);
    const encoder = new TextEncoder();
    return new NativeResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              frame([{ type: "RUN_STARTED", ...run }, ...offers()]),
            ),
          );
          finish = () => {
            controller.enqueue(
              encoder.encode(frame([{ type: "RUN_FINISHED", ...run }])),
            );
            controller.close();
          };
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await comesOnline();
  await pause();
  expect(runs).toHaveLength(2);
  finish();
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_BY_ITSELF));
  expect(used).toMatchObject([{ after: { runId: runs[1]?.runId } }]);
}, 20_000);

test("gone to connect it and back: the turn this page watched end is still that turn", async () => {
  answer = (run) => {
    // 回到这段对话时，运行时把同一轮原样再放一遍。
    replay = [
      { type: "RUN_STARTED", ...run },
      ...offers(),
      { type: "RUN_FINISHED", ...run, outcome: { type: "success" } },
    ];
    return sse(replay);
  };
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  view.unmount();
  await pause();
  const back = render(page());
  await waitFor(() => expect(cardOf(back)).toContain("员工会接着做"), {
    timeout: 5000,
  });
  await comesOnline();
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_BY_ITSELF));
}, 20_000);

test("they pressed Stop: whatever comes online afterwards, the next word is theirs", async () => {
  stopFails = 1;
  answer = (run) => {
    const encoder = new TextEncoder();
    return new NativeResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              frame([{ type: "RUN_STARTED", ...run }, ...offers()]),
            ),
          );
          stopped = () => {
            controller.enqueue(
              encoder.encode(
                frame([
                  {
                    type: "RUN_FINISHED",
                    ...run,
                    outcome: { type: "cancelled" },
                  },
                ]),
              ),
            );
            controller.close();
          };
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const view = render(page());
  const user = await ask(view);
  await user.click(
    await view.findByRole("button", { name: "停止员工" }, { timeout: 5000 }),
  );
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "停止员工" })).toBeNull(),
  );
  // 这段对话里还等着电脑上线的，也不用做了：告诉服务器，没说成再说一次。
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(gaveUp.map(({ asked }) => asked)).toEqual(
      Array(2).fill(`POST /api/threads/${channel.threadId}/stopped`),
    );
  });
  // 第二次说的还是刚才按的那一下，不是现在：这期间他又交代的不算在里面。
  expect(gaveUp[1]?.ago).toBeGreaterThanOrEqual((gaveUp[0]?.ago ?? 0) + 250);
  // 说的是停下来的这一趟：路上耽搁了，下一趟已经开始的，不会把下一趟也停了。
  expect(gaveUp.map(({ runId }) => runId)).toEqual(
    Array(2).fill(runs[0]?.runId),
  );
  await waitsForThem(view);
  // 他自己按了，照说。
  await user.click(view.getByRole("button", { name: "继续刚才的事" }));
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
  expect(used).toEqual([
    { card: `offer-${cards}`, conversation: channel.id, byItself: false },
  ]);
}, 20_000);

for (const how of ["offline", 502] as const)
  test(`Stop pressed while the server cannot be reached (${how}): said again until it is heard, the moment the network is back, and as pressed when it was`, async () => {
    stopFails = 3;
    stopFailsAs = how;
    const heard = giveUpWaiting("cut-off");
    // 没有网，也不急着一口气说完。
    await pause();
    expect(gaveUp).toHaveLength(1);
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(gaveUp).toHaveLength(2));
    // 没听说网络恢复，过一会儿自己也会再说。
    await waitFor(() => expect(gaveUp).toHaveLength(3), { timeout: 5000 });
    window.dispatchEvent(new Event("online"));
    await heard;
    expect(gaveUp).toHaveLength(4);
    expect(gaveUp[3]?.ago).toBeGreaterThanOrEqual((gaveUp[0]?.ago ?? 0) + 2000);
    window.dispatchEvent(new Event("online"));
    await pause();
    expect(gaveUp).toHaveLength(4);
  }, 20_000);

test("Stop refused by the server (signed out since): not said again", async () => {
  stopFails = 9;
  stopFailsAs = 403;
  await giveUpWaiting("not-mine");
  expect(gaveUp).toHaveLength(1);
});

/** 一趟开着的运行：先送出这些，收尾等 `finish`。 */
function open(run: Run, events: unknown[]) {
  const encoder = new TextEncoder();
  let finish = (_ending: unknown[]) => {};
  const response = new NativeResponse(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(frame([{ type: "RUN_STARTED", ...run }, ...events])),
        );
        finish = (ending) => {
          controller.enqueue(encoder.encode(frame(ending)));
          controller.close();
        };
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
  return { response, finish: (ending: unknown[]) => finish(ending) };
}

test("they went away, came back and pressed Stop: also when the turn then ends as if nothing had happened", async () => {
  let end = () => {};
  answer = (run) => {
    const events = offers();
    const first = open(run, events);
    // 回来时接着看的也是这一趟，和先前那一条一起收尾。
    joined = () => {
      const again = open(run, events);
      end = () => {
        first.finish([{ type: "RUN_FINISHED", ...run }]);
        again.finish([{ type: "RUN_FINISHED", ...run }]);
      };
      return again.response;
    };
    return first.response;
  };
  const view = render(page());
  const user = await ask(view);
  view.rerender(page(false));
  await pause();
  view.rerender(page());
  await waitFor(() => expect(cardOf(view)).not.toBe(""), { timeout: 5000 });
  await user.click(
    await view.findByRole("button", { name: "停止员工" }, { timeout: 5000 }),
  );
  await act(async () => end());
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "停止员工" })).toBeNull(),
  );
  await waitsForThem(view);
}, 20_000);

test("a choice made after going away and coming back: the card that follows still has its button", async () => {
  const question = called("choice-1", "askChoice");
  answer = (run, body) => {
    const asked = [
      { type: "RUN_STARTED", ...run },
      ...question,
      { type: "RUN_FINISHED", ...run },
    ];
    if (!body.messages.some((message) => message.role === "tool")) {
      replay = asked;
      return sse(asked);
    }
    return sse([
      { type: "RUN_STARTED", ...run },
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ]);
  };
  choose = null;
  const view = render(page());
  const user = userEvent.setup({ document });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }, { timeout: 5000 }),
    "把 3 个数字加到桌面的 报告.txt 末尾",
  );
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(choose).not.toBeNull(), { timeout: 5000 });
  view.rerender(page(false));
  await pause();
  choose = null;
  view.rerender(page());
  await waitFor(() => expect(choose).not.toBeNull(), { timeout: 5000 });
  await act(async () => choose?.({ choice: "desktop", label: "桌面" }));
  await waitFor(() => expect(cardOf(view)).not.toBe(""), { timeout: 5000 });
  await pause();
  await comesOnline();
  await user.click(await view.findByRole("button", { name: "继续刚才的事" }));
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
}, 20_000);

test("an employee that ends its runs under a number of its own: the turn is named as the server knows it", async () => {
  answer = (run) =>
    sse([
      { type: "RUN_STARTED", ...run },
      ...offers(),
      { type: "RUN_FINISHED", ...run, runId: "its-own-number" },
    ]);
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  await comesOnline();
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_BY_ITSELF));
  expect(used).toMatchObject([{ after: { runId: runs[0]?.runId } }]);
}, 20_000);

test("a step on the page broke and the employee never answered it: theirs to go on with", async () => {
  answer = (run) =>
    sse([
      { type: "RUN_STARTED", ...run },
      ...called("broke-1", "break_down"),
      ...called(
        "offer-broke",
        OFFER_CONNECT_COMPUTER_TOOL,
        "对方面前有一张卡片。",
      ),
      { type: "RUN_FINISHED", ...run },
    ]);
  const view = render(page());
  await ask(view);
  await pause();
  await waitsForThem(view);
}, 20_000);

test("the last run of the turn broke off before its first event: the one before does not stand in for it", async () => {
  answer = (run) =>
    runs.length === 1
      ? sse([
          { type: "RUN_STARTED", ...run },
          ...offers(),
          ...called("look-1", SEARCH_TOOLS),
          { type: "RUN_FINISHED", ...run },
        ])
      : sse([]);
  const view = render(page());
  await ask(view);
  await waitFor(() => expect(runs).toHaveLength(2));
  await pressConnect(view);
  await pause();
  await comesOnline();
  await view.findByRole("button", { name: "继续刚才的事" });
  await pause();
  expect(used).toEqual([]);
  expect(words()).not.toContain(COMPUTER_READY_MESSAGE);
}, 20_000);

test("暂不 while the employee is still talking, then the computer comes online: nothing is said, and a way on is left", async () => {
  let end = () => {};
  answer = (run) => {
    const first = open(run, offers());
    end = () => first.finish([{ type: "RUN_FINISHED", ...run }]);
    return first.response;
  };
  const view = render(page());
  const user = await ask(view);
  await user.click(view.getByRole("button", { name: "暂不" }));
  await act(async () => end());
  await view.findByRole("button", { name: "不用电脑，请继续" });
  await comesOnline();
  await pause();
  expect(words()).toHaveLength(1);
  expect(cardOf(view)).toContain("你点过「暂不」");
  // The off-screen reminder can offer the same action. Exercise this card's own control.
  const card = view.container.querySelector<HTMLElement>(
    "[data-connect-computer]",
  );
  if (!card) throw new Error("The declined computer card disappeared");
  await user.click(within(card).getByRole("button", { name: "重新选择" }));
  await user.click(await view.findByRole("button", { name: "用它继续" }));
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
}, 20_000);

/* 应用的卡片和电脑的是同一条规矩，只是开口以前问的是另一个地方。 */
let gmails = 0;
/* 每张卡一个号：接着做过的卡片，这一页会记得。 */
const showsGmail = (id = `gmail-${++gmails}`) =>
  called(
    id,
    SHOW_APP_ACCESS_TOOL,
    connectAppRefusal({
      serverId: "composio-gmail",
      title: "Gmail",
      message: "Connect it and ask again.",
      agentId: BOT,
      reason: "access",
      blocked: true,
    }),
  );
const consent = `Refused. ${TEAM_BOT_CONSENT_MARKER}${JSON.stringify({ botId: "shared-bot", serverId: "composio-gmail", title: "Gmail" })} Ask them.`;

test.each<[string, boolean, (run: Run) => unknown[]]>([
  ["a plain turn", true, () => showsGmail()],
  [
    "the same app asked for twice, drawn as one card",
    true,
    () => [
      ...called(
        "gmail-refused",
        "mcp__composio-gmail__fetch",
        `Refused. ${connectAppRefusal({ serverId: "composio-gmail", title: "Gmail", message: "Connect it.", agentId: BOT })}`,
      ),
      ...showsGmail(),
    ],
  ],
  [
    "something else has run in the conversation since, or they took the task back",
    false,
    () => {
      stillLast = false;
      return showsGmail();
    },
  ],
  [
    "they stopped a step on their own computer",
    false,
    () => [
      ...called(
        "click-1",
        "computer_desktop_click",
        JSON.stringify({
          ok: false,
          error: `${desktopMessage("stopped")}操作期间动一下鼠标、按停止键，都会停下。`,
        }),
      ),
      ...showsGmail(),
    ],
  ],
  [
    "the computer card beside it still waits",
    false,
    () => [...showsGmail(), ...offers()],
  ],
])(
  "an app that becomes ready after %s: goes on by itself %p",
  async (_turn, byItself, events) => {
    answer = (run) =>
      sse([
        { type: "RUN_STARTED", ...run },
        ...events(run),
        { type: "RUN_FINISHED", ...run },
      ]);
    const view = render(page());
    await ask(view, () => appOf(view) === "not_connected");
    await pause();
    // 他在这张卡上点了去连接；过后 Gmail 能用了。
    await userEvent
      .setup({ document })
      .click(
        within(
          view.container.querySelector("[data-app-access]") as HTMLElement,
        ).getByRole("button", { name: /连接/ }),
      );
    await gmailReady();
    if (byItself)
      await waitFor(() =>
        expect(words().at(-1)).toBe(sentByItself(carryOnMessage("Gmail"))),
      );
    else {
      await view.findByRole("button", { name: "继续" });
      await pause();
      expect(words()).toHaveLength(1);
    }
  },
  20_000,
);

test("an app that an administrator switches on later: nobody pressed, so it is offered", async () => {
  answer = (run) =>
    sse([
      { type: "RUN_STARTED", ...run },
      ...showsGmail(),
      { type: "RUN_FINISHED", ...run },
    ]);
  const view = render(page());
  await ask(view, () => appOf(view) === "not_connected");
  await pause();
  await gmailReady();
  await view.findByRole("button", { name: "继续" });
  await pause();
  expect(words()).toHaveLength(1);
}, 20_000);

test("what is said in the conversation while the inbox is read is not the end of the turn", () => {
  const said = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant" },
  ];
  const input = { threadId: "t", runId: "r1" } as RunAgentInput;
  /** 跑完一轮正常的，收件箱读完以前对话里又来了一条（别的员工的答复）。 */
  const watched = () => {
    const turn = beginWatchedTurn("t");
    turn.watch({
      subscribe(subscriber) {
        const event = { type: "RUN_FINISHED", ...input };
        void subscriber.onRunFinishedEvent?.({ event, input } as never);
        return { unsubscribe() {} };
      },
    });
    return turn;
  };
  const view = renderHook(({ messages }) => useTurnEnd("t", messages), {
    initialProps: { messages: said },
  });
  act(() => {
    const turn = watched();
    expect(turn.over(true, said)).toBe(true);
    turn.settle(true);
  });
  expect(view.result.current).toEqual({
    how: "well",
    threadId: "t",
    runId: "r1",
  });
  const later = [...said, { id: "bot-answer:b:1", role: "assistant" }];
  view.rerender({ messages: later });
  expect(view.result.current).toBeUndefined();
  act(() => {
    const turn = watched();
    turn.over(true, said);
    view.rerender({ messages: later });
    turn.settle(true);
  });
  expect(view.result.current).toBeUndefined();
  // 停止以后，正在查的那一轮也不算了。
  act(() => {
    const turn = watched();
    turn.over(true, later);
    turnStopped("t");
    turn.settle(true);
  });
  expect(view.result.current).toBeUndefined();
});

const pendingHere = {
  id: "r1",
  status: "pending",
  createdAt: new Date().toISOString(),
  action: {
    botId: BOT,
    toolRef: "computer/desktop.click",
    effect: "write",
    scope: "once",
    threadId: channel.threadId,
    args: {},
    target: null,
  },
};

/** 收尾以后，收件箱里才来了一件要他批准的。 */
async function approvalArrives() {
  waiting = { requests: [pendingHere], questions: [] };
  await act(() =>
    queryClient.invalidateQueries({
      queryKey: approvalInboxOptions().queryKey,
    }),
  );
}

test("an approval that comes only after the turn has ended: the task is theirs to go on with", async () => {
  answer = plainTurn;
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  await approvalArrives();
  await waitFor(() => expect(cardOf(view)).not.toContain("员工会接着做"));
  await comesOnline();
  await view.findByRole("button", { name: "继续刚才的事" });
  await pause();
  expect(words()).toHaveLength(1);
  expect(used).toEqual([]);
}, 20_000);

test("an approval that comes while the server is asked whether to go on: nothing is said for them", async () => {
  let letGo = () => {};
  useHeld = new Promise((done) => {
    letGo = done;
  });
  answer = plainTurn;
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await comesOnline();
  await waitFor(() => expect(used).toHaveLength(1));
  await approvalArrives();
  await pause();
  await act(async () => letGo());
  const go = await view.findByRole("button", { name: "继续刚才的事" });
  await pause();
  expect(words()).toHaveLength(1);
  await userEvent.setup({ document }).click(go);
  await waitFor(() => expect(words().at(-1)).toBe(COMPUTER_READY_MESSAGE));
}, 20_000);

test.each<[string, (run: Run) => unknown[], (() => void)?]>([
  [
    "stopped from another window",
    (run) => [
      ...offers(),
      { type: "RUN_FINISHED", ...run, outcome: { type: "cancelled" } },
    ],
  ],
  [
    "stopped to wait for their approval",
    (run) => [
      ...offers(),
      {
        type: "RUN_FINISHED",
        ...run,
        outcome: {
          type: "interrupt",
          interrupts: [{ id: "i1", reason: "tool_call" }],
        },
      },
    ],
  ],
  [
    "an approval waits for them in this conversation",
    (run) => [...offers(), { type: "RUN_FINISHED", ...run }],
    () => {
      waiting = { requests: [pendingHere], questions: [] };
    },
  ],
  [
    "whether anything waits for them cannot be read",
    (run) => [...offers(), { type: "RUN_FINISHED", ...run }],
    () => {
      waiting = "unreadable";
    },
  ],
  [
    "they declined a step of it",
    (run) => [
      ...called(`send-${cards}`, "mcp__gmail__send", DECLINED_BY_PERSON),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "a colleague's use of their account still waits for them",
    (run) => [
      ...called(`share-${cards}`, "mcp__composio-gmail__send", consent),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it did something else, however well that went",
    (run) => [
      ...called(
        `count-${cards}`,
        "computer_run_command",
        JSON.stringify({ ok: true, exitCode: 0, stdout: "3\n" }),
      ),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it did something else after asking",
    (run) => [
      ...offers(),
      ...called(`after-${cards}`, "web_search", JSON.stringify("3 results")),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it asked them something in words",
    (run) => [
      ...offers(),
      ...said(`ask-${cards}`, "报告.txt 里已有的 3 行，要覆盖掉还是留着？"),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it drew something else for them",
    (run) => [
      ...offers(),
      {
        type: "ACTIVITY_SNAPSHOT",
        messageId: `drawn-${cards}`,
        activityType: "generative-ui-surface",
        content: {},
      },
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "an app of it is not connected yet",
    (run) => [
      ...showsGmail(`gmail-${cards}`),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "nobody knows whether a step of it happened",
    (run) => [
      ...called(
        `notes-${cards}`,
        "computer_app_call",
        JSON.stringify({
          ok: false,
          error: "「Notes」在 60 秒内没有返回。",
          outcomeUnknown: true,
        }),
      ),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "they would not sign in to a website for it",
    (run) => [
      ...called(
        `sign-in-${cards}`,
        "computer_request_sign_in",
        "The person chose not to sign in to https://a.example. Do not ask for the login another way.",
      ),
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it failed",
    (run) => [
      ...offers(),
      { type: "RUN_ERROR", ...run, message: "模型出错了" },
    ],
  ],
  ["the stream broke off", () => offers()],
  [
    "it ran out of steps",
    (run) => [
      ...offers(),
      { type: "CUSTOM", name: STEP_LIMIT_EVENT, value: { steps: 40 } },
      { type: "RUN_FINISHED", ...run },
    ],
  ],
  [
    "it ran out of time",
    (run) => [
      ...offers(),
      { type: "CUSTOM", name: TURN_LIMIT_EVENT, value: { reason: "time" } },
      { type: "RUN_FINISHED", ...run },
    ],
  ],
])(
  "%s: the task is theirs to go on with",
  async (_ending, events, before) => {
    before?.();
    answer = (run) => sse([{ type: "RUN_STARTED", ...run }, ...events(run)]);
    const view = render(page());
    await ask(view);
    await pause();
    await waitsForThem(view);
  },
  20_000,
);

test("read back after a reload or the next sign-in: theirs to go on with", async () => {
  answer = (run) => {
    const events = [
      { type: "RUN_STARTED", ...run },
      ...offers(),
      { type: "RUN_FINISHED", ...run },
    ];
    replay = [
      events[0],
      {
        type: "MESSAGES_SNAPSHOT",
        messages: [
          { id: "u1", role: "user", content: "把 3 个数字加到桌面" },
          {
            id: "a1",
            role: "assistant",
            toolCalls: [
              {
                id: `offer-${cards}`,
                type: "function",
                function: {
                  name: OFFER_CONNECT_COMPUTER_TOOL,
                  arguments: "{}",
                },
              },
            ],
          },
          {
            id: "r1",
            role: "tool",
            toolCallId: `offer-${cards}`,
            content: JSON.stringify("对方面前有一张卡片。"),
          },
        ] as Message[],
      },
      events.at(-1),
    ];
    return sse(events);
  };
  const view = render(page());
  await ask(view);
  await pressConnect(view);
  await waitFor(() => expect(cardOf(view)).toContain("员工会接着做"));
  view.unmount();
  await pause();
  forgetSession();
  const back = render(page());
  await waitFor(() => expect(cardOf(back)).not.toBe(""), { timeout: 5000 });
  await waitsForThem(back);
}, 20_000);
