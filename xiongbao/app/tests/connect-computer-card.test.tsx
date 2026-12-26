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
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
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
import { type CardPlace, sawAsked } from "@/lib/copilot/carry-on";
import { ConversationProvider } from "@/lib/copilot/conversation";
import { deploymentKeys } from "@/lib/deployment/queries";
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
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input instanceof Request ? input.url : input);
      if (init?.method) requests.push(`${init.method} ${path}`);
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
      if (init?.method === "DELETE") {
        devices = devices.filter((device) => !path.endsWith(`/${device.id}`));
        return Response.json({ ok: true });
      }
      if (init?.method === "POST" && path.endsWith("/use")) {
        await useAnswers;
        return refuseUse
          ? Response.json({ error: refuseUse }, { status: 409 })
          : new Response(null, { status: 204 });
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
/** 员工当着他的面问的。`readBack` 是翻回来看到的：刷新过、重新登录过，页面没有看见员工问。 */
const place = (latest = true, readBack = false): CardPlace => {
  const toolCallId = `computer-${++calls}`;
  if (!readBack) sawAsked(toolCallId);
  return { toolCallId, latest };
};

function draw(at?: CardPlace, employeesRunOn: "cloud" | "device" = "cloud") {
  const asked: string[] = [];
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
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ConversationProvider ask={(text) => asked.push(text)} channelId="c-1">
        <RouterProvider router={router as never} />
      </ConversationProvider>
    </QueryClientProvider>,
  );
  return {
    ...view,
    asked,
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

test("once the computer is there the task goes on by itself, once", async () => {
  const view = draw(place());
  await view.findByRole("button", { name: "暂不" });
  await view.read([{ ...laptop, online: true }]);
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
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

const old = { ...laptop, pairedAt: "2026-12-01T00:00:00.000Z" };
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
  expect(text).toContain("员工会接着做。换了电脑，就连接这台。");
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
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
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
  expect(requests).toEqual(["DELETE /api/devices/d1"]);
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

test("nothing chosen, the old computer switched on again carries on, as the card says", async () => {
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await view.findByRole("link", { name: "去连接另一台" });
  await view.read([{ ...old, online: true }]);
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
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

test("on such a card, connecting this computer from it is asking again: the task goes on by itself", async () => {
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
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("in a conversation: what the Bot asked while the page was open goes on by itself, what the history holds waits", async () => {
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
    await view.findByText(/就是这台电脑，现在没有连上服务器/);
    devices = [{ ...laptop, online: true }];
    await act(() =>
      queryClient.invalidateQueries({ queryKey: deviceKeys.list() }),
    );
    if (wasHere)
      await waitFor(() => expect(asked).toEqual([COMPUTER_READY_MESSAGE]));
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
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
  expect(uses()).toHaveLength(1);
  expect(view.container.textContent).toContain(
    "「新电脑」连接好了，员工接着做刚才的事。",
  );
});

test("when the server did not take the choice nothing is said for the person, and they can press again", async () => {
  refuseUse = "「我的笔记本」刚刚断开了，等它连上再试。";
  devices = [{ ...old, online: false }];
  const view = draw(place());
  await view.findByRole("link", { name: "去连接另一台" });
  await view.read([{ ...old, online: true }]);
  await view.findByRole("alert");
  expect(view.container.textContent).toContain(refuseUse);
  expect(view.asked).toEqual([]);
  refuseUse = undefined;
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
  const view = draw(place());
  await view.findByRole("link", { name: "去连接另一台" });
  await view.read([{ ...old, online: true }]);
  await waitFor(() => expect(uses()).toHaveLength(1));
  cleanup();
  await act(async () => answer());
  await settleReactWork();
  expect(view.asked).toEqual([]);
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
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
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
  await waitFor(() => expect(back.asked).toEqual([COMPUTER_READY_MESSAGE]));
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
  await waitFor(() => expect(back.asked).toEqual([COMPUTER_READY_MESSAGE]));
});

test("a choice made in another tab of this browser counts here", async () => {
  devices = [{ ...old, online: false }];
  const at = place();
  const view = draw(at);
  await view.findByRole("button", { name: "暂不" });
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
  await waitFor(() => expect(view.asked).toEqual([COMPUTER_READY_MESSAGE]));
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
