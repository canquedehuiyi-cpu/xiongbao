import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  type AuditEvent,
  BotCell,
  botText,
  decisionDetails,
  decisionText,
  subjectText,
  whatText,
} from "@/components/audit/audit-cells";
import { AuditPage } from "@/components/manage/audit-page";
import { GONE_BOT } from "@/lib/agents/bot-names";
import { agentKeys } from "@/lib/agents/queries";
import { seedAuditPage } from "./seed-audit-page";

/**
 * Admin → Audit as a log viewer: one window tall, the table across the whole pane and the only thing
 * that scrolls, searchable and sortable by time, each row coloured by what
 * happened.
 */
beforeAll(() => GlobalRegistrator.register());
afterEach(() => cleanup());
// The filter test leaves a menu open; let React finish closing it before `window` goes away.
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await GlobalRegistrator.unregister();
});

function event(
  id: string,
  eventType: string,
  at: string,
  payload: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    actorUserId: null,
    initiatorKind: "person",
    initiatorId: null,
    eventType,
    targetType: "computer",
    targetId: "bot-a",
    payload: { bot: "bot-a", ...payload },
    createdAt: at,
  };
}

const ROWS = [
  event("e1", "computer.action_allowed", "2026-10-27T09:00:00Z", {
    action: "computer_click",
    element: { name: "Save deal", role: "button" },
  }),
  event("e2", "computer.action_refused", "2026-10-27T10:00:00Z", {
    action: "computer_navigate",
    element: "https://evil.test",
  }),
  event("e3", "computer.action_failed", "2026-10-27T08:00:00Z", {
    action: "computer_type",
    element: { name: "Notes", role: "textbox" },
  }),
];

async function renderAudit(sections?: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  seedAuditPage(queryClient, "", { events: ROWS });
  queryClient.setQueryData(agentKeys.list(false), []);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <AuditPage>{sections}</AuditPage>,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("结果");
  return view;
}

const whats = (container: HTMLElement) =>
  [...container.querySelectorAll("tbody tr")].map(
    (row) => row.querySelector("[data-column=what] > div")?.textContent,
  );

test("the page fills the shell's panel and only the table scrolls", async () => {
  const view = await renderAudit();
  const heading = view.getByRole("heading", { name: "审计记录" });
  const page = heading.closest(".overflow-hidden");
  expect(page).not.toBeNull();
  expect(page?.className).toContain("flex-1");
  expect(page?.className).toContain("min-h-0");
  expect(heading.closest(".max-w-3xl")).toBeNull();
  const scroller = view.container.querySelector(
    "[data-slot=table-container]",
  ) as HTMLElement;
  expect(scroller.className).toContain("overflow-auto");
  expect(scroller.className).toContain("flex-1");
  expect(scroller.contains(heading)).toBe(false);
});

test("newest first, and a press on When turns it oldest first", async () => {
  const view = await renderAudit();
  expect(whats(view.container)).toEqual(["打开页面", "点击页面", "填写字段"]);
  await userEvent
    .setup({ document })
    .click(view.getByRole("button", { name: /时间/ }));
  await waitFor(() =>
    expect(whats(view.container)).toEqual(["填写字段", "点击页面", "打开页面"]),
  );
});

test("search narrows the rows already loaded, and says how many match", async () => {
  const view = await renderAudit();
  await userEvent
    .setup({ document })
    .type(view.getByRole("searchbox", { name: "搜索事件" }), "save deal");
  await waitFor(() => expect(whats(view.container)).toEqual(["点击页面"]));
  expect(view.getByText("3 条事件中的 1 条")).toBeDefined();
});

test("each row carries what happened, for its colour", async () => {
  const view = await renderAudit();
  const outcomes = [...view.container.querySelectorAll("tbody tr")].map((row) =>
    row.getAttribute("data-outcome"),
  );
  expect(outcomes).toEqual(["refused", "allowed", "did-not-happen"]);
});

test("a row about a Bot names it under Bot, not under On", () => {
  const routed = {
    ...event("e4", "channel.routed", "2026-10-27T11:00:00Z"),
    targetType: "agent",
    targetId: "general-assistant",
    payload: {
      chosen: "general-assistant",
      reason: "named by the person asking",
    },
  } as unknown as AuditEvent;
  const nameFor = (id: string) =>
    id === "general-assistant" ? "General Assistant" : id;
  expect(botText(routed, nameFor)).toBe("General Assistant");
  expect(subjectText(routed)).toBe("");
});

test("an administrator's restore of somebody another side still has out does not read as a return", () => {
  const restored = (eventType: string, payload: Record<string, unknown>) =>
    whatText({
      ...event("e6", eventType, "2026-10-27T12:00:00Z"),
      targetType: "person",
      targetId: "u1",
      payload,
    } as unknown as AuditEvent);
  expect(restored("person.access_restored", {})).toBe("恢复成员的访问权限");
  expect(restored("platform.tenant_restored", {})).toBe("恢复工作区");
  for (const type of ["person.access_restored", "platform.tenant_restored"]) {
    expect(restored(type, { stillHeldBy: "account" })).toBe(
      "解除本站的停用，熊宝账号仍停用着",
    );
    expect(restored(type, { stillHeldBy: "directory" })).toBe(
      "解除本站的停用，公司目录里仍停用着",
    );
  }
});

