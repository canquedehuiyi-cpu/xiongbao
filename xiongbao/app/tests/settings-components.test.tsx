import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import { resolveMove } from "@/lib/settings/moves";
import { queryClient } from "@/query-client";
import {
  type AudienceName,
  OfflineWebSocket,
  renderAt,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 界面组件与试验台（spec §5.3.2、A56、X14、X15，U35–U40）：原来分在 设置 › 组件展示（所有人只读）、
 * 管理 › 界面组件（管理员配置）、管理 › 试验台和 能力 › 组件四处，现在是 员工与模型 下的两页加一个试验台。
 * 所有人看列表和详情；「配置」一节与列表页的「试验台」按钮只给团队版管理员。
 */

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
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

const TEST_MS = 60000;

/** parity 夹具里两个组件：经营周报卡片已发布，订单状态是草稿。 */
const PUBLISHED = "经营周报卡片";
const DRAFT = "订单状态";

/** 试验台按钮：渲染成链接（Button 的 render），按地址找，不靠角色。 */
function playgroundLink(container: Element): HTMLElement | null {
  return container.querySelector('a[href="/settings/models/playground"]');
}

function h2s(container: Element): string[] {
  return [...container.querySelectorAll("section h2")].map(
    (h) => h.textContent ?? "",
  );
}

describe("列表", () => {
  test(
    "成员只看到已发布的组件，没有试验台，也看不到草稿",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/models/components",
        "team-member",
      );
      expect(finalHref()).toBe("/settings/models/components");
      expect(container.querySelector("h1")?.textContent).toBe("界面组件");
      expect(
        within(container as HTMLElement).queryByText(PUBLISHED),
      ).toBeTruthy();
      expect(within(container as HTMLElement).queryByText(DRAFT)).toBeNull();
      expect(playgroundLink(container)).toBeNull();
    },
    TEST_MS,
  );

  test(
    "管理员看到所有组件，草稿标「未发布」，有「试验台」按钮，点进试验台",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/models/components",
        "team-admin",
      );
      const view = within(container as HTMLElement);
      expect(view.queryByText(PUBLISHED)).toBeTruthy();
      expect(view.queryByText(DRAFT)).toBeTruthy();
      expect(view.queryByText("未发布")).toBeTruthy();
      const button = playgroundLink(container) as HTMLElement;
      expect(button.textContent).toBe("试验台");
      fireEvent.click(button);
      await waitFor(() =>
        expect(finalHref()).toBe("/settings/models/playground"),
      );
    },
    TEST_MS,
  );

  test(
    "个人版和成员一样：只读，没有试验台",
    async () => {
      const { container } = await renderAt(
        "/settings/models/components",
        "personal",
      );
      const view = within(container as HTMLElement);
      expect(view.queryByText(PUBLISHED)).toBeTruthy();
      expect(playgroundLink(container)).toBeNull();
    },
    TEST_MS,
  );

  test(
    "员工与模型页有「界面组件」一节，一行进子页",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/models",
        "team-member",
      );
      const section = container.querySelector("section#components");
      expect(section).toBeTruthy();
      expect(section?.querySelector("h2")?.textContent).toBe("界面组件");
      const link = within(section as HTMLElement).getByRole("link");
      expect(link.getAttribute("href")).toBe("/settings/models/components");
      expect(link.textContent).toContain("1 个已发布的组件");
      fireEvent.click(link);
      await waitFor(() =>
        expect(finalHref()).toBe("/settings/models/components"),
      );
    },
    TEST_MS,
  );
});

describe("详情", () => {
  const DETAIL = "/settings/models/components/weekly-report";

  const open = (audience: AudienceName) => renderAt(DETAIL, audience);

  test(
    "成员看得到详情，没有「配置」",
    async () => {
      const { container, finalHref } = await open("team-member");
      expect(finalHref()).toBe(DETAIL);
      expect(container.querySelector("h1")?.textContent).toBe(PUBLISHED);
      expect(h2s(container)).toEqual(["详情"]);
      expect(container.textContent).not.toContain(TEAM_ADMIN_NOTE);
      expect(container.querySelector('[data-testid^="publish-"]')).toBeNull();
    },
    TEST_MS,
  );

  test(
    "个人版同样没有「配置」",
    async () => {
      const { container } = await open("personal");
      expect(container.querySelector("h1")?.textContent).toBe(PUBLISHED);
      expect(h2s(container)).toEqual(["详情"]);
    },
    TEST_MS,
  );

  test(
    "管理员多一节「配置」：已发布开关、描述、可用的员工、可读取的数据",
    async () => {
      const { container } = await open("team-admin");
      const section = container.querySelector("section#config") as HTMLElement;
      expect(section).toBeTruthy();
      expect(section.querySelector("h2")?.textContent).toBe("配置");
      expect(section.textContent).toContain(TEAM_ADMIN_NOTE);
      expect(h2s(container)).toEqual(["配置", "详情"]);
      const view = within(section);
      expect(view.getByRole("switch", { name: "已发布" })).toBeTruthy();
      expect(view.getByText("描述")).toBeTruthy();
      expect(view.getByText("可用的员工")).toBeTruthy();
      expect(view.getByText("可读取的数据")).toBeTruthy();
    },
    TEST_MS,
  );

  test(
    "草稿组件：管理员打得开，成员只看到「没有这个组件」",
    async () => {
      const draft = "/settings/models/components/order-status";
      const admin = await renderAt(draft, "team-admin");
      expect(admin.container.querySelector("h1")?.textContent).toBe(DRAFT);
      cleanup();
      queryClient.clear();
      const member = await renderAt(draft, "team-member");
      expect(member.container.querySelector("h1")?.textContent).toBe(
        "没有这个组件",
      );
    },
    TEST_MS,
  );
});

describe("试验台", () => {
  test(
    "管理员进得去",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/models/playground",
        "team-admin",
      );
      expect(finalHref()).toBe("/settings/models/playground");
      expect(container.textContent).toContain("试验台");
    },
    TEST_MS,
  );

  test(
    "成员被送回员工与模型",
    async () => {
      const { finalHref } = await renderAt(
        "/settings/models/playground",
        "team-member",
      );
      expect(finalHref()).toBe("/settings/models");
    },
    TEST_MS,
  );

  test(
    "个人版被送回设置首页",
    async () => {
      const { finalHref } = await renderAt(
        "/settings/models/playground",
        "personal",
      );
      expect(finalHref()).toBe("/settings");
    },
    TEST_MS,
  );
});

describe("旧地址", () => {
  test("U35–U40 六个旧地址都落到界面组件或试验台", () => {
    const cases: [string, string, string][] = [
      ["U35", "/settings/components-gallery", "/settings/models/components"],
      [
        "U36",
        "/settings/components-gallery/askApproval",
        "/settings/models/components/askApproval",
      ],
      ["U37", "/capabilities/components", "/settings/models/components"],
      ["U38", "/admin/components", "/settings/models/components"],
      [
        "U39",
        "/admin/components/weekly-report",
        "/settings/models/components/weekly-report",
      ],
      ["U40", "/admin/playground", "/settings/models/playground"],
    ];
    for (const [, from, to] of cases) {
      expect(resolveMove(from, {})).toBe(to);
    }
  });

  test(
    "旧的能力页「组件」地址经真实路由落到界面组件，不带搜索词",
    async () => {
      const { finalHref } = await renderAt(
        "/capabilities/components?q=weekly",
        "team-member",
      );
      expect(finalHref()).toBe("/settings/models/components");
    },
    TEST_MS,
  );
});
