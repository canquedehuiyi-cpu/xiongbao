import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DirectoryClaim } from "@/lib/directory-claims/queries";
import { queryClient } from "@/query-client";
import {
  ENTERPRISE,
  OfflineWebSocket,
  renderAt,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/**
 * 成员页的「目录认不出的人」：公司目录要添加、邮箱上又已经有账号的人，由管理员逐个核实。
 *
 * 守住三件事：两边的资料和要留意的事都摆在结论前面；不说清楚怎么核实的就不能下结论；交上去的是屏幕上这一版，
 * 服务端说资料变了，就把新的摆出来重新选。
 */

/** 文档由 happy-dom 在测试开始时才装上，库自带的 `screen` 读得太早。 */
const screen = () => within(document.body);
const TEST_MS = 60_000;
const PATH = "/api/admin/people/directory-claims";
const originalWebSocket = globalThis.WebSocket;
let originalFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const CLAIM: DirectoryClaim = {
  id: "c1",
  version: "v1",
  firstAskedAt: "2026-12-24T02:00:00.000Z",
  lastAskedAt: "2026-12-25T02:00:00.000Z",
  directory: {
    externalId: "dir-77",
    email: "zhou.min@example.com",
    userName: "zhou.min@example.com",
    displayName: "周敏",
    active: true,
    details: { department: "采购部", employeeNumber: "1042" },
  },
  account: {
    userId: "u-zhou",
    email: "zhou.min@example.com",
    name: "周敏",
    createdAt: "2026-06-02T03:00:00.000Z",
    lastSignedInAt: null,
    emailVerified: true,
    admin: false,
    providers: ["google"],
    companySignIns: [],
    olderSignIn: false,
    revokedBy: null,
    xiongbao: null,
    formerIds: [],
    stoppedUnnamed: false,
  },
  held: null,
  inherits: false,
  decision: null,
};

type Changes = {
  directory?: Partial<DirectoryClaim["directory"]>;
  account?: Partial<DirectoryClaim["account"]>;
} & Partial<Pick<DirectoryClaim, "version" | "held" | "inherits" | "decision">>;
const claimWith = ({ directory, account, ...rest }: Changes = {}) => ({
  ...CLAIM,
  ...rest,
  directory: { ...CLAIM.directory, ...directory },
  account: { ...CLAIM.account, ...account },
});

const SAME: NonNullable<DirectoryClaim["decision"]> = {
  answer: "same",
  by: { id: "u-wang", name: "王强" },
  at: "2026-12-25T03:00:00.000Z",
  basis: "in_person",
  note: "在前台看过工牌",
  until: "2027-01-01T03:00:00.000Z",
  lapsed: null,
};

/** 打开成员页，名单由 `answer` 现给；写请求连同内容记下来，由 `reply` 回答。 */
async function openPeople(
  answer: () => { claims: DirectoryClaim[]; more?: boolean },
  reply: () => Response | Promise<Response> = () => Response.json({ ok: true }),
) {
  const { container } = await renderAt("/settings/team/people", "team-admin", {
    reads: { [PATH]: () => Response.json({ more: false, ...answer() }) },
  });
  const writes: { method: string; path: string; body: unknown }[] = [];
  const answered = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = String(input);
      if (method === "GET" || !path.startsWith("/api/admin/people"))
        return answered(input, init);
      writes.push({
        method,
        path,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return reply();
    },
    { preconnect: originalFetch.preconnect },
  );
  return { container, writes, user: userEvent.setup({ document }) };
}

const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen().findByRole("button", { name: "核实 周敏" }));
  return within(await screen().findByRole("dialog"));
};

const save = (dialog: ReturnType<typeof within>) =>
  dialog.getByRole("button", { name: "保存结论" }) as HTMLButtonElement;

