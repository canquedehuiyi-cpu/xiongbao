import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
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
import * as CreateAgentDialogModule from "@/components/agents/create-agent-dialog";
import * as SidebarToggleModule from "@/components/layout/sidebar-toggle";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import {
  type DeploymentCapabilities,
  deploymentKeys,
} from "@/lib/deployment/queries";
import { Route as ChannelNewRoute } from "@/routes/_authed/_app/channel/new";
import {
  NewBotCreationStub,
  SidebarToggleStub,
} from "./channel-new-error-state.fixture";
import { settleReactWork } from "./settle-react-work";
import { editRoute } from "./route-sandbox";

const NativeResponse = globalThis.Response;

beforeAll(() => GlobalRegistrator.register());

// The shared preload supplies the Vite-only marks module before importing the real sheet.
// Namespace spies can be restored; mock.module would leak these handoff stubs into later suites.
const realCreateAgentDialog = CreateAgentDialogModule.CreateAgentDialog;
const realSidebarToggle = SidebarToggleModule.SidebarToggle;
let restoreComponents = () => {};

beforeEach(() => {
  // The picker opens this product's new-employee wizard; the stub has the same open/onClose/onCreated.
  const createAgentDialogSpy = spyOn(
    CreateAgentDialogModule,
    "CreateAgentDialog",
  ).mockImplementation(NewBotCreationStub);
  const sidebarToggleSpy = spyOn(
    SidebarToggleModule,
    "SidebarToggle",
  ).mockImplementation(SidebarToggleStub);
  restoreComponents = () => {
    createAgentDialogSpy.mockRestore();
    sidebarToggleSpy.mockRestore();
  };
});

afterEach(() => {
  try {
    cleanup();
  } finally {
    restoreComponents();
    expect(CreateAgentDialogModule.CreateAgentDialog).toBe(
      realCreateAgentDialog,
    );
    expect(SidebarToggleModule.SidebarToggle).toBe(realSidebarToggle);
  }
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function agent(
  overrides: Partial<AgentProfile> & { id: string },
): AgentProfile {
  return {
    avatarSeed: "seed",
    builtIn: true,
    canManage: true,
    endpoint: null,
    modelRef: null,
    persona: null,
    hasAuth: false,
    hasCallbackToken: false,
    isolated: false,
    isolationActive: false,
    isolationOffReason: null,
    hidden: false,
    pinned: false,
    mine: true,
    name: "Agent",
    roleDescription: "Role",
    systemOwned: false,
    title: "Title",
    visibility: "private",
    ...overrides,
  };
}

function queryClientWithAgents(agents: AgentProfile[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(agentKeys.list(false), agents);
  return queryClient;
}

/** The roster, and which edition this is, as `/api/capabilities` says it. */
function queryClientWithEdition(
  agents: AgentProfile[],
  edition: DeploymentCapabilities["edition"],
) {
  const queryClient = queryClientWithAgents(agents);
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: edition === "personal",
    edition,
  } satisfies DeploymentCapabilities);
  return queryClient;
}

function queryClientWithFailingAgents() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(agentKeys.list(false), undefined);
  queryClient.setQueryDefaults(agentKeys.list(false), {
    queryFn: async () => {
      throw new Error("roster exploded");
    },
    retry: false,
  });
  return queryClient;
}

function queryClientWithHiddenDetail(
  agents: AgentProfile[],
  agentId: string,
  queryFn: () => Promise<AgentProfile>,
) {
  const queryClient = queryClientWithAgents(agents);
  queryClient.setQueryDefaults(agentKeys.detail(agentId), {
    queryFn,
    retry: false,
  });
  return queryClient;
}

/**
 * The page with the sidebar's + beside it, as the app draws them: a plain link to `/channel/new`
 * that sits outside the To: picker, so pressing it is an outside press the picker reacts to.
 */
function PlusBesidePage() {
  return (
    <>
      <Link aria-label="New conversation" to="/channel/new">
        +
      </Link>
      <Outlet />
    </>
  );
}

const rootRoute = createRootRoute({ component: PlusBesidePage });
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
/** Where a message sent to nobody in particular goes: the placeholder home opens too. */
const startRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/start/$startId",
  component: () => <p>Starting</p>,
});
/** Where the wizard's「选模型并开始对话」goes: a page of its own, so Back returns to the draft. */
const setupRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/bots/$agentId/setup",
  component: () => <p>Bot setup</p>,
});
const routeTree = rootRoute.addChildren([
  authedRoute.addChildren([
    appRoute.addChildren([testChannelNewRoute, startRoute, setupRoute]),
  ]),
]);

function renderChannelNew(
  queryClient: QueryClient,
  initialEntry = "/channel/new",
) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  return Object.assign(
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
    { router },
  );
}

/**
 * `hidden: true` BECAUSE THE OPEN PICKER MAKES THE PAGE INERT, not because the composer is missing.
 *
 * Once the recipient combobox is opened, Base UI marks everything outside its popup `data-base-ui-inert` while it is open — so the composer is
 * removed from the accessibility tree and the default role query cannot see it at all. That is the
 * real browser behaviour, and it only shows up in a test once `app/tests/preload.ts` has evaluated
 * Base UI against a DOM: without it the isomorphic layout effect is a no-op, the popup never mounts,
 * nothing is inert, and this query found the composer by accident.
 *
 * The assertion itself is unchanged and is still the property under test: `aria-disabled` says
 * whether the composer would take a message. Being behind an open picker is a second reason it
 * cannot be typed into, not a substitute for the first.
 */
