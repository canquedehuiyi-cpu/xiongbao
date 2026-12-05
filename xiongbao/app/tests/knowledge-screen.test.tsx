import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AgentProfile } from "@/lib/agents/queries";
import type {
  ProjectWikiBook,
  ProjectWikiProvenance,
  ProjectWikiStatus,
} from "@/lib/project-wiki/queries";
import { Route as KnowledgeTabRoute } from "@/routes/_authed/_app/capabilities.knowledge";
import { settleReactWork } from "./settle-react-work";
import { editRoute } from "./route-sandbox";

/**
 * Story RES1 (D08) at the screen where it is decided: a person creates a knowledge base, keeps
 * Markdown or text in it under the 64K-character cap the server enforces, decides which of their
 * own Wakers may read it, and is told — not overwritten — when somebody else changed it first.
 *
 * The screen is 能力 › 知识库 (`/capabilities/knowledge`), which the standalone `/knowledge` page
 * and 能力与资源's 知识库 tab were archived into; the route is the real one. `fetch` is a small in-memory stand-in for `/api/knowledge` that keeps
 * revisions the way the server does, so what is asserted is what the screen sends and how it
 * answers the server's 409, not what this harness happens to return.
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
const calls: { method: string; path: string; body?: unknown }[] = [];
const writes = () => calls.filter((entry) => entry.method !== "GET");

type FakeSource = {
  id: string;
  title: string;
  kind: string;
  content: string;
  revision: number;
  directoryId?: string | null;
  provenance?: ProjectWikiProvenance | null;
};
type FakeNotebook = {
  id: string;
  title: string;
  revision: number;
  sources: FakeSource[];
  bindings: string[];
  /** A project's wiki book: its project (null once removed), the book, and its two directories. */
  projectId?: string | null;
  projectWiki?: ProjectWikiBook | null;
  directories?: { id: string; title: string; parentId: string | null }[];
};

const NOTEBOOK_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE_ID = "22222222-2222-4222-8222-222222222222";
const STAMP = "2026-11-01T00:00:00.000Z";

function profile(id: string, name: string, mine: boolean): AgentProfile {
  return {
    id,
    name,
    title: "",
    roleDescription: "",
    avatarSeed: id,
    visibility: mine ? "private" : "public",
    builtIn: true,
    endpoint: null,
    modelRef: null,
    persona: null,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: mine,
    mine,
    isolated: false,
    isolationActive: false,
    isolationOffReason: null,
  };
}

const AGENTS = [
  profile("waker-reviewer", "小熊审稿", true),
  profile("waker-ops", "小熊运营", true),
  profile("waker-theirs", "别人的熊", false),
];
/* What `/api/agents?hidden=true` answers: the Wakers this person hid, which the plain list omits. */
const HIDDEN_AGENTS = [
  { ...profile("waker-hidden", "小熊归档", true), hidden: true },
  { ...profile("waker-theirs-hidden", "别人藏的熊", false), hidden: true },
];

const chars = (value: string) => [...value].length;

