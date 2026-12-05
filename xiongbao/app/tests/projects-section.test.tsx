import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectsSection } from "@/components/resources/projects-section";
import type { RegisteredDevice } from "@/lib/devices/queries";
import type { ProjectWikiStatus } from "@/lib/project-wiki/queries";
import type { Project } from "@/lib/projects/queries";
import { settleReactWork } from "./settle-react-work";

/**
 * Story RES2, phase 3 (spec §5 RES2-3): the 项目 zone of 能力与资源. A machine first, then its
 * projects; a new one from a folder the machine registered or from a Git repository and branch; a
 * 员工专属 project needs a coworker; 同步 and 列出分支 wait for the machine to be online and say why.
 * The fetch is faked and records every call.
 */
let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});
afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});
afterEach(() => {
  cleanup();
  calls.length = 0;
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;
const calls: { method: string; path: string; body: unknown }[] = [];
const writes = () => calls.filter((call) => call.method !== "GET");

const READ = "fld_RRRRRRRRRRRRRRRRRRRRRR";
const WRITE = "fld_WWWWWWWWWWWWWWWWWWWWWW";

const study = {
  id: "11111111-1111-4111-8111-111111111111",
  deviceId: "study-pc",
  name: "书房电脑",
  platform: "linux",
  lastSeenAt: "2026-11-04T00:00:00.000Z",
  online: true,
  roots: [
    { ref: READ, name: "合同" },
    { ref: WRITE, name: "后端代码", mode: "write" },
  ],
} as RegisteredDevice;
const laptop: RegisteredDevice = {
  id: "22222222-2222-4222-8222-222222222222",
  deviceId: "old-laptop",
  name: "旧笔记本",
  platform: "darwin",
  lastSeenAt: "2026-10-01T00:00:00.000Z",
  online: false,
  roots: [],
};

const project = (fields: Partial<Project>): Project => ({
  id: "33333333-3333-4333-8333-333333333333",
  deviceId: study.id,
  scope: "public",
  agentId: null,
  name: "合同审阅",
  description: "",
  source: { kind: "local", rootRef: READ, label: "合同", writable: false },
  revision: 1,
  createdAt: "2026-11-04T00:00:00.000Z",
  updatedAt: "2026-11-04T00:00:00.000Z",
  ...fields,
});

const siteRepo = project({
  id: "44444444-4444-4444-8444-444444444444",
  deviceId: laptop.id,
  name: "官网",
  source: {
    kind: "git",
    url: "https://git.example.test/web/site.git",
    branch: "main",
    rootRef: null,
    writable: true,
    syncedAt: null,
    commit: null,
  },
});

/** A project's wiki status as `/api/project-wiki` answers it; nothing written yet unless overridden. */
const wikiStatus = (
  fields: Partial<ProjectWikiStatus> = {},
): ProjectWikiStatus => ({
  projectId: project({}).id,
  notebookId: null,
  state: "none",
  commit: null,
  pages: 0,
  lessons: 0,
  written: 0,
  planned: 0,
  waitingForDevice: false,
  agentId: null,
  note: null,
  ...fields,
});

/**
 * `byDevice` is what `/api/projects` lists; `wiki` is each project's wiki status, and a project left
 * out of it answers 404, as a XiongBao Work without the wiki routes does.
 */
function serve(
  byDevice: Record<string, Project[]>,
  wiki: Record<string, ProjectWikiStatus> = {},
) {
  const stored = { ...byDevice };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    const path = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });
    if (path === "/api/devices")
      return Response.json({ devices: [study, laptop] });
    if (path.startsWith("/api/agents"))
      return Response.json({
        agents: [
          { id: "bot-x", name: "后端工程师", canManage: true },
          { id: "bot-y", name: "设计师", canManage: true },
        ],
      });
    if (path.startsWith("/api/projects?") && method === "GET") {
      const device = new URL(path, "http://x").searchParams.get("device") ?? "";
      return Response.json({ projects: stored[device] ?? [] });
    }
    const wikiPath = path.match(
      /^\/api\/project-wiki\/projects\/([^/]+)(\/writers|\/run)?$/,
    );
    if (wikiPath) {
      const [, projectId = "", action] = wikiPath;
      const status = wiki[projectId];
      if (!status)
        return Response.json({ error: "Not found" }, { status: 404 });
      if (action === "/writers")
        return Response.json({
          agents: [
            { id: "bot-x", name: "后端工程师" },
            { id: "bot-y", name: "设计师" },
          ],
          defaultAgentId: "bot-y",
        });
      if (action === "/run" && method === "POST") {
        wiki[projectId] = {
          ...status,
          state: "running",
          agentId: body.agentId,
        };
        return Response.json({ status: wiki[projectId] }, { status: 202 });
      }
      return Response.json({ status });
    }
    if (path === "/api/projects/branches")
      return Response.json({ branches: ["main", "release/1.0"] });
    if (path === "/api/projects" && method === "POST") {
      const made = project({
        id: "55555555-5555-4555-8555-555555555555",
        deviceId: body.deviceId,
        name: body.name,
        scope: body.scope,
        agentId: body.agentId,
      });
      stored[body.deviceId] = [...(stored[body.deviceId] ?? []), made];
      return Response.json({ project: made }, { status: 201 });
    }
    return Response.json({ error: "not faked" }, { status: 404 });
  }) as typeof fetch;
}

