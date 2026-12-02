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
import { type InfiniteData, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NextSteps } from "@xiongbao/shared/next-steps";
import { z } from "zod";
import { ChannelChat } from "@/components/channels/channel-chat";
import { NextStepPreference } from "@/components/settings/next-step-preference";
import {
  type AgentChannel,
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { queryClient } from "@/query-client";
import { STEP_LIMIT_EVENT } from "../../shared/step-limit";
import { settleReactWork } from "./settle-react-work";

/**
 * 下一步提示在单聊里的接法（Task 5）：真实的对话页、AG-UI 核心，对着一个照真实样子答话的运行时。
 *
 *  - 本标签页的一轮跑完：发一次 `POST next-steps`，带上这轮怎么结束的；第一句成了输入框的灰字，其余两句是
 *    输入框上方的按钮，点了只填字不发送。
 *  - 开关关着、有待回答的问题：不发请求。
 *  - 别的标签页跑的一轮（回放进来的）：不发请求，只读 `GET` 的缓存。
 *  - 请求还没回来就换了对话：旧对话的结果只进它自己的缓存，不出现在新对话里（Review Focus 4）。
 *  - 人按了停止（哪怕前一趟已经有了结果）、本对话有待批准的卡：不发请求。
 *  - 请求在路上时打了字又删掉：回来的提示也不出。
 */

const BOT = "next-bot";
const SINCE = "2026-12-01T00:00:00.000Z";
const channelA: AgentChannel = {
  id: "next-a",
  name: "Next A",
  agentIds: [BOT],
  threadId: "next-a-thread",
  active: true,
  lastMessageAt: SINCE,
};
const channelB: AgentChannel = {
  id: "next-b",
  name: "Next B",
  agentIds: [BOT],
  threadId: "next-b-thread",
  active: true,
  lastMessageAt: SINCE,
};
const NativeResponse = globalThis.Response;

const REPLY_ID = "reply-1";
const SUGGESTIONS: [string, string, string] = [
  "检查一遍结果",
  "把结果整理成文件给我",
  "接下来还能做什么",
];

/** What each thread holds, and what a join of it replays: set by each case. */
let stored: Record<string, Message[]> = {};
let replay: Record<string, unknown[]> = {};
let runs: RunAgentInput[] = [];
/** Every `POST next-steps`: which conversation, and the body it carried. */
let posts: { channelId: string; body: unknown }[] = [];
/** Every `GET next-steps`, by conversation. */
let gets: string[] = [];
/** What `GET next-steps` answers, by conversation. */
let cached: Record<string, NextSteps | null> = {};
/** How a `POST next-steps` is answered; by default at once, for the reply the run streamed. */
let answerPost: (channelId: string) => Promise<NextSteps | null> = async () =>
  steps(REPLY_ID);
let preferences: Record<string, unknown> = {};
/** How the run ends after its reply: finished by default. */
let ending: (run: { threadId: string; runId: string }) => unknown[] = (run) => [
  { type: "RUN_FINISHED", ...run },
];
/** Answers a run in place of the usual reply, when set: for a turn that is more than one run. */
let runAnswer: ((body: RunAgentInput) => Response) | null = null;
/** Ends a held run the way the runtime does when the person stops it. */
let stopSecondRun: (() => void) | null = null;
/** Questions the inbox lists once a run has started. */
let questionsAfterRun: unknown[] = [];
/** Approval requests the inbox lists once a run has started. */
let requestsAfterRun: unknown[] = [];
/** Holds a `PATCH /api/settings/preferences` until released, when set. */
let patchGate: Promise<void> | null = null;
let patches: unknown[] = [];
let originalFetch: typeof fetch;
let originalSocket: typeof WebSocket;

const steps = (messageId: string): NextSteps => ({
  messageId,
  suggestions: SUGGESTIONS,
  source: "model",
});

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
const said = (id: string, text: string) => [
  { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: text },
  { type: "TEXT_MESSAGE_END", messageId: id },
];
const sse = (events: unknown[]) =>
  new NativeResponse(frame(events), {
    headers: { "content-type": "text/event-stream" },
  });

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  originalSocket = globalThis.WebSocket;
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
      const threadOf = (path: string) =>
        [channelA, channelB].find((channel) => path.includes(channel.threadId))
          ?.threadId ?? "";
      if (url.pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: { [BOT]: { description: "Fixture", capabilities: {} } },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (url.pathname.endsWith("/connect")) {
        const body = (await request.json().catch(() => ({}))) as {
          threadId?: string;
        };
        return sse(replay[body.threadId ?? ""] ?? []);
      }
      if (url.pathname.endsWith("/run")) {
        const body = RunAgentInputSchema.parse(await request.json());
        runs.push(body);
        if (runAnswer) return runAnswer(body);
        return sse([
          { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
          ...said(REPLY_ID, "报告写好了。"),
          ...ending({ threadId: body.threadId, runId: body.runId }),
        ]);
      }
      if (url.pathname.match(/\/threads\/[^/]+\/messages$/))
        return NativeResponse.json({
          messages: stored[threadOf(url.pathname)] ?? [],
        });
      const nextSteps = url.pathname.match(
        /^\/api\/channels\/([^/]+)\/next-steps$/,
      );
      if (nextSteps) {
        const channelId = nextSteps[1] as string;
        if (request.method === "POST") {
          posts.push({ channelId, body: await request.json() });
          return NativeResponse.json({
            nextSteps: await answerPost(channelId),
          });
        }
        gets.push(channelId);
        return NativeResponse.json({ nextSteps: cached[channelId] ?? null });
      }
      if (/\/agent\/[^/]+\/stop\/[^/]+$/.test(url.pathname)) {
        stopSecondRun?.();
        return NativeResponse.json({ stopped: true });
      }
      if (url.pathname === "/api/me")
        return NativeResponse.json({
          user: {
            id: "person",
            name: "Sam",
            email: "sam@example.com",
            role: "admin",
            onboarding: null,
          },
        });
      if (
        url.pathname === "/api/settings/preferences" &&
        request.method === "PATCH"
      ) {
        const patch = (await request.json()) as Record<string, unknown>;
        patches.push(patch);
        await patchGate;
        preferences = { ...preferences, ...patch };
        return NativeResponse.json({ preferences });
      }
      if (url.pathname === "/api/settings/preferences")
        return NativeResponse.json({ preferences });
      if (url.pathname === "/api/agents")
        return NativeResponse.json({ agents: [] });
      if (url.pathname === `/api/agents/${BOT}`)
        return NativeResponse.json({
          agent: { id: BOT, visibility: "public", canManage: true },
        });
      if (url.pathname === `/api/components/for-agent/${BOT}`)
        return NativeResponse.json({ components: [] });
      if (url.pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (url.pathname === `/api/plugins/for/${BOT}`)
        return NativeResponse.json({ skills: [], tools: [] });
      if (url.pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      if (/\/api\/channels\/[^/]+\/(activity|busy)$/.test(url.pathname))
        return new NativeResponse(null, { status: 204 });
      if (url.pathname === "/api/approvals")
        return NativeResponse.json({
          enabled: true,
          requests: runs.length > 0 ? requestsAfterRun : [],
          rules: [],
          teamRules: [],
          questions: runs.length > 0 ? questionsAfterRun : [],
        });
      return NativeResponse.json({ error: "Not found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
});
beforeEach(() => {
  stored = {};
  replay = {};
  runs = [];
  posts = [];
  gets = [];
  cached = {};
  answerPost = async () => steps(REPLY_ID);
  preferences = { messageListEmphasis: "thread", nextStepSuggestions: true };
  questionsAfterRun = [];
  requestsAfterRun = [];
  patchGate = null;
  patches = [];
  runAnswer = null;
  stopSecondRun = null;
  ending = (run) => [{ type: "RUN_FINISHED", ...run }];
  queryClient.clear();
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: false,
    selfHostBanner: false,
    localEvaluation: false,
    edition: "team",
    chatServerComputerTools: false,
  });
  queryClient.setQueryData<InfiniteData<ChannelPage>>(channelKeys.list(), {
    pages: [
      {
        channels: [channelA, channelB].map(
          (channel) =>
            ({
              ...channel,
              summary: null,
              lastMessage: null,
              lastMessageAgentId: null,
              createdAt: SINCE,
              pinned: false,
              lastReadAt: null,
            }) satisfies ChannelSummary,
        ),
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });
});
afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalSocket;
  GlobalRegistrator.unregister();
});

/** A tool the page answers itself, so a turn that calls it is two runs: the call, then the rest. */
function LookAround() {
  useFrontendTool({
    name: "look_around",
    description: "Look at the page.",
    parameters: z.object({}),
    handler: async () => "看过了。",
  });
  return null;
}

function opened(channel: AgentChannel = channelA) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <LookAround />
        <ChannelChat channel={channel} runtimeAgentId={BOT} />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
}

type View = ReturnType<typeof render>;

async function ask(view: View, text: string) {
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }, { timeout: 5000 }),
    text,
  );
  await user.click(view.getByRole("button", { name: "发送消息" }));
  return user;
}

