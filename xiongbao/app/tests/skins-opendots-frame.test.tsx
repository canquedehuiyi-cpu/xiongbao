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
import { QueryClientProvider } from "@tanstack/react-query";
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
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AbstractAvatar } from "@/components/agents/abstract-avatar";
import { appConfig } from "@/lib/generated/application-config";
import { isNavigationLink, NAVIGATION, navigationFor } from "@/lib/navigation";
import { queryClient } from "@/query-client";
import { opendots } from "@/skins/opendots";
import { DEFAULT_SKIN, setSkin } from "@/skins/store";
import type { AgentProfileStore } from "../../server/src/agents/profile-store";
import type { AgentProfile } from "../../server/src/agents/profile-types";
import { createAgentRoutes } from "../../server/src/agents/routes";
import { settleReactWork } from "./settle-react-work";

/**
 * The OpenDots frame, drawn around a page the way `_authed/_app` draws it, against XiongBao's own
 * agent routes and the payloads XiongBao's endpoints send.
 *
 * What it holds the frame to: every XiongBao surface the default sidebar reaches is reachable from
 * it, Settings above all (it is where a skin is switched back); its Dots are XiongBao's Bots as the
 * agents route lists them; a Dot opens a chat with its Bot; and its computer toggle drives the
 * conversation's own computer pane rather than opening a second one.
 */

class OfflineWebSocket extends EventTarget implements WebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  extensions = "";
  protocol = "";
  readyState = 0;
  onclose: WebSocket["onclose"] = null;
  onerror: WebSocket["onerror"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onopen: WebSocket["onopen"] = null;
  readonly url: string;
  constructor(url: string | URL) {
    super();
    this.url = String(url);
  }
  close() {}
  send() {}
}

type Actor = { id: string; email: string; role: "admin" | "user" };

const person: Actor = { id: "dana", email: "dana@example.test", role: "user" };
const admin: Actor = { id: "ola", email: "ola@example.test", role: "admin" };

function profile(
  id: string,
  name: string,
  overrides: Partial<AgentProfile> = {},
): AgentProfile {
  return {
    id,
    name,
    title: "Coworker",
    roleDescription: `${name} helps.`,
    // Unlike the id on purpose, so a test can tell which of the two an avatar was drawn from.
    avatarSeed: `seed-${id}`,
    ownerUserId: person.id,
    visibility: "private",
    systemOwned: false,
    hidden: false,
    pinned: false,
    deletedAt: null,
    endpoint: null,
    hasAuth: false,
    hasCallbackToken: false,
    isolated: false,
    modelRef: null,
    platformModelRef: null,
    persona: null,
    ...overrides,
  };
}

function channel(
  id: string,
  agentIds: string[],
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    name: id,
    agentIds,
    threadId: id,
    active: true,
    lastMessageAt: "2026-10-20T10:00:00.000Z",
    summary: null,
    lastMessage: null,
    lastMessageAgentId: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    pinned: false,
    lastReadAt: null,
    ...overrides,
  };
}

/** What each request asked for, so a test can say a write reached the server. */
const requests: Array<{ method: string; path: string }> = [];
let actor: Actor = person;
let bots: AgentProfile[] = [];
let channels: ReturnType<typeof channel>[] = [];
let agentsFail = false;
/** The person's own groups, as `GET /api/waker-groups` lists them. */
let wakerGroups: Record<string, unknown>[] = [];
let edition: "team" | "personal" = "team";
const paused = new Set<string>();

let originalFetch: typeof fetch;
let originalWebSocket: typeof WebSocket;

function agentRoutes() {
  const store = {
    list: async () => (agentsFail ? Promise.reject(new Error("down")) : bots),
    get: async (_actor: unknown, id: string) =>
      bots.find((bot) => bot.id === id) ?? null,
  } as unknown as AgentProfileStore;
  return createAgentRoutes(store, async (context, next) => {
    context.set("actor", actor);
    await next();
  });
}

