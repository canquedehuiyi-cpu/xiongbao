import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, within } from "@testing-library/react";
import { TURN_TIME_LIMIT_MINUTES } from "@xiongbao/shared/turn-notices";
import {
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
} from "@xiongbao/shared/voided-work";
import type { ReactNode } from "react";
import { InlineApproval } from "@/components/approvals/inline-approval";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { APPROVED_RUNNING_MS } from "@/lib/approvals";
import { ConversationWorkingContext } from "@/lib/channels/conversation-working";
import {
  blockedRound,
  type ChatDeliveryEvent,
  lastSucceededStep,
  markLine,
} from "@/lib/tasks/delivery-chat";
import { DeliveryChatCard } from "@/skins/xiongbao/delivery-chat";
import { settleReactWork } from "./settle-react-work";

/*
 * 会话里的状态词（spec §5.7.5，T06）：「已提交，待验收」「本轮结束，任务受阻」（含最后成功的一步）、
 * 「已批准，正在执行」。只读已有的事件：卡片接口、卡片流水（`GET /api/tasks/:id/events`）和审批收件箱，
 * 不改事件、不加服务端字段。只换掉 fetch。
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
});

afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const ME = { id: "user-me", email: "me@example.test", name: "我" };
const TASK = "22222222-2222-4222-8222-222222222222";
const RUN = "run-7";

const card = (over: Record<string, unknown> = {}) => ({
  id: TASK,
  tenantId: ME.id,
  title: "整理本周发票",
  executorAgentId: "agent-zhou",
  source: "chat",
  status: "running",
  tracked: true,
  stage: "accepted",
  acceptedAt: "2026-11-30T01:40:00.000Z",
  dueAt: "2026-11-30T03:30:00.000Z",
  originalDueAt: "2026-11-30T03:30:00.000Z",
  dueReported: true,
  criteria: "每张发票一行，金额对得上。",
  overdueAt: null,
  lastError: null,
  nudges: 0,
  returns: 0,
  deliverableRef: null,
  createdAt: "2026-11-30T01:38:00.000Z",
  updatedAt: "2026-11-30T01:40:00.000Z",
  ...over,
});

type Flow = {
  id: string;
  kind: string;
  actor: string;
  createdAt: string;
  detail: Record<string, unknown>;
};
let flowId = 0;
const flow = (
  kind: string,
  createdAt: string,
  detail: Record<string, unknown> = {},
): Flow => ({
  id: `flow-${++flowId}`,
  actor: kind === "run_failed" ? "system" : "agent:agent-zhou",
  kind,
  createdAt,
  detail,
});

/**
 * 失败交接的正文，和服务器拼的一样（`server/src/tasks/failure-handoff.ts` 的 `renderFailureHandoff`）：
 * 每次工具调用一行「序号. 工具名（参数摘要）：成功 / 没成」。
 */
const handoffText = (steps: readonly string[]) =>
  [
    "【失败交接】上一轮没做完就停了，下面是它停下时的样子。",
    "停在哪：被停下了：步数到顶",
    "做到哪：（卡上没有进度记录）",
    ...(steps.length
      ? [`最后 ${steps.length} 次工具调用：`, ...steps]
      : ["最后几次工具调用：没有"]),
    "留下的文件：invoices.csv",
    "下一步：先看上面的进度和文件，从断点接着做，别从头再来",
  ].join("\n");

const STEPS = [
  '1. computer_read_file（{"path":"inbox/11 月.pdf"}）：成功',
  '2. computer_write_file（{"path":"invoices.csv","content":"a,b"}）：成功',
  "3. computer_run_command（python check.py）：没成",
];

const failedRound = (steps: readonly string[] = STEPS): Flow[] => [
  flow("accepted", "2026-11-30T01:40:00.000Z", {
    dueAt: "2026-11-30T03:30:00.000Z",
  }),
  flow("run_failed", "2026-11-30T02:10:00.000Z", {
    runId: RUN,
    error: "stopped after 300s",
  }),
  flow("failure_handoff", "2026-11-30T02:10:00.000Z", {
    runId: RUN,
    stoppedAt: "被停下了：步数到顶",
    text: handoffText(steps),
  }),
];

