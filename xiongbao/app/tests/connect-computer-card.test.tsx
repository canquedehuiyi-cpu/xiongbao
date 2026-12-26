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
import { settleReactWork } from "./settle-react-work";

/**
 * 任务要用到自己的电脑时，对话里问一次要不要连接：说清用途、多久、在哪里撤销；可以先不连；连上以后自己接着做。
 * 在设备端的窗口里不用离开对话，也不出现配对码；在普通浏览器里去「电脑与设备」。
 */

const originalFetch = globalThis.fetch;
let originalOpen: typeof window.open;
let devices: Partial<RegisteredDevice>[] = [];
let opened: string[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalOpen = window.open;
});
beforeEach(() => {
  devices = [];
  opened = [];
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  globalThis.fetch = Object.assign(async () => Response.json({ devices }), {
    preconnect: originalFetch.preconnect,
  });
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

test("a paired computer that is away is named, with what to do", async () => {
  devices = [{ ...laptop, online: false }];
  const view = draw(place());
  await view.findByText(/「我的笔记本」不在线。/);
  expect(view.queryByRole("button")).toBeNull();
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