/** XiongBao's endpoints, answering in the envelopes the browser reads them in. */
async function serve(path: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  requests.push({ method, path });
  const url = new URL(path, "http://xiongbao.test");
  if (
    url.pathname === "/api/agents" ||
    url.pathname.startsWith("/api/agents/")
  ) {
    return agentRoutes().request(
      new Request(
        `http://xiongbao.test${url.pathname.slice("/api/agents".length)}${url.search}`,
        init,
      ),
    );
  }
  if (url.pathname === "/api/me") {
    return Response.json({
      user: { ...actor, name: "Dana Reyes", onboarding: null },
    });
  }
  if (url.pathname === "/api/capabilities") {
    // A team deployment unless a test says otherwise, where people sign in, so Sign out is offered.
    return Response.json({ localEvaluation: false, edition });
  }
  if (url.pathname === "/api/channels") {
    return Response.json({ channels, nextCursor: null });
  }
  const one = url.pathname.match(/^\/api\/channels\/([^/]+)$/);
  if (one) {
    const found = channels.find((item) => item.id === one[1]);
    return found
      ? Response.json({ channel: found })
      : Response.json({ error: "Not found" }, { status: 404 });
  }
  if (url.pathname === "/api/waker-groups" && method === "GET") {
    return Response.json({ groups: wakerGroups });
  }
  /*
   * Asked when 「解散群组」 opens its confirmation, to count the flows that go with the group. Answered
   * here rather than left to the 404 below: a failed read is retried once after a second's backoff, and
   * that second is the whole of the wait the confirm button sits through — long enough to lose the race
   * on a loaded runner. The hold-while-counting behaviour has its own tests (crew-card-states,
   * group-settings); this frame only needs the dialog to open ready.
   */
  if (url.pathname === "/api/group-pipelines/templates") {
    return Response.json({ templates: [] });
  }
  if (url.pathname === "/api/routines") {
    return Response.json({
      routines: [],
      sweep: { lastSweptAt: null, working: true },
    });
  }
  if (url.pathname === "/api/memory") {
    return Response.json({ memories: [] });
  }
  if (url.pathname === "/api/bots/attention") {
    return Response.json({ bots: [], lastPingId: null });
  }
  const lifecycle = url.pathname.match(
    /^\/api\/bots\/([^/]+)\/(lifecycle|pause|resume)$/,
  );
  if (lifecycle) {
    const id = decodeURIComponent(lifecycle[1]);
    if (lifecycle[2] === "pause") paused.add(id);
    if (lifecycle[2] === "resume") paused.delete(id);
    return Response.json({
      lifecycle: {
        agentId: id,
        paused: paused.has(id),
        pausedAt: null,
        notify: "all",
      },
    });
  }
  return Response.json({ error: "Not part of this test" }, { status: 404 });
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://127.0.0.1:3112" });
  originalFetch = globalThis.fetch;
  originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = OfflineWebSocket;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      serve(String(input), init),
    { preconnect: originalFetch.preconnect },
  );
});

beforeEach(() => {
  // The frame is OpenDots, so the avatars inside it wear OpenDots too.
  act(() => setSkin("opendots"));
  requests.length = 0;
  actor = person;
  agentsFail = false;
  wakerGroups = [];
  edition = "team";
  paused.clear();
  bots = [
    profile("ada", "Ada"),
    profile("brook", "Brook", { pinned: true }),
    profile("cass", "Cass", { ownerUserId: "someone", visibility: "public" }),
  ];
  channels = [
    channel("trip", ["brook"], { summary: "Planning the Lisbon trip" }),
    channel("standup", ["ada", "brook"], { summary: "Monday standup" }),
  ];
});

