import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { ApprovalInbox } from "@/components/approvals/inbox";
import { WaitingForYou } from "@/components/approvals/waiting";
import { NeedsYouBoard } from "@/components/needs-you/board";
import {
  ApprovalActions,
  useApprovalDecision,
} from "@/components/tasks/approval-actions";
import { authKeys } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import { fillStorage } from "./full-storage";
import { settleReactWork } from "./settle-react-work";

/**
 * 在对话以外回答员工的提问：断网、登录没了的时候，写好的字还在那个问题下面，由本人再按一次；送到了才清掉，换了账号
 * 看不到（`lib/answer-drafts.ts`）。
 */

const DAY = 24 * 60 * 60 * 1000;
const WORDS = "华东三家，金额按上次的九五折";
let originalFetch: typeof fetch;
let answered: string[] = [];
let respond: () => Response;
let open = true;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { pathname } = new URL(String(input), "http://localhost");
      if (pathname === "/api/approvals")
        return Response.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          // 没有对话的提问：「需要你」看板上点「回答」，就在对话框里答。
          questions: open
            ? [
                {
                  id: "q-1",
                  botId: "ada",
                  channelId: null,
                  threadId: "th-1",
                  question: "报价给哪几家？",
                  why: null,
                  createdAt: new Date().toISOString(),
                },
              ]
            : [],
        });
      if (pathname === "/api/agents") return Response.json({ agents: [] });
      if (pathname.endsWith("/respond")) {
        const answer = respond();
        answered.push(JSON.parse(String(init?.body)).response);
        if (answer.ok) open = false;
        return answer;
      }
      return Response.json({ tasks: [], items: [], suggestions: [] });
    },
    { preconnect() {} },
  );
});
beforeEach(() => {
  answered = [];
  open = true;
  respond = () => {
    throw new TypeError("Failed to fetch");
  };
  localStorage.clear();
  queryClient.clear();
  signIn("alice");
});
afterEach(() => {
  setSystemTime();
  cleanup();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  await GlobalRegistrator.unregister();
});

function signIn(id: string) {
  queryClient.setQueryData(authKeys.currentUser(), {
    id,
    email: `${id}@example.test`,
    role: "user",
    onboarding: null,
  } as never);
}

function BoardCard() {
  const { decide, pending, error } = useApprovalDecision();
  return (
    <>
      <ApprovalActions
        onDecide={decide}
        pending={pending}
        task={{ id: "t", status: "needs_action", pendingApprovalId: "q-1" }}
      />
      {error ? <p role="alert">{error.message}</p> : null}
    </>
  );
}

function show(Screen: () => ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: Screen }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

const places: [string, () => ReactNode, string][] = [
  ["任务看板的卡片", BoardCard, "回答"],
  ["「等你处理」", () => <WaitingForYou />, "发送回答"],
  ["「需要你」看板的对话框", () => <NeedsYouBoard />, "发送回答"],
  ["待审批", () => <ApprovalInbox />, "发送回答"],
];
const user = () => userEvent.setup({ document });

async function answerBox(
  page: ReturnType<typeof show>,
  Screen: () => ReactNode,
): Promise<HTMLTextAreaElement> {
  if (Screen === places[2]?.[1])
    await user().click(await page.findByRole("button", { name: "回答" }));
  return (await page.findByRole("textbox", {
    name: "你的回答",
  })) as HTMLTextAreaElement;
}

for (const [name, Screen, button] of places) {
  for (const [how, lost] of [
    [
      "断网",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    ["登录没了", () => Response.json({ error: "请先登录。" }, { status: 401 })],
  ] as [string, () => Response][])
    test(`${name}：按下时${how}，字还在，离开再回来也在，不自己再发；送到了才清掉`, async () => {
      respond = lost;
      let page = show(Screen);
      await user().type(await answerBox(page, Screen), WORDS);
      await user().click(page.getByRole("button", { name: button }));
      await page.findByRole("alert");
      await waitFor(async () =>
        expect((await answerBox(page, () => null)).value).toBe(WORDS),
      );

      cleanup();
      queryClient.clear();
      signIn("alice");
      answered = [];
      page = show(Screen);
      const back = await answerBox(page, Screen);
      expect(back.value).toBe(WORDS);
      await settleReactWork();
      expect(answered).toEqual([]);

      respond = () => Response.json({ continueHere: false });
      await user().click(page.getByRole("button", { name: button }));
      await waitFor(() => expect(answered).toEqual([WORDS]));
      await waitFor(() => expect(localStorage.length).toBe(0));
    });
}

for (const [name, Screen] of places)
  test(`${name}：浏览器存不下时，框子旁边说关掉就没了；存下了就不说`, async () => {
    const note = /浏览器存不下它/;
    const page = show(Screen);
    const box = await answerBox(page, Screen);
    await user().type(box, "华东");
    expect(page.queryByText(note)).toBeNull();
    const restore = fillStorage();
    try {
      await user().type(box, "三家");
      await page.findByText(note);
      expect(box.value).toBe("华东三家");
    } finally {
      restore();
    }
    await user().type(box, "都要");
    await waitFor(() => expect(page.queryByText(note)).toBeNull());
  });

test("换了账号：看不到上一个人写的；他回来时还在，三十天以后才没有", async () => {
  const Screen = () => <WaitingForYou />;
  const start = Date.now();
  const first = show(Screen);
  await user().type(await answerBox(first, Screen), WORDS);
  for (const [who, later, sees] of [
    ["bob", 0, ""],
    ["alice", 29 * DAY, WORDS],
    ["alice", 31 * DAY, ""],
  ] as const) {
    cleanup();
    queryClient.clear();
    signIn(who);
    setSystemTime(new Date(start + later));
    expect((await answerBox(show(Screen), Screen)).value).toBe(sees);
  }
  expect(localStorage.length).toBe(0);
});
