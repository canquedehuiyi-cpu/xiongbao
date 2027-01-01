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
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SignUpInput } from "@/lib/auth/client";
import {
  invitationFrom,
  keepInvitation,
  keptInvitation,
} from "@/lib/auth/invitation";
import { authKeys } from "@/lib/auth/queries";
import { signInRefusal } from "@/lib/auth/sign-in-refusal";
import { tryClient } from "@/lib/client";
import { queryClient } from "@/query-client";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 关闭公开注册以后，页面上的几件事：登录页不给注册入口、邀请链接能注册、协议要勾选、新版协议要重新同意、
 * 管理员发邀请、自己注销账号。服务器那一头在 `server/tests/sign-up-closed.integration.test.ts` 里测。
 */

const realAuthClient = { ...(await import("@/lib/auth/client")) };
let signedUp: SignUpInput[] = [];
/** 每次交给第三方或公司登录的两个回跳地址：成功的和被拒的。 */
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
  signInWithEmailDomain: async (
    _email: string,
    _start: unknown,
    callbackURL?: string,
    errorCallbackURL?: string,
  ) => {
    sentAway.push([callbackURL, errorCallbackURL]);
  },
}));
const { routeTree } = await import("@/routeTree.gen");
const { uploadToChannel } = await import(
  "@/components/channels/composer/attachments"
);

const CONSENT_REFUSAL = {
  error: "请先同意",
  code: "legal_consent_required",
};

