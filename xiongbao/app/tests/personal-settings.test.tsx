import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, within } from "@testing-library/react";
import {
  TeamComputersSection,
  ThisComputerSections,
} from "@/components/manage/computers-page";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/queries";
import {
  type HostAccessStatus,
  hostAccessKeys,
} from "@/lib/computers/host-access";
import { type ComputerFleet, computerKeys } from "@/lib/computers/queries";
import {
  type DeploymentCapabilities,
  deploymentKeys,
} from "@/lib/deployment/queries";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function capabilities(edition: "team" | "personal"): DeploymentCapabilities {
  return {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: edition === "personal",
    edition,
  };
}

function clientFor(edition: "team" | "personal" | undefined) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (edition)
    client.setQueryData(deploymentKeys.capabilities(), capabilities(edition));
  return client;
}

/*
 * A personal edition that moves pages out of Admin into Settings and makes the Computer page one
 * person's one computer is not this one, so its tests are gone from here;
 * what stays is what the team edition keeps.
 */

// 「学习」不再是设置侧栏的一项：它是 设置 › 连接与技能 的「从对话中学习」一节，人人都有（Task 25，
// tests/settings-connections.test.tsx）。

/*
 * The Computer page (`components/manage/computers-page.tsx`), now the sections of
 * 设置 › 电脑与设备: 团队的电脑 for a team admin, 你的员工的浏览器 and 这台电脑上的文件夹 in the
 * personal edition. This deployment's own Admin › 电脑 (`routes/_authed/admin/computers.tsx`) was
 * merged into it and deleted (Task 6, X12).
 */
describe("the Computer page", () => {
  /** What the one shared computer answers once the Personal Assistant has opened a page. */
  const fleet: ComputerFleet = {
    isolation: "shared",
    computers: [
      {
        computer: "person:dev-local-user",
        kind: "person",
        personId: "dev-local-user",
        person: { name: "dev@xiongbao.local", email: "dev@xiongbao.local" },
        botId: "personal-assistant",
        running: true,
        startedAt: "2026-11-07T04:21:42.051Z",
        egress: "network policy filter",
      },
    ],
  };
  const hostAccess: HostAccessStatus = {
    connected: false,
    grants: [],
    pending: [],
  };
  const assistant = {
    id: "personal-assistant",
    name: "Personal Assistant",
  } as AgentProfile;

  async function renderPage(
    edition: "team" | "personal",
    host: HostAccessStatus = hostAccess,
    computers: ComputerFleet = fleet,
  ) {
    const client = clientFor(edition);
    client.setDefaultOptions({
      queries: { retry: false, staleTime: Infinity },
    });
    client.setQueryData(computerKeys.fleet(), computers);
    // No Bot is hidden: a name not on the list is then a Bot that is gone.
    client.setQueryData(agentKeys.list(true), []);
    client.setQueryData(hostAccessKeys.status(), host);
    client.setQueryData(agentKeys.list(false), [assistant]);
    // The one person on the personal edition is its admin, as a team's admin reads 团队的电脑.
    client.setQueryData(authKeys.currentUser(), {
      id: "dev-local-user",
      name: "dev",
      email: "dev@xiongbao.local",
      role: "admin",
      onboarding: null,
    });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: createRootRoute({
        component: () => (
          <>
            <ThisComputerSections />
            <TeamComputersSection />
          </>
        ),
      }),
    });
    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    await view.findByRole("heading", {
      name: edition === "personal" ? "你的员工的浏览器" : "团队的电脑",
    });
    return view;
  }

  /** The section the desktop's folder picker is reached from. */
  function foldersSection(view: Awaited<ReturnType<typeof renderPage>>) {
    return view
      .getByRole("heading", { name: "这台电脑上的文件夹" })
      .closest("section") as HTMLElement;
  }

  // XiongBao Desktop gives its server a host, so a Bot's row offers the picker.
  test("in XiongBao Desktop offers each Bot a folder", async () => {
    const view = await renderPage("team", {
      ...hostAccess,
      desktop: true,
      connected: true,
    });
    const folders = foldersSection(view);
    expect(within(folders).getByText("Personal Assistant")).toBeTruthy();
    const choose = within(folders).getByRole("button", {
      name: "选择文件夹",
    }) as HTMLButtonElement;
    expect(choose.disabled).toBe(false);
    expect(folders.textContent).toContain("文件夹是只读的。");
  });

  // Started with scripts/start.sh, or anywhere but the desktop: no host will ever answer, so the
  // section says what is missing instead of offering a picker that cannot open.
  test("outside XiongBao Desktop says the folders need it, with no picker to press", async () => {
    const view = await renderPage("team", {
      ...hostAccess,
      desktop: false,
    });
    const folders = foldersSection(view);
    expect(within(folders).getByText("需要熊宝桌面版")).toBeTruthy();
    expect(
      within(folders).queryByRole("button", { name: "选择文件夹" }),
    ).toBeNull();
    expect(
      within(folders).queryByRole("button", { name: "停止文件夹访问" }),
    ).toBeNull();
    expect(folders.textContent).not.toContain("桌面应用不在线");
  });

  /** A folder request still open, as `GET /api/host-access` lists it. */
  function waiting(
    kind: NonNullable<HostAccessStatus["pending"][number]["kind"]>,
    botId = "personal-assistant",
  ): HostAccessStatus["pending"][number] {
    return {
      operationId: `op-${kind}`,
      kind,
      botId,
      actorId: "dev-local-user",
    };
  }

  const granted: HostAccessStatus = {
    ...hostAccess,
    desktop: true,
    connected: true,
    grants: [
      {
        id: "host-grant-1",
        botId: "personal-assistant",
        actorId: "dev-local-user",
        displayName: "share",
        revoked: false,
      },
    ],
  };

  // Stop folder access is queued for every Bot ("*"). It drew a row of its own, "A Bot no longer
  // here", until the desktop picked it up.
  test("stopping folder access draws no row for a Bot that isn't there", async () => {
    const view = await renderPage("team", {
      ...granted,
      pending: [waiting("stop", "*")],
    });
    const folders = foldersSection(view);
    expect(folders.textContent).not.toContain("已不在的员工");
    expect(folders.textContent).not.toContain("1 个待处理的请求");
  });

  // In the team edition the desktop's owner may be somebody other than the admin reading, so a
  // request waiting on them still says so. Listing and reading wait on nobody.
  test("in the team edition a waiting request names the desktop owner, and reading names nobody", async () => {
    const view = await renderPage("team", {
      ...granted,
      pending: [
        waiting("choose_folder"),
        waiting("write_file"),
        waiting("list_files"),
      ],
    });
    const text = foldersSection(view).textContent ?? "";
    expect(text).toContain("文件夹访问在等桌面应用的主人批准。");
    expect(text).toContain("文件改动在等桌面应用的主人批准，或者还没做完。");
    expect(text).toContain("正在列出文件。");
    expect(text).not.toContain("正在列出文件来自");
    expect(text).toContain("由桌面应用的主人批准 · 只读");
    expect(text).not.toContain("熊宝桌面版正在弹窗问你");
  });

  test("in the team edition still tells an admin how to give each person a computer", async () => {
    const view = await renderPage("team");
    const text = view.container.textContent ?? "";
    expect(view.getByRole("heading", { name: "团队的电脑" })).toBeTruthy();
    expect(text).toContain("COMPUTER_SUPERVISOR_URL");
    expect(text).toContain("这个部署里的电脑");
    expect(text).toContain("dev@xiongbao.local · Personal Assistant");
    expect(text).toContain("经 network policy filter 出网");
  });

  /*
   * Two things this deployment's own Admin › 电脑 did that this page did not, carried over
   * when that page was deleted (spec §11).
   */
  test("a waiting folder request says what it is about", async () => {
    const view = await renderPage("team", {
      ...granted,
      pending: [{ ...waiting("write_file"), displayName: "report.xlsx" }],
    });
    expect(foldersSection(view).textContent).toContain("report.xlsx");
  });

  test("a person's computer whose person is unknown says 某个人, not undefined", async () => {
    const view = await renderPage("team", hostAccess, {
      isolation: "per-person",
      computers: [
        {
          computer: "person:gone",
          kind: "person",
          running: false,
          startedAt: null,
        },
      ],
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("某个人 的电脑");
    expect(text).not.toContain("undefined");
  });
});

