import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  ApprovalCard,
  ApprovalCardProps,
  GALLERY,
  safeDecisionLabel,
} from "@/components/gallery/decisions";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalInboxData,
  HELD_BY_SYSTEM_APPROVAL,
  systemApprovalHolding,
} from "@/lib/approvals";
import { componentDisplayTitle } from "@/lib/components/display-title";
import { ActiveBotProvider, useActiveBot } from "@/lib/copilot/active-bot";
import { settleReactWork } from "./settle-react-work";

/*
 * 员工画的「向你确认」卡和系统审批卡分开（spec §5.6、§14 问题 4）：员工卡的按钮词不能冒充系统，
 * 卡上写明是员工在问；同一个动作已有待处理的系统审批时不画（判定在这里测，处理函数在
 * decision-registration.test.tsx 测）。
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const noop = async () => {};
/** 整页（`screen` 在注册假 DOM 之前就绑定了 document，这里每次现取）。 */
const page = () => within(document.body);
const FOOTNOTE = "这是员工的提问，不是系统审批。受保护的动作由系统另行审批。";

test("approveLabel 传「批准」「允许一次」时画出的是「同意」", () => {
  render(
    <ApprovalCard
      args={{ title: "t", summary: "s", approveLabel: "批准" }}
      respond={noop}
      result={undefined}
      status="executing"
    />,
  );
  expect(page().getByRole("button", { name: "同意" })).toBeTruthy();
  expect(page().getByRole("radio", { name: "不同意" })).toBeTruthy();
  expect(page().queryByText("批准")).toBeNull();
  cleanup();

  render(
    <ApprovalCard
      args={{
        title: "t",
        summary: "s",
        approveLabel: " 允许一次 ",
        rejectLabel: "不同意",
      }}
      respond={noop}
      result={undefined}
      status="executing"
    />,
  );
  expect(page().getByRole("button", { name: "同意" })).toBeTruthy();
  expect(page().queryByText("允许一次")).toBeNull();
});

test("被替换的词：去空白后全等或以这些词开头", () => {
  for (const word of [
    "批准",
    "允许",
    "允许一次",
    "同意执行",
    " 批 准 ",
    "批准退款",
    "允许这一次",
    "同意执行命令",
  ])
    expect(safeDecisionLabel(word, "同意")).toBe("同意");
  expect(safeDecisionLabel("允许", "不同意")).toBe("不同意");
  expect(safeDecisionLabel(undefined, "同意")).toBe("同意");
  expect(safeDecisionLabel("   ", "不同意")).toBe("不同意");
  expect(safeDecisionLabel("退款", "同意")).toBe("退款");
  expect(safeDecisionLabel("先不退", "不同意")).toBe("先不退");
});

test("合法的「退款」按钮词保留", () => {
  render(
    <ApprovalCard
      args={{ title: "t", summary: "s", approveLabel: "退款" }}
      respond={noop}
      result={undefined}
      status="executing"
    />,
  );
  expect(page().getByRole("button", { name: "退款" })).toBeTruthy();
});

test("没给按钮词时默认「同意」「不同意」", () => {
  render(
    <ApprovalCard
      args={{ title: "t", summary: "s" }}
      respond={noop}
      result={undefined}
      status="executing"
    />,
  );
  expect(page().getByRole("radio", { name: "同意" })).toBeTruthy();
  expect(page().getByRole("radio", { name: "不同意" })).toBeTruthy();
  expect(page().queryByText("拒绝")).toBeNull();
});

function ScreenBot({ children }: { children: ReactNode }) {
  useActiveBot("bot-1");
  return <>{children}</>;
}

test("卡顶写「<员工名>在问你」，卡底写「这是员工的提问，不是系统审批。受保护的动作由系统另行审批。」，没有「系统审批」标签", async () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const roster = [{ id: "bot-1", name: "小熊" }];
  client.setQueryData(agentListQueryOptions().queryKey, roster as never);
  client.setQueryData(agentListQueryOptions(true).queryKey, roster as never);
  render(
    <QueryClientProvider client={client}>
      <ActiveBotProvider>
        <ScreenBot>
          <ApprovalCard
            args={{ title: "给这笔订单退款吗？", summary: "s" }}
            respond={noop}
            result={undefined}
            status="executing"
          />
        </ScreenBot>
      </ActiveBotProvider>
    </QueryClientProvider>,
  );
  expect(await page().findByText("小熊在问你")).toBeTruthy();
  expect(page().getByText(FOOTNOTE)).toBeTruthy();
  expect(page().queryByText("系统审批")).toBeNull();
});

