import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type ChatDeliveryEvent,
  readDeliveryEvent,
} from "@/lib/tasks/delivery-chat";
import {
  DeliveryEvidence,
  EvidenceLine,
} from "@/routes/_authed/_app/tasks.$taskId";
import { setSkin } from "@/skins/store";
import { DeliveryChatCard } from "@/skins/xiongbao/delivery-chat";
import { settleReactWork } from "./settle-react-work";

/**
 * 交付卡上「工作区文件」那一行的下载按钮：对话里的交付卡和任务页都走普通链接（服务器回附件），
 * 地址按这张卡的范围（`task=`）生成。交付事件没带员工 id（旧事件）就不出按钮，不猜是哪位员工。
 */
let registeredHere = false;
const originalFetch = globalThis.fetch;

beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  setSkin("xiongbao");
});

afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const TASK = "t1";
const ME = { id: "user-me", email: "me@example.test", name: "我" };

/** `machine`：员工的文件在哪里，服务器怎么答（`GET /api/computers/:botId/local-tools`）；不给就是答不上。 */
function serve(machine?: "workspace" | "device") {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      });
    if (path === "/api/me") return json({ user: ME });
    if (path.startsWith(`/api/tasks/${TASK}`)) return json({}, 404);
    if (path === "/api/settings/preferences") return json({ preferences: {} });
    if (path === "/api/computers/bot-1/local-tools")
      return machine ? json({ allowed: false, machine }) : json({}, 500);
    return json({});
  }) as typeof fetch;
}

let queryClient: QueryClient;
/** 等到「员工的文件在哪里」那一句有了回答（答不上也算），并且页面照它画过了。 */
const answered = async () => {
  await waitFor(
    () =>
      expect(
        queryClient.getQueryState(["computers", "local-tools", "bot-1"])
          ?.status,
      ).toMatch(/success|error/),
    { timeout: 10_000 },
  );
  // react-query 用 setTimeout(0) 通知页面，排在它后面的这一个轮到时，页面已经知道了。
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};

function withQueries(node: ReactNode) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
  );
}

const delivered = (
  files: string[],
  extra: Record<string, unknown> = {},
  over: { agentId?: string } = {},
): ChatDeliveryEvent => ({
  kind: "delivered",
  taskId: TASK,
  deliverable: { kind: "deliverable", workspaceFiles: files, ...extra },
  ...over,
});

const draw = (event: ChatDeliveryEvent) => {
  serve();
  return withQueries(<DeliveryChatCard agentName="小周" event={event} />);
};

test("workspace_file row downloads through its card; no agentId, no button; unverified says 未核实", () => {
  let view = draw(delivered(["reports/a.xlsx"], {}, { agentId: "bot-1" }));
  expect(view.getByRole("link", { name: "下载" }).getAttribute("href")).toBe(
    "/api/computers/bot-1/files/download?path=reports%2Fa.xlsx&task=t1",
  );
  cleanup();

  view = draw(delivered(["reports/a.xlsx"]));
  expect(view.getByText("reports/a.xlsx")).toBeDefined();
  expect(view.queryByRole("link", { name: "下载" })).toBeNull();
  cleanup();

  view = draw(
    delivered(
      ["reports/a.xlsx", "b.md"],
      { unverifiedFiles: ["b.md"] },
      { agentId: "bot-1" },
    ),
  );
  expect(view.getByText("b.md（未核实）")).toBeDefined();
  expect(view.getByText("reports/a.xlsx")).toBeDefined();
  expect(view.getAllByRole("link", { name: "下载" }).length).toBe(2);
});

test("file names with spaces, Chinese, # ? % stay one path in the address", () => {
  const names = [
    "my report.xlsx",
    "报告/对比.xlsx",
    "a#b.md",
    "q?.md",
    "100%.md",
  ];
  const view = draw(delivered(names, {}, { agentId: "bot 1" }));
  const hrefs = view
    .getAllByRole("link", { name: "下载" })
    .map((link) => link.getAttribute("href"));
  expect(hrefs).toEqual([
    "/api/computers/bot%201/files/download?path=my%20report.xlsx&task=t1",
    "/api/computers/bot%201/files/download?path=%E6%8A%A5%E5%91%8A%2F%E5%AF%B9%E6%AF%94.xlsx&task=t1",
    "/api/computers/bot%201/files/download?path=a%23b.md&task=t1",
    "/api/computers/bot%201/files/download?path=q%3F.md&task=t1",
    "/api/computers/bot%201/files/download?path=100%25.md&task=t1",
  ]);
});

test("the delivery event's agentId is read from the stream; an old event without it has none", () => {
  const read = (value: Record<string, unknown>) =>
    readDeliveryEvent("delivery.delivered", {
      taskId: TASK,
      deliverable: null,
      ...value,
    });
  expect(read({ agentId: "bot-1" })).toMatchObject({ agentId: "bot-1" });
  expect(read({})).not.toHaveProperty("agentId");
});

test("task page row uses the card's own employee; none, no button", () => {
  const row = {
    kind: "workspace_file" as const,
    path: "reports/a.xlsx",
    label: "reports/a.xlsx",
    unverified: true,
  };
  serve();
  const first = withQueries(
    <EvidenceLine agentId="bot-9" row={row} taskId="t1" />,
  );
  expect(first.getByRole("link", { name: "下载" }).getAttribute("href")).toBe(
    "/api/computers/bot-9/files/download?path=reports%2Fa.xlsx&task=t1",
  );
  expect(first.getByText("工作区文件 · 未核实")).toBeDefined();
  first.unmount();
  const second = withQueries(
    <EvidenceLine agentId={null} row={row} taskId="t1" />,
  );
  expect(second.queryByRole("link", { name: "下载" })).toBeNull();
});