describe("the personal edition's computer sections", () => {
  // Keep the personal edition's own sentences: one computer, one Bot to a row, no seat, no exit.
  test("draw 你的员工的浏览器 and 这台电脑上的文件夹, and nothing of the team's", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(
      deploymentKeys.capabilities(),
      capabilities("personal"),
    );
    client.setQueryData(authKeys.currentUser(), {
      id: "dev-local-user",
      name: "dev",
      email: "dev@xiongbao.local",
      role: "admin",
      onboarding: null,
    });
    client.setQueryData(computerKeys.fleet(), {
      isolation: "shared",
      computers: [
        {
          computer: "person:dev-local-user",
          kind: "person",
          personId: "dev-local-user",
          botId: "personal-assistant",
          running: false,
          startedAt: null,
          egress: "network policy filter",
        },
      ],
    } satisfies ComputerFleet);
    client.setQueryData(agentKeys.list(true), []);
    client.setQueryData(agentKeys.list(false), [
      { id: "personal-assistant", name: "Personal Assistant" } as AgentProfile,
    ]);
    client.setQueryData(hostAccessKeys.status(), {
      connected: true,
      desktop: true,
      grants: [],
      pending: [],
    } satisfies HostAccessStatus);
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: createRootRoute({
        component: () => (
          <>
            <ThisComputerSections />
            <TeamComputersSection />
          </>
        ),
      }),
    });
    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    await view.findByRole("heading", { name: "你的员工的浏览器" });
    const text = view.container.textContent ?? "";
    expect(
      view.getByRole("heading", { name: "这台电脑上的文件夹" }),
    ).toBeTruthy();
    expect(text).toContain("Personal Assistant");
    expect(text).not.toContain("团队的电脑");
    expect(text).not.toContain("COMPUTER_SUPERVISOR_URL");
    expect(text).not.toContain("出网");
  });
});
