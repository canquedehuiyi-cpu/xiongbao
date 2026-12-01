import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  CopilotKitProvider as ChatRuntimeProvider,
  useCopilotKit as useChatRuntime,
} from "@copilotkit/react-core/v2";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { z } from "zod";
import {
  type ApprovalInboxData,
  approvalInboxOptions,
  HELD_BY_SYSTEM_APPROVAL,
} from "@/lib/approvals";
import type { GalleryComponent } from "@/lib/copilot/gallery-registry";
import {
  useDecisionTool,
  useForgetRenderOnUnmount,
} from "@/lib/copilot/gallery-tools";
import { createGrantStore } from "@/lib/copilot/grant-store";
import { settleReactWork } from "./settle-react-work";

/**
 * A decision is registered with ONE render for its whole life. The SDK's human-in-the-loop hook
 * wraps the render in a component of its own that is rebuilt whenever the tool's description
 * changes, and the description changes from the built-in words to the published ones exactly when
 * the grants load, so the card on screen was torn down then. The decision registers through
 * `useFrontendTool` itself, with the same answer-and-wait handler the SDK hook has.
 */

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

afterEach(() => {
  cleanup();
  answer = undefined;
});

afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

type Registered = {
  name: string;
  description: string;
  available: boolean;
  type?: string;
  handler: (
    args: unknown,
    context?: {
      signal?: AbortSignal;
      toolCall?: { id?: string };
      agent?: unknown;
    },
  ) => Promise<unknown>;
  render: (props: Record<string, unknown>) => React.ReactNode;
};

let answer: ((result: unknown) => Promise<void>) | undefined;

function Decision(props: { respond?: (result: unknown) => Promise<void> }) {
  answer = props.respond;
  return <p>decision</p>;
}

const spec = {
  name: "askApproval",
  title: "Approval",
  kind: "decision",
  description: "Built-in words.",
  parameters: {},
  Component: Decision,
} as unknown as GalleryComponent;

test("keeps one render while the description changes as grants load", () => {
  const registered: Registered[] = [];
  const store = createGrantStore();
  const { rerender } = renderHook(
    ({ held }: { held: Map<string, string> }) =>
      useDecisionTool(spec, store, held, (tool) => {
        registered.push(tool as Registered);
      }),
    { initialProps: { held: new Map<string, string>() } },
  );

  rerender({ held: new Map([["askApproval", "Published words."]]) });

  const first = registered[0];
  const last = registered.at(-1);
  expect(first?.description).toBe("Built-in words.");
  expect(last?.description).toBe("Published words.");
  // Never hidden by the grants of the Bot on screen: each run is offered its own Bot's (bot-offer.ts).
  expect(last).toBeDefined();
  expect((last as Registered).available).toBeUndefined();
  expect(last?.type).toBe("human-in-the-loop");
  expect(registered.every((tool) => tool.render === first?.render)).toBe(true);
});

test("the handler waits for the person's answer from the card", async () => {
  const registered: Registered[] = [];
  const store = createGrantStore();
  store.set({
    grants: { status: "known", held: new Map([["askApproval", "d"]]) },
  });
  renderHook(() =>
    useDecisionTool(spec, store, new Map([["askApproval", "d"]]), (tool) => {
      registered.push(tool as Registered);
    }),
  );
  const tool = registered.at(-1) as Registered;
  const Render = tool.render as (
    props: Record<string, unknown>,
  ) => React.ReactNode;

  const waiting = tool.handler({});
  render(<Render args={{}} status="executing" />);
  await act(async () => {
    await answer?.("approved");
  });

  expect(await waiting).toBe("approved");
});

test("the card cannot answer before the call is executing", () => {
  const registered: Registered[] = [];
  const store = createGrantStore();
  store.set({
    grants: { status: "known", held: new Map([["askApproval", "d"]]) },
  });
  renderHook(() =>
    useDecisionTool(spec, store, new Map([["askApproval", "d"]]), (tool) => {
      registered.push(tool as Registered);
    }),
  );
  const Render = (registered.at(-1) as Registered).render as (
    props: Record<string, unknown>,
  ) => React.ReactNode;

  render(<Render args={{}} status="inProgress" />);

  expect(answer).toBeUndefined();
});

/*
 * The SDK's own human-in-the-loop hook removes its renderer when it unmounts; the copy here did not,
 * so a decision kept drawing from a grant store nobody updated after the gallery tools went away.
 */
test("a decision's renderer is removed when it unmounts", () => {
  const removed: string[] = [];
  const core = {
    removeHookRenderToolCall: (name: string) => {
      removed.push(name);
    },
  };
  const view = renderHook(() => useForgetRenderOnUnmount("askApproval", core));
  expect(removed).toEqual([]);

  view.unmount();

  expect(removed).toEqual(["askApproval"]);
});

