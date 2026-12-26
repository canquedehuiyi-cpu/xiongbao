import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { ConversationAllowances } from "@/components/approvals/conversation-allowances";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * What the person allowed for a conversation is shown in that conversation, with a way to turn it
 * off: "Send message on Slack is allowed in this conversation. Turn off".
 */

const originalFetch = globalThis.fetch;
let grants: { id: string; threadId: string; [key: string]: unknown }[] = [];
let lists: Record<string, unknown> = {};
const revoked: string[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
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
          enabled: false,
          requests: [],
          rules: [],
          teamRules: [],
          conversationGrants: grants,
          questions: [],
          ...lists,
        });
      const turnedOff = url.pathname.match(
        /^\/api\/approvals\/conversation-grants\/([^/]+)$/,
      );
      if (turnedOff && init?.method === "DELETE") {
        const id = decodeURIComponent(turnedOff[1] ?? "");
        revoked.push(id);
        grants = grants.filter((grant) => grant.id !== id);
        return Response.json({ revoked: true });
      }
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  grants = [];
  lists = {};
  revoked.length = 0;
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

/** The line can link to 审批与安全, and a `Link` needs a router: the least of one. */
function draw(threadId: string) {
  const root = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <ConversationAllowances threadId={threadId} />,
  });
  const settings = createRoute({
    getParentRoute: () => root,
    path: "/settings/approvals",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

const slackSend = {
  id: "grant-1",
  threadId: "thread-1",
  botId: "assistant",
  toolRef: "composio-slack/SLACK_SEND_MESSAGE",
  effect: "write",
  scope: "composio-slack",
  kind: "sending",
  createdAt: "2026-11-09T10:00:00.000Z",
};

test("a conversation shows what it allows, and 撤销 takes it back", async () => {
  grants = [slackSend];
  const view = draw("thread-1");
  const line = await view.findByRole("region", {
    name: "这段对话里已允许",
  });
  expect(line.textContent).toContain(
    "「Send message（Slack）」在这段对话里已允许。",
  );
  fireEvent.click(
    view.getByRole("button", { name: "撤销：Send message（Slack）" }),
  );
  await waitFor(() => expect(revoked).toEqual(["grant-1"]));
  await waitFor(() =>
    expect(view.queryByRole("region", { name: "这段对话里已允许" })).toBeNull(),
  );
});

test("another conversation's answer isn't shown here", async () => {
  grants = [{ ...slackSend, threadId: "thread-2" }];
  const view = draw("thread-1");
  await settleReactWork();
  await waitFor(() =>
    expect(queryClient.getQueryData(["approvals"])).toBeTruthy(),
  );
  expect(view.queryByRole("region", { name: "这段对话里已允许" })).toBeNull();
});

test("a step on a website says the kind it allows there, not every click", async () => {
  grants = [
    {
      ...slackSend,
      id: "grant-2",
      toolRef: "computer_click",
      scope: "chat.example.com",
    },
  ];
  const view = draw("thread-1");
  const line = await view.findByRole("region", {
    name: "这段对话里已允许",
  });
  expect(line.textContent).toContain(
    "「在 chat.example.com 上对外发送」在这段对话里已允许。",
  );
});

const slackRule = {
  id: "rule-1",
  botId: "*",
  toolRef: "composio-slack/*",
  effect: "*",
  scope: "*",
  behaviour: "allow",
};
const lineOf = async (view: ReturnType<typeof draw>) =>
  (await view.findByRole("region", { name: "这段对话里已允许" })).textContent;

test("with a saved rule allowing the same thing, the line says taking it back here is not enough, which rule it is and where", async () => {
  grants = [slackSend];
  lists = { rules: [slackRule], preferences: { enabled: true } };
  const view = draw("thread-1");
  expect(await lineOf(view)).toContain(
    "只撤销这一项还不够：「Slack 上的任何操作」（所有员工）也允许同样的事，仍然有效。",
  );
  expect(
    view.getByRole("link", { name: "去「审批与安全」改" }).getAttribute("href"),
  ).toBe("/settings/approvals#granted");
  cleanup();
  queryClient.clear();

  // The admin's rule is not theirs to take back, so there is nowhere to send them.
  lists = { teamRules: [slackRule], preferences: { enabled: true } };
  const team = draw("thread-1");
  expect(await lineOf(team)).toContain(
    "只撤销这一项还不够：管理员的团队规则「Slack 上的任何操作」（所有员工）也允许同样的事，仍然有效。",
  );
  expect(team.queryByRole("link")).toBeNull();
});

test("a rule that asks, is about something else, or is switched off by the admin is not said to allow it", async () => {
  grants = [slackSend];
  for (const others of [
    { rules: [{ ...slackRule, behaviour: "ask" }] },
    { rules: [{ ...slackRule, toolRef: "composio-gmail/*" }] },
    { rules: [{ ...slackRule, botId: "somebody-else" }] },
    { rules: [slackRule], team: { customRulesEnabled: false } },
  ]) {
    lists = { ...others, preferences: { enabled: true } };
    const view = draw("thread-1");
    expect(await lineOf(view)).toBe(
      "「Send message（Slack）」在这段对话里已允许。撤销",
    );
    cleanup();
    queryClient.clear();
  }
});

test("with 改动前先问我 off, taking the line back does not promise a question", async () => {
  grants = [slackSend];
  lists = { preferences: { enabled: false } };
  const view = draw("thread-1");
  expect(await lineOf(view)).toContain(
    "你没有打开「改动前先问我」，撤销后平常的改动仍会直接做。",
  );
});