/** Waits for the reply, then long enough for anything the turn's end would have asked for. */
async function replied(view: View) {
  expect(
    await view.findByText("报告写好了。", undefined, { timeout: 5000 }),
  ).toBeTruthy();
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
}

const chip = (view: View, name: string) => view.queryByRole("button", { name });

test("a finished turn asks once for next steps and offers them in the box and above it", async () => {
  const view = opened();
  const user = await ask(view, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toEqual({
    channelId: channelA.id,
    body: { ending: "done" },
  });
  // 第一句是输入框里的灰字，其余两句是上方的按钮。
  expect(
    await view.findByText(SUGGESTIONS[0], undefined, { timeout: 5000 }),
  ).toBeTruthy();
  expect(chip(view, SUGGESTIONS[1])).not.toBeNull();
  expect(chip(view, SUGGESTIONS[2])).not.toBeNull();
  expect(chip(view, SUGGESTIONS[0])).toBeNull();

  // 点按钮只填字，不发送；输入框有字了，灰字和按钮都收起。
  await user.click(chip(view, SUGGESTIONS[1]) as HTMLElement);
  await waitFor(() =>
    expect(view.getByRole("textbox", { name: "消息" }).textContent).toBe(
      SUGGESTIONS[1],
    ),
  );
  expect(runs).toHaveLength(1);
  await waitFor(() => expect(chip(view, SUGGESTIONS[2])).toBeNull());
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(posts).toHaveLength(1);
}, 15_000);

test("a turn that ran out of steps asks for the limit ending", async () => {
  ending = (run) => [
    { type: "CUSTOM", name: STEP_LIMIT_EVENT, value: { steps: 80 } },
    { type: "RUN_FINISHED", ...run },
  ];
  const view = opened();
  await ask(view, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]?.body).toEqual({ ending: "limit" });
}, 15_000);