/*
 * EACH CALL ANSWERED FROM ITS OWN CARD. A decision is registered once for the whole app, and it is
 * offered to every run that holds it, on screen or not, so two can wait at once. It used to keep one
 * answer slot: the second call took it, the first never heard back, and the answer on one card went
 * to whichever call had asked last.
 */
const keyedAnswers = new Map<string, (result: unknown) => Promise<void>>();
function KeyedDecision(props: {
  toolCallId?: string;
  respond?: (result: unknown) => Promise<void>;
}) {
  if (props.toolCallId && props.respond)
    keyedAnswers.set(props.toolCallId, props.respond);
  return <p>decision {props.toolCallId}</p>;
}

test("two decisions waiting at once are each answered from their own card", async () => {
  keyedAnswers.clear();
  const registered: Registered[] = [];
  const store = createGrantStore();
  const held = new Map([["askApproval", "d"]]);
  store.set({ grants: { status: "known", held } });
  renderHook(() =>
    useDecisionTool(
      { ...spec, Component: KeyedDecision },
      store,
      held,
      (tool) => {
        registered.push(tool as Registered);
      },
    ),
  );
  const tool = registered.at(-1) as Registered;
  const Render = tool.render as (
    props: Record<string, unknown>,
  ) => React.ReactNode;

  const first = tool.handler({}, { toolCall: { id: "call-a" } });
  const second = tool.handler({}, { toolCall: { id: "call-b" } });
  render(
    <>
      <Render args={{}} status="executing" toolCallId="call-a" />
      <Render args={{}} status="executing" toolCallId="call-b" />
    </>,
  );
  const settled = (waiting: Promise<unknown>) =>
    Promise.race([
      waiting,
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 100)),
    ]);

  await act(async () => {
    await keyedAnswers.get("call-a")?.("approved");
  });
  expect(await settled(first)).toBe("approved");
  expect(await settled(second)).toBe("still waiting");

  await act(async () => {
    await keyedAnswers.get("call-b")?.("declined");
  });
  expect(await settled(second)).toBe("declined");
});

/*
 * REGISTERED IS NOT ENOUGH: IT HAS TO BE IN THE LIST A RUN IS SENT. `buildFrontendTools` leaves out
 * a tool whose `available` is false or "disabled", and the offer for each Bot is decided after it.
 */
test("a decision is in the tool list a run is sent", () => {
  let core: ReturnType<typeof useChatRuntime>["copilotkit"] | undefined;
  function Capture() {
    core = useChatRuntime().copilotkit;
    return null;
  }
  function Registers() {
    useDecisionTool(
      { ...spec, parameters: z.object({ question: z.string() }) },
      createGrantStore(),
      new Map(),
    );
    return null;
  }
  render(
    <ChatRuntimeProvider>
      <Registers />
      <Capture />
    </ChatRuntimeProvider>,
  );

  // The list a run is sent: the SDK builds it with this, privately, for every run it starts.
  const offered = (
    core as unknown as { buildFrontendTools(): { name: string }[] }
  ).buildFrontendTools();
  expect(offered.map((entry) => entry.name)).toContain("askApproval");
});

/*
 * 同一个动作已有待处理的系统审批时，员工的「向你确认」卡不画（spec §5.6、§14 问题 4）：处理函数不挂起，
 * 直接回给员工固定的那句话。「同一个动作」= 同一 threadId，且系统审批的 toolCallId 是这张卡所在助手
 * 消息里的某个工具调用（含它自己）。收件箱读的是已有的审批收件箱查询（缓存，再读一次最新的）。
 */
function pendingOn(threadId: string, toolCallId: string) {
  return {
    id: `request-${toolCallId}`,
    status: "pending",
    createdAt: "2026-11-28T00:00:00Z",
    action: {
      botId: "bot-1",
      toolRef: "computer/write_file",
      effect: "write",
      scope: "*",
      threadId,
      toolCallId,
      args: {},
      target: {},
    },
  };
}

function inboxOf(
  ...requests: ReturnType<typeof pendingOn>[]
): ApprovalInboxData {
  return { enabled: true, requests, rules: [], teamRules: [], questions: [] };
}

/** 运行时 agent：这张卡所在的那条助手消息里有哪些工具调用。 */
function ctx(threadId: string, id: string, siblings: string[]) {
  return {
    toolCall: { id },
    agent: {
      threadId,
      messages: [
        { id: "user-1", role: "user", content: "写个文件" },
        {
          id: "assistant-1",
          role: "assistant",
          toolCalls: siblings.map((sibling) => ({
            id: sibling,
            type: "function",
            function: { name: "x", arguments: "{}" },
          })),
        },
      ],
    },
  };
}