function draw() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // A router around it for 在知识库里打开, which links to the knowledge screen with the book chosen.
  const root = createRootRoute({ component: ProjectsSection });
  const knowledge = createRoute({
    getParentRoute: () => root,
    path: "/capabilities/knowledge",
    component: () => null,
  });
  const router = createRouter({
    context: {},
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([knowledge]),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    view,
    router,
    user: userEvent.setup({ document: view.container.ownerDocument }),
  };
}

test("acceptance 1: a machine is picked first and only its projects are shown; a new local project picks one of the folders that machine registered", async () => {
  serve({ [study.id]: [project({})], [laptop.id]: [siteRepo] });
  const { view, user } = draw();
  const list = await view.findByRole("list", { name: "这台设备上的项目" });
  expect(within(list).getByText("合同审阅")).toBeTruthy();
  expect(within(list).getByText("本地目录 · 合同 · 只读")).toBeTruthy();
  expect(view.queryByText("官网")).toBeNull();

  await user.selectOptions(view.getByLabelText("设备"), laptop.id);
  expect(await view.findByText("官网")).toBeTruthy();
  expect(view.queryByText("合同审阅")).toBeNull();
  await user.selectOptions(view.getByLabelText("设备"), study.id);
  await view.findByText("合同审阅");

  await user.click(view.getByRole("button", { name: "新建项目" }));
  const form = within(view.getByRole("form", { name: "新建项目" }));
  await user.type(form.getByLabelText("项目名称"), "后端");
  // Both folders the machine registered, by name and mode, never a path.
  expect(form.getByText(/合同/)).toBeTruthy();
  expect(form.getByText(/设备上登记为只读/)).toBeTruthy();
  expect(form.getByText(/设备上登记为读写/)).toBeTruthy();

  // D3: a folder registered read-only on the machine cannot be made writable here.
  await user.click(form.getByLabelText(/^合同/));
  const writable = form.getByRole("checkbox", {
    name: "允许员工修改项目里的文件",
  });
  expect(
    writable.getAttribute("aria-disabled") === "true" ||
      writable.hasAttribute("data-disabled"),
  ).toBeTrue();
  expect(form.getByText(/这个目录在设备上登记为只读/)).toBeTruthy();

  await user.click(form.getByLabelText(/^后端代码/));
  await waitFor(() =>
    expect(writable.hasAttribute("data-disabled")).toBeFalse(),
  );
  await user.click(writable);
  await user.click(form.getByRole("button", { name: "保存项目" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "POST",
    path: "/api/projects",
    body: {
      deviceId: study.id,
      name: "后端",
      description: "",
      scope: "public",
      agentId: null,
      source: { kind: "local", rootRef: WRITE, writable: true },
    },
  });
  expect(JSON.stringify(calls)).not.toMatch(/\/home\/|\/Users\/|[A-Z]:\\\\/);
});

test("acceptance 1: a Git project takes an address and a branch, lists the branches from the machine, and refuses a credential in the address before sending anything", async () => {
  serve({ [study.id]: [] });
  const { view, user } = draw();
  await view.findByText("这台设备上还没有项目。");
  await user.click(view.getByRole("button", { name: "新建项目" }));
  const form = within(view.getByRole("form", { name: "新建项目" }));
  await user.type(form.getByLabelText("项目名称"), "官网");
  await user.click(form.getByLabelText("Git 仓库"));

  await user.type(
    form.getByLabelText("仓库地址"),
    "https://user:token@git.example.test/web/site.git",
  );
  expect(
    (form.getByRole("button", { name: "列出分支" }) as HTMLButtonElement)
      .disabled,
  ).toBeTrue();
  await user.click(form.getByRole("button", { name: "保存项目" }));
  expect(await form.findByText("仓库地址里不能带密码或密钥。")).toBeTruthy();
  expect(writes()).toEqual([]);

  await user.clear(form.getByLabelText("仓库地址"));
  await user.type(
    form.getByLabelText("仓库地址"),
    "git@git.example.test:web/site.git",
  );
  await user.click(form.getByRole("button", { name: "列出分支" }));
  const branches = await form.findByLabelText("选择分支");
  await user.selectOptions(branches, "release/1.0");
  expect((form.getByLabelText("分支") as HTMLInputElement).value).toBe(
    "release/1.0",
  );
  await user.click(form.getByRole("button", { name: "保存项目" }));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()).toEqual([
    {
      method: "POST",
      path: "/api/projects/branches",
      body: { deviceId: study.id, url: "git@git.example.test:web/site.git" },
    },
    {
      method: "POST",
      path: "/api/projects",
      body: {
        deviceId: study.id,
        name: "官网",
        description: "",
        scope: "public",
        agentId: null,
        source: {
          kind: "git",
          url: "git@git.example.test:web/site.git",
          branch: "release/1.0",
          writable: true,
        },
      },
    },
  ]);
});