function draw(
  initial: FakeNotebook[] = [],
  {
    entry = "/capabilities/knowledge",
    lessonRefusal,
    removeRefusal,
    wiki = {},
  }: {
    entry?: string;
    lessonRefusal?: string;
    removeRefusal?: string;
    /** Each project's wiki status by project id; a project left out answers 404. */
    wiki?: Record<string, ProjectWikiStatus>;
  } = {},
) {
  const state = { notebooks: initial, nextId: 0 };
  const notebookJson = (notebook: FakeNotebook) => ({
    id: notebook.id,
    title: notebook.title,
    revision: notebook.revision,
    createdAt: STAMP,
    updatedAt: STAMP,
    projectId: notebook.projectId ?? null,
    projectWiki: notebook.projectWiki ?? null,
  });
  // The list counts a book's pages and lessons from their provenance, as the server does.
  const listingJson = (notebook: FakeNotebook) => ({
    ...notebookJson(notebook),
    projectWikiCounts: notebook.projectWiki
      ? {
          pages: notebook.sources.filter(
            (source) => source.provenance?.role === "wiki",
          ).length,
          lessons: notebook.sources.filter(
            (source) => source.provenance?.role === "lesson",
          ).length,
        }
      : null,
  });
  const sourceJson = (notebook: FakeNotebook, source: FakeSource) => ({
    id: source.id,
    notebookId: notebook.id,
    title: source.title,
    kind: source.kind,
    digest: null,
    chars: chars(source.content),
    revision: source.revision,
    updatedAt: STAMP,
    directoryId: source.directoryId ?? null,
    provenance: source.provenance ?? null,
  });
  const stale = () =>
    Response.json({ error: "内容已被修改，请刷新后再保存。" }, { status: 409 });

  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = new URL(String(input), "http://xiongbao.test");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({
      method,
      path: url.pathname,
      ...(body === undefined ? {} : { body }),
    });
    const parts = url.pathname.split("/").filter(Boolean);

    if (
      parts[1] === "project-wiki" &&
      parts[2] === "projects" &&
      parts[3] &&
      !parts[4]
    ) {
      const status = wiki[parts[3]];
      return status
        ? Response.json({ status })
        : Response.json({ error: "Not found" }, { status: 404 });
    }
    if (url.pathname === "/api/agents")
      return Response.json({
        agents:
          url.searchParams.get("hidden") === "true" ? HIDDEN_AGENTS : AGENTS,
      });
    if (
      parts[0] !== "api" ||
      parts[1] !== "knowledge" ||
      parts[2] !== "notebooks"
    )
      return Response.json({ error: "Not found" }, { status: 404 });

    const [, , , notebookId, child, childId] = parts;
    if (!notebookId) {
      if (method === "POST") {
        state.nextId += 1;
        const created: FakeNotebook = {
          id: `33333333-3333-4333-8333-${String(state.nextId).padStart(12, "0")}`,
          title: String(body?.title),
          revision: 1,
          sources: [],
          bindings: [],
        };
        state.notebooks.push(created);
        return Response.json(
          { notebook: notebookJson(created) },
          { status: 201 },
        );
      }
      return Response.json({ notebooks: state.notebooks.map(listingJson) });
    }

    const notebook = state.notebooks.find((entry) => entry.id === notebookId);
    if (!notebook)
      return Response.json({ error: "找不到这个知识库。" }, { status: 404 });

    if (!child) {
      if (method === "PATCH") {
        if (body?.revision !== notebook.revision) return stale();
        notebook.title = String(body?.title);
        notebook.revision += 1;
        return Response.json({ notebook: notebookJson(notebook) });
      }
      if (method === "DELETE") {
        if (body?.revision !== notebook.revision) return stale();
        state.notebooks = state.notebooks.filter((entry) => entry !== notebook);
        return Response.json({
          deleted: true,
          bindingsRemoved: notebook.bindings.length,
        });
      }
      return Response.json({
        notebook: notebookJson(notebook),
        sources: notebook.sources.map((source) => sourceJson(notebook, source)),
        bindings: notebook.bindings.map((agentId) => ({
          agentId,
          notebookId: notebook.id,
          accessMode: "read_only",
          updatedAt: STAMP,
        })),
        directories: notebook.directories ?? [],
      });
    }

    if (child === "sources") {
      if (!childId && method === "POST") {
        const content = String(body?.content);
        if (chars(content) > 65_536)
          return Response.json(
            { error: "单个资料最多 64K 字符。" },
            { status: 413 },
          );
        const lessons = notebook.directories?.find(
          (directory) => directory.title === "经验",
        );
        const lesson =
          lessons !== undefined && body?.directoryId === lessons.id;
        // The server's cap on a book's lessons, in its own words.
        if (lesson && lessonRefusal)
          return Response.json({ error: lessonRefusal }, { status: 400 });
        state.nextId += 1;
        const source: FakeSource = {
          id: `44444444-4444-4444-8444-${String(state.nextId).padStart(12, "0")}`,
          title: String(body?.title),
          kind: String(body?.kind),
          content,
          revision: 1,
          directoryId:
            typeof body?.directoryId === "string" ? body.directoryId : null,
          provenance: lesson
            ? provenance({ role: "lesson", editedByPerson: true })
            : null,
        };
        notebook.sources.push(source);
        return Response.json(
          { source: { ...sourceJson(notebook, source), content } },
          { status: 201 },
        );
      }
      const source = notebook.sources.find((entry) => entry.id === childId);
      if (!source)
        return Response.json({ error: "找不到这份资料。" }, { status: 404 });
      if (method === "PATCH") {
        if (body?.revision !== source.revision) return stale();
        source.title = String(body?.title);
        source.content = String(body?.content);
        source.revision += 1;
        return Response.json({
          source: { ...sourceJson(notebook, source), content: source.content },
        });
      }
      if (method === "DELETE") {
        if (removeRefusal)
          return Response.json({ error: removeRefusal }, { status: 403 });
        // The server's rule: a revision that is not the current one is a 409, and nothing is erased.
        if (body?.revision !== undefined && body.revision !== source.revision)
          return stale();
        notebook.sources = notebook.sources.filter((entry) => entry !== source);
        return new Response(null, { status: 204 });
      }
      return Response.json({
        source: { ...sourceJson(notebook, source), content: source.content },
      });
    }

    if (child === "bindings" && childId) {
      if (method === "PUT") {
        // The server's rule: only the person's own Wakers, hidden or not.
        if (
          ![...AGENTS, ...HIDDEN_AGENTS].some(
            (agent) => agent.id === childId && agent.mine,
          )
        )
          return Response.json(
            { error: "只能授权给你自己的 Waker。" },
            { status: 403 },
          );
        if (!notebook.bindings.includes(childId))
          notebook.bindings.push(childId);
        return Response.json({
          binding: {
            agentId: childId,
            notebookId: notebook.id,
            accessMode: "read_only",
            updatedAt: STAMP,
          },
        });
      }
      if (method === "DELETE") {
        const removed = notebook.bindings.includes(childId);
        notebook.bindings = notebook.bindings.filter((id) => id !== childId);
        return Response.json({ removed });
      }
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }) as typeof fetch;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    context: {},
    history: createMemoryHistory({ initialEntries: [entry] }),
    routeTree: root.addChildren([
      // `as never`, as in `assemble-install.test.tsx`: the file route is registered in the generated
      // tree under its real parent, and this only re-addresses it for one render.
      editRoute(KnowledgeTabRoute, {
        getParentRoute: () => root,
        path: "/capabilities/knowledge",
      } as never),
    ]),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    view,
    state,
    user: userEvent.setup({ document: view.baseElement.ownerDocument }),
  };
}

