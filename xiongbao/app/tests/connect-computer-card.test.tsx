import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@ag-ui/core";
import { CopilotKitProvider as ChatRuntimeProvider } from "@copilotkit/react-core/v2";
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
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_STOP,
  DECLINED_BY_PERSON,
  NOT_RUN_WHILE_WAITING,
} from "@xiongbao/shared/approval-outcomes";
import {
  COMPUTER_ALREADY_CONNECTED,
  DEVICE_CLIENT_CONNECT_PATH,
  OFFER_CONNECT_COMPUTER_TOOL,
} from "@xiongbao/shared/connect-computer";
import {
  ChatTranscript,
  ServerToolLine,
} from "@/components/channels/chat-transcript";
import {
  COMPUTER_READY_MESSAGE,
  WITHOUT_COMPUTER_MESSAGE,
} from "@/components/channels/connect-computer-card";
import { dropRepeatedAppCards } from "@/components/channels/tool-activity";
import type { TurnEnd } from "@/lib/channels/turn-end";
import { type CardPlace, sentByItself } from "@/lib/copilot/carry-on";
import {
  ConversationProvider,
  type SendFailure,
} from "@/lib/copilot/conversation";
import { deploymentKeys } from "@/lib/deployment/queries";
import {
  sayOnCard as postSayOnCard,
  saidOnCards,
} from "@/lib/devices/mutations";
import { deviceKeys, type RegisteredDevice } from "@/lib/devices/queries";
import { askToConnectThisComputer } from "@/lib/devices/this-computer";
import { forgetSession } from "@/lib/session-memory";
import { sidebarKeys } from "@/lib/threads/sidebar";
import { settleReactWork } from "./settle-react-work";

/**
 * 任务要用到自己的电脑时，对话里问一次要不要连接：说清用途、多久、在哪里撤销；可以先不连；连上以后自己接着做。
 * 在设备端的窗口里不用离开对话，也不出现配对码；在普通浏览器里去「电脑与设备」。
 */

const originalFetch = globalThis.fetch;
let originalOpen: typeof window.open;
let devices: Partial<RegisteredDevice>[] = [];
/** 套餐能连几台；没有就是不限。 */
let seats: number | undefined;
let requests: string[] = [];
let opened: string[] = [];
/** 服务器对「用这一台」怎么答；没有就是答应。 */
let refuseUse: string | undefined;
/** 「用这一台」要等多久才有答案。 */
let useAnswers: Promise<void> | undefined;
/** 这个地址一直不回话，要到页面自己不等了为止。 */
let silent: string | undefined;
/** 服务器对没人按、或者没说「再说一次」的「用这一台」怎么答：在另一个窗口里接着做过了，或者该由他说。 */
let notHere: "gone" | "theirs" | undefined;
/** 「用这一台」带了什么去问。 */
let told: unknown[] = [];
/** 设备模式里这段对话用的是哪一台、几步在等哪一台；没有就是旧服务器，没有这个接口。 */
let conversationUses:
  | { uses: string | null; waiting: Record<string, number> }
  | undefined;
/** 问这段对话用哪一台的先不回话，等到放行。 */
let usesHeld: Promise<void> | undefined;
/** 他在卡片上选了什么，告诉过服务器的。 */
let saidOnCard: unknown[] = [];
/** 说选了什么的那一次先不回话，等到放行。 */
let cardsHeld: Promise<void> | undefined;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalOpen = window.open;
});
beforeEach(() => {
  devices = [];
  seats = undefined;
  requests = [];
  opened = [];
  refuseUse = undefined;
  useAnswers = undefined;
  silent = undefined;
  notHere = undefined;
  told = [];
  conversationUses = undefined;
  usesHeld = undefined;
  saidOnCard = [];
  cardsHeld = undefined;
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input instanceof Request ? input.url : input);
      if (init?.method) requests.push(`${init.method} ${path}`);
      if (silent && path.endsWith(silent))
        return new Promise<Response>((_, fail) => {
          init?.signal?.addEventListener("abort", () =>
            fail(init.signal?.reason),
          );
        });
      if (path.endsWith("/api/quota"))
        return Response.json({
          plan: { id: "free", name: "Free" },
          limits: seats === undefined ? null : { devices: seats },
        });
      if (path.endsWith("/api/approvals"))
        return Response.json({
          enabled: false,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [],
        });
      if (path.includes("/api/devices/conversations/")) {
        await usesHeld;
        return conversationUses
          ? Response.json(conversationUses)
          : Response.json({ error: "Not found" }, { status: 404 });
      }
      if (init?.method === "DELETE") {
        devices = devices.filter((device) => !path.endsWith(`/${device.id}`));
        return Response.json({ ok: true });
      }
      if (init?.method === "POST" && path.endsWith("/use")) {
        const said = init.body ? JSON.parse(String(init.body)) : null;
        told.push(said);
        await useAnswers;
        // 同一次连接只自己接着做一回：说过「再说一次」的也得是他按的。
        if (notHere && said?.again && said.byItself)
          return Response.json({ not: "theirs" });
        if (notHere && !said?.again) return Response.json({ not: notHere });
        return refuseUse
          ? Response.json({ error: refuseUse }, { status: 409 })
          : new Response(null, { status: 204 });
      }
      if (init?.method === "POST" && path.endsWith("/api/devices/cards")) {
        saidOnCard.push(JSON.parse(String(init.body)));
        await cardsHeld;
        return new Response(null, { status: 204 });
      }
      return Response.json({ devices });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  delete window.xiongbaoDevice;
  window.open = originalOpen;
  localStorage.clear();
  sessionStorage.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

let calls = 0;
/** 页面看着正常说完的一轮。 */
const ENDED: TurnEnd = { how: "well", threadId: "t-1", runId: "run-1" };
const AFTER = { threadId: "t-1", runId: "run-1" };
/** 他点过连接、页面自己发出的那一句，和他按「继续」说的不一样：写明不是他在答话。 */
const BY_ITSELF = sentByItself(COMPUTER_READY_MESSAGE);
const readBackCards = new Set<string>();
/**
 * 员工当着他的面问的，问完这一轮就正常说完了。`readBack` 是翻回来看到的：刷新过、重新登录过，页面没有看见这一轮怎么
 * 收的尾。
 */
const place = (latest = true, readBack = false): CardPlace => {
  const toolCallId = `computer-${++calls}`;
  if (readBack) readBackCards.add(toolCallId);
  return { toolCallId, latest, settled: true };
};

function draw(
  at?: CardPlace,
  employeesRunOn: "cloud" | "device" = "cloud",
  conversation = "c-1",
  turn: TurnEnd | undefined = at && readBackCards.has(at.toolCallId)
    ? undefined
    : ENDED,
) {
  const asked: string[] = [];
  let failed: ((how: SendFailure) => void) | undefined;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryDefaults(deploymentKeys.capabilities(), {
    staleTime: Number.POSITIVE_INFINITY,
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), { employeesRunOn });
  queryClient.setQueryData(sidebarKeys.of({ threadId: "t1" }), {});
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => (
          <ServerToolLine
            name={OFFER_CONNECT_COMPUTER_TOOL}
            {...(at ? { place: at } : {})}
            result={JSON.stringify("对方面前有一张卡片。")}
          />
        ),
      }),
      createRoute({
        getParentRoute: () => root,
        path: "/settings/devices",
        component: () => <p>电脑与设备</p>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const page = (ended: TurnEnd | undefined) => (
    <QueryClientProvider client={queryClient}>
      <ConversationProvider
        ask={(text, heard) => {
          asked.push(text);
          failed = heard;
        }}
        channelId={conversation}
        turn={ended}
      >
        <RouterProvider router={router as never} />
      </ConversationProvider>
    </QueryClientProvider>
  );
  const view = render(page(turn));
  return {
    ...view,
    asked,
    /** 刚才替他说的那一句没有回话。 */
    failed: (how: SendFailure) => act(() => failed?.(how)),
    turn: (ended: TurnEnd) => view.rerender(page(ended)),
    user: userEvent.setup({ document }),
    /** 这份读数是不是已经作废、等着再读。 */
    stale: (key: readonly unknown[]) =>
      queryClient.getQueryState(key)?.isInvalidated,
    /** 卡片还在隔几秒问一次电脑连上没有。 */
    waiting: () => {
      const query = queryClient
        .getQueryCache()
        .find({ queryKey: deviceKeys.list() });
      return query?.observers.some((observer) => {
        const every = observer.options.refetchInterval;
        return (typeof every === "function" ? every(query) : every) !== false;
      });
    },
    /** 设备列表的下一次读数到了。 */
    async read(next: Partial<RegisteredDevice>[]) {
      devices = next;
      await act(() =>
        queryClient.invalidateQueries({ queryKey: deviceKeys.list() }),
      );
    },
  };
}

const laptop = { id: "d1", deviceId: "laptop-1", name: "我的笔记本" };

/** 眼前就是列表里的那台，没连上：他在卡片上点「重新连接这台电脑」。以后它上线，就是他要的那台连上了。 */
async function pressConnect(view: ReturnType<typeof draw>) {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: laptop.deviceId };
  await act(async () => {
    window.dispatchEvent(new Event("xiongbao-device"));
  });
  await view.user.click(
    await view.findByRole("button", { name: "重新连接这台电脑" }),
  );
}

