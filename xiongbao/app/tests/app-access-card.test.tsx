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
import {
  type ConnectPrompt,
  connectAppRefusal,
  SHOW_APP_ACCESS_TOOL,
} from "@xiongbao/shared/connect-prompt";
import { type ReactNode, useState } from "react";
import {
  AppAccessCard,
  AppAccessRequestCard,
  goWithoutMessage,
  readAppAccessCard,
} from "@/components/channels/app-access-card";
import { ServerToolLine } from "@/components/channels/chat-transcript";
import type { AppAccess } from "@/lib/app-access/queries";
import type { TurnEnd } from "@/lib/channels/turn-end";
import { ActiveBotProvider, useActiveBot } from "@/lib/copilot/active-bot";
import {
  carryOnMessage,
  sentByItself,
  UNSURE_CARRIED_ON,
} from "@/lib/copilot/carry-on";
import {
  ConversationProvider,
  type SendFailure,
} from "@/lib/copilot/conversation";
import { REFUSAL_MARKER } from "@/lib/plugins/tool-result";
import { forgetSession } from "@/lib/session-memory";
import { writeAppAccessRequestAnswer } from "../../shared/app-access-request";
import { appAccess } from "./app-access-fixture";
import { networkOf } from "./network";
import { settleReactWork } from "./settle-react-work";

/**
 * The card a conversation draws when a Bot could not use an app, for every way that happens: the
 * person has not connected, a Shared app has no team account, the vendor lost the account, and the
 * `show_app_access` tool a Bot calls for an app it holds nothing for (switched off, not granted).
 *
 * The card never draws what the refusal said: it asks the server what the app is for this person
 * on the Bot that refused, and draws that. The one exception is an account the vendor lost, which
 * the server cannot know about — drawn as Reconnect over a live `ready`, until a connection newer
 * than the refusal says it has been put back.
 *
 * 另有对话里的「申请访问」卡片：员工调用 `request_app_access` 后，对话记录把它的回答画成一张卡片，写明
 * 应用名和「已向管理员申请访问」或「已有待处理的申请」。申请人可以撤回自己还在等的申请；别人看这段对话时
 * （读不到这条申请）只看到卡片，没有撤回按钮。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
let status: "pending" | "cancelled" | "approved" | "dismissed" | null =
  "pending";
const sent: { path: string; method: string }[] = [];

beforeEach(() => {
  sent.length = 0;
  status = "pending";
  global.fetch = Object.assign(
    async (path: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(path);
      if (init?.method === "DELETE") {
        sent.push({ path: url, method: "DELETE" });
        status = "cancelled";
        return Response.json({ request: { status } });
      }
      if (url === "/api/plugins/access-requests/req-1") {
        if (status === null)
          return Response.json({ error: "没有这条申请。" }, { status: 404 });
        return Response.json({ request: { id: "req-1", status } });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  global.fetch = originalFetch;
});

const answer = (cardStatus: "created" | "existing") =>
  writeAppAccessRequestAnswer(
    {
      requestId: "req-1",
      appKey: "notion",
      title: "Notion",
      kind: "enable",
      status: cardStatus,
    },
    "已向管理员申请访问：请管理员上架「Notion」。",
  );

function draw(cardStatus: "created" | "existing" = "created") {
  const read = readAppAccessCard("request_app_access", answer(cardStatus));
  if (!read) throw new Error("not a card");
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AppAccessRequestCard {...read} />
    </QueryClientProvider>,
  );
}

test("only request_app_access answers with a card are read as one", () => {
  expect(readAppAccessCard("request_app_access", answer("created"))).not.toBe(
    null,
  );
  // 运行时把字符串编码成 JSON 带过来，也认得出。
  expect(
    readAppAccessCard("request_app_access", JSON.stringify(answer("created"))),
  ).not.toBeNull();
  expect(readAppAccessCard("other_tool", answer("created"))).toBeNull();
  expect(
    readAppAccessCard("request_app_access", "「Notion」已经可以使用了。"),
  ).toBeNull();
});

test("a new request names the app and says it was asked for, and the asker may withdraw it", async () => {
  const view = draw();
  expect(view.getByText("Notion")).toBeTruthy();
  expect(view.getByText("已向管理员申请访问")).toBeTruthy();
  fireEvent.click(await view.findByRole("button", { name: "撤回申请" }));
  await waitFor(() =>
    expect(sent).toEqual([
      { path: "/api/plugins/access-requests/req-1", method: "DELETE" },
    ]),
  );
  await view.findByText("申请已撤回");
  expect(view.queryByRole("button", { name: "撤回申请" })).toBeNull();
});

test("a repeated request says one is already waiting", async () => {
  const view = draw("existing");
  expect(view.getByText("已有待处理的申请")).toBeTruthy();
  await view.findByRole("button", { name: "撤回申请" });
});

test("an answered request says how it was answered, and offers nothing", async () => {
  status = "approved";
  const view = draw();
  await view.findByText("管理员已批准");
  expect(view.queryByRole("button", { name: "撤回申请" })).toBeNull();
});

test("somebody who cannot read the request sees the card without a withdraw button", async () => {
  status = null;
  const view = draw();
  expect(view.getByText("已向管理员申请访问")).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(view.queryByRole("button", { name: "撤回申请" })).toBeNull();
});

test("the transcript draws the tool's answer as the card, not as a tool line", async () => {
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServerToolLine
        args="{}"
        name="request_app_access"
        result={JSON.stringify(answer("created"))}
      />
    </QueryClientProvider>,
  );
  expect(view.getByText("Notion")).toBeTruthy();
  expect(view.getByText("已向管理员申请访问")).toBeTruthy();
  // 给模型看的那句话不出现在卡片上。
  expect(view.queryByText(/请管理员上架/)).toBeNull();
  await view.findByRole("button", { name: "撤回申请" });
});

test("an approved listing says the Bot's owner still installs it before it can be used", async () => {
  status = "approved";
  const view = draw();
  await view.findByText("管理员已批准");
  expect(
    view.getByText("应用已上架，员工的主人在装配页安装后即可使用。"),
  ).toBeTruthy();
});
/** Answers the live read with `live`, and records which Bot and app it was asked about. */
function serving(live: AppAccess | null) {
  const asked: string[] = [];
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/apps/"))
      return live
        ? Response.json({ app: live })
        : Response.json({ error: "nope" }, { status: 500 });
    if (url.includes("/api/plugins/connections"))
      return Response.json({ connections: [], redirectUri: null });
    return Response.json({});
  }) as unknown as typeof fetch;
  return asked;
}

