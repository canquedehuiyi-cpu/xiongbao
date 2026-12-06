import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { CopilotKitProvider as ChatRuntimeProvider } from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChannelChat } from "@/components/channels/channel-chat";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { type AgentChannel, channelQueryOptions } from "@/lib/channels/queries";
import { queryClient } from "@/query-client";
import { Route as ChannelNewRoute } from "@/routes/_authed/_app/channel/new";
import { editRoute } from "./route-sandbox";
import { settleReactWork } from "./settle-react-work";

/**
 * 新对话的第一条消息带附件（v0.2.21 验收 P3-11）。
 *
 * 从前新对话页（`/channel/new`）在第一条消息发出之前，`+` 是灰的、粘贴的截图什么都不加、拖进来的文件被告知
 * 「这里还没有对话」，而空白页上写着「附件和 @ 都可以用」。现在附件先放在输入框里，对话建好之后、第一条消息
 * 发出之前上传，随第一条消息一起发出去，和以后带附件的消息一样。
 *
 * HTTP 以下全是真的：路由、输入框、开始对话的流程、交给 `ChannelChat` 的那一下和发出的那一轮。只有 `fetch`
 * 是假的，做法同 `new-conversation-model.test.tsx`。
 */

const NativeResponse = globalThis.Response;
const BOT = "terra-bot";

const bot: AgentProfile = {
  modelRef: null,
  persona: null,
  avatarSeed: "seed",
  builtIn: true,
  canManage: true,
  endpoint: null,
  hasAuth: false,
  hasCallbackToken: false,
  isolated: false,
  isolationActive: false,
  isolationOffReason: null,
  hidden: false,
  pinned: false,
  mine: true,
  name: "Terra Bot",
  roleDescription: "Answers questions.",
  systemOwned: false,
  title: "",
  visibility: "private",
  id: BOT,
  runsOnXiongBaoModel: false,
};

const second: AgentProfile = { ...bot, id: "luna-bot", name: "Luna Bot" };

const channel: AgentChannel = {
  id: "new-attachment-channel",
  name: "Terra Bot",
  agentIds: [BOT],
  threadId: "new-attachment-thread",
  active: true,
  lastMessageAt: "2026-12-05T00:00:00.000Z",
};

/** 离开浏览器的请求，按顺序。 */
let trail: string[] = [];
/** 每次上传带的 `uploadGroup`。 */
let groups: string[] = [];
/** 第一轮里人说的那一条的内容。 */
let sentContent: unknown;
let uploadFails = false;
let originalFetch: typeof fetch;

function sse(events: unknown[]) {
  return new NativeResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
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
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname === "/api/channels" && method === "POST") {
        trail.push("create");
        return NativeResponse.json({ channel }, { status: 201 });
      }
      if (
        url.pathname === `/api/channels/${channel.id}/attachments` &&
        method === "POST"
      ) {
        const body = init?.body as FormData;
        const file = body.get("file") as File;
        trail.push(`upload ${file.name}`);
        groups.push(String(body.get("uploadGroup")));
        if (uploadFails)
          return NativeResponse.json(
            { error: "Couldn't upload that file. Try again." },
            { status: 500 },
          );
        return NativeResponse.json(
          {
            id: `att-${groups.length}`,
            name: file.name,
            mimeType: "image/png",
          },
          { status: 201 },
        );
      }
      if (
        url.pathname === `/api/channels/${channel.id}` &&
        method === "DELETE"
      ) {
        trail.push("discard");
        return new NativeResponse(null, { status: 204 });
      }
      if (url.pathname === "/api/route")
        return NativeResponse.json({ agentId: BOT, reason: "chosen" });
      if (url.pathname === "/api/agents")
        return NativeResponse.json({ agents: [bot, second] });
      if (url.pathname === `/api/agents/${second.id}`)
        return NativeResponse.json({ agent: second });
      if (url.pathname === `/api/plugins/for/${second.id}`)
        return NativeResponse.json({ tools: [], skills: [] });
      if (url.pathname === `/api/agents/${BOT}`)
        return NativeResponse.json({ agent: bot });
      if (url.pathname === `/api/plugins/for/${BOT}`)
        return NativeResponse.json({ tools: [], skills: [] });
      if (url.pathname === `/api/components/for-agent/${BOT}`)
        return NativeResponse.json({ components: [] });
      if (url.pathname === "/api/voice/sessions")
        return NativeResponse.json({ sessions: [], nextCursor: null });
      if (url.pathname === "/api/admin/enterprise/me")
        return NativeResponse.json({ capabilities: {}, enforced: false });
      if (url.pathname.startsWith("/api/attachments/"))
        return new NativeResponse(new Uint8Array([0x89, 0x50]), {
          headers: { "content-type": "image/png" },
        });
      if (url.pathname.endsWith("/info"))
        return NativeResponse.json({
          version: "fixture",
          agents: { [BOT]: { description: "Fixture", capabilities: {} } },
          mode: "sse",
          telemetryDisabled: true,
        });
      if (url.pathname.endsWith("/connect"))
        return sse([
          { type: "RUN_STARTED", threadId: channel.threadId, runId: "join" },
          { type: "MESSAGES_SNAPSHOT", messages: [] },
          { type: "RUN_FINISHED", threadId: channel.threadId, runId: "join" },
        ]);
      if (url.pathname.endsWith("/run")) {
        const request =
          input instanceof Request ? input : new Request(url, init);
        const body = RunAgentInputSchema.parse(await request.json());
        trail.push("run");
        sentContent = body.messages.findLast(
          (message) => message.role === "user",
        )?.content;
        return sse([
          { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
          { type: "RUN_FINISHED", threadId: body.threadId, runId: body.runId },
        ]);
      }
      if (/\/api\/channels\/[^/]+(\/(activity|busy|read))?$/.test(url.pathname))
        return method === "GET"
          ? NativeResponse.json({ channel })
          : new NativeResponse(null, { status: 204 });
      if (/\/threads\/[^/]+(\/messages)?$/.test(url.pathname))
        return NativeResponse.json({ messages: [] });
      throw new Error(`Unexpected fixture request: ${method} ${url.pathname}`);
    },
    {
      preconnect() {
        throw new Error("Unexpected fixture preconnect");
      },
    },
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  trail = [];
  groups = [];
  sentContent = undefined;
  uploadFails = false;
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