describe("成员页 › 目录认不出的人", () => {
  test(
    "没有这样的人就不出现这一节",
    async () => {
      const { container } = await openPeople(() => ({ claims: [] }));
      expect(container.textContent).not.toContain("目录认不出的人");
      expect(container.textContent).toContain("成员");
    },
    TEST_MS,
  );

  test(
    "两边的资料摆在一起，说清怎么核实的才能保存，交上去的是屏幕上这一版",
    async () => {
      let claims = [claimWith()];
      const { writes, user } = await openPeople(() => ({ claims }));
      const dialog = await openDialog(user);
      const facts = within(
        dialog.getByRole("region", { name: "公司目录里的人" }),
      );
      for (const fact of ["1042", "采购部", "dir-77", "在用"])
        facts.getByText(fact);
      const account = within(
        dialog.getByRole("region", { name: "这里的账号" }),
      );
      for (const fact of ["Google", "从未登录", "成员", "正常"])
        account.getByText(fact);

      expect(save(dialog).disabled).toBe(true);
      await user.click(dialog.getByRole("button", { name: "是同一个人" }));
      expect(save(dialog).disabled).toBe(true);
      await user.click(dialog.getByRole("combobox", { name: "怎么核实的" }));
      await user.click(
        await screen().findByRole("option", { name: "核对过人事记录" }),
      );
      expect(save(dialog).disabled).toBe(true);
      await user.type(dialog.getByLabelText("核实经过"), "   ");
      expect(save(dialog).disabled).toBe(true);
      await user.type(dialog.getByLabelText("核实经过"), "工号对得上 ");
      expect(writes).toEqual([]);

      claims = [claimWith({ decision: SAME })];
      await user.click(save(dialog));
      await waitFor(() => expect(screen().queryByRole("dialog")).toBeNull());
      expect(writes).toEqual([
        {
          method: "PUT",
          path: `${PATH}/c1/decision`,
          body: {
            version: "v1",
            decision: "same",
            basis: "hr_record",
            note: "工号对得上",
          },
        },
      ]);
      await screen().findByText(/是同一个人 · 王强 .* 核实 · 等目录接管/);
      screen().getByText(/Okta 需要在它的管理后台里对这个人点重试/);
    },
    TEST_MS,
  );

  test(
    "要留意的事按这个人的情况列出来",
    async () => {
      const cases: [Changes, ...RegExp[]][] = [
        [
          { account: { providers: ["credential"], emailVerified: false } },
          /邮箱没有验证过，谁都可能填这个邮箱/,
        ],
        [{ account: { admin: true } }, /这个账号是管理员/],
        [{ directory: { active: false } }, /会马上停用/],
        // 目录里也停用着，就不说会重新启用。
        [
          { directory: { active: false }, account: { revokedBy: "directory" } },
          /会马上停用/,
        ],
        [{ account: { revokedBy: "directory" } }, /会重新启用它/],
        [
          { account: { revokedBy: "administrator" } },
          /访问权限已经移除。.*不会恢复访问/,
        ],
        [{ account: { revokedBy: "self" } }, /是本人注销的。.*不会恢复访问/],
        [
          { account: { revokedBy: "xiongbao" } },
          /熊宝账号停用了，所以这里也停着。.*不会恢复访问/,
        ],
        [{ account: { stoppedUnnamed: true } }, /没有给能用的编号/],
        [
          {
            account: {
              xiongbao: { name: "敏敏", since: "2026-12-20T02:00:00.000Z" },
            },
          },
          /绑着熊宝账号「敏敏」。.*仍然能登录这个账号/,
        ],
        [
          { directory: { displayName: "周敏", email: "z@example.com" } },
          /不会变/,
        ],
        [{ account: { name: "周民" } }, /两边的姓名不一样/],
        [
          {
            account: { companySignIns: [{ providerId: "okta", id: "old-1" }] },
          },
          /另一个编号（Okta：old-1）.*仍然能登录/,
        ],
        [
          {
            account: { companySignIns: [{ providerId: "acme", id: "dir-77" }] },
          },
          /（acme）编号和目录里的一样，但还不能证明.*仍然能登录/,
        ],
        [{ account: { userId: "user-demo" } }, /这是你自己的账号/],
        [
          { inherits: true, account: { formerIds: ["gone-1"] } },
          /原来的条目（编号 gone-1）交给这个人/,
          /现在没有停用，原来的主人还能登录。.*移除他的访问权限/,
        ],
        [
          {
            inherits: true,
            account: { formerIds: ["gone-1"], revokedBy: "administrator" },
          },
          /原来的条目（编号 gone-1）交给这个人/,
          /访问权限已经移除/,
        ],
      ];
      for (const [changes, ...words] of cases) {
        const { user } = await openPeople(() => ({
          claims: [claimWith(changes)],
        }));
        const dialog = await openDialog(user);
        expect(
          dialog.getAllByRole("listitem").map((one) => one.textContent),
        ).toEqual(words.map((one) => expect.stringMatching(one)));
        cleanup();
        queryClient.clear();
        globalThis.fetch = originalFetch;
      }
    },
    TEST_MS,
  );

  test(
    "账号这边该看到的都列出来，每种停用说得不一样",
    async () => {
      const account = {
        emailVerified: false,
        admin: true,
        companySignIns: [{ providerId: "okta", id: "old-1" }],
        xiongbao: { name: "敏敏", since: "2026-12-20T02:00:00.000Z" },
        formerIds: ["gone-1"],
        stoppedUnnamed: true,
      };
      for (const [revokedBy, access] of [
        ["directory", "被公司目录停用"],
        ["administrator", "已移除"],
        ["self", "本人已注销"],
        ["xiongbao", "随熊宝账号停用"],
      ] as const) {
        const { user } = await openPeople(() => ({
          claims: [claimWith({ account: { ...account, revokedBy } })],
        }));
        const dialog = await openDialog(user);
        const facts = within(
          dialog.getByRole("region", { name: "这里的账号" }),
        );
        for (const fact of [
          access,
          "管理员",
          "zhou.min@example.com（没有验证过）",
          "Okta：old-1",
          "停用时目录没有给能用的编号、gone-1",
        ])
          facts.getByText(fact);
        facts.getByText(/^敏敏（.*绑定）$/);
        cleanup();
        queryClient.clear();
        globalThis.fetch = originalFetch;
      }
    },
    TEST_MS,
  );

  test(
    "正在保存的时候关不掉，保存好了才关",
    async () => {
      const answered = Promise.withResolvers<Response>();
      const { user, writes } = await openPeople(
        () => ({ claims: [claimWith()] }),
        () => answered.promise,
      );
      const dialog = await openDialog(user);
      await user.click(dialog.getByRole("button", { name: "是同一个人" }));
      await user.click(dialog.getByRole("combobox", { name: "怎么核实的" }));
      await user.click(
        await screen().findByRole("option", { name: "当面核对过本人" }),
      );
      await user.type(dialog.getByLabelText("核实经过"), "看过工牌");
      await user.click(save(dialog));
      await dialog.findByRole("button", { name: "正在保存…" });
      await user.keyboard("{Escape}");
      expect(screen().queryByRole("dialog")).not.toBeNull();
      answered.resolve(Response.json({ ok: true }));
      await waitFor(() => expect(screen().queryByRole("dialog")).toBeNull());
      expect(writes).toHaveLength(1);
    },
    TEST_MS,
  );

  test(
    "没有要留意的就不列；目录删掉的旧编号不再提醒",
    async () => {
      const { user } = await openPeople(() => ({
        claims: [
          claimWith({
            account: {
              companySignIns: [{ providerId: "okta", id: "old-1" }],
              formerIds: ["old-1"],
            },
          }),
        ],
      }));
      const dialog = await openDialog(user);
      expect(dialog.queryAllByRole("listitem")).toEqual([]);
    },
    TEST_MS,
  );

  test(
    "选了结论，说清楚接下来会怎样",
    async () => {
      const { user } = await openPeople(() => ({
        claims: [claimWith({ directory: { email: "z@example.com" } })],
      }));
      const dialog = await openDialog(user);
      await user.click(dialog.getByRole("button", { name: "是同一个人" }));
      expect(dialog.getByRole("status").textContent).toMatch(
        /会接管这个账号：分组以目录为准，姓名和邮箱保持不变/,
      );
      await user.click(dialog.getByRole("button", { name: "不是同一个人" }));
      // 目录里已经换过邮箱了，不用再换。
      expect(dialog.getByRole("status").textContent).toMatch(
        /公司登录不能打开这个账号.*谁都不能凭这个邮箱.*会用新邮箱给对方另建账号。$/,
      );
    },
    TEST_MS,
  );

  test(
    "答「不是同一个人」：说清楚谁会退出、目录里要改什么",
    async () => {
      for (const [given, says] of [
        [{}, /请在公司目录里给对方换一个邮箱。$/],
        [{ inherits: true }, /换一个用户名和邮箱，再重新推送。$/],
        [
          {
            account: {
              companySignIns: [{ providerId: "okta", id: "dir-77" }],
              olderSignIn: true,
              xiongbao: { name: "敏敏", since: "2026-12-20T02:00:00.000Z" },
            },
          },
          /在所有设备上都会退出.*其他登录方式也会断开，不能再加回来。.*熊宝账号、聊天账号和外部账号，配对的电脑，还有手机上的通知，也都会断开，要由主人重新设置。熊宝账号断开的话，凭它安排的任务也会停下，等主人看过再恢复。$/,
        ],
        [
          {
            account: {
              admin: true,
              companySignIns: [{ providerId: "okta", id: "dir-77" }],
            },
          },
          /要由主人重新设置。从那以后用这个账号发出、还没用掉的邀请也会作废。$/,
        ],
        [
          {
            account: {
              companySignIns: [{ providerId: "okta", id: "dir-77" }],
              providers: ["github", "okta"],
            },
          },
          /没有更早的登录方式，所以其他登录方式（GitHub）会留下，请和主人核对/,
        ],
        [
          {
            account: {
              companySignIns: [{ providerId: "okta", id: "dir-77" }],
              providers: ["okta"],
            },
          },
          /没有别的登录方式，断开以后谁也登录不了/,
        ],
        [
          {
            account: { companySignIns: [{ providerId: "okta", id: "old-1" }] },
          },
          /（Okta：old-1）编号不一样，不会断开，仍然能登录。.*改正编号/,
        ],
        [
          {
            account: {
              xiongbao: { name: "敏敏", since: "2026-12-20T02:00:00.000Z" },
            },
          },
          /没有记录说明对方登录进来过，所以这个账号绑着的熊宝账号不会断开。$/,
        ],
      ] as [Parameters<typeof claimWith>[0], RegExp][]) {
        const { user } = await openPeople(() => ({
          claims: [claimWith(given)],
        }));
        const dialog = await openDialog(user);
        await user.click(dialog.getByRole("button", { name: "不是同一个人" }));
        expect(dialog.getByRole("status").textContent).toMatch(says);
        cleanup();
        queryClient.clear();
      }
    },
    TEST_MS,
  );

  test(
    "是自己的账号，就不能答「不是同一个人」",
    async () => {
      const { user } = await openPeople(() => ({
        claims: [claimWith({ account: { userId: "user-demo" } })],
      }));
      const dialog = await openDialog(user);
      const button = (name: string) =>
        dialog.getByRole("button", { name }) as HTMLButtonElement;
      await waitFor(() => expect(button("不是同一个人").disabled).toBe(true));
      expect(button("是同一个人").disabled).toBe(false);
    },
    TEST_MS,
  );

  test(
    "一打开停在标题上，不停在「是同一个人」上",
    async () => {
      const { user } = await openPeople(() => ({ claims: [claimWith()] }));
      const dialog = await openDialog(user);
      await waitFor(() =>
        expect(document.activeElement).toBe(
          dialog.getByRole("heading", { name: /核实「周敏」/ }),
        ),
      );
    },
    TEST_MS,
  );

  test(
    "对话框开着时资料变了，选好的结论作废，看过新的才能再选",
    async () => {
      let claims = [claimWith()];
      const { user } = await openPeople(() => ({ claims }));
      const dialog = await openDialog(user);
      await user.type(dialog.getByLabelText("核实经过"), "看过工牌");
      await user.click(dialog.getByRole("button", { name: "是同一个人" }));
      expect(save(dialog).disabled).toBe(true);
      await user.click(dialog.getByRole("combobox", { name: "怎么核实的" }));
      await user.click(
        await screen().findByRole("option", { name: "当面核对过本人" }),
      );
      expect(dialog.getByRole("status").textContent).toMatch(
        /姓名和分组以目录为准/,
      );
      expect(save(dialog).disabled).toBe(false);
      claims = [
        claimWith({ version: "v2", directory: { displayName: "周敏敏" } }),
      ];
      await act(() => queryClient.invalidateQueries());
      await dialog.findByText("资料刚刚变了，请看过新的资料再选。");
      dialog.getByText("周敏敏");
      expect(save(dialog).disabled).toBe(true);
    },
    TEST_MS,
  );

  test(
    "同事抢先下了结论：看得到是谁、怎么核实的，不能再盖过去",
    async () => {
      let claims = [claimWith()];
      const { user } = await openPeople(() => ({ claims }));
      const dialog = await openDialog(user);
      expect(dialog.queryByRole("region", { name: "上次的结论" })).toBeNull();
      claims = [
        claimWith({
          version: "v2",
          decision: { ...SAME, answer: "different", until: null },
        }),
      ];
      await act(() => queryClient.invalidateQueries());
      const last = await dialog.findByRole("region", { name: "上次的结论" });
      expect(last.textContent).toMatch(
        /王强.*不是同一个人（当面核对过本人）。在前台看过工牌.*现在有效/,
      );
      for (const name of ["是同一个人", "不是同一个人"])
        expect(
          dialog.getByRole<HTMLButtonElement>("button", { name }).disabled,
        ).toBe(true);
    },
    TEST_MS,
  );

  test(
    "撤回被拒绝，名单又空了，也要看到为什么",
    async () => {
      let claims = [claimWith({ decision: SAME })];
      const { user } = await openPeople(
        () => ({ claims }),
        () =>
          Response.json({ error: "公司目录可能已经接管了。" }, { status: 404 }),
      );
      claims = [];
      await user.click(
        await screen().findByRole("button", { name: "撤回对 周敏 的结论" }),
      );
      const alert = await screen().findByText("公司目录可能已经接管了。");
      expect(alert.getAttribute("role")).toBe("alert");
    },
    TEST_MS,
  );

  test(
    "同一页上改了谁的角色，名单跟着重新读：核实的人不是管理员了，结论就不算",
    async () => {
      let reads = 0;
      const { user, writes } = await openPeople(
        () => {
          reads += 1;
          return { claims: [claimWith({ decision: SAME })] };
        },
        () => Response.json({ person: {} }),
      );
      const before = reads;
      const toggles = await screen().findAllByRole("switch", {
        name: /^管理员：/,
      });
      const usable = toggles.find(
        (one) => one.getAttribute("aria-disabled") !== "true",
      );
      await user.click(usable as HTMLElement);
      expect(writes.map(({ path }) => path)).toEqual([
        expect.stringMatching(/\/role$/),
      ]);
      await waitFor(() => expect(reads).toBeGreaterThan(before));
    },
    TEST_MS,
  );

  test(
    "名单读不到就说读不到",
    async () => {
      const { container } = await renderAt(
        "/settings/team/people",
        "team-admin",
        {
          reads: {
            [PATH]: () => Response.json({ error: "读不了。" }, { status: 500 }),
          },
        },
      );
      expect(container.textContent).toContain("读不了。");
    },
    TEST_MS,
  );

  test(
    "目录里还有旧条目，就不能选「是同一个人」，说明先删旧条目",
    async () => {
      const { user } = await openPeople(() => ({
        claims: [claimWith({ held: { externalId: "dir-old", active: false } })],
      }));
      const dialog = await openDialog(user);
      dialog.getByText(/旧条目（编号 dir-old）。请先在目录里删除旧条目/);
      expect(
        dialog.getByRole<HTMLButtonElement>("button", { name: "是同一个人" })
          .disabled,
      ).toBe(true);
      expect(
        dialog.getByRole<HTMLButtonElement>("button", { name: "不是同一个人" })
          .disabled,
      ).toBe(false);
    },
    TEST_MS,
  );

  test(
    "资料刚变：服务端拒绝，换上新资料，结论要重新选",
    async () => {
      let claims = [claimWith()];
      const refusals = [
        Response.json(
          { error: "资料刚刚有变化，请看过新的资料再下结论。" },
          { status: 409 },
        ),
      ];
      const { writes, user } = await openPeople(
        () => ({ claims }),
        () => refusals.shift() ?? Response.json({ ok: true }),
      );
      const dialog = await openDialog(user);
      await user.click(dialog.getByRole("button", { name: "不是同一个人" }));
      await user.click(dialog.getByRole("combobox", { name: "怎么核实的" }));
      await user.click(
        await screen().findByRole("option", { name: "当面核对过本人" }),
      );
      await user.type(dialog.getByLabelText("核实经过"), "本人说不是");
      claims = [
        claimWith({ version: "v2", directory: { displayName: "周敏敏" } }),
      ];
      await user.click(save(dialog));
      await dialog.findByText("资料刚刚有变化，请看过新的资料再下结论。");
      await dialog.findByText("周敏敏");
      expect(save(dialog).disabled).toBe(true);
      await user.click(dialog.getByRole("button", { name: "不是同一个人" }));
      await user.click(save(dialog));
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes.map(({ body }) => body)).toEqual([
        expect.objectContaining({ version: "v1", decision: "different" }),
        expect.objectContaining({ version: "v2", decision: "different" }),
      ]);
    },
    TEST_MS,
  );

  test(
    "下过的结论可以撤回；过期或资料变了的，要重新核实",
    async () => {
      let claims = [claimWith({ decision: SAME })];
      const { writes, user } = await openPeople(() => ({ claims }));
      expect(screen().queryByRole("button", { name: "核实 周敏" })).toBeNull();
      claims = [claimWith()];
      await user.click(
        await screen().findByRole("button", { name: "撤回对 周敏 的结论" }),
      );
      await screen().findByRole("button", { name: "核实 周敏" });
      expect(writes).toEqual([
        {
          method: "DELETE",
          path: `${PATH}/c1/decision?version=v1`,
          body: null,
        },
      ]);
      cleanup();
      queryClient.clear();
      globalThis.fetch = originalFetch;
      for (const [lapsed, words] of [
        ["changed", /资料变了，请重新核实/],
        ["expired", /已经超过 7 天/],
        ["decider", /后来不是管理员了，或者被停用过，请重新核实/],
      ] as const) {
        await openPeople(() => ({
          claims: [claimWith({ decision: { ...SAME, lapsed } })],
        }));
        await screen().findByText(words);
        await screen().findByRole("button", { name: "核实 周敏" });
        cleanup();
        queryClient.clear();
        globalThis.fetch = originalFetch;
      }
    },
    TEST_MS,
  );
});

test(
  "登录设置的 SCIM 一行：有人等着核实才写人数和去处，已经有结论的不算",
  async () => {
    for (const [configured, claims, expected] of [
      [true, [claimWith(), claimWith({ decision: SAME })], true],
      [true, [claimWith({ decision: SAME })], false],
      [false, [claimWith()], false],
    ] as const) {
      const { container } = await renderAt("/settings/team", "team-admin", {
        reads: {
          "/api/admin/enterprise": {
            ...ENTERPRISE,
            scim: { ...ENTERPRISE.scim, configured },
          },
          [PATH]: { claims, more: false },
        },
      });
      const section = container.querySelector<HTMLElement>("section#sign-in");
      if (!section) throw new Error("没有 #sign-in 一节");
      expect(section.textContent?.includes("有 1 个人目录认不出来")).toBe(
        expected,
      );
      if (expected)
        expect(
          within(section)
            .getByRole("link", { name: "到成员页逐个核实" })
            .getAttribute("href"),
        ).toBe("/settings/team/people");
      cleanup();
      queryClient.clear();
      globalThis.fetch = originalFetch;
    }
  },
  TEST_MS,
);
