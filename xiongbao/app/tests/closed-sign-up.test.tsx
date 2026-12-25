import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SignUpInput } from "@/lib/auth/client";
import {
  invitationFrom,
  keepInvitation,
  keptInvitation,
} from "@/lib/auth/invitation";
import { signInRefusal } from "@/lib/auth/sign-in-refusal";
import { queryClient } from "@/query-client";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 关闭公开注册以后，页面上的几件事：登录页不给注册入口、邀请链接能注册、协议要勾选、新版协议要重新同意、
 * 管理员发邀请、自己注销账号。服务器那一头在 `server/tests/sign-up-closed.integration.test.ts` 里测。
 */

const realAuthClient = { ...(await import("@/lib/auth/client")) };
let signedUp: SignUpInput[] = [];
/** 每次交给第三方登录的两个回跳地址：成功的和被拒的。 */
let sentAway: (string | undefined)[][] = [];
mock.module("@/lib/auth/client", () => ({
  ...realAuthClient,
  signUpWithEmail: async (input: SignUpInput) => {
    signedUp.push(input);
    throw new Error("测试里不真的注册");
  },
  signInWith: async (
    _provider: string,
    _start: unknown,
    callbackURL?: string,
    errorCallbackURL?: string,
  ) => {
    sentAway.push([callbackURL, errorCallbackURL]);
  },
}));
const { routeTree } = await import("@/routeTree.gen");

const PUBLISHED = {
  published: true,
  version: "测试版本 1",
  effectiveDate: "2026-12-01",
  operator: {
    name: "测试用运营主体",
    address: "测试用地址",
    contactEmail: null,
    contactPhone: "测试用电话",
  },
  icpNumber: "测试用备案号",
  policeNumber: null,
};

const originalFetch = globalThis.fetch;
const originalSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  signedUp = [];
  sentAway = [];
  sessionStorage.clear();
});
afterEach(async () => {
  cleanup();
  await settleReactWork();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  mock.module("@/lib/auth/client", () => realAuthClient);
  await settleReactWork();
  globalThis.WebSocket = originalSocket;
  GlobalRegistrator.unregister();
});

type Call = { at: string; body: unknown };