const rootRoute = createRootRoute({ component: Outlet });
const authedRoute = createRoute({
  id: "/_authed",
  getParentRoute: () => rootRoute,
  component: Outlet,
});
const appRoute = createRoute({
  id: "/_app",
  getParentRoute: () => authedRoute,
  component: Outlet,
});
type TestFileRouteWiring = Parameters<typeof ChannelNewRoute.update>[0] & {
  id: string;
  path: string;
  getParentRoute: () => typeof appRoute;
};
const testChannelNewRoute = editRoute(ChannelNewRoute, {
  id: "/channel/new",
  path: "/channel/new",
  getParentRoute: () => appRoute,
} as TestFileRouteWiring);

function ChannelScreen() {
  const { channelId } = channelRoute.useParams();
  const { data } = useQuery(channelQueryOptions(channelId));
  return data ? <ChannelChat channel={data} runtimeAgentId={BOT} /> : null;
}
const channelRoute = createRoute({
  path: "/channel/$channelId",
  getParentRoute: () => appRoute,
  component: ChannelScreen,
});
const routeTree = rootRoute.addChildren([
  authedRoute.addChildren([
    appRoute.addChildren([testChannelNewRoute, channelRoute]),
  ]),
]);

function openNewConversation() {
  queryClient.setQueryData(agentKeys.list(false), [bot, second]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/channel/new?agent=${BOT}`],
    }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <RouterProvider router={router} />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
  return { router, view };
}

function png(name: string) {
  return new File(
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    name,
    { type: "image/png" },
  );
}

test("a screenshot picked before the first message goes up once the conversation exists, and is sent with it", async () => {
  const { router, view } = openNewConversation();

  const attach = (await view.findByLabelText("添加附件")) as HTMLButtonElement;
  expect(attach.disabled).toBe(false);
  // 空白页说附件能用，现在是真的。
  expect(view.getByText("说说要做的事，附件和 @ 都可以用。")).toBeTruthy();

  const input = view.container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [png("shot.png")] } });
  await view.findByLabelText("移除 shot.png");
  // 对话还不存在，什么都没传。
  expect(trail).toEqual([]);

  // 只有截图、没有字，也能发。
  const send = view.container.querySelector(
    '[data-slot="composer-send"]',
  ) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);

  await waitFor(() => expect(trail).toContain("run"), { timeout: 5000 });
  expect(trail.slice(0, 3)).toEqual(["create", "upload shot.png", "run"]);
  expect(router.state.location.pathname).toBe(`/channel/${channel.id}`);
  expect(sentContent).toEqual([
    {
      type: "image",
      source: { type: "url", value: "/api/attachments/att-1" },
      metadata: { attachmentId: "att-1", filename: "shot.png" },
    },
  ]);
});

test("a file that cannot be uploaded leaves no conversation behind and keeps the draft", async () => {
  uploadFails = true;
  const { router, view } = openNewConversation();

  const input = (await view.findByLabelText("添加附件"))
    .closest("form")
    ?.parentElement?.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [png("shot.png")] } });
  await view.findByLabelText("移除 shot.png");

  const send = view.container.querySelector(
    '[data-slot="composer-send"]',
  ) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);

  await waitFor(() => expect(trail).toContain("discard"), { timeout: 5000 });
  expect(trail).toEqual(["create", "upload shot.png", "discard"]);
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("附件没能上传，对话没有开始。");
  // 还在新对话页，截图还在输入框里，可以直接再发一次。
  expect(router.state.location.pathname).toBe("/channel/new");
  await view.findByLabelText("移除 shot.png");
});

/**
 * 群组的第一条消息走群组自己的发送接口，那里只收字，所以群组照旧没有附件入口。先选一位员工时放进来的附件，
 * 加了第二位之后还在；发送时说清楚，什么都不建，草稿原样留着。
 */
test("a group's first message says it cannot carry the attachments, and keeps them", async () => {
  const { router, view } = openNewConversation();

  const input = (await view.findByLabelText("添加附件"))
    .closest("form")
    ?.parentElement?.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [png("shot.png")] } });
  await view.findByLabelText("移除 shot.png");

  await userEvent
    .setup({ document })
    .type(await view.findByRole("combobox", { hidden: true }), "Luna");
  fireEvent.click(
    await view.findByRole("option", { hidden: true, name: /Luna Bot/ }),
  );
  await view.findByRole("button", { hidden: true, name: "移除 Luna Bot" });

  // 群组的输入框和从前一样：`+` 说暂时没有别的。
  expect(
    (view.getByLabelText("暂无更多消息选项") as HTMLButtonElement).disabled,
  ).toBe(true);

  const send = view.container.querySelector(
    '[data-slot="composer-send"]',
  ) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);

  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("群组的第一条消息还不能带附件");
  await view.findByLabelText("移除 shot.png");
  expect(trail).toEqual([]);
  expect(router.state.location.pathname).toBe("/channel/new");
});
