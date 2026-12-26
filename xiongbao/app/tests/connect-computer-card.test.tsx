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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  DEVICE_CLIENT_CONNECT_PATH,
  OFFER_CONNECT_COMPUTER_TOOL,
} from "@xiongbao/shared/connect-computer";
import { ServerToolLine } from "@/components/channels/chat-transcript";
import {
  COMPUTER_READY_MESSAGE,
  WITHOUT_COMPUTER_MESSAGE,
} from "@/components/channels/connect-computer-card";
import { dropRepeatedAppCards } from "@/components/channels/tool-activity";
import type { CardPlace } from "@/lib/copilot/carry-on";
import { ConversationProvider } from "@/lib/copilot/conversation";
import { deploymentKeys } from "@/lib/deployment/queries";
import { deviceKeys, type RegisteredDevice } from "@/lib/devices/queries";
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

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalOpen = window.open;
});
beforeEach(() => {
  devices = [];
  seats = undefined;
  requests = [];
  opened = [];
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
      if (init?.method === "DELETE") {
        devices = devices.filter((device) => !path.endsWith(`/${device.id}`));
        return Response.json({ ok: true });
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
const place = (latest = true): CardPlace => ({
  toolCallId: `computer-${++calls}`,
  latest,
});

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
  expect(text).toContain("一直有效，随时可以在「电脑与设备」里移除这台电脑");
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
  expect(text).toContain("一直有效，随时可以在「电脑与设备」里移除这台电脑");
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
  const remove = await view.findByRole("button", {
    name: "移除「我的笔记本」",
  });
  expect(view.queryByRole("button", { name: "连接这台电脑" })).toBeNull();
  expect(view.getByRole("button", { name: "暂不" })).toBeTruthy();
  const text = view.container.textContent ?? "";
  expect(text).toContain("你的套餐最多连接 1 台电脑，不在线的也算。");
  expect(text).toContain("移除后，那台电脑要重新连接才能再用。");
  expect(text).not.toContain("就连接这台。");
  expect(requests).toEqual([]);

  await view.user.click(remove);
  await view.user.click(
    await view.findByRole("button", { name: "连接这台电脑" }),
  );
  expect(requests).toEqual(["DELETE /api/devices/d1"]);
  // 输入框下面那行还写着旧电脑的名字，要跟着再读一次。
  expect(view.stale(sidebarKeys.of({ threadId: "t1" }))).toBe(true);
  expect(opened).toEqual([DEVICE_CLIENT_CONNECT_PATH]);
  expect(view.asked).toEqual([]);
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
  // 在设备端自己的窗口里点「暂不」，页面不会知道：一直没有这台电脑，就是没有连。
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
});