const PUBLISHED = {
  published: true,
  version: "测试版本 1",
  revision: "测试版本 1-abc",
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

/** 熊宝手机端报来的一条同意。 */
const ON_PHONE = {
  id: "c-1",
  version: "测试版本 1",
  acceptedAt: "2026-12-26T03:20:00.000Z",
  via: "phone",
  report: {
    accountId: "account-7",
    requestId: "req-42",
    agreedAt: "2026-12-26T03:19:58.000Z",
  },
  lapsed: null,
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

/**
 * 「我是谁」读完了。不等整页读完：这一页还有七八样没写答复的，各自 404 以后隔 1 秒再读一次，
 * 正好是 `waitFor` 等的上限，机器慢一点就等不到。
 */
const signedInRead = () =>
  waitFor(() => {
    expect(queryClient.getQueryState(authKeys.currentUser())?.status).toBe(
      "success",
    );
    expect(queryClient.isFetching({ queryKey: authKeys.all })).toBe(0);
  });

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

/** 断了网又连上（笔记本合上再打开），页面会自己重读一遍。 */
const reconnect = () =>
  act(async () => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });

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
    expect(signedUp[0]?.legalVersion).toBe("测试版本 1-abc");
  });

  test("勾选以后正文换了，注册也要重新勾", async () => {
    let legal = PUBLISHED;
    const view = open(INVITED, {
      ...signedOut(),
      "GET /api/legal": () => Response.json(legal),
    });
    await view.user.type(await view.findByLabelText("你的名字"), "小王");
    await view.user.type(view.getByLabelText("密码"), "long-enough");
    await view.user.click(
      await view.findByRole("checkbox", { name: /我已阅读并同意/ }),
    );
    const create = view.getByRole("button", {
      name: "创建我的账户",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    legal = { ...PUBLISHED, revision: "测试版本 1-new" };
    await reconnect();
    await view.findByText(/刚刚更新过/);
    expect(create.disabled).toBe(true);
    expect(signedUp).toEqual([]);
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

  test("没受到邀请的熊宝账号：给出自己的编号，也写明老用户怎么进来", async () => {
    const id = "0b0f1c1e-7f0a-4a43-9b57-8d8a4a3f6c11";
    // biome-ignore lint/suspicious/noDocumentCookie: 照服务端设的那样放好
    document.cookie = `xiongbao_account_uninvited=${id}`;
    const account = { xiongbaoAccount: { only: false } };
    const view = open("/sign?account=uninvited", signedOut(account));
    await view.findByText(/这个熊宝账号还没有受到邀请/);
    expect(
      (view.getByLabelText("你的熊宝账号编号") as HTMLInputElement).value,
    ).toBe(id);
    await view.findByText(/先用原来的方式登录，再到「设置」里绑定熊宝账号/);
    cleanup();
    queryClient.clear();

    // 只能用熊宝账号登录的部署没有「原来的方式」；要求单点登录的，登录以后也绑定不了。
    for (const options of [
      { xiongbaoAccount: { only: true }, emailPassword: false },
      { ...account, ssoRequired: true },
    ]) {
      const only = open("/sign?account=uninvited", signedOut(options));
      await only.findByLabelText("你的熊宝账号编号");
      await waitFor(() =>
        expect(only.queryByText(/先用原来的方式登录/)).toBeNull(),
      );
      cleanup();
      queryClient.clear();
    }

    // 编号只认 cookie：地址里写的别人的编号不显示。
    // biome-ignore lint/suspicious/noDocumentCookie: 同上
    document.cookie = "xiongbao_account_uninvited=; max-age=0";
    const lured = open(
      `/sign?account=uninvited&xiongbao_account_uninvited=${id}`,
      signedOut(account),
    );
    await lured.findByText(/新成员请联系管理员/);
    expect(lured.queryByLabelText("你的熊宝账号编号")).toBeNull();
  });

  test("邮箱邀请的页面上没有熊宝账号按钮，平常的登录页上有", async () => {
    const account = { xiongbaoAccount: { only: false } };
    const invited = open(INVITED, signedOut(account));
    await invited.findByLabelText("你的名字");
    expect(invited.queryByText("用熊宝账号登录")).toBeNull();
    cleanup();
    queryClient.clear();
    const plain = open("/sign", signedOut(account));
    await plain.findByText("用熊宝账号登录");
  });

  test("第三方登录被拒时说中文原因，不照念地址里带的说明", async () => {
    const view = open(
      "/sign?error=signup_closed&error_description=打这个电话领奖",
      signedOut(),
    );
    await view.findByText(/请联系管理员邀请你，再用那个邮箱登录/);
    expect(view.queryByText(/领奖/)).toBeNull();
    expect(signInRefusal("constructor")).toBe(
      "没能登录。请再试一次，还是不行就联系管理员。",
    );
    expect(signInRefusal(undefined)).toBeNull();
  });

  test("用公司邮箱登录被拒，回到登录页，只请他联系管理员，不要他自己去配目录", async () => {
    const view = open(
      "/sign?redirect=%2Ftasks%2F1",
      signedOut({ ssoConfigured: true, sso: true }),
    );
    await view.user.type(
      await view.findByPlaceholderText("you@company.com"),
      "new@company.test",
    );
    await view.user.click(
      view.getByRole("button", { name: "使用企业账户继续" }),
    );
    await waitFor(() => expect(sentAway).toHaveLength(1));
    const refusedTo = new URL(sentAway[0]?.[1] ?? "");
    expect(refusedTo.pathname).toBe("/sign");
    expect(refusedTo.searchParams.get("redirect")).toBe("/tasks/1");
    cleanup();
    queryClient.clear();

    const back = open(
      `${refusedTo.pathname}${refusedTo.search}&error=signup_closed`,
      signedOut({ ssoConfigured: true, sso: true }),
    );
    const said = await back.findByText(/请联系管理员邀请你/);
    expect(said.textContent).not.toContain("目录");
  });

  test("带着邀请用公司邮箱登录被拒，回来邀请还在，写明该用哪个邮箱", async () => {
    const company = { ssoConfigured: true, sso: true };
    const view = open(INVITED, signedOut(company));
    await view.user.type(
      await view.findByPlaceholderText("you@company.com"),
      "someone@company.test",
    );
    await view.user.click(
      view.getByRole("button", { name: "使用企业账户继续" }),
    );
    await waitFor(() => expect(sentAway).toHaveLength(1));
    cleanup();
    queryClient.clear();

    const back = open("/sign?error=signup_closed", signedOut(company));
    await back.findByText(/请改用 new@team.test 登录/);
    expect(back.getByLabelText("你的名字")).toBeDefined();
  });

  // 公司登录的几种被拒，把原因接在别的参数后面，或者送回本来要去的那一页。
  test.each([
    ["/sign?redirect=%2Ftasks%2F1?error=invalid_provider&error_description=x"],
    [
      `/sign?redirect=${encodeURIComponent("/tasks/1?error=account_not_linked#steps")}`,
    ],
    [`/sign?redirect=${encodeURIComponent("/?error=unsolicited_response")}`],
    ["/sign?flow_id=abc?error=invalid_provider&error_description=x"],
  ])(
    "被拒的原因夹在别的参数里，也说得出来，原来要去的地方不变：%s",
    async (address) => {
      const view = open(address, signedOut({ ssoConfigured: true, sso: true }));
      await view.findByText(
        address.includes("account_not_linked")
          ? /这个邮箱已经有账号了，但不能用这种方式登录/
          : /没能登录。请再试一次，还是不行就联系管理员/,
      );
      await view.user.type(
        view.getByPlaceholderText("you@company.com"),
        "someone@company.test",
      );
      await view.user.click(
        view.getByRole("button", { name: "使用企业账户继续" }),
      );
      await waitFor(() => expect(sentAway).toHaveLength(1));
      const goingTo = new URL(sentAway[0]?.[0] ?? "");
      expect(goingTo.pathname + goingTo.search + goingTo.hash).toBe(
        address.includes("flow_id")
          ? "/api/plugins/arcade/verify?flow_id=abc"
          : address.includes("steps")
            ? "/tasks/1#steps"
            : address.includes("tasks")
              ? "/tasks/1"
              : "/",
      );
    },
  );

  test("公司登录用词和别处不一样的，也认得是哪一种", () => {
    expect(signInRefusal("account not linked")).toBe(
      signInRefusal("account_not_linked"),
    );
    expect(signInRefusal("email_domain_refused")).toMatch(
      /不接受这个邮箱.*联系管理员/,
    );
    // 公司那边没有给他开通，和他自己点了取消，来的是同一个词。
    expect(signInRefusal("access_denied")).toMatch(
      /取消了授权，或者那边没有给你开通.*联系管理员/,
    );
    expect(signInRefusal("signup_closed", "new@team.test")).toMatch(
      /改用 new@team.test 登录.*过期或撤回，请联系管理员/,
    );
  });

  test("停用了的和自己注销了的，说清是哪一种，都请他联系管理员", () => {
    expect(signInRefusal("access_removed")).toBe(
      "这个账号已停用，请联系管理员。",
    );
    expect(signInRefusal("account_closed")).toBe(
      "这个账号已由本人注销。要恢复请联系管理员。",
    );
  });

  test("公司目录停用的、对不上的，和没有别的登录方式的：都说清要找管理员", async () => {
    const view = open("/sign?error=directory_person_inactive", signedOut());
    await view.findByText(/公司目录里已停用或已删除.*联系管理员/);
    cleanup();
    // 用别的方式来的、管理员已经核实过在等目录更新的，答的也是这一个。
    expect(signInRefusal("directory_person_not_matched")).toMatch(
      /公司目录对不上.*用公司的登录方式.*稍后再试.*联系管理员/,
    );
    // 目录开通、从没登录过的人，用环境里配的 Okta 或 Microsoft 来时答的是这一个。
    expect(signInRefusal("account_not_linked")).toMatch(
      /以前用别的方式登录过的，请还用那种方式；没有的，请联系管理员/,
    );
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
    ).toEqual({ version: "测试版本 1-abc" });
  });

  /** 别人的、或者以前的一条，和服务器写的「为什么又要确认」。 */
  const AGAIN = {
    published: true,
    version: "测试版本 1",
    due: true,
    because: "服务器写的原因，请重新确认。",
    records: [{ ...ON_PHONE, version: "旧版", lapsed: "version" }],
  };

  test("又要确认一次时，照服务器说的写明为什么", async () => {
    const view = open("/legal-consent", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(true)),
      "GET /api/me/legal-consent": () => Response.json(AGAIN),
    });
    await view.findByText(AGAIN.because);
  });

  test("勾选以后正文换了：勾清掉，写明刚更新过，看过新的再勾才能交", async () => {
    let legal = PUBLISHED;
    const view = open("/legal-consent", {
      ...signedOut(),
      "GET /api/legal": () => Response.json(legal),
      "GET /api/me": () => Response.json(member(true)),
      "POST /api/me/legal-consent": () => Response.json({ ok: true }),
    });
    const go = (await view.findByRole("button", {
      name: "同意并继续",
    })) as HTMLButtonElement;
    const box = view.getByRole("checkbox", { name: /我已阅读并同意/ });
    await view.findByText(/测试用运营主体/);
    await view.user.click(box);
    expect(go.disabled).toBe(false);

    legal = { ...PUBLISHED, revision: "测试版本 1-new" };
    await reconnect();
    await view.findByText(/刚刚更新过，请阅读新的版本后再同意/);
    expect(go.disabled).toBe(true);
    expect(box.getAttribute("aria-checked")).toBe("false");

    await view.user.click(box);
    expect(view.queryByText(/刚刚更新过/)).toBeNull();
    await view.user.click(go);
    await waitFor(() =>
      expect(
        view.calls
          .filter((call) => call.at === "POST /api/me/legal-consent")
          .map((call) => call.body),
      ).toEqual([{ version: "测试版本 1-new" }]),
    );
  });

  test("交上去才发现正文换了：勾清掉，只说一次刚更新过；看过新的再勾，旧的报错不再出现", async () => {
    const REFUSED = "《用户协议》和《隐私政策》刚刚更新过。请刷新页面。";
    let legal = PUBLISHED;
    const newer = { ...PUBLISHED, revision: "测试版本 1-new" };
    const view = open("/legal-consent", {
      ...signedOut(),
      "GET /api/legal": () => Response.json(legal),
      "GET /api/me": () => Response.json(member(true)),
      "POST /api/me/legal-consent": () => {
        const first = legal !== newer;
        legal = newer;
        return first
          ? Response.json({ error: REFUSED }, { status: 409 })
          : Response.json({ ok: true });
      },
    });
    const go = (await view.findByRole("button", {
      name: "同意并继续",
    })) as HTMLButtonElement;
    const box = view.getByRole("checkbox", { name: /我已阅读并同意/ });
    await view.findByText(/测试用运营主体/);
    await view.user.click(box);
    await view.user.click(go);
    await view.findByText(/刚刚更新过，请阅读新的版本后再同意/);
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(view.queryByText(REFUSED)).toBeNull();

    await view.user.click(box);
    expect(go.disabled).toBe(false);
    expect(view.queryByRole("alert")).toBeNull();
    await view.user.click(go);
    await waitFor(() =>
      expect(
        view.calls
          .filter((call) => call.at === "POST /api/me/legal-consent")
          .map((call) => call.body),
      ).toEqual([
        { version: PUBLISHED.revision },
        { version: "测试版本 1-new" },
      ]),
    );
  });

  test("正文刚换过时，退出登录没退成也要说", async () => {
    let legal = PUBLISHED;
    const view = open("/legal-consent", {
      ...signedOut(),
      "GET /api/legal": () => Response.json(legal),
      "GET /api/me": () => Response.json(member(true)),
      "POST /api/auth/sign-out": () => Response.json({}, { status: 500 }),
    });
    await view.findByText(/测试用运营主体/);
    legal = { ...PUBLISHED, revision: "测试版本 1-new" };
    await reconnect();
    await view.findByText(/刚刚更新过，请阅读新的版本后再同意/);
    await view.user.click(view.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(view.getAllByRole("alert")).toHaveLength(2));
    expect(view.at()).toStartWith("/legal-consent");
  });

  test("在手机上同意过了，再点去确认的链接：回到来的那一页，不落到首页", async () => {
    const view = open("/legal-consent?redirect=/settings/about", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(false)),
    });
    await waitFor(() => expect(view.at()).toStartWith("/settings/about"));
  });

  test("同一个标签页换了人：后来的人看不到前一个人的原因和记录", async () => {
    const signedOutHere = signedOut({}, PUBLISHED);
    let here = true;
    const view = open("/legal-consent", {
      ...signedOutHere,
      "GET /api/me": () =>
        here ? Response.json(member(true)) : signedOutHere["GET /api/me"](),
      "GET /api/me/legal-consent": () =>
        here ? Response.json(AGAIN) : signedOutHere["GET /api/me"](),
      "POST /api/auth/sign-out": () => {
        here = false;
        return Response.json({});
      },
    });
    await view.findByText(AGAIN.because);
    await view.user.click(view.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(view.at()).toStartWith("/sign"));
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .filter((query) =>
          JSON.stringify(query.state.data)?.includes("req-42"),
        ),
    ).toEqual([]);
  });

  test("第一次同意的人看不到「重新确认」；记录读不到也能同意", async () => {
    for (const answer of [
      () =>
        Response.json({
          published: true,
          version: "测试版本 1",
          due: true,
          records: [],
        }),
      () => Response.json({ error: "坏了" }, { status: 500 }),
    ]) {
      const view = open("/legal-consent", {
        ...signedOut({}, PUBLISHED),
        "GET /api/me": () => Response.json(member(true)),
        "GET /api/me/legal-consent": answer,
      });
      const go = (await view.findByRole("button", {
        name: "同意并继续",
      })) as HTMLButtonElement;
      await waitFor(() =>
        expect(view.calls.map((call) => call.at)).toContain(
          "GET /api/me/legal-consent",
        ),
      );
      await settleReactWork();
      expect(view.container.textContent).not.toContain("重新确认");
      await view.user.click(
        view.getByRole("checkbox", { name: /我已阅读并同意/ }),
      );
      expect(go.disabled).toBe(false);
      view.unmount();
      queryClient.clear();
    }
  });

  test("同意页在无待配对码、旧服务 404 或读取失败时保持安静，不阻挡同意", async () => {
    for (const answer of [
      () => Response.json({ count: 0, latestExpiresAt: null }),
      () => Response.json({ error: "not found" }, { status: 404 }),
      () => Response.json({ error: "down" }, { status: 500 }),
    ]) {
      const view = open("/legal-consent", {
        ...signedOut({}, PUBLISHED),
        "GET /api/me": () => Response.json(member(true)),
        "GET /api/devices/pair/pending": answer,
      });
      await view.findByRole("button", { name: "同意并继续" });
      await waitFor(() =>
        expect(view.calls.map((call) => call.at)).toContain(
          "GET /api/devices/pair/pending",
        ),
      );
      await settleReactWork();
      expect(view.queryByText(/未使用配对码/)).toBeNull();
      expect(
        view.queryByRole("button", { name: "取消全部待配对码" }),
      ).toBeNull();
      expect(view.queryByRole("alert")).toBeNull();
      await view.user.click(
        view.getByRole("checkbox", { name: /我已阅读并同意/ }),
      );
      expect(
        (view.getByRole("button", { name: "同意并继续" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      view.unmount();
      queryClient.clear();
    }
  });

  test("同意页可先主动取消本账号全部待配对码：需二次确认、防重复点击、不触发同意、并提示新码", async () => {
    let pendingCount = 2;
    let cancelCalls = 0;
    const cancelHeaders: string[] = [];
    let releaseCancel: ((response: Response) => void) | undefined;
    const baseFetch = globalThis.fetch;
    const view = open("/legal-consent", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(true)),
      "GET /api/devices/pair/pending": () =>
        Response.json({
          count: pendingCount,
          latestExpiresAt: pendingCount > 0 ? "2026-12-28T16:00:00.000Z" : null,
        }),
    });
    const mockFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost/").pathname;
        if (
          init?.method === "POST" &&
          path === "/api/devices/pair/cancel-pending"
        ) {
          cancelCalls += 1;
          const headers = new Headers(init.headers);
          cancelHeaders.push(headers.get("x-xiongbao-expected-user-id") ?? "");
          expect(JSON.parse(String(init.body))).toEqual({ confirmAll: true });
          return await new Promise<Response>((resolve) => {
            releaseCancel = resolve;
          });
        }
        return await mockFetch(input, init);
      },
      { preconnect: baseFetch.preconnect },
    ) as typeof fetch;

    await view.findByText(/你有 2 个仍有效的未使用配对码/);
    // 暂不取消不会发请求。
    await view.user.click(
      view.getByRole("button", { name: "取消全部待配对码" }),
    );
    await view.findByText(/包括其他窗口刚生成的/);
    await view.findByText(/已绑定的电脑和已使用过的配对码不受影响/);
    await view.user.click(view.getByRole("button", { name: "暂不取消" }));
    expect(cancelCalls).toBe(0);

    // 确认后并发重复点击只发一次请求；不自动同意协议。
    await view.user.click(
      view.getByRole("button", { name: "取消全部待配对码" }),
    );
    const confirm = view.getByRole("button", {
      name: "确认取消全部待配对码",
    }) as HTMLButtonElement;
    await view.user.click(confirm);
    await waitFor(() => expect(cancelCalls).toBe(1));
    await view.user.click(confirm);
    expect(cancelCalls).toBe(1);
    expect(cancelHeaders).toEqual(["u1"]);

    // 模拟取消完成后又有 1 个新码生成。
    pendingCount = 1;
    releaseCancel?.(Response.json({ cancelled: 2 }));
    await view.findByText(
      /已取消 2 个未使用的待配对码。 之后又有 1 个新的未使用配对码生成/,
    );
    expect(view.calls.map((call) => call.at)).not.toContain(
      "POST /api/me/legal-consent",
    );
  });

  test("同意页取消待配对码遇 409 换号会立即隐藏数量并告警，失败不阻挡同意", async () => {
    const conflictView = open("/legal-consent", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(true)),
      "GET /api/devices/pair/pending": () =>
        Response.json({
          count: 1,
          latestExpiresAt: "2026-12-28T16:00:00.000Z",
        }),
      "POST /api/devices/pair/cancel-pending": () =>
        Response.json(
          { error: "账号已变化", code: "session_account_changed" },
          { status: 409 },
        ),
    });
    await conflictView.findByText(/你有 1 个仍有效的未使用配对码/);
    await conflictView.user.click(
      conflictView.getByRole("button", { name: "取消全部待配对码" }),
    );
    await conflictView.user.click(
      conflictView.getByRole("button", { name: "确认取消全部待配对码" }),
    );
    await conflictView.findByText(/登录账号可能已切换，已暂停取消待配对码/);
    expect(
      conflictView.queryByText(/你有 1 个仍有效的未使用配对码/),
    ).toBeNull();
    conflictView.unmount();
    queryClient.clear();

    const failView = open("/legal-consent", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(true)),
      "GET /api/devices/pair/pending": () =>
        Response.json({
          count: 1,
          latestExpiresAt: "2026-12-28T16:00:00.000Z",
        }),
      "POST /api/devices/pair/cancel-pending": () =>
        Response.json({ error: "服务暂不可用" }, { status: 500 }),
    });
    await failView.findByText(/你有 1 个仍有效的未使用配对码/);
    await failView.user.click(
      failView.getByRole("button", { name: "取消全部待配对码" }),
    );
    await failView.user.click(
      failView.getByRole("button", { name: "确认取消全部待配对码" }),
    );
    await failView.findByText(/未能确认取消全部待配对码/);
    await failView.user.click(
      failView.getByRole("checkbox", { name: /我已阅读并同意/ }),
    );
    expect(
      (
        failView.getByRole("button", {
          name: "同意并继续",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  test("页面开着时协议换了版本：下一次被拒就带去确认页", async () => {
    let due = false;
    const view = open("/settings/account", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(due)),
      "POST /api/writes/refused": () =>
        Response.json(CONSENT_REFUSAL, { status: 403 }),
    });
    await waitFor(() => expect(view.at()).toStartWith("/settings"));
    await signedInRead();
    due = true;
    // 自己看答复、不抛错的那种请求也算，内容照样留给它读。
    const refused = await tryClient("/api/writes/refused", { method: "POST" });
    expect(await refused.json()).toMatchObject({ error: "请先同意" });
    await view.findByRole("button", { name: "同意并继续" });
    expect(view.at()).toStartWith("/legal-consent");
  });

  test("不走公共客户端的上传，被拒时也会去问协议", async () => {
    let due = false;
    const view = open("/settings/account", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(due)),
      "POST /api/channels/c1/attachments": () =>
        Response.json(CONSENT_REFUSAL, { status: 403 }),
    });
    await waitFor(() => expect(view.at()).toStartWith("/settings"));
    await signedInRead();
    due = true;
    await expect(
      uploadToChannel("c1", "group")(new File(["x"], "a.txt")),
    ).rejects.toThrow("请先同意");
    await view.findByRole("button", { name: "同意并继续" });
  });

  test("别的拒绝不会去问协议", async () => {
    const view = open("/settings/account", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(false)),
      "POST /api/writes/forbidden": () =>
        Response.json({ error: "没有权限" }, { status: 403 }),
    });
    await waitFor(() => expect(view.at()).toStartWith("/settings"));
    await signedInRead();
    const asked = () =>
      view.calls.filter((call) => call.at === "GET /api/me").length;
    const before = asked();
    expect(
      (await tryClient("/api/writes/forbidden", { method: "POST" })).status,
    ).toBe(403);
    await settleReactWork();
    expect(asked()).toBe(before);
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