test("in the desktop client it asks in place: what for, how long, where it is taken back, no pairing code", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const view = draw(place());
  const connect = await view.findByRole("button", { name: "连接这台电脑" });
  const text = view.container.textContent ?? "";
  expect(text).toContain("这件事要用到你的电脑");
  expect(text).toContain("每个任务都先请你当场允许");
  expect(text).toContain("随时可以在「电脑与设备」里移除这台电脑");
  expect(text).not.toContain("配对码");
  await view.user.click(connect);
  // It asks the client for its own window; it connects nothing and says nothing about whom.
  expect(opened).toEqual([DEVICE_CLIENT_CONNECT_PATH]);
  expect(view.asked).toEqual([]);
});

test("connected from the card, the task goes on by itself, once, and says it was not typed", async () => {
  devices = [{ ...laptop, online: false }];
  const view = draw(place());
  await pressConnect(view);
  expect(view.container.textContent).toContain("员工会接着做");
  await view.read([{ ...laptop, online: true }]);
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
  expect(BY_ITSELF).toContain("这句是弄好以后自动发出的");
  expect(BY_ITSELF).toContain("我还没有回答");
  expect(view.container.textContent).toContain(
    "「我的笔记本」连接好了，员工接着做刚才的事。",
  );
  await view.read([{ ...laptop, online: true }]);
  expect(view.asked).toHaveLength(1);
});

test("in a browser it leads to the devices page, and says what the work would be there", async () => {
  const view = draw(place(), "device");
  const link = await view.findByRole("link", { name: "去连接电脑" });
  expect(link.getAttribute("href")).toBe("/settings/devices#my-devices");
  expect(view.container.textContent).toContain("运行命令");
  expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
});