function mount(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <>{children}</>,
  });
  const settings = createRoute({
    getParentRoute: () => root,
    path: "/settings/connections/apps/$key",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return Object.assign(view, { client });
}

const prompt = (overrides: Partial<ConnectPrompt> = {}): ConnectPrompt => ({
  serverId: "composio-gmail",
  title: "Gmail",
  message:
    "You have not connected your Gmail account. Connect it and ask again.",
  agentId: "expenses",
  ...overrides,
});

const card = (view: ReturnType<typeof mount>) =>
  waitFor(() => {
    const found = view.container.querySelector("[data-app-access]");
    if (!found?.getAttribute("data-state")) throw new Error("not drawn yet");
    return found as HTMLElement;
  });

test("asks about the app on the Bot that refused, not on another", async () => {
  const asked = serving(appAccess({ state: "not_connected" }));
  mount(<AppAccessCard prompt={prompt()} />);
  await waitFor(() =>
    expect(asked).toContain(
      "/api/plugins/for/expenses/apps/composio-gmail?view=owner",
    ),
  );
});

test("not connected: names the app and offers Connect", async () => {
  serving(appAccess({ state: "not_connected" }));
  const view = mount(<AppAccessCard prompt={prompt()} />);
  const drawn = await card(view);
  expect(drawn.textContent).toContain("Gmail");
  expect(drawn.textContent).toContain("你还没连接自己的 Gmail 账号。");
  expect(view.getByRole("button", { name: "连接 Gmail" })).toBeTruthy();
});

test("what the person can allow says how far it reaches, for how long and where it is taken back; what only an administrator can do does not", async () => {
  serving(appAccess({ state: "owner_grantable", account: "personal" }));
  const view = mount(<AppAccessCard prompt={prompt()} />);
  const drawn = await card(view);
  expect(drawn.textContent).toContain("只能读取，不能改动或发送。");
  expect(drawn.textContent).toContain("一直有效，随时可以在员工的");
  expect(view.getByRole("button", { name: "暂不使用 Gmail" })).toBeTruthy();
  cleanup();
  serving(appAccess({ state: "not_granted" }));
  const admin = mount(<AppAccessCard prompt={prompt()} />);
  expect((await card(admin)).textContent).not.toContain("一直有效");
  expect(admin.queryByRole("button", { name: /^暂不/ })).toBeNull();
});

test("connected since the refusal: says so and offers nothing stale", async () => {
  serving(appAccess({ state: "ready" }));
  const view = mount(<AppAccessCard prompt={prompt()} />);
  const drawn = await card(view);
  expect(drawn.textContent).toContain(
    "Gmail 现在可以用了。再说一次，员工就能用它。",
  );
  expect(view.queryByRole("button")).toBeNull();
});

test("an account the vendor lost: Reconnect, though the server still reads ready", async () => {
  serving(
    appAccess({ state: "ready", connectedAt: "2026-10-01T00:00:00.000Z" }),
  );
  const view = mount(
    <AppAccessCard
      prompt={prompt({ reason: "reconnect", at: "2026-10-20T12:00:00.000Z" })}
    />,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("reconnect");
  expect(drawn.textContent).toContain("你的 Gmail 连接需要重新连接。");
  expect(
    (await view.findByText("重新连接")).closest("a")?.getAttribute("href"),
  ).toBe("/settings/connections/apps/composio-gmail");
});

test("an account lost and then connected again: the newer connection wins", async () => {
  serving(
    appAccess({ state: "ready", connectedAt: "2026-10-20T12:05:00.000Z" }),
  );
  const view = mount(
    <AppAccessCard
      prompt={prompt({ reason: "reconnect", at: "2026-10-20T12:00:00.000Z" })}
    />,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("ready");
  expect(view.queryByText("重新连接")).toBeNull();
});

test("a team account the vendor lost: says an admin has to reconnect it, with nothing to press", async () => {
  serving(appAccess({ state: "ready", account: "shared" }));
  const view = mount(<AppAccessCard prompt={prompt({ reason: "shared" })} />);
  const drawn = await card(view);
  expect(drawn.textContent).toContain(
    "组织的 Gmail 账号需要重新连接，只有管理员能重新连接。",
  );
  expect(view.queryByRole("button")).toBeNull();
});

test.each([
  ["disabled", "enable", /Gmail 还没开启/],
  ["not_granted", "grant", /这位员工还没有 Gmail/],
] as const)(
  "the Bot asked about an app that is %s: Request access",
  async (state, kind, sentence) => {
    serving(appAccess({ state, requestKind: kind, granted: false }));
    const view = mount(
      <AppAccessCard prompt={prompt({ reason: "access", message: "" })} />,
    );
    const drawn = await card(view);
    expect(drawn.textContent).toMatch(sentence);
    expect(view.getByRole("button", { name: "申请使用 Gmail" })).toBeTruthy();
  },
);

test("asked about an app that is ready, it says so without claiming it was just connected", async () => {
  serving(appAccess());
  const view = mount(<AppAccessCard prompt={prompt({ reason: "access" })} />);
  const drawn = await card(view);
  expect(drawn.textContent).toContain("可以用了。");
});

test("an account lost on somebody else's Team Bot that runs on its owner's: only the owner can reconnect it", async () => {
  serving(
    appAccess({
      state: "ready",
      accountHolder: "owner",
      connectedAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const view = mount(
    <AppAccessCard
      prompt={prompt({ reason: "reconnect", at: "2026-10-20T12:00:00.000Z" })}
    />,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("reconnect");
  expect(drawn.textContent).toContain(
    "这位员工用的是它主人的 Gmail 账号，需要重新连接。只有员工的主人能重新连接。",
  );
  expect(view.queryByRole("button")).toBeNull();
  expect(view.queryByRole("link")).toBeNull();
});

/** Declares a Bot the way a channel does, around whatever it is given. */
function Declaring({
  botId,
  children,
}: {
  botId: string;
  children: ReactNode;
}) {
  useActiveBot(botId);
  return <>{children}</>;
}

test("an older refusal that names no Bot asks about the Bot the surface declared", async () => {
  const asked = serving(appAccess({ state: "not_connected" }));
  const view = mount(
    <ActiveBotProvider>
      <Declaring botId="travel">
        <AppAccessCard prompt={prompt({ agentId: undefined })} />
      </Declaring>
    </ActiveBotProvider>,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("not_connected");
  expect(asked).toContain(
    "/api/plugins/for/travel/apps/composio-gmail?view=owner",
  );
});

test("with no Bot to ask about at all, it is the Connect card it always was", async () => {
  const asked = serving(null);
  const view = mount(<AppAccessCard prompt={prompt({ agentId: undefined })} />);
  expect(await view.findByText("连接 Gmail")).toBeTruthy();
  expect(asked.some((url) => url.includes("/apps/"))).toBe(false);
});

test("a live read that fails falls back to the Connect card for a connect refusal", async () => {
  serving(null);
  const view = mount(<AppAccessCard prompt={prompt()} />);
  expect(await view.findByText("连接 Gmail")).toBeTruthy();
});

test("a live read that fails says so in the person's words, never the model's", async () => {
  serving(null);
  const view = mount(
    <AppAccessCard
      prompt={prompt({
        reason: "access",
        message:
          "Gmail is switched off. Do not browse to its website or ask them to sign in there.",
      })}
    />,
  );
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toBe("没能读到 Gmail 的状态，请稍后再试。");
  expect(view.container.textContent).not.toContain("Do not browse");
});

/*
 * THROUGH THE TRANSCRIPT'S OWN LINE. The card is drawn from a server tool's answer — a refusal, or
 * the `show_app_access` result — by `ServerToolLine`, and only those two are read for a marker.
 * That it is drawn rather than folded into "Used N tools" is `tool-activity.test.tsx`'s.
 */
test("the transcript draws a refusal's card", async () => {
  serving(appAccess({ state: "not_connected" }));
  const view = mount(
    <ServerToolLine
      name="mcp__composio-gmail__GMAIL_FETCH_EMAILS"
      result={`${REFUSAL_MARKER} ${connectAppRefusal(prompt())}`}
    />,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("not_connected");
});

test("the transcript draws show_app_access's card from its ordinary answer", async () => {
  serving(
    appAccess({ state: "disabled", requestKind: "enable", granted: false }),
  );
  const view = mount(
    <ServerToolLine
      name={SHOW_APP_ACCESS_TOOL}
      result={connectAppRefusal(
        prompt({
          reason: "access",
          message: "Gmail is switched off on this deployment.",
        }),
      )}
    />,
  );
  const drawn = await card(view);
  expect(drawn.getAttribute("data-state")).toBe("disabled");
});

test("an ordinary tool's answer is never read for a card, whatever it starts with", async () => {
  serving(appAccess({ state: "not_connected" }));
  const view = mount(
    <ServerToolLine name="run_command" result={connectAppRefusal(prompt())} />,
  );
  await settleReactWork();
  expect(view.container.querySelector("[data-app-access]")).toBeNull();
});

test("show_app_access is named for the person while it runs, not by its identifier", () => {
  const view = mount(<ServerToolLine name={SHOW_APP_ACCESS_TOOL} />);
  return waitFor(() => {
    expect(view.getByText("正在查看应用权限")).toBeTruthy();
    expect(view.container.textContent).not.toContain(SHOW_APP_ACCESS_TOOL);
  });
});

test("show_app_access about an app nobody can name draws the line, never its words to the model", async () => {
  const view = mount(
    <ServerToolLine
      name={SHOW_APP_ACCESS_TOOL}
      result="This deployment has no app called Gmial, so there is nothing to show. Say so plainly; do not browse to it instead."
    />,
  );
  expect(await view.findByText("查看了应用权限")).toBeTruthy();
  expect(view.container.textContent).not.toContain("Say so plainly");
  // Nothing behind a disclosure either: the line is not expandable.
  expect(view.container.querySelector("details")).toBeNull();
});

/*
 * CARRYING ON. Once the app is ready because of what the person pressed on the card, the conversation
 * goes on by itself — one message, as the person, through the conversation's `ask` — but only from the
 * card that is still the latest thing, and only once. Made ready by anybody else, it offers Continue.
 */
describe("carrying the task on once the app is ready", () => {
  let calls = 0;
  const nextId = () => {
    calls += 1;
    return `call_${calls}_${Math.random().toString(36).slice(2)}`;
  };

  /** Answers the live read with whatever `state.live` is now, so a test can change it. */
  function servingNow(state: {
    live: AppAccess;
    /** What the server says of the turn the card asks about; the last one of its conversation. */
    last?: (url: string) => Response | Promise<Response>;
  }) {
    global.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/last-turn"))
        return state.last?.(url) ?? Response.json({ last: true });
      if (url.includes("/apps/")) return Response.json({ app: state.live });
      if (url.includes("/api/plugins/connections"))
        return Response.json({ connections: [], redirectUri: null });
      return Response.json({});
    }) as unknown as typeof fetch;
  }

  /** The page watched the turn end as turns do, unless a test says otherwise. */
  const ENDED: TurnEnd = { how: "well", threadId: "t-1", runId: "run-1" };

  function inConversation(
    children: ReactNode,
    turn: TurnEnd | null = ENDED,
  ): ReturnType<typeof mount> & {
    asked: string[];
    /** What was just said for them got no answer. */
    failed: (how: SendFailure) => void;
  } {
    const asked: string[] = [];
    let failed: ((how: SendFailure) => void) | undefined;
    const view = mount(
      <ConversationProvider
        ask={(text, heard) => {
          asked.push(text);
          failed = heard;
        }}
        turn={turn ?? undefined}
      >
        {children}
      </ConversationProvider>,
    );
    return Object.assign(view, {
      asked,
      failed: (how: SendFailure) => act(() => failed?.(how)),
    });
  }

  /** Presses Connect on the card, in a browser that has no other tab to show. */
  const pressConnect = async (view: ReturnType<typeof mount>) =>
    fireEvent.click(await view.findByRole("button", { name: "连接 Gmail" }));
  const originalOpen = globalThis.window?.open;
  beforeEach(() => {
    window.open = (() => null) as typeof window.open;
  });
  afterEach(() => {
    window.open = originalOpen;
  });

  test("connected from the card, it carries on once the app is ready, once, and says it was not typed", async () => {
    const state = { live: appAccess({ state: "not_connected" }) };
    servingNow(state);
    const place = { toolCallId: nextId(), latest: true, settled: true };
    const view = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    expect((await card(view)).getAttribute("data-state")).toBe("not_connected");
    await pressConnect(view);
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    await waitFor(() =>
      expect(view.asked).toEqual([sentByItself(carryOnMessage("Gmail"))]),
    );
    expect((await card(view)).textContent).toContain("Gmail 现在可以用了。");
    expect(view.container.textContent).not.toContain("再说一次");
    // Read again and drawn again: still the one message.
    await act(() => view.client.invalidateQueries());
    await settleReactWork();
    expect(view.asked).toHaveLength(1);
    expect(view.queryByRole("button", { name: "继续" })).toBeNull();
    // The line broke: it may have been heard, so it says so rather than offer to say it again.
    view.failed("unknown");
    expect((await card(view)).textContent).toContain(
      `Gmail 现在可以用了。${UNSURE_CARRIED_ON}`,
    );
    expect(view.queryByRole("button", { name: "继续" })).toBeNull();
  });

  test("nobody pressed: an app somebody else makes ready is offered, whatever they asked an administrator for", async () => {
    const request = { id: "req-9", status: "pending" as const, mine: true };
    for (const before of [
      appAccess({ state: "not_connected" }),
      // Asked for here and withdrawn again; then the administrator switches it on all the same.
      appAccess({
        state: "disabled",
        requestKind: "enable",
        request: request as never,
      }),
    ]) {
      const state = { live: before };
      servingNow(state);
      const view = inConversation(
        <AppAccessCard
          place={{ toolCallId: nextId(), latest: true, settled: true }}
          prompt={prompt()}
        />,
      );
      await card(view);
      if (before.request) {
        const withdraw = await view.findByRole("button", { name: /撤回/ });
        fireEvent.click(withdraw);
        state.live = { ...before, request: null };
        await act(() => view.client.invalidateQueries());
        fireEvent.click(await view.findByRole("button", { name: /申请/ }));
        await settleReactWork();
      }
      state.live = appAccess({ state: "ready" });
      await act(() => view.client.invalidateQueries());
      const go = await view.findByRole("button", { name: "继续" });
      await settleReactWork();
      expect(view.asked).toEqual([]);
      fireEvent.click(go);
      expect(view.asked).toEqual([carryOnMessage("Gmail")]);
      cleanup();
    }
  });

  test("while the server is asked the card does not say to ask again", async () => {
    let reply = (_response: Response) => {};
    const state = {
      live: appAccess({ state: "not_connected" }),
      last: () =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        }),
    };
    servingNow(state);
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true, settled: true }}
        prompt={prompt()}
      />,
    );
    await pressConnect(view);
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    await view.findByText("Gmail 现在可以用了。");
    expect(view.asked).toEqual([]);
    await act(async () => reply(Response.json({ last: true })));
    await waitFor(() => expect(view.asked).toHaveLength(1));
  });

  test("a turn this page did not watch end well, or with a no in it, is theirs to go on with, also after pressing Connect on the card", async () => {
    for (const [turn, settled] of [
      [null, true],
      [ENDED, false],
    ] as [TurnEnd | null, boolean][])
      for (const acted of [false, true]) {
        const state = { live: appAccess({ state: "not_connected" }) };
        servingNow(state);
        const place = { toolCallId: nextId(), latest: true, settled };
        const view = inConversation(
          <AppAccessCard place={place} prompt={prompt()} />,
          turn,
        );
        const connect = await view.findByRole("button", { name: "连接 Gmail" });
        if (acted) fireEvent.click(connect);
        state.live = appAccess({ state: "ready" });
        await act(() => view.client.invalidateQueries());
        await view.findByRole("button", { name: "继续" });
        expect(view.asked).toEqual([]);
        cleanup();
      }
  });

  test("asks the server first whether the turn is still the last one: anything but yes leaves it to them", async () => {
    const asked: string[] = [];
    const answers: [string, () => Response | Promise<Response>, boolean][] = [
      ["still the last", () => Response.json({ last: true }), true],
      [
        "another has run, or they took it back",
        () => Response.json({ last: false }),
        false,
      ],
      ["no such page", () => Response.json({}, { status: 404 }), false],
      ["not an answer", () => new Response("<html>"), false],
      [
        "not reached",
        () => Promise.reject(new TypeError("Failed to fetch")),
        false,
      ],
    ];
    for (const [answer, last, speaks] of answers) {
      const state = {
        live: appAccess({ state: "not_connected" }),
        last: (url: string) => {
          asked.push(url);
          return last();
        },
      };
      servingNow(state);
      const place = { toolCallId: nextId(), latest: true, settled: true };
      const view = inConversation(
        <AppAccessCard place={place} prompt={prompt()} />,
      );
      await pressConnect(view);
      state.live = appAccess({ state: "ready" });
      await act(() => view.client.invalidateQueries());
      if (speaks)
        await waitFor(() =>
          expect(view.asked).toEqual([sentByItself(carryOnMessage("Gmail"))]),
        );
      else {
        const go = await view.findByRole("button", { name: "继续" });
        expect([answer, view.asked]).toEqual([answer, []]);
        // Their own press is not asked about.
        fireEvent.click(go);
        expect(view.asked).toEqual([carryOnMessage("Gmail")]);
      }
      cleanup();
    }
    expect(asked).toEqual(
      answers.map(() => "/api/threads/t-1/last-turn?runId=run-1"),
    );
  });

  test("something that takes the turn's good end away while the server is asked is heard", async () => {
    let reply = (_response: Response) => {};
    const state = {
      live: appAccess({ state: "not_connected" }),
      last: () =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        }),
    };
    servingNow(state);
    const place = { toolCallId: nextId(), latest: true, settled: true };
    let stop = () => {};
    const asked: string[] = [];
    function Conversation() {
      const [turn, setTurn] = useState<TurnEnd | undefined>(ENDED);
      stop = () => setTurn(undefined);
      return (
        <ConversationProvider ask={(text) => asked.push(text)} turn={turn}>
          <AppAccessCard place={place} prompt={prompt()} />
        </ConversationProvider>
      );
    }
    const view = mount(<Conversation />);
    await pressConnect(view);
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    await settleReactWork();
    expect(asked).toEqual([]);
    act(() => stop());
    await act(async () => reply(Response.json({ last: true })));
    await view.findByRole("button", { name: "继续" });
    expect(asked).toEqual([]);
  });

  test("pressed before this sign-in, it waits for the person", async () => {
    const state = { live: appAccess({ state: "not_connected" }) };
    servingNow(state);
    const place = { toolCallId: nextId(), latest: true, settled: true };
    const before = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    await pressConnect(before);
    cleanup();
    // Disabled and restored, or simply signed in again: what was pressed before does not count.
    forgetSession();
    const view = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    await view.findByRole("button", { name: "连接 Gmail" });
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    expect(await view.findByRole("button", { name: "继续" })).toBeTruthy();
    expect(view.asked).toEqual([]);
  });

  test("暂不 gives nothing, lets the task go on without the app, and can be taken back on the same card", async () => {
    servingNow({ live: appAccess({ state: "not_connected" }) });
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true }}
        prompt={prompt()}
      />,
    );
    fireEvent.click(
      await view.findByRole("button", { name: "暂不使用 Gmail" }),
    );
    expect(view.asked).toEqual([goWithoutMessage("Gmail")]);
    expect((await card(view)).textContent).toContain("先不用 Gmail。");
    expect(view.queryByRole("button", { name: "连接 Gmail" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "重新选择" }));
    expect(view.getByRole("button", { name: "连接 Gmail" })).toBeTruthy();
    // Looking again says nothing for the person.
    expect(view.asked).toHaveLength(1);
  });

  for (const [what, live, press] of [
    ["an owner's", { state: "owner_grantable" }, "让这位员工使用 Gmail"],
    ["a sign-in's", { state: "not_connected" }, "连接 Gmail"],
  ] as const)
    test(`${what} press with no network says so at once, and is not sent after 暂不 once there is one`, async () => {
      servingNow({ live: appAccess(live) });
      const network = networkOf(global.fetch);
      global.fetch = network.fetch;
      try {
        const view = inConversation(
          <AppAccessCard
            place={{ toolCallId: nextId(), latest: true }}
            prompt={prompt()}
          />,
        );
        const allow = await view.findByRole("button", { name: press });
        await network.goes();
        fireEvent.click(allow);
        expect((await view.findByRole("alert")).textContent).toBe(
          "没有连上服务器，什么都没有改。请看一下网络，再试一次。",
        );
        fireEvent.click(view.getByRole("button", { name: "暂不使用 Gmail" }));
        await view.findByText("先不用 Gmail。");
        await network.isBack();
        expect(network.posts).toEqual([]);
      } finally {
        await network.restore();
      }
    });

  test("while what they allowed is on its way, 暂不 waits for what comes of it", async () => {
    const state = { live: appAccess({ state: "owner_grantable" }) };
    servingNow(state);
    const reads = global.fetch;
    const given = Promise.withResolvers<Response>();
    global.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? given.promise
        : reads(input, init)) as unknown as typeof fetch;
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true }}
        prompt={prompt()}
      />,
    );
    fireEvent.click(
      await view.findByRole("button", { name: "让这位员工使用 Gmail" }),
    );
    await view.findByRole("button", { name: "正在允许…" });
    const skip = view.getByRole("button", { name: "暂不使用 Gmail" });
    await waitFor(() => expect(skip).toHaveProperty("disabled", true));
    fireEvent.click(skip);
    expect(view.asked).toEqual([]);
    given.resolve(Response.json({ error: "没能交给它。" }, { status: 500 }));
    await view.findByRole("alert");
    await waitFor(() => expect(skip).toHaveProperty("disabled", false));
    fireEvent.click(skip);
    expect(view.asked).toEqual([goWithoutMessage("Gmail")]);
    // 连点两下「重新选择」，第二下落不到最右边的「允许」上：它在这一行的最左边。
    const again = view.getByRole("button", { name: "重新选择" });
    expect(again.previousElementSibling).toBeNull();
    expect(again.parentElement?.className).not.toContain("justify-end");
  });

  test("暂不 after 重新选择 sends again only when definitely unsent, never when already sent or unknown", async () => {
    servingNow({ live: appAccess({ state: "not_connected" }) });
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true }}
        prompt={prompt()}
      />,
    );
    const skip = () => view.findByRole("button", { name: "暂不使用 Gmail" });
    fireEvent.click(await skip());
    expect(view.asked).toEqual([goWithoutMessage("Gmail")]);
    view.failed("unsent");
    fireEvent.click(await view.findByRole("button", { name: "重新选择" }));
    fireEvent.click(await skip());
    expect(view.asked).toEqual(Array(2).fill(goWithoutMessage("Gmail")));
    view.failed("unknown");
    fireEvent.click(await view.findByRole("button", { name: "重新选择" }));
    fireEvent.click(await skip());
    expect(view.asked).toHaveLength(2);
    // Synchronous double-click on a fresh card sends only once too.
    cleanup();
    const fresh = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true }}
        prompt={prompt()}
      />,
    );
    const button = await fresh.findByRole("button", { name: "暂不使用 Gmail" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(fresh.asked).toEqual([goWithoutMessage("Gmail")]);
  });

  test("after 暂不 an app that becomes ready elsewhere is theirs to go on with, also when their word never went out", async () => {
    const state = { live: appAccess({ state: "not_connected" }) };
    servingNow(state);
    const toolCallId = nextId();
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId, latest: true, settled: true }}
        prompt={prompt()}
      />,
    );
    await pressConnect(view);
    fireEvent.click(
      await view.findByRole("button", { name: "暂不使用 Gmail" }),
    );
    expect(view.asked).toEqual([goWithoutMessage("Gmail")]);
    // The card is still the latest thing: what was said for them did not get through.
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    fireEvent.click(await view.findByRole("button", { name: "继续" }));
    expect(view.asked).toEqual([
      goWithoutMessage("Gmail"),
      carryOnMessage("Gmail"),
    ]);
  });

  test("暂不 pressed while the Bot is still talking counts: each redraw of its turn takes nothing back", async () => {
    const state = { live: appAccess({ state: "not_connected" }) };
    servingNow(state);
    const toolCallId = nextId();
    let over = () => {};
    function Talking() {
      const [ended, setEnded] = useState(false);
      over = () => setEnded(true);
      return (
        <AppAccessCard
          place={{ toolCallId, latest: ended, settled: true }}
          prompt={prompt()}
        />
      );
    }
    const view = inConversation(<Talking />);
    await pressConnect(view);
    fireEvent.click(
      await view.findByRole("button", { name: "暂不使用 Gmail" }),
    );
    expect(view.asked).toEqual([]);
    act(() => over());
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    await view.findByRole("button", { name: "继续" });
    expect(view.asked).toEqual([]);
  });

  test("a card the conversation has moved on from only says the app is ready", async () => {
    const state = { live: appAccess({ state: "not_connected" }) };
    servingNow(state);
    const view = inConversation(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: false }}
        prompt={prompt()}
      />,
    );
    await card(view);
    state.live = appAccess({ state: "ready" });
    await act(() => view.client.invalidateQueries());
    await waitFor(async () =>
      expect((await card(view)).getAttribute("data-state")).toBe("ready"),
    );
    await settleReactWork();
    expect(view.asked).toEqual([]);
    expect((await card(view)).textContent).toContain(
      "Gmail 现在可以用了。再说一次，员工就能用它。",
    );
  });

  test("a card drawn already ready offers Continue, which carries on once", async () => {
    servingNow({ live: appAccess({ state: "ready" }) });
    const place = { toolCallId: nextId(), latest: true };
    const view = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    fireEvent.click(await view.findByRole("button", { name: "继续" }));
    expect(view.asked).toEqual([carryOnMessage("Gmail")]);
    await waitFor(() =>
      expect(view.queryByRole("button", { name: "继续" })).toBeNull(),
    );
    cleanup();
    // The same card drawn again, here or in another tab, has nothing left to offer.
    const again = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    expect((await card(again)).textContent).toContain("Gmail 现在可以用了。");
    expect(again.queryByRole("button", { name: "继续" })).toBeNull();
    expect(again.asked).toEqual([]);
  });

  test("carriedHere suppresses re-offering within a session when storage is cleared, and resets on sign-out for the next account", async () => {
    servingNow({ live: appAccess({ state: "ready" }) });
    const place = { toolCallId: nextId(), latest: true };
    const first = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    fireEvent.click(await first.findByRole("button", { name: "继续" }));
    expect(first.asked).toEqual([carryOnMessage("Gmail")]);
    await waitFor(() =>
      expect(first.queryByRole("button", { name: "继续" })).toBeNull(),
    );
    cleanup();

    // Same session with storage cleared/unavailable: still suppressed in memory.
    localStorage.clear();
    const sameSession = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    expect((await card(sameSession)).textContent).toContain(
      "Gmail 现在可以用了。",
    );
    expect(sameSession.queryByRole("button", { name: "继续" })).toBeNull();
    expect(sameSession.asked).toEqual([]);
    cleanup();

    // After sign-out with storage cleared, the next account reusing the same synthetic toolCallId sees Continue.
    localStorage.clear();
    forgetSession();
    const nextSession = inConversation(
      <AppAccessCard place={place} prompt={prompt()} />,
    );
    expect(
      await nextSession.findByRole("button", { name: "继续" }),
    ).toBeTruthy();
    expect(nextSession.asked).toEqual([]);
  });

  test.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])(
    "show_app_access drawn ready offers Continue only if the app was blocked when asked (blocked: %p)",
    async (blocked, offered) => {
      servingNow({ live: appAccess({ state: "ready" }) });
      const view = inConversation(
        <AppAccessCard
          place={{ toolCallId: nextId(), latest: true }}
          prompt={prompt({
            reason: "access",
            ...(blocked === undefined ? {} : { blocked }),
          })}
        />,
      );
      await card(view);
      await settleReactWork();
      expect(view.queryByRole("button", { name: "继续" }) !== null).toBe(
        offered,
      );
      expect(view.asked).toEqual([]);
    },
  );

  test("with no conversation around it, the card only says the app is ready", async () => {
    servingNow({ live: appAccess({ state: "ready" }) });
    const view = mount(
      <AppAccessCard
        place={{ toolCallId: nextId(), latest: true }}
        prompt={prompt()}
      />,
    );
    expect((await card(view)).textContent).toContain(
      "再说一次，员工就能用它。",
    );
    expect(view.queryByRole("button", { name: "继续" })).toBeNull();
  });
});