async function expectMessageComposerDisabled(
  view: ReturnType<typeof render>,
  disabled: boolean,
) {
  const editor = await view.findByRole("textbox", {
    hidden: true,
    name: "消息",
  });
  await waitFor(() =>
    expect(editor.getAttribute("aria-disabled") === "true").toBe(disabled),
  );
}

const GENERAL_ASSISTANT = agent({
  id: "general-assistant",
  name: "General Assistant",
  title: "Everyday work",
});
/** A team's Bots: more than one, so there is somebody to choose between. */
const SEVERAL_BOTS = [
  GENERAL_ASSISTANT,
  agent({ id: "research-assistant", name: "Research Assistant" }),
];

test("/channel/new reports a failed initial roster load", async () => {
  const view = renderChannelNew(queryClientWithFailingAgents());

  expect((await view.findByRole("alert")).textContent).toBe("读不到员工列表。");
  expect(view.queryByText("没有找到员工。")).toBeNull();
  await expectMessageComposerDisabled(view, true);
});

test("/channel/new reports a failed URL-selected hidden detail load", async () => {
  const view = renderChannelNew(
    queryClientWithHiddenDetail([GENERAL_ASSISTANT], "hidden-bot", async () => {
      throw new Error("detail exploded");
    }),
    "/channel/new?agent=hidden-bot",
  );

  expect((await view.findByRole("alert")).textContent).toBe("读不到这位员工。");
  expect(view.queryByText("没有找到员工。")).toBeNull();
  await expectMessageComposerDisabled(view, true);
});

test("/channel/new keeps a successful empty roster as an empty picker", async () => {
  const view = renderChannelNew(queryClientWithAgents([]));

  expect(view.queryByRole("alert")).toBeNull();
  await expectSendHeldForABot(view);
});

test("/channel/new in the team edition with several Bots leaves the To: field empty, and asks nobody to fill it", async () => {
  const view = renderChannelNew(
    queryClientWithEdition(
      [
        agent({ id: "picked-harness", name: "Picked Harness" }),
        GENERAL_ASSISTANT,
      ],
      "team",
    ),
  );

  await expectReadyToWrite(view);
});

test("/channel/new keeps a successful visible recipient enabled", async () => {
  const view = renderChannelNew(
    queryClientWithAgents([GENERAL_ASSISTANT]),
    "/channel/new?agent=general-assistant",
  );

  expect(view.queryByRole("alert")).toBeNull();
  await expectMessageComposerDisabled(view, false);
});

test("/channel/new ignores stale detail errors when the URL agent is listed", async () => {
  const queryClient = queryClientWithAgents([GENERAL_ASSISTANT]);
  await queryClient.prefetchQuery({
    queryKey: agentKeys.detail("general-assistant"),
    queryFn: async () => {
      throw new Error("stale detail exploded");
    },
    retry: false,
  });
  const view = renderChannelNew(
    queryClient,
    "/channel/new?agent=general-assistant",
  );

  expect(view.queryByRole("alert")).toBeNull();
  await expectMessageComposerDisabled(view, false);
});

test("/channel/new keeps a successful hidden URL recipient enabled", async () => {
  const hiddenBot = agent({
    hidden: true,
    id: "hidden-bot",
    name: "Hidden Bot",
    title: "Hidden Bot",
  });
  const queryClient = queryClientWithAgents([GENERAL_ASSISTANT]);
  queryClient.setQueryData(agentKeys.detail("hidden-bot"), hiddenBot);
  const view = renderChannelNew(queryClient, "/channel/new?agent=hidden-bot");

  expect(view.queryByRole("alert")).toBeNull();
  await expectMessageComposerDisabled(view, false);
});

test("/channel/new keeps a usable hidden detail when a background refetch fails", async () => {
  const hiddenBot = agent({
    hidden: true,
    id: "hidden-bot",
    name: "Hidden Bot",
    title: "Hidden Bot",
  });
  const queryClient = queryClientWithHiddenDetail(
    [GENERAL_ASSISTANT],
    "hidden-bot",
    async () => {
      throw new Error("background detail exploded");
    },
  );
  queryClient.setQueryData(agentKeys.detail("hidden-bot"), hiddenBot);
  const view = renderChannelNew(queryClient, "/channel/new?agent=hidden-bot");

  expect(view.queryByRole("alert")).toBeNull();
  await expectMessageComposerDisabled(view, false);
});

test("New employee is a fixed action outside the auto-highlighted recipient options", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  fireEvent.keyDown(await view.findByRole("combobox"), { key: "ArrowDown" });
  const create = await view.findByRole("button", {
    name: "新建员工 招一位新员工",
  });
  expect(view.queryByRole("option", { name: /新建员工/ })).toBeNull();
  expect(create.hasAttribute("data-highlighted")).toBe(false);
  const input = view.getByRole("combobox");
  await userEvent.setup({ document }).type(input, "no matching recipient");
  await view.findByText("没有找到员工。");
  expect(
    view.getByRole("button", { name: "新建员工 招一位新员工" }),
  ).toBeTruthy();
  fireEvent.click(create);
  expect(await view.findByRole("dialog", { name: "New Bot" })).toBeTruthy();
});