function provenance(
  fields: Partial<ProjectWikiProvenance> = {},
): ProjectWikiProvenance {
  return {
    role: "wiki",
    key: null,
    summary: "",
    cites: [],
    commit: null,
    editedByPerson: false,
    stale: false,
    staleFiles: [],
    importance: 3,
    unread: [],
    ...fields,
  };
}

const WIKI_ID = "55555555-5555-4555-8555-555555555555";
const PAGES_DIR = "66666666-6666-4666-8666-666666666666";
const LESSONS_DIR = "77777777-7777-4777-8777-777777777777";
const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** xiongbao's wiki book: 12 pages (one stale, one the person edited) and 8 lessons. */
function wikiBook(overrides: Partial<FakeNotebook> = {}): FakeNotebook {
  const page = (
    index: number,
    fields: Partial<ProjectWikiProvenance> = {},
  ) => ({
    id: `88888888-8888-4888-8888-${String(index).padStart(12, "0")}`,
    title: index === 0 ? "总览" : index === 1 ? "插件与授权" : `第 ${index} 页`,
    kind: "markdown",
    content: "# 页",
    revision: 1,
    directoryId: PAGES_DIR,
    provenance: provenance({
      key: `page-${index}`,
      commit: COMMIT,
      cites: ["README.md"],
      ...fields,
    }),
  });
  const lesson = (
    index: number,
    fields: Partial<ProjectWikiProvenance> = {},
  ) => ({
    id: `99999999-9999-4999-8999-${String(index).padStart(12, "0")}`,
    title: index === 0 ? "跑测试前先起本地 Postgres" : `经验 ${index}`,
    kind: "markdown",
    content: "记住",
    revision: 1,
    directoryId: LESSONS_DIR,
    provenance: provenance({ role: "lesson", ...fields }),
  });
  return {
    id: WIKI_ID,
    title: "xiongbao · 项目说明书",
    revision: 1,
    bindings: [],
    projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    projectWiki: {
      repoUrl: "https://git.example.test/xiongbao.git",
      projectName: "xiongbao",
      commit: COMMIT,
      state: "ready",
    },
    directories: [
      { id: PAGES_DIR, title: "说明书", parentId: null },
      { id: LESSONS_DIR, title: "经验", parentId: null },
    ],
    sources: [
      page(0, {
        cites: ["README.md", "server/src/index.ts", "app/src/main.tsx"],
      }),
      page(1, {
        stale: true,
        staleFiles: ["server/src/plugins/routes.ts"],
        cites: ["server/src/plugins/routes.ts"],
      }),
      ...Array.from({ length: 10 }, (_, index) => page(index + 2)),
      lesson(0, { editedByPerson: true }),
      ...Array.from({ length: 7 }, (_, index) => lesson(index + 1)),
    ],
    ...overrides,
  };
}

