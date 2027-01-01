import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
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
import { peekReturnPoint } from "@/components/channels/composer/draft";
import {
  TeamBotConsentCard,
  withoutAccountMessage,
} from "@/components/channels/team-bot-consent";
import type { TurnEnd } from "@/lib/channels/turn-end";
import {
  type CardPlace,
  carryOnMessage,
  sentByItself,
  UNSURE_CARRIED_ON,
} from "@/lib/copilot/carry-on";
import {
  ConversationProvider,
  type SendFailure,
  useConversation,
} from "@/lib/copilot/conversation";
import { forgetSession } from "@/lib/session-memory";
import type { TeamBotConsents } from "@/lib/team-bots";
import { networkOf } from "./network";
import { settleReactWork } from "./settle-react-work";

/**
 * 共享员工要用你自己的账号时的那张卡：一句话说清要什么，下面写清范围和在哪里撤销；允许以后对话自己接着往下做，
 * 「暂不」什么都不给、也不收走在别处给过的，随时能重新选；已经给过的不再问一遍；给所有共享员工的那一项收在
 * 「更多」里。
 */

const originalFetch = globalThis.fetch;
const sent: unknown[] = [];
let refuse = false;
/** 服务器上现在还有效的授权。 */
let standing: TeamBotConsents = { consents: [], everyBot: [] };
/** 服务器说那一轮还是最后一轮，他也没有收回这件事。 */
let last = true;

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
beforeEach(() => {
  sent.length = 0;
  refuse = false;
  last = true;
  standing = { consents: [], everyBot: [] };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        if (refuse)
          return Response.json(
            { error: "没能保存，请再试。" },
            { status: 500 },
          );
        sent.push({
          path: String(input),
          body: JSON.parse(String(init.body)),
        });
        return new Response(null, { status: 204 });
      }
      if (String(input).endsWith("/api/team-bots/consents"))
        return Response.json(standing);
      if (String(input).includes("/last-turn")) return Response.json({ last });
      return Response.json({ agent: { id: "bot-1", name: "报销助手" } });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  forgetSession();
  sessionStorage.clear();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

let calls = 0;
const here = (latest = true): CardPlace => ({
  toolCallId: `consent-${++calls}`,
  latest,
  settled: true,
});

/** The page watched the turn end as turns do, unless a test says otherwise. */
const ENDED: TurnEnd = { how: "well", threadId: "t-1", runId: "run-1" };

function draw(place?: CardPlace, turn: TurnEnd | null = ENDED) {
  const asked: string[] = [];
  let failed: ((how: SendFailure) => void) | undefined;
  const root = createRootRoute({ component: Outlet });
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <ConversationProvider
        ask={(text, heard) => {
          asked.push(text);
          failed = heard;
        }}
        channelId="c-1"
        turn={turn ?? undefined}
      >
        <TeamBotConsentCard
          botId="bot-1"
          message="written for the employee"
          place={place}
          serverId="gmail"
          title="Gmail"
        />
      </ConversationProvider>
    ),
  });
  const approvals = createRoute({
    getParentRoute: () => root,
    path: "/settings/approvals",
    component: () => <p>审批与安全页</p>,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([home, approvals]),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    asked,
    /** 刚才替他说的那一句没有回话。 */
    failed: (how: SendFailure) => act(() => failed?.(how)),
    router,
    /** 在别处给了或收回了授权以后，这一页重新读到。 */
    reread: (now: TeamBotConsents) => {
      standing = now;
      return queryClient.invalidateQueries();
    },
    user: userEvent.setup({ document }),
  };
}