test("creating an employee preserves existing recipients and selects the created one", async () => {
  const query = queryClientWithAgents([GENERAL_ASSISTANT]);
  query.setQueryData(
    agentKeys.detail("created-bot"),
    agent({ id: "created-bot", name: "Created Bot" }),
  );
  const view = renderChannelNew(query, "/channel/new?agent=general-assistant");
  const input = await view.findByRole("combobox");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.click(
    await view.findByRole("button", { name: "新建员工 招一位新员工" }),
  );
  fireEvent.click(await view.findByRole("button", { name: "Finish creation" }));
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "移除 General Assistant" }),
    ).toBeTruthy();
    expect(view.getByRole("button", { name: "移除 Created Bot" })).toBeTruthy();
  });
  // 点「完成」留在这里：地址照旧是第一位，这条历史记着两位。
  expect(view.router.state.location.search).toEqual({
    agent: "general-assistant",
  });
  expect(view.router.state.location.state.newConversationTo).toEqual([
    "general-assistant",
    "created-bot",
  ]);
});

test("the wizard here goes to the new employee's setup with push, and the draft names it first", async () => {
  const query = queryClientWithAgents(SEVERAL_BOTS);
  query.setQueryData(
    agentKeys.detail("created-bot"),
    agent({ id: "created-bot", name: "Created Bot" }),
  );
  const view = renderChannelNew(query);
  fireEvent.keyDown(await view.findByRole("combobox"), { key: "ArrowDown" });
  fireEvent.click(
    await view.findByRole("button", { name: "新建员工 招一位新员工" }),
  );
  await view.findByRole("dialog", { name: "New Bot" });
  // 成功页的「选模型并开始对话」新开一条历史，返回能回到这条草稿（员工页不传，默认 replace）。
  const calls = (
    CreateAgentDialogModule.CreateAgentDialog as unknown as {
      mock: { calls: [{ setupHistory?: string }][] };
    }
  ).mock.calls;
  expect(calls.at(-1)?.[0].setupHistory).toBe("push");
  // onCreated 同步把新员工写进这条草稿的地址：紧跟着的 push 不会被晚到的地址改写顶掉。
  fireEvent.click(view.getByRole("button", { name: "Finish creation" }));
  expect(view.router.history.location.search).toBe("?agent=created-bot");
  await waitFor(() =>
    expect(view.getByRole("button", { name: "移除 Created Bot" })).toBeTruthy(),
  );
});

/** The chips in To:, in order. */
function toField(view: ReturnType<typeof render>) {
  return view
    .queryAllByRole("button", { hidden: true, name: /^移除 / })
    .map((chip) => chip.getAttribute("aria-label")?.replace(/^移除 /, ""));
}

/** Opens the wizard from To: and leaves for the new Bot's setup, as its success page does. */
async function createAndLeaveForSetup(
  view: ReturnType<typeof renderChannelNew>,
) {
  const input = await view.findByRole("combobox", { hidden: true });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.click(
    await view.findByRole("button", {
      hidden: true,
      name: "新建员工 招一位新员工",
    }),
  );
  fireEvent.click(await view.findByRole("link", { name: "Choose a model" }));
  expect(await view.findByText("Bot setup")).toBeTruthy();
  expect(view.router.state.location.pathname).toBe("/bots/created-bot/setup");
}

test("leaving for a new Bot's setup with two Bots in To:, Back brings all three back (终审 #17)", async () => {
  const second = agent({ id: "second-bot", name: "Second Bot" });
  const query = queryClientWithAgents([GENERAL_ASSISTANT, second]);
  query.setQueryData(
    agentKeys.detail("created-bot"),
    agent({ id: "created-bot", name: "Created Bot" }),
  );
  const view = renderChannelNew(query, "/channel/new?agent=general-assistant");
  await userEvent
    .setup({ document })
    .type(await view.findByRole("combobox", { hidden: true }), "Second");
  fireEvent.click(await view.findByRole("option", { name: /Second Bot/ }));
  await waitFor(() =>
    expect(toField(view)).toEqual(["General Assistant", "Second Bot"]),
  );

  await createAndLeaveForSetup(view);
  view.router.history.back();

  await waitFor(() =>
    expect(toField(view)).toEqual([
      "General Assistant",
      "Second Bot",
      "Created Bot",
    ]),
  );
  expect(view.router.state.location.search).toEqual({
    agent: "general-assistant",
  });
  // Back to the same draft, not a fresh one: the page's own Back entry, with the group kept.
  expect(view.router.state.location.state.newConversationTo).toEqual([
    "general-assistant",
    "second-bot",
    "created-bot",
  ]);
});