function notebook(overrides: Partial<FakeNotebook> = {}): FakeNotebook {
  return {
    id: NOTEBOOK_ID,
    title: "产品手册",
    revision: 1,
    sources: [],
    bindings: [],
    ...overrides,
  };
}

test("creating a knowledge base posts its name and opens it", async () => {
  const { view, user } = draw();

  await view.findByText("还没有知识库");
  await user.type(view.getByLabelText("新知识库名称"), "  产品手册 ");
  await user.click(view.getByRole("button", { name: "新建知识库" }));

  await view.findByRole("heading", { level: 2, name: "产品手册" });
  expect(writes()).toEqual([
    {
      method: "POST",
      path: "/api/knowledge/notebooks",
      body: { title: "产品手册" },
    },
  ]);
  expect(view.queryByText("还没有知识库")).toBeNull();
});

test("the source counter counts characters as the server does and holds back anything over 64K", async () => {
  const { view } = draw([notebook()]);

  const content = await view.findByLabelText("内容");
  const title = view.getByLabelText("资料名称");
  fireEvent.change(title, { target: { value: "安装指南" } });
  const add = () => view.getByRole("button", { name: "添加资料" });

  // An emoji is one character to the server (code points), not two UTF-16 units.
  fireEvent.change(content, { target: { value: "# 标题 😀" } });
  expect(view.getByText("6 / 65,536 字符")).toBeTruthy();
  expect(add().hasAttribute("disabled")).toBe(false);

  // Exactly at the cap is allowed, even though its UTF-16 length is twice that.
  fireEvent.change(content, { target: { value: "😀".repeat(65_536) } });
  expect(view.getByText("65,536 / 65,536 字符")).toBeTruthy();
  expect(add().hasAttribute("disabled")).toBe(false);

  // One over is refused before it ever leaves the browser.
  fireEvent.change(content, { target: { value: "a".repeat(65_537) } });
  expect(
    view.getByText("65,537 / 65,536 字符，超过 64K 上限，请删减后再保存。"),
  ).toBeTruthy();
  expect(add().hasAttribute("disabled")).toBe(true);
  fireEvent.submit(add().closest("form") as HTMLFormElement);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(writes()).toEqual([]);
});

test("a Markdown source is added to the open knowledge base", async () => {
  const { view, user, state } = draw([notebook()]);

  const content = await view.findByLabelText("内容");
  await user.type(view.getByLabelText("资料名称"), "安装指南");
  expect((view.getByLabelText("格式") as HTMLSelectElement).value).toBe(
    "markdown",
  );
  fireEvent.change(content, { target: { value: "# 安装\n\n先装 Bun。" } });
  await user.click(view.getByRole("button", { name: "添加资料" }));

  await view.findByText("安装指南");
  expect(writes()).toEqual([
    {
      method: "POST",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/sources`,
      body: {
        title: "安装指南",
        kind: "markdown",
        content: "# 安装\n\n先装 Bun。",
      },
    },
  ]);
  expect(view.getByText("Markdown · 13 字符")).toBeTruthy();
  expect(state.notebooks[0]?.sources[0]?.kind).toBe("markdown");
});

test("授权给 offers only the person's own Wakers, and ticking grants read-only access", async () => {
  const { view, user, state } = draw([notebook()]);

  const group = await view.findByRole("group", { name: "授权给" });
  await within(group).findByRole("checkbox", { name: "小熊审稿" });
  const boxes = within(group).getAllByRole("checkbox");
  expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
    "小熊审稿",
    "小熊运营",
    "小熊归档",
  ]);
  // Somebody else's Waker is not offered at all, hidden or not.
  expect(within(group).queryByText("别人的熊")).toBeNull();
  expect(within(group).queryByText("别人藏的熊")).toBeNull();

  const reviewer = within(group).getByRole("checkbox", { name: "小熊审稿" });
  expect(reviewer.getAttribute("aria-checked")).toBe("false");
  await user.click(reviewer);
  await waitFor(() =>
    expect(
      within(group)
        .getByRole("checkbox", { name: "小熊审稿" })
        .getAttribute("aria-checked"),
    ).toBe("true"),
  );
  expect(writes()).toEqual([
    {
      method: "PUT",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/bindings/waker-reviewer`,
      body: { accessMode: "read_only" },
    },
  ]);
  expect(state.notebooks[0]?.bindings).toEqual(["waker-reviewer"]);

  calls.length = 0;
  await user.click(within(group).getByRole("checkbox", { name: "小熊审稿" }));
  await waitFor(() =>
    expect(
      within(group)
        .getByRole("checkbox", { name: "小熊审稿" })
        .getAttribute("aria-checked"),
    ).toBe("false"),
  );
  expect(writes()).toEqual([
    {
      method: "DELETE",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/bindings/waker-reviewer`,
    },
  ]);
  expect(state.notebooks[0]?.bindings).toEqual([]);
});

test("a rename over somebody else's change says 别人刚改过，已刷新 and shows their version", async () => {
  const { view, user, state } = draw([notebook()]);

  await view.findByRole("heading", { level: 2, name: "产品手册" });
  // Another tab renames it after this one loaded.
  const stored = state.notebooks[0];
  if (!stored) throw new Error("the seeded notebook is missing");
  stored.title = "产品手册（新版）";
  stored.revision = 2;

  const field = view.getByLabelText("名称") as HTMLInputElement;
  await user.clear(field);
  await user.type(field, "我的改名");
  await user.click(view.getByRole("button", { name: "保存名称" }));

  const alert = await view.findByRole("alert");
  expect(alert.textContent).toBe("别人刚改过，已刷新");
  await view.findByRole("heading", { level: 2, name: "产品手册（新版）" });
  await waitFor(() =>
    expect((view.getByLabelText("名称") as HTMLInputElement).value).toBe(
      "产品手册（新版）",
    ),
  );
  // One write, carrying the revision it was drawn from, and no retry over the newer copy.
  expect(writes()).toEqual([
    {
      method: "PATCH",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}`,
      body: { title: "我的改名", revision: 1 },
    },
  ]);
  expect(stored.title).toBe("产品手册（新版）");
});