describe("我的同意记录", () => {
  const settings = (records: object[]) => ({
    "/api/legal": PUBLISHED,
    "/api/me/closure": { available: false },
    "/api/me/legal-consent": {
      published: true,
      version: "测试版本 1",
      due: false,
      records,
    },
  });
  const openRecords = async (records: object[]) => {
    const { container } = await renderAt("/settings", "team-member", {
      reads: settings(records),
    });
    const row = within(container).getByRole("button", { name: /我的同意记录/ });
    await userEvent.setup({ document }).click(row);
    const dialog = await within(document.body).findByRole("dialog");
    return { row, dialog };
  };

  test("手机上同意过的，网页上看得到哪一版、几点、谁报来的、编号多少；失效的写明为什么", async () => {
    const { row, dialog } = await openRecords([
      ON_PHONE,
      {
        id: "c-0",
        version: "旧版",
        acceptedAt: "2026-12-01T03:20:00.000Z",
        via: "web",
        report: null,
        lapsed: "version",
      },
    ]);
    expect(row.textContent).toContain("版本 测试版本 1，2026年12月26日");
    expect(row.textContent).toContain("由它的服务器报来");
    expect(dialog.textContent).toContain(
      "请求编号 req-42，熊宝账号编号 account-7",
    );
    expect(dialog.textContent).toContain("如果你没有在手机上同意过");
    expect(dialog.textContent).toContain("在网页上同意");
    expect(dialog.textContent).toContain("协议已经换了版本，这一条不再有效。");
    expect(within(dialog).getAllByText("有效")).toHaveLength(1);
    expect(within(dialog).getAllByText("已失效")).toHaveLength(1);
  });

  test("只在网页上同意过的，不提手机", async () => {
    const { row, dialog } = await openRecords([
      { ...ON_PHONE, via: "web", report: null },
    ]);
    expect(row.textContent).toContain("在网页上同意。");
    expect(dialog.textContent).not.toContain("手机");
  });

  test("读不到时这一行还在，写明读不到", async () => {
    const view = open("/settings", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(false)),
      "GET /api/me/closure": () => Response.json({ available: false }),
      "GET /api/me/legal-consent": () =>
        Response.json({ error: "坏了" }, { status: 500 }),
    });
    await view.findByText("我的同意记录", {}, { timeout: 15_000 });
    expect(view.getByText("坏了").getAttribute("role")).toBe("alert");
    expect(view.queryByRole("button", { name: /我的同意记录/ })).toBeNull();
  }, 20_000);

  test("页面开着时才公布的：点这一行去确认，确认完回到设置", async () => {
    let due = false;
    const view = open("/settings", {
      ...signedOut({}, PUBLISHED),
      "GET /api/me": () => Response.json(member(due)),
      "GET /api/me/closure": () => Response.json({ available: false }),
      "GET /api/me/legal-consent": () =>
        Response.json({
          published: true,
          version: "测试版本 1",
          due: true,
          because: null,
          records: [],
        }),
      "POST /api/me/legal-consent": () => {
        due = false;
        return Response.json({ ok: true });
      },
    });
    const row = await view.findByRole("link", { name: /我的同意记录/ });
    due = true;
    await view.user.click(row);
    await view.findByRole("button", { name: "同意并继续" });
    expect(view.at()).toStartWith("/legal-consent");
    await view.user.click(
      view.getByRole("checkbox", { name: /我已阅读并同意/ }),
    );
    await view.user.click(view.getByRole("button", { name: "同意并继续" }));
    await waitFor(() => expect(view.at()).toBe("/settings"));
  });

  test("没有公布协议时没有这一行", async () => {
    const { container } = await renderAt("/settings", "team-member", {
      reads: {
        "/api/legal": { published: false },
        "/api/me/closure": { available: false },
        "/api/me/legal-consent": { published: false },
      },
    });
    expect(container.textContent).not.toContain("同意记录");
  });
});