test("leaving for a new Bot's setup with nobody in To:, Back brings the new Bot alone", async () => {
  const query = queryClientWithAgents(SEVERAL_BOTS);
  query.setQueryData(
    agentKeys.detail("created-bot"),
    agent({ id: "created-bot", name: "Created Bot" }),
  );
  const view = renderChannelNew(query);
  await createAndLeaveForSetup(view);
  view.router.history.back();

  await waitFor(() => expect(toField(view)).toEqual(["Created Bot"]));
  expect(view.router.state.location.search).toEqual({ agent: "created-bot" });
});

/**
 * Back to a draft that was left with `to` in To:: the history entry as this page writes it, arrived
 * at as Back does, with the roster and details the query client holds.
 */
async function renderReturning(query: QueryClient, to: string[]) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/channel/new"] }),
  });
  await router.navigate({
    to: "/channel/new",
    search: { agent: to[0] },
    state: { newConversation: "draft-1", newConversationTo: to },
  });
  return Object.assign(
    render(
      <QueryClientProvider client={query}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
    { router },
  );
}

/**
 * Runs `body` while `GET /api/agents/:id` is answered by `answers` (a Bot the roster does not list,
 * read on its own): the page's detail reads go through `client`, so they are answered at the wire.
 */
async function withDetails(
  answers: Record<string, () => Promise<Response>>,
  body: () => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    const id = url.pathname.match(/^\/api\/agents\/([^/]+)$/)?.[1];
    const answer = id ? answers[decodeURIComponent(id)] : undefined;
    return answer
      ? answer()
      : NativeResponse.json({ error: "Not here." }, { status: 404 });
  }) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const NOT_FOUND = async () =>
  NativeResponse.json({ error: "Couldn't find that Bot." }, { status: 404 });
const SERVER_ERROR = async () =>
  NativeResponse.json({ error: "Internal Server Error" }, { status: 500 });

test("a Bot the roster has caught up with comes back from the roster, a gone one (404) is left out", async () => {
  await withDetails({ "deleted-bot": NOT_FOUND }, async () => {
    const query = queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({ id: "created-bot", name: "Created Bot" }),
    ]);
    const view = await renderReturning(query, [
      "general-assistant",
      "deleted-bot",
      "created-bot",
    ]);
    await waitFor(() =>
      expect(toField(view)).toEqual(["General Assistant", "Created Bot"]),
    );
    expect(view.queryByRole("alert", { hidden: true })).toBeNull();
    await expectMessageComposerDisabled(view, false);
  });
});

test("while a returning recipient is still being read, nothing is drawn: no send, no short To:, then all at once", async () => {
  let answer: () => void = () => {};
  const read = new Promise<Response>((resolve) => {
    answer = () =>
      resolve(
        NativeResponse.json({
          agent: agent({ id: "hidden-bot", name: "Hidden Bot", hidden: true }),
        }),
      );
  });
  await withDetails({ "hidden-bot": () => read }, async () => {
    const query = queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({ id: "second-bot", name: "Second Bot" }),
    ]);
    const to = ["general-assistant", "hidden-bot", "second-bot"];
    const view = await renderReturning(query, to);
    await waitFor(() =>
      expect(
        query.isFetching({ queryKey: agentKeys.detail("hidden-bot") }),
      ).toBe(1),
    );
    await settleReactWork();
    // Nothing to send from, and no To: to change: the two already known are not shown on their own.
    expect(
      view.queryByRole("textbox", { hidden: true, name: "消息" }),
    ).toBeNull();
    expect(toField(view)).toEqual([]);
    expect(view.router.state.location.state.newConversationTo).toEqual(to);

    answer();
    await waitFor(() =>
      expect(toField(view)).toEqual([
        "General Assistant",
        "Hidden Bot",
        "Second Bot",
      ]),
    );
    await expectMessageComposerDisabled(view, false);
  });
});

test("a returning recipient that could not be read (5xx) stays in To:, says so, and holds the message", async () => {
  await withDetails({ "hidden-bot": SERVER_ERROR }, async () => {
    const query = queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({ id: "second-bot", name: "Second Bot" }),
    ]);
    const to = ["general-assistant", "hidden-bot", "second-bot"];
    const view = await renderReturning(query, to);
    await waitFor(() =>
      expect(toField(view)).toEqual([
        "General Assistant",
        "读不到的员工",
        "Second Bot",
      ]),
    );
    expect((await view.findByRole("alert", { hidden: true })).textContent).toBe(
      "读不到这位员工。刷新页面再试，或者把它移出收件人。",
    );
    await expectMessageComposerDisabled(view, true);
    // Not written away: the entry still names all three, so a reload reads it again.
    expect(view.router.state.location.state.newConversationTo).toEqual(to);

    // Taking it out is the person's own choice, and lets the message go to the rest.
    fireEvent.click(
      view.getByRole("button", { hidden: true, name: "移除 读不到的员工" }),
    );
    await waitFor(() =>
      expect(toField(view)).toEqual(["General Assistant", "Second Bot"]),
    );
    expect(view.router.state.location.state.newConversationTo).toEqual([
      "general-assistant",
      "second-bot",
    ]);
    await expectMessageComposerDisabled(view, false);
    expect(view.queryByRole("alert", { hidden: true })).toBeNull();
  });
});

