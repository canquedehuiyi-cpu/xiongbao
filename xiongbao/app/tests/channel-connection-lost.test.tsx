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
import { CopilotKitProvider as ChatRuntimeProvider } from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChannelChat } from "@/components/channels/channel-chat";
import { stashFirstMessage } from "@/components/channels/transcript-messages";
import { authKeys } from "@/lib/auth/queries";
import type { AgentChannel } from "@/lib/channels/queries";
import { unsentAt } from "@/lib/channels/unsent";
import { queryClient } from "@/query-client";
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
let taken: (ids: string[]) => { running?: boolean; taken?: string[] } | null;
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
        return NativeResponse.json({ agents: [] });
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
        const said = taken(ids);
        if (said === null) throw new TypeError("Failed to fetch");
        return NativeResponse.json({
          running: false,
          taken: [],
          unclear: false,
          gone: [],
          ...said,
        });
      }
      if (/\/threads\/[^/]+\/messages$/.test(pathname))
        return NativeResponse.json({ messages: stored });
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
