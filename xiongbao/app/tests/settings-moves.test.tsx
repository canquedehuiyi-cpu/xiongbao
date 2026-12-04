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
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import { authKeys } from "@/lib/auth/queries";
import { parseSearchText, searchText } from "@/lib/search-text";
import {
  movedHref,
  resolveMove,
  resolveMoveIn,
  SETTINGS_MOVES,
  type SettingsMove,
} from "@/lib/settings/moves";
import { queryClient } from "@/query-client";
import { routeTree } from "@/routeTree.gen";
import { renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 旧地址表（`SETTINGS_MOVES`）的测试，三层：
 * 1. 匹配规则：拿小的合成表测纯函数 `resolveMoveIn`，不依赖真表里放了什么。
 * 2. 真表本身：排序约束、`movedHref`。
 * 3. 经真实路由树：每一行真的走一遍重定向，落到新地址。后续 PR 加行时，表驱动那一组自动覆盖新行；
 *    有特殊行为的行（带参数、`only`、要看门控的）在文件末尾另加用例。
 */

const move = (
  over: Partial<SettingsMove> & { from: string },
): SettingsMove => ({
  id: "T",
  to: "/to",
  ...over,
});

describe("匹配规则（合成表）", () => {
  test("$name 只匹配一段，段数不对不命中", () => {
    const table = [move({ from: "/a/$name", to: "/b/$name" })];
    expect(resolveMoveIn(table, "/a/x", {})).toBe("/b/x");
    expect(resolveMoveIn(table, "/a", {})).toBeNull();
    expect(resolveMoveIn(table, "/a/x/y", {})).toBeNull();
    expect(resolveMoveIn(table, "/z/x", {})).toBeNull();
  });

  test("结尾 /$ 匹配余下全部，可以为空", () => {
    const table = [move({ from: "/a/$", to: "/b/$" })];
    expect(resolveMoveIn(table, "/a/x/y", {})).toBe("/b/x/y");
    expect(resolveMoveIn(table, "/a/x", {})).toBe("/b/x");
    expect(resolveMoveIn(table, "/a", {})).toBe("/b");
    expect(resolveMoveIn(table, "/a/", {})).toBe("/b");
    expect(resolveMoveIn(table, "/ab/x", {})).toBeNull();
  });

  test("命名参数和余下部分可以一起用", () => {
    const table = [move({ from: "/a/$key/tools/$", to: "/b/$key/t/$" })];
    expect(resolveMoveIn(table, "/a/k1/tools/x/y", {})).toBe("/b/k1/t/x/y");
    expect(resolveMoveIn(table, "/a/k1/tools", {})).toBe("/b/k1/t");
  });

  test("先写的先匹配", () => {
    const table = [
      move({ from: "/a/special", to: "/first" }),
      move({ from: "/a/$name", to: "/second/$name" }),
    ];
    expect(resolveMoveIn(table, "/a/special", {})).toBe("/first");
    expect(resolveMoveIn(table, "/a/other", {})).toBe("/second/other");
    const reversed = [...table].reverse();
    expect(resolveMoveIn(reversed, "/a/special", {})).toBe("/second/special");
  });

  test("search：all 带全部，列表只带列出的，省略不带", () => {
    const search = { a: "1", b: "two", c: true };
    expect(
      resolveMoveIn([move({ from: "/f", search: "all" })], "/f", search),
    ).toBe("/to?a=1&b=two&c=true");
    expect(
      resolveMoveIn([move({ from: "/f", search: ["b", "zzz"] })], "/f", search),
    ).toBe("/to?b=two");
    expect(resolveMoveIn([move({ from: "/f" })], "/f", search)).toBe("/to");
    expect(resolveMoveIn([move({ from: "/f", search: "all" })], "/f", {})).toBe(
      "/to",
    );
  });

  test("search：值按它在地址里的文字带上，null、true、数字都不丢", () => {
    const table = [move({ from: "/f", search: "all" })];
    expect(
      resolveMoveIn(table, "/f", {
        code: "1.0",
        n: null,
        ok: true,
        count: 3,
        obj: { a: 1 },
      }),
    ).toBe(
      `/to?code=1.0&n=null&ok=true&count=3&obj=${encodeURIComponent('{"a":1}')}`,
    );
  });

  test("hash 放在查询后面", () => {
    const table = [move({ from: "/f", hash: "here", search: ["q"] })];
    expect(resolveMoveIn(table, "/f", { q: "1" })).toBe("/to?q=1#here");
    expect(resolveMoveIn(table, "/f", {})).toBe("/to#here");
  });

  test("only 不满足时这一行当作没写，继续往下找", () => {
    const table = [
      move({ from: "/f", to: "/focused", only: (s) => s.focus !== undefined }),
      move({ from: "/f", to: "/plain" }),
    ];
    expect(resolveMoveIn(table, "/f", { focus: "x" })).toBe("/focused");
    expect(resolveMoveIn(table, "/f", {})).toBe("/plain");
    expect(resolveMoveIn([table[0] as SettingsMove], "/f", {})).toBeNull();
  });

  test("参数值解码一次再编码一次：%2F 和中文原样保留，不二次编码", () => {
    const table = [move({ from: "/a/$name", to: "/b/$name" })];
    expect(resolveMoveIn(table, "/a/x%2Fy", {})).toBe("/b/x%2Fy");
    const chinese = encodeURIComponent("日报");
    expect(resolveMoveIn(table, `/a/${chinese}`, {})).toBe(`/b/${chinese}`);
    expect(resolveMoveIn(table, "/a/%2520", {})).toBe("/b/%2520");
    const rest = [move({ from: "/a/$", to: "/b/$" })];
    expect(resolveMoveIn(rest, `/a/x%2Fy/${chinese}`, {})).toBe(
      `/b/x%2Fy/${chinese}`,
    );
  });

  test("路径里的坏转义不抛错", () => {
    const table = [move({ from: "/a/$name", to: "/b/$name" })];
    expect(() => resolveMoveIn(table, "/a/%E0%A4%A", {})).not.toThrow();
  });
});

describe("真表", () => {
  test("表里具体地址排在同前缀参数地址前面", () => {
    const offenders: string[] = [];
    SETTINGS_MOVES.forEach((later, j) => {
      if (later.from.includes("$")) return;
      SETTINGS_MOVES.slice(0, j).forEach((earlier) => {
        // 前面的行若是参数 / 余下模式，且能匹配后面这个具体地址（无 only 限制），就吞掉了它。
        if (earlier.only) return;
        if (resolveMoveIn([earlier], later.from, {}) !== null) {
          offenders.push(`${earlier.id} 吞掉了 ${later.id}（${later.from}）`);
        }
      });
    });
    expect(offenders).toEqual([]);
  });

  test("行号不重复", () => {
    const ids = SETTINGS_MOVES.map((row) => row.id);
    // 同一行号可以对应带 only 的两条，但不能完全相同的 from + id 重复
    const keys = SETTINGS_MOVES.map((row) => `${row.id} ${row.from}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(ids.every((id) => /^U\d{2}$/.test(id))).toBe(true);
  });

  test("movedHref 换服务器发来的旧地址；未知地址原样返回，查询和锚点不丢", () => {
    expect(movedHref("/plans")).toBe("/settings/plans");
    expect(movedHref("/plans#top")).toBe("/settings/plans#top");
    expect(movedHref("/settings/notifications")).toBe(
      "/settings/notifications",
    );
    expect(movedHref("/settings/notifications?x=1#y")).toBe(
      "/settings/notifications?x=1#y",
    );
  });

  test("resolveMove 读真表", () => {
    expect(resolveMove("/plans", {})).toBe("/settings/plans");
    expect(resolveMove("/settings/plans", {})).toBeNull();
  });
});

/* ------------------------------ 经真实路由树 ------------------------------ */

class OfflineWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  onclose = null;
  onerror = null;
  onmessage = null;
  onopen = null;
  close() {}
  send() {}
}

const member = {
  id: "alice",
  name: "Alice Park",
  email: "alice@example.com",
  role: "user" as const,
  onboarding: null,
};

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  const answers = new Map<string, unknown>([
    ["GET /api/agents", { agents: [] }],
    ["GET /api/channels", { channels: [], nextCursor: null }],
    ["GET /api/bots/attention", { bots: [], lastPingId: null }],
    ["GET /api/runtime/info", { version: "test", agents: {} }],
  ]);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      const answer = answers.get(`${init?.method ?? "GET"} ${path}`);
      if (answer !== undefined) return Response.json(answer);
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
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

const LOAD = { timeout: 25000 };
const TEST_MS = 30000;

function openAt(path: string, as: "member" | "admin" = "member") {
  queryClient.setQueryData(
    authKeys.currentUser(),
    as === "admin" ? { ...member, role: "admin" } : member,
  );
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const finalHref = () => {
    const { pathname, searchStr, hash } = router.state.location;
    return `${pathname}${searchStr}${hash ? `#${hash}` : ""}`;
  };
  return { router, view, finalHref };
}

/** 表里一行的样例旧地址：把 `$name` 换成 `sample`，结尾 `$` 换成 `rest/part`。 */
function sample(row: SettingsMove): string {
  return row.from
    .replace(/\/\$$/, "/rest/part")
    .replace(/\$[A-Za-z]+/g, "sample");
}

function expected(row: SettingsMove): string {
  const rest = resolveMoveIn([row], sample(row), {});
  if (rest === null) throw new Error(`${row.id} 样例地址没命中自己`);
  return rest;
}

describe("每一行经真实路由落到新地址", () => {
  /*
   * 以团队版管理员打开（能力接口没答，按团队版）：只有管理员进得去的子页（`guardSubpage("team-admin")`）
   * 才不被守卫送走。成员与个人版的去向由各行的专门用例覆盖。
   */
  for (const row of SETTINGS_MOVES) {
    // 带 only 的行要特定的查询参数才转，由各自的专门用例覆盖。
    if (row.only) continue;
    test(
      `${row.id} ${row.from} 落到 ${row.to}${row.hash ? `#${row.hash}` : ""}`,
      async () => {
        const { finalHref } = openAt(sample(row), "admin");
        await waitFor(() => expect(finalHref()).toBe(expected(row)), LOAD);
      },
      TEST_MS,
    );
  }
});

test(
  "U01 /plans 仍去 /settings/plans（服务端 upgradeUrl 的契约）",
  async () => {
    const { finalHref } = openAt("/plans");
    await waitFor(() => expect(finalHref()).toBe("/settings/plans"), LOAD);
  },
  TEST_MS,
);

test(
  "表里没有的 /settings/<未知> 走 notFound，不画空页",
  async () => {
    const { finalHref } = openAt("/settings/no-such-page");
    // 根路由的 notFoundComponent 把人送回首页。
    await waitFor(() => expect(finalHref()).toBe("/"), LOAD);
  },
  TEST_MS,
);

test(
  "§7 表外的 /admin/whatever 送 /settings/team，不是空页",
  async () => {
    // 管理后台解散（Task 28，§5.10）：表外的 /admin 地址不再走 notFound 回首页，落到团队管理；
    // 成员和个人版到那里再被团队管理的守卫送回 /settings。
    const admin = await renderAt("/admin/whatever", "team-admin");
    expect(admin.finalHref()).toBe("/settings/team");
    expect(admin.container.querySelector("h1")?.textContent).toBe("团队管理");
    cleanup();
    queryClient.clear();
    const nested = await renderAt("/admin/no/such/page?x=1", "team-admin");
    expect(nested.finalHref()).toBe("/settings/team");
    cleanup();
    queryClient.clear();
    const member = await renderAt("/admin/whatever", "team-member");
    expect(member.finalHref()).toBe("/settings");
    cleanup();
    queryClient.clear();
    const personal = await renderAt("/admin/whatever", "personal");
    expect(personal.finalHref()).toBe("/settings");
  },
  TEST_MS * 4,
);

/* -------------------- U51、U52：电脑页并进电脑与设备（Task 6） -------------------- */

test("U51 /admin/computers 对成员也先转走（admin 路由的预检），落在电脑与设备页顶，团队的电脑一节不画", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/computers",
    "team-member",
  );
  expect(finalHref()).toBe("/settings/devices#team-computers");
  expect(container.querySelector("h1")?.textContent).toBe("电脑与设备");
  expect(container.querySelector("#team-computers")).toBeNull();
  expect(container.textContent).not.toContain("出了点问题");
}, 60000);

test("U51 /admin/computers 对管理员落到团队的电脑一节", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/computers",
    "team-admin",
  );
  expect(finalHref()).toBe("/settings/devices#team-computers");
  expect(container.querySelector("section#team-computers")).not.toBeNull();
}, 60000);

test("U51 /admin/computers 在个人版落到你的员工的浏览器一节（个人版没有团队的电脑）", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/computers",
    "personal",
  );
  expect(finalHref()).toBe("/settings/devices#this-computer");
  expect(container.querySelector("section#this-computer")).not.toBeNull();
  expect(container.querySelector("#team-computers")).toBeNull();
}, 60000);

test("U52 /settings/computer 对团队版管理员落到团队的电脑一节", async () => {
  const { container, finalHref } = await renderAt(
    "/settings/computer",
    "team-admin",
  );
  expect(finalHref()).toBe("/settings/devices#team-computers");
  expect(container.querySelector("section#team-computers")).not.toBeNull();
}, 60000);

test("U52 /settings/computer 在个人版落到你的员工的浏览器一节", async () => {
  const { container, finalHref } = await renderAt(
    "/settings/computer",
    "personal",
  );
  expect(finalHref()).toBe("/settings/devices#this-computer");
  expect(container.querySelector("section#this-computer")).not.toBeNull();
}, 60000);

test("服务器发来的电脑页旧地址换成新地址（部署清单、动作推演）", () => {
  expect(movedHref("/admin/computers")).toBe(
    "/settings/devices#team-computers",
  );
  expect(movedHref("/settings/computer")).toBe(
    "/settings/devices#this-computer",
  );
});

/* -------------------- U41：审批收件箱的 focus 链接（Task 9） -------------------- */

test("U41 /settings/approvals?focus=r1 转到 /approvals?focus=r1；不带 focus 不转", () => {
  expect(resolveMove("/settings/approvals", { focus: "r1" })).toBe(
    "/approvals?focus=r1",
  );
  expect(resolveMove("/settings/approvals", {})).toBeNull();
  expect(resolveMove("/settings/approvals", { focus: 1 })).toBeNull();
  expect(movedHref("/settings/approvals?focus=r1")).toBe("/approvals?focus=r1");
  expect(movedHref("/settings/approvals#my-rules")).toBe(
    "/settings/approvals#my-rules",
  );
});

test("U41 经真实路由：带 focus 落到 /approvals?focus=r1，不带 focus 留在审批与安全", async () => {
  const withFocus = await renderAt(
    "/settings/approvals?focus=r1",
    "team-member",
  );
  expect(withFocus.finalHref()).toBe("/approvals?focus=r1");
  cleanup();
  queryClient.clear();
  const plain = await renderAt("/settings/approvals", "team-member");
  expect(plain.finalHref()).toBe("/settings/approvals");
  expect(plain.container.querySelector("h1")?.textContent).toBe("审批与安全");
}, 90000);

/* -------------------- U42–U50：审批与安全的子页（Task 11） -------------------- */

test("服务器发来的动作推演旧地址换成新地址（U42、U45）", () => {
  expect(movedHref("/admin/approvals")).toBe(
    "/settings/approvals#team-approvals",
  );
  expect(movedHref("/admin/boundaries")).toBe("/settings/approvals/boundaries");
  expect(movedHref("/admin/boundaries/3")).toBe(
    "/settings/approvals/boundaries/3",
  );
  expect(movedHref("/admin/what-if")).toBe("/settings/approvals/what-if");
  expect(movedHref("/admin/audit")).toBe("/settings/approvals/audit");
  expect(movedHref("/settings/activity")).toBe("/settings/approvals/audit");
});

test("U48–U50 带着地址参数走：?bot= 和 ?action= 不丢", () => {
  expect(movedHref("/admin/audit?bot=b1")).toBe(
    "/settings/approvals/audit?bot=b1",
  );
  expect(movedHref("/settings/activity?bot=b1")).toBe(
    "/settings/approvals/audit?bot=b1",
  );
  expect(movedHref("/admin/what-if?action=a1")).toBe(
    "/settings/approvals/what-if?action=a1",
  );
});

/** 返回按钮：文字是审批与安全、指向审批与安全某一节的那个链接。 */
function backLink(container: HTMLElement): string | null {
  const link = [...container.querySelectorAll("a")].find(
    (a) =>
      a.textContent?.trim() === "审批与安全" &&
      (a.getAttribute("href") ?? "").startsWith("/settings/approvals#"),
  );
  return link?.getAttribute("href") ?? null;
}

test("U45 /admin/boundaries 去 /settings/approvals/boundaries，返回按钮回审批与安全", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/boundaries",
    "team-admin",
  );
  expect(finalHref()).toBe("/settings/approvals/boundaries");
  expect(container.querySelector("h1")?.textContent).toBe("边界规则");
  expect(backLink(container)).toBe("/settings/approvals#boundaries");
}, 60000);

test("U49 /settings/activity 与 U48 /admin/audit 都去 /settings/approvals/audit，标题审计记录", async () => {
  const personal = await renderAt("/settings/activity", "personal");
  expect(personal.finalHref()).toBe("/settings/approvals/audit");
  expect(personal.container.querySelector("h1")?.textContent).toBe("审计记录");
  expect(backLink(personal.container)).toBe("/settings/approvals#audit");
  cleanup();
  queryClient.clear();
  const admin = await renderAt("/admin/audit", "team-admin");
  expect(admin.finalHref()).toBe("/settings/approvals/audit");
  expect(admin.container.querySelector("h1")?.textContent).toBe("审计记录");
  expect(backLink(admin.container)).toBe("/settings/approvals#audit");
}, 120000);

test("U48–U50 路由级：参数在整条重定向里还在", async () => {
  const audit = await renderAt("/admin/audit?bot=b1", "team-admin");
  expect(audit.finalHref()).toBe("/settings/approvals/audit?bot=b1");
  cleanup();
  queryClient.clear();
  const activity = await renderAt("/settings/activity?bot=b1", "personal");
  expect(activity.finalHref()).toBe("/settings/approvals/audit?bot=b1");
  cleanup();
  queryClient.clear();
  const whatIf = await renderAt("/admin/what-if?action=a1", "team-admin");
  expect(whatIf.finalHref()).toBe("/settings/approvals/what-if?action=a1");
}, 180000);

test("团队版成员打开 /settings/approvals/boundaries 被送回 /settings/approvals", async () => {
  const { container, finalHref } = await renderAt(
    "/settings/approvals/boundaries",
    "team-member",
  );
  expect(finalHref()).toBe("/settings/approvals");
  expect(container.querySelector("h1")?.textContent).toBe("审批与安全");
}, 60000);

test("个人版打开 /admin/boundaries：U45 → /settings/approvals/boundaries → 送回 /settings", async () => {
  const { finalHref } = await renderAt("/admin/boundaries", "personal");
  expect(finalHref()).toBe("/settings");
}, 60000);

test("团队版成员打开审计记录（新旧地址）被送回 /settings/approvals", async () => {
  const fresh = await renderAt("/settings/approvals/audit", "team-member");
  expect(fresh.finalHref()).toBe("/settings/approvals");
  cleanup();
  queryClient.clear();
  const old = await renderAt("/admin/audit", "team-member");
  expect(old.finalHref()).toBe("/settings/approvals");
}, 120000);

describe("只有团队版管理员进得去的子页：成员被送回审批与安全", () => {
  for (const path of [
    "/settings/approvals/boundaries/new",
    "/settings/approvals/boundaries/0",
    "/settings/approvals/guidance",
    "/settings/approvals/describe",
    "/settings/approvals/what-if",
    "/admin/approvals/guidance",
    "/admin/what-if",
  ]) {
    test(
      path,
      async () => {
        const { finalHref } = openAt(path);
        await waitFor(
          () => expect(finalHref()).toBe("/settings/approvals"),
          LOAD,
        );
      },
      TEST_MS,
    );
  }
});

test("U42 /admin/approvals 对成员落在审批与安全页顶，团队的审批设置一节不画、不报错", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/approvals",
    "team-member",
  );
  expect(finalHref()).toBe("/settings/approvals#team-approvals");
  expect(container.querySelector("h1")?.textContent).toBe("审批与安全");
  expect(container.querySelector("#team-approvals")).toBeNull();
  expect(container.textContent).not.toContain("出了点问题");
}, 60000);

test("U42 /admin/approvals 对管理员落到团队的审批设置一节", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/approvals",
    "team-admin",
  );
  expect(finalHref()).toBe("/settings/approvals#team-approvals");
  expect(container.querySelector("section#team-approvals")).not.toBeNull();
}, 60000);

/* -------------------- U33、U34：员工与模型（Task 19） -------------------- */

test("U34 /admin/providers 对成员也先转走，落在员工与模型页顶，团队的模型一节不画、不报错", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/providers",
    "team-member",
  );
  expect(finalHref()).toBe("/settings/models#team-models");
  expect(container.querySelector("h1")?.textContent).toBe("员工与模型");
  expect(container.querySelector("#team-models")).toBeNull();
  expect(container.textContent).not.toContain("出了点问题");
}, 60000);

test("U34 /admin/providers 对管理员落到团队的模型一节", async () => {
  const { container, finalHref } = await renderAt(
    "/admin/providers",
    "team-admin",
  );
  expect(finalHref()).toBe("/settings/models#team-models");
  expect(container.querySelector("section#team-models")).not.toBeNull();
}, 60000);

test("U33 /capabilities/models 在个人版也落到模型库一节；表里没有的 /capabilities/<未知> 走 notFound", async () => {
  const { container, finalHref } = await renderAt(
    "/capabilities/models",
    "personal",
  );
  expect(finalHref()).toBe("/settings/models#model-library");
  expect(container.querySelector("section#model-library")).not.toBeNull();
  cleanup();
  queryClient.clear();
  const unknown = await renderAt("/capabilities/no-such-tab", "team-member");
  expect(unknown.finalHref()).toBe("/");
}, 60000);

test("服务器发来的模型库、模型提供方旧地址换成新地址", () => {
  expect(movedHref("/capabilities/models")).toBe(
    "/settings/models#model-library",
  );
  expect(movedHref("/admin/providers")).toBe("/settings/models#team-models");
});

/* -------------------- U04、U11：连接（Task 21） -------------------- */

test("服务器发来的旧连接地址换成新地址（U04 带全部参数，U11 落到团队的应用）", () => {
  expect(movedHref("/connections?error=x&foo=1")).toBe(
    "/settings/connections/apps?error=x&foo=1",
  );
  expect(movedHref("/connections?code=1.0&state=x")).toBe(
    "/settings/connections/apps?code=1.0&state=x",
  );
  expect(movedHref("/admin/plugins")).toBe(
    "/settings/connections/apps#team-apps",
  );
});

test(
  "U04 经应用自己的地址解析（parseSearchText）：?code=1.0&state=x 原样带到 /settings/connections/apps",
  async () => {
    queryClient.setQueryData(authKeys.currentUser(), member);
    const router = createRouter({
      routeTree,
      context: { queryClient },
      parseSearch: parseSearchText,
      history: createMemoryHistory({
        initialEntries: ["/connections?code=1.0&state=x&error=access_denied"],
      }),
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    await waitFor(
      () =>
        expect(router.state.location.pathname).toBe(
          "/settings/connections/apps",
        ),
      LOAD,
    );
    expect(router.state.location.search as Record<string, unknown>).toEqual({
      code: "1.0",
      state: "x",
      error: "access_denied",
    });
  },
  TEST_MS,
);

/* ------ U02、U03、U05–U10、U12–U17：应用页、工具页、员工页与目录页（Task 22） ------ */

/**
 * 按生产的地址解析（`parseSearchText`）走一遍真实路由，记下途经的每一站（路径和解析后的参数）：落地页读完
 * 回跳参数会从地址里清掉（应用列表清 `connected/authorized/linked`，应用页清 `action/connect`），所以
 * 「参数带到了」要看重定向落地那一站，而不是最后的地址。参数按页面读它的方式（`searchText`）比：路由把
 * `1` 解析成数字，页面读回来仍是「1」。
 */
function openAsProduction(path: string, as: "member" | "admin" = "member") {
  queryClient.setQueryData(
    authKeys.currentUser(),
    as === "admin" ? { ...member, role: "admin" } : member,
  );
  const router = createRouter({
    routeTree,
    context: { queryClient },
    parseSearch: parseSearchText,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const visited: { pathname: string; search: Record<string, unknown> }[] = [];
  for (const event of ["onBeforeLoad", "onResolved"] as const) {
    router.subscribe(event, ({ toLocation }) => {
      visited.push({
        pathname: toLocation.pathname,
        search: toLocation.search as Record<string, unknown>,
      });
    });
  }
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { router, visited };
}

test("服务器与厂商发来的应用旧地址换成新地址，参数一个不丢（U02、U03、U05、U10）", () => {
  expect(
    movedHref(
      "/settings/connected-accounts?connected=github&authorized=1&linked=x",
    ),
  ).toBe("/settings/connections/apps?connected=github&authorized=1&linked=x");
  // U02 只带三个回跳参数，表外的不带（迁移前那一页也只读这三个）。
  expect(movedHref("/settings/connected-accounts?connected=a&zzz=1")).toBe(
    "/settings/connections/apps?connected=a",
  );
  expect(
    movedHref(
      "/settings/connected-accounts/notion?linked=1&action=a&connect=1",
    ),
  ).toBe("/settings/connections/apps/notion?linked=1&action=a&connect=1");
  expect(movedHref("/connections/notion?connected=1&zzz=2")).toBe(
    "/settings/connections/apps/notion?connected=1&zzz=2",
  );
  expect(movedHref("/admin/plugins/notion?code=c&state=s")).toBe(
    "/settings/connections/apps/notion?code=c&state=s#team-app",
  );
  expect(movedHref("/connections/notion/tools/search")).toBe(
    "/settings/connections/apps/notion/tools/search",
  );
  expect(movedHref("/admin/plugins/notion/bots/b1")).toBe(
    "/settings/connections/apps/notion/bots/b1",
  );
  // 能力 › 插件回到能力里成了市场的页签（设计 §5.1），不再转去设置。
  expect(movedHref("/capabilities/plugins?q=日报&view=market")).toBe(
    "/capabilities/plugins?q=日报&view=market",
  );
});

test(
  "U02 /settings/connected-accounts?connected=github&authorized=1&linked=x 去 /settings/connections/apps，三个参数逐个都在",
  async () => {
    const { router, visited } = openAsProduction(
      "/settings/connected-accounts?connected=github&authorized=1&linked=x",
    );
    await waitFor(
      () =>
        expect(router.state.location.pathname).toBe(
          "/settings/connections/apps",
        ),
      LOAD,
    );
    const landed = visited.find(
      (stop) =>
        stop.pathname === "/settings/connections/apps" &&
        stop.search.connected !== undefined,
    );
    if (!landed)
      throw new Error(`没有带着参数落到连接子页：${JSON.stringify(visited)}`);
    expect(searchText(landed.search.connected)).toBe("github");
    expect(searchText(landed.search.authorized)).toBe("1");
    expect(searchText(landed.search.linked)).toBe("x");
  },
  TEST_MS,
);

test(
  "U03 /settings/connected-accounts/notion?linked=1&action=a&connect=1 去 /settings/connections/apps/notion，带 linked、action、connect",
  async () => {
    const { router, visited } = openAsProduction(
      "/settings/connected-accounts/notion?linked=1&action=a&connect=1",
    );
    await waitFor(
      () =>
        expect(router.state.location.pathname).toBe(
          "/settings/connections/apps/notion",
        ),
      LOAD,
    );
    const landed = visited.find(
      (stop) =>
        stop.pathname === "/settings/connections/apps/notion" &&
        stop.search.action !== undefined,
    );
    if (!landed)
      throw new Error(`没有带着参数落到应用页：${JSON.stringify(visited)}`);
    expect(searchText(landed.search.linked)).toBe("1");
    expect(searchText(landed.search.action)).toBe("a");
    expect(searchText(landed.search.connect)).toBe("1");
  },
  TEST_MS,
);

test(
  "U05 /connections/notion?connected=1 带全部参数",
  async () => {
    const { router } = openAsProduction(
      "/connections/notion?connected=1&code=1.0&zzz=x",
    );
    await waitFor(
      () =>
        expect(router.state.location.pathname).toBe(
          "/settings/connections/apps/notion",
        ),
      LOAD,
    );
    const search = router.state.location.search as Record<string, unknown>;
    expect(Object.keys(search).sort()).toEqual(["code", "connected", "zzz"]);
    expect(searchText(search.connected)).toBe("1");
    expect(searchText(search.code)).toBe("1.0");
    expect(searchText(search.zzz)).toBe("x");
  },
  TEST_MS,
);

test(
  "U10 /admin/plugins/notion?code=c&state=s 去 /settings/connections/apps/notion?code=c&state=s#team-app",
  async () => {
    const { finalHref } = openAt(
      "/admin/plugins/notion?code=c&state=s",
      "admin",
    );
    await waitFor(
      () =>
        expect(finalHref()).toBe(
          "/settings/connections/apps/notion?code=c&state=s#team-app",
        ),
      LOAD,
    );
  },
  TEST_MS,
);

test(
  "U14 /admin/plugins/composio 去目录页，不被当成 key=composio 的应用",
  async () => {
    expect(resolveMove("/admin/plugins/composio", {})).toBe(
      "/settings/connections/apps/browse/composio",
    );
    expect(resolveMove("/admin/plugins/arcade", {})).toBe(
      "/settings/connections/apps/browse/arcade",
    );
    const { finalHref } = openAt("/admin/plugins/composio", "admin");
    await waitFor(
      () =>
        expect(finalHref()).toBe("/settings/connections/apps/browse/composio"),
      LOAD,
    );
  },
  TEST_MS,
);

test("U16 个人版的 /settings/plugins/* 去连接下面的同一页，目录页去 browse", () => {
  expect(resolveMove("/settings/plugins", {})).toBe(
    "/settings/connections/apps",
  );
  expect(resolveMove("/settings/plugins/composio", {})).toBe(
    "/settings/connections/apps/browse/composio",
  );
  expect(resolveMove("/settings/plugins/arcade", {})).toBe(
    "/settings/connections/apps/browse/arcade",
  );
  expect(resolveMove("/settings/plugins/notion", {})).toBe(
    "/settings/connections/apps/notion",
  );
  expect(resolveMove("/settings/plugins/notion/tools/search", {})).toBe(
    "/settings/connections/apps/notion/tools/search",
  );
});

/** 编号就是解码一次以后的 key 的两行：应用页按编号找到它们，标题是行的名字。 */
function rowNamed(id: string, title: string) {
  return {
    id,
    title,
    logo: null,
    vendor: title,
    url: "https://app.example/mcp",
    summary: "",
    docsUrl: "",
    provenance: "first-party",
    hasCredential: true,
    toolsRefreshedAt: null,
    lastError: null,
    addedBy: "admin@example.com",
    dynamicClient: false,
    adminConnectOnly: false,
    authScheme: null,
    tools: [],
    withdrawn: [],
    accountMode: null,
    sharedVendorConnected: false,
    ownerGrants: "any",
    ownerGrantsChosen: null,
  };
}
const DECODED_KEY_PLUGINS = {
  catalogue: [],
  servers: [rowNamed("a/b", "斜杠应用"), rowNamed("日报", "日报应用")],
  skills: [],
  botsMayCallBack: true,
  redirectUri: null,
  composioConfigured: true,
  provider: "composio",
};

test("key 含编码字符（%2F、中文）且带表外参数：key 只解码一次，参数原样带上", async () => {
  const chinese = encodeURIComponent("日报");
  expect(resolveMove(`/connections/a%2Fb`, { zzz: "1", code: "c" })).toBe(
    "/settings/connections/apps/a%2Fb?zzz=1&code=c",
  );
  expect(resolveMove(`/admin/plugins/${chinese}`, { state: "s" })).toBe(
    `/settings/connections/apps/${chinese}?state=s#team-app`,
  );
  expect(resolveMove("/connections/%2520", {})).toBe(
    "/settings/connections/apps/%2520",
  );

  const slash = await renderAt(
    "/connections/a%2Fb?zzz=1&code=c",
    "team-member",
    { reads: { "/api/plugins": DECODED_KEY_PLUGINS } },
  );
  expect(slash.finalHref()).toBe(
    "/settings/connections/apps/a%2Fb?zzz=1&code=c",
  );
  // 应用页拿到的 key 是解码一次的「a/b」：按它找到编号「a/b」的那一行，标题是行的名字。
  expect(slash.container.querySelector("h1")?.textContent).toBe("斜杠应用");
  cleanup();
  queryClient.clear();

  const named = await renderAt(
    `/admin/plugins/${chinese}?state=s&extra=%E4%B8%AD`,
    "team-admin",
    {
      reads: {
        "/api/plugins": DECODED_KEY_PLUGINS,
        "/api/plugins/access-requests": { requests: [] },
      },
    },
  ); // 路由把路径里的中文解开来存（`%2F` 这类保留字符不解），所以比的是解开后的样子。
  expect(named.finalHref()).toBe(
    "/settings/connections/apps/日报?state=s&extra=%E4%B8%AD#team-app",
  );
  expect(named.container.querySelector("h1")?.textContent).toBe("日报应用");
}, 90000);

describe("工具页、员工页：团队版管理员画，否则送回应用页（U06、U07）", () => {
  test(
    "成员打开 /settings/connections/apps/notion/tools/x 被送回应用页",
    async () => {
      const { finalHref } = openAt("/settings/connections/apps/notion/tools/x");
      await waitFor(
        () => expect(finalHref()).toBe("/settings/connections/apps/notion"),
        LOAD,
      );
    },
    TEST_MS,
  );

  test(
    "成员打开 /settings/connections/apps/notion/bots/b1 被送回应用页",
    async () => {
      const { finalHref } = openAt("/settings/connections/apps/notion/bots/b1");
      await waitFor(
        () => expect(finalHref()).toBe("/settings/connections/apps/notion"),
        LOAD,
      );
    },
    TEST_MS,
  );

  test(
    "个人版的旧工具地址 /connections/notion/tools/x 经 U06 落到应用页",
    async () => {
      const { finalHref } = await renderAt(
        "/connections/notion/tools/x",
        "personal",
      );
      expect(finalHref()).toBe("/settings/connections/apps/notion");
    },
    TEST_MS,
  );

  test(
    "团队版管理员留在工具页",
    async () => {
      const { finalHref, router, view } = openAt(
        "/settings/connections/apps/notion/tools/x",
        "admin",
      );
      await waitFor(
        () =>
          expect(finalHref()).toBe("/settings/connections/apps/notion/tools/x"),
        LOAD,
      );
      // 等工具页自己的读取落定、画出来再收工：不然读取在测试文件拆掉 DOM 之后才回来，React 去读已经
      // 不存在的 window。
      await waitFor(() => {
        expect(router.state.status).toBe("idle");
        expect(queryClient.isFetching()).toBe(0);
        expect(view.container.querySelector("h1")).not.toBeNull();
      }, LOAD);
      await settleReactWork();
    },
    TEST_MS,
  );
});

test(
  "U17 /capabilities/plugins?q=x 不再转走，留在能力 › 插件页签，带 q 和 view",
  async () => {
    const { finalHref } = openAt("/capabilities/plugins?q=x&view=market");
    await waitFor(
      () => expect(finalHref()).toBe("/capabilities/plugins?q=x&view=market"),
      LOAD,
    );
  },
  TEST_MS,
);

/* ------------------ U23–U30：技能搬到 连接与技能 › 技能（Task 24） ------------------ */

test("服务器与旧链接里的技能地址换成技能子页（U23–U30）", () => {
  expect(resolveMove("/admin/skills", {})).toBe(
    "/settings/connections/skills#team-skills",
  );
  expect(resolveMove("/admin/skills/new", {})).toBe(
    "/settings/connections/skills/new",
  );
  expect(resolveMove("/admin/skills/weekly", {})).toBe(
    "/settings/connections/skills/weekly",
  );
  expect(resolveMove("/settings/skills", {})).toBe(
    "/settings/connections/skills#team-skills",
  );
  expect(resolveMove("/settings/skills/new", {})).toBe(
    "/settings/connections/skills/new",
  );
  expect(resolveMove("/settings/skills/weekly", {})).toBe(
    "/settings/connections/skills/weekly",
  );
  // 能力 › 技能回到能力里成了市场的页签，不再转去设置。
  expect(
    resolveMove("/capabilities/skills", {
      new: true,
      edit: "a",
      view: "b",
      q: "c",
      zzz: "d",
    }),
  ).toBeNull();
  expect(resolveMove("/skills", { new: true, edit: "a", q: "c" })).toBe(
    "/settings/connections/skills?new=true&edit=a",
  );
});

test(
  "U29 /capabilities/skills?q=x 不再转走，留在能力 › 技能页签",
  async () => {
    const { finalHref } = openAt("/capabilities/skills?q=x");
    await waitFor(
      () => expect(finalHref()).toBe("/capabilities/skills?q=x"),
      LOAD,
    );
  },
  TEST_MS,
);

test(
  "U29 个人版 /capabilities/skills 照旧转去 /settings/connections/skills，带 view、new、edit、q",
  async () => {
    for (const [from, to] of [
      ["?view=s1", "?view=s1"],
      ["?new=true", "?new=true"],
      ["?edit=x&q=c", "?edit=x&q=c"],
    ] as const) {
      const { finalHref } = await renderAt(
        `/capabilities/skills${from}`,
        "personal",
      );
      expect(finalHref()).toBe(`/settings/connections/skills${to}`);
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test(
  "U30 /skills?new=true&edit=42 去 /settings/connections/skills，带 new 和 edit（对话里提议的技能链过来）",
  async () => {
    const { router, visited } = openAsProduction("/skills?new=true&edit=42");
    await waitFor(
      () =>
        expect(router.state.location.pathname).toBe(
          "/settings/connections/skills",
        ),
      LOAD,
    );
    const landed = visited.find(
      (stop) => stop.pathname === "/settings/connections/skills",
    );
    if (!landed)
      throw new Error(`没有落到技能子页：${JSON.stringify(visited)}`);
    expect(searchText(landed.search.new)).toBe("true");
    expect(searchText(landed.search.edit)).toBe("42");
  },
  TEST_MS,
);

test(
  "U26 个人版的 /settings/skills 落到技能子页的技能管理一节",
  async () => {
    const { container, finalHref } = await renderAt(
      "/settings/skills",
      "personal",
    );
    expect(finalHref()).toBe("/settings/connections/skills#team-skills");
    expect(container.querySelector("section#team-skills h2")?.textContent).toBe(
      "技能管理",
    );
  },
  TEST_MS,
);

test(
  "U23 /admin/skills 对成员也先转走，落在技能子页顶，团队的技能一节不画",
  async () => {
    const { container, finalHref } = await renderAt(
      "/admin/skills",
      "team-member",
    );
    expect(finalHref()).toBe("/settings/connections/skills#team-skills");
    expect(container.querySelector("h1")?.textContent).toBe("技能");
    expect(container.querySelector("#team-skills")).toBeNull();
  },
  TEST_MS,
);

describe("写团队技能、技能详情：团队版管理员和个人版进得去，成员送回技能子页（N33）", () => {
  for (const path of [
    "/settings/connections/skills/new",
    "/settings/connections/skills/weekly-report",
    "/admin/skills/new",
  ]) {
    test(
      `成员打开 ${path} 被送回 /settings/connections/skills`,
      async () => {
        const { finalHref } = await renderAt(path, "team-member");
        expect(finalHref()).toBe("/settings/connections/skills");
      },
      TEST_MS,
    );
  }

  test(
    "个人版留在 /settings/connections/skills/new",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/skills/new",
        "personal",
      );
      expect(finalHref()).toBe("/settings/connections/skills/new");
      expect(container.querySelector("h1")?.textContent).toBe("新建技能");
    },
    TEST_MS,
  );
});

/* ---------- U19–U22、U31、U32：学习、已保存的登录、密钥并进连接与技能（Task 25） ---------- */

test("服务器与旧链接里的学习、登录、密钥地址换成连接与技能（U19–U22、U31、U32）", () => {
  expect(resolveMove("/admin/credentials", {})).toBe(
    "/settings/connections/keys",
  );
  expect(resolveMove("/admin/credentials/new", {})).toBe(
    "/settings/connections/keys/new",
  );
  expect(resolveMove("/settings/credentials", {})).toBe(
    "/settings/connections/keys",
  );
  expect(resolveMove("/settings/credentials/new", {})).toBe(
    "/settings/connections/keys/new",
  );
  expect(resolveMove("/settings/learning", {})).toBe(
    "/settings/connections#learning",
  );
  expect(resolveMove("/settings/passwords", {})).toBe(
    "/settings/connections/logins",
  );
  // 部署清单（server/src/setup/checklist.ts）发来的两个密钥地址是 §3.2 的外部地址。
  const kept = SETTINGS_MOVES.filter((row) => row.kept).map((row) => row.id);
  expect(kept).toContain("U19");
  expect(kept).toContain("U21");
});

/*
 * §3.2：服务器发来的页面地址（配额报错的 `upgradeUrl`、部署清单的 `path`、动作推演的 `page`）旧地址照发，前端
 * 按这张表换。它们是外部依赖，对应的行都要标 `kept`（终审 #61-M4：U11、U42、U45、U55 原来漏标）。地址从服务器
 * 源码里读，服务器以后多发一个，这里自动多核对一个。
 */
test("服务器发来的每个旧页面地址都有一行，而且标了 kept", () => {
  const SERVER = join(import.meta.dir, "../../server/src");
  /*
   * 每份文件只认它发页面地址用的那个字段名，并且不收 `/api/` 开头的地址（审查 M4）：`path:` 是很常见的字段名，
   * 一刀切会把以后写进这几份文件的接口路径也当成页面地址，误报要求加 kept 行。真误报时先看那个地址是不是
   * 页面地址，再决定是加行还是在这里收紧。
   */
  const FIELD: Record<string, string> = {
    "quota/limits.ts": "upgradeUrl",
    "setup/checklist.ts": "path",
    "what-if-check.ts": "page",
  };
  const sent = new Set(
    Object.entries(FIELD).flatMap(([file, field]) =>
      [
        ...readFileSync(join(SERVER, file), "utf8").matchAll(
          new RegExp(`\\b${field}:\\s*"(\\/(?!api\\/)[^"]*)"`, "g"),
        ),
      ].map((match) => match[1] ?? ""),
    ),
  );
  // 量具自检：五个动作推演地址、四个清单地址和配额地址都读到了。
  for (const known of [
    "/plans",
    "/admin/computers",
    "/settings/computer",
    "/admin/credentials",
    "/settings/credentials",
    "/admin/permissions",
    "/admin/plugins",
    "/admin/boundaries",
    "/admin/approvals",
  ])
    expect(sent.has(known)).toBe(true);
  const unkept = [...sent].filter(
    (address) =>
      !SETTINGS_MOVES.some((row) => row.from === address && row.kept),
  );
  expect(unkept).toEqual([]);
});

test(
  "U31 /settings/learning 去 /settings/connections#learning",
  async () => {
    const { container, finalHref } = await renderAt(
      "/settings/learning",
      "team-member",
    );
    expect(finalHref()).toBe("/settings/connections#learning");
    expect(container.querySelector("h1")?.textContent).toBe("连接与技能");
    expect(container.querySelector("section#learning h2")?.textContent).toBe(
      "从对话中学习",
    );
  },
  TEST_MS,
);

test(
  "U32 /settings/passwords 去 /settings/connections/logins，标题已保存的登录",
  async () => {
    for (const audience of ["team-member", "personal"] as const) {
      const { container, finalHref } = await renderAt(
        "/settings/passwords",
        audience,
      );
      expect(finalHref()).toBe("/settings/connections/logins");
      expect(container.querySelector("h1")?.textContent).toBe("已保存的登录");
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test("U19 /admin/credentials、U21 /settings/credentials 都去 /settings/connections/keys（部署清单链接）", async () => {
  expect(movedHref("/admin/credentials")).toBe("/settings/connections/keys");
  expect(movedHref("/settings/credentials")).toBe("/settings/connections/keys");
  const cases = [
    ["/admin/credentials", "team-admin"],
    ["/admin/credentials", "personal"],
    ["/settings/credentials", "personal"],
    ["/settings/credentials", "team-admin"],
  ] as const;
  for (const [path, audience] of cases) {
    const { container, finalHref } = await renderAt(path, audience);
    expect(`${path} ${audience} ${finalHref()}`).toBe(
      `${path} ${audience} /settings/connections/keys`,
    );
    expect(container.querySelector("h1")?.textContent).toBe("密钥");
    cleanup();
    queryClient.clear();
  }
}, 120000);

describe("密钥子页和添加密钥：团队版管理员和个人版进得去，成员送回连接与技能", () => {
  for (const path of [
    "/settings/connections/keys",
    "/settings/connections/keys/new",
    "/admin/credentials",
    "/admin/credentials/new",
    "/settings/credentials/new",
  ]) {
    test(
      `成员打开 ${path} 被送回 /settings/connections`,
      async () => {
        const { finalHref } = await renderAt(path, "team-member");
        expect(finalHref()).toBe("/settings/connections");
      },
      TEST_MS,
    );
  }

  test(
    "个人版的 /settings/credentials/new 落到添加密钥",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/credentials/new",
        "personal",
      );
      expect(finalHref()).toBe("/settings/connections/keys/new");
      expect(container.querySelector("h1")?.textContent).toBe("添加密钥");
    },
    TEST_MS,
  );
});

/* ---------- U53：管理 › 主动巡检并进主动与通知（Task 26） ---------- */

/*
 * U53 在 §7 表里不是「带参数」的行：新地址不带旧地址的查询参数，锚点固定是 #team-check-ins。这里带上 `?x=1#hash`
 * 访问旧地址，锁住「查询参数和原锚点都不在」这个现行为。
 */
test(
  "U53 /admin/proactive 去 /settings/notifications#team-check-ins，不带查询参数",
  async () => {
    expect(resolveMove("/admin/proactive", {})).toBe(
      "/settings/notifications#team-check-ins",
    );
    expect(resolveMove("/admin/proactive", { x: "1" })).toBe(
      "/settings/notifications#team-check-ins",
    );
    expect(movedHref("/admin/proactive")).toBe(
      "/settings/notifications#team-check-ins",
    );
    expect(movedHref("/admin/proactive?x=1#hash")).toBe(
      "/settings/notifications#team-check-ins",
    );
    const { finalHref } = await renderAt(
      "/admin/proactive?x=1#hash",
      "team-admin",
    );
    expect(finalHref()).toBe("/settings/notifications#team-check-ins");
    expect(finalHref()).not.toContain("x=1");
  },
  TEST_MS,
);

test(
  "U53 管理员从 /admin/proactive 落到团队的主动巡检；成员落到主动与通知，没有这一节",
  async () => {
    const admin = await renderAt("/admin/proactive", "team-admin");
    expect(admin.finalHref()).toBe("/settings/notifications#team-check-ins");
    expect(admin.container.querySelector("h1")?.textContent).toBe("主动与通知");
    expect(
      admin.container.querySelector("section#team-check-ins h2")?.textContent,
    ).toBe("团队的主动巡检");
    cleanup();
    queryClient.clear();
    const member = await renderAt("/admin/proactive", "team-member");
    expect(member.finalHref()).toBe("/settings/notifications#team-check-ins");
    expect(member.container.querySelector("section#team-check-ins")).toBeNull();
  },
  TEST_MS * 2,
);

/* ---------- U18、U54–U60：管理后台的成员、权限、企业管控、身份提供方、平台并进团队管理（Task 27） ---------- */

test("U18、U54–U60 的去向（纯函数）；动作推演发来的 /admin/permissions 换成权限一节", () => {
  expect(resolveMove("/admin", {})).toBe("/settings/team");
  expect(resolveMove("/admin/people", {})).toBe("/settings/team/people");
  expect(resolveMove("/admin/permissions", {})).toBe(
    "/settings/team#permissions",
  );
  expect(resolveMove("/admin/permissions/describe", {})).toBe(
    "/settings/team/permissions/describe",
  );
  expect(resolveMove("/admin/enterprise", {})).toBe("/settings/team#sign-in");
  expect(resolveMove("/admin/identity-providers", {})).toBe(
    "/settings/team#identity-providers",
  );
  expect(resolveMove("/admin/platform", {})).toBe("/settings/team/platform");
  expect(resolveMove("/platform", {})).toBe("/settings/team/platform");
  expect(movedHref("/admin/permissions")).toBe("/settings/team#permissions");
});

test(
  "U57 /admin/enterprise 去 /settings/team#sign-in",
  async () => {
    const { container, finalHref } = await renderAt(
      "/admin/enterprise",
      "team-admin",
    );
    expect(finalHref()).toBe("/settings/team#sign-in");
    expect(container.querySelector("h1")?.textContent).toBe("团队管理");
    expect(container.querySelector("section#sign-in h2")?.textContent).toBe(
      "登录",
    );
  },
  TEST_MS * 2,
);

test(
  "U60 /platform 去 /settings/team/platform，标题平台管理",
  async () => {
    const { container, finalHref } = await renderAt("/platform", "team-admin");
    expect(finalHref()).toBe("/settings/team/platform");
    expect(container.querySelector("h1")?.textContent).toBe("平台管理");
  },
  TEST_MS * 2,
);

test(
  "成员打开 /admin/people：U54 → /settings/team/people → /settings",
  async () => {
    const member = await renderAt("/admin/people", "team-member");
    expect(member.finalHref()).toBe("/settings");
  },
  TEST_MS * 2,
);

/* ---------------- U18：管理后台解散，/admin 本身落到团队管理（Task 28） ---------------- */

test(
  "U18 /admin 管理员去 /settings/team；成员再被送回 /settings",
  async () => {
    const admin = await renderAt("/admin", "team-admin");
    expect(admin.finalHref()).toBe("/settings/team");
    expect(admin.container.querySelector("h1")?.textContent).toBe("团队管理");
    cleanup();
    queryClient.clear();
    const member = await renderAt("/admin", "team-member");
    expect(member.finalHref()).toBe("/settings");
    expect(member.container.querySelector("h1")?.textContent).toBe(
      "账户与外观",
    );
  },
  TEST_MS * 2,
);

test(
  "个人版打开 /admin/people：U54 → /settings/team/people → /settings（与今天结果一样）",
  async () => {
    const personal = await renderAt("/admin/people", "personal");
    expect(personal.finalHref()).toBe("/settings");
    cleanup();
    queryClient.clear();
    const root = await renderAt("/admin", "personal");
    expect(root.finalHref()).toBe("/settings");
  },
  TEST_MS * 2,
);

test(
  "动作推演和部署清单的 /admin 地址照旧接得住，查询参数不丢",
  async () => {
    // 3.2：管理员路由不再自己判断版本和角色，只问旧地址表；表里的行照旧转，列出的参数照旧带着。
    const whatIf = await renderAt("/admin/what-if?action=a1", "team-admin");
    expect(whatIf.finalHref()).toBe("/settings/approvals/what-if?action=a1");
    cleanup();
    queryClient.clear();
    const audit = await renderAt("/admin/audit?bot=b1", "team-admin");
    expect(audit.finalHref()).toBe("/settings/approvals/audit?bot=b1");
  },
  TEST_MS * 2,
);