test("a stale source edit is refused, refreshed from the server and not retried", async () => {
  const { view, user, state } = draw([
    notebook({
      sources: [
        {
          id: SOURCE_ID,
          title: "安装指南",
          kind: "markdown",
          content: "# 旧内容",
          revision: 1,
        },
      ],
    }),
  ]);

  await user.click(await view.findByRole("button", { name: "编辑 安装指南" }));
  const form = await view.findByRole("form", { name: "编辑资料 安装指南" });
  const editor = within(form).getByLabelText(/内容/) as HTMLTextAreaElement;
  await waitFor(() => expect(editor.value).toBe("# 旧内容"));

  const source = state.notebooks[0]?.sources[0];
  if (!source) throw new Error("the seeded source is missing");
  source.content = "# 别人写的新内容";
  source.revision = 2;

  fireEvent.change(editor, { target: { value: "# 我的修改" } });
  await user.click(within(form).getByRole("button", { name: "保存资料" }));

  expect((await view.findByRole("alert")).textContent).toBe(
    "别人刚改过，已刷新",
  );
  await waitFor(() =>
    expect(
      (
        within(
          view.getByRole("form", { name: "编辑资料 安装指南" }),
        ).getByLabelText(/内容/) as HTMLTextAreaElement
      ).value,
    ).toBe("# 别人写的新内容"),
  );
  expect(writes()).toEqual([
    {
      method: "PATCH",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/sources/${SOURCE_ID}`,
      body: { title: "安装指南", content: "# 我的修改", revision: 1 },
    },
  ]);
  expect(source.content).toBe("# 别人写的新内容");
});

test("deleting a knowledge base asks first and sends the revision it was shown", async () => {
  const { view, user, state } = draw([notebook({ revision: 3 })]);

  await user.click(await view.findByRole("button", { name: "删除知识库" }));
  expect(writes()).toEqual([]);
  await user.click(view.getByRole("button", { name: "确认删除" }));

  await view.findByText("还没有知识库");
  expect(writes()).toEqual([
    {
      method: "DELETE",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}`,
      body: { revision: 3 },
    },
  ]);
  expect(state.notebooks).toEqual([]);
});