test("reading an unreadable recipient again leaves the page and the message being written in place", async () => {
  let answer: () => Promise<Response> = SERVER_ERROR;
  await withDetails({ "hidden-bot": () => answer() }, async () => {
    const query = queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({ id: "second-bot", name: "Second Bot" }),
    ]);
    const view = await renderReturning(query, [
      "general-assistant",
      "hidden-bot",
      "second-bot",
    ]);
    await waitFor(() => expect(toField(view)).toHaveLength(3));
    // Taken out, the rest can be written to.
    fireEvent.click(
      view.getByRole("button", { hidden: true, name: "移除 读不到的员工" }),
    );
    await expectMessageComposerDisabled(view, false);
    await typeDraft("for the two of you", view);
    const editor = view.getByRole("textbox", { hidden: true, name: "消息" });

    // The read goes again (the network is back, or the detail was invalidated) and is slow.
    let release: () => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        release = () =>
          resolve(
            NativeResponse.json({
              agent: agent({ id: "hidden-bot", name: "Hidden Bot" }),
            }),
          );
      });
    await act(async () => {
      void query.invalidateQueries({
        queryKey: agentKeys.detail("hidden-bot"),
      });
    });
    await waitFor(() =>
      expect(
        query.isFetching({ queryKey: agentKeys.detail("hidden-bot") }),
      ).toBe(1),
    );
    await settleReactWork();
    // Still the same composer, with the words in it, and To: as the person left it.
    expect(editor.isConnected).toBe(true);
    expect(view.getByRole("textbox", { hidden: true, name: "消息" })).toBe(
      editor,
    );
    expect(editor.textContent).toBe("for the two of you");
    expect(toField(view)).toEqual(["General Assistant", "Second Bot"]);

    release();
    await waitFor(() =>
      expect(
        query.isFetching({ queryKey: agentKeys.detail("hidden-bot") }),
      ).toBe(0),
    );
    expect(editor.isConnected).toBe(true);
    expect(editor.textContent).toBe("for the two of you");
    // Taken out by the person, it stays out.
    expect(toField(view)).toEqual(["General Assistant", "Second Bot"]);
  });
});

test("a placeholder kept in To: is swapped for the Bot when a later read answers, without the page going blank", async () => {
  let answer: () => Promise<Response> = SERVER_ERROR;
  await withDetails({ "hidden-bot": () => answer() }, async () => {
    const query = queryClientWithAgents([GENERAL_ASSISTANT]);
    const view = await renderReturning(query, [
      "general-assistant",
      "hidden-bot",
    ]);
    await waitFor(() =>
      expect(toField(view)).toEqual(["General Assistant", "读不到的员工"]),
    );
    const editor = view.getByRole("textbox", { hidden: true, name: "消息" });

    let release: () => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        release = () =>
          resolve(
            NativeResponse.json({
              agent: agent({ id: "hidden-bot", name: "Hidden Bot" }),
            }),
          );
      });
    await act(async () => {
      void query.invalidateQueries({
        queryKey: agentKeys.detail("hidden-bot"),
      });
    });
    await waitFor(() =>
      expect(
        query.isFetching({ queryKey: agentKeys.detail("hidden-bot") }),
      ).toBe(1),
    );
    await settleReactWork();
    expect(editor.isConnected).toBe(true);
    expect(toField(view)).toEqual(["General Assistant", "读不到的员工"]);

    release();
    await waitFor(() =>
      expect(toField(view)).toEqual(["General Assistant", "Hidden Bot"]),
    );
    expect(editor.isConnected).toBe(true);
    expect(view.queryByRole("alert", { hidden: true })).toBeNull();
    await expectMessageComposerDisabled(view, false);
  });
});