test("says who wants what, how far it reaches and where it is taken back, not the sentence written for the employee", async () => {
  const view = draw(here());
  await view.findByText(/想用你自己的 Gmail 账号，做完刚才这一步。/);
  const text = view.container.textContent ?? "";
  expect(text).toContain("只用于 Gmail。删除和发送之前仍会先问你。");
  expect(text).toContain("随时可以在「审批与安全」里撤销。");
  expect(text).not.toContain("written for the employee");
  // The widest answer is not beside the others until somebody asks for more.
  expect(view.queryByRole("button", { name: /所有共享员工/ })).toBeNull();
  await view.user.click(view.getByRole("button", { name: "更多" }));
  expect(
    view.getByRole("button", { name: "对所有共享员工一直允许" }),
  ).toBeTruthy();
});

test("allowing it carries the task on, once, without the person asking again", async () => {
  const view = draw(here());
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  await waitFor(() =>
    expect(view.asked).toEqual([sentByItself(carryOnMessage("Gmail"))]),
  );
  expect(sent).toEqual([
    {
      path: "/api/team-bots/bot-1/consents",
      body: { serverId: "gmail", decision: "allow_once" },
    },
  ]);
  expect(view.container.textContent).toContain(
    "已允许这一次。员工接着做刚才的事。",
  );
});

test("after a turn this page did not watch end well, allowing it says no more for them than that", async () => {
  const view = draw(here(), null);
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  await view.user.click(await view.findByRole("button", { name: "继续" }));
  expect(sent).toHaveLength(1);
  expect(view.asked).toEqual([carryOnMessage("Gmail")]);
});

test("a card the conversation has moved on from, or one in a group, says how to go on instead", async () => {
  for (const place of [here(false), undefined]) {
    const view = draw(place);
    await view.user.click(
      await view.findByRole("button", { name: "对这位员工一直允许" }),
    );
    await view.findByText(/跟员工说一声，它就接着做。/);
    expect(view.asked).toEqual([]);
    cleanup();
  }
});

test("暂不 gives nothing, takes nothing back, tells the employee once to go on without it, and can be answered again", async () => {
  const view = draw(here());
  const skip = () =>
    view.findByRole("button", { name: "暂不使用你的 Gmail 账号" });
  await view.user.click(await skip());
  await view.findByText("先不用你的 Gmail 账号，没有给出任何权限。");
  expect(view.getByRole("region", { name: "暂不授权" })).toBeTruthy();
  expect(view.asked).toEqual([withoutAccountMessage("Gmail")]);
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  await view.user.click(await skip());
  expect(view.asked).toHaveLength(1);
  // 服务器上什么都没改：在别处给过的，不会因为这里点了「暂不」就没了。
  expect(sent).toEqual([]);

  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  refuse = true;
  await view.user.click(view.getByRole("button", { name: "允许一次" }));
  await view.findByRole("alert");
  expect(view.asked).toHaveLength(1);
  refuse = false;
  await view.user.click(view.getByRole("button", { name: "允许一次" }));
  await waitFor(() =>
    expect(view.asked).toEqual([
      withoutAccountMessage("Gmail"),
      sentByItself(carryOnMessage("Gmail")),
    ]),
  );
});

test("a word that never reached the server is said again when they press again; one that may have is not", async () => {
  const view = draw(here());
  const skip = async () =>
    view.user.click(
      await view.findByRole("button", { name: "暂不使用你的 Gmail 账号" }),
    );
  await skip();
  view.failed("unsent");
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  await skip();
  expect(view.asked).toEqual(Array(2).fill(withoutAccountMessage("Gmail")));
  view.failed("unknown");
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  await skip();
  expect(view.asked).toHaveLength(2);

  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  await view.user.click(view.getByRole("button", { name: "允许一次" }));
  await waitFor(() => expect(view.asked).toHaveLength(3));
  view.failed("unknown");
  expect(view.container.textContent).toContain(
    `已允许这一次。${UNSURE_CARRIED_ON}`,
  );
  expect(view.container.textContent).not.toContain("员工接着做刚才的事");
  expect(view.queryByRole("button", { name: "继续" })).toBeNull();
});