test("暂不 connects nothing, lets the task go on without it, and can be taken back", async () => {
  const view = draw(place());
  await view.user.click(await view.findByRole("button", { name: "暂不" }));
  expect(view.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  expect(view.getByRole("link", { name: "去连接电脑" })).toBeTruthy();
  expect(view.asked).toHaveLength(1);
});

test("暂不 whose word never reached the server is said again when they press again; one that may have is not", async () => {
  const view = draw(place());
  for (const [how, times] of [
    ["unsent", 1],
    ["unknown", 2],
    ["unknown", 2],
  ] as const) {
    await view.user.click(await view.findByRole("button", { name: "暂不" }));
    await waitFor(() =>
      expect(view.asked).toEqual(Array(times).fill(WITHOUT_COMPUTER_MESSAGE)),
    );
    view.failed(how);
    await view.user.click(
      await view.findByRole("button", { name: "重新选择" }),
    );
  }
});

test("synchronous double-click on 暂不 sends WITHOUT_COMPUTER_MESSAGE only once", async () => {
  const view = draw(place());
  const button = await view.findByRole("button", { name: "暂不" });
  await act(async () => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(view.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
});

test("an older card, and one in a group, never speak for the person", async () => {
  for (const at of [place(false), undefined]) {
    devices = [];
    const view = draw(at);
    await view.user.click(await view.findByRole("button", { name: "暂不" }));
    await view.read([{ ...laptop, online: true }]);
    await view.findByText("「我的笔记本」现在可以用了。");
    expect(view.asked).toEqual([]);
    cleanup();
  }
});

/*
 * 换了电脑：旧的那台还在列表里，不在线，也可能再也不会开。卡片里照样能连接现在这台，或者先不连。
 * 接着做，只能是因为他选的那台连上了：选了别的、或者点了「暂不」以后，旧电脑上线不替他接着做。
 */

/** Of this year: the card leaves the year out then. */
const old = {
  ...laptop,
  pairedAt: `${new Date().getFullYear()}-12-01T00:00:00.000Z`,
};
const fresh = {
  id: "d2",
  deviceId: "desktop-2",
  name: "新电脑",
  pairedAt: "2026-12-26T00:00:00.000Z",
};

test("an old computer that is away leaves the choice open: this one, or not now, with the same terms", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  devices = [{ ...old, online: false }];
  const view = draw(place());
  const connect = await view.findByRole("button", { name: "连接这台电脑" });
  expect(view.getByRole("button", { name: "暂不" })).toBeTruthy();
  const text = view.container.textContent ?? "";
  expect(text).toContain("「我的笔记本」不在线。");
  expect(text).toContain(
    "连上后在这里点「继续刚才的事」。换了电脑，就连接这台。",
  );
  expect(text).not.toContain("员工会接着做");
  expect(text).toContain("每个任务都先请你当场允许");
  expect(text).toContain("随时可以在「电脑与设备」里移除这台电脑");
  await view.user.click(connect);
  expect(opened).toEqual([DEVICE_CLIENT_CONNECT_PATH]);
  expect(view.asked).toEqual([]);
  // 他要的那台连上了：接着做，一次。
  await view.read([
    { ...old, online: false },
    { ...fresh, online: true },
  ]);
  await act(async () => {
    window.xiongbaoDevice = { version: "0.2.29", deviceId: fresh.deviceId };
    window.dispatchEvent(new Event("xiongbao-device"));
  });
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
  expect(view.container.textContent).toContain("「新电脑」连接好了");
});

test("in a browser the way out of an old computer is to connect another one", async () => {
  devices = [{ ...old, online: false }];
  const view = draw(place());
  const link = await view.findByRole("link", { name: "去连接另一台" });
  expect(link.getAttribute("href")).toBe("/settings/devices#my-devices");
  expect(view.getByRole("button", { name: "暂不" })).toBeTruthy();
  expect(view.container.textContent).toContain("一直有效");
});

test("with the plan's only seat taken by the old computer, the card says so and frees it on the person's press", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  seats = 1;
  devices = [{ ...old, online: false }];
  const view = draw(place());
  expect(view.stale(sidebarKeys.of({ threadId: "t1" }))).toBe(false);
  // 直接连会被服务器拒绝，所以先不给这个按钮；旧的那台只在他点了以后才移除。
  const remove = await view.findByRole("button", { name: "移除 我的笔记本" });
  expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
  expect(view.getByRole("button", { name: "暂不" })).toBeTruthy();
  const text = view.container.textContent ?? "";
  expect(text).toContain("你的套餐最多连接 1 台电脑，不在线的也算。");
  expect(text).toContain("还没有连上过 · 12月1日配对");
  expect(text).not.toContain("就连接这台。");

  // 点「移除」只是问一句：会怎样写在那台电脑下面，取消就什么都没有发生。连点两下也一样。
  await view.user.dblClick(remove);
  const asking = view.getByRole("group", { name: "移除「我的笔记本」" });
  expect(asking.textContent).toContain("以后要再用它，得重新连接。");
  await view.user.click(view.getByRole("button", { name: "取消" }));
  expect(view.queryByRole("group", { name: "移除「我的笔记本」" })).toBeNull();
  expect(requests).toEqual([]);

  await view.user.click(remove);
  await view.user.click(view.getByRole("button", { name: "确认移除" }));
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  expect(requests[0]).toBe("DELETE /api/devices/d1");
  // 输入框下面那行还写着旧电脑的名字，要跟着再读一次。
  expect(view.stale(sidebarKeys.of({ threadId: "t1" }))).toBe(true);
  expect(opened).toEqual([DEVICE_CLIENT_CONNECT_PATH]);
  expect(view.asked).toEqual([]);
});

test("with several to choose from, each says which one it is, and asking about one asks about that one alone", async () => {
  seats = 2;
  devices = [
    {
      ...old,
      platform: "win32",
      online: false,
      lastSeenAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      queued: 2,
      uncertain: 1,
    },
    {
      ...old,
      id: "d4",
      deviceId: "laptop-4f9a21",
      platform: "win32",
      online: false,
      lastSeenAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    },
  ];
  const view = draw(place());
  const buttons = await view.findAllByRole("button", {
    name: "移除 我的笔记本",
  });
  // 名字一样，靠最后在线的时间和编号分得开。
  const text = view.container.textContent ?? "";
  expect(text).toContain("最后在线 3天前 · Windows · 12月1日配对");
  expect(text).toContain("最后在线 20分钟前 · Windows · 12月1日配对");
  expect(text).toContain("编号尾号 4f9a21");
  await view.user.click(buttons[0] as HTMLElement);
  const asking = view.getByRole("group", { name: "移除「我的笔记本」" });
  expect(asking.textContent).toContain(
    "有 2 项操作在等它上线，移除后作废，不再执行。",
  );
  expect(asking.textContent).toContain("有 1 项操作结果不明，还没核查。");
  // 换一台问，前一台那句就收起来。
  await view.user.click(buttons[1] as HTMLElement);
  expect(view.getAllByRole("group")).toHaveLength(1);
  expect(view.getByRole("group").textContent).not.toContain("结果不明");
  await view.user.click(view.getByRole("button", { name: "确认移除" }));
  await waitFor(() => expect(requests).toEqual(["DELETE /api/devices/d4"]));
});

test("a plan with room to spare asks nobody to remove anything", async () => {
  seats = 3;
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await view.findByRole("link", { name: "去连接另一台" });
  await settleReactWork();
  expect(view.queryByRole("button", { name: /^移除/ })).toBeNull();
  expect(view.container.textContent).not.toContain("套餐");
});

test("nobody pressed: the old computer switched on again says nothing for them, and leaves a button", async () => {
  // Paused, cancelled, given to somebody else or simply left: a computer waking up tells none of it.
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await view.findByText(/连上后在这里点「继续刚才的事」/);
  expect(view.container.textContent).not.toContain("员工会接着做");
  await view.read([{ ...old, online: true }]);
  const go = await view.findByRole("button", { name: "继续刚才的事" });
  await settle();
  expect(view.asked).toEqual([]);
  expect(told).toEqual([]);
  await view.user.click(go);
  // Pressed, it is their own word.
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("pressed too long ago: the computer coming on later leaves a button, and the card stops promising", async () => {
  const now = Date.now;
  devices = [{ ...laptop, online: false }];
  const view = draw(place());
  await pressConnect(view);
  await view.findByText(/员工会接着做/);
  try {
    Date.now = () => now() + 31 * 60_000;
    await view.read([{ ...laptop, online: false, lastSeenAt: "x" }]);
    await view.findByText(/连上后在这里点「继续刚才的事」/);
    await view.read([{ ...laptop, online: true }]);
    await view.findByRole("button", { name: "继续刚才的事" });
    await settle();
    expect(view.asked).toEqual([]);
    expect(told).toEqual([]);
  } finally {
    Date.now = now;
  }
});

test("the press runs out while the server is being asked: nothing is said, and a button is left", async () => {
  const now = Date.now;
  let answer = () => {};
  useAnswers = new Promise((done) => {
    answer = done;
  });
  devices = [{ ...laptop, online: false }];
  const view = draw(place());
  await pressConnect(view);
  await view.read([{ ...laptop, online: true }]);
  await waitFor(() => expect(told).toHaveLength(1));
  try {
    Date.now = () => now() + 31 * 60_000;
    await act(async () => answer());
    await view.findByRole("button", { name: "继续刚才的事" });
    await settle();
    expect(view.asked).toEqual([]);
  } finally {
    Date.now = now;
  }
});

test("the server hears which button they pressed before it is asked whether to go on", async () => {
  let heard = () => {};
  cardsHeld = new Promise((done) => {
    heard = done;
  });
  devices = [{ ...laptop, online: false }];
  const view = draw(place());
  await pressConnect(view);
  await waitFor(() => expect(saidOnCard).toHaveLength(1));
  await view.read([{ ...laptop, online: true }]);
  await settle();
  expect(told).toEqual([]);
  await act(async () => heard());
  await waitFor(() => expect(told).toHaveLength(1));
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
});

test("while the server is being asked the button waits, and is there again when it says no", async () => {
  devices = [{ ...old, online: false }];
  let answer = () => {};
  const view = draw(place());
  await view.findByRole("link", { name: "去连接另一台" });
  await view.read([{ ...old, online: true }]);
  const go = () =>
    view.getByRole("button", { name: "继续刚才的事" }) as HTMLButtonElement;
  await waitFor(() => expect(go().disabled).toBe(false));
  useAnswers = new Promise((resolve) => {
    answer = resolve;
  });
  refuseUse = "「我的笔记本」刚刚断开了，等它连上再试。";
  await view.user.click(go());
  await waitFor(() => expect(go().disabled).toBe(true));
  await view.user.click(go());
  await act(async () => answer());
  await view.findByRole("alert");
  expect(go().disabled).toBe(false);
  expect(uses()).toHaveLength(1);
  expect(view.asked).toEqual([]);
});

test("a card from before a reload or another sign-in: the computer coming on is not the person asking again", async () => {
  // An account that was disabled and restored signs in again; the card still is the last thing said.
  const old = place();
  forgetSession();
  for (const at of [place(true, true), old]) {
    devices = [{ ...laptop, online: false }];
    const view = draw(at);
    await view.findByText(/「我的笔记本」不在线/);
    const text = view.container.textContent ?? "";
    expect(text).toContain("连上后在这里点「继续刚才的事」");
    expect(text).not.toContain("员工会接着做");
    await view.read([{ ...laptop, online: true }]);
    const go = await view.findByRole("button", { name: "继续刚才的事" });
    expect(view.asked).toEqual([]);
    await view.user.click(go);
    await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
    cleanup();
  }
});

test("on such a card, connecting this computer from it says it is connected, and going on is one more press", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const view = draw(place(true, true));
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  act(() => {
    window.dispatchEvent(new Event("xiongbao-device"));
  });
  await view.read([{ ...laptop, online: true }]);
  // 页面没有看着那一轮怎么收的尾，也许他当时按了停止：连上归连上，话由他说。
  await view.findByText("「我的笔记本」现在可以用了。");
  await settle();
  expect(view.asked).toEqual([]);
  await view.user.click(
    await view.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("in a conversation, connected from the card: a turn that ran in front of them goes on, what the history holds waits", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  for (const wasHere of [true, false]) {
    devices = [{ ...laptop, online: false }];
    const call = `call-live-${wasHere}`;
    const messages = [
      { id: "u1", role: "user", content: "看看我电脑上开着什么" },
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: call,
            type: "function",
            function: { name: OFFER_CONNECT_COMPUTER_TOOL, arguments: "{}" },
          },
        ],
      },
      {
        id: "r1",
        role: "tool",
        toolCallId: call,
        content: JSON.stringify("对方面前有一张卡片。"),
      },
      { id: "a2", role: "assistant", content: "要连上你的电脑才能看到。" },
    ] as Message[];
    const asked: string[] = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const page = (busy: boolean, shown: Message[]) => (
      <QueryClientProvider client={queryClient}>
        <ChatRuntimeProvider>
          <ConversationProvider
            ask={(text) => asked.push(text)}
            channelId="c-1"
            turn={busy || !wasHere ? undefined : ENDED}
          >
            <ChatTranscript busy={busy} messages={shown} restoring={false} />
          </ConversationProvider>
        </ChatRuntimeProvider>
      </QueryClientProvider>
    );
    // Either the turn runs in front of the person, or the page opens on what is already there.
    const view = render(
      wasHere ? page(true, messages.slice(0, 2)) : page(false, messages),
    );
    if (wasHere) {
      view.rerender(page(true, messages.slice(0, 3)));
      view.rerender(page(false, messages));
    }
    await userEvent
      .setup({ document })
      .click(await view.findByRole("button", { name: "重新连接这台电脑" }));
    devices = [{ ...laptop, online: true }];
    await act(() =>
      queryClient.invalidateQueries({ queryKey: deviceKeys.list() }),
    );
    if (wasHere) await waitFor(() => expect(asked).toEqual([BY_ITSELF]));
    else {
      expect(
        await view.findByRole("button", { name: "继续刚才的事" }),
      ).toBeTruthy();
      expect(asked).toEqual([]);
    }
    cleanup();
  }
});

test("after 暂不 the old computer coming back never speaks for the person, also after a change of mind", async () => {
  devices = [{ ...old, online: false }];
  const at = place();
  const view = draw(at);
  await view.user.click(await view.findByRole("button", { name: "暂不" }));
  expect(view.container.textContent).not.toContain("员工会接着做");
  await view.read([{ ...old, online: true }]);
  await view.findByText("「我的笔记本」现在可以用了。");
  expect(view.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
  cleanup();

  // 刷新以后还是同一个答案。
  devices = [{ ...old, online: false }];
  const again = draw(at);
  await again.user.click(
    await again.findByRole("button", { name: "重新选择" }),
  );
  await again.read([{ ...old, online: true }]);
  await again.findByText(/你点过「暂不」/);
  expect(again.asked).toEqual([]);
  await again.user.click(again.getByRole("button", { name: "用它继续" }));
  expect(again.asked).toEqual([COMPUTER_READY_MESSAGE]);
});

test("connecting this one and cancelling: the old computer coming back is offered, not used", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  devices = [{ ...old, online: false }];
  const at = place();
  const view = draw(at);
  // 把设备端的窗口关掉，页面不会知道：一直没有这台电脑，就是没有连。
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  await view.read([{ ...old, online: true }]);
  await view.findByText(/它不是你要连接的那台/);
  expect(view.asked).toEqual([]);
  // 仍然可以连这台，也可以先不连。
  expect(view.getByRole("button", { name: "连接这台电脑" })).toBeTruthy();
  expect(view.getByRole("button", { name: "暂不" })).toBeTruthy();
  cleanup();

  // 刷新以后也一样，没有替他开口。
  const again = draw(at);
  await again.findByText(/它不是你要连接的那台/);
  expect(again.asked).toEqual([]);
  await again.user.click(again.getByRole("button", { name: "用它继续" }));
  expect(again.asked).toEqual([COMPUTER_READY_MESSAGE]);
  await again.user.click(
    again.queryByRole("button", { name: "用它继续" }) ?? document.body,
  );
  expect(again.asked).toHaveLength(1);
});

/*
 * 换机时的事情做到哪一台：页面写的是哪一台，就先告诉服务器用哪一台，答应了才替他说。旧电脑抢先上线、几台都连着、
 * 连点、旧卡片、群里的卡片，都不会让事情跑到他没选的那台上。
 */

const uses = () => requests.filter((request) => request.endsWith("/use"));

test("the server is told which computer before anything is said, also with the old one back first", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  devices = [{ ...old, online: false, inUse: true }];
  let answer = () => {};
  useAnswers = new Promise((resolve) => {
    answer = resolve;
  });
  const view = draw(place());
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  // 旧电脑先上线，员工用的还是它。
  await view.read([{ ...old, online: true, inUse: true }]);
  await view.findByText(/它不是你要连接的那台/);
  expect(uses()).toEqual([]);
  // 这台配对好了：两台都连着，服务器仍以为用旧的那台。
  window.xiongbaoDevice = { version: "0.2.29", deviceId: fresh.deviceId };
  await act(async () => {
    window.dispatchEvent(new Event("xiongbao-device"));
  });
  await view.read([
    { ...old, online: true, inUse: true },
    { ...fresh, online: true, inUse: false },
  ]);
  await waitFor(() => expect(uses()).toEqual(["POST /api/devices/d2/use"]));
  expect(view.asked).toEqual([]);
  await act(async () => answer());
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
  expect(uses()).toHaveLength(1);
  expect(view.container.textContent).toContain(
    "「新电脑」连接好了，员工接着做刚才的事。",
  );
});

