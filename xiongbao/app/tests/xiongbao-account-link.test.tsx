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
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  linkProblem,
  XiongbaoAccountSection,
} from "@/components/settings/xiongbao-account";
import type { AccountLink } from "@/lib/xiongbao-account/queries";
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
let link = NONE;
/** 读绑定情况要等到什么时候才有答复。 */
let held: Promise<void> | undefined;
let posted: { path: string; body: unknown }[] = [];
let answer: (path: string) => Response = () => Response.json({});

beforeEach(() => {
  queryClient.clear();
  offered = true;
  link = NONE;
  held = undefined;
  posted = [];
  answer = () => Response.json({});
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/capabilities")
        return Response.json({
          xiongbaoAccount: offered ? { only: false } : null,
        });
      if (path === "/api/xiongbao-account/link") {
        await held;
        return Response.json({ link });
      }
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

test("没成的原因只认自己写的那几种", async () => {
  expect(linkProblem("mismatch")).toBe("mismatch");
  for (const other of ["toString", "<b>", "", undefined, 1])
    expect(linkProblem(other)).toBeUndefined();
  const view = draw("mismatch");
  expect((await view.findByRole("alert")).textContent).toContain(
    "中途换了另一个熊宝账号",
  );
});