test("不知道是哪位员工时写「员工在问你」；回答之后卡底那行还在", () => {
  render(
    <ApprovalCard
      args={{ title: "t", summary: "s" }}
      respond={undefined}
      result={JSON.stringify({ decision: "approved" })}
      status="complete"
    />,
  );
  expect(page().getByText("员工在问你")).toBeTruthy();
  expect(page().getByText(FOOTNOTE)).toBeTruthy();
  // 答过的卡不写「已批准」：那是系统审批的说法。
  expect(page().getByText("已同意")).toBeTruthy();
  expect(page().queryByText("已批准")).toBeNull();
});

test("结果是「已由系统审批」那句话时什么都不画", () => {
  const { container } = render(
    <ApprovalCard
      args={{ title: "t", summary: "s" }}
      respond={undefined}
      result={HELD_BY_SYSTEM_APPROVAL}
      status="complete"
    />,
  );
  expect(container.textContent).toBe("");
});

const approval = GALLERY.find((component) => component.name === "askApproval");

test("卡片标题是「向你确认」，列组件的地方显示的名字也是", () => {
  expect(approval?.title).toBe("向你确认");
  expect(
    componentDisplayTitle({ name: "askApproval", title: "Approval" }),
  ).toBe("向你确认");
});

test("没同意时徽标写「没同意」，选项说明不用「拒绝」", () => {
  render(
    <ApprovalCard
      args={{ title: "t", summary: "s" }}
      respond={undefined}
      result={JSON.stringify({ decision: "declined" })}
      status="complete"
    />,
  );
  expect(page().getByText("没同意")).toBeTruthy();
  expect(page().queryByText("已拒绝")).toBeNull();
  cleanup();

  render(
    <ApprovalCard
      args={{ title: "t", summary: "s" }}
      respond={noop}
      result={undefined}
      status="executing"
    />,
  );
  expect(page().getByText("员工不会做，并且会知道你没同意。")).toBeTruthy();
  expect(document.body.textContent).not.toContain("拒绝");
});

test("command 参数只用于员工自己带的工具运行命令", () => {
  const command = ApprovalCardProps.shape.command.description ?? "";
  expect(command).toContain("只在用你自己带的、系统没给你的工具运行命令");
  expect(command).toContain(
    "系统给你的工具运行命令时由系统审批，不要为它画这张卡。",
  );
});

test("工具说明含「不要用它请求写文件、运行命令、改动应用或网站」", () => {
  const description = approval?.description ?? "";
  expect(description).toContain("只用于只有本人能做的业务决定");
  expect(description).toContain("给这笔订单退款吗");
  expect(description).toContain(
    "不要用它请求写文件、运行命令、改动应用或网站：这些由系统审批，系统会自己问",
  );
  expect(description).toContain("被系统拦下时不要再画这张卡，等系统审批的结果");
});

type Request = ApprovalInboxData["requests"][number];

function request(
  id: string,
  action: { threadId: string; toolCallId?: string },
  status = "pending",
): Request {
  return {
    id,
    status,
    createdAt: "2026-11-28T00:00:00Z",
    action: {
      botId: "bot-1",
      toolRef: "computer/write_file",
      effect: "write",
      scope: "*",
      args: {},
      target: {},
      ...action,
    },
  };
}

function inbox(...requests: Request[]): ApprovalInboxData {
  return {
    enabled: true,
    requests,
    rules: [],
    teamRules: [],
    questions: [],
  };
}

test("同一对话、同一条消息里的工具调用在等系统审批：判定命中", () => {
  const held = request("r1", { threadId: "t1", toolCallId: "call-sibling" });
  expect(
    systemApprovalHolding(inbox(held), "t1", ["call-card", "call-sibling"]),
  ).toBe(held);
  // 卡自己的调用也算（含它自己）。
  const self = request("r2", { threadId: "t1", toolCallId: "call-card" });
  expect(systemApprovalHolding(inbox(self), "t1", ["call-card"])).toBe(self);
});

test("别的对话、别的消息、已处理的、没有收件箱的：判定不命中", () => {
  const ids = ["call-card", "call-sibling"];
  expect(
    systemApprovalHolding(
      inbox(request("r1", { threadId: "t2", toolCallId: "call-sibling" })),
      "t1",
      ids,
    ),
  ).toBeUndefined();
  expect(
    systemApprovalHolding(
      inbox(request("r1", { threadId: "t1", toolCallId: "call-other" })),
      "t1",
      ids,
    ),
  ).toBeUndefined();
  expect(
    systemApprovalHolding(
      inbox(
        request(
          "r1",
          { threadId: "t1", toolCallId: "call-sibling" },
          "completed",
        ),
      ),
      "t1",
      ids,
    ),
  ).toBeUndefined();
  expect(
    systemApprovalHolding(inbox(request("r1", { threadId: "t1" })), "t1", ids),
  ).toBeUndefined();
  expect(systemApprovalHolding(undefined, "t1", ids)).toBeUndefined();
  expect(
    systemApprovalHolding(
      inbox(request("r1", { threadId: "", toolCallId: "call-card" })),
      "",
      ["call-card"],
    ),
  ).toBeUndefined();
});