test("when the server did not take the choice nothing is said for the person, and they can press again", async () => {
  refuseUse = "「我的笔记本」刚刚断开了，等它连上再试。";
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await pressConnect(view);
  await view.read([{ ...old, online: true }]);
  await view.findByRole("alert");
  expect(view.container.textContent).toContain(refuseUse);
  expect(view.asked).toEqual([]);
  refuseUse = undefined;
  // Off and on again is not a second try of theirs.
  await view.read([{ ...old, online: false }]);
  await view.findByText(/连上后在这里点「继续刚才的事」/);
  await view.read([{ ...old, online: true }]);
  await view.findByRole("button", { name: "继续刚才的事" });
  await settle();
  expect(uses()).toHaveLength(1);
  await view.user.dblClick(view.getByRole("button", { name: "继续刚才的事" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(view.queryByRole("alert")).toBeNull();
});

test("left while the server was being told: nothing is said behind the person's back", async () => {
  devices = [{ ...old, online: false }];
  let answer = () => {};
  useAnswers = new Promise((resolve) => {
    answer = resolve;
  });
  const at = place();
  const view = draw(at);
  await pressConnect(view);
  await view.read([{ ...old, online: true }]);
  await waitFor(() => expect(uses()).toHaveLength(1));
  cleanup();
  await act(async () => answer());
  await settleReactWork();
  expect(view.asked).toEqual([]);
  // 回来以后，服务器那边这张卡已经算接着做过了；是这一页自己说的，不当成别的窗口。
  notHere = "gone";
  const here = draw(at);
  await here.user.click(
    await here.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(here.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(told.at(-1)).toMatchObject({ byItself: false, again: true });
});

test("the one employees use is away and another is on: it does not move by itself, one press moves it", async () => {
  devices = [
    { ...old, online: true, inUse: false },
    { ...fresh, online: false, inUse: true },
  ];
  const view = draw(place());
  await view.findByText(/员工用的是「新电脑」，它现在不在线。/);
  expect(view.container.textContent).toContain(
    "「我的笔记本」连着，不会自己换过去。",
  );
  expect(view.asked).toEqual([]);
  expect(uses()).toEqual([]);
  await view.user.dblClick(view.getByRole("button", { name: "用它继续" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toEqual(["POST /api/devices/d1/use"]);
  expect(view.container.textContent).toContain("「我的笔记本」连接好了");
});

test("where each conversation has a computer of its own and it is not known which, none that is on is taken for it: each by its name, and that only this one changes is said", async () => {
  // Device mode: the server does not say which one is used, and the card is only drawn while it is away.
  devices = [
    { ...old, online: true },
    { ...fresh, online: false },
  ];
  const view = draw(place(), "device");
  await view.findByText(/现在连着的有「我的笔记本」，不会自己换过去。/);
  expect(view.container.textContent).toContain("这件事要用到你的电脑");
  await view.findByText(/只换这段对话里的事，其他对话不变。/);
  expect(view.asked).toEqual([]);
  // The one that was away is back: whichever they press, and nothing before that.
  await view.read([
    { ...old, online: true },
    { ...fresh, online: true },
  ]);
  await view.findByRole("button", { name: "用「我的笔记本」继续" });
  expect(view.asked).toEqual([]);
  expect(uses()).toEqual([]);
  await view.user.click(view.getByRole("button", { name: "用「新电脑」继续" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toEqual(["POST /api/devices/d2/use"]);
  expect(view.container.textContent).toContain("「新电脑」连接好了");
});

test("this conversation's own computer is away: which one, how many steps are given up, and only then a button", async () => {
  devices = [
    { ...old, online: false },
    { ...fresh, online: true },
  ];
  conversationUses = { uses: "d1", waiting: { d1: 3 } };
  let release = () => {};
  usesHeld = new Promise((resolve) => {
    release = resolve;
  });
  const view = draw(place(), "device");
  await view.findByText(/现在连着的有「新电脑」/);
  // Not before it is known what a press gives up.
  expect(view.queryByRole("button", { name: /继续/ })).toBeNull();
  release();
  const go = await view.findByRole("button", { name: "改用「新电脑」继续" });
  const text = view.container.textContent ?? "";
  expect(text).toContain("这段对话用的是「我的笔记本」，它现在不在线。");
  expect(text).toContain("只换这段对话里的事，其他对话不变。");
  expect(text).toContain(
    "这段对话里有 3 步在等「我的笔记本」。用别的电脑接着做，这几步就作废，不会再做。",
  );
  expect(uses()).toEqual([]);
  await view.user.click(go);
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toEqual(["POST /api/devices/d2/use"]);
  // Gone on: there is nothing left to warn of.
  expect(view.container.textContent).not.toContain("就作废");
});

test("this conversation's own computer is back: it goes on there, and nothing is said to be given up", async () => {
  devices = [
    { ...old, online: false },
    { ...fresh, online: true },
  ];
  conversationUses = { uses: "d1", waiting: { d1: 1 } };
  const view = draw(place(), "device");
  await view.findByRole("button", { name: "改用「新电脑」继续" });
  await view.read([
    { ...old, online: true },
    { ...fresh, online: true },
  ]);
  await view.user.click(
    await view.findByRole("button", { name: "继续刚才的事" }),
  );
  expect(view.container.textContent).not.toContain("就作废");
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toEqual(["POST /api/devices/d1/use"]);
});

test("steps wait for several computers: whichever goes on, those for the others are given up", async () => {
  const third = { id: "d3", deviceId: "laptop-3", name: "第三台" };
  devices = [
    // Connected before the other one: the last connected is named first.
    { ...old, pairedAt: "2026-12-01T00:00:00.000Z", online: false },
    { ...fresh, online: false },
    { ...third, online: true },
  ];
  conversationUses = { uses: "d1", waiting: { d1: 2, d2: 1 } };
  const view = draw(place(), "device");
  await view.findByText(
    "这段对话里有 1 步在等「新电脑」、2 步在等「我的笔记本」。用哪一台接着做，等其他电脑的就作废，不会再做。",
  );
});

test("or it comes back, and the task goes on there", async () => {
  devices = [
    { ...old, online: true, inUse: false },
    { ...fresh, online: false, inUse: true },
  ];
  const view = draw(place());
  await view.findByText(/它现在不在线/);
  await view.read([
    { ...old, online: true, inUse: false },
    { ...fresh, online: true, inUse: true },
  ]);
  await view.user.click(
    await view.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toEqual(["POST /api/devices/d2/use"]);
});

test("with several on that were not chosen, each has a button with its own name", async () => {
  devices = [
    { ...old, online: true, inUse: false },
    { ...fresh, online: true, inUse: false },
    {
      id: "d3",
      deviceId: "desk-3",
      name: "办公室",
      online: false,
      inUse: true,
    },
  ];
  const view = draw(place());
  await view.user.click(
    await view.findByRole("button", { name: "用「新电脑」继续" }),
  );
  await waitFor(() => expect(uses()).toEqual(["POST /api/devices/d2/use"]));
  expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]);
});

test("several and none said to be the one: whichever is on waits to be picked, and is told by number from its namesake", async () => {
  const twin = { id: "d3", deviceId: "laptop-9f31c2", name: old.name };
  devices = [
    { ...old, online: false, inUse: false },
    { ...twin, online: false, inUse: false },
  ];
  const view = draw(place());
  await view.findByText(/都不在线/);
  expect(view.container.textContent).toContain("连上后在这里选用它");
  expect(view.container.textContent).not.toContain("员工会接着做");
  await view.read([
    { ...old, online: true, inUse: false },
    { ...twin, online: true, inUse: false },
  ]);
  await view.findByText(/还没有选员工用哪一台电脑。现在连着的有/);
  expect(view.asked).toEqual([]);
  expect(uses()).toEqual([]);
  await view.user.click(
    view.getByRole("button", { name: "用「我的笔记本」（尾号 9f31c2）继续" }),
  );
  await waitFor(() => expect(uses()).toEqual(["POST /api/devices/d3/use"]));
  expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]);
});

test("the one they used was removed and one is left: it is not taken for the new one", async () => {
  devices = [{ ...old, online: false, inUse: false }];
  const view = draw(place());
  await view.findByText(/不在线/);
  await view.read([{ ...old, online: true, inUse: false }]);
  await view.findByText(/还没有选员工用哪一台电脑。/);
  await settleReactWork();
  expect(view.asked).toEqual([]);
  await view.user.click(view.getByRole("button", { name: "用它继续" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("an older card, and one in a group, change nothing about which computer is used", async () => {
  for (const at of [place(false), undefined]) {
    devices = [{ ...old, online: false, inUse: true }];
    const view = draw(at);
    await view.user.click(
      await view.findByRole("link", { name: "去连接另一台" }),
    );
    cleanup();
    devices = [
      { ...old, online: true, inUse: true },
      { ...fresh, online: true, inUse: false },
    ];
    const back = draw(at);
    await back.findByText(/员工用的不是它|现在可以用了/);
    await settleReactWork();
    expect(uses()).toEqual([]);
    expect(back.asked).toEqual([]);
    expect(back.queryByRole("button", { name: /继续/ })).toBeNull();
    cleanup();
  }
});

test("this very computer, on the list but not getting through, can be connected again", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  seats = 1;
  devices = [{ ...old, online: false, inUse: true }];
  const view = draw(place());
  const again = await view.findByRole("button", {
    name: "重新连接这台电脑",
  });
  const text = view.container.textContent ?? "";
  expect(text).toContain("一直连不上，就重新连接一次");
  expect(text).not.toContain("套餐");
  await view.user.click(again);
  expect(opened).toEqual([DEVICE_CLIENT_CONNECT_PATH]);
  await view.read([
    {
      ...old,
      online: true,
      inUse: true,
      pairedAt: "2026-12-26T08:00:00.000Z",
    },
  ]);
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
});

test("this very computer connected already, only not the one employees use, is used and not connected again", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  devices = [
    { ...old, online: true, inUse: false },
    { ...fresh, online: false, inUse: true },
  ];
  const view = draw(place());
  await view.findByRole("button", { name: "用它继续" });
  expect(view.queryByRole("button", { name: /连接这台电脑/ })).toBeNull();
  view.getByRole("button", { name: "暂不" });
});

test("a card that is not the latest any more cannot change computers, so it says where to, and what is true now", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  const used = { ...fresh, online: false, inUse: true };
  devices = [{ ...old, online: true, inUse: false }, used];
  const at = place(false);
  const view = draw(at);
  await view.findByText(/不会自己换过去/);
  expect(view.queryByRole("button", { name: /连接这台电脑|继续/ })).toBeNull();
  expect(view.container.textContent).toContain(
    "要用它，去电脑与设备点「改用这台」。",
  );
  view.getByRole("link", { name: "电脑与设备" });

  // Nobody's choice yet: the button there has another name.
  await view.read([
    { ...old, online: true, inUse: false },
    { ...used, inUse: false },
  ]);
  await view.findByText(/点「用这台」/);
  expect(view.asked).toEqual([]);
});

test("connected from a card that is not the latest: it keeps looking until this one is on, and does not say employees use it", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: "laptop-1" };
  const used = { ...fresh, online: false, inUse: true };
  devices = [{ ...old, online: false, inUse: false }, used];
  const view = draw(place(false));
  const again = await view.findByRole("button", { name: "重新连接这台电脑" });
  expect(view.waiting()).toBe(false);
  await view.user.click(again);
  expect(view.waiting()).toBe(true);
  await view.read([{ ...old, online: true, inUse: false }, used]);
  await view.findByText(/连上了，不过员工用的不是它/);
  expect(view.container.textContent).not.toContain("现在可以用了");
  view.getByRole("link", { name: "电脑与设备" });
  expect(uses()).toEqual([]);
  expect(view.asked).toEqual([]);

  // The one employees use, or a server that does not say: usable, as before.
  for (const inUse of [true, undefined]) {
    await view.read([{ ...old, online: true, inUse }, used]);
    await view.findByText(/现在可以用了/);
    expect(view.queryByRole("link", { name: "电脑与设备" })).toBeNull();
  }
});

/*
 * 在设备端的窗口里点「暂不」（`workspace.rs` 的 `declined_note`）：请它的那张卡片不再等，别的卡片不受影响。替他说的
 * 那一句，只有他自己的对话里、还是最新一件事、当场画着的卡片才说，一次。
 */

/** 设备端说：他点了「暂不」。 */
const declined = () =>
  act(async () => {
    window.dispatchEvent(new Event("xiongbao-device-declined"));
  });

test("暂不 in the client's own window is an answer here: it stops waiting, says so once, and can be taken back", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  devices = [{ ...old, online: false }];
  const view = draw(place());
  // 没有请过它，说什么都不算。
  await view.findByRole("button", { name: "连接这台电脑" });
  await declined();
  expect(view.asked).toEqual([]);

  await view.user.click(view.getByRole("button", { name: "连接这台电脑" }));
  await view.findByText(/设备端的窗口已经打开，请在那里确认/);
  expect(view.waiting()).toBe(true);
  await declined();
  await view.findByText("先不连接，什么都没有打开。");
  expect(view.container.textContent).not.toContain("设备端的窗口已经打开");
  expect(view.waiting()).toBe(false);
  expect(view.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
  // 连点几下、过后又点一次，都不再替他说。
  await declined();
  await declined();
  expect(view.asked).toHaveLength(1);
  // 旧电脑这时上线，也不替他接着做。
  await view.read([{ ...old, online: true }]);
  await view.findByText("「我的笔记本」现在可以用了。");
  expect(view.asked).toHaveLength(1);
  // 改主意：重新选，再请一次，又在那里点「暂不」。
  await view.read([{ ...old, online: false }]);
  await view.user.click(await view.findByRole("button", { name: "重新选择" }));
  await view.user.click(view.getByRole("button", { name: "连接这台电脑" }));
  await declined();
  await view.findByText("先不连接，什么都没有打开。");
  expect(opened).toHaveLength(2);
  expect(view.asked).toHaveLength(1);
});

test("暂不 there never makes an older card, or one in a group, speak for the person", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  for (const at of [place(false), undefined]) {
    const view = draw(at);
    await view.user.click(
      await view.findByRole("button", { name: "连接这台电脑" }),
    );
    await declined();
    await view.findByText("先不连接，什么都没有打开。");
    expect(view.asked).toEqual([]);
    expect(view.queryByRole("button", { name: "不用电脑，请继续" })).toBeNull();
    cleanup();
  }
});

test("暂不 there answers the card that asked last, and nobody once the ask came from elsewhere", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const [first, second] = [draw(place()), draw(place())];
  for (const view of [first, second])
    await view.user.click(
      await within(view.container).findByRole("button", {
        name: "连接这台电脑",
      }),
    );
  await declined();
  await within(second.container).findByText("先不连接，什么都没有打开。");
  expect(second.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
  expect(first.asked).toEqual([]);
  expect(first.container.textContent).not.toContain("先不连接");
  // 前一张还等着；随后在设置页里请了一次，那里的「暂不」和它无关。
  await first.user.click(
    within(first.container).getByRole("button", { name: "连接这台电脑" }),
  );
  let settings = 0;
  askToConnectThisComputer(() => {
    settings += 1;
  });
  await declined();
  expect(settings).toBe(1);
  expect(first.asked).toEqual([]);
  expect(first.container.textContent).not.toContain("先不连接");
});

test("暂不 there while the conversation is closed is kept for it, and nothing is sent until the person presses", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const at = place();
  const view = draw(at);
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  cleanup();
  await declined();
  const back = draw(at);
  await back.findByText("先不连接，什么都没有打开。");
  expect(back.waiting()).toBe(false);
  expect(view.asked).toEqual([]);
  expect(back.asked).toEqual([]);
  const go = back.getByRole("button", { name: "不用电脑，请继续" });
  await back.user.dblClick(go);
  expect(back.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
});

test("the page reloaded, or the client opened again, while the window was asked for: pressing again waits again, and 暂不 there is heard", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  for (const latest of [true, false]) {
    const at = place(latest);
    const view = draw(at);
    await view.user.click(
      await view.findByRole("button", { name: "连接这台电脑" }),
    );
    expect(view.waiting()).toBe(true);
    cleanup();
    // 浏览器里记着他点过「连接」，页面自己是新的。
    forgetSession();
    const back = draw(at);
    const connect = await back.findByRole("button", { name: "连接这台电脑" });
    // 最新的那张卡一直问着电脑连上没有；翻回去看的，点了才问。
    expect(back.waiting()).toBe(latest);
    expect(back.container.textContent).not.toContain("设备端的窗口已经打开");
    await back.user.click(connect);
    await back.findByText(/设备端的窗口已经打开，请在那里确认/);
    expect(back.waiting()).toBe(true);
    await declined();
    await back.findByText("先不连接，什么都没有打开。");
    expect(back.waiting()).toBe(false);
    cleanup();
  }
  expect(opened).toHaveLength(4);
});

test("the card's own 暂不 stands: the window's answer afterwards adds nothing", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const view = draw(place());
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  await view.user.click(view.getByRole("button", { name: "暂不" }));
  await declined();
  expect(view.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
});

test("gone to connect another one: only a computer connected since then carries on", async () => {
  devices = [
    { ...old, online: false },
    {
      ...laptop,
      id: "d3",
      deviceId: "studio-3",
      name: "工作室",
      online: false,
    },
  ];
  const at = place();
  const view = draw(at);
  await view.findByText(/「我的笔记本」「工作室」都不在线。/);
  await view.user.click(view.getByRole("link", { name: "去连接另一台" }));
  await view.findByText("电脑与设备");
  cleanup();

  // 回到对话：先上线的是旧的，不算。
  devices = [{ ...old, online: true }];
  const back = draw(at);
  await back.findByText(/它不是你要连接的那台/);
  expect(back.asked).toEqual([]);
  // 新连接的那台到了，接着做。
  await back.read([
    { ...old, online: true },
    { ...fresh, online: true },
  ]);
  await waitFor(() => expect(back.asked).toEqual([BY_ITSELF]));
  expect(back.container.textContent).toContain("「新电脑」连接好了");
});

test("the old computer itself, connected afresh from the devices page, is a choice too", async () => {
  devices = [{ ...old, online: false }];
  const at = place();
  const view = draw(at);
  await view.user.click(
    await view.findByRole("link", { name: "去连接另一台" }),
  );
  cleanup();
  devices = [{ ...old, online: true, pairedAt: fresh.pairedAt }];
  const back = draw(at);
  await waitFor(() => expect(back.asked).toEqual([BY_ITSELF]));
});

test("a choice made in another tab of this browser counts here", async () => {
  devices = [{ ...old, online: false }];
  const at = place();
  const view = draw(at);
  await pressConnect(view);
  const key = `xiongbao:connect-choice:${at.toolCallId}`;
  await act(async () => {
    localStorage.setItem(key, JSON.stringify({ kind: "later" }));
    window.dispatchEvent(new Event("storage"));
  });
  await view.findByRole("button", { name: "重新选择" });
  await view.read([{ ...old, online: true }]);
  await view.findByText("「我的笔记本」现在可以用了。");
  expect(view.asked).toEqual([]);
});

test("this very computer, away for a moment, is not offered as a new one", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await view.findByText(/就是这台电脑，现在没有连上服务器/);
  expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
  await view.read([{ ...old, online: true }]);
  await view.findByRole("button", { name: "继续刚才的事" });
  await settle();
  expect(view.asked).toEqual([]);
});

/*
 * 替本人说「请继续刚才的任务」的几条路（#175 的独立复查）：事情已经做完了的、给了按钮他没有按的、说过「暂不」的、
 * 退出过登录的、另一个窗口里已经说过的，都不说。
 */

/** 等该发生的发生完：没有发出去的话，只能等一会儿再看。 */
const settle = () =>
  act(() => new Promise<void>((done) => setTimeout(done, 60)));
const away = [{ ...old, online: false, inUse: true }];
const back = [{ ...old, online: true, inUse: true }];

/** 整段对话，用真的 `ChatTranscript`：哪张卡是最新的由它自己算，替他说的那句也真的加进对话。 */
function talk() {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  const asked: string[] = [];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(deviceKeys.list(), devices);
  let shown: Message[] = [];
  let busy = false;
  const page = () => (
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider>
        <ConversationProvider
          ask={(text) => {
            asked.push(text);
            shown = [
              ...shown,
              {
                id: `asked-${asked.length}`,
                role: "user",
                content: text,
              } as Message,
            ];
            busy = true;
            queueMicrotask(() => act(() => view.rerender(page())));
          }}
          channelId="c-1"
          turn={busy ? undefined : ENDED}
        >
          <ChatTranscript busy={busy} messages={shown} restoring={false} />
        </ConversationProvider>
      </ChatRuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(page());
  return {
    ...view,
    asked,
    card: () => view.container.querySelector("[data-connect-computer]"),
    /** 他在卡片上点了连接：下面这些事拦得住的，都是他点过以后的。 */
    connect: async () =>
      userEvent
        .setup({ document })
        .click(await view.findByRole("button", { name: "重新连接这台电脑" })),
    show(next: Message[], running: boolean) {
      shown = next;
      busy = running;
      view.rerender(page());
    },
    async read(next: Partial<RegisteredDevice>[]) {
      devices = next;
      await act(() =>
        queryClient.invalidateQueries({ queryKey: deviceKeys.list() }),
      );
    },
  };
}

const step = (id: string, name: string, answer: string) =>
  [
    {
      id: `${id}-asks`,
      role: "assistant",
      content: "",
      toolCalls: [
        { id, type: "function", function: { name, arguments: "{}" } },
      ],
    },
    {
      id: `${id}-answer`,
      role: "tool",
      toolCallId: id,
      content: JSON.stringify(answer),
    },
  ] as Message[];
const says = (id: string, content: string, role = "assistant") =>
  ({ id, role, content }) as Message;
const asks = (id: string, answer: string) => [
  says("u1", "把画图窗口里的 3 个数字加到桌面 报告.txt 末尾", "user"),
  ...step(id, OFFER_CONNECT_COMPUTER_TOOL, answer),
];
const CARD = "对方面前有一张卡片。";

test("the computer came on before the Bot asked, and the task was done in that turn: no card, and nothing is said for them", async () => {
  // 页面手里是几秒前的读数；另一次一开始就是连着的。
  for (const [round, had] of [away, back].entries()) {
    devices = had;
    const view = talk();
    const start = asks(`call-already-${round}`, COMPUTER_ALREADY_CONNECTED);
    view.show(start.slice(0, 2), true);
    view.show(start, true);
    await view.read(back);
    view.show(
      [
        ...start,
        ...step(`work-${round}`, "computer_desktop_windows", "[]"),
        says("a3", "做完了：3 个数字已经加到 报告.txt 末尾。"),
      ],
      false,
    );
    await settle();
    // 做完以后电脑睡一下再醒，也一样。
    await view.read(away);
    await view.read(back);
    await settle();
    expect(view.asked).toEqual([]);
    expect(view.card()).toBeNull();
    expect(view.container.textContent).toContain("电脑已经连接了");
    expect(requests.filter((one) => one.endsWith("/use"))).toEqual([]);
    cleanup();
  }
});

test("a card was drawn and the Bot went on and got something done: going on is theirs to press", async () => {
  devices = away;
  const view = talk();
  const start = asks("call-went-on", CARD);
  view.show(start.slice(0, 2), true);
  view.show(start, true);
  await view.connect();
  await view.read(back);
  view.show(
    [
      ...start,
      ...step("work-on", "computer_desktop_windows", "[]"),
      says("a3", "做完了。"),
    ],
    false,
  );
  await settle();
  expect(view.asked).toEqual([]);
  await userEvent
    .setup({ document })
    .click(await view.findByRole("button", { name: "继续刚才的事" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("asked, said so, the turn was over and they connected it: the task goes on by itself, once", async () => {
  devices = away;
  const view = talk();
  const start = asks("call-plain", CARD);
  view.show(start.slice(0, 2), true);
  view.show(start, true);
  view.show([...start, says("a2", "要连上你的电脑才能做。")], false);
  await settle();
  expect(view.card()?.textContent).not.toContain("员工会接着做");
  await view.connect();
  await waitFor(() =>
    expect(view.card()?.textContent).toContain("员工会接着做"),
  );
  await view.read(back);
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
  await view.read(away);
  await view.read(back);
  await settle();
  expect(view.asked).toHaveLength(1);
});

/*
 * 除了上面那一种，别的都只给按钮。一轮里有一步没做成、被拒绝、在等他、被截断、没有结果，写在卡片前面还是后面都一样；
 * 卡片后面哪怕只是看了一眼，也是又做了别的。
 */
test("any other step after the card, and any step left to the person before it, leaves going on to them", async () => {
  const unanswered = (id: string, name: string) =>
    step(id, name, "").slice(0, 1);
  const rounds: [string, Message[], "before" | "after"][] = [
    ["looked something up", step("s1", "web_search", "找到了"), "after"],
    [
      "tried and was refused",
      step("s2", "computer_desktop_windows", "Refused. 这台电脑现在不在线。"),
      "after",
    ],
    ...(["before", "after"] as const).flatMap(
      (where): [string, Message[], "before" | "after"][] => [
        [
          `declined ${where}`,
          step(`s3-${where}`, "mcp__gmail__send", DECLINED_BY_PERSON),
          where,
        ],
        [
          `declined behind the marker ${where}`,
          step(
            `s4-${where}`,
            "mcp__gmail__send",
            `Refused. ${DECLINED_BY_PERSON}`,
          ),
          where,
        ],
        [
          `disagreed ${where}`,
          step(
            `s5-${where}`,
            "askApproval",
            JSON.stringify({ decision: "declined" }),
          ),
          where,
        ],
        [
          `waits ${where}`,
          step(`s6-${where}`, "mcp__gmail__send", ALREADY_WAITING),
          where,
        ],
        [
          `stood aside ${where}`,
          step(`s7-${where}`, "mcp__gmail__send", NOT_RUN_WHILE_WAITING),
          where,
        ],
        [
          `cut off by a stop ${where}`,
          step(
            `s8-${where}`,
            "computer_desktop_windows",
            JSON.stringify({ ok: false, error: CUT_OFF_BY_STOP }),
          ),
          where,
        ],
        [
          `not begun ${where}`,
          step(`s9-${where}`, "mcp__gmail__send", CUT_OFF_BEFORE_START),
          where,
        ],
        [
          `no answer ${where}`,
          unanswered(`s10-${where}`, "mcp__gmail__send"),
          where,
        ],
      ],
    ),
  ];
  for (const [round, steps, where] of rounds) {
    devices = away;
    const view = talk();
    const [question, ...card] = asks(`call-${round}`, CARD);
    const turn = [
      question as Message,
      ...(where === "before" ? steps : []),
      ...card,
      ...(where === "after" ? steps : []),
    ];
    view.show(turn, true);
    view.show([...turn, says("a2", "先这样。")], false);
    await view.connect();
    await settle();
    const text = view.card()?.textContent ?? "";
    expect([round, text.includes("员工会接着做")]).toEqual([round, false]);
    expect(text).toContain("连上后在这里点「继续刚才的事」");
    await view.read(back);
    await settle();
    expect([round, view.asked]).toEqual([round, []]);
    await view.findByRole("button", { name: "继续刚才的事" });
    cleanup();
  }
}, 20_000);

test("a turn this page did not see end well: stopped, waiting for them, or unknown", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  devices = away;
  const at = place();
  // `undefined` 作参数会用默认值，所以这里自己说是翻回来看到的。
  readBackCards.add(at.toolCallId);
  const view = draw(at, "cloud", "c-1", undefined);
  await view.findByText(/连上后在这里点「继续刚才的事」/);
  // 他在这张卡上点了连接也一样：连上是连上，接着做由他按。
  await view.user.click(
    await view.findByRole("button", { name: "重新连接这台电脑" }),
  );
  await view.read(back);
  await settle();
  expect(view.asked).toEqual([]);
  await view.user.click(
    await view.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("a turn that has only just ended is neither spoken for nor left to them until it is known how", async () => {
  devices = away;
  const at = place();
  const view = draw(at, "cloud", "c-1", { how: "checking" });
  await pressConnect(view);
  expect(view.container.textContent).not.toContain("连上后在这里点");
  await view.read(back);
  await view.findByText("「我的笔记本」现在可以用了。");
  await settle();
  expect(view.asked).toEqual([]);
  expect(view.queryByRole("button", { name: "继续刚才的事" })).toBeNull();
  view.turn(ENDED);
  await waitFor(() => expect(view.asked).toEqual([BY_ITSELF]));
});

test("继续 was offered and not pressed: the computer going to sleep and waking does not press it, and the card says so", async () => {
  devices = away;
  const at = place();
  const first = draw(at);
  await first.findByText(/「我的笔记本」不在线/);
  cleanup();
  devices = back;
  const view = draw(at);
  await view.findByRole("button", { name: "继续刚才的事" });
  await view.read(away);
  await view.findByText(/「我的笔记本」不在线/);
  const text = view.container.textContent ?? "";
  expect(text).toContain("连上后在这里点「继续刚才的事」");
  expect(text).not.toContain("员工会接着做");
  await view.read(back);
  await settle();
  expect(view.asked).toEqual([]);
  await view.user.click(
    await view.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(told).toEqual([
    { card: at.toolCallId, conversation: "c-1", byItself: false },
  ]);
});

test("after 暂不 in a conversation the next card there only offers, until they choose to connect or go on", async () => {
  devices = away;
  const one = draw(place());
  await one.user.click(await one.findByRole("button", { name: "暂不" }));
  expect(one.asked).toEqual([WITHOUT_COMPUTER_MESSAGE]);
  cleanup();
  const two = draw(place());
  await two.findByRole("button", { name: "暂不" });
  expect(two.container.textContent).toContain("连上后在这里点「继续刚才的事」");
  await two.read(back);
  await settle();
  expect(two.asked).toEqual([]);
  await two.user.click(
    await two.findByRole("button", { name: "继续刚才的事" }),
  );
  await waitFor(() => expect(two.asked).toEqual([COMPUTER_READY_MESSAGE]));
  cleanup();
});

test("connecting pressed on one card, 暂不 on a later one of the same conversation: the first says nothing", async () => {
  devices = away;
  const at = place();
  const one = draw(at);
  await pressConnect(one);
  cleanup();
  const two = draw(place());
  await two.user.click(await two.findByRole("button", { name: "暂不" }));
  cleanup();
  const again = draw(at);
  await again.findByText(/连上后在这里点「继续刚才的事」/);
  await again.read(back);
  await again.findByRole("button", { name: "继续刚才的事" });
  await settle();
  expect(again.asked).toEqual([]);
  expect(told).toEqual([]);
});

test("暂不 is of one conversation, and connecting from the next card there takes it back", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  devices = away;
  const one = draw(place());
  await one.user.click(await one.findByRole("button", { name: "暂不" }));
  cleanup();
  const elsewhere = draw(place(), "cloud", "c-2");
  await pressConnect(elsewhere);
  await elsewhere.read(back);
  await waitFor(() => expect(elsewhere.asked).toEqual([BY_ITSELF]));
  cleanup();
  devices = away;
  const two = draw(place());
  await two.user.click(
    await two.findByRole("button", { name: "重新连接这台电脑" }),
  );
  await two.read(back);
  await waitFor(() => expect(two.asked).toEqual([BY_ITSELF]));
});

test("暂不 pressed in another tab while the server is being told: nothing is said", async () => {
  devices = away;
  const at = place();
  const view = draw(at);
  await pressConnect(view);
  let answer = () => {};
  useAnswers = new Promise<void>((done) => {
    answer = done;
  });
  await view.read(back);
  await waitFor(() => expect(told).toHaveLength(1));
  await act(async () => {
    localStorage.setItem(
      `xiongbao:connect-choice:${at.toolCallId}`,
      JSON.stringify({ kind: "later" }),
    );
    window.dispatchEvent(new Event("storage"));
    answer();
  });
  await settle();
  expect(view.asked).toEqual([]);
  await view.findByText("「我的笔记本」现在可以用了。");
});

test("what is pressed on the card is told to the server, for their other windows, in the order it was pressed", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  devices = away;
  const at = place();
  const view = draw(at);
  await view.user.click(await view.findByRole("button", { name: "暂不" }));
  await view.user.click(await view.findByRole("button", { name: "重新选择" }));
  await view.user.click(
    await view.findByRole("button", { name: "重新连接这台电脑" }),
  );
  await view.read(back);
  await waitFor(() => expect(told).toHaveLength(1));
  const card = { card: at.toolCallId, conversation: "c-1" };
  const press = expect.any(Number);
  expect(saidOnCard).toEqual([
    { ...card, said: "later" },
    { ...card, said: "connect", press },
  ] as never);
  // It goes on after that very press, so the server can tell it from one in another window.
  expect(told).toEqual([
    expect.objectContaining({
      press: (saidOnCard[1] as { press?: number }).press,
    }),
  ] as never);
});

test("in another window they said no, spoke since, paused the employee or took the task back: this one says nothing, and leaves a button", async () => {
  devices = away;
  notHere = "theirs";
  const at = place();
  const view = draw(at);
  await pressConnect(view);
  await view.read(back);
  await waitFor(() => expect(told).toHaveLength(1));
  await settle();
  expect(view.asked).toEqual([]);
  await view.findByText("「我的笔记本」现在可以用了。");
  await view.findByRole("button", { name: "继续刚才的事" });
  // 又断开再连上，也不再去问一次。
  await view.read(away);
  await view.read(back);
  await settle();
  expect(told).toHaveLength(1);
});

test("the same card in another window has gone on already: this one says so, and once more only when pressed", async () => {
  devices = away;
  notHere = "gone";
  const at = place();
  const view = draw(at);
  await pressConnect(view);
  await view.read(back);
  await waitFor(() =>
    expect(told).toEqual([
      {
        card: at.toolCallId,
        conversation: "c-1",
        byItself: true,
        press: expect.any(Number),
        after: AFTER,
      },
    ] as never),
  );
  await settle();
  expect(view.asked).toEqual([]);
  await view.findByText(/多半已经接着做了.*也可能在你的另一个窗口里/);
  expect(view.queryByRole("button", { name: "继续刚才的事" })).toBeNull();
  // 他看过这句还按的，照说。
  await view.user.click(await view.findByRole("button", { name: "再说一次" }));
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(told.at(-1)).toMatchObject({ byItself: false, again: true });
});

test("the server never answers: the card stops waiting for it, and is left with a button", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
  const limits: number[] = [];
  const timeout = AbortSignal.timeout;
  // 不真的等那么久：到时候就是这样断开的。
  AbortSignal.timeout = (ms) => {
    limits.push(ms);
    return timeout.call(AbortSignal, 50);
  };
  try {
    devices = away;
    silent = "/use";
    const view = draw(place());
    await pressConnect(view);
    await view.read(back);
    expect((await view.findByRole("alert")).textContent).toContain(
      "服务器一直没有回应",
    );
    expect(view.asked).toEqual([]);
    silent = undefined;
    await view.user.click(
      await view.findByRole("button", { name: "继续刚才的事" }),
    );
    await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
    cleanup();

    // 记下选择的那个地址不回话，也不把事情拦住。
    devices = away;
    silent = "/api/devices/cards";
    const next = draw(place());
    await next.user.click(
      await next.findByRole("button", { name: "重新连接这台电脑" }),
    );
    await next.read(back);
    await waitFor(() => expect(next.asked).toEqual([BY_ITSELF]));
    expect(limits.length).toBeGreaterThan(0);
    for (const ms of limits) expect(ms).toBeLessThanOrEqual(10_000);
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("signed out and in again on the same page: what was chosen before is not what they press now", async () => {
  const fresh = {
    id: "d2",
    deviceId: "desktop-2",
    name: "新电脑",
    pairedAt: "2026-12-26T00:00:00.000Z",
    online: true,
    inUse: false,
  };
  for (const connectHere of [true, false]) {
    if (connectHere)
      window.xiongbaoDevice = { version: "0.2.29", deviceId: old.deviceId };
    else delete window.xiongbaoDevice;
    devices = away;
    const at = place();
    const before = draw(at);
    await before.user.click(
      connectHere
        ? await before.findByRole("button", { name: "重新连接这台电脑" })
        : await before.findByRole("link", { name: "去连接另一台" }),
    );
    cleanup();
    forgetSession();
    const after = draw(at);
    await after.findByRole("button", { name: "暂不" });
    await after.read(connectHere ? back : [...away, fresh]);
    await after.findByRole("button", { name: "继续刚才的事" });
    await settle();
    expect(after.asked).toEqual([]);
    expect(told).toEqual([]);
    cleanup();
  }
});

test("the network is down while a computer is removed: it says so in words they can read", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  seats = 1;
  devices = away;
  const view = draw(place());
  await view.user.click(
    await view.findByRole("button", { name: "移除 我的笔记本" }),
  );
  const online = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        there = thereAfter;
        throw new TypeError("Failed to fetch");
      }
      return online(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  let there = true;
  let thereAfter = true;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => there,
  });
  try {
    for (const [connected, after, said] of [
      [false, false, "没有连上服务器，什么都没有改。请看一下网络，再试一次。"],
      // 发出去了，回话断在路上：也许已经移除了。
      [true, true, "和服务器的连接断了，不知道改过来没有。请再试一次。"],
      // 发出去以后，这台电脑自己也断了网。
      [true, false, "和服务器的连接断了，不知道改过来没有。请再试一次。"],
    ] as const) {
      there = connected;
      thereAfter = after;
      await view.user.click(
        await view.findByRole("button", { name: "确认移除" }),
      );
      await waitFor(() =>
        expect(view.getByRole("alert").textContent).toBe(said),
      );
    }
  } finally {
    Reflect.deleteProperty(navigator, "onLine");
  }
  expect(view.getByRole("button", { name: "移除 我的笔记本" })).toBeTruthy();
});

test("a removal confirmed with no network and then cancelled is not sent once the network is back", async () => {
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  seats = 1;
  devices = away;
  const view = draw(place());
  await view.user.click(
    await view.findByRole("button", { name: "移除 我的笔记本" }),
  );
  let there = true;
  let removals = 0;
  const online = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        removals += there ? 1 : 0;
        if (!there) throw new TypeError("Failed to fetch");
      }
      return online(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => there,
  });
  const network = (on: boolean) =>
    act(async () => {
      there = on;
      window.dispatchEvent(new Event(on ? "online" : "offline"));
    });
  try {
    await network(false);
    await view.user.click(view.getByRole("button", { name: "确认移除" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        "没有连上服务器，什么都没有改。请看一下网络，再试一次。",
      ),
    );
    await view.user.click(view.getByRole("button", { name: "取消" }));
  } finally {
    await network(true);
    Reflect.deleteProperty(navigator, "onLine");
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(removals).toBe(0);
  expect(view.getByRole("button", { name: "移除 我的笔记本" })).toBeTruthy();
});

test("asked twice in one turn, it is drawn once", () => {
  const item = (id: string) => ({
    kind: "tool" as const,
    id,
    toolCall: {
      id,
      type: "function" as const,
      function: { name: OFFER_CONNECT_COMPUTER_TOOL, arguments: "{}" },
    },
    result: "ok",
  });
  expect(
    dropRepeatedAppCards([item("a"), item("b")] as never).map(
      (one) => (one as { id: string }).id,
    ),
  ).toEqual(["a"]);
});

test("the address the page opens is the one the client answers", () => {
  const client = readFileSync(
    join(import.meta.dir, "../../desktop-device/src-tauri/src/workspace.rs"),
    "utf8",
  );
  expect(client).toContain(
    `pub const CONNECT_PATH: &str = "${DEVICE_CLIENT_CONNECT_PATH}";`,
  );
  expect(client).toContain("window.xiongbaoDevice=");
  // 「暂不」的那句话，两边写的是同一个名字。
  const page = readFileSync(
    join(import.meta.dir, "../src/lib/devices/this-computer.ts"),
    "utf8",
  );
  for (const side of [client, page])
    expect(side).toContain("xiongbao-device-declined");
});

test("a delayed desktop decline after sign-out does not touch the prior card or send to the server, while a new session's decline still runs", async () => {
  // Positive: same-session decline runs once.
  let sameSession = 0;
  askToConnectThisComputer(() => {
    sameSession += 1;
  });
  window.dispatchEvent(new Event("xiongbao-device-declined"));
  window.dispatchEvent(new Event("xiongbao-device-declined"));
  expect(sameSession).toBe(1);

  // Negative: signing out drops the pending callback and listener for the prior card.
  window.xiongbaoDevice = { version: "0.2.29", deviceId: null };
  const conversation = "conv-declined-guard";
  const view = draw(place(), "cloud", conversation);
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  await waitFor(() => expect(saidOnCard).toHaveLength(1));
  await saidOnCards();
  saidOnCard = [];
  cleanup();
  forgetSession();

  window.dispatchEvent(new Event("xiongbao-device-declined"));
  await settle();
  expect(
    localStorage.getItem(`xiongbao:connect-declined:${conversation}`),
  ).toBeNull();
  expect(saidOnCard).toEqual([]);

  // Positive: next session on the same page receives its own decline callback.
  let nextSession = 0;
  askToConnectThisComputer(() => {
    nextSession += 1;
  });
  window.dispatchEvent(new Event("xiongbao-device-declined"));
  expect(nextSession).toBe(1);
});

test("sayOnCard retries once in the same session, drops queued sends and retries after sign-out, and works for the next session", async () => {
  const sent: { card: string; said: string }[] = [];
  let releaseOld = () => {};
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input instanceof Request ? input.url : input);
      if (init?.method === "POST" && path.endsWith("/api/devices/cards")) {
        const body = JSON.parse(String(init.body)) as {
          card: string;
          said: string;
        };
        sent.push(body);
        if (body.card === "same-1" && sent.length === 1)
          return Response.json({ error: "temporary" }, { status: 500 });
        if (body.card === "old-1") {
          await oldGate;
          return Response.json({ error: "temporary" }, { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({ devices });
    },
    { preconnect: originalFetch.preconnect },
  );

  // Positive: transient failure in the same session retries once.
  postSayOnCard({ card: "same-1", conversation: "c-same", said: "later" });
  await saidOnCards();
  expect(sent.map((item) => item.card)).toEqual(["same-1", "same-1"]);

  // Negative: sign-out before failure/queue settles drops both retry of old-1 and queued old-2.
  postSayOnCard({ card: "old-1", conversation: "c-old", said: "later" });
  postSayOnCard({ card: "old-2", conversation: "c-old", said: "later" });
  await waitFor(() => expect(sent).toHaveLength(3));
  forgetSession();
  releaseOld();
  await saidOnCards();
  expect(sent.map((item) => item.card)).toEqual(["same-1", "same-1", "old-1"]);

  // Positive: the next session sends normally.
  postSayOnCard({ card: "new-1", conversation: "c-new", said: "later" });
  await saidOnCards();
  expect(sent.map((item) => item.card)).toEqual([
    "same-1",
    "same-1",
    "old-1",
    "new-1",
  ]);
});

test("declining collapses verbose permissions and 重新选择 restores them", async () => {
  const view = draw(place());
  await view.findByText("连接以后，员工可以：");
  await view.user.click(view.getByRole("button", { name: "暂不" }));
  expect(view.queryByText("连接以后，员工可以：")).toBeNull();
  expect(view.getByText("先不连接，什么都没有打开。")).toBeTruthy();
  await view.user.click(view.getByRole("button", { name: "重新选择" }));
  expect(await view.findByText("连接以后，员工可以：")).toBeTruthy();
  expect(view.getByRole("link", { name: "去连接电脑" })).toBeTruthy();
});

test("viewport declined bar stays reachable when the declined card is scrolled out of view and reopens it", async () => {
  const at = place(false);
  localStorage.setItem(
    `xiongbao:connect-choice:${at.toolCallId}`,
    JSON.stringify({ kind: "later" }),
  );
  const transcriptMessages: Message[] = [
    { id: "u1", role: "user", content: "帮我看看桌面" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: at.toolCallId,
          type: "function",
          function: { name: OFFER_CONNECT_COMPUTER_TOOL, arguments: "{}" },
        },
      ],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: at.toolCallId,
      content: "对方面前有一张卡片",
    },
    { id: "u2", role: "user", content: WITHOUT_COMPUTER_MESSAGE },
    { id: "a2", role: "assistant", content: "好的，先不用电脑继续。" },
  ];
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => (
          <ConversationProvider ask={() => {}} channelId="c-bar">
            <ChatTranscript messages={transcriptMessages} threadId="t-bar" />
          </ConversationProvider>
        ),
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(deploymentKeys.capabilities(), {
    employeesRunOn: "device",
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ChatRuntimeProvider runtimeUrl="http://localhost/api/runtime">
        <RouterProvider router={router} />
      </ChatRuntimeProvider>
    </QueryClientProvider>,
  );
  // Happy-dom reports zero-sized rects for the card, mimicking a card outside the viewport.
  const bar = await waitFor(() => {
    const found = view.container.querySelector("[data-connect-declined-bar]");
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
  const retry = within(bar).getByRole("button", { name: "重新选择" });
  await userEvent.click(retry);
  await waitFor(() =>
    expect(
      view.container.querySelector("[data-connect-declined-bar]"),
    ).toBeNull(),
  );
  expect(
    JSON.parse(
      localStorage.getItem(`xiongbao:connect-choice:${at.toolCallId}`) ??
        "null",
    ),
  ).toEqual({ kind: "open" });
});