describe("邀请新成员", () => {
  const invitation = {
    id: "inv-1",
    email: "new@team.test",
    role: "user",
    createdAt: "2026-12-25T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    invitedBy: "张三",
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
    await user.type(await page.findByLabelText("对方的邮箱"), "new@team.test");
    await user.click(page.getByRole("button", { name: "生成邀请链接" }));
    const shown = (await page.findByLabelText("邀请链接")) as HTMLInputElement;
    expect(shown.value).toBe(link);
    page.getByText(/张三 邀请 · 还没有注册/);
    await user.click(
      page.getByRole("button", { name: "撤回给 new@team.test 的邀请" }),
    );
    await waitFor(() => expect(page.queryByLabelText("邀请链接")).toBeNull());
  });

  test("也能按编号邀请熊宝账号：写明是谁，好让管理员核对", async () => {
    const id = "0b0f1c1e-7f0a-4a43-9b57-8d8a4a3f6c11";
    const account = {
      ...invitation,
      email: `xb-${id}@account.xiongbao.invalid`,
      account: { id, name: "小王" },
    };
    let waiting: object[] = [];
    const sent: unknown[] = [];
    const { container } = await renderAt(
      "/settings/team/people",
      "team-admin",
      {
        reads: {
          "/api/admin/people/invitations": () =>
            Response.json({
              available: true,
              signUp: "invite",
              byAccount: true,
              invitations: waiting,
            }),
        },
        writes: {
          "POST /api/admin/people/invitations": () => {
            waiting = [account];
            return Response.json(
              { invitation: account, link: "https://employees.test/sign" },
              { status: 201 },
            );
          },
        },
      },
    );
    const answer = globalThis.fetch;
    globalThis.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") sent.push(JSON.parse(String(init.body)));
        return answer(input, init);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;
    const page = within(container);
    const user = userEvent.setup({ document });
    await user.type(
      await page.findByLabelText("对方的邮箱或熊宝账号编号"),
      ` ${id} `,
    );
    await user.click(page.getByRole("button", { name: "生成邀请链接" }));
    await page.findByText(/已邀请熊宝账号「小王」。请核对名字/);
    // 只看邀请这一块：下面的成员名单会照实写出别人的登录地址。
    const invited = page
      .getByRole("button", { name: "撤回给 熊宝账号「小王」 的邀请" })
      .closest("section");
    expect(invited?.textContent).toContain(`编号 ${id}`);
    expect(invited?.textContent).not.toContain("account.xiongbao.invalid");
    expect(sent).toContainEqual({ accountId: id });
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
    expect(page.queryByLabelText("对方的邮箱")).toBeNull();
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
    await user.type(await page.findByLabelText("对方的邮箱"), "old@team.test");
    await user.click(page.getByRole("button", { name: "生成邀请链接" }));
    await page.findByText("这个邮箱已经有账号了。");
  });
});