test("acceptance 2: a 员工专属 project cannot be saved until a coworker is picked", async () => {
  serve({ [study.id]: [] });
  const { view, user } = draw();
  await view.findByText("这台设备上还没有项目。");
  await user.click(view.getByRole("button", { name: "新建项目" }));
  const form = within(view.getByRole("form", { name: "新建项目" }));
  await user.type(form.getByLabelText("项目名称"), "X 的项目");
  await user.click(form.getByLabelText(/^合同/));
  await user.click(form.getByLabelText("员工专属"));
  await user.click(form.getByRole("button", { name: "保存项目" }));
  expect(await form.findByText("员工专属项目需要选择一位员工。")).toBeTruthy();
  expect(writes()).toEqual([]);

  await user.selectOptions(form.getByLabelText("员工"), "bot-x");
  await user.click(form.getByRole("button", { name: "保存项目" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.body).toMatchObject({
    scope: "agent",
    agentId: "bot-x",
  });
});

test("acceptance 3: on an offline machine 同步 and 列出分支 are unavailable, and the reason is shown", async () => {
  serve({ [laptop.id]: [siteRepo] });
  const { view, user } = draw();
  await user.selectOptions(await view.findByLabelText("设备"), laptop.id);
  const sync = (await view.findByRole("button", {
    name: "同步 官网",
  })) as HTMLButtonElement;
  expect(sync.disabled).toBeTrue();
  expect(
    view.getAllByText(/设备离线，无法同步或列出分支/).length,
  ).toBeGreaterThan(0);

  await user.click(view.getByRole("button", { name: "新建项目" }));
  const form = within(view.getByRole("form", { name: "新建项目" }));
  await user.click(form.getByLabelText("Git 仓库"));
  await user.type(
    form.getByLabelText("仓库地址"),
    "https://git.example.test/a.git",
  );
  expect(
    (form.getByRole("button", { name: "列出分支" }) as HTMLButtonElement)
      .disabled,
  ).toBeTrue();
  expect(form.getByText(/设备离线，无法同步或列出分支/)).toBeTruthy();
  expect(writes()).toEqual([]);
});

test("acceptance 5: every label and button on the zone is Chinese", async () => {
  serve({ [study.id]: [project({})] });
  const { view, user } = draw();
  await view.findByText("合同审阅");
  await user.click(view.getByRole("button", { name: "新建项目" }));
  await user.click(view.getByLabelText("Git 仓库"));
  const texts = [
    ...view.container.querySelectorAll("button, label, legend, option, p, h2"),
  ]
    .map((node) => node.textContent?.trim() ?? "")
    .filter(Boolean);
  expect(texts.length).toBeGreaterThan(10);
  for (const text of texts) {
    // A product name (Git) or a value the person typed may be Latin; the words around it are not.
    expect(text).toMatch(/[一-鿿]/);
  }
});

test("a project without a wiki offers to generate", async () => {
  const contracts = project({});
  serve({ [study.id]: [contracts] }, { [contracts.id]: wikiStatus() });
  const { view, user } = draw();
  await user.click(await view.findByRole("button", { name: "生成说明书" }));
  const dialog = within(await view.findByRole("dialog"));
  expect(dialog.getByText("生成说明书")).toBeTruthy();
  // The Bot that works in this project on the machine is picked already.
  const designer = (await dialog.findByLabelText("设计师")) as HTMLInputElement;
  expect(designer.checked).toBeTrue();
  expect(
    (dialog.getByLabelText("后端工程师") as HTMLInputElement).checked,
  ).toBeFalse();
  await user.click(dialog.getByRole("button", { name: "开始生成" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "POST",
    path: `/api/project-wiki/projects/${contracts.id}/run`,
    body: { agentId: "bot-y" },
  });
  // Closed, and the line under the project says it has started.
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(await view.findByText("生成中……")).toBeTruthy();
});

test("a running wiki shows progress and waits for the device", async () => {
  const contracts = project({});
  serve(
    { [study.id]: [contracts] },
    {
      [contracts.id]: wikiStatus({
        notebookId: "66666666-6666-4666-8666-666666666666",
        state: "running",
        written: 5,
        planned: 12,
        pages: 5,
        waitingForDevice: true,
      }),
    },
  );
  const { view } = draw();
  expect(
    await view.findByText("生成中…… 已写 5/12 页，等设备上线后继续"),
  ).toBeTruthy();
  // Nothing to start while it runs.
  expect(view.queryByRole("button", { name: "生成说明书" })).toBeNull();
  expect(view.queryByRole("button", { name: "更新说明书" })).toBeNull();
});

test("an unfinished wiki says why it stopped, next to 未完成", async () => {
  const contracts = project({});
  const note =
    "项目所在的设备暂停了：有一项操作的结果不明。请在「设置 › 电脑与设备」里核查并恢复这台设备，再点「更新说明书」接着写。";
  serve(
    { [study.id]: [contracts] },
    {
      [contracts.id]: wikiStatus({
        notebookId: "66666666-6666-4666-8666-666666666666",
        state: "incomplete",
        pages: 3,
        written: 3,
        planned: 12,
        note,
      }),
    },
  );
  const { view } = draw();
  const line = await view.findByText(`说明书：未完成，已写 3 页。${note}`);
  expect(line.getAttribute("role")).toBe("status");
  expect(view.getByRole("button", { name: "更新说明书" })).toBeTruthy();
});

test("a ready wiki links to the knowledge base", async () => {
  const contracts = project({});
  const notebookId = "66666666-6666-4666-8666-666666666666";
  serve(
    { [study.id]: [contracts] },
    {
      [contracts.id]: wikiStatus({
        notebookId,
        state: "ready",
        commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        pages: 12,
        lessons: 8,
        written: 12,
        planned: 12,
      }),
    },
  );
  const { view, user, router } = draw();
  expect(
    await view.findByText("说明书：已生成，12 页，对应提交 a1b2c3d"),
  ).toBeTruthy();
  expect(view.getByRole("button", { name: "更新说明书" })).toBeTruthy();
  // A router link, drawn as a button like the app's other linked buttons.
  const open = view.getByRole("button", { name: "在知识库里打开" });
  expect(open.getAttribute("href")).toBe(
    `/capabilities/knowledge?notebook=${notebookId}`,
  );
  await user.click(open);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/capabilities/knowledge"),
  );
  expect(router.state.location.search).toEqual({ notebook: notebookId });
});

test("在知识库里打开 sits on the same row as 更新说明书, apart from the status line", async () => {
  const contracts = project({});
  const note =
    "项目所在的设备暂停了：有一项操作的结果不明。请在「设置 › 电脑与设备」里核查并恢复这台设备，再点「更新说明书」接着写。";
  for (const state of ["ready", "incomplete"] as const) {
    serve(
      { [study.id]: [contracts] },
      {
        [contracts.id]: wikiStatus({
          notebookId: "66666666-6666-4666-8666-666666666666",
          state,
          pages: 3,
          written: 3,
          planned: 12,
          note: state === "incomplete" ? note : null,
        }),
      },
    );
    const { view } = draw();
    const line = await view.findByText(
      state === "ready"
        ? "说明书：已生成，3 页"
        : `说明书：未完成，已写 3 页。${note}`,
    );
    const update = view.getByRole("button", { name: "更新说明书" });
    const open = view.getByRole("button", { name: "在知识库里打开" });
    // One row of the two buttons, which wraps as a whole: never the long sentence's line.
    const row = update.parentElement as HTMLElement;
    expect(open.parentElement).toBe(row);
    expect(row.contains(line)).toBeFalse();
    expect(row.className).toContain("shrink-0");
    expect(row.className).not.toContain("flex-wrap");
    cleanup();
  }
});

test("without the wiki (a XiongBao Work off device mode) a project shows no wiki line", async () => {
  serve({ [study.id]: [project({})] });
  const { view } = draw();
  await view.findByText("合同审阅");
  await waitFor(() =>
    expect(
      calls.some((call) => call.path.startsWith("/api/project-wiki/")),
    ).toBeTrue(),
  );
  await settleReactWork();
  expect(view.queryByRole("button", { name: "生成说明书" })).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
});