test("暂不 on an old card, or in a group, says nothing for the person", async () => {
  for (const place of [here(false), undefined]) {
    const view = draw(place);
    await view.user.click(await view.findByRole("button", { name: /^暂不/ }));
    await view.findByText("先不用你的 Gmail 账号，没有给出任何权限。");
    expect(view.asked).toEqual([]);
    expect(sent).toEqual([]);
    cleanup();
  }
});

test("what already stands is named and not asked for again; going on is the person's press", async () => {
  const cases: [TeamBotConsents, string][] = [
    [
      {
        consents: [{ botId: "bot-1", serverId: "gmail", decision: "always" }],
        everyBot: [],
      },
      "你已经允许这位员工一直用你的 Gmail 账号，不用再选。",
    ],
    [
      {
        consents: [{ botId: "bot-1", serverId: "gmail", decision: "once" }],
        everyBot: [],
      },
      "你已经允许这位员工用一次你的 Gmail 账号，还没用掉，不用再选。",
    ],
    [
      { consents: [], everyBot: ["gmail"] },
      "你已经允许所有共享员工一直用你的 Gmail 账号，不用再选。",
    ],
  ];
  for (const [given, words] of cases) {
    standing = given;
    const view = draw(here());
    await view.findByText(words);
    expect(view.getByRole("region", { name: "已经授权" })).toBeTruthy();
    expect(view.queryByRole("button", { name: /允许|暂不|更多/ })).toBeNull();
    expect(view.asked).toEqual([]);
    await view.user.click(view.getByRole("button", { name: "继续" }));
    expect(view.asked).toEqual([carryOnMessage("Gmail")]);
    expect(sent).toEqual([]);
    cleanup();
  }
});

test("what was given to another employee or for another app does not cover this one", async () => {
  standing = {
    consents: [
      { botId: "bot-2", serverId: "gmail", decision: "always" },
      { botId: "bot-1", serverId: "github", decision: "always" },
    ],
    everyBot: ["github"],
  };
  const view = draw(here());
  await view.findByRole("button", { name: "允许一次" });
  expect(view.getByRole("region", { name: "等你授权" })).toBeTruthy();
});

test("after 暂不, an answer given somewhere else does not send the employee on by itself", async () => {
  const view = draw(here());
  await view.user.click(await view.findByRole("button", { name: /^暂不/ }));
  expect(view.asked).toEqual([withoutAccountMessage("Gmail")]);
  await view.reread({ consents: [], everyBot: ["gmail"] });
  await view.findByText(/你已经允许所有共享员工/);
  expect(view.asked).toHaveLength(1);
  await view.user.click(view.getByRole("button", { name: "继续" }));
  expect(view.asked).toEqual([
    withoutAccountMessage("Gmail"),
    carryOnMessage("Gmail"),
  ]);
});

test("allowing it here failed, then 暂不: allowed elsewhere since, it is theirs to go on with, also when opened again", async () => {
  const place = here();
  const view = draw(place);
  refuse = true;
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  await view.findByRole("alert");
  await view.user.click(view.getByRole("button", { name: /^暂不/ }));
  const without = [withoutAccountMessage("Gmail")];
  expect(view.asked).toEqual(without);
  await view.reread({ consents: [], everyBot: ["gmail"] });
  await view.findByRole("button", { name: "继续" });
  await settleReactWork();
  expect(view.asked).toEqual(without);
  cleanup();
  const again = draw(place);
  await again.findByRole("button", { name: "继续" });
  await settleReactWork();
  expect(again.asked).toEqual([]);
});

test("nobody answered here: what is allowed on another card says it stands, and going on is theirs to press", async () => {
  const view = draw(here());
  await view.findByRole("button", { name: "允许一次" });
  await view.reread({ consents: [], everyBot: ["gmail"] });
  const go = await view.findByRole("button", { name: "继续" });
  await settleReactWork();
  expect(view.asked).toEqual([]);
  await view.user.click(go);
  expect(view.asked).toEqual([carryOnMessage("Gmail")]);
});

