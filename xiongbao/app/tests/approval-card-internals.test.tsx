import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { InlineApproval } from "@/components/approvals/inline-approval";
import { WaitingForYou } from "@/components/approvals/waiting";
import { BotNeedsYou } from "@/components/needs-you/board";
import { ActiveBotProvider } from "@/lib/copilot/active-bot";
import type { GalleryComponent } from "@/lib/copilot/gallery-registry";
import { settleReactWork } from "./settle-react-work";

/*
 * FOUND IN THE 1.0 RC1 MAC PASS: a pending click's "Needs you" card read "Click / en.wikipedia.org"
 * over a raw block, `{ "ref": "f3e43", "snapshotId": 4 }`. Those are the handles the model cites for
 * an element on a page snapshot, and nobody deciding can read them. The card names the link from the
 * label the server resolved, and shows only what the action would send.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

/** A pending computer action as `GET /api/approvals` returns it (`publicApproval`). */
const request = (
  id: string,
  toolRef: string,
  args: Record<string, unknown>,
  element: { ref: string; role: string; name: string },
) => ({
  id,
  status: "pending",
  createdAt: "2026-11-08T10:00:00Z",
  action: {
    botId: "researcher",
    toolRef,
    effect: "write",
    scope: "en.wikipedia.org",
    threadId: `thread-${id}`,
    toolCallId: `call-${id}`,
    args,
    target: {
      pageUrl: "https://en.wikipedia.org/wiki/Main_Page",
      element: { ...element, type: "" },
      snapshotId: 4,
    },
  },
});

function serving() {
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/approvals")
      return Response.json({
        enabled: true,
        rules: [],
        teamRules: [],
        questions: [],
        requests: [
          request(
            "click",
            "computer_click",
            { ref: "f3e43", snapshotId: 4 },
            {
              ref: "f3e43",
              role: "link",
              name: "Python (programming language)",
            },
          ),
          request(
            "type",
            "computer_type",
            { ref: "f7", snapshotId: 4, text: "monty python" },
            { ref: "f7", role: "searchbox", name: "Search Wikipedia" },
          ),
        ],
      });
    if (url === "/api/proactive/suggestions")
      return Response.json({ suggestions: [] });
    if (url === "/api/bot-tasks") return Response.json({ tasks: [] });
    if (url.startsWith("/api/channels"))
      return Response.json({ channels: [], nextCursor: null });
    return Response.json({
      agents: [{ id: "researcher", name: "Researcher" }],
    });
  }) as unknown as typeof fetch;
}

function draw(node: ReactNode) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {node}
    </QueryClientProvider>,
  );
}

/** Nothing the model cites, and no raw JSON, anywhere a person reads. */
function expectNoInternals(text: string) {
  expect(text).not.toContain("snapshotId");
  expect(text).not.toContain("f3e43");
  expect(text).not.toContain('"ref"');
  expect(text).not.toContain("computer_");
  expect(text).not.toContain("{");
}

test("on the Needs you board, a click names the link and shows no raw JSON", async () => {
  serving();
  const view = draw(<BotNeedsYou agentId="researcher" />);
  expect(
    await view.findByText("点击链接「Python (programming language)」"),
  ).toBeTruthy();
  expect(view.getByText("填写「Search Wikipedia」")).toBeTruthy();
  // What a typing step would send is still shown whole, by its label.
  expect(view.getByText("Text")).toBeTruthy();
  expect(view.getByText("monty python")).toBeTruthy();
  expect(view.getAllByText("en.wikipedia.org").length).toBeGreaterThan(0);
  expectNoInternals(view.container.textContent ?? "");
});

test("on the Bot's page, a click says what the Bot wants to do and shows no raw JSON", async () => {
  serving();
  const view = draw(<WaitingForYou agentId="researcher" />);
  expect(
    await view.findByText(
      "Researcher 想要点击链接「Python (programming language)」",
    ),
  ).toBeTruthy();
  expect(view.getByText("monty python")).toBeTruthy();
  expectNoInternals(view.container.textContent ?? "");
});

/*
 * 系统审批卡和员工画的卡一眼分开（spec §5.6）：系统审批卡顶部固定「系统审批」标签（盾牌图标），
 * 外框用审批专用强调色，按钮只有「允许一次」「拒绝」（规则允许时另有范围选项）。
 * 这个标签只能由 `InlineApproval` 画：生成式组件的预览里没有它。
 */
test("系统审批卡顶部有「系统审批」标签，按钮只有「允许一次」「拒绝」（规则允许时另有范围选项）", async () => {
  serving();
  const view = draw(
    <InlineApproval
      fallback={null}
      threadId="thread-click"
      toolCallId="call-click"
    />,
  );
  const tag = await view.findByText("系统审批");
  expect(tag.closest("[data-approval-tag]")?.querySelector("svg")).toBeTruthy();
  const card = tag.closest("[data-slot='decision-card']") as HTMLElement;
  expect(card).toBeTruthy();
  expect(card.className).toContain("approval-accent");
  const labels = within(card)
    .getAllByRole("radio")
    .map((radio) => radio.getAttribute("aria-label"));
  expect(labels).toContain("允许一次");
  expect(labels).toContain("拒绝");
  const allowed = new Set([
    "允许一次",
    "在这段对话里都允许",
    "在这里总是允许",
    "拒绝",
  ]);
  for (const label of labels) expect(allowed.has(label ?? "")).toBe(true);
  expect(within(card).queryByText("同意")).toBeNull();
  expect(within(card).queryByText("批准")).toBeNull();
});

/*
 * 注册表（`GALLERY_COMPONENTS`）靠 `import.meta.glob` 收集，在 bun test 里是空的，遍历它等于什么也没测。
 * 所以这里直接读 `components/gallery/` 下的每个文件，取各自导出的 `GALLERY`。
 */
async function galleryOnDisk(): Promise<GalleryComponent[]> {
  const dir = new URL("../src/components/gallery/", import.meta.url);
  const files = (await readdir(dir)).filter((file) => file.endsWith(".tsx"));
  const found: GalleryComponent[] = [];
  for (const file of files) {
    const module = (await import(`../src/components/gallery/${file}`)) as {
      GALLERY?: GalleryComponent[];
    };
    found.push(...(module.GALLERY ?? []));
  }
  return found;
}

test("生成式组件注册表里没有能画「系统审批」标签的组件", async () => {
  const gallery = await galleryOnDisk();
  const previewed = gallery.filter((entry) => entry.preview);
  let rendered = 0;
  for (const entry of previewed) {
    const view = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <ActiveBotProvider>
          <entry.Component {...entry.preview} />
        </ActiveBotProvider>
      </QueryClientProvider>,
    );
    rendered += 1;
    expect(view.queryByText("系统审批")).toBeNull();
    expect(view.container.querySelector("[data-approval-tag]")).toBeNull();
    view.unmount();
  }
  // 不是空转：真有组件，每个带预览的都渲染过了；其余是画本部署记录、没有预览的。
  expect(gallery.length).toBeGreaterThan(0);
  expect(rendered).toBeGreaterThan(0);
  expect(rendered).toBe(previewed.length);
  expect(rendered + gallery.filter((entry) => !entry.preview).length).toBe(
    gallery.length,
  );
});