afterEach(() => {
  cleanup();
  act(() => setSkin(DEFAULT_SKIN));
  // The app's one client, as the mutations invalidate it; each test starts from an empty cache.
  queryClient.clear();
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

/**
 * The frame around a stand-in page, at `path`, in a router whose every address is a page. The
 * frame is the registered skin's own, exactly what `_authed/_app` renders.
 */
function draw(path: string) {
  const Frame = opendots.Frame;
  if (!Frame) throw new Error("OpenDots has no frame");
  const root = createRootRoute({
    component: () => (
      <Frame>
        <Outlet />
      </Frame>
    ),
  });
  const page = createRoute({
    getParentRoute: () => root,
    path: "$",
    component: () => <p>XiongBao page</p>,
  });
  const index = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>XiongBao home</p>,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    routeTree: root.addChildren([index, page]),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  return { view, router, user };
}

/** Every address the frame links to, as the browser would follow it. */
function hrefs(container: HTMLElement) {
  return new Set(
    [...container.querySelectorAll("a[href]")].map(
      (anchor) => anchor.getAttribute("href") ?? "",
    ),
  );
}

describe("OpenDots frame", () => {
  test("BOTS lists the Bots XiongBao's agent list returns, in the roster's order", async () => {
    const { view } = draw("/");
    const list = await view.findByRole("navigation", { name: "你的员工" });
    await waitFor(() =>
      expect(within(list).getAllByTestId("opendots-bot")).toHaveLength(3),
    );
    // Pinned first, then the person's own, then shared with them: the Bots roster's own order.
    expect(
      within(list)
        .getAllByTestId("opendots-bot")
        .map((row) => row.textContent),
    ).toEqual(["Brook", "Ada", "Cass"]);
    expect(requests.some((request) => request.path === "/api/agents")).toBe(
      true,
    );
  });

  test("a Bot's row reopens its latest chat, starts one when there is none, and its settings open the Bot", async () => {
    const { view, router, user } = draw("/");
    const dots = await view.findByRole("navigation", { name: "你的员工" });
    await within(dots).findByText("Ada");
    await waitFor(() =>
      expect(
        within(dots).getByText("Brook").closest("a")?.getAttribute("href"),
      ).toBe("/channel/trip"),
    );
    // Ada is only in a group, so choosing her starts a conversation with her alone.
    expect(
      within(dots).getByText("Ada").closest("a")?.getAttribute("href"),
    ).toBe("/channel/new?agent=ada");

    await user.click(within(dots).getByText("Ada"));
    await waitFor(() =>
      expect(router.state.location.href).toBe("/channel/new?agent=ada"),
    );
    await waitFor(() =>
      expect(view.getByTestId("opendots-crumb").textContent).toBe("Ada"),
    );

    await user.click(view.getByLabelText("打开Cass的设置"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/bots/cass"),
    );
  });

  test("a group chat's row offers 解散群组… to its creator, 退出群组… to others, and a single chat keeps 删除对话…", async () => {
    wakerGroups = [
      {
        id: "g-standup",
        name: "站会群",
        description: null,
        members: [
          { agentId: "ada", position: 0 },
          { agentId: "brook", position: 1 },
        ],
        channelId: "standup",
        chatStatus: "chat",
      },
    ];
    channels = [
      channel("trip", ["brook"], {
        summary: "Planning the Lisbon trip",
        canRename: true,
      }),
      channel("standup", ["ada", "brook"], {
        summary: "Monday standup",
        canRename: true,
      }),
      channel("review", ["ada", "cass"], {
        summary: "Friday review",
        canRename: false,
      }),
    ];
    const { view } = draw("/");
    const menuOf = async (title: string) => {
      const row = (await view.findByText(title)).closest("a");
      if (!row) throw new Error(`no row for ${title}`);
      fireEvent.contextMenu(row);
      return within(document.body);
    };
    // Mine, and linked to a group: dissolve, with the same confirmation as the main sidebar's.
    let menu = await menuOf("Monday standup");
    fireEvent.click(await menu.findByRole("menuitem", { name: /解散群组…/ }));
    expect(menu.queryByRole("menuitem", { name: /删除对话…/ })).toBeNull();
    expect(await menu.findByText(/解散「站会群」/)).toBeTruthy();
    const confirm = await menu.findByRole("button", {
      name: "确认解散「站会群」",
    });
    // Held back while the count of what goes with the group is still being read.
    await waitFor(
      () => expect((confirm as HTMLButtonElement).disabled).toBe(false),
      { timeout: 5000 },
    );
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(requests).toContainEqual({
        method: "DELETE",
        path: "/api/waker-groups/g-standup",
      }),
    );
    cleanup();
    // A chat with several Bots that is not mine: leave it.
    draw("/");
    menu = await menuOf("Friday review");
    expect(
      await menu.findByRole("menuitem", { name: /退出群组…/ }),
    ).toBeTruthy();
    expect(menu.queryByRole("menuitem", { name: /删除对话…/ })).toBeNull();
    expect(menu.queryByRole("menuitem", { name: /解散群组…/ })).toBeNull();
    cleanup();
    // One Bot: just delete.
    draw("/");
    menu = await menuOf("Planning the Lisbon trip");
    expect(
      await menu.findByRole("menuitem", { name: /删除对话…/ }),
    ).toBeTruthy();
    expect(menu.queryByRole("menuitem", { name: /退出群组…/ })).toBeNull();
  });

  test("a new conversation with a chosen Bot is OpenDots' coworker home", async () => {
    const { view } = draw("/channel/new?agent=ada");
    expect(await view.findByRole("heading", { name: "Ada" })).toBeTruthy();
    expect(view.getByText("Ada helps.")).toBeTruthy();
    expect(
      view.getByRole("link", { name: /编辑员工/ }).getAttribute("href"),
    ).toBe("/bots/ada");
    cleanup();
    // Without a chosen Bot there is no one to introduce.
    const open = draw("/channel/new");
    await open.view.findByText("XiongBao page");
    expect(open.view.queryByRole("link", { name: /编辑员工/ })).toBeNull();
  });

  test("every XiongBao surface is reachable from the frame", async () => {
    const { view } = draw("/");
    await view.findByText("Planning the Lisbon trip");
    await view.findByText("Cass");
    const links = hrefs(view.container);
    for (const href of [
      "/", // home
      "/channel/new", // new chat
      "/channel/trip", // a conversation with one Bot
      "/group/standup", // a group conversation
      "/bots", // 员工, where approvals, responsibilities and Team Bots now live
      "/bots?new=true", // creating a Bot
      "/bots/ada", // each Bot's own pages
      "/bots/brook",
      "/bots/cass",
      "/s/routines", // routines
      "/s/memories", // memory
      "/capabilities", // 能力: plugins, skills, memory and the rest
      "/settings/connections/apps", // 连接
      "/settings", // the skin picker, approvals and reachability
    ]) {
      expect(links).toContain(href);
    }
    // 管理后台解散（Task 28）：导航里没有「管理」，团队管理在设置侧栏里。
    expect(links).not.toContain("/settings/team");
    expect(view.getByRole("button", { name: "退出登录" })).toBeTruthy();
  });

  test("on a phone the sidebar is a drawer, and every surface is in it", async () => {
    const viewport = (
      window as unknown as {
        happyDOM: {
          setViewport: (size: { width: number; height: number }) => void;
        };
      }
    ).happyDOM;
    viewport.setViewport({ width: 390, height: 844 });
    try {
      const { view, user } = draw("/");
      const menu = await view.findByRole("button", { name: "打开导航" });
      // The drawer is shut until asked for, so the page has the screen.
      expect(view.queryByRole("navigation", { name: "你的员工" })).toBeNull();
      await user.click(menu);
      const drawer = await view.findByRole("dialog");
      await within(drawer).findByText("Planning the Lisbon trip");
      const links = hrefs(drawer);
      for (const href of [
        "/channel/new",
        "/channel/trip",
        "/bots",
        "/s/routines",
        "/s/memories",
        "/capabilities",
        "/settings/connections/apps",
        "/settings",
      ]) {
        expect(links).toContain(href);
      }
      expect(
        within(drawer).getByRole("button", { name: "退出登录" }),
      ).toBeTruthy();
    } finally {
      viewport.setViewport({ width: 1024, height: 768 });
    }
  });

  test("the frame's chrome is marked, so reduced motion can still it", async () => {
    const { view } = draw("/");
    await view.findByRole("navigation", { name: "你的员工" });
    for (const chrome of [
      view.getByRole("navigation", { name: "工作区导航" }),
      view.getByRole("complementary", { name: "侧栏" }),
      view.getByRole("navigation", { name: "当前位置" }).closest("header"),
    ]) {
      expect(chrome?.hasAttribute("data-opendots-chrome")).toBe(true);
    }
  });

  test.each([
    ["a member", person],
    ["an admin", admin],
  ])(
    "the rail and sidebar draw XiongBao's own navigation list for %s",
    async (_who, signedIn) => {
      actor = signedIn;
      const { view } = draw("/");
      // Routines is OpenDots' own rail button, to its own screen, so the list's entry is left out.
      const expected = navigationFor()
        .filter(isNavigationLink)
        .filter((item) => item.id !== "routines");
      const rail = await view.findByRole("navigation", {
        name: "工作区导航",
      });
      await waitFor(() =>
        expect(within(rail).queryByRole("link", { name: "设置" })).toBeTruthy(),
      );
      // Every destination XiongBao's sidebar offers this person, under its own label, and no others.
      for (const item of expected) {
        expect(
          within(rail)
            .getByRole("link", { name: item.label })
            .getAttribute("href"),
        ).toBe(item.to);
      }
      const railDestinations = within(rail)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
        .filter((href) =>
          NAVIGATION.filter(isNavigationLink).some((item) => item.to === href),
        );
      expect(railDestinations).toEqual(expected.map((item) => item.to));
      const sidebar = view.getByRole("complementary", { name: "侧栏" });
      for (const item of expected) {
        expect(hrefs(sidebar)).toContain(item.to);
      }
    },
  );

  test("管理后台解散（Task 28）：管理员的导航里也没有「管理」", async () => {
    actor = admin;
    const { view } = draw("/");
    const rail = await view.findByRole("navigation", { name: "工作区导航" });
    await waitFor(() =>
      expect(within(rail).queryByRole("link", { name: "设置" })).toBeTruthy(),
    );
    expect(within(rail).queryByRole("link", { name: "管理" })).toBeNull();
    expect(hrefs(view.container)).not.toContain("/settings/team");
  });

  test.each([
    "/",
    "/channel/trip",
    "/group/standup",
    "/bots/ada/setup",
    "/s/routines",
    "/connections",
  ])(
    "Settings is reachable on %s, even when nothing else loads",
    async (path) => {
      agentsFail = true;
      channels = [];
      const { view } = draw(path);
      await view.findByText(/XiongBao (page|home)/);
      const settings = view
        .getAllByRole("link")
        .filter((link) => link.getAttribute("href") === "/settings");
      // In the rail and in the sidebar, so collapsing the sidebar never hides it.
      expect(settings.length).toBe(2);
      expect(
        within(view.getByRole("navigation", { name: "工作区导航" }))
          .getByRole("link", { name: "设置" })
          .getAttribute("href"),
      ).toBe("/settings");
    },
  );

  test("on a conversation, the computer toggle opens the conversation's own computer pane", async () => {
    const { view, router, user } = draw("/channel/trip");
    const toggle = await view.findByRole("button", { name: "显示电脑" });
    await user.click(toggle);
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ watch: true }),
    );
    // No second screen: the frame's own pane stays shut where the page has one.
    expect(view.queryByTestId("opendots-computer-pane")).toBeNull();
    await user.click(await view.findByRole("button", { name: "隐藏电脑" }));
    await waitFor(() =>
      expect(
        (router.state.location.search as { watch?: boolean }).watch,
      ).toBeUndefined(),
    );
  });

  test("elsewhere, the computer toggle opens XiongBao's computer for the Bot on screen", async () => {
    const { view, user } = draw("/bots/cass");
    await waitFor(() =>
      expect(view.getByTestId("opendots-crumb").textContent).toBe("Cass"),
    );
    await user.click(view.getByRole("button", { name: "显示电脑" }));
    const pane = await view.findByTestId("opendots-computer-pane");
    expect(within(pane).getByText("Cass的电脑")).toBeTruthy();
    // XiongBao's own panel, not a copy of it.
    expect(within(pane).getByRole("region", { name: "电脑侧栏" })).toBeTruthy();
    await user.click(within(pane).getByRole("button", { name: "关闭电脑" }));
    expect(view.queryByTestId("opendots-computer-pane")).toBeNull();
  });

  test("the Bot on screen can be paused and resumed from the top bar", async () => {
    const { view, user } = draw("/channel/new?agent=ada");
    await user.click(await view.findByRole("button", { name: "暂停Ada" }));
    expect(await view.findByRole("button", { name: "恢复Ada" })).toBeTruthy();
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/bots/ada/pause",
    });
    // A page about no one Bot offers no pause, since there would be nothing to say it applies to.
    cleanup();
    const elsewhere = draw("/settings/connected-accounts");
    await elsewhere.view.findByText("XiongBao page");
    expect(elsewhere.view.queryByRole("button", { name: /^暂停/ })).toBeNull();
  });
});

