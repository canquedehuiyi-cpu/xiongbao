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
import { cleanup, render, waitFor } from "@testing-library/react";
import { approvalContent } from "@xiongbao/shared/tool-name";
import { ApprovalDetail } from "@/components/approvals/approval-detail";
import { ApprovalInbox } from "@/components/approvals/inbox";
import { InlineApproval } from "@/components/approvals/inline-approval";
import type { ApprovalInboxData } from "@/lib/approvals";
import { settleReactWork } from "./settle-react-work";

/*
 * 命令审批在决定之前就看得到要执行什么（线上审计 P1「命令审批可读」）。
 *
 * 以前对话里的卡片只写「执行命令（在 workspace 中）」，命令本身要等拒绝以后才在那一步里看到；审批列表画的是
 * 一段 JSON；详情页只给外部员工画原文。现在三处画同一块「要执行的内容」：命令原文、在哪里执行、超时。
 * 内容是服务端已经脱敏的参数（`approvalArgsPreview`），界面只读，没有可以改写的输入框。
 *
 * 审批、员工、当前用户在 HTTP 边界上造；卡片、审批列表和详情页是真的组件。
 */

type Request = ApprovalInboxData["requests"][number];

const COMMAND = "npm run build && cp -r dist /workspace/out";

const onComputer: Request = {
  id: "cmd-1",
  status: "pending",
  createdAt: new Date().toISOString(),
  action: {
    botId: "bot-1",
    toolRef: "computer_run_command",
    effect: "write",
    scope: "workspace",
    threadId: "thread-1",
    toolCallId: "call-cmd-1",
    args: { command: COMMAND, timeoutMs: 300000 },
    target: null,
    policy: {
      behaviour: "ask",
      source: "default",
      reason: "运行命令前先问你。",
    },
  },
};

const onHostFolder: Request = {
  id: "cmd-2",
  status: "pending",
  createdAt: new Date().toISOString(),
  action: {
    botId: "bot-1",
    toolRef: "host/run_command",
    effect: "write",
    scope: "host-grant-1",
    threadId: "thread-1",
    toolCallId: "call-cmd-2",
    args: {
      command: "ls -la",
      relativePath: "reports",
      grantId: "host-grant-1",
      actorId: "me",
      botId: "bot-1",
    },
    target: {
      grantId: "host-grant-1",
      displayName: "工作资料",
      relativePath: "reports",
      command: "ls -la",
    },
    policy: {
      behaviour: "ask",
      source: "default",
      reason: "运行命令前先问你。",
    },
  },
};

const clickOnPage: Request = {
  id: "click-1",
  status: "pending",
  createdAt: new Date().toISOString(),
  action: {
    botId: "bot-1",
    toolRef: "computer_type",
    effect: "write",
    scope: "example.com",
    threadId: "thread-1",
    toolCallId: "call-click-1",
    args: { ref: "e4", text: "你好" },
    target: null,
    policy: { behaviour: "ask", source: "default", reason: "填写前先问你。" },
  },
};

/** The same two on one of the person's own computers, which the server names. */
const onTheirs = [onComputer, clickOnPage].map((request) => ({
  ...request,
  id: `${request.id}-theirs`,
  action: {
    ...request.action,
    toolCallId: `${request.action.toolCallId}-theirs`,
    computer: "「办公室」",
  },
})) satisfies Request[];

const requests = [onComputer, onHostFolder, clickOnPage, ...onTheirs];
/** Every decision a card sent, by approval id. */
const decided: string[] = [];
let originalFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      "http://localhost",
    );
    if (url.pathname === "/api/approvals")
      return Response.json({
        enabled: true,
        requests,
        rules: [],
        teamRules: [],
        questions: [],
      });
    const one = requests.find(
      (request) => url.pathname === `/api/approvals/${request.id}`,
    );
    if (one) return Response.json(one);
    const decision = requests.find(
      (request) => url.pathname === `/api/approvals/${request.id}/decision`,
    );
    if (decision) {
      decided.push(decision.id);
      return Response.json({ ...decision, status: "approved" });
    }
    if (url.pathname === "/api/me")
      return Response.json({
        user: {
          id: "me",
          role: "user",
          email: "me@example.test",
          name: "小熊",
        },
      });
    if (url.pathname === "/api/agents")
      return Response.json({
        agents: [{ id: "bot-1", name: "代码熊", avatarSeed: "bot-1" }],
      });
    if (url.pathname === "/api/computers/host-access")
      return Response.json({ folders: [] });
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  }) as typeof fetch;
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

function card(toolCallId: string) {
  return render(
    <QueryClientProvider client={client()}>
      <InlineApproval
        fallback={<span>工具行</span>}
        threadId="thread-1"
        toolCallId={toolCallId}
      />
    </QueryClientProvider>,
  );
}

function detail(id: string) {
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/approvals",
    component: () => <ApprovalDetail id={id} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/approvals"] }),
  });
  return render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** The block every surface draws, read as its labelled lines. */
function contentOf(root: ParentNode, id: string) {
  const block = root.querySelector(
    `[data-approval-content="${id}"]`,
  ) as HTMLElement | null;
  expect(block).not.toBeNull();
  return block as HTMLElement;
}

