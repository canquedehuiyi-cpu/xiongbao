import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import { deviceKeys } from "@/lib/devices/queries";
import { type PipelineTemplate, pipelineKeys } from "@/lib/pipelines/queries";
import {
  monthTaskStatsQueryOptions,
  runningTasksQueryOptions,
  type WakerGroup,
  wakerGroupKeys,
} from "@/lib/waker-groups/queries";
import { Route as BotsRoute } from "@/routes/_authed/_app/bots.index";
import { seedQuietNeedsYou } from "./quiet-needs-you";
import { settleReactWork } from "./settle-react-work";
import { editRoute } from "./route-sandbox";

let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});
afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});
const originalFetch = globalThis.fetch;
const calls: { method: string; path: string }[] = [];
afterEach(() => {
  cleanup();
  calls.length = 0;
  globalThis.fetch = originalFetch;
});

const agent = (id: string, name: string): AgentProfile => ({
  isolated: false,
  isolationActive: false,
  isolationOffReason: null,
  id,
  name,
  title: "后端开发",
  roleDescription: "Owns schema changes.",
  avatarSeed: id,
  visibility: "private",
  endpoint: null,
  builtIn: true,
  hasAuth: false,
  modelRef: null,
  persona: null,
  hasCallbackToken: false,
  hidden: false,
  pinned: false,
  systemOwned: false,
  canManage: true,
  mine: true,
});
const roster = ["a", "b", "c"].map((id) => agent(`agent-${id}`, `员工${id}`));

const crewOf = (patch: Partial<WakerGroup>): WakerGroup => ({
  id: "crew-1",
  name: "编程群组",
  description: null,
  members: [
    { agentId: "agent-a", position: 0 },
    { agentId: "agent-b", position: 1 },
  ],
  ...patch,
});

const tpl = (id: string, groupId: string): PipelineTemplate => ({
  id,
  groupId,
  name: id,
  createdAt: new Date().toISOString(),
  steps: [],
});

function seed(crews: WakerGroup[], withTemplates = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(agentKeys.list(false), roster);
  client.setQueryData(agentKeys.list(true), []);
  client.setQueryData(wakerGroupKeys.list(), crews);
  client.setQueryData(botLifecycleKeys.attention, {
    bots: [],
    lastPingId: null,
  });
  client.setQueryData(runningTasksQueryOptions().queryKey, []);
  client.setQueryData(deviceKeys.list(), []);
  client.setQueryData(monthTaskStatsQueryOptions().queryKey, []);
  if (withTemplates)
    client.setQueryData(pipelineKeys.templates(), [
      tpl("t1", "crew-1"),
      tpl("t2", "crew-1"),
      tpl("t3", "crew-2"),
    ]);
  seedQuietNeedsYou(client);
  return client;
}

function draw(client: QueryClient) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const stub = (path: string) =>
    createRoute({
      getParentRoute: () => root,
      path,
      component: () => <p>stub {path}</p>,
    } as never);
  const router = createRouter({
    context: {},
    history: createMemoryHistory({ initialEntries: ["/bots?tab=groups"] }),
    routeTree: root.addChildren([
      editRoute(BotsRoute, {
        getParentRoute: () => root,
        path: "/bots",
      } as never),
      stub("/bots/$agentId"),
      stub("/channel/new"),
      stub("/group/$channelId"),
      stub("/tasks"),
      stub("/pipelines"),
    ]),
  });
  const screen = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { screen, router };
}

const href = (card: HTMLElement, name: string) =>
  within(card).getByRole("link", { name }).getAttribute("href");

test("a chat crew offers 打开 and 设置", async () => {
  const { screen } = draw(
    seed([crewOf({ channelId: "ch-1", chatStatus: "chat" })]),
  );
  const card = await screen.findByTestId("crew-card");
  expect(href(card, "打开")).toBe("/group/ch-1");
  expect(href(card, "设置")).toBe("/group/ch-1?settings=1");
  expect(within(card).queryByRole("button", { name: "开始聊天" })).toBeNull();
});

test("a crew short of members wears 待补成员", async () => {
  const { screen } = draw(
    seed([
      crewOf({
        members: [{ agentId: "agent-a", position: 0 }],
        channelId: null,
        chatStatus: "pending_members",
      }),
    ]),
  );
  const card = await screen.findByTestId("crew-card");
  expect(within(card).getByText("待补成员")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "开始聊天" })).toBeNull();
});

test("a converted crew kept as pending_members shows 待补成员, not 开始聊天", async () => {
  const { screen } = draw(
    seed([
      crewOf({
        members: [
          { agentId: "agent-a", position: 0 },
          { agentId: "agent-b", position: 1 },
          { agentId: "agent-c", position: 2 },
        ],
        channelId: null,
        chatStatus: "pending_members",
        usableMemberCount: 1,
      }),
    ]),
  );
  const card = await screen.findByTestId("crew-card");
  expect(within(card).getByText("待补成员")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "开始聊天" })).toBeNull();
});

test("a crew over twenty wears 待调整成员（超过 20 位）", async () => {
  const { screen } = draw(
    seed([crewOf({ channelId: null, chatStatus: "too_many" })]),
  );
  const card = await screen.findByTestId("crew-card");
  expect(within(card).getByText("待调整成员（超过 20 位）")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "开始聊天" })).toBeNull();
});