function serve(routes: {
  card?: Record<string, unknown>;
  events?: Flow[];
  approvals?: unknown[];
}) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    if (path === "/api/me") return json({ user: ME });
    if (path === `/api/tasks/${TASK}`) return json({ task: routes.card });
    if (path === `/api/tasks/${TASK}/events`)
      return json({ events: routes.events ?? [] });
    if (path === "/api/approvals")
      return json({
        enabled: true,
        rules: [],
        teamRules: [],
        questions: [],
        requests: routes.approvals ?? [],
      });
    return json({});
  }) as typeof fetch;
}

function withQueries(node: ReactNode) {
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

const accepted: ChatDeliveryEvent = {
  kind: "accepted",
  taskId: TASK,
  dueAt: "2026-11-30T03:30:00.000Z",
  criteria: "每张发票一行，金额对得上。",
};
const delivered: ChatDeliveryEvent = {
  kind: "delivered",
  taskId: TASK,
  deliverable: { kind: "deliverable", notes: ["发票都在表里了"] },
};

/**
 * 卡片接口和流水都读到了：在员工手上的卡出现「改预计时间」（要卡片状态，也要流水对上「接下」那一行），
 * 已交的卡出现「已提交，待验收」。
 */
async function loaded(receipt: HTMLElement, handedIn: boolean) {
  if (handedIn) await within(receipt).findByText("已提交，待验收");
  else await within(receipt).findByRole("button", { name: "改预计时间" });
}

describe("已提交，待验收", () => {
  test("交付已提交时卡片写「已提交，待验收」", async () => {
    serve({
      card: card({ status: "awaiting_review", stage: "delivered" }),
      events: [
        flow("delivered", "2026-11-30T02:20:00.000Z", {
          deliverable: { kind: "deliverable", notes: ["发票都在表里了"] },
        }),
      ],
    });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={delivered} />,
    );
    const handIn = await view.findByRole("group", { name: "交付卡" });
    await within(handIn).findByRole("button", { name: "验收" });
    expect(within(handIn).getByText("已提交，待验收")).toBeDefined();
    // Task 33 的滚动锚点照旧在。
    expect(handIn.getAttribute("data-delivery-task")).toBe(TASK);
  });

  test("接活回执在成果交了以后也写「已提交，待验收」", async () => {
    serve({
      card: card({ status: "awaiting_review", stage: "delivered" }),
      events: [failedRound()[0] as Flow],
    });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    expect(await within(receipt).findByText("已提交，待验收")).toBeDefined();
  });

  test("群里别人看到的那一行也说已提交、待谁验收", () => {
    expect(
      markLine(
        {
          kind: "delivered",
          taskId: TASK,
          at: "2026-11-30T02:20:00.000Z",
          agentId: "agent-zhou",
        },
        "小周",
        "同事",
        (at) => at,
      ),
    ).toBe("小周已提交，待同事验收");
  });
});