const realFetch = global.fetch;
let served: ApprovalInboxData = inboxOf();
let fetches = 0;
function serveInbox(data: ApprovalInboxData) {
  served = data;
  global.fetch = Object.assign(
    async () => {
      fetches += 1;
      return Response.json(served);
    },
    { preconnect: realFetch.preconnect },
  );
}
afterEach(() => {
  global.fetch = realFetch;
  fetches = 0;
});

function registeredWith(cached: ApprovalInboxData | undefined) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (cached) client.setQueryData(approvalInboxOptions().queryKey, cached);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const registered: Registered[] = [];
  const store = createGrantStore();
  const held = new Map([["askApproval", "d"]]);
  store.set({ grants: { status: "known", held } });
  renderHook(
    () =>
      useDecisionTool(
        { ...spec, Component: KeyedDecision },
        store,
        held,
        (tool) => {
          registered.push(tool as Registered);
        },
      ),
    { wrapper },
  );
  return registered.at(-1) as Registered;
}

const settledWithin = (waiting: Promise<unknown>) =>
  Promise.race([
    waiting,
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 100)),
  ]);

test("同一条消息里兄弟调用在等系统审批：不画卡，工具结果是固定那句话", async () => {
  const data = inboxOf(pendingOn("t1", "call-sibling"));
  serveInbox(data);
  const tool = registeredWith(data);

  expect(
    await tool.handler(
      { title: "x" },
      ctx("t1", "call-card", ["call-card", "call-sibling"]),
    ),
  ).toBe(HELD_BY_SYSTEM_APPROVAL);
});

test("缓存还没读到兄弟调用的系统审批：再读一次收件箱，读到了就不再等", async () => {
  serveInbox(inboxOf(pendingOn("t1", "call-sibling")));
  const tool = registeredWith(inboxOf());

  const waiting = tool.handler(
    { title: "x" },
    ctx("t1", "call-card", ["call-card", "call-sibling"]),
  );

  expect(await settledWithin(waiting)).toBe(HELD_BY_SYSTEM_APPROVAL);
  expect(fetches).toBe(1);
});

test("别的对话里有待处理系统审批：照常画卡并等回答", async () => {
  keyedAnswers.clear();
  const data = inboxOf(pendingOn("t2", "call-sibling"));
  serveInbox(data);
  const tool = registeredWith(data);
  const Render = tool.render as (
    props: Record<string, unknown>,
  ) => React.ReactNode;

  const waiting = tool.handler(
    { title: "x" },
    ctx("t1", "call-card", ["call-card", "call-sibling"]),
  );
  render(<Render args={{}} status="executing" toolCallId="call-card" />);

  expect(await settledWithin(waiting)).toBe("still waiting");
  await act(async () => {
    await keyedAnswers.get("call-card")?.("approved");
  });
  expect(await settledWithin(waiting)).toBe("approved");
});

test("同一对话里别的消息的调用在等系统审批：照常等回答", async () => {
  const data = inboxOf(pendingOn("t1", "call-earlier"));
  serveInbox(data);
  const tool = registeredWith(data);

  const waiting = tool.handler(
    { title: "x" },
    ctx("t1", "call-card", ["call-card", "call-sibling"]),
  );

  expect(await settledWithin(waiting)).toBe("still waiting");
});

test("拿不到那条助手消息时只看这张卡自己的调用", async () => {
  const data = inboxOf(pendingOn("t1", "call-sibling"));
  serveInbox(data);
  const tool = registeredWith(data);

  const waiting = tool.handler(
    { title: "x" },
    { toolCall: { id: "call-card" }, agent: { threadId: "t1", messages: [] } },
  );
  expect(await settledWithin(waiting)).toBe("still waiting");

  const self = inboxOf(pendingOn("t1", "call-self"));
  serveInbox(self);
  const own = registeredWith(self);
  expect(
    await own.handler(
      { title: "x" },
      { toolCall: { id: "call-self" }, agent: { threadId: "t1" } },
    ),
  ).toBe(HELD_BY_SYSTEM_APPROVAL);
});

test("别的决策卡（选项卡）不做这道判定", async () => {
  const data = inboxOf(pendingOn("t1", "call-card"));
  serveInbox(data);
  const client = new QueryClient();
  client.setQueryData(approvalInboxOptions().queryKey, data);
  const registered: Registered[] = [];
  const held = new Map([["askChoice", "d"]]);
  renderHook(
    () =>
      useDecisionTool(
        { ...spec, name: "askChoice" } as GalleryComponent,
        createGrantStore(),
        held,
        (tool) => {
          registered.push(tool as Registered);
        },
      ),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const waiting = (registered.at(-1) as Registered).handler(
    {},
    ctx("t1", "call-card", ["call-card"]),
  );
  expect(await settledWithin(waiting)).toBe("still waiting");
  expect(fetches).toBe(0);
});