test("a Waker the person hid keeps its box, so a grant it holds can still be seen and taken back", async () => {
  const { view, user, state } = draw([
    notebook({ bindings: ["waker-hidden"] }),
  ]);

  const group = await view.findByRole("group", { name: "授权给" });
  const archived = await within(group).findByRole("checkbox", {
    name: "小熊归档",
  });
  expect(archived.getAttribute("aria-checked")).toBe("true");
  expect(within(group).getByText("已隐藏")).toBeTruthy();
  expect(
    calls.some(
      (entry) => entry.method === "GET" && entry.path === "/api/agents",
    ),
  ).toBe(true);

  await user.click(archived);
  await waitFor(() =>
    expect(
      within(group)
        .getByRole("checkbox", { name: "小熊归档" })
        .getAttribute("aria-checked"),
    ).toBe("false"),
  );
  expect(writes()).toEqual([
    {
      method: "DELETE",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/bindings/waker-hidden`,
    },
  ]);
  expect(state.notebooks[0]?.bindings).toEqual([]);
});

test("deleting a source sends the revision it was shown, and a stale delete erases nothing", async () => {
  const { view, user, state } = draw([
    notebook({
      sources: [
        {
          id: SOURCE_ID,
          title: "安装指南",
          kind: "markdown",
          content: "# 旧内容",
          revision: 1,
        },
      ],
    }),
  ]);

  await view.findByRole("button", { name: "删除 安装指南" });
  // Another tab saves a newer copy after this one loaded.
  const source = state.notebooks[0]?.sources[0];
  if (!source) throw new Error("the seeded source is missing");
  source.content = "# 别人写的新内容";
  source.revision = 2;

  await user.click(view.getByRole("button", { name: "删除 安装指南" }));
  expect((await view.findByRole("alert")).textContent).toBe(
    "别人刚改过，已刷新",
  );
  expect(writes()).toEqual([
    {
      method: "DELETE",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/sources/${SOURCE_ID}`,
      body: { revision: 1 },
    },
  ]);
  expect(state.notebooks[0]?.sources).toHaveLength(1);

  // The 409 settles with a refetch of the notebook; once that has answered, the row shows the newer
  // copy, and deleting it now is deleting what was seen.
  const refused = calls.findIndex((entry) => entry.method === "DELETE");
  await waitFor(() =>
    expect(
      calls.some(
        (entry, index) =>
          index > refused &&
          entry.method === "GET" &&
          entry.path === `/api/knowledge/notebooks/${NOTEBOOK_ID}`,
      ),
    ).toBe(true),
  );
  await settleReactWork();
  calls.length = 0;
  await user.click(view.getByRole("button", { name: "删除 安装指南" }));
  await waitFor(() => expect(state.notebooks[0]?.sources).toEqual([]));
  expect(writes()).toEqual([
    {
      method: "DELETE",
      path: `/api/knowledge/notebooks/${NOTEBOOK_ID}/sources/${SOURCE_ID}`,
      body: { revision: 2 },
    },
  ]);
});