describe("本轮结束，任务受阻", () => {
  test("运行结束且任务受阻时写「本轮结束，任务受阻」并列出最后成功的一步", async () => {
    serve({ card: card(), events: failedRound() });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    expect(
      await within(receipt).findByText("本轮结束，任务受阻"),
    ).toBeDefined();
    expect(receipt.hasAttribute("data-delivery-blocked")).toBe(true);
    // 最后一次「成功」的那一步，用对话里工具行同样的说法，不写工具的英文名。
    expect(
      within(receipt).getByText("最后成功的一步：保存了文件 invoices.csv"),
    ).toBeDefined();
    expect(receipt.textContent).not.toContain("computer_");
  });

  test("交接里一步都没成时只写受阻，不编最后一步", async () => {
    serve({
      card: card(),
      events: failedRound(["1. computer_run_command（ls）：没成"]),
    });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    await within(receipt).findByText("本轮结束，任务受阻");
    expect(receipt.textContent).not.toContain("最后成功的一步");
  });

  test("下一轮已经接着做、交了、或卡不在员工手上时不写受阻", async () => {
    const cases: [string, Record<string, unknown>, Flow[]][] = [
      [
        "下一轮带着交接开工了",
        card(),
        [
          ...failedRound(),
          flow("failure_handoff_carried", "2026-11-30T02:12:00.000Z", {
            handoffId: "flow-x",
          }),
        ],
      ],
      [
        "又跑完了一轮",
        card(),
        [
          ...failedRound(),
          flow("run_ended", "2026-11-30T02:30:00.000Z", { runId: "run-8" }),
        ],
      ],
      ["在等你处理", card({ status: "needs_action" }), failedRound()],
      ["已经交了", card({ status: "awaiting_review" }), failedRound()],
    ];
    for (const [, current, events] of cases) {
      serve({ card: current, events });
      const view = withQueries(
        <DeliveryChatCard agentName="小周" event={accepted} />,
      );
      const receipt = await view.findByRole("group", { name: "接活回执" });
      // 先等卡片和流水都读到了（只有两样都到了才会出现的东西），再断言没有受阻行，免得空过。
      await loaded(receipt, current.status === "awaiting_review");
      expect(receipt.textContent).not.toContain("任务受阻");
      expect(receipt.hasAttribute("data-delivery-blocked")).toBe(false);
      cleanup();
    }
  });

  test("受阻时卡头就说受阻，用提醒色，不再是绿色的「已接下」", async () => {
    serve({ card: card(), events: failedRound() });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    const head = await within(receipt).findByText("本轮结束，任务受阻");
    expect(head.className).toContain("text-(--wb-amber-fg)");
    expect(head.className).not.toContain("text-(--wb-green-fg)");
    expect(within(receipt).queryByText("已接下")).toBeNull();
    // 这句只在卡头说一次。
    expect(within(receipt).getAllByText("本轮结束，任务受阻")).toHaveLength(1);
  });

  test("账号停用时停下的不说受阻：卡头写「已停下」，下面写明原因和怎么办", async () => {
    const cut = flow("run_failed", "2026-11-30T02:20:00.000Z", {
      reason: "account_cut",
      error: VOIDED_REASON,
      round: RUN,
    });
    // 停用前那一轮的失败交接还在流水里：最后成功的一步是那一轮的，不算在这里。
    const events = [...failedRound(), cut];
    expect(blockedRound(events)).toEqual({ lastStep: null, voided: true });
    // 停用以前就说完了、停用时还在收尾的一轮记成说完了，卡一样停着，不能又显示「已接下」。
    expect(
      blockedRound([
        ...events,
        flow("progress", "2026-11-30T02:20:01.000Z", { runId: RUN }),
        flow("run_ended", "2026-11-30T02:20:01.000Z", {
          runId: RUN,
          reason: "account_cut",
        }),
      ]),
    ).toEqual({ lastStep: null, voided: true });
    expect(
      blockedRound([
        ...events,
        flow("run_ended", "2026-11-30T02:21:00.000Z", { runId: "run-9" }),
      ]),
    ).toBeNull();
    serve({ card: card({ lastError: VOIDED_REASON }), events });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    const head = await within(receipt).findByText("已停下");
    expect(head.className).toContain("text-(--wb-amber-fg)");
    expect(within(receipt).getByText(VOIDED_REASON)).toBeDefined();
    expect(receipt.textContent).not.toContain("任务受阻");
    expect(receipt.textContent).not.toContain("最后成功的一步");
    cleanup();

    // 重新交代以后又动了：照旧是「已接下」。
    serve({
      card: card(),
      events: [...events, flow("nudged", "2026-11-30T02:30:00.000Z")],
    });
    const again = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const later = await again.findByRole("group", { name: "接活回执" });
    await loaded(later, false);
    expect(within(later).getByText("已接下")).toBeDefined();
    expect(later.textContent).not.toContain(VOIDED_REASON);
  });

  test("停下的原因照卡上写的念：动作已经做了的、只断开熊宝账号的，都不叫人整件重新交代", async () => {
    for (const why of [
      VOIDED_ACTION_REASONS.done,
      "熊宝账号停用或注销了，先不催员工接着做。",
    ]) {
      serve({
        card: card({ lastError: why }),
        events: [
          flow("run_failed", "2026-11-30T02:20:00.000Z", {
            reason: "account_cut",
            error: why,
          }),
        ],
      });
      const view = withQueries(
        <DeliveryChatCard agentName="小周" event={accepted} />,
      );
      const receipt = await view.findByRole("group", { name: "接活回执" });
      await within(receipt).findByText("已停下");
      expect(within(receipt).getByText(why)).toBeDefined();
      expect(receipt.textContent).not.toContain(VOIDED_REASON);
      cleanup();
    }
  });

  /** 请员工做事的同事断开熊宝时，服务器在卡上和经过里记的（`server/src/tasks/account-cut.ts`）。 */
  const stopsHere = "这件活先停在这里，不催员工接着做。";
  const begun = flow("accepted", "2026-11-30T01:40:00.000Z");
  const cut = (detail: Record<string, unknown> = {}) =>
    flow("run_failed", "2026-11-30T02:10:00.000Z", {
      reason: "account_cut",
      error: stopsHere,
      ...detail,
    });

  test("断开熊宝时停下的卡：写「已停下」和原因，不说任务受阻", async () => {
    serve({ card: card({ lastError: stopsHere }), events: [begun, cut()] });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    await within(receipt).findByText("已停下");
    expect(within(receipt).getByText(stopsHere)).toBeDefined();
    expect(within(receipt).queryByText("已接下")).toBeNull();
    expect(receipt.textContent).not.toContain("任务受阻");
    expect(receipt.hasAttribute("data-delivery-blocked")).toBe(false);
  });

  test("停下的卡又接着做了，卡上的原因擦掉了：不再写「已停下」", async () => {
    serve({ card: card({ lastError: null }), events: [begun, cut()] });
    const view = withQueries(
      <DeliveryChatCard agentName="小周" event={accepted} />,
    );
    const receipt = await view.findByRole("group", { name: "接活回执" });
    await loaded(receipt, false);
    expect(within(receipt).getByText("已接下")).toBeDefined();
    expect(receipt.textContent).not.toContain("已停下");
  });

  test("断开熊宝时正在做的一轮照常做完：还没停下，做完了才算停下", () => {
    const voided = { lastStep: null, voided: true } as const;
    expect(blockedRound([begun, cut()])).toEqual(voided);
    expect(blockedRound([begun, cut({ goesOn: true })])).toBeNull();
    const ended = (detail = {}) =>
      flow("run_ended", "2026-11-30T02:20:00.000Z", { runId: RUN, ...detail });
    expect(blockedRound([begun, ended({ reason: "account_cut" })])).toEqual(
      voided,
    );
    expect(blockedRound([begun, ended()])).toBeNull();
  });

  test("新一轮在跑时不画受阻，跑完仍受阻时再画出来", async () => {
    serve({ card: card(), events: failedRound() });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const draw = (working: boolean) => (
      <QueryClientProvider client={queryClient}>
        <ConversationWorkingContext.Provider value={working}>
          <DeliveryChatCard agentName="小周" event={accepted} />
        </ConversationWorkingContext.Provider>
      </QueryClientProvider>
    );
    const view = render(draw(true));
    const receipt = await view.findByRole("group", { name: "接活回执" });
    await loaded(receipt, false);
    expect(receipt.textContent).not.toContain("任务受阻");
    expect(within(receipt).getByText("已接下")).toBeDefined();
    // 这一轮跑完，流水仍停在那次失败上：受阻行回来。
    view.rerender(draw(false));
    expect(
      await within(receipt).findByText("本轮结束，任务受阻"),
    ).toBeDefined();
    expect(
      within(receipt).getByText("最后成功的一步：保存了文件 invoices.csv"),
    ).toBeDefined();
  });

  test("转录把自己的「在跑」交给画在里面的接活回执", async () => {
    serve({ card: card(), events: failedRound() });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const messages = [
      { id: "u1", role: "user", content: "把这周的发票整理成一张表" },
      { id: "a1", role: "assistant", content: "好的，我接下了。" },
      { id: "u2", role: "user", content: "接着做" },
    ] as Message[];
    const draw = (busy: boolean) => (
      <QueryClientProvider client={queryClient}>
        <ChatTranscript
          busy={busy}
          messages={messages}
          notes={[
            {
              key: "receipt",
              anchor: "a1",
              node: <DeliveryChatCard agentName="小周" event={accepted} />,
            },
          ]}
          restoring={false}
        />
      </QueryClientProvider>
    );
    const view = render(draw(true));
    const receipt = await view.findByRole("group", { name: "接活回执" });
    await loaded(receipt, false);
    expect(receipt.textContent).not.toContain("任务受阻");
    view.rerender(draw(false));
    expect(
      await within(receipt).findByText("本轮结束，任务受阻"),
    ).toBeDefined();
  });

  test("只认服务器自己判的失败：换人、被后来的一轮接替都不算受阻", () => {
    const history = failedRound();
    expect(blockedRound(history)).toEqual({
      lastStep: "保存了文件 invoices.csv",
    });
    for (const reason of ["reassigned", "superseded"]) {
      expect(
        blockedRound([
          ...history,
          flow("run_failed", "2026-11-30T02:20:00.000Z", {
            runId: "run-8",
            reason,
          }),
        ]),
      ).toBeNull();
    }
    // 提醒、逾期、你批复延期这类行不算下文，受阻照旧。
    expect(
      blockedRound([
        ...history,
        flow("overdue", "2026-11-30T03:31:00.000Z"),
        flow("notified", "2026-11-30T03:31:00.000Z", { result: "sent" }),
        flow("extension_granted", "2026-11-30T03:32:00.000Z", {
          dueAt: "2026-11-30T05:00:00.000Z",
        }),
        flow("extension_denied", "2026-11-30T03:33:00.000Z"),
      ]),
    ).toEqual({ lastStep: "保存了文件 invoices.csv" });
    // 交接和 run_failed 在同一个事务里写、时刻相同，排在 run_failed 前面也按 runId 认得出。
    expect(
      blockedRound([
        history[0] as Flow,
        history[2] as Flow,
        history[1] as Flow,
      ]),
    ).toEqual({ lastStep: "保存了文件 invoices.csv" });
    // 没有交接（服务器拼交接失败时跳过）：受阻照写，最后一步不写。
    expect(blockedRound(history.slice(0, 2))).toEqual({ lastStep: null });
  });

  test("最后成功的一步：带文件名的写出文件名，截短的参数不硬猜", () => {
    expect(
      lastSucceededStep(
        handoffText(['1. computer_read_file（{"path":"inbox/a.pdf"}）：成功']),
      ),
    ).toBe("读取了文件 inbox/a.pdf");
    expect(
      lastSucceededStep(
        handoffText([
          '1. computer_write_file（{"path":"out.csv","content":"很长很长…）：成功',
        ]),
      ),
    ).toBe("保存了文件");
    expect(lastSucceededStep(handoffText([]))).toBeNull();
    expect(lastSucceededStep("")).toBeNull();
  });
});