/** 走真实路由树，读取全部由 `answers` 回答（「方法 路径」），没写的回 404。 */
function open(
  href: string,
  answers: Record<string, () => Response>,
): {
  calls: Call[];
  user: ReturnType<typeof userEvent.setup>;
  at: () => string;
} & ReturnType<typeof render> {
  const calls: Call[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      const at = `${init?.method ?? "GET"} ${path}`;
      calls.push({
        at,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return (
        answers[at]?.() ??
        Response.json({ error: "not served" }, { status: 404 })
      );
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [href] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    calls,
    user: userEvent.setup({ document }),
    at: () => router.state.location.href,
  };
}

const signedOut = (
  capabilities: object = {},
  legal: object = { published: false },
) => ({
  "GET /api/me": () => Response.json({ error: "no" }, { status: 401 }),
  "GET /api/capabilities": () =>
    Response.json({
      authProviders: [],
      ssoConfigured: false,
      ssoRequired: false,
      emailPassword: true,
      openSignUp: false,
      ...capabilities,
    }),
  "GET /api/legal": () => Response.json(legal),
});

const INVITED = "/sign?invited=new%40team.test#invitation=the-code";

describe("登录页", () => {
  test("关闭公开注册时没有注册入口，写明去要邀请", async () => {
    const view = open("/sign", signedOut());
    await view.findByText("还没有账号？请向管理员要一个邀请链接。");
    expect(view.queryByRole("button", { name: "注册" })).toBeNull();
    expect(view.getByRole("button", { name: "登录" })).toBeTruthy();
  });

  test("开放注册时两个入口都在", async () => {
    const view = open("/sign", signedOut({ openSignUp: true }));
    await view.findByRole("button", { name: "注册" });
    expect(view.queryByText(/邀请链接/)).toBeNull();
  });

  test("服务器没说开不开放，当作不开放", async () => {
    const view = open("/sign", signedOut({ openSignUp: undefined }));
    await view.findByText(/请向管理员要一个邀请链接/);
    expect(view.queryByRole("button", { name: "注册" })).toBeNull();
  });

  test("邀请链接直接到注册，邮箱改不了，邀请码随注册一起交上去", async () => {
    const view = open(INVITED, signedOut());
    const email = (await view.findByLabelText("邮箱")) as HTMLInputElement;
    expect(email.value).toBe("new@team.test");
    expect(email.readOnly).toBe(true);
    await view.user.type(view.getByLabelText("你的名字"), "小王");
    await view.user.type(view.getByLabelText("密码"), "long-enough");
    await view.user.click(view.getByRole("button", { name: "创建我的账户" }));
    await waitFor(() => expect(signedUp).toHaveLength(1));
    expect(signedUp[0]).toEqual({
      name: "小王",
      email: "new@team.test",
      password: "long-enough",
      invitation: "the-code",
    });
  });

  test("在登录那一半填过别的邮箱，注册用的还是邀请的那个", async () => {
    const view = open(INVITED, signedOut());
    await view.user.click(await view.findByRole("button", { name: "登录" }));
    const email = view.getByLabelText("邮箱") as HTMLInputElement;
    expect(email.readOnly).toBe(false);
    await view.user.clear(email);
    await view.user.type(email, "other@team.test");
    await view.user.click(view.getByRole("button", { name: "注册" }));
    expect((view.getByLabelText("邮箱") as HTMLInputElement).value).toBe(
      "new@team.test",
    );
    await view.user.type(view.getByLabelText("你的名字"), "小王");
    await view.user.type(view.getByLabelText("密码"), "long-enough");
    await view.user.click(view.getByRole("button", { name: "创建我的账户" }));
    await waitFor(() => expect(signedUp).toHaveLength(1));
    expect(signedUp[0]?.email).toBe("new@team.test");
  });

  test("带着邀请去第三方登录被拒，回来邀请还在，写明该用哪个邮箱", async () => {
    const github = { authProviders: ["github"] };
    const view = open(
      "/sign?redirect=%2Ftasks%2F1&invited=new%40team.test#invitation=the-code",
      signedOut(github),
    );
    await view.user.click(await view.findByRole("button", { name: /GitHub/ }));
    await waitFor(() => expect(sentAway).toHaveLength(1));
    const refusedTo = new URL(sentAway[0]?.[1] ?? "");
    // 邀请码不进地址，只留在这个标签页里。
    expect(refusedTo.href).not.toContain("the-code");
    expect(refusedTo.searchParams.get("redirect")).toBe("/tasks/1");
    cleanup();
    queryClient.clear();

    const back = open(
      `${refusedTo.pathname}${refusedTo.search}&error=signup_closed`,
      signedOut(github),
    );
    await back.findByText(/请改用 new@team.test 登录/);
    await back.user.type(back.getByLabelText("你的名字"), "小王");
    await back.user.type(back.getByLabelText("密码"), "long-enough");
    await back.user.click(back.getByRole("button", { name: "创建我的账户" }));
    await waitFor(() => expect(signedUp).toHaveLength(1));
    expect(signedUp[0]).toMatchObject({
      email: "new@team.test",
      invitation: "the-code",
    });
  });

  test("没带邀请去第三方登录，不会捡起以前留下的邀请", async () => {
    keepInvitation({ email: "old@team.test", code: "old-code" });
    const view = open("/sign", signedOut({ authProviders: ["github"] }));
    await view.user.click(await view.findByRole("button", { name: /GitHub/ }));
    await waitFor(() => expect(sentAway).toHaveLength(1));
    expect(keptInvitation()).toBeNull();
    sessionStorage.setItem("xiongbao.invitation", "不是 JSON");
    expect(keptInvitation()).toBeNull();
  });

  test("只有邮箱没有邀请码的链接，不算邀请", () => {
    expect(invitationFrom("new@team.test", "")).toBeNull();
    expect(invitationFrom(undefined, "invitation=the-code")).toBeNull();
    expect(invitationFrom("new@team.test", "#invitation=the-code")).toEqual({
      email: "new@team.test",
      code: "the-code",
    });
  });

  test("公布了协议就要先勾选，勾选的是哪一版也交上去", async () => {
    const view = open(INVITED, signedOut({}, PUBLISHED));
    await view.user.type(await view.findByLabelText("你的名字"), "小王");
    await view.user.type(view.getByLabelText("密码"), "long-enough");
    const create = view.getByRole("button", {
      name: "创建我的账户",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    await view.user.click(
      view.getByRole("checkbox", { name: /我已阅读并同意/ }),
    );
    expect(create.disabled).toBe(false);
    await view.user.click(create);
    await waitFor(() => expect(signedUp).toHaveLength(1));
    expect(signedUp[0]?.legalVersion).toBe("测试版本 1");
  });

  test("页脚写明运营主体和备案号；没有公布就什么都不画", async () => {
    const published = open("/sign", signedOut({}, PUBLISHED));
    const number = await published.findByText("测试用备案号");
    expect(number.getAttribute("href")).toBe("https://beian.miit.gov.cn/");
    expect(published.getByText("测试用运营主体")).toBeTruthy();
    cleanup();
    queryClient.clear();
    const without = open("/sign", signedOut());
    await without.findByText(/请向管理员要一个邀请链接/);
    expect(without.queryByRole("contentinfo")).toBeNull();
  });

  test("第三方登录被拒时说中文原因，不照念地址里带的说明", async () => {
    const view = open(
      "/sign?error=signup_closed&error_description=打这个电话领奖",
      signedOut(),
    );
    await view.findByText(/再用收到邀请的邮箱登录/);
    expect(view.queryByText(/领奖/)).toBeNull();
    expect(signInRefusal("constructor")).toBe(
      "没能登录。请再试一次，还是不行就联系管理员。",
    );
    expect(signInRefusal(undefined)).toBeNull();
  });
});

const member = (legalConsentDue: boolean) => ({
  user: {
    id: "u1",
    email: "Member@team.test",
    name: "成员",
    role: "user",
    onboarding: null,
    legalConsentDue,
  },
  version: null,
});

describe("协议和隐私政策", () => {
  test("不用登录就能读正文", async () => {
    const view = open("/legal/privacy", {
      ...signedOut({}, PUBLISHED),
      "GET /api/legal/privacy": () =>
        Response.json({
          version: "测试版本 1",
          effectiveDate: "2026-12-01",
          text: "# 隐私政策\n\n## 第一节\n\n测试正文。\n\n一句话写成\n两行，另见[用户协议](terms.md)和[联系我们](mailto:a@team.test)。",
        }),
    });
    await view.findByText("测试正文。");
    // 正文自带的标题和页面标题相同，只留一个。
    expect(view.getAllByText("隐私政策")).toHaveLength(1);
    expect(view.getByText("第一节")).toBeTruthy();
    expect(view.getByText(/测试用运营主体 · 版本 测试版本 1/)).toBeTruthy();
    // 折行是同一段；两份文本互相引用的链接指到网页上的那一页。
    expect(view.container.querySelector("br")).toBeNull();
    expect(view.container.textContent).not.toContain("blocked");
    expect(
      view.getByRole("link", { name: "用户协议" }).getAttribute("href"),
    ).toBe("/legal/terms");
    expect(
      view.getByRole("button", { name: "登录" }).getAttribute("href"),
    ).toBe("/sign");
  });

  test("没有公布时直说，不去读正文", async () => {
    const view = open("/legal/terms", signedOut());
    await view.findByText(/这里还没有公布用户协议/);
    expect(view.calls.map((call) => call.at)).not.toContain(
      "GET /api/legal/terms",
    );
  });

  test("还没同意新版本的人先到确认页，同意后交上看到的那一版，回到原来要去的地方", async () => {
    let due = true;
    const view = open("/settings?x=1", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(due)),
      "POST /api/me/legal-consent": () => {
        due = false;
        return Response.json({ ok: true });
      },
    });
    const go = (await view.findByRole("button", {
      name: "同意并继续",
    })) as HTMLButtonElement;
    expect(view.at()).toStartWith("/legal-consent");
    expect(go.disabled).toBe(true);
    await view.user.click(
      view.getByRole("checkbox", { name: /我已阅读并同意/ }),
    );
    await view.user.click(go);
    await waitFor(() => expect(view.at()).toStartWith("/settings"));
    expect(
      view.calls.find((call) => call.at === "POST /api/me/legal-consent")?.body,
    ).toEqual({ version: "测试版本 1" });
  });

  test("已经同意的人打开确认页，被送回去", async () => {
    const view = open("/legal-consent", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(false)),
    });
    await waitFor(() => expect(view.at()).not.toStartWith("/legal-consent"));
  });
});