test("project wiki books are grouped with their badges", async () => {
  const { view, user } = draw([notebook(), wikiBook()]);

  // Their own group, apart from the person's notebooks, each in one line.
  const books = await view.findByRole("list", { name: "项目说明书" });
  expect(
    within(books).getByText("更新于 a1b2c3d · 12 页 · 8 条经验"),
  ).toBeTruthy();
  expect(
    within(view.getByRole("list", { name: "知识库列表" })).queryByText(
      "xiongbao · 项目说明书",
    ),
  ).toBeNull();
  expect(
    await within(books).findByRole("button", {
      name: "更新说明书 xiongbao · 项目说明书",
    }),
  ).toBeTruthy();

  await user.click(
    within(books).getByRole("button", { name: "打开 xiongbao · 项目说明书" }),
  );
  await view.findByRole("heading", { level: 2, name: "xiongbao · 项目说明书" });
  // The same line in the book's head, with 更新说明书 beside it.
  expect(view.getAllByText("更新于 a1b2c3d · 12 页 · 8 条经验")).toHaveLength(
    2,
  );
  expect(view.getByRole("heading", { level: 2, name: "说明书" })).toBeTruthy();
  expect(view.getByRole("heading", { level: 2, name: "经验" })).toBeTruthy();

  const pages = view.getByRole("list", { name: "说明书的页" });
  const lessons = view.getByRole("list", { name: "经验" });
  expect(
    within(pages).getAllByText(/^(总览|插件与授权|第 \d+ 页)$/),
  ).toHaveLength(12);
  expect(within(lessons).getAllByText(/^(跑测试前|经验 )/)).toHaveLength(8);

  const stale = within(pages)
    .getByText("插件与授权")
    .closest("[data-slot=item]") as HTMLElement;
  expect(within(stale).getByText("可能过时")).toBeTruthy();
  expect(within(pages).getAllByText("可能过时")).toHaveLength(1);
  const edited = within(lessons)
    .getByText("跑测试前先起本地 Postgres")
    .closest("[data-slot=item]") as HTMLElement;
  expect(within(edited).getByText("你改过")).toBeTruthy();
  expect(within(lessons).getAllByText("你改过")).toHaveLength(1);

  // 出处 is the paths as text, shown on asking.
  const overview = within(pages)
    .getByText("总览")
    .closest("[data-slot=item]") as HTMLElement;
  const cites = within(overview).getByRole("button", { name: "出处 3 个文件" });
  expect(view.queryByRole("list", { name: "总览 的出处" })).toBeNull();
  await user.click(cites);
  const paths = view.getByRole("list", { name: "总览 的出处" });
  expect(
    within(paths)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual(["README.md", "server/src/index.ts", "app/src/main.tsx"]);
  expect(within(paths).queryByRole("link")).toBeNull();

  // Editing stays the source editor every notebook has.
  await user.click(within(overview).getByRole("button", { name: "编辑 总览" }));
  expect(await view.findByRole("form", { name: "编辑资料 总览" })).toBeTruthy();
});

test("removed project books are listed apart", async () => {
  const { view } = draw([
    wikiBook(),
    wikiBook({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      title: "旧官网 · 项目说明书",
      projectId: null,
      projectWiki: {
        repoUrl: "https://git.example.test/site.git",
        projectName: "旧官网",
        commit: COMMIT,
        state: "incomplete",
      },
    }),
  ]);

  const removed = await view.findByRole("list", { name: "已移除的项目" });
  expect(within(removed).getByText("旧官网 · 项目说明书")).toBeTruthy();
  expect(within(removed).getByText("未完成")).toBeTruthy();
  expect(
    within(removed).queryByRole("button", { name: /更新说明书/ }),
  ).toBeNull();
  const live = view.getByRole("list", { name: "项目说明书" });
  expect(within(live).queryByText("旧官网 · 项目说明书")).toBeNull();
  expect(
    await within(live).findByRole("button", { name: /更新说明书/ }),
  ).toBeTruthy();
  // 已移除的项目 is its own section beside 项目说明书, not a part of it.
  const liveSection = view
    .getByRole("heading", { level: 2, name: "项目说明书" })
    .closest("section");
  const removedSection = view
    .getByRole("heading", { level: 2, name: "已移除的项目" })
    .closest("section");
  expect(removedSection?.contains(removed)).toBeTrue();
  expect(liveSection?.contains(removed)).toBeFalse();
  expect(removedSection?.parentElement).toBe(
    liveSection?.parentElement ?? null,
  );
});

test("a book whose wiki is being written can be opened but not updated from the list", async () => {
  const running = wikiBook({
    projectWiki: {
      repoUrl: "https://git.example.test/xiongbao.git",
      projectName: "xiongbao",
      commit: COMMIT,
      state: "incomplete",
    },
  });
  const idle = wikiBook({
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    title: "官网 · 项目说明书",
    projectId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  });
  const status = (
    projectId: string,
    state: ProjectWikiStatus["state"],
  ): ProjectWikiStatus => ({
    projectId,
    notebookId: null,
    state,
    commit: COMMIT,
    pages: 12,
    lessons: 8,
    written: 5,
    planned: 12,
    waitingForDevice: false,
    agentId: null,
    note: null,
  });
  // The idle book is listed first, so it is the one opened and the running one shows 打开.
  const { view } = draw([idle, running], {
    wiki: {
      [running.projectId as string]: status(
        running.projectId as string,
        "running",
      ),
      [idle.projectId as string]: status(idle.projectId as string, "ready"),
    },
  });
  const books = await view.findByRole("list", { name: "项目说明书" });
  // The idle book offers 更新说明书 once its status is read.
  expect(
    await within(books).findByRole("button", {
      name: "更新说明书 官网 · 项目说明书",
    }),
  ).toBeTruthy();
  // The book being written keeps its 未完成 row and 打开, without 更新说明书, once its status is in.
  await waitFor(() =>
    expect(
      calls.some(
        (call) =>
          call.path === `/api/project-wiki/projects/${running.projectId}`,
      ),
    ).toBeTrue(),
  );
  await settleReactWork();
  const row = within(books)
    .getByText("xiongbao · 项目说明书")
    .closest("li") as HTMLElement;
  expect(within(row).getByText("未完成")).toBeTruthy();
  expect(
    within(row).getByRole("button", { name: "打开 xiongbao · 项目说明书" }),
  ).toBeTruthy();
  expect(within(row).queryByRole("button", { name: /更新说明书/ })).toBeNull();
});

test("an open book whose wiki is being written has no 更新说明书 in its head", async () => {
  const book = wikiBook();
  const projectId = book.projectId as string;
  const status = (state: "running" | "ready"): ProjectWikiStatus => ({
    projectId,
    notebookId: WIKI_ID,
    state,
    commit: COMMIT,
    pages: 12,
    lessons: 8,
    written: 5,
    planned: 12,
    waitingForDevice: false,
    agentId: null,
    note: null,
  });
  const statusPath = `/api/project-wiki/projects/${projectId}`;
  const entry = `/capabilities/knowledge?notebook=${WIKI_ID}`;

  // Idle: the head offers 更新说明书 once the status is in.
  const idle = draw([book], { entry, wiki: { [projectId]: status("ready") } });
  await idle.view.findByRole("heading", {
    level: 2,
    name: "xiongbao · 项目说明书",
  });
  expect(
    await idle.view.findByRole("button", { name: "更新说明书" }),
  ).toBeTruthy();
  cleanup();

  // Running: the head keeps its summary line, without the button.
  const running = draw([wikiBook()], {
    entry,
    wiki: { [projectId]: status("running") },
  });
  await running.view.findByRole("heading", {
    level: 2,
    name: "xiongbao · 项目说明书",
  });
  await waitFor(() =>
    expect(calls.some((call) => call.path === statusPath)).toBeTrue(),
  );
  await settleReactWork();
  expect(running.view.queryByRole("button", { name: "更新说明书" })).toBeNull();
  expect(
    running.view.queryAllByRole("button", { name: /更新说明书/ }),
  ).toHaveLength(0);
});

test("a link with ?notebook= opens that book", async () => {
  const { view } = draw([notebook(), wikiBook()], {
    entry: `/capabilities/knowledge?notebook=${WIKI_ID}`,
  });
  await view.findByRole("heading", { level: 2, name: "xiongbao · 项目说明书" });
  expect(
    view.queryByRole("heading", { level: 2, name: "产品手册" }),
  ).toBeNull();
});

test("记一条经验 writes into the book's 经验 directory", async () => {
  const { view, user } = draw([wikiBook({ sources: [] })], {
    entry: `/capabilities/knowledge?notebook=${WIKI_ID}`,
  });
  await view.findByText("还没有经验。");
  // A wiki book has no general 添加资料 form; a lesson is written from its own button.
  expect(view.queryByRole("form", { name: "添加资料" })).toBeNull();
  await user.click(view.getByRole("button", { name: "记一条经验" }));
  const form = within(view.getByRole("form", { name: "记一条经验" }));
  await user.type(form.getByLabelText("标题"), "迁移别手改");
  fireEvent.change(form.getByLabelText("内容"), {
    target: { value: "改 schema 后跑生成命令。" },
  });
  await user.click(form.getByRole("button", { name: "记下这条经验" }));

  const lessons = await view.findByRole("list", { name: "经验" });
  expect(await within(lessons).findByText("迁移别手改")).toBeTruthy();
  expect(within(lessons).getByText("你改过")).toBeTruthy();
  expect(writes()).toEqual([
    {
      method: "POST",
      path: `/api/knowledge/notebooks/${WIKI_ID}/sources`,
      body: {
        title: "迁移别手改",
        kind: "markdown",
        content: "改 schema 后跑生成命令。",
        directoryId: LESSONS_DIR,
      },
    },
  ]);
  expect(view.queryByRole("form", { name: "记一条经验" })).toBeNull();
});

test("a lesson past the book's cap is refused with the server's sentence", async () => {
  const { view, user } = draw([wikiBook()], {
    entry: `/capabilities/knowledge?notebook=${WIKI_ID}`,
    lessonRefusal: "经验最多 200 条。删掉几条再记。",
  });
  await user.click(await view.findByRole("button", { name: "记一条经验" }));
  const form = within(view.getByRole("form", { name: "记一条经验" }));
  await user.type(form.getByLabelText("标题"), "又一条");
  fireEvent.change(form.getByLabelText("内容"), { target: { value: "x" } });
  await user.click(form.getByRole("button", { name: "记下这条经验" }));
  expect((await form.findByRole("alert")).textContent).toBe(
    "经验最多 200 条。删掉几条再记。",
  );
});

test("a failed delete in a project wiki book is said once, under the list it was in", async () => {
  const { view, user } = draw([wikiBook()], {
    entry: `/capabilities/knowledge?notebook=${WIKI_ID}`,
    removeRefusal: "删不掉这一页。",
  });
  await user.click(
    await view.findByRole("button", { name: "删除 跑测试前先起本地 Postgres" }),
  );
  const said = await view.findAllByText("删不掉这一页。");
  expect(said).toHaveLength(1);
  // Under 经验, where the lesson is, not under 说明书 as well.
  const lessons = view.getByRole("list", { name: "经验" });
  expect(lessons.parentElement?.contains(said[0] as HTMLElement) ?? false).toBe(
    true,
  );
});