describe("已批准，正在执行", () => {
  const request = (status: string, decidedAt: string) => ({
    id: "req-1",
    status,
    decision: "allow_once",
    decidedVia: "web",
    decidedAt,
    createdAt: decidedAt,
    action: {
      botId: "assistant",
      toolRef: "computer_write_file",
      effect: "write",
      scope: "workspace",
      threadId: "thread-1",
      toolCallId: "call-1",
      args: { path: "notes.txt" },
      target: { pageUrl: "", filePath: "notes.txt" },
      policy: { behaviour: "ask", source: "default" },
    },
  });
  const draw = () =>
    withQueries(
      <InlineApproval
        fallback={<span data-tool-line="">保存了文件</span>}
        threadId="thread-1"
        toolCallId="call-1"
      />,
    );

  test("审批通过后到续跑结束前写「已批准，正在执行」", async () => {
    const justNow = new Date(Date.now() - 30_000).toISOString();
    for (const status of ["approved", "consumed"]) {
      serve({ approvals: [request(status, justNow)] });
      const view = draw();
      const line = await view.findByText(
        "已批准，正在执行：保存文件 notes.txt",
      );
      expect(line.closest("[data-approval-outcome]")).not.toBeNull();
      expect(view.queryByRole("button")).toBeNull();
      cleanup();
    }
  });

  test("续跑按工作轮的钟算：批准 15 分钟后还在续跑，仍写「已批准，正在执行」", async () => {
    // 原来的 10 分钟窗口会在这里提前改回「已允许一次」（审查 M1）。
    expect(APPROVED_RUNNING_MS).toBe(TURN_TIME_LIMIT_MINUTES * 60_000);
    const fifteen = new Date(Date.now() - 15 * 60_000).toISOString();
    serve({ approvals: [request("consumed", fifteen)] });
    const view = draw();
    expect(
      await view.findByText("已批准，正在执行：保存文件 notes.txt"),
    ).toBeDefined();
  });

  test("续跑结束（completed）或早已超时后改回决定本身", async () => {
    const justNow = new Date(Date.now() - 30_000).toISOString();
    const longAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    for (const [status, at] of [
      ["completed", justNow],
      ["approved", longAgo],
    ] as const) {
      serve({ approvals: [request(status, at)] });
      const view = draw();
      expect(
        await view.findByText("已允许一次：保存文件 notes.txt"),
      ).toBeDefined();
      expect(view.queryByText(/正在执行/)).toBeNull();
      cleanup();
    }
  });
});
