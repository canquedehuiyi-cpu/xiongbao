import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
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
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PausedWorkNotice } from "@/components/autonomous/paused-work-notice";
import {
  linkProblem,
  XiongbaoAccountSection,
} from "@/components/settings/xiongbao-account";
import type { AccountLink, PausedWork } from "@/lib/xiongbao-account/queries";
import { queryClient } from "@/query-client";
import { settleReactWork } from "./settle-react-work";

/** 设置里的「熊宝账号」一节：先证明原来的账户，回来后看清是哪个账号再确认。 */

beforeAll(() => GlobalRegistrator.register());
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
const NONE: AccountLink = {
  account: null,
  native: false,
  password: true,
  pending: null,
  ssoRequired: false,
};
let offered = true;
/** 部署只留熊宝账号这一种登录。 */
let only = false;
let link = NONE;
let paused: { items: PausedWork[]; canResume: boolean };
/** 读绑定情况要等到什么时候才有答复。 */
let held: Promise<void> | undefined;
let posted: { path: string; body: unknown }[] = [];
let answer: (path: string) => Response = () => Response.json({});

beforeEach(() => {
  queryClient.clear();
  offered = true;
  only = false;
  link = NONE;
  paused = { items: [], canResume: true };
  held = undefined;
  posted = [];
  answer = () => Response.json({});
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/capabilities")
        return Response.json({
          xiongbaoAccount: offered ? { only } : null,
        });
      if (path === "/api/xiongbao-account/link") {
        await held;
        return Response.json({ link });
      }
      if (path === "/api/xiongbao-account/paused-work")
        return Response.json(paused);
      posted.push({ path, body: JSON.parse(String(init?.body)) });
      return answer(path);
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

const left: string[] = [];
const draw = (
  problem?: Parameters<typeof XiongbaoAccountSection>[0]["problem"],
) =>
  render(
    <QueryClientProvider client={queryClient}>
      <XiongbaoAccountSection
        onLeave={(address) => left.push(address)}
        problem={problem}
      />
    </QueryClientProvider>,
  );
const person = () => userEvent.setup({ document });

test("输了密码才去熊宝账号那边登录；密码不对就说明，不离开", async () => {
  const view = draw();
  await person().click(await view.findByRole("button", { name: "绑定" }));
  const dialog = within(await view.findByRole("dialog"));
  const go = dialog.getByRole("button", { name: "去登录熊宝账号" });
  expect((go as HTMLButtonElement).disabled).toBe(true);
  answer = () =>
    Response.json({ error: "密码不对，请再试一次。" }, { status: 403 });
  await person().type(dialog.getByLabelText("这个账户现在的密码"), "wrong");
  await person().click(go);
  expect((await dialog.findByRole("alert")).textContent).toBe(
    "密码不对，请再试一次。",
  );
  expect(left).toEqual([]);

  answer = () => Response.json({ next: "/api/xiongbao-account/start?link=1" });
  await person().click(go);
  await waitFor(() =>
    expect(left).toEqual(["/api/xiongbao-account/start?link=1"]),
  );
  expect(posted.at(-1)).toEqual({
    path: "/api/xiongbao-account/link/start",
    body: { password: "wrong" },
  });
});

test("回来后写明是哪个账号，点了确认才绑", async () => {
  link = { ...NONE, pending: { id: "an-account", userName: "小王" } };
  const view = draw();
  expect((await view.findByText(/要绑定「小王」吗/)).textContent).toContain(
    "不是你自己的账号，请取消",
  );
  expect(posted).toEqual([]);
  answer = () => {
    link = {
      ...NONE,
      account: { userName: "小王", disabled: false, closed: false },
    };
    return Response.json({ account: { userName: "小王" } });
  };
  await person().click(view.getByRole("button", { name: "确认绑定" }));
  await view.findByText(/已绑定「小王」/);
  expect(posted).toEqual([
    {
      path: "/api/xiongbao-account/link/confirm",
      body: { account: "an-account" },
    },
  ]);
  expect(view.queryByRole("button")).toBeNull();
});

test("组织要求单点登录时，不给绑，也不说绑好的能用来登录", async () => {
  link = { ...NONE, ssoRequired: true };
  const fresh = draw();
  await fresh.findByText(/使用单点登录，不能绑定熊宝账号/);
  expect(fresh.queryByRole("button")).toBeNull();
  cleanup();
  queryClient.clear();
  link = {
    ...link,
    account: { userName: "小王", disabled: false, closed: false },
  };
  await draw().findByText(/已绑定「小王」，但你的组织要求使用单点登录/);
});

test("绑着的注销了：说明原来那个不能用了，可以绑新的；只是停用的不给", async () => {
  link = {
    ...NONE,
    account: { userName: "小王", disabled: true, closed: true },
  };
  const view = draw();
  await view.findByText(/原来绑定的「小王」已经注销/);
  await view.findByRole("button", { name: "绑定" });
  cleanup();
  queryClient.clear();
  link = { ...link, pending: { id: "new-account", userName: "小李" } };
  const back = draw();
  await back.findByText(/要绑定「小李」吗/);
  await back.findByRole("button", { name: "确认绑定" });
  cleanup();
  queryClient.clear();
  link = {
    ...NONE,
    account: { userName: "小王", disabled: true, closed: false },
  };
  const disabled = draw();
  await disabled.findByText(/这个熊宝账号停用了/);
  expect(disabled.queryByRole("button")).toBeNull();
});

test("冲突时照服务端的话说，回到没绑的样子", async () => {
  link = { ...NONE, pending: { id: "an-account", userName: "小王" } };
  const view = draw();
  answer = () => {
    link = NONE;
    return Response.json(
      { error: "这个熊宝账号已经属于另一个账户，不能再绑定到这里。" },
      { status: 409 },
    );
  };
  await person().click(await view.findByRole("button", { name: "确认绑定" }));
  expect((await view.findByRole("alert")).textContent).toContain(
    "已经属于另一个账户",
  );
  await view.findByRole("button", { name: "绑定" });
});

test("没接熊宝账号的部署、本来就用熊宝账号建的工作区，不画这一节", async () => {
  offered = false;
  const without = draw();
  await settleReactWork();
  expect(without.container.textContent).toBe("");
  cleanup();
  queryClient.clear();
  offered = true;
  link = { ...NONE, native: true };
  const answered = Promise.withResolvers<void>();
  held = answered.promise;
  const native = draw();
  // 读到之前只留个位置，不闪一下；读到以后整节都没有。
  await waitFor(() =>
    expect(native.container.querySelector("#xiongbao-account")).not.toBeNull(),
  );
  expect(native.container.textContent).toBe("");
  answered.resolve();
  await waitFor(() => expect(native.container.innerHTML).toBe(""));
});

test("本来就用熊宝账号建的工作区，整个账号停用过：等人领的卡列在这一节里，用熊宝登录就能恢复", async () => {
  link = {
    ...NONE,
    native: true,
    account: { userName: "小王", disabled: false, closed: false },
  };
  paused = {
    items: [
      {
        kind: "board_card",
        id: "card-1",
        title: "整理发票",
        instruction: null,
        schedule: null,
        intervalMinutes: null,
        reason: "xiongbao",
        pausedAt: new Date(Date.now() - 3_600_000).toISOString(),
      },
    ],
    canResume: true,
  };
  const view = draw();
  const list = within(await view.findByRole("region", { name: "暂停的任务" }));
  expect(view.container.querySelector("#xiongbao-account")).not.toBeNull();
  // 没有绑定要说。
  expect(view.queryByText("绑定熊宝账号")).toBeNull();
  answer = () => {
    paused = { ...paused, items: [] };
    return Response.json({ nextRunAt: null });
  };
  await person().click(list.getByRole("button", { name: "恢复「整理发票」" }));
  await list.findByText("「整理发票」已恢复，等岗位上的员工来领。");
});

test("没成的原因只认自己写的那几种", async () => {
  expect(linkProblem("mismatch")).toBe("mismatch");
  for (const other of ["toString", "<b>", "", undefined, 1])
    expect(linkProblem(other)).toBeUndefined();
  const view = draw("mismatch");
  expect((await view.findByRole("alert")).textContent).toContain(
    "中途换了另一个熊宝账号",
  );
});

const BOUND_CLOSED: AccountLink = {
  ...NONE,
  account: { userName: "小王", disabled: true, closed: false },
};
const DAILY: PausedWork = {
  kind: "routine",
  id: "routine-1",
  title: "日报",
  instruction: "汇总昨天的进展",
  schedule: { cron: "0 9 * * *", timezone: "Asia/Shanghai" },
  intervalMinutes: null,
  reason: "xiongbao",
  pausedAt: new Date(Date.now() - 3_600_000).toISOString(),
};
const OLD_GOAL: PausedWork = {
  kind: "goal",
  id: "goal-1",
  title: "盯着竞品",
  instruction: null,
  schedule: null,
  intervalMinutes: null,
  reason: "unknown",
  pausedAt: null,
};

test("停用时暂停的任务：写明原因，一件一件恢复，服务端不肯就照它的话说", async () => {
  link = BOUND_CLOSED;
  paused = { items: [DAILY, OLD_GOAL], canResume: true };
  const view = draw();
  const list = within(await view.findByRole("region", { name: "暂停的任务" }));
  list.getByText(/暂停期间错过的不会补做/);
  list.getByText("汇总昨天的进展");
  list.getByText(
    "定时任务 · 0 9 * * *（Asia/Shanghai） · 用熊宝账号登录安排或改过 · 1小时前暂停",
  );
  list.getByText("长期职责 · 看不出是用哪种方式登录安排或改的");
  answer = () => {
    paused = { ...paused, items: [OLD_GOAL] };
    return Response.json({
      nextRunAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
  };
  await person().click(list.getByRole("button", { name: "恢复「日报」" }));
  const status = await list.findByRole("status");
  expect(status.textContent).toBe("「日报」已恢复，下次 2小时后。");
  // 按过的按钮没了，焦点落在结果上，不丢。
  await waitFor(() => expect(document.activeElement).toBe(status));
  expect(posted).toEqual([
    {
      path: "/api/xiongbao-account/paused-work/resume",
      body: { kind: "routine", id: "routine-1" },
    },
  ]);
  await waitFor(() =>
    expect(list.queryByRole("button", { name: "恢复「日报」" })).toBeNull(),
  );
  answer = () =>
    Response.json({ error: "长期职责最多 20 条。" }, { status: 409 });
  await person().click(list.getByRole("button", { name: "恢复「盯着竞品」" }));
  expect((await list.findByRole("alert")).textContent).toBe(
    "没有恢复：长期职责最多 20 条。",
  );
  list.getByText("盯着竞品");
});

test("派给岗位的卡也列出来；原来的登录安排的，写明为什么也停了", async () => {
  link = BOUND_CLOSED;
  paused = {
    items: [
      { ...OLD_GOAL, kind: "board_card", id: "card-1", title: "整理发票" },
      { ...OLD_GOAL, reason: "own" },
    ],
    canResume: true,
  };
  const view = draw();
  const list = within(await view.findByRole("region", { name: "暂停的任务" }));
  list.getByText("派给岗位的卡 · 看不出是用哪种方式登录安排或改的");
  list.getByText(
    "长期职责 · 用原来的方式登录安排的，当时整个账号都登录不了，所以一起暂停",
  );
  answer = () => Response.json({ nextRunAt: null });
  await person().click(list.getByRole("button", { name: "恢复「整理发票」" }));
  await list.findByText("「整理发票」已恢复，等岗位上的员工来领。");
  expect(posted.at(-1)?.body).toEqual({ kind: "board_card", id: "card-1" });
});

test("主动巡检和员工心跳写明隔多久一次；不认识的种类也列出来、也能恢复", async () => {
  link = BOUND_CLOSED;
  const kinds: [kind: string, title: string, every: number | null][] = [
    ["check_in", "主动巡检", 60],
    ["heartbeat", "小财的心跳", 30],
    ["something_new", "以后才有的", null],
  ];
  paused = {
    items: kinds.map(([kind, title, intervalMinutes]) => ({
      ...OLD_GOAL,
      kind,
      id: `${kind}-1`,
      title,
      intervalMinutes,
    })),
    canResume: true,
  };
  const view = draw();
  const list = within(await view.findByRole("region", { name: "暂停的任务" }));
  const why = "看不出是用哪种方式登录安排或改的";
  list.getByText(`主动巡检 · 每隔 60 分钟 · ${why}`);
  list.getByText(`员工心跳 · 每隔 30 分钟 · ${why}`);
  list.getByText(`任务 · ${why}`);
  answer = () => Response.json({ nextRunAt: null });
  for (const [kind, title] of kinds) {
    await person().click(
      list.getByRole("button", { name: `恢复「${title}」` }),
    );
    await waitFor(() =>
      expect(posted.at(-1)?.body).toEqual({ kind, id: `${kind}-1` }),
    );
    await list.findByText(`「${title}」已恢复。`);
  }
});

test("不是用原来的方式登录的，看得到原因但不能恢复；没有暂停的就不画", async () => {
  link = BOUND_CLOSED;
  paused = { items: [DAILY], canResume: false };
  const view = draw();
  await view.findByText(/要恢复请先退出，再用原来的方式登录/);
  expect(view.queryByRole("button")).toBeNull();
  cleanup();
  queryClient.clear();
  only = true;
  const locked = draw();
  await locked.findByText(/这里现在只能用熊宝账号登录，请联系管理员/);
  expect(locked.queryByText(/先退出/)).toBeNull();
  cleanup();
  queryClient.clear();
  only = false;
  paused = { items: [], canResume: true };
  const none = draw();
  await none.findByText(/这个熊宝账号停用了/);
  await settleReactWork();
  expect(none.queryByRole("region", { name: "暂停的任务" })).toBeNull();
});

test("恢复了没有下一次的自动任务：说明一次性的可能已经错过", async () => {
  link = BOUND_CLOSED;
  const once: PausedWork = {
    ...DAILY,
    kind: "automation",
    id: "automation-1",
    title: "发一次公告",
    schedule: null,
  };
  paused = { items: [once], canResume: true };
  answer = () => {
    paused = { ...paused, items: [] };
    return Response.json({ nextRunAt: null });
  };
  const view = draw();
  await person().click(
    await view.findByRole("button", { name: "恢复「发一次公告」" }),
  );
  expect((await view.findByRole("status")).textContent).toContain(
    "一次性的如果已经错过，要重新设时间",
  );
});

test("自主工作那一页说明有几件暂停了，指到设置里；没有就不画", async () => {
  const root = createRootRoute({ component: Outlet });
  const drawNotice = () => {
    const page = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: PausedWorkNotice,
    });
    const settings = createRoute({
      getParentRoute: () => root,
      path: "/settings",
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
  };
  link = BOUND_CLOSED;
  paused = { items: [DAILY, OLD_GOAL], canResume: false };
  const view = drawNotice();
  expect((await view.findByRole("status")).textContent).toContain(
    "有 2 件任务暂停了",
  );
  expect(
    view.getByRole("link", { name: "查看原因和恢复" }).getAttribute("href"),
  ).toBe("/settings#xiongbao-account");
  // 在这一页上打开或删掉一件，数字跟着变，不管是哪种任务的开关。
  paused = { ...paused, items: [OLD_GOAL] };
  await queryClient
    .getMutationCache()
    .build(queryClient, { mutationFn: async () => {} })
    .execute(undefined);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain("有 1 件任务暂停了"),
  );
  cleanup();
  queryClient.clear();
  paused = { items: [], canResume: true };
  const none = drawNotice();
  await waitFor(() =>
    expect(
      queryClient.getQueryData<typeof paused>([
        "xiongbao-account",
        "paused-work",
      ]),
    ).toEqual(paused),
  );
  await settleReactWork();
  expect(none.queryByRole("status")).toBeNull();
});
