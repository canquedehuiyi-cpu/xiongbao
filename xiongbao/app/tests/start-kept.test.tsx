import "./home-fallback-routing.fixture";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSignOut } from "@/components/app-sidebar/use-sign-out";
import { takeFirstMessage } from "@/components/channels/transcript-messages";
import { UnsentNotice } from "@/components/channels/unsent-notice";
import { agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/queries";
import { SessionWatch } from "@/lib/auth/session-watch";
import { hasFailedStart } from "@/lib/channels/pending-start";
import { useStartChannel } from "@/lib/channels/start";
import { keepUnsent, newUnsent, unsentAt } from "@/lib/channels/unsent";
import { leaveBox } from "@/lib/channels/unstarted";
import { forgetSession } from "@/lib/session-memory";
import { Route as HomeRoute } from "@/routes/_authed/_app/index";
import { settleReactWork } from "./settle-react-work";

/**
 * 首页发出的第一句话，对话还没建好的那几秒里断开、退出登录、走开：话留在本人名下，由本人放回输入框再发；同一页上后来
 * 登录的人看不到，也不会替他建出对话。
 */

const TEXT = "把三月的账对一遍";
const FILE = new File(["季度数字"], "三月.txt", { type: "text/plain" });

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:3010" });
  Range.prototype.getBoundingClientRect = () => new DOMRect(8, 8, 1, 16);
});

const originalFetch = global.fetch;
let signedIn: string | null;
/** 员工挑好了没有、对话建好了没有，由用例说了算。 */
let route: () => Response | Promise<Response>;
let create: () => Response | Promise<Response>;
/** 群组收到第一句话时怎么答。 */
let post: () => Response | Promise<Response>;
/** 服务器答这几条收到没有。 */
let taken: (ids: string[]) => { taken?: string[] };
let wrote: { who: string | null; what: string }[];

const picked = () =>
  Response.json({
    agentId: "default",
    fallback: false,
    name: "Default",
    reason: "matched",
    viaMention: false,
  });
const made = () =>
  Response.json({
    channel: {
      busy: false,
      id: "channel-1",
      agentIds: ["default"],
      participantIds: ["default"],
      pinned: false,
      threadId: "thread-1",
      title: null,
      unread: false,
      lastMessage: null,
      lastMessageAt: null,
    },
  });

