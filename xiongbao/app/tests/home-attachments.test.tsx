import "./home-fallback-routing.fixture";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { takeFirstMessage } from "@/components/channels/transcript-messages";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import {
  readPendingStart,
  takeFailedStart,
} from "@/lib/channels/pending-start";
import { Route as HomeRoute } from "@/routes/_authed/_app/index";
import { settleReactWork } from "./settle-react-work";

/**
 * 首页输入框的附件（审计 F10）：和新对话页（`/channel/new`）一样，先放在输入框里，发送时随第一条消息交给开始
 * 对话的流程，对话建好之后再上传。从首页跳到占位页、再到新对话的路上附件不能丢；没开始成，字和附件一起回到
 * 首页。
 */

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:3010" });
  Range.prototype.getBoundingClientRect = () => new DOMRect(8, 8, 1, 16);
});

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  cleanup();
  takeFailedStart();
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
    builtIn: false,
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

function renderHome() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData(agentKeys.list(false), [
    agent({ id: "default", name: "Default", visibility: "public" }),
  ]);
  const rootRoute = createRootRoute({ component: Outlet });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      validateSearch: HomeRoute.options.validateSearch,
      component: HomeRoute.options.component,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/start/$startId",
      component: () => <p>Starting</p>,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => <p>Opened</p>,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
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

type Seen = { url: string; method: string; file?: string };

/** 路由选中 `default`，建对话照常；上传按 `upload` 回答。记下每个写请求。 */
function installFetch(
  upload: () => Response | Promise<Response>,
  /** 路由等它放行才回答：占位页还在时看得到它画的那一条。 */
  gate: Promise<void> = Promise.resolve(),
) {
  const seen: Seen[] = [];
  global.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        const body = init?.body;
        const file =
          body instanceof FormData
            ? (body.get("file") as File | null)?.name
            : undefined;
        seen.push({ url, method, ...(file ? { file } : {}) });
      }
      if (url === "/api/route") {
        await gate;
        return Response.json({
          agentId: "default",
          fallback: false,
          name: "Default",
          reason: "matched",
          viaMention: false,
        });
      }
      if (url === "/api/channels" && method === "POST")
        return Response.json({
          channel: {
            busy: false,
            id: "channel-1",
            lastMessage: null,
            lastMessageAt: null,
            participantIds: ["default"],
            pinned: false,
            threadId: "thread-1",
            title: null,
            unread: false,
          },
        });
      if (url === "/api/channels/channel-1/attachments") return upload();
      if (url === "/api/channels/channel-1" && method === "DELETE")
        return new Response(null, { status: 204 });
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  return seen;
}

function report(name: string) {
  return new File(["季度数字"], name, { type: "text/plain" });
}

function pick(container: HTMLElement, files: File[]) {
  const input = container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement | null;
  if (!input) throw new Error("首页输入框没有选文件的入口");
  fireEvent.change(input, { target: { files } });
}

test("首页输入框有「添加附件」：选的文件放在输入框里，还不上传", async () => {
  const seen = installFetch(() => Response.json({}));
  const view = renderHome();
  await view.findByRole("textbox", { name: "消息" });

  const attach = (await view.findByLabelText("添加附件")) as HTMLButtonElement;
  expect(attach.disabled).toBe(false);
  let opened = false;
  view.container
    .querySelector('input[type="file"]')
    ?.addEventListener("click", () => {
      opened = true;
    });
  fireEvent.click(attach);
  expect(opened).toBe(true);

  pick(view.container, [report("季度报告.txt")]);
  expect(await view.findByLabelText("移除 季度报告.txt")).toBeTruthy();
  await settleReactWork();
  expect(seen).toEqual([]);
});

test("从首页发出：占位页说附件在上传，对话建好后上传，附件随第一条消息走", async () => {
  let release: () => void = () => undefined;
  const seen = installFetch(
    () =>
      Response.json({
        id: "att-1",
        name: "季度报告.txt",
        mimeType: "text/plain",
      }),
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const view = renderHome();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }),
    "整理一下",
  );
  pick(view.container, [report("季度报告.txt")]);
  await view.findByLabelText("移除 季度报告.txt");

  await user.click(await view.findByRole("button", { name: "发送消息" }));

  // 占位页画的那一条说清楚附件正在上传，和新对话页一样。
  await waitFor(() =>
    expect(view.router.state.location.pathname).toMatch(/^\/start\//),
  );
  const startId = view.router.state.location.pathname.split("/")[2] ?? "";
  expect(readPendingStart(startId)?.text).toBe(
    "整理一下\n\n正在上传附件：季度报告.txt",
  );
  release();

  await waitFor(() =>
    expect(view.router.state.location.pathname).toBe("/channel/channel-1"),
  );
  expect(seen.map((request) => request.url)).toContain(
    "/api/channels/channel-1/attachments",
  );
  expect(
    seen.find((request) => request.url.endsWith("/attachments"))?.file,
  ).toBe("季度报告.txt");
  const first = takeFirstMessage("channel-1");
  expect(first?.text).toBe("整理一下");
  expect(first?.attachments?.map((attachment) => attachment.filename)).toEqual([
    "季度报告.txt",
  ]);
});

test("附件传不上去：对话没开始，回到首页时字和附件都还在输入框里", async () => {
  installFetch(() => Response.json({ error: "文件太大了。" }, { status: 413 }));
  const view = renderHome();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }),
    "整理一下",
  );
  pick(view.container, [report("季度报告.txt")]);
  await view.findByLabelText("移除 季度报告.txt");

  await user.click(await view.findByRole("button", { name: "发送消息" }));

  await waitFor(() => {
    expect(view.router.state.location.pathname).toBe("/");
    expect(view.getByRole("alert").textContent).toContain("附件没能上传");
    expect(view.getByRole("textbox", { name: "消息" }).textContent).toBe(
      "整理一下",
    );
  });
  expect(await view.findByLabelText("移除 季度报告.txt")).toBeTruthy();
});

test("回到首页后只选了文件、没打字：之前那条没开始成，也不把选好的文件冲掉", async () => {
  let answer: (response: Response) => void = () => undefined;
  global.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/route")
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = renderHome();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }),
    "先发的那条",
  );
  await user.click(await view.findByRole("button", { name: "发送消息" }));
  await waitFor(() =>
    expect(view.router.state.location.pathname).toMatch(/^\/start\//),
  );
  await view.router.navigate({ to: "/" });
  await view.findByRole("textbox", { name: "消息" });
  pick(view.container, [report("新选的.txt")]);
  await view.findByLabelText("移除 新选的.txt");

  answer(
    Response.json(
      { error: "More than one coworker matches that name.", names: ["A", "B"] },
      { status: 409 },
    ),
  );

  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(view.getByLabelText("移除 新选的.txt")).toBeTruthy();
  expect(takeFailedStart()?.text).toBe("先发的那条");
});