test("a turn that failed asks for the error ending", async () => {
  ending = () => [{ type: "RUN_ERROR", message: "模型不可用" }];
  // The SDK reports the failed run on the console; caught here so the run's output stays clean.
  const originalError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const view = opened();
    await ask(view, "把竞品报告写完");
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
    expect(posts[0]?.body).toEqual({ ending: "error" });
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(posts).toHaveLength(1);
    expect(logged.length).toBeGreaterThan(0);
  } finally {
    console.error = originalError;
  }
}, 15_000);

test("with the setting off nothing is asked for and nothing is offered", async () => {
  preferences = { messageListEmphasis: "thread", nextStepSuggestions: false };
  const view = opened();
  await ask(view, "把竞品报告写完");
  await replied(view);
  expect(posts).toHaveLength(0);
  expect(gets).toHaveLength(0);
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a question the Bot is waiting on holds the next steps back", async () => {
  questionsAfterRun = [
    {
      id: "q1",
      botId: BOT,
      threadId: channelA.threadId,
      channelId: channelA.id,
      question: "报告要中文还是英文？",
      createdAt: SINCE,
    },
  ];
  const view = opened();
  await ask(view, "把竞品报告写完");
  await replied(view);
  expect(posts).toHaveLength(0);
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a turn run in another tab is not asked about, but what it left is shown", async () => {
  stored[channelA.threadId] = [
    { id: "u1", role: "user", content: "把竞品报告写完" },
    { id: "a1", role: "assistant", content: "报告写好了。" },
  ];
  replay[channelA.threadId] = [
    { type: "RUN_STARTED", threadId: channelA.threadId, runId: "run-1" },
    ...said("a1", "报告写好了。"),
    { type: "RUN_FINISHED", threadId: channelA.threadId, runId: "run-1" },
  ];
  cached[channelA.id] = steps("a1");
  const view = opened();
  expect(
    await view.findByText(SUGGESTIONS[0], undefined, { timeout: 5000 }),
  ).toBeTruthy();
  expect(chip(view, SUGGESTIONS[1])).not.toBeNull();
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(posts).toHaveLength(0);
}, 15_000);