test("allowed here, and the employee paused or the task taken back meanwhile: the answer stands, the word is theirs", async () => {
  last = false;
  const view = draw(here());
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  const go = await view.findByRole("button", { name: "继续" });
  expect(view.container.textContent).toContain("已允许这一次。");
  expect(view.container.textContent).not.toContain("它就接着做");
  expect(view.asked).toEqual([]);
  expect(sent).toHaveLength(1);
  await view.user.click(go);
  expect(view.asked).toEqual([carryOnMessage("Gmail")]);
});

test("the way to where it is taken back keeps the way back to this conversation", async () => {
  const view = draw(here());
  await view.user.click(await view.findByRole("link", { name: "审批与安全" }));
  await view.findByText("审批与安全页");
  expect(view.router.state.location.hash).toBe("granted");
  expect(peekReturnPoint()).toEqual({ channelId: "c-1" });
});

test("a card that sends the person to a settings page leaves the way back to this conversation", () => {
  function Leaves() {
    const conversation = useConversation();
    return (
      <button onClick={conversation?.leave} type="button">
        去设置
      </button>
    );
  }
  const view = render(
    <ConversationProvider ask={() => {}} channelId="c-9">
      <Leaves />
    </ConversationProvider>,
  );
  expect(peekReturnPoint()).toBeNull();
  view.getByRole("button").click();
  expect(peekReturnPoint()).toEqual({ channelId: "c-9" });
});

test("allowing it here failed (without 暂不), then allowed elsewhere since: it is theirs to go on with", async () => {
  const view = draw(here());
  refuse = true;
  await view.user.click(await view.findByRole("button", { name: "允许一次" }));
  await view.findByRole("alert");
  await view.reread({ consents: [], everyBot: ["gmail"] });
  const go = await view.findByRole("button", { name: "继续" });
  await settleReactWork();
  expect(view.asked).toEqual([]);
  await view.user.click(go);
  expect(view.asked).toEqual([carryOnMessage("Gmail")]);
});

test("synchronous double-click on 允许一次 sends one request and still allows retry after failure", async () => {
  let posts = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") posts += 1;
      return previousFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  refuse = true;
  const view = draw(here());
  const allow = await view.findByRole("button", { name: "允许一次" });
  fireEvent.click(allow);
  fireEvent.click(allow);
  await view.findByRole("alert");
  expect(posts).toBe(1);

  refuse = false;
  fireEvent.click(allow);
  fireEvent.click(allow);
  await view.findByText(/已允许这一次/);
  expect(posts).toBe(2);
});

test("allowed with no network, it says so at once, and is not sent after 暂不 once there is one, in a card drawn again too", async () => {
  const network = networkOf(globalThis.fetch);
  globalThis.fetch = network.fetch;
  try {
    const view = draw(here());
    const allow = await view.findByRole("button", { name: "允许一次" });
    await network.goes();
    fireEvent.click(allow);
    expect((await view.findByRole("alert")).textContent).toBe(
      "没有连上服务器，什么都没有改。请看一下网络，再试一次。",
    );
    fireEvent.click(
      view.getByRole("button", { name: "暂不使用你的 Gmail 账号" }),
    );
    await view.findByText("先不用你的 Gmail 账号，没有给出任何权限。");
    await network.isBack();
    expect(network.posts).toEqual([]);
    expect(sent).toEqual([]);
  } finally {
    await network.restore();
  }
});

test("an answer that was kept, and only its receipt lost: the card says what stands", async () => {
  const reaches = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST") return reaches(input, init);
    standing = {
      consents: [{ botId: "bot-1", serverId: "gmail", decision: "always" }],
      everyBot: [],
    };
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const view = draw(here());
  await view.user.click(
    await view.findByRole("button", { name: "对这位员工一直允许" }),
  );
  await view.findByText(/你已经允许这位员工一直用你的 Gmail 账号，不用再选。/);
  expect(view.queryByRole("button", { name: /^暂不/ })).toBeNull();
  // Not by itself: this page does not know that the press was heard.
  expect(view.asked).toEqual([]);
});
