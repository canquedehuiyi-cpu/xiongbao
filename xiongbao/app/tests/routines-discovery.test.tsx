import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, within } from "@testing-library/react";
import type * as React from "react";
import { RoutineComposerButton } from "@/components/routines/new-routine-button";
import { RoutinesConnectionPage } from "@/components/routines/routines-connection-page";
import { RoutinesList } from "@/components/routines/routines-list";
import { cronFrom, scheduleSentence } from "@/lib/routines/form";
import type { RoutineRecord, RoutinesPage } from "@/lib/routines/queries";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/**
 * Somebody who wants a Bot to do something every morning, and does not know Routines exist, has to
 * be led to the one page where routines are made: from Connections, from an empty list, and from the
 * clock beside a conversation's message box. The sidebar entry is in `app-navigation.test.tsx`.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(() => {
  cleanup();
  queryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function routine(overrides: Partial<RoutineRecord>): RoutineRecord {
  return {
    id: "routine-1",
    agentId: "lead-desk",
    schedule: "Weekdays at 09:00",
    timezone: "Europe/Madrid",
    instruction: "Send me a summary of yesterday's new leads",
    title: "Morning leads",
    channel: {
      id: "conversation-1",
      name: "Lead Desk",
      title: "Leads",
      gone: false,
    },
    enabled: true,
    nextRunAt: "2099-01-01T08:00:00.000Z",
    lastRun: null,
    ...overrides,
  };
}

/** 每个请求的地址，用来说一页没去读什么。 */
let requested: string[] = [];

/** `/api/routines` and `/api/agents` in the shapes the server sends them. `/api/plugins` 读不到。 */
function draw(element: React.ReactNode, page: RoutinesPage) {
  requested = [];
  global.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    requested.push(path);
    if (path.startsWith("/api/plugins"))
      return Response.json({ error: "服务器出错了。" }, { status: 500 });
    if (path.startsWith("/api/routines")) return Response.json(page);
    if (path.startsWith("/api/agents"))
      return Response.json({
        agents: path.includes("hidden=true")
          ? []
          : [{ id: "lead-desk", name: "Lead Desk", avatarSeed: "lead-desk" }],
      });
    return Response.json({});
  }) as unknown as typeof fetch;
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: () => element }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

const SWEEP = { lastSweptAt: new Date().toISOString(), working: true };

test("Connections > Routines says what Routines is and leads to the Routines page", async () => {
  const view = draw(<RoutinesConnectionPage />, {
    routines: [routine({}), routine({ id: "routine-2", enabled: false })],
    sweep: SWEEP,
  });
  expect(
    await view.findByText(
      "定时任务是员工按计划去做的事。每位员工都能帮你设一条。",
    ),
  ).toBeTruthy();
  const row = await view.findByRole("link", { name: /你的定时任务/ });
  // 熊宝的定时任务列表在「自主工作」里（`/routines` 也转到那里）。
  expect(row.getAttribute("href")).toBe("/autonomous?trigger=schedule");
  expect(await within(row).findByText("2 条定时任务，1 条开着。")).toBeTruthy();
  expect(
    view.getByRole("button", { name: "新建定时任务" }).getAttribute("href"),
  ).toBe("/routines/new");
  // No tools listing: nothing here is a tool to grant.
  expect(view.queryByText(/create_routine/)).toBeNull();
});

test("an empty Routines page offers New routine, and a Bot's own page starts it for that Bot", async () => {
  const empty = { routines: [], sweep: SWEEP };
  const page = draw(<RoutinesList />, empty);
  expect(
    (await page.findByRole("button", { name: "新建定时任务" })).getAttribute(
      "href",
    ),
  ).toBe("/routines/new");
  cleanup();
  queryClient.clear();

  const botPage = draw(<RoutinesList agentId="lead-desk" />, empty);
  expect(await botPage.findByText("这位员工还没有定时任务")).toBeTruthy();
  expect(
    (await botPage.findByRole("button", { name: "新建定时任务" })).getAttribute(
      "href",
    ),
  ).toBe("/routines/new?agentId=lead-desk");
});

test("the Routines page says which Bot each routine belongs to", async () => {
  const view = draw(<RoutinesList />, {
    routines: [routine({})],
    sweep: SWEEP,
  });
  const bot = await view.findByRole("link", { name: /Lead Desk/ });
  expect(bot.getAttribute("href")).toBe("/bots/lead-desk/routines");
});

test("the clock beside the message box opens New routine for this Bot, posting here", async () => {
  const view = draw(
    <RoutineComposerButton agentId="lead-desk" channelId="conversation-1" />,
    { routines: [], sweep: SWEEP },
  );
  const clock = await view.findByRole("button", { name: "设一条定时任务" });
  expect(clock.getAttribute("href")).toBe(
    "/routines/new?agentId=lead-desk&channelId=conversation-1",
  );
});

test("the schedule picker writes the cron it reads back in words", () => {
  const at = { time: "09:00", weekday: "1", monthDay: "1" };
  const cases = [
    [{ ...at, repeat: "weekdays" }, "0 9 * * 1-5", "每个工作日 09:00"],
    [{ ...at, repeat: "daily", time: "18:30" }, "30 18 * * *", "每天 18:30"],
    [
      { ...at, repeat: "weekly", weekday: "5", time: "00:15" },
      "15 0 * * 5",
      "每周五 00:15",
    ],
    [
      { ...at, repeat: "monthly", monthDay: "22", time: "12:00" },
      "0 12 22 * *",
      "每月 22 日 12:00",
    ],
    [{ ...at, repeat: "hourly" }, "0 * * * *", "每小时整点"],
  ] as const;
  for (const [schedule, cron, words] of cases) {
    expect(cronFrom(schedule)).toBe(cron);
    expect(scheduleSentence(schedule)).toBe(words);
  }
});

/*
 * 终审 #59：团队版管理员在这一页下面多一节团队设置，它读应用列表，读不到时整节不画。上半页不读应用列表，所以
 * 读不到要在这里说一句。没有那一节的人（成员、个人版）不去读应用列表，也就没有这句。
 */
test("the team settings below Routines say so when the app list can't be read", async () => {
  const view = draw(
    <RoutinesConnectionPage>
      <span>团队设置一节</span>
    </RoutinesConnectionPage>,
    { routines: [routine({})], sweep: SWEEP },
  );
  expect(
    await view.findByText(
      "读不到这个应用的团队设置。请刷新页面。",
      {},
      { timeout: 5000 },
    ),
  ).toBeTruthy();
});

test("without team settings, Routines never reads the app list", async () => {
  const view = draw(<RoutinesConnectionPage />, {
    routines: [routine({})],
    sweep: SWEEP,
  });
  expect(await view.findByText("1 条定时任务，开着。")).toBeTruthy();
  expect(requested.some((path) => path.startsWith("/api/plugins"))).toBe(false);
  expect(view.queryByText(/读不到这个应用的团队设置/)).toBeNull();
});
