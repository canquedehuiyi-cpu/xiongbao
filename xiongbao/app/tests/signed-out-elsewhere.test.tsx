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
  redirect,
} from "@tanstack/react-router";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import { settleReactWork } from "./settle-react-work";

/*
 * 登录在别处被收回：服务器断开这个页面的实时连接，页面问一句自己是谁，不在了就回到登录页，不留在旧内容上一直重连。
 */

const sockets: { onclose: (() => void) | null; close(): void }[] = [];
class ServerSocket {
  onclose: (() => void) | null = null;
  constructor() {
    sockets.push(this);
  }
  close() {}
}
const originalFetch = globalThis.fetch;
let originalWebSocket: typeof WebSocket;
/** `/api/me` 现在怎么答。 */
let me: () => Response;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://127.0.0.1:3010" });
  originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  sockets.length = 0;
  me = () => Response.json({ user: { id: "u", email: "u@example.test" } });
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    String(input).endsWith("/api/me")
      ? me()
      : Response.json({})) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

async function openPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/channel",
    // 跟 `_authed` 一样的门。
    beforeLoad: async () => {
      if (!(await queryClient.ensureQueryData(currentUserQueryOptions())))
        throw redirect({ to: "/sign" });
    },
    component: function Page() {
      useChannelEvents();
      return <p>员工的旧消息</p>;
    },
  });
  const sign = createRoute({
    getParentRoute: () => root,
    path: "/sign",
    component: () => <p>登录页</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, sign]),
    history: createMemoryHistory({ initialEntries: ["/channel"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(sockets).toHaveLength(1));
  return { router, view };
}
const drop = () => act(async () => sockets.at(-1)?.onclose?.());

test("登录被收回了：旧页面回到登录页，旧消息不再显示，也不再重连", async () => {
  const { router, view } = await openPage();
  me = () => new Response(null, { status: 401 });
  await drop();
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign"));
  await waitFor(() => expect(view.queryByText("登录页")).not.toBeNull());
  expect(view.queryByText("员工的旧消息")).toBeNull();
  await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
  expect(sockets).toHaveLength(1);
});

test.each([
  ["只是断线，登录还在", () => Response.json({ user: { id: "u" } })],
  ["服务器正在重启，问不到", () => new Response(null, { status: 503 })],
])("%s：留在原来的页面，自己重连", async (_name, answer) => {
  const { router } = await openPage();
  me = answer;
  await drop();
  await waitFor(() => expect(sockets).toHaveLength(2));
  expect(router.state.location.pathname).toBe("/channel");
});