test("a Team Bot publication says who it reaches, and a change of audience says so", () => {
  const published = (payload: Record<string, unknown>) =>
    ({
      ...event("e5", "team_bot.published", "2026-10-27T12:00:00Z"),
      targetType: "agent",
      targetId: "release-helper",
      payload,
    }) as unknown as AuditEvent;
  const toTeam = published({
    change: "published",
    name: "Release Helper",
    audience: "team",
    people: [],
    groups: [],
  });
  expect(whatText(toTeam)).toBe("发布团队 Bot");
  expect(subjectText(toTeam)).toBe("全体成员");
  // Not "allowed": nothing asked for anything; the Bot was published.
  expect(decisionText(toTeam)).toBe("已发布，范围内的人能用");
  const toPeople = published({
    change: "audience_changed",
    name: "Release Helper",
    audience: "people",
    people: ["u1", "u2"],
    groups: ["eng", "sales"],
  });
  expect(whatText(toPeople)).toBe("更改团队 Bot 的使用范围");
  expect(subjectText(toPeople)).toBe("2 人，组：eng、sales");
  expect(
    subjectText(published({ audience: "people", people: [], groups: ["eng"] })),
  ).toBe("组：eng");
  const unpublished = {
    ...published({
      name: "Release Helper",
      audience: "team",
      owner: "u1",
      visibility: "private",
    }),
    eventType: "team_bot.unpublished",
  } as AuditEvent;
  // A public Bot is everyone's whether published or not: unpublished, teammates still use it.
  const publicUnpublished = {
    ...unpublished,
    payload: { ...unpublished.payload, visibility: "public" },
  } as AuditEvent;
  expect(decisionText(publicUnpublished)).toBe(
    "已取消发布，公开的员工大家仍能用",
  );
  expect(whatText(unpublished)).toBe("取消发布团队 Bot");
  expect(subjectText(unpublished)).toBe("");
  expect(decisionText(unpublished)).toBe("已取消发布，队友不能再用");
  // Given back by the server itself: why, and to whom it had been published, to publish it again.
  const givenBack = {
    ...unpublished,
    payload: {
      ...unpublished.payload,
      reason: "external_employee",
      audience: "people",
      people: ["u1", "u2"],
      groups: ["eng"],
    },
  } as AuditEvent;
  expect(subjectText(givenBack)).toBe("2 人，组：eng");
  expect(decisionText(givenBack)).toBe("外部员工不再公开，已交还给招它的人");
  // Unpublished, a private Bot goes back to its owner, out of the administrator's roster: the row
  // still names it, by the name it had.
  expect(botText(unpublished, () => GONE_BOT)).toBe("Release Helper");
  expect(botText(unpublished, () => "发布助手")).toBe("发布助手");
  expect(
    render(<BotCell event={unpublished} nameFor={() => GONE_BOT} />).container
      .textContent,
  ).toBe("Release Helper");
});

test("a refused sign-in says whose address, from where, and why", () => {
  const refused = (payload: Record<string, unknown>) =>
    ({
      ...event("r1", "session.refused", "2027-01-01T09:00:00Z"),
      actorUserId: null,
      targetType: "person",
      targetId: null,
      payload: { provider: "password", ...payload },
    }) as unknown as AuditEvent;
  const guessed = refused({
    email: "wang@example.test",
    address: "203.0.113.9",
    refusal: "wrong_password",
    reason: "wrong password, or nobody here has this address",
  });
  expect(subjectText(guessed)).toBe("wang@example.test · 来自 203.0.113.9");
  expect(decisionDetails(guessed, false)).toEqual([
    "登录信息不对，或者没有这个账号。",
  ]);

  // Behind a proxy nobody named, the address is the proxy's: nobody should go looking for a person at it.
  const proxied = refused({
    email: "wang@example.test",
    address: "172.18.0.1",
    addressIsProxy: true,
    refusal: "too_many_tries",
  });
  expect(subjectText(proxied)).toBe(
    "wang@example.test · 经 172.18.0.1 转来，看不到真实地址",
  );
  expect(decisionDetails(proxied, false)).toEqual([
    "连续输错太多次，要过一会儿才能再试。",
  ]);

  const rest = refused({ refusal: "more_not_listed" });
  expect(subjectText(rest)).toBe("");
  expect(decisionDetails(rest, false)).toEqual([
    "这一小时里被拒绝的登录太多，后面的不再逐条记录。",
  ]);
  // A refusal this page has no sentence for, as the rows before this have, reads as it did.
  expect(decisionDetails(refused({ refusal: "toString" }), false)).toEqual([]);
});

test("the Outcome button narrows the rows to the outcomes ticked", async () => {
  const view = await renderAudit();
  const user = userEvent.setup({ document });
  await user.click(view.getByRole("button", { name: /状态/ }));
  await user.click(
    await view.findByRole("menuitemcheckbox", { name: /已拦截/ }),
  );
  await waitFor(() => expect(whats(view.container)).toEqual(["打开页面"]));
  expect(view.getByText("3 条事件中的 1 条")).toBeTruthy();
});

test("recording history shares a page scroller with the bounded audit log", async () => {
  const view = await renderAudit(
    <section aria-label="Recorded commands">
      {Array.from({ length: 100 }, (_, i) => `Command ${i}`).map((command) => (
        <p key={command}>{command}</p>
      ))}
    </section>,
  );
  const recording = view.getByRole("region", { name: "Recorded commands" });
  const pageScroller = recording.closest(".overflow-y-auto");
  expect(pageScroller).not.toBeNull();
  const tableScroller = view.container.querySelector(
    "[data-slot=table-container]",
  );
  expect(pageScroller?.contains(tableScroller)).toBe(true);
  expect(tableScroller?.contains(recording)).toBe(false);
  expect(recording.textContent).toContain("Command 99");
});