test("a returning recipient whose read never answers is drawn as unreadable after the restore limit", async () => {
  // The page's own limit on the first restore (`RESTORE_LIMIT_MS` in channel/new.tsx): eight seconds.
  const RESTORE_LIMIT_MS = 8_000;
  const limits: (() => void)[] = [];
  const realSetTimeout = globalThis.setTimeout;
  // Replaced by hand: bun's `spyOn` on `setTimeout` asks for its fake timers instead.
  globalThis.setTimeout = ((
    handler: TimerHandler,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (delay === RESTORE_LIMIT_MS && typeof handler === "function") {
      limits.push(handler as () => void);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(handler as () => void, delay, ...rest);
  }) as unknown as typeof setTimeout;
  let release: () => void = () => {};
  const never = new Promise<Response>((resolve) => {
    release = () =>
      resolve(
        NativeResponse.json({
          agent: agent({ id: "hidden-bot", name: "Hidden Bot" }),
        }),
      );
  });
  try {
    await withDetails({ "hidden-bot": () => never }, async () => {
      const query = queryClientWithAgents([GENERAL_ASSISTANT]);
      const view = await renderReturning(query, [
        "general-assistant",
        "hidden-bot",
      ]);
      await waitFor(() => expect(limits).toHaveLength(1));
      await settleReactWork();
      expect(
        view.queryByRole("textbox", { hidden: true, name: "消息" }),
      ).toBeNull();

      // Time is up: drawn, with the one still unread held as a placeholder that says so.
      await act(async () => limits[0]?.());
      await waitFor(() =>
        expect(toField(view)).toEqual(["General Assistant", "读不到的员工"]),
      );
      expect(
        (await view.findByRole("alert", { hidden: true })).textContent,
      ).toBe("读不到这位员工。刷新页面再试，或者把它移出收件人。");
      await expectMessageComposerDisabled(view, true);
      expect(view.router.state.location.state.newConversationTo).toEqual([
        "general-assistant",
        "hidden-bot",
      ]);

      // The read answers late: the placeholder becomes the Bot.
      release();
      await waitFor(() =>
        expect(toField(view)).toEqual(["General Assistant", "Hidden Bot"]),
      );
      await expectMessageComposerDisabled(view, false);
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a change to To: while a recipient is unreadable writes it back with the rest", async () => {
  await withDetails(
    {
      "hidden-bot": async () => {
        throw new TypeError("Failed to fetch");
      },
    },
    async () => {
      const query = queryClientWithAgents([
        GENERAL_ASSISTANT,
        agent({ id: "second-bot", name: "Second Bot" }),
      ]);
      const view = await renderReturning(query, [
        "general-assistant",
        "hidden-bot",
        "second-bot",
      ]);
      await waitFor(() => expect(toField(view)).toHaveLength(3));
      fireEvent.click(
        view.getByRole("button", { hidden: true, name: "移除 Second Bot" }),
      );
      await waitFor(() =>
        expect(view.router.state.location.state.newConversationTo).toEqual([
          "general-assistant",
          "hidden-bot",
        ]),
      );
      expect(toField(view)).toEqual(["General Assistant", "读不到的员工"]);
    },
  );
});

/** What the sidebar's + does: a plain link to `/channel/new`, no recipient, no state. */
async function pressPlus(view: ReturnType<typeof renderChannelNew>) {
  await view.router.navigate({ to: "/channel/new" });
}

async function typeDraft(
  text: string,
  view: ReturnType<typeof renderChannelNew>,
) {
  const editor = await view.findByRole("textbox", {
    hidden: true,
    name: "消息",
  });
  const user = userEvent.setup({ document });
  await user.click(editor);
  await user.keyboard(text);
  await waitFor(() => expect(editor.textContent).toBe(text));
}

test("+ while composing a new conversation with a Bot picked starts a fresh one", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  // Picked in To:, as a person does, not handed over in the URL.
  await userEvent
    .setup({ document })
    .type(await view.findByRole("combobox"), "General");
  fireEvent.click(
    await view.findByRole("option", { name: /General Assistant/ }),
  );
  expect(
    await view.findByRole("button", { name: "移除 General Assistant" }),
  ).toBeTruthy();
  expect(view.router.state.location.search).toEqual({
    agent: "general-assistant",
  });
  await typeDraft("half a thought", view);

  await pressPlus(view);

  // The URL names no Bot, so neither does the screen, and the half-written message is gone.
  expect(view.router.state.location.href).toBe("/channel/new");
  await waitFor(() =>
    expect(
      view.queryByRole("button", {
        hidden: true,
        name: "移除 General Assistant",
      }),
    ).toBeNull(),
  );
  await expectReadyToWrite(view);
});

test("picking and removing Bots keeps the conversation being written", async () => {
  const second = agent({ id: "second-bot", name: "Second Bot" });
  const view = renderChannelNew(
    queryClientWithAgents([GENERAL_ASSISTANT, second]),
    "/channel/new?agent=general-assistant",
  );
  await typeDraft("for both of you", view);
  const input = await view.findByRole("combobox", { hidden: true });
  await userEvent.setup({ document }).type(input, "Second");
  fireEvent.click(await view.findByRole("option", { name: /Second Bot/ }));
  await view.findByRole("button", { hidden: true, name: "移除 Second Bot" });
  fireEvent.click(
    view.getByRole("button", {
      hidden: true,
      name: "移除 General Assistant",
    }),
  );

  // The page's own navigation moved the first Bot in the URL; nothing was thrown away.
  await waitFor(() =>
    expect(view.router.state.location.search).toEqual({ agent: "second-bot" }),
  );
  expect(
    view.getByRole("button", { hidden: true, name: "移除 Second Bot" }),
  ).toBeTruthy();
  expect(
    (await view.findByRole("textbox", { hidden: true, name: "消息" }))
      .textContent,
  ).toBe("for both of you");
});

/** Opens To:, as a person does by pressing it. */
async function openPicker(view: ReturnType<typeof renderChannelNew>) {
  await userEvent
    .setup({ document })
    .click(await view.findByRole("combobox", { name: "发给" }));
  await expectPickerOpenAndFocused(view);
}

/** The To: picker is open and the caret is in it, ready for a Bot's name. */
async function expectPickerOpenAndFocused(
  view: ReturnType<typeof renderChannelNew>,
) {
  await waitFor(() => {
    const input = view.getByRole("combobox", { hidden: true });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(input);
    expect(
      view.getByRole("option", { hidden: true, name: /General Assistant/ }),
    ).toBeTruthy();
  });
}

/**
 * What + gives: an empty message with the caret in it. To: is empty and closed, and says that
 * somebody is picked for you, so nothing has to be answered before writing.
 */
async function expectReadyToWrite(view: ReturnType<typeof renderChannelNew>) {
  const editor = await view.findByRole("textbox", { name: "消息" });
  await waitFor(() => expect(document.activeElement).toBe(editor));
  expect(editor.textContent).toBe("");
  const to = view.getByRole("combobox", { name: "发给" }) as HTMLInputElement;
  expect(to.getAttribute("aria-expanded")).toBe("false");
  expect(to.placeholder).toBe("自动交给合适的员工，也可以自己选");
  expect(
    view.queryByRole("button", { hidden: true, name: /^移除 / }),
  ).toBeNull();
}

/**
 * There is no Bot at all, so nothing can be sent: the composer takes words, and Enter keeps them
 * and asks for a Bot rather than sending them anywhere.
 */
async function expectSendHeldForABot(
  view: ReturnType<typeof renderChannelNew>,
) {
  await expectMessageComposerDisabled(view, false);
  await typeDraft("for whoever", view);
  await userEvent.setup({ document }).keyboard("{Enter}");
  expect(await view.findByText("先选一位员工。")).toBeTruthy();
  expect(
    (await view.findByRole("textbox", { hidden: true, name: "消息" }))
      .textContent,
  ).toBe("for whoever");
}

function plusButton(view: ReturnType<typeof renderChannelNew>) {
  return view.getByLabelText("New conversation");
}

test("+ pressed twice fast is ready to write exactly as one press is", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  await expectReadyToWrite(view);

  await userEvent.setup({ document }).dblClick(plusButton(view));

  await expectReadyToWrite(view);
});

test("+ pressed again after the screen has settled is ready to write again", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  const user = userEvent.setup({ document });
  await expectReadyToWrite(view);
  await user.click(plusButton(view));
  await expectReadyToWrite(view);
  await settleReactWork();

  await user.click(plusButton(view));

  await expectReadyToWrite(view);
  expect(view.router.state.location.pathname).toBe("/channel/new");
});

test("+ while writing to nobody yet starts a fresh conversation", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  await typeDraft("not for anyone yet", view);

  await userEvent.setup({ document }).click(plusButton(view));

  await expectReadyToWrite(view);
});