beforeEach(() => {
  // 上一个用例里还没开始完的，不带到这一个里来。
  forgetSession();
  localStorage.clear();
  signedIn = "alice";
  route = picked;
  create = made;
  post = () => Response.json({ ok: true });
  taken = () => ({});
  wrote = [];
  global.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost:3010").pathname;
      const method = init?.method ?? "GET";
      if (method !== "GET") wrote.push({ who: signedIn, what: url });
      if (url === "/api/auth/sign-out") {
        signedIn = null;
        return Response.json({ success: true });
      }
      if (!signedIn) return Response.json({ error: "no" }, { status: 401 });
      if (url === "/api/me") return Response.json({ user: userOf(signedIn) });
      if (url === "/api/route") return route();
      if (url === "/api/channels" && method === "POST") return create();
      if (url === "/api/groups" && method === "POST") return create();
      if (url.startsWith("/api/groups/") && method === "POST") return post();
      if (url.endsWith("/taken"))
        return Response.json({
          running: false,
          taken: [],
          unclear: false,
          gone: [],
          ...taken(JSON.parse(String(init?.body)).ids),
        });
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const userOf = (id: string) => ({
  id,
  email: `${id}@example.test`,
  role: "user",
  onboarding: null,
});

function open() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const comesIn = (id: string) => {
    signedIn = id;
    queryClient.setQueryData(authKeys.currentUser(), userOf(id));
    queryClient.setQueryData(agentKeys.list(false), [
      {
        id: "default",
        name: "Default",
        title: "",
        roleDescription: "",
        visibility: "public",
        mine: true,
        hidden: false,
        pinned: false,
        systemOwned: false,
        avatarSeed: "seed",
        builtIn: false,
        canManage: true,
        endpoint: null,
        modelRef: null,
        persona: null,
      },
    ]);
  };
  comesIn(signedIn ?? "alice");
  const channels: { start?: ReturnType<typeof useStartChannel> } = {};
  function Frame() {
    const signOut = useSignOut();
    channels.start = useStartChannel();
    return (
      <>
        <SessionWatch />
        <button onClick={signOut.run} type="button">
          退出登录
        </button>
        <UnsentNotice />
        <Outlet />
      </>
    );
  }
  const root = createRootRoute({ component: Outlet });
  const authed = createRoute({
    getParentRoute: () => root,
    id: "authed",
    component: Frame,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([
      authed.addChildren([
        createRoute({
          getParentRoute: () => authed,
          path: "/",
          validateSearch: HomeRoute.options.validateSearch,
          component: HomeRoute.options.component,
        }),
        ...[
          "/start/$startId",
          "/channel/$channelId",
          "/group/$channelId",
          "/settings",
        ].map((path) =>
          createRoute({
            getParentRoute: () => authed,
            path,
            component: () => <p>别的页</p>,
          }),
        ),
      ]),
      createRoute({
        getParentRoute: () => root,
        path: "/sign",
        component: () => <p>登录页</p>,
      }),
    ]),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const goTo = (to: string) => router.navigate({ to } as never);
  const box = () => view.findByRole("textbox", { name: "消息" });
  return Object.assign(view, {
    goTo,
    box,
    at: () => router.state.location.pathname,
    /** 新对话页选了两位员工，发出第一句。 */
    startsGroup: () =>
      (channels.start as ReturnType<typeof useStartChannel>).startGroup(
        ["default", "writer"],
        TEXT,
      ),
    sends: async (files: File[] = []) => {
      const user = userEvent.setup({ document });
      await box();
      if (files.length > 0)
        fireEvent.change(
          view.container.querySelector('input[type="file"]') as Element,
          { target: { files } },
        );
      await user.type(await box(), TEXT);
      await user.click(view.getByLabelText("发送消息"));
      await waitFor(() =>
        expect(router.state.location.pathname).toStartWith("/start/"),
      );
    },
    signsOut: async () => {
      fireEvent.click(view.getByText("退出登录"));
      await view.findByText("登录页");
    },
    signsIn: async (id: string) => {
      comesIn(id);
      await goTo("/");
      await box();
    },
  });
}

const notice = (view: ReturnType<typeof open>) =>
  view.queryByLabelText("没有发出去的消息")?.textContent ?? "";
const shown = (view: ReturnType<typeof open>) =>
  view.container.textContent ?? "";

/** 服务器收到了还没答。 */
function held(answer: () => Response) {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    answers: async () => {
      resolve();
      await new Promise((done) => setTimeout(done, 50));
    },
    handler: () => promise.then(answer),
  };
}

const refused = () =>
  Response.json({ error: "没有合适的员工。", names: ["甲"] }, { status: 409 });

test.each([
  ["还在挑员工", () => held(picked), "route"],
  ["对话正在建", () => held(made), "create"],
] as const)(
  "%s就退出登录，换了人登录：不替他建对话，也看不到那句话；本人回来还在，由他放回输入框",
  async (_, hold, where) => {
    const waiting = hold();
    if (where === "route") route = waiting.handler;
    else create = waiting.handler;
    const view = open();
    await view.sends();
    await waitFor(() => expect(wrote.length).toBeGreaterThan(0));
    await view.signsOut();
    await view.signsIn("bob");
    wrote = [];
    await waiting.answers();
    expect(wrote).toEqual([]);
    expect(takeFirstMessage("channel-1")).toBeNull();
    expect(hasFailedStart()).toBe(false);
    expect(view.at()).toBe("/");
    expect(shown(view)).not.toContain(TEXT);

    await view.signsOut();
    await view.signsIn("alice");
    expect(notice(view)).toContain(TEXT);
    expect(notice(view)).toContain("退出登录");
    fireEvent.click(view.getByLabelText(`放回输入框：${TEXT}`));
    await waitFor(async () =>
      expect((await view.box()).textContent).toContain(TEXT),
    );
    // 放回去的没有自己发出去。
    expect(wrote.filter(({ what }) => what !== "/api/auth/sign-out")).toEqual(
      [],
    );
  },
);

test("一段对话里的话还在确认有没有送到：不说它没有发出去，确定没送到了才说", async () => {
  const place = { accountId: "alice", channelId: "channel-1" };
  const sent = newUnsent({ text: TEXT, status: "checking", sentAs: ["s-1"] });
  const view = open();
  await view.box();
  act(() => keepUnsent(place, sent));
  await view.findByText("有消息还在确认有没有送到");
  expect(shown(view)).not.toContain("没有发出去");
  act(() => keepUnsent(place, { ...sent, status: "unsent" }));
  await view.findByText("有消息没有发出去");
});

test("没能开始、正等着回首页输入框的那句，退出登录以后不给下一个人", async () => {
  const waiting = held(refused);
  route = waiting.handler;
  const view = open();
  await view.sends([FILE]);
  await view.goTo("/settings");
  await waiting.answers();
  expect(hasFailedStart()).toBe(true);
  await view.signsOut();
  await view.signsIn("bob");
  expect(shown(view)).not.toContain(TEXT);
  expect(shown(view)).not.toContain(FILE.name);

  await view.signsOut();
  await view.signsIn("alice");
  expect(notice(view)).toContain(TEXT);
  expect(notice(view)).toContain(FILE.name);
});

test("建好的时候本人已经走开，第一句还没发，退出登录再回来：记在那段对话里，不会自己发", async () => {
  const waiting = held(made);
  create = waiting.handler;
  const view = open();
  await view.sends();
  await waitFor(() => expect(wrote.length).toBeGreaterThan(1));
  await view.goTo("/settings");
  await waiting.answers();
  await view.signsOut();
  expect(takeFirstMessage("channel-1")).toBeNull();
  await view.signsIn("bob");
  expect(notice(view)).toBe("");
  await view.signsOut();
  await view.signsIn("alice");
  expect(
    unsentAt({ accountId: "alice", channelId: "channel-1" }),
  ).toMatchObject([{ text: TEXT, status: "unsent" }]);
  expect(notice(view)).toContain("1 条");
});

test("没能开始：字和附件回到输入框，写明为什么，不另外再列一遍；改了再发，原来那条不留", async () => {
  const waiting = held(refused);
  route = waiting.handler;
  const view = open();
  await view.sends([FILE]);
  await waiting.answers();
  await waitFor(() => expect(view.at()).toBe("/"));
  await waitFor(async () =>
    expect((await view.box()).textContent).toContain(TEXT),
  );
  expect(shown(view)).toContain("没有合适的员工");
  expect(shown(view)).toContain(FILE.name);
  expect(notice(view)).toBe("");

  route = held(picked).handler;
  const user = userEvent.setup({ document });
  await user.type(await view.box(), "，今天要");
  await user.click(view.getByLabelText("发送消息"));
  await waitFor(() => expect(view.at()).toStartWith("/start/"));
  await view.signsOut();
  await view.signsIn("alice");
  // 只有改过的那一条。
  expect(view.getAllByText("放回输入框")).toHaveLength(1);
  expect(notice(view)).toContain("今天要");
});

test("正在开始时整页没了：下次打开列出来，附件没能留住就照实说；不要了要按两下", async () => {
  route = held(picked).handler;
  const view = open();
  await view.sends([FILE]);
  window.dispatchEvent(new Event("pagehide"));
  await view.goTo("/settings");
  await waitFor(() => expect(notice(view)).toContain(TEXT));
  expect(notice(view)).toContain(FILE.name);
  fireEvent.click(view.getByLabelText(`不要了：${TEXT}`));
  expect(notice(view)).toContain(TEXT);
  fireEvent.click(view.getByLabelText(`确定删除：${TEXT}`));
  expect(notice(view)).toBe("");
});

describe("发给几位员工的第一句", () => {
  const GROUP = { accountId: "alice", channelId: "channel-1" };
  const writes = () => wrote.map(({ who, what }) => `${who} ${what}`);

  test("群组正在建就退出登录，换了人登录：不替他发，本人回来还在，写着发给谁", async () => {
    const waiting = held(made);
    create = waiting.handler;
    const view = open();
    await view.box();
    const started = view.startsGroup().catch((error: Error) => error.message);
    await waitFor(() => expect(wrote).toHaveLength(1));
    await view.signsOut();
    await view.signsIn("bob");
    await waiting.answers();
    expect(await started).toContain("退出登录");
    expect(writes().filter((line) => line.startsWith("bob /api/g"))).toEqual(
      [],
    );
    expect(shown(view)).not.toContain(TEXT);

    await view.signsOut();
    await view.signsIn("alice");
    expect(notice(view)).toContain(TEXT);
    expect(unsentAt({ accountId: "alice", channelId: "new" })[0]).toMatchObject(
      { to: ["default", "writer"], status: "unsent" },
    );
  });

  test("群组建好了，第一句断在路上：群组留着、打开它，那句话列在里面，不删、不自己重发", async () => {
    post = () => Promise.reject(new TypeError("Failed to fetch"));
    const view = open();
    await view.box();
    await view.startsGroup();
    await waitFor(() => expect(view.at()).toBe("/group/channel-1"));
    expect(unsentAt(GROUP)).toMatchObject([{ text: TEXT, status: "unsent" }]);
    expect(unsentAt({ ...GROUP, accountId: "bob" })).toEqual([]);
    await settleReactWork();
    expect(
      writes().filter((line) => line === "alice /api/groups/channel-1"),
    ).toHaveLength(1);
    expect(writes()).not.toContain("alice /api/channels/channel-1");
  });

  test("断在路上，其实已经收到：不列成没发出去", async () => {
    post = () => Promise.reject(new TypeError("Failed to fetch"));
    taken = (ids) => ({ taken: ids });
    const view = open();
    await view.box();
    await view.startsGroup();
    await waitFor(() => expect(view.at()).toBe("/group/channel-1"));
    expect(unsentAt(GROUP)).toEqual([]);
  });

  test("群组没建成：列成没有发出去，写明为什么", async () => {
    create = () => Response.json({ error: "建不了。" }, { status: 500 });
    const view = open();
    await view.box();
    await expect(view.startsGroup()).rejects.toThrow("建不了");
    // 字还在新对话页的输入框里；离开那一页，就列出来。
    leaveBox();
    await waitFor(() => expect(notice(view)).toContain(TEXT));
    expect(notice(view)).toContain("建不了");
  });
});