test("next steps written for an earlier message are not offered", async () => {
  stored[channelA.threadId] = [
    { id: "u1", role: "user", content: "把竞品报告写完" },
    { id: "a1", role: "assistant", content: "报告写好了。" },
  ];
  // 缓存里的是上一轮的。
  cached[channelA.id] = steps("a0");
  const view = opened();
  expect(
    await view.findByText("报告写好了。", undefined, { timeout: 5000 }),
  ).toBeTruthy();
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a late answer for another conversation is dropped", async () => {
  let answer!: (steps: NextSteps) => void;
  answerPost = () =>
    new Promise<NextSteps | null>((resolve) => {
      answer = resolve;
    });
  stored[channelB.threadId] = [
    { id: "u-b", role: "user", content: "今天的日程" },
    { id: REPLY_ID, role: "assistant", content: "今天没有安排。" },
  ];
  const first = opened(channelA);
  await ask(first, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });

  // 请求还在路上，人换到了另一段对话（路由按对话重新挂载）。
  first.unmount();
  const second = opened(channelB);
  expect(
    await second.findByText("今天没有安排。", undefined, { timeout: 5000 }),
  ).toBeTruthy();
  await act(async () => {
    answer(steps(REPLY_ID));
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));

  // 只进了旧对话自己的缓存，新对话里什么也没有。
  await waitFor(() =>
    expect(
      queryClient.getQueryData<NextSteps | null>(
        channelKeys.nextSteps(channelA.id),
      ),
    ).toEqual(steps(REPLY_ID)),
  );
  expect(
    queryClient.getQueryData<NextSteps | null>(
      channelKeys.nextSteps(channelB.id),
    ),
  ).toBe(null);
  expect(second.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(chip(second, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("a person who stops a turn after its first run gets no next steps", async () => {
  let secondRun!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    secondRun = resolve;
  });
  runAnswer = (body) => {
    const run = { threadId: body.threadId, runId: body.runId };
    if (runs.length === 1) {
      // The first run calls a tool the page answers, and finishes: the turn goes on in a second run.
      const parentMessageId = `call-message-${body.runId}`;
      return sse([
        { type: "RUN_STARTED", ...run },
        {
          type: "TOOL_CALL_START",
          toolCallId: "look-1",
          toolCallName: "look_around",
          parentMessageId,
        },
        { type: "TOOL_CALL_ARGS", toolCallId: "look-1", delta: "{}" },
        { type: "TOOL_CALL_END", toolCallId: "look-1" },
        { type: "RUN_FINISHED", ...run },
      ]);
    }
    // The second run stays open until it is stopped; the runtime then ends it, cancelled.
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(frame([{ type: "RUN_STARTED", ...run }])),
        );
        stopSecondRun = () => {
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
        secondRun();
      },
    });
    return new NativeResponse(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const view = opened();
  const user = await ask(view, "把竞品报告写完");
  await secondStarted;
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 5000 });
  await user.click(
    await view.findByRole("button", { name: "停止员工" }, { timeout: 5000 }),
  );
  await waitFor(
    () => expect(view.queryByRole("button", { name: "停止员工" })).toBeNull(),
    { timeout: 5000 },
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(posts).toHaveLength(0);
}, 15_000);