test("with no Bot at all, Enter keeps the message, says so, and opens To:", async () => {
  const view = renderChannelNew(queryClientWithAgents([]));
  await typeDraft("hello there", view);

  await userEvent.setup({ document }).keyboard("{Enter}");

  const hint = await view.findByText("先选一位员工。");
  expect(hint.getAttribute("role")).toBe("status");
  // Inset to the composer's text, not flush with the column's edge.
  expect(hint.className).toContain("px-3.5");
  await waitFor(() => {
    const input = view.getByRole("combobox", { hidden: true });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(input);
  });
  expect(
    (await view.findByRole("textbox", { hidden: true, name: "消息" }))
      .textContent,
  ).toBe("hello there");
});

test("somebody picked in To: while the message is being written keeps it, and the caret comes back to it", async () => {
  const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
  await typeDraft("hello there", view);
  const input = view.getByRole("combobox", { hidden: true });
  await userEvent.setup({ document }).click(input);
  await expectPickerOpenAndFocused(view);

  fireEvent.click(
    await view.findByRole("option", {
      hidden: true,
      name: /General Assistant/,
    }),
  );
  await view.findByRole("button", {
    hidden: true,
    name: "移除 General Assistant",
  });
  const editor = await view.findByRole("textbox", {
    hidden: true,
    name: "消息",
  });
  expect(editor.textContent).toBe("hello there");
  await waitFor(() => expect(document.activeElement).toBe(editor));
  await expectMessageComposerDisabled(view, false);
});

