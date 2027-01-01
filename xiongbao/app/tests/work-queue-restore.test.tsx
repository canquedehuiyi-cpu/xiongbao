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
import { type InfiniteData, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChannelChat } from "@/components/channels/channel-chat";
import type { ComposerDraft } from "@/components/channels/composer/draft";
import { ConversationView } from "@/components/channels/conversation-view";
import { forgetPerson } from "@/lib/auth/mutations";
import { authKeys } from "@/lib/auth/queries";
import { checkSession, SessionWatch } from "@/lib/auth/session-watch";
import { attachmentUrl } from "@/lib/channels/attachments";
import {
  type AgentChannel,
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import { unsentAt } from "@/lib/channels/unsent";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * 复现并回归：对话忙时追加文字和附件，恰遇账号断开/结果未知时的提示、恢复、隔离、取消、重试与防连点。
 */

const NativeResponse = globalThis.Response;
const QUEUED_CUT_REASON =
  "熊宝账号停用或注销了，这件活停在这里，没有做完，也不会自己接着做。需要的话请重新交代，已经做了的部分就不用再说一遍。";
const NOT_STARTED_CUT_REASON =
  "熊宝账号停用或注销了，这句话还没有交给员工，什么都没有做，也不会自己接着做。需要的话请重新交代。";

const channel: AgentChannel = {
  id: "cut-queue-channel",
  name: "Cut queue",
  agentIds: ["cut-queue-bot"],
  threadId: "cut-queue-thread",
  active: true,
  lastMessageAt: "2026-12-26T00:00:00.000Z",
};

const opening = {
  id: "opening",
  role: "assistant",
  content: "Stored opening",
} satisfies Message;

/** 服务器上这段对话里的消息。 */
let history: Message[] = [opening];
let runs: RunAgentInput[] = [];
let deletes: string[] = [];
/** 服务器答「收到没有」。默认：没收到，也没有在跑的。 */
let taken: (ids: string[]) => {
  running?: boolean;
  taken?: string[];
  unclear?: boolean;
  gone?: string[];
};
let runAnswers: ((input: RunAgentInput) => Promise<Response>)[] = [];
let meAnswer: () => Response = () =>
  NativeResponse.json({
    user: {
      id: "user-a",
      email: "a@example.test",
      role: "user",
      onboarding: null,
    },
  });
let originalFetch: typeof fetch;

function sse(events: unknown[]) {
  return new NativeResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function finished(input: RunAgentInput) {
  return sse([
    { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId },
    { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId },
  ]);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setCurrentUser(id: string) {
  queryClient.setQueryData(authKeys.currentUser(), {
    id,
    email: `${id}@example.test`,
    role: "user",
    onboarding: null,
  });
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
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
      if (init?.method === "DELETE") {
        deletes.push(url.pathname);
        return new NativeResponse(null, { status: 204 });
      }
      if (url.pathname === "/api/me") return meAnswer();
      if (url.pathname === "/api/agents")
        return NativeResponse.json({ agents: [] });
      if (url.pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      if (url.pathname === "/api/plugins/for/cut-queue-bot")
        return NativeResponse.json({ skills: [], tools: [] });
      if (url.pathname === "/api/agents/cut-queue-bot")
        return NativeResponse.json({
          agent: {
            id: "cut-queue-bot",
            visibility: "public",
            canManage: true,
          },
        });
      if (url.pathname === "/api/components/for-agent/cut-queue-bot")
        return NativeResponse.json({ components: [] });
      if (url.pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (url.pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: {
            "cut-queue-bot": { description: "Fixture", capabilities: {} },
          },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (url.pathname.endsWith("/connect"))
        return sse([
          { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
          { type: "MESSAGES_SNAPSHOT", messages: history },
          { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
        ]);
      if (url.pathname.endsWith("/run")) {
        const request =
          input instanceof Request ? input : new Request(url, init);
        const body = RunAgentInputSchema.parse(await request.json());
        const answer = runAnswers[runs.length];
        runs.push(body);
        return answer ? await answer(body) : finished(body);
      }
      if (/\/api\/channels\/[^/]+\/attachments$/.test(url.pathname)) {
        const body = init?.body as FormData;
        const file = body.get("file") as File;
        return NativeResponse.json(
          {
            id: `stored-${file.name}`,
            name: file.name,
            mimeType: "text/plain",
          },
          { status: 201 },
        );
      }
      if (/\/api\/channels\/[^/]+\/taken$/.test(url.pathname)) {
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        return NativeResponse.json({
          running: false,
          taken: [],
          unclear: false,
          gone: [],
          ...taken(ids),
        });
      }
      if (/\/api\/channels\/[^/]+\/(activity|busy)$/.test(url.pathname))
        return new NativeResponse(null, { status: 204 });
      if (/\/threads\/[^/]+\/messages$/.test(url.pathname))
        return NativeResponse.json({ messages: history });
      throw new Error(`Unexpected fixture request: ${url.pathname}`);
    },
    {
      preconnect() {
        throw new Error("Unexpected fixture preconnect");
      },
    },
  );
});

beforeEach(() => {
  history = [opening];
  runs = [];
  deletes = [];
  runAnswers = [];
  taken = () => ({});
  sessionStorage.clear();
  localStorage.clear();
  meAnswer = () =>
    NativeResponse.json({
      user: {
        id: "user-a",
        email: "a@example.test",
        role: "user",
        onboarding: null,
      },
    });
  queryClient.clear();
  setCurrentUser("user-a");
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

function cacheChannel() {
  const summary: ChannelSummary = {
    ...channel,
    summary: null,
    lastMessage: null,
    lastMessageAgentId: "cut-queue-bot",
    lastMessageAt: channel.lastMessageAt,
    createdAt: "2026-12-26T00:00:00.000Z",
    pinned: false,
    lastReadAt: null,
  };
  queryClient.setQueryData<InfiniteData<ChannelPage>>(channelKeys.list(), {
    pages: [{ channels: [summary], nextCursor: null }],
    pageParams: [""],
  });
}

async function mountChannel(userId = "user-a") {
  setCurrentUser(userId);
  cacheChannel();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionWatch />
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <ChannelChat channel={channel} runtimeAgentId="cut-queue-bot" />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
  await view.findByText(opening.content);
  return view;
}

function drop(target: Element, files: File[]) {
  fireEvent.drop(target, {
    dataTransfer: { files, items: [], types: ["Files"] },
  });
}

async function uploaded(view: RenderResult, names: readonly string[]) {
  await waitFor(() => {
    for (const name of names) {
      expect(view.queryByLabelText(`移除 ${name}`)).not.toBeNull();
    }
    const button = (view.queryByLabelText("发送消息") ??
      view.queryByLabelText("排队发送")) as HTMLButtonElement | null;
    expect(button?.disabled).toBe(false);
  });
}

async function queueTextAndFile(
  view: RenderResult,
  text: string,
  fileName: string,
) {
  const user = userEvent.setup({ document: view.container.ownerDocument });
  const form = view.container.querySelector("form") as HTMLFormElement;
  drop(form, [new File([text], fileName, { type: "text/plain" })]);
  await uploaded(view, [fileName]);
  if (text) {
    await user.type(view.getByRole("textbox", { name: "消息" }), text);
  }
  await user.click(view.getByRole("button", { name: "排队发送" }));
  await waitFor(() =>
    expect(
      view.container.querySelector("[aria-label^='移除排队消息']"),
    ).not.toBeNull(),
  );
}

test("对话忙时追加文字和附件，出队恰好遇账号断开：提示未确认/结果未知、保留原文和附件、卸载不删、换号不泄露且不自动重发", async () => {
  const firstRun = deferred<Response>();
  // 断开那一刻的那一轮没留下记录：服务器也说不准。
  taken = () => ({ unclear: true });
  runAnswers = [
    () => firstRun.promise,
    async () =>
      sse([
        {
          type: "RUN_ERROR",
          message: QUEUED_CUT_REASON,
          code: "unavailable",
        },
      ]),
  ];

  const view = await mountChannel("user-a");
  const user = userEvent.setup({ document: view.container.ownerDocument });

  await user.type(view.getByRole("textbox", { name: "消息" }), "第一轮");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(1));

  await queueTextAndFile(view, "补充报价附件", "quote.txt");

  firstRun.resolve(finished(runs[0] as RunAgentInput));
  await waitFor(() => expect(runs).toHaveLength(2));

  await waitFor(() => {
    expect(view.getByRole("button", { name: /确认重发/ })).toBeTruthy();
  });
  const parked = view.container
    .querySelector("[aria-label^='移除排队消息']")
    ?.closest("[data-slot='message']");
  expect(parked?.textContent).toContain("发送结果未知，未自动重发");
  expect(parked?.textContent).toContain("补充报价附件");
  expect(parked?.textContent).toContain("quote.txt");
  expect(deletes).toEqual([]);

  const savedA = unsentAt({
    accountId: "user-a",
    channelId: channel.id,
  });
  expect(savedA).toHaveLength(1);
  expect(savedA[0]?.status).toBe("unknown");
  expect(savedA[0]?.text).toBe("补充报价附件");
  expect(savedA[0]?.attachments[0]?.source.value).toBe(
    attachmentUrl("stored-quote.txt"),
  );

  // 发一条无关的新消息，结果未知的条目不能被悄悄并入自动重复发。
  await user.type(view.getByRole("textbox", { name: "消息" }), "刚才成功了吗");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(3));
  expect(runs[2]?.messages.at(-1)?.content).toBe("刚才成功了吗");
  await settleReactWork();
  expect(runs).toHaveLength(3);

  // 卸载不删附件行，换号 B 看不到 A 的任何记录。
  view.unmount();
  await settleReactWork();
  expect(deletes).toEqual([]);

  const viewB = await mountChannel("user-b");
  expect(viewB.queryByRole("button", { name: /确认重发|重试/ })).toBeNull();
  expect(viewB.queryByText("补充报价附件")).toBeNull();
  expect(viewB.queryByText("quote.txt")).toBeNull();
  viewB.unmount();

  // 切回同账号 A，仍可恢复原文和附件。
  const restored = await mountChannel("user-a");
  await waitFor(() => {
    expect(restored.getByRole("button", { name: /确认重发/ })).toBeTruthy();
  });
  const row = restored.container
    .querySelector("[aria-label^='移除排队消息']")
    ?.closest("[data-slot='message']");
  expect(row?.textContent).toContain("补充报价附件");
  expect(row?.textContent).toContain("quote.txt");
});

test("出队请求返回 HTTP 401（账号失效）：标为未发送、触发会话检查、保留原文和附件并支持手动重试", async () => {
  const firstRun = deferred<Response>();
  const retryRun = deferred<Response>();
  let meChecks = 0;
  meAnswer = () => {
    meChecks += 1;
    return NativeResponse.json({
      user: {
        id: "user-a",
        email: "a@example.test",
        role: "user",
        onboarding: null,
      },
    });
  };
  runAnswers = [
    () => firstRun.promise,
    async () => new NativeResponse("unauthorized", { status: 401 }),
    () => retryRun.promise,
  ];

  const view = await mountChannel("user-a");
  const user = userEvent.setup({ document: view.container.ownerDocument });

  await user.type(view.getByRole("textbox", { name: "消息" }), "开工");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(1));

  await queueTextAndFile(view, "合同补充", "contract.txt");

  firstRun.resolve(finished(runs[0] as RunAgentInput));
  await waitFor(() => expect(runs).toHaveLength(2));

  await waitFor(() => {
    expect(view.getByRole("button", { name: /重试发送/ })).toBeTruthy();
  });
  await waitFor(() => expect(meChecks).toBeGreaterThan(0));
  const row = view.container
    .querySelector("[aria-label^='移除排队消息']")
    ?.closest("[data-slot='message']");
  expect(row?.textContent).toContain("未发送");
  expect(row?.textContent).toContain("账号已断开或登录失效");
  expect(deletes).toEqual([]);

  // 连续点击重试两次，只能发起一次请求。
  const retryButton = view.getByRole("button", { name: /重试发送/ });
  fireEvent.click(retryButton);
  fireEvent.click(retryButton);
  await waitFor(() => expect(runs).toHaveLength(3));
  await settleReactWork();
  expect(runs).toHaveLength(3);
  expect(JSON.stringify(runs[2]?.messages.at(-1)?.content)).toContain(
    "合同补充",
  );
  expect(JSON.stringify(runs[2]?.messages.at(-1)?.content)).toContain(
    attachmentUrl("stored-contract.txt"),
  );

  retryRun.resolve(finished(runs[2] as RunAgentInput));
  await waitFor(() =>
    expect(view.queryByRole("button", { name: /重试发送/ })).toBeNull(),
  );
  expect(unsentAt({ accountId: "user-a", channelId: channel.id })).toEqual([]);
});

test("还没交给员工就断开：对话里已经有这句话，不再列成没发出去，也不自动重发", async () => {
  const firstRun = deferred<Response>();
  runAnswers = [
    () => firstRun.promise,
    async (input) =>
      sse([
        { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId },
        {
          type: "RUN_ERROR",
          message: NOT_STARTED_CUT_REASON,
          code: "unavailable",
        },
      ]),
  ];

  const view = await mountChannel("user-a");
  const user = userEvent.setup({ document: view.container.ownerDocument });

  await user.type(view.getByRole("textbox", { name: "消息" }), "第一条");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(1));

  await queueTextAndFile(view, "付款说明", "pay.txt");
  // 这句话和「什么都没有做」都记在对话里。
  taken = (ids) => ({ taken: ids });

  firstRun.resolve(finished(runs[0] as RunAgentInput));
  await waitFor(() => expect(runs).toHaveLength(2));
  await waitFor(() =>
    expect(view.queryByLabelText(/^移除排队消息/)).toBeNull(),
  );
  await settleReactWork();
  expect(view.queryByRole("button", { name: /确认重发|重试发送/ })).toBeNull();
  expect(view.getAllByText("付款说明")).toHaveLength(1);
  expect(unsentAt({ accountId: "user-a", channelId: channel.id })).toEqual([]);
  expect(deletes).toEqual([]);

  // 另跑一轮也不自动补发。
  await user.type(view.getByRole("textbox", { name: "消息" }), "查询状态");
  await user.click(view.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(runs).toHaveLength(3));
  expect(runs[2]?.messages.at(-1)?.content).toBe("查询状态");
  await settleReactWork();
  expect(runs).toHaveLength(3);
});

test("排队尚未出队时会话断开（SessionWatch lost）：转未发送并落盘、卸载不删附件、重连恢复；换号 switched 不删旧账号附件", async () => {
  const left: string[] = [];
  meAnswer = () => new NativeResponse("no", { status: 401 });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionWatch />
      <ConversationView
        accountId="user-a"
        channelId="ch-1"
        messages={[]}
        onSubmit={() => Promise.resolve()}
        pending
        queueWhileBusy
        workspaceId="ws-1"
      />
    </QueryClientProvider>,
  );

  await queueTextAndFile(view, "排队中断测试", "queued.txt");
  await checkSession((path) => left.push(path));
  expect(left).toEqual(["/sign"]);

  // 断开后卸载不能调用 DELETE，且已按账号和工作区持久化。
  view.unmount();
  await settleReactWork();
  expect(deletes).toEqual([]);
  expect(
    unsentAt({ accountId: "user-a", workspaceId: "ws-1", channelId: "ch-1" }),
  ).toMatchObject([{ text: "排队中断测试", status: "unsent" }]);

  // 不同工作区 / 不同账号 / 不同对话均不可见。
  for (const isolated of [
    { accountId: "user-b", workspaceId: "ws-1", channelId: "ch-1" },
    { accountId: "user-a", workspaceId: "ws-2", channelId: "ch-1" },
    { accountId: "user-a", workspaceId: "ws-1", channelId: "ch-2" },
  ]) {
    const other = render(
      <ConversationView
        {...isolated}
        messages={[]}
        onSubmit={() => Promise.resolve()}
        queueWhileBusy
      />,
    );
    expect(other.queryByText("排队中断测试")).toBeNull();
    expect(other.queryByRole("button", { name: /重试发送/ })).toBeNull();
    other.unmount();
  }

  // 同账号同工作区同对话重开可恢复；显式移除后不再复活且释放附件。
  const back = render(
    <ConversationView
      accountId="user-a"
      channelId="ch-1"
      messages={[]}
      onSubmit={() => Promise.resolve()}
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  await waitFor(() => {
    expect(back.getByRole("button", { name: /重试发送/ })).toBeTruthy();
  });
  expect(back.getByText("排队中断测试")).toBeTruthy();
  expect(back.getByText("queued.txt")).toBeTruthy();

  fireEvent.click(back.getByLabelText(/移除排队消息/));
  await waitFor(() =>
    expect(deletes).toEqual([attachmentUrl("stored-queued.txt")]),
  );
  back.unmount();

  const afterCancel = render(
    <ConversationView
      accountId="user-a"
      channelId="ch-1"
      messages={[]}
      onSubmit={() => Promise.resolve()}
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  expect(afterCancel.queryByText("排队中断测试")).toBeNull();
  expect(afterCancel.queryByRole("button", { name: /重试发送/ })).toBeNull();
  afterCancel.unmount();

  // 换号（switched）：卸载不得拿着新账号会话删除旧账号的附件。
  deletes = [];
  meAnswer = () =>
    NativeResponse.json({
      user: {
        id: "user-b",
        email: "b@example.test",
        role: "user",
        onboarding: null,
      },
    });
  setCurrentUser("user-a");
  const switchView = render(
    <QueryClientProvider client={queryClient}>
      <SessionWatch />
      <ConversationView
        accountId="user-a"
        channelId="ch-switch"
        messages={[]}
        onSubmit={() => Promise.resolve()}
        pending
        queueWhileBusy
        workspaceId="ws-1"
      />
    </QueryClientProvider>,
  );
  await queueTextAndFile(switchView, "旧账号排队", "old.txt");
  const switchLeft: string[] = [];
  await checkSession((path) => switchLeft.push(path));
  expect(switchLeft).toEqual(["/"]);
  switchView.unmount();
  await settleReactWork();
  expect(deletes).toEqual([]);
});

test("手动重试失败时保留条目和最新原因；同账号重试不会自动并入或连发", async () => {
  const attempts: ComposerDraft[] = [];
  let shouldFail = true;
  let pendingRetry = deferred<void>();
  const onSubmit = (draft: ComposerDraft) => {
    attempts.push(draft);
    if (shouldFail) return Promise.reject(new Error("网络断开"));
    return pendingRetry.promise;
  };

  const view = render(
    <ConversationView
      accountId="user-a"
      channelId="ch-retry"
      messages={[]}
      onSubmit={onSubmit}
      pending
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  await queueTextAndFile(view, "重试文本", "retry.txt");

  // 结束忙状态 -> 首次出队失败 -> 问过服务器，确实没收到。
  view.rerender(
    <ConversationView
      accountId="user-a"
      channelId="ch-retry"
      messages={[]}
      onSubmit={onSubmit}
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  await waitFor(() => expect(attempts).toHaveLength(1));
  await waitFor(() => {
    expect(view.getByRole("button", { name: /重试发送/ })).toBeTruthy();
  });

  // 切换 pending true -> false 不得自动重发。
  view.rerender(
    <ConversationView
      accountId="user-a"
      channelId="ch-retry"
      messages={[]}
      onSubmit={onSubmit}
      pending
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  view.rerender(
    <ConversationView
      accountId="user-a"
      channelId="ch-retry"
      messages={[]}
      onSubmit={onSubmit}
      queueWhileBusy
      workspaceId="ws-1"
    />,
  );
  await settleReactWork();
  expect(attempts).toHaveLength(1);

  // 手动重试再次失败，仍保留原文和附件。
  fireEvent.click(view.getByRole("button", { name: /重试发送/ }));
  await waitFor(() => expect(attempts).toHaveLength(2));
  await waitFor(() => {
    expect(view.getByRole("button", { name: /重试发送/ })).toBeTruthy();
  });
  expect(view.getByText("重试文本")).toBeTruthy();
  expect(view.getByText("retry.txt")).toBeTruthy();

  // 手动重试成功且连点两次只发出一次。
  shouldFail = false;
  pendingRetry = deferred<void>();
  const button = view.getByRole("button", { name: /重试发送/ });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(attempts).toHaveLength(3));
  await settleReactWork();
  expect(attempts).toHaveLength(3);
  expect(attempts[2]?.text).toBe("重试文本");
  expect(attempts[2]?.attachments[0]?.source.value).toBe(
    attachmentUrl("stored-retry.txt"),
  );

  pendingRetry.resolve();
  await waitFor(() =>
    expect(view.queryByRole("button", { name: /重试发送/ })).toBeNull(),
  );
  expect(
    unsentAt({
      accountId: "user-a",
      workspaceId: "ws-1",
      channelId: "ch-retry",
    }),
  ).toEqual([]);
});

/** 写了一半没发：有字、有传好的附件。 */
async function halfWritten(view: RenderResult, text: string, file: string) {
  const user = userEvent.setup({ document: view.container.ownerDocument });
  const form = view.container.querySelector("form") as HTMLFormElement;
  drop(form, [new File([text], file, { type: "text/plain" })]);
  await uploaded(view, [file]);
  await user.type(view.getByRole("textbox", { name: "消息" }), text);
}

test.each([
  ["在这一页退出登录", () => forgetPerson(queryClient)],
  ["别的标签页退出了登录，这一页才发现", () => checkSession(() => {})],
  [
    "这一页发现已经换了人登录",
    () => {
      meAnswer = () =>
        NativeResponse.json({
          user: {
            id: "user-b",
            email: "b@example.test",
            role: "user",
            onboarding: null,
          },
        });
      return checkSession(() => {});
    },
  ],
])(
  "写了一半没发，%s：字和附件留给本人，不删附件，别人登录看不到",
  async (_how, leaves) => {
    const view = await mountChannel();
    await halfWritten(view, "halfdraft", "half.txt");
    meAnswer = () => new NativeResponse("no", { status: 401 });
    await leaves();
    view.unmount();
    await settleReactWork();
    expect(deletes).toEqual([]);

    const signsIn = (id: string) => {
      queryClient.clear();
      meAnswer = () =>
        NativeResponse.json({
          user: { id, email: "x@example.test", role: "user", onboarding: null },
        });
      return mountChannel(id);
    };
    const other = await signsIn("user-b");
    expect(other.container.textContent).not.toContain("halfdraft");
    expect(other.queryByLabelText("移除 half.txt")).toBeNull();
    other.unmount();

    const back = await signsIn("user-a");
    expect(back.container.textContent).toContain("halfdraft");
    expect(back.queryByLabelText("移除 half.txt")).not.toBeNull();
    expect(deletes).toEqual([]);
  },
);

test("断开时还没交给员工的那句：本人回来按「重新发送」，原话和附件照原样交给员工，只做一遍", async () => {
  const content = [
    { type: "text" as const, text: "把三月的账对一遍" },
    {
      type: "document" as const,
      source: { type: "url" as const, value: attachmentUrl("row-1") },
      metadata: { attachmentId: "row-1", filename: "三月.txt" },
    },
  ];
  history = [
    opening,
    { id: "said-1", role: "user", content },
    {
      id: "not-started-run-7",
      role: "assistant",
      content: NOT_STARTED_CUT_REASON,
    },
  ];
  const view = await mountChannel();
  const press = await view.findByRole("button", { name: "重新发送" });
  await settleReactWork();
  expect(runs).toEqual([]);

  fireEvent.click(press);
  await waitFor(() => expect(runs).toHaveLength(1));
  await settleReactWork();
  expect(runs).toHaveLength(1);
  expect(runs[0]?.messages.at(-1)).toMatchObject({
    id: "not-started-run-7-again",
    role: "user",
    content,
  });
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "重新发送" })).toBeNull(),
  );
  expect(deletes).toEqual([]);
});