test("a crew without a chat starts one", async () => {
  const group = crewOf({ channelId: null, chatStatus: "not_started" });
  const client = seed([group]);
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    calls.push({ method: init?.method ?? "GET", path });
    if (init?.method === "POST" && path === "/api/waker-groups/crew-1/chat")
      return Response.json({
        group: { ...group, channelId: "ch-new", chatStatus: "chat" },
        channel: { id: "ch-new" },
      });
    return Response.json([]);
  }) as typeof fetch;
  const { screen, router } = draw(client);
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "开始聊天" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/group/ch-new"),
  );
  expect(
    calls.some(
      (entry) =>
        entry.method === "POST" &&
        entry.path === "/api/waker-groups/crew-1/chat",
    ),
  ).toBe(true);
});

test("dissolving names what goes with it", async () => {
  const { screen } = draw(
    seed([crewOf({ channelId: "ch-1", chatStatus: "chat" })]),
  );
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "解散" }));
  const text = (await within(card).findByText(/聊天记录不再显示/)).textContent;
  expect(text).toContain("解散「编程群组」");
  expect(text).toContain("它的 2 条组团流程和运行记录会一并删除");
  expect(text).toContain("看板上已有的任务卡保留");
});

const chatCrew = () => crewOf({ channelId: "ch-1", chatStatus: "chat" });

test("while the count is still coming, 确认解散 waits", async () => {
  globalThis.fetch = (async (_input: unknown) =>
    new Promise<Response>(() => {})) as typeof fetch;
  const { screen } = draw(seed([chatCrew()], false));
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "解散" }));
  await within(card).findByText("正在统计…");
  expect(
    within(card)
      .getByRole("button", { name: "确认解散「编程群组」" })
      .hasAttribute("disabled"),
  ).toBe(true);
});

test("when the count fails, dissolving is still allowed and the copy has no number", async () => {
  globalThis.fetch = (async (_input: unknown) =>
    Response.json({ error: "读不出来" }, { status: 500 })) as typeof fetch;
  const { screen } = draw(seed([chatCrew()], false));
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "解散" }));
  const text = (await within(card).findByText(/聊天记录不再显示/)).textContent;
  expect(text).toContain("它的组团流程和运行记录会一并删除");
  expect(text).toContain("看板上已有的任务卡保留");
  expect(
    within(card)
      .getByRole("button", { name: "确认解散「编程群组」" })
      .hasAttribute("disabled"),
  ).toBe(false);
});

/** Open 管理成员 and add the third employee, with the members endpoint answering `reply`. */
async function saveMembers(reply: () => Response) {
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "PUT") return reply();
    return Response.json([]);
  }) as typeof fetch;
  const { screen } = draw(seed([chatCrew()]));
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "管理成员" }));
  await userEvent.click(
    await within(card).findByRole("button", { name: "员工c" }),
  );
  return screen;
}

test("a saved roster whose chat did not start shows the chatError", async () => {
  const screen = await saveMembers(() =>
    Response.json({ group: chatCrew(), chatError: "聊天没开成：成员不足" }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "聊天没开成：成员不足",
  );
});

test("an owner-gone 409 shows the server's sentence", async () => {
  const screen = await saveMembers(() =>
    Response.json(
      { error: "你已不在这个群聊里", code: "waker-group-owner-gone" },
      { status: 409 },
    ),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "你已不在这个群聊里",
  );
});

test("a part-way 409 shows the server's sentence", async () => {
  const screen = await saveMembers(() =>
    Response.json(
      {
        error: "名单改到一半停了",
        done: [{ op: "add", agentIds: ["agent-c"] }],
      },
      { status: 409 },
    ),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "名单改到一半停了",
  );
});

test("a chat that fails to start says why and stays on the wall", async () => {
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
    init?.method === "POST"
      ? Response.json({ error: "聊天暂时开不了" }, { status: 500 })
      : Response.json([])) as typeof fetch;
  const { screen, router } = draw(
    seed([crewOf({ channelId: null, chatStatus: "not_started" })]),
  );
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "开始聊天" }));
  expect((await within(card).findByRole("alert")).textContent).toBe(
    "聊天暂时开不了",
  );
  expect(router.state.location.pathname).toBe("/bots");
});

test("管理成员 offers the person's own employees only; a preset original already inside can still be taken out", async () => {
  const client = seed([
    crewOf({
      members: [
        { agentId: "agent-a", position: 0 },
        { agentId: "preset-in", position: 1 },
      ],
    }),
  ]);
  client.setQueryData(agentKeys.list(false), [
    agent("agent-a", "员工a"),
    {
      ...agent("preset-in", "代码审核"),
      summonKind: "preset",
      summoned: false,
    },
    {
      ...agent("preset-ops", "运营助手"),
      summonKind: "preset",
      summoned: false,
    },
    { ...agent("copy-gen", "我的通用助手"), summonKind: null, summoned: true },
    agent("handmade", "自己建的员工"),
  ]);
  const { screen } = draw(client);
  const card = await screen.findByTestId("crew-card");
  await userEvent.click(within(card).getByRole("button", { name: "管理成员" }));
  expect(
    await within(card).findByRole("button", { name: "我的通用助手" }),
  ).toBeTruthy();
  expect(
    within(card).getByRole("button", { name: "自己建的员工" }),
  ).toBeTruthy();
  expect(within(card).getByRole("button", { name: "✓ 代码审核" })).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "运营助手" })).toBeNull();
});