/** Records what is posted and answers routing; the channel itself is never made, so the placeholder stays. */
function recordPosts(route: (body: unknown) => Response) {
  const posts: { path: string; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    if (init?.method === "POST") {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      posts.push({ path: url.pathname, body });
      if (url.pathname === "/api/route") return route(body);
      if (url.pathname === "/api/channels") return new Promise(() => {});
    }
    return NativeResponse.json({ error: "Not here." }, { status: 404 });
  }) as typeof fetch;
  return {
    posts,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

test("Enter with nobody in To: sends the message to the Bot it is for, as home does", async () => {
  const { posts, restore } = recordPosts(() =>
    NativeResponse.json({ agentId: "research-assistant" }),
  );
  try {
    const view = renderChannelNew(queryClientWithAgents(SEVERAL_BOTS));
    await typeDraft("compare these two reports", view);

    await userEvent.setup({ document }).keyboard("{Enter}");

    expect(await view.findByText("Starting")).toBeTruthy();
    expect(view.queryByText("先选一位员工。")).toBeNull();
    await waitFor(() =>
      expect(
        posts.find((post) => post.path === "/api/channels")?.body,
      ).toMatchObject({ agentIds: ["research-assistant"] }),
    );
    expect(posts[0]).toMatchObject({
      body: { text: "compare these two reports" },
    });
  } finally {
    restore();
  }
});

/*
 * + is a place to write: To: starts empty and closed, in either edition and however many Bots there
 * are, and the message finds its Bot (above). Nobody is put in To: on the person's behalf, which
 * was one they had to notice and remove. The menu is one press away for somebody in particular.
 */
test("+ in the personal edition is ready to write, and To: still offers every Bot", async () => {
  const errandHelper = agent({ id: "picked-harness", name: "Errand Helper" });
  const view = renderChannelNew(
    queryClientWithEdition([GENERAL_ASSISTANT, errandHelper], "personal"),
  );

  await expectReadyToWrite(view);
  await openPicker(view);
  expect(
    view.getByRole("option", { hidden: true, name: /Errand Helper/ }),
  ).toBeTruthy();
  expect(
    view.queryByRole("button", { hidden: true, name: /^移除 / }),
  ).toBeNull();
  expect(view.router.state.location.href).toBe("/channel/new");
});

test("a Bot picked in To: is the one Enter sends to", async () => {
  const created: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    if (url.pathname === "/api/channels" && init?.method === "POST") {
      created.push(JSON.parse(String(init.body)));
      return NativeResponse.json(
        {
          channel: {
            id: "assistant-channel",
            name: "General Assistant",
            agentIds: [GENERAL_ASSISTANT.id],
            threadId: "assistant-thread",
            active: true,
            lastMessageAt: null,
          },
        },
        { status: 201 },
      );
    }
    return NativeResponse.json({ error: "Not here." }, { status: 404 });
  }) as typeof fetch;
  try {
    const view = renderChannelNew(
      queryClientWithEdition([GENERAL_ASSISTANT], "team"),
    );
    await openPicker(view);

    fireEvent.click(
      await view.findByRole("option", {
        hidden: true,
        name: /General Assistant/,
      }),
    );
    await view.findByRole("button", {
      hidden: true,
      name: "移除 General Assistant",
    });
    await typeDraft("what changed in the latest release?", view);
    await userEvent.setup({ document }).keyboard("{Enter}");

    await waitFor(() =>
      expect(created).toEqual([{ agentIds: [GENERAL_ASSISTANT.id] }]),
    );
    expect(view.queryByText("先选一位员工。")).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the To: picker leaves out preset originals, summoned or not: a person talks to their own copy", async () => {
  const view = renderChannelNew(
    queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({
        id: "preset-doctor",
        name: "Preset Doctor",
        mine: false,
        visibility: "public",
        summonKind: "preset",
        summoned: false,
      }),
      agent({
        id: "preset-lawyer",
        name: "Preset Lawyer",
        mine: false,
        visibility: "public",
        summonKind: "preset",
        summoned: true,
      }),
      agent({
        id: "copy-lawyer",
        name: "My Lawyer",
        summonedFrom: "preset-lawyer",
        summonKind: null,
        summoned: true,
      }),
    ]),
  );
  await openPicker(view);
  expect(
    view
      .getAllByRole("option", { hidden: true })
      .map((option) => option.textContent),
  ).toEqual([
    expect.stringContaining("General Assistant"),
    expect.stringContaining("My Lawyer"),
  ]);
});

test("a link naming a preset original does not make it the recipient", async () => {
  const view = renderChannelNew(
    queryClientWithAgents([
      GENERAL_ASSISTANT,
      agent({
        id: "preset-doctor",
        name: "Preset Doctor",
        mine: false,
        visibility: "public",
        summonKind: "preset",
        summoned: false,
      }),
    ]),
    "/channel/new?agent=preset-doctor",
  );
  await openPicker(view);
  expect(
    view.queryByRole("button", { hidden: true, name: "移除 Preset Doctor" }),
  ).toBeNull();
});

/*
 * Codex 评审：链接点名的员工也可能从详情读回来——缓存里有（看过它的资料页），或者它不在默认名单里（本人
 * 隐藏了它）。详情读回来的预设原件同样不能当收件人。
 */
const PRESET_DOCTOR = agent({
  id: "preset-doctor",
  name: "Preset Doctor",
  mine: false,
  visibility: "public",
  summonKind: "preset",
  summoned: false,
});

test("a link naming a preset original whose detail is cached does not make it the recipient", async () => {
  const queryClient = queryClientWithAgents([GENERAL_ASSISTANT, PRESET_DOCTOR]);
  queryClient.setQueryData(agentKeys.detail("preset-doctor"), PRESET_DOCTOR);
  const view = renderChannelNew(
    queryClient,
    "/channel/new?agent=preset-doctor",
  );
  await openPicker(view);
  expect(
    view.queryByRole("button", { hidden: true, name: "移除 Preset Doctor" }),
  ).toBeNull();
});

test("a link naming a preset original the person hid does not make it the recipient", async () => {
  // Not in the roster, so its detail is what the page reads (seeded, as the hidden-recipient tests do).
  const queryClient = queryClientWithAgents([GENERAL_ASSISTANT]);
  queryClient.setQueryData(agentKeys.detail("preset-doctor"), {
    ...PRESET_DOCTOR,
    hidden: true,
  });
  const view = renderChannelNew(
    queryClient,
    "/channel/new?agent=preset-doctor",
  );
  await openPicker(view);
  expect(
    view.queryByRole("button", { hidden: true, name: "移除 Preset Doctor" }),
  ).toBeNull();
});