describe("OpenDots screens", () => {
  test("Routines is XiongBao's routines list under OpenDots' heading", async () => {
    const Screen = opendots.screens?.routines;
    if (!Screen) throw new Error("OpenDots has no routines screen");
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Screen />
      </QueryClientProvider>,
    );
    expect(view.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(await view.findByText("还没有定时任务")).toBeTruthy();
  });

  test("Memories is XiongBao's memory list under OpenDots' heading, with 记住 a fact", async () => {
    const Screen = opendots.screens?.memories;
    if (!Screen) throw new Error("OpenDots has no memories screen");
    const view = render(
      <QueryClientProvider client={queryClient}>
        <Screen />
      </QueryClientProvider>,
    );
    expect(await view.findByRole("heading", { name: "记忆" })).toBeTruthy();
    expect(await view.findByText("还没有任何记忆。")).toBeTruthy();
    expect(
      view.getByRole("heading", { name: "让它记住一条事实" }),
    ).toBeTruthy();
    expect(view.getByRole("button", { name: "记住" })).toBeTruthy();
  });
});

/**
 * The skin is OpenDots' look, never its identity: whatever a person reads as the product is the
 * deployment's own name from `brand.yaml`, and every Bot wears XiongBao's own avatar.
 */
describe("OpenDots skin wears the deployment's brand", () => {
  /** What the drawing of one avatar looks like, without the ids React gives each instance. */
  const drawing = (root: Element | null) =>
    (root?.querySelector("svg")?.outerHTML ?? "").replace(/_r_[\w]+_/g, "");

  test("the frame names the product from brand.yaml and never says OpenDots or Dots", async () => {
    const { view } = draw("/channel/new?agent=ada");
    await view.findByRole("navigation", { name: "你的员工" });
    await view.findByRole("heading", { name: "Ada" });
    const productName = appConfig.brand.productName;
    expect(view.getByTestId("opendots-wordmark").textContent).toBe(productName);
    expect(
      view.getAllByRole("link", { name: `${productName} home` }).length,
    ).toBe(2);
    const read = [
      view.container.textContent ?? "",
      ...[...view.container.querySelectorAll("[aria-label],[title],[alt]")].map(
        (element) =>
          [
            element.getAttribute("aria-label"),
            element.getAttribute("title"),
            element.getAttribute("alt"),
          ].join(" "),
      ),
    ].join(" ");
    expect(read).not.toContain("OpenDots");
    expect(read).not.toMatch(/\bDots?\b/);
    expect(view.getByText("我的员工")).toBeTruthy();
    expect(view.getByText("员工", { selector: "span" })).toBeTruthy();
    // No plush, no monogram: nothing of OpenDots' own identity is drawn.
    expect(view.container.querySelector('img[src*="/skins/"]')).toBeNull();
  });

  test("every Bot wears XiongBao's own avatar, drawn from its avatarSeed", async () => {
    const { view } = draw("/channel/new?agent=ada");
    const list = await view.findByRole("navigation", { name: "你的员工" });
    await waitFor(() =>
      expect(within(list).getAllByTestId("opendots-bot")).toHaveLength(3),
    );
    await view.findByRole("heading", { name: "Ada" });
    const persona = view.container.querySelector("[data-opendots-persona]");
    for (const bot of bots) {
      const reference = render(
        <AbstractAvatar name={bot.name} seed={bot.avatarSeed} size={30} />,
      );
      const row = within(list).getByText(bot.name).closest("a");
      expect(
        row?.querySelector(`[role="img"][aria-label="${bot.name}"]`),
      ).toBeTruthy();
      expect(drawing(row)).toBe(drawing(reference.container));
      // Drawn from the seed, not the id: the id would be a different Bot's face.
      const fromId = render(
        <AbstractAvatar name={bot.name} seed={bot.id} size={30} />,
      );
      expect(drawing(row)).not.toBe(drawing(fromId.container));
      reference.unmount();
      fromId.unmount();
    }
    const ada = render(<AbstractAvatar name="Ada" seed="seed-ada" size={64} />);
    expect(drawing(persona)).toBe(drawing(ada.container));
  });
});