test("the card in the conversation shows the command and its timeout before anyone decides", async () => {
  const view = card("call-cmd-1");
  await view.findByRole("region", { name: "等你批准" });
  const block = contentOf(view.container, "cmd-1");
  expect(block.textContent).toContain("命令");
  expect(block.querySelector("pre")?.textContent).toBe(COMMAND);
  /*
   * Not where it runs: the same tool runs on the Bot's own computer, on the person's paired
   * computer, or in their current project's folder, and the approval does not say which. A wrong
   * place on an approval is worse than none.
   */
  expect(block.textContent).not.toContain("执行位置");
  expect(block.textContent).not.toContain("员工自己的电脑");
  expect(block.textContent).toContain("超时");
  expect(block.textContent).toContain("5 分钟");
  // Read-only: nothing on the card edits what was asked.
  expect(block.querySelector("input, textarea, [contenteditable]")).toBeNull();
});

test("on one of the person's own computers, every place an approval is shown says which", async () => {
  const command = card("call-cmd-1-theirs");
  await command.findByText("在 你的电脑「办公室」 上执行命令");
  expect(contentOf(command.container, "cmd-1-theirs").textContent).toContain(
    "执行位置你的电脑「办公室」",
  );
  cleanup();
  const typing = card("call-click-1-theirs");
  await typing.findByText(/（电脑「办公室」）$/);
  cleanup();

  const list = render(
    <QueryClientProvider client={client()}>
      <ApprovalInbox />
    </QueryClientProvider>,
  );
  await waitFor(() => {
    for (const { id } of onTheirs)
      expect(contentOf(list.container, id).textContent).toContain("「办公室」");
  });
  cleanup();
  const page = detail("click-1-theirs");
  await waitFor(() => {
    expect(contentOf(page.container, "click-1-theirs").textContent).toStartWith(
      "电脑「办公室」",
    );
  });
});

test("a command in a folder on the person's computer names the folder and the sub-folder", async () => {
  const view = card("call-cmd-2");
  await view.findByRole("region", { name: "等你批准" });
  const block = contentOf(view.container, "cmd-2");
  expect(block.querySelector("pre")?.textContent).toBe("ls -la");
  expect(block.textContent).toContain(
    "你电脑上的文件夹「工作资料」里的 reports",
  );
  // The grant's ids and who asked are handles, not something to approve.
  expect(block.textContent).not.toContain("host-grant-1");
  expect(block.textContent).not.toContain("actorId");
  // Asked without write access: the person sees it is read-only.
  expect(block.textContent).toContain("只读");
});

test("a folder command that asks to write says so before anyone decides", () => {
  const writable = approvalContent({
    ...onHostFolder.action,
    args: {
      ...(onHostFolder.action.args as Record<string, unknown>),
      writable: true,
    },
  });
  expect(writable).toMatchObject({
    kind: "command",
    access: "可以修改文件夹里的文件",
  });
  const readOnly = approvalContent(onHostFolder.action);
  expect(readOnly).toMatchObject({ kind: "command", access: "只读" });
  // A command on the Bot's own computer has no such mode.
  expect(
    approvalContent({
      toolRef: "computer_run_command",
      scope: "workspace",
      args: { command: "ls" },
    }),
  ).not.toHaveProperty("access");
});

test("another action's details are there to open, not spread over the card", async () => {
  const view = card("call-click-1");
  await view.findByRole("region", { name: "等你批准" });
  const block = contentOf(view.container, "click-1");
  const folded = block.closest("details") ?? block.querySelector("details");
  expect(folded).not.toBeNull();
  expect(folded?.open).toBe(false);
  expect(block.textContent).toContain("你好");
  expect(block.textContent).not.toContain("e4");
});

test("Enter on 查看具体内容 opens the details and decides nothing", async () => {
  const view = card("call-click-1");
  await view.findByRole("region", { name: "等你批准" });
  const block = contentOf(view.container, "click-1");
  const summary = (block.closest("details") ?? block).querySelector(
    "summary",
  ) as HTMLElement;
  summary.focus();
  expect(document.activeElement).toBe(summary);
  const enter = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    bubbles: true,
    cancelable: true,
  });
  summary.dispatchEvent(enter);
  await settleReactWork();
  expect(decided).toEqual([]);
  // The browser's own Enter on a summary (opening it) is not taken away.
  expect(enter.defaultPrevented).toBe(false);
});

test("the approvals list shows the same command block instead of raw JSON", async () => {
  const view = render(
    <QueryClientProvider client={client()}>
      <ApprovalInbox />
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(
      view.container.querySelector('[data-approval-content="cmd-1"]'),
    ).not.toBeNull();
  });
  const block = contentOf(view.container, "cmd-1");
  expect(block.querySelector("pre")?.textContent).toBe(COMMAND);
  expect(view.container.textContent).not.toContain('"command":');
  expect(view.container.textContent).not.toContain('"timeoutMs"');
});

test("the detail page shows the command a Bot of ours asks to run", async () => {
  const view = detail("cmd-1");
  await waitFor(() => {
    expect(
      view.container.querySelector('[data-approval-content="cmd-1"]'),
    ).not.toBeNull();
  });
  const block = contentOf(view.container, "cmd-1");
  expect(block.querySelector("pre")?.textContent).toBe(COMMAND);
});