describe("注销账号", () => {
  const settings = {
    "/api/legal": PUBLISHED,
    "/api/me/closure": { available: true, needsPassword: true, refusal: null },
  };

  test("要输对自己的邮箱和密码才能注销；说明数据不会自动删除", async () => {
    let closed = 0;
    const { container } = await renderAt("/settings", "team-member", {
      reads: settings,
      writes: {
        "POST /api/me/closure": () => {
          closed += 1;
          return Response.json({ ok: true });
        },
      },
    });
    const user = userEvent.setup({ document });
    await user.click(
      within(container).getByRole("button", { name: /注销账号/ }),
    );
    const dialog = within(await within(document.body).findByRole("dialog"));
    await dialog.findByText(/注销不会自动删除你的对话、文件和任务记录/);
    dialog.getByText(/外部账号会断开。你会退出所有群组/);
    const confirm = dialog.getByRole("button", {
      name: "注销账号",
    }) as HTMLButtonElement;
    const email = await dialog.findByLabelText(/输入你的登录邮箱/);
    const mine =
      /输入你的登录邮箱 (\S+) 来确认/.exec(
        document.body.textContent ?? "",
      )?.[1] ?? "";
    expect(mine).toContain("@");
    await user.type(email, "somebody@else.test");
    await user.type(dialog.getByLabelText("登录密码"), "my-password");
    expect(confirm.disabled).toBe(true);
    await user.clear(email);
    await user.type(email, mine.toUpperCase());
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    await dialog.findByText("账号已注销");
    expect(closed).toBe(1);
  });

  test("唯一的管理员看到原因，不能注销", async () => {
    const { container } = await renderAt("/settings", "team-admin", {
      reads: {
        ...settings,
        "/api/me/closure": {
          available: true,
          needsPassword: true,
          refusal: "你是这里唯一的管理员。",
        },
      },
    });
    const user = userEvent.setup({ document });
    await user.click(
      within(container).getByRole("button", { name: /注销账号/ }),
    );
    const dialog = within(await within(document.body).findByRole("dialog"));
    await dialog.findByText("你是这里唯一的管理员。");
    expect(dialog.queryByLabelText("登录密码")).toBeNull();
    expect(
      (dialog.getByRole("button", { name: "注销账号" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("账号由组织统一管理时没有这一行；没有公布协议时写明还没有公布", async () => {
    const { container } = await renderAt("/settings", "team-member", {
      reads: {
        "/api/legal": { published: false },
        "/api/me/closure": { available: false },
      },
    });
    expect(
      within(container).queryByRole("button", { name: /注销账号/ }),
    ).toBeNull();
    expect(container.textContent).toContain("还没有公布");
    expect(container.textContent).not.toContain("运营主体");
  });

  test("公布以后，关于里写明运营主体和怎样联系", async () => {
    const { container } = await renderAt("/settings", "team-member", {
      reads: settings,
    });
    expect(container.textContent).toContain(
      "测试用运营主体 · 测试用地址 · 测试用电话",
    );
  });
});

describe("邀请新成员", () => {
  const invitation = {
    id: "inv-1",
    email: "new@team.test",
    role: "user",
    createdAt: "2026-12-25T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
  const link =
    "https://employees.test/sign?invited=new%40team.test#invitation=c";

  test("生成一次性的链接，撤回后链接不再显示", async () => {
    let waiting: object[] = [];
    const { container } = await renderAt(
      "/settings/team/people",
      "team-admin",
      {
        reads: {
          "/api/admin/people/invitations": () =>
            Response.json({
              available: true,
              signUp: "invite",
              invitations: waiting,
            }),
        },
        writes: {
          "POST /api/admin/people/invitations": () => {
            waiting = [invitation];
            return Response.json({ invitation, link }, { status: 201 });
          },
          "DELETE /api/admin/people/invitations/inv-1": () => {
            waiting = [];
            return Response.json({ ok: true });
          },
        },
      },
    );
    const page = within(container);
    const user = userEvent.setup({ document });
    await user.type(
      await page.findByLabelText("新成员的邮箱"),
      "new@team.test",
    );
    await user.click(page.getByRole("button", { name: "生成邀请链接" }));
    const shown = (await page.findByLabelText("邀请链接")) as HTMLInputElement;
    expect(shown.value).toBe(link);
    await user.click(
      page.getByRole("button", { name: "撤回给 new@team.test 的邀请" }),
    );
    await waitFor(() => expect(page.queryByLabelText("邀请链接")).toBeNull());
  });

  test("要求单点登录时不给生成链接的表单，写明去哪里添加人", async () => {
    const { container } = await renderAt(
      "/settings/team/people",
      "team-admin",
      {
        reads: {
          "/api/admin/people/invitations": {
            available: true,
            signUp: "invite",
            ssoRequired: true,
            invitations: [invitation],
          },
        },
      },
    );
    const page = within(container);
    await page.findByText(/请在身份系统里添加对方/);
    expect(page.queryByLabelText("新成员的邮箱")).toBeNull();
    // 还没用掉的邀请照样能撤回。
    page.getByRole("button", { name: "撤回给 new@team.test 的邀请" });
  });

  test("服务器拒绝时照说原因", async () => {
    const { container } = await renderAt(
      "/settings/team/people",
      "team-admin",
      {
        reads: {
          "/api/admin/people/invitations": {
            available: true,
            signUp: "invite",
            invitations: [],
          },
        },
        writes: {
          "POST /api/admin/people/invitations": () =>
            Response.json({ error: "这个邮箱已经有账号了。" }, { status: 409 }),
        },
      },
    );
    const page = within(container);
    const user = userEvent.setup({ document });
    await user.type(
      await page.findByLabelText("新成员的邮箱"),
      "old@team.test",
    );
    await user.click(page.getByRole("button", { name: "生成邀请链接" }));
    await page.findByText("这个邮箱已经有账号了。");
  });
});
