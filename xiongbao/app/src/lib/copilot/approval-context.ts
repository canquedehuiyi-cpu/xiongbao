import type { RunAgentInput } from "@ag-ui/core";
import type { ReactFrontendTool } from "@copilotkit/react-core/v2";
import { NO_ANSWER_YET } from "@xiongbao/shared/approval-outcomes";
import { isServerHeldTool } from "./server-computer-tools";

type HandlerContext = Parameters<NonNullable<ReactFrontendTool["handler"]>>[1];
type Agent = NonNullable<HandlerContext["agent"]>;
const inputs = new WeakMap<Agent, RunAgentInput>();
/** The agents being observed, and how to stop. Once each, however often a screen asks. */
const observing = new WeakMap<Agent, () => void>();
/** The turns each agent has in flight, counted by `whileObserved`. */
const turns = new WeakMap<Agent, number>();
/** The agents whose screen has let them go, stopped as soon as they have no turn in flight. */
const letGo = new WeakSet<Agent>();

function stopObserving(agent: Agent) {
  observing.get(agent)?.();
}

/**
 * Capture the SDK's real run input before a frontend tool is dispatched.
 *
 * Returns the release a screen calls when it is done with the agent, which is not when observing
 * stops. A conversation's agent carries on with a turn after the person has left, and a step a rule
 * asks about is sent to the gate with this input, so the agent is observed until its last turn is
 * over (`whileObserved`) and only then let go. Stopped any sooner, a run that started after the
 * person left went to the gate under the previous run's id; never stopped, every conversation
 * visited kept its agent and its last input for the rest of the session.
 */
export function observeApprovalAgent(agent: Agent): () => void {
  letGo.delete(agent);
  if (!observing.has(agent)) {
    const subscription = agent.subscribe({
      onRunInitialized: ({ input, messages }) => {
        inputs.set(agent, input);
        const said = standInsInWords(messages);
        // Returned, the SDK sends the run these and keeps them as the agent's own messages.
        if (said) return { messages: said };
      },
      onRunStartedEvent: ({ input, event }) => {
        inputs.set(agent, {
          ...input,
          runId: event.runId,
          threadId: event.threadId,
        });
      },
    });
    observing.set(agent, () => {
      subscription.unsubscribe();
      inputs.delete(agent);
      observing.delete(agent);
      letGo.delete(agent);
    });
  }
  return () => {
    letGo.add(agent);
    if ((turns.get(agent) ?? 0) === 0) stopObserving(agent);
  };
}

/** What a computer tool's handler answers the SDK with while the gate holds the step for a person. */
export const WAITING_FOR_PERSON = { waiting: true } as const;

function isWaitingPlaceholder(message: { role: string; content?: unknown }) {
  if (message.role !== "tool" || typeof message.content !== "string")
    return false;
  try {
    const parsed: unknown = JSON.parse(message.content);
    return (
      !!parsed &&
      typeof parsed === "object" &&
      (parsed as { waiting?: unknown }).waiting === true
    );
  } catch {
    return false;
  }
}

/** 一条答复是不是只占着位置：等本人决定的那句 `{waiting: true}`，或者 SDK 记的一条空的。 */
export function isStandIn(content: unknown): boolean {
  return content === "" || isWaitingPlaceholder({ role: "tool", content });
}

/**
 * The conversation without the stand-in answers a held step left behind.
 *
 * The SDK keeps whatever a handler returns as the call's tool message, and a held step's handler
 * returns `WAITING_FOR_PERSON`. The real answer comes later, from the server's continuation, which
 * the thread saves. Left in, the stand-in went out with the person's next message as a message the
 * thread did not hold, was saved, and took the real answer's place: a declined step, opened again,
 * read as one with no answer and was drawn as done. So it never leaves the browser. Before the person's
 * own words, `repair-history.ts` puts `NO_ANSWER_YET` in its place.
 *
 * 电脑工具由服务器来跑时，页面上登记的那个没有处理函数，SDK 就替它记一条空的答复。那也不是答案：真正的
 * 答案等本人批准以后由服务器写进对话，而这条空的会跟着本人的下一句话发出去，把它顶掉。被拒绝的、没做成
 * 的、只排了队的一步，从此都画成做完了，员工也再看不到自己那一步的结果。只认电脑工具：它们从来不答空话，
 * 而别的没有处理函数的工具（只画一张卡片的那些）答的就是空的。
 */
export function withoutWaitingPlaceholders<
  M extends {
    role: string;
    content?: unknown;
    toolCallId?: unknown;
    toolCalls?: readonly { id: string; function: { name: string } }[];
  },
>(messages: ReadonlyArray<M>): M[] {
  const serverHeld = new Set<unknown>();
  for (const message of messages)
    for (const call of message.toolCalls ?? [])
      if (isServerHeldTool(call.function.name)) serverHeld.add(call.id);
  return messages.filter(
    (message) =>
      !isWaitingPlaceholder(message) &&
      !(
        message.role === "tool" &&
        message.content === "" &&
        serverHeld.has(message.toolCallId)
      ),
  );
}

/**
 * 一轮真正发出去的对话：占位的答复都拿掉。服务器来跑的那一步，SDK 记的那条空答复要是还没有真正的答案，就换成
 * `NO_ANSWER_YET`。
 *
 * 本人说话时，`repairUnansweredToolCalls` 已经换过了；这里管的是 SDK 自己接着开的那一轮，它不经过那里。空的
 * 只拿掉不补，那一步就没有答复，服务器会把整个调用一起去掉，员工忘了自己已经问过，会再问一遍。
 *
 * 没有占位的答复时返回 null。
 */
function standInsInWords<
  M extends Parameters<typeof withoutWaitingPlaceholders>[0][number],
>(messages: ReadonlyArray<M>): M[] | null {
  const left = new Set(withoutWaitingPlaceholders(messages));
  if (left.size === messages.length) return null;
  const answered = new Set<unknown>();
  for (const message of left)
    if (message.role === "tool") answered.add(message.toolCallId);
  return messages.flatMap((message) => {
    if (left.has(message)) return [message];
    if (message.content !== "" || answered.has(message.toolCallId)) return [];
    answered.add(message.toolCallId);
    return [{ ...message, content: NO_ANSWER_YET }];
  });
}

/**
 * Run one turn of an observed agent, and keep it observed until the turn is over, whatever its screen
 * does meanwhile. A turn is the SDK's `runAgent`: the run, the tools it calls and the runs that follow
 * them. An agent its screen has let go stops being observed when its last turn ends.
 */
export async function whileObserved<T>(
  agent: Agent,
  turn: () => Promise<T>,
): Promise<T> {
  turns.set(agent, (turns.get(agent) ?? 0) + 1);
  try {
    return await turn();
  } finally {
    const left = (turns.get(agent) ?? 1) - 1;
    turns.set(agent, left);
    if (left === 0 && letGo.has(agent)) stopObserving(agent);
  }
}

export function frontendApprovalSnapshot(context: HandlerContext) {
  const agent = context.agent;
  const input = agent ? inputs.get(agent) : undefined;
  if (!agent || !input || input.threadId !== agent.threadId)
    throw new Error(
      "This action needs an active conversation before it can be approved.",
    );
  return {
    runId: input.runId,
    threadId: agent.threadId,
    toolCallId: context.toolCall.id,
    toolName: context.toolCall.function.name,
    args: JSON.parse(context.toolCall.function.arguments),
    messages: agent.messages,
    state: agent.state,
    context: input.context,
    forwardedProps: input.forwardedProps,
  };
}
