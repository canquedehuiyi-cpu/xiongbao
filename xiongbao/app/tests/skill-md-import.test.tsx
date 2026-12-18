import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NewSkill } from "@/components/skills/new-skill";

/**
 * 新建技能面板里的「从 SKILL.md 导入」：选一份标准技能包的 SKILL.md，表单按它填好，什么也不存。
 *
 * 钉住三件事：填进表单的是文件里的内容；没过来的（allowed-tools、随附文件）写在表单上面；保存之前一个写请求
 * 都不发，保存发的就是表单上的内容。换算本身由 `shared/skill-md.test.ts` 看管。
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(() => GlobalRegistrator.unregister());

const originalFetch = globalThis.fetch;

function renderNewSkill(existing: string[] = []) {
  const writes: { method: string; path: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String((input as { url?: string }).url ?? input);
    const path = url.split("?")[0] ?? url;
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({
        method,
        path,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({ ok: true });
    }
    if (path.endsWith("/api/plugins"))
      return Response.json({
        catalogue: [],
        servers: [],
        skills: existing.map((slug) => ({
          id: `s-${slug}`,
          slug,
          ownerUserId: "me",
          title: slug,
          summary: "",
          instructions: "原来的正文。",
          origin: "yours",
          installedBy: null,
          grantedTo: [],
          tools: [],
        })),
        botsMayCallBack: true,
        redirectUri: null,
        composioConfigured: false,
      });
    return Response.json({ error: "unknown" }, { status: 404 });
  }) as typeof fetch;

  const rootRoute = createRootRoute({ component: Outlet });
  const tree = rootRoute.addChildren([
    createRoute({
      path: "/",
      getParentRoute: () => rootRoute,
      component: NewSkill,
    }),
    createRoute({
      path: "/settings/connections/skills",
      getParentRoute: () => rootRoute,
      component: () => <p>技能列表</p>,
    }),
  ]);
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, writes };
}

const SKILL_MD = [
  "---",
  "name: pdf-forms",
  "description: 填写 PDF 表单。用户给了一份 PDF 要填时用。",
  "allowed-tools: Bash Read",
  "---",
  "",
  "# 填 PDF 表单",
  "",
  "先读 references/forms.md，再逐项填好。",
  "",
].join("\n");

const file = (text: string, name = "SKILL.md") =>
  new File([text], name, { type: "text/markdown" });

const input = (view: ReturnType<typeof render>, label: string) =>
  view.getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement;

test("选一份 SKILL.md，表单按它填好，什么没过来写在上面，还没有保存", async () => {
  const user = userEvent.setup({ document });
  const { view, writes } = renderNewSkill();
  const picker = (await view.findByLabelText(
    "从 SKILL.md 导入",
  )) as HTMLInputElement;

  await user.upload(picker, file(SKILL_MD));

  expect(
    await view.findByText("已按「SKILL.md」填好表单，还没有保存。"),
  ).toBeTruthy();
  expect(input(view, "命令").value).toBe("pdf-forms");
  expect(input(view, "标题").value).toBe("填 PDF 表单");
  expect(input(view, "一句话说明").value).toBe(
    "填写 PDF 表单。用户给了一份 PDF 要填时用。",
  );
  expect(input(view, "指令").value).toBe(
    "先读 references/forms.md，再逐项填好。",
  );
  // allowed-tools 不是预先批准，随附文件没过来：两件都要当面说。
  expect(
    view.getByText(/allowed-tools 没有导入，也不会当作预先批准/),
  ).toBeTruthy();
  expect(
    view.getByText(/正文提到了随附文件（references\/forms\.md）/),
  ).toBeTruthy();
  expect(writes).toEqual([]);
});

test("按保存才写，写的是表单上（可能改过）的内容，工具一个不带", async () => {
  const user = userEvent.setup({ document });
  const { view, writes } = renderNewSkill();
  await user.upload(
    (await view.findByLabelText("从 SKILL.md 导入")) as HTMLInputElement,
    file(SKILL_MD),
  );
  await view.findByText(/还没有保存/);

  const title = input(view, "标题");
  await user.clear(title);
  await user.type(title, "我的填表");
  await user.click(view.getByRole("button", { name: "保存技能" }));

  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    method: "POST",
    path: "/api/plugins/skills",
    body: {
      slug: "pdf-forms",
      title: "我的填表",
      summary: "填写 PDF 表单。用户给了一份 PDF 要填时用。",
      instructions: "先读 references/forms.md，再逐项填好。",
      tools: [],
    },
  });
  expect(await view.findByText("技能列表")).toBeTruthy();
});

test("读不了的文件说为什么，表单不动", async () => {
  const user = userEvent.setup({ document });
  const { view, writes } = renderNewSkill();
  const picker = (await view.findByLabelText(
    "从 SKILL.md 导入",
  )) as HTMLInputElement;

  await user.upload(picker, file("# 只是一份笔记\n\n没有前言。", "notes.md"));

  expect((await view.findByRole("alert")).textContent).toContain("前言");
  expect(input(view, "命令").value).toBe("");
  expect(view.queryByText(/还没有保存/)).toBeNull();
  expect(writes).toEqual([]);
});

test("文件里的 name 已经是这里一条技能的命令：改用下一个空着的，不悄悄覆盖原来那条", async () => {
  const user = userEvent.setup({ document });
  const { view, writes } = renderNewSkill(["pdf-forms"]);
  await user.upload(
    (await view.findByLabelText("从 SKILL.md 导入")) as HTMLInputElement,
    file(SKILL_MD),
  );
  await view.findByText(/还没有保存/);
  expect(input(view, "命令").value).toBe("pdf-forms-2");
  expect(
    view.getByText(/为了不覆盖它，命令名改成了「pdf-forms-2」/),
  ).toBeTruthy();
  await user.click(view.getByRole("button", { name: "保存技能" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.body).toMatchObject({ slug: "pdf-forms-2" });
});