test("an approval waiting in this conversation holds the next steps back", async () => {
  requestsAfterRun = [
    {
      id: "r1",
      status: "pending",
      createdAt: SINCE,
      action: {
        botId: BOT,
        toolRef: "app:send",
        effect: "write",
        scope: "once",
        threadId: channelA.threadId,
        args: {},
        target: null,
      },
    },
  ];
  const view = opened();
  await ask(view, "把竞品报告写完");
  await replied(view);
  expect(posts).toHaveLength(0);
}, 15_000);

test("an approval waiting in another conversation does not", async () => {
  requestsAfterRun = [
    {
      id: "r2",
      status: "pending",
      createdAt: SINCE,
      action: {
        botId: BOT,
        toolRef: "app:send",
        effect: "write",
        scope: "once",
        threadId: channelB.threadId,
        args: {},
        target: null,
      },
    },
  ];
  const view = opened();
  await ask(view, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
}, 15_000);

test("typing and clearing the box while the next steps are on their way keeps them away", async () => {
  let answer!: (steps: NextSteps) => void;
  answerPost = () =>
    new Promise<NextSteps | null>((resolve) => {
      answer = resolve;
    });
  const view = opened();
  const user = await ask(view, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });

  const box = view.getByRole("textbox", { name: "消息" });
  await user.type(box, "等一下");
  await waitFor(() => expect(box.textContent).toBe("等一下"));
  box.innerHTML = "";
  fireEvent.input(box);
  await waitFor(() => expect(box.textContent).toBe(""));

  await act(async () => {
    answer(steps(REPLY_ID));
  });
  await waitFor(() =>
    expect(
      queryClient.getQueryData<NextSteps | null>(
        channelKeys.nextSteps(channelA.id),
      ),
    ).toEqual(steps(REPLY_ID)),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 15_000);

test("turning the setting off in an open conversation hides the next steps at once and asks no more", async () => {
  let release = () => {};
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <LookAround />
        <NextStepPreference />
        <ChannelChat channel={channelA} runtimeAgentId={BOT} />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
  const user = await ask(view, "把竞品报告写完");
  await waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(
    await view.findByText(SUGGESTIONS[0], undefined, { timeout: 5000 }),
  ).toBeTruthy();
  expect(chip(view, SUGGESTIONS[1])).not.toBeNull();

  // 保存还在路上（PATCH 被拦住）：开关一拨，灰字和按钮当场就收起，不等服务器。
  patchGate = new Promise((resolve) => {
    release = resolve;
  });
  const toggle = view.getByRole("switch", { name: "输入框下一步提示" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await user.click(toggle);
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toEqual({ nextStepSuggestions: false });
  await waitFor(() => expect(view.queryByText(SUGGESTIONS[0])).toBeNull());
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
  expect(chip(view, SUGGESTIONS[2])).toBeNull();
  await act(async () => {
    release();
  });
  await waitFor(() =>
    expect(toggle.getAttribute("aria-checked")).toBe("false"),
  );

  // 再跑一轮：不再要。
  const box = view.getByRole("textbox", { name: "消息" });
  await user.type(box, "再导出一份");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(2), { timeout: 5000 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(posts).toHaveLength(1);
  expect(view.queryByText(SUGGESTIONS[0])).toBeNull();
  expect(chip(view, SUGGESTIONS[1])).toBeNull();
}, 20_000);