test("a recomputed summary says 已核算 or 核算不一致 on both cards", () => {
  const view = draw(
    delivered(
      ["reports/按省汇总.csv", "reports/按月.csv"],
      {
        fileChecks: [
          {
            path: "reports/按省汇总.csv",
            check: "recompute",
            result: "passed",
          },
          {
            path: "reports/按月.csv",
            check: "recompute",
            result: "mismatch",
            why: "广东：金额 交的是 130.50，按来源算是 130.00（2 笔）",
          },
        ],
      },
      { agentId: "bot-1" },
    ),
  );
  expect(view.getByText("reports/按省汇总.csv（已核算）")).toBeDefined();
  expect(view.getByText("reports/按月.csv（核算不一致）")).toBeDefined();
  cleanup();

  const line = (checked: "passed" | "mismatch") =>
    withQueries(
      <EvidenceLine
        agentId="bot-9"
        row={{
          kind: "workspace_file",
          path: "reports/a.csv",
          label: "reports/a.csv",
          checked,
        }}
        taskId="t1"
      />,
    );
  expect(line("passed").getByText("工作区文件 · 已核算")).toBeDefined();
  cleanup();
  expect(line("mismatch").getByText("工作区文件 · 核算不一致")).toBeDefined();
});

/*
 * 旧交付卡打开的是别的客户的内容（商用审计第 8 条）：卡上的下载指明交付时的那一版，服务器给那一份；
 * 没记下是哪一版的旧卡写明没有留底，打得开的才说是现在的版本。对话里的卡和任务页是同一条规则。
 */
const V1 = "a".repeat(64);
const NOT_KEPT_LINE = "交付时没有留底，这是现在的版本";
const NOT_KEPT_ONLY = "交付时没有留底";
const keptRef = {
  kind: "deliverable",
  workspaceFiles: ["报价单.md", "旧.md"],
  keptFiles: [{ path: "报价单.md", sha256: V1 }],
};
const keptHref = `/api/computers/bot-1/files/download?path=${encodeURIComponent("报价单.md")}&task=t1&sha256=${V1}`;
const oldHref = `/api/computers/bot-1/files/download?path=${encodeURIComponent("旧.md")}&task=t1`;
const surfaces = {
  "the card in the chat": () =>
    withQueries(
      <DeliveryChatCard
        agentName="小周"
        event={{
          kind: "delivered",
          taskId: TASK,
          agentId: "bot-1",
          deliverable: keptRef,
        }}
      />,
    ),
  "the task page": () =>
    withQueries(
      <DeliveryEvidence agentId="bot-1" deliverable={keptRef} taskId={TASK} />,
    ),
};

for (const [name, show] of Object.entries(surfaces)) {
  test(`${name}: 下载 names the delivered version; a file with none says so`, async () => {
    serve("workspace");
    const view = show();
    expect(
      view
        .getAllByRole("link", { name: "下载" })
        .map((link) => link.getAttribute("href")),
    ).toEqual([keptHref, oldHref]);
    await answered();
    // 只有没留底的那一个写这一句。
    expect(view.getAllByText(NOT_KEPT_LINE)).toHaveLength(1);
  });

  /*
   * 员工在成员自己电脑上干活的部署（TENANT_RUNTIME=device）：网页取不回那里的文件，下载和预览都是 503。卡上只说
   * 没有留底，不说「这是现在的版本」，那等于说打得开。服务器没答上来时也不猜。
   */
  for (const machine of ["device", undefined] as const)
    test(`${name}: where the files cannot be fetched${machine ? "" : ", or that is not known"}, it only says no copy was kept`, async () => {
      serve(machine);
      const view = show();
      const saysOnlyThat = () => {
        expect(view.getAllByText(NOT_KEPT_ONLY)).toHaveLength(1);
        expect(view.queryByText(/现在的版本/)).toBeNull();
      };
      saysOnlyThat();
      await answered();
      saysOnlyThat();
    });

  test(`${name}: when that version cannot be given, it says why and offers the current one by name`, async () => {
    serve();
    const view = show();
    for (const [status, version, says] of [
      [409, "changed", "这个文件后来改过，现在的内容和当时保存的不一样。"],
      [410, "missing", "这个文件已经不在了，可能被删除或改了名。"],
    ] as const) {
      const asked: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (!String(input).includes("/files/")) return Response.json({});
        asked.push(String(input));
        return Response.json({ version }, { status });
      }) as unknown as typeof fetch;
      fireEvent.click(
        view.getAllByRole("link", { name: "下载" })[0] as Element,
      );
      await waitFor(() => expect(view.getByText(says)).toBeTruthy());
      expect(asked).toEqual([keptHref]);
    }
    expect(view.queryByRole("link", { name: "下载当前版本" })).toBeNull();
  });
}

test("a digest that is not one is not put in a link", () => {
  const view = draw({
    kind: "delivered",
    taskId: TASK,
    agentId: "bot-1",
    deliverable: {
      kind: "deliverable",
      workspaceFiles: ["旧.md"],
      keptFiles: [{ path: "旧.md", sha256: "nope" }, null, "x"],
    },
  });
  expect(view.getByRole("link", { name: "下载" }).getAttribute("href")).toBe(
    oldHref,
  );
  expect(view.getByText(NOT_KEPT_ONLY)).toBeTruthy();
});
