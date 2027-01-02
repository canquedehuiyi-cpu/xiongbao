/**
 * The one filter that keeps a broken conversation from being replayed at a model provider for ever.
 *
 * IT LIVES HERE BECAUSE BOTH TURN PATHS NEED IT. A routine's headless turn seeds history itself
 * (`toolkit/run-turn.ts`) and a chat turn is handed history by the browser (`copilot.ts`). Both
 * hand that history to a `BuiltInAgent`, which converts it and lets the model provider validate the
 * call/result pairing. A module of its own, in the toolkit, so the chat path can use it without
 * importing the headless turn runner.
 */
import type { Message, ToolCall } from "@ag-ui/client";
import {
  NO_ANSWER_YET,
  saysNothingOfTheStep,
} from "@xiongbao/shared/approval-outcomes";

/** Whether a message said nothing at all — no text, no parts, nothing to show a person. */
function isSilent(message: Message): boolean {
  const content = (message as { content?: unknown }).content;
  if (content === undefined || content === null) return true;
  if (typeof content === "string") return content.length === 0;
  if (Array.isArray(content)) return content.length === 0;
  return false;
}

/**
 * Refuse to re-present a conversation the model API will reject.
 *
 * FOUND IN PRODUCTION, TWICE, ON BOTH PATHS. First on routines: two firings of one routine, fifteen
 * minutes apart, both failed with `Tool result is missing for tool call
 * call_TTbiXzJVNifQt8ioU1JJmj4S.` — the SAME call id both times, so it did not come from the live
 * turn: the channel's Intelligence thread held an assistant message carrying a tool call whose
 * result message never landed, because an earlier CHAT turn was interrupted mid-call. Then on chat
 * itself: `AI_MissingToolResultsError: Tool result is missing for tool call
 * chatcmpl-tool-8dd56dc7497c5ea9`, thrown three times in a row on one person's next three attempts
 * to say anything. There the damaged message was not even durable: a frontend tool handler was torn
 * down mid-run, so the live agent's messages in the browser held the call, the store did not, and
 * every retry sent the same unanswerable call back up as `input.messages`.
 *
 * A model provider validates call/result pairing, so one historical dangle poisons EVERY later turn
 * that replays it: on routines until the fatigue rule disables the routine, and on chat until the
 * person works out for themselves that the conversation is dead and starts another one. A permanent
 * failure grown out of transient damage, and nothing the person did wrong.
 *
 * WHY DROPPING IS THE RIGHT ANSWER, and not repair. History here is CONTEXT for a turn, not a
 * transaction to resume. A dangling call is already permanently unanswerable — the tool run that
 * would have answered it ended when that turn did, and there is no result to invent. The only two
 * options are to seed a conversation the API refuses, or to seed the same conversation minus a call
 * that never completed. The second one loses a fragment of an interrupted exchange; the first one
 * takes the conversation away.
 *
 * WHAT THIS DOES NOT DO. It does not DELETE anything from the platform. The thread still holds every
 * row and the person still sees the interrupted exchange in their channel. This is a read-side
 * filter on one turn's input and nothing more.
 *
 * IDS ARE NEVER CHANGED, which is what keeps `persistedInputMessages`' id-subtraction in
 * `run-turn.ts` correct: a message this pass stripped a tool call from keeps its id and is still
 * subtracted out as historic, and a message it dropped was never a candidate to persist. So
 * sanitizing cannot turn a firing into one that re-persists the transcript.
 *
 * The rules, in order:
 *  1. A tool call is ANSWERED if a later message carries it as `toolCallId` before the next user
 *     message, or if the caller says it is answered elsewhere. Later, not merely present: a result
 *     ahead of its call is not a pairing any provider accepts either. And before the next user
 *     message, because that is where the model API stops looking: see `boundaryAfter` below.
 *  2. An assistant message keeps only its answered calls. If that leaves it with no calls and
 *     nothing said, the message is dropped — an empty assistant husk is itself invalid for some
 *     providers, so stripping the call is not enough.
 *  3. A tool result survives only as THE answer to a surviving call: the first one after the call
 *     and before the boundary. Everything else carrying a `toolCallId` is dropped — a result whose
 *     call is gone (the mirror-image dangle an interruption leaves in the other order), a result that
 *     sits ahead of its own call even when a real answer follows later, and a second answer to a
 *     call already answered. The browser's `repair-history.ts` calls those shapes misplaced and
 *     relocates them; here they are dropped, because the real answer is already in place.
 *  4. 站在答案位置上、却没说结果的那一条（`saysNothingOfTheStep`：补上的「还没有结果」「没有执行」、空的）让位给
 *     真正的答案。本人先说了别的话，真正的答案存在那句话后面，照第 3 条就丢了，员工会以为那一步没有做。这是唯一
 *     挪动位置的一处，那一条本身不改。
 *
 * Order is preserved, the input array is not mutated, and a message the pass does not change is
 * returned as the same object — a healthy thread, which is nearly all of them, goes through
 * untouched rather than through a re-normalization that could quietly differ.
 *
 * @param answeredElsewhere Call ids that are about to be answered by something this history cannot
 * see, and so must survive. That is the interrupt resume: `BuiltInAgent.run` appends a tool result
 * per `input.resume` entry, keyed by `interruptId`, AFTER converting the messages
 * (`@copilotkit/runtime/dist/agent/index.mjs`, the `resumeEntries` block in `run`). Dropping the
 * call that the resume answers would turn a resumable interrupt into an orphaned result, which is
 * the same error seen from the other side.
 */
export function sanitizeSeededHistory(
  history: Message[],
  answeredElsewhere: ReadonlySet<string> = new Set(),
): Message[] {
  /*
   * Where a call's answer may still land: before the next thing a person said.
   *
   * The model API walks the CONVERTED conversation in order and refuses it the moment a user or
   * system message arrives while a call is still unanswered (`ai`'s `MissingToolResultsError`, in
   * `convertToLanguageModelPrompt`). So a result that turns up after a later user message does not
   * answer anything, however real it was. This happened live: a browser tool handler resolved late,
   * its result was appended after the person had already typed the next message, and the call read
   * as answered here while the API still threw on every retry.
   *
   * ONLY A USER ROW IS A BOUNDARY, though the API also stops at a system row. That is because it
   * checks the converted messages, and `BuiltInAgent` drops every `system` and `developer` row on
   * the way there unless `forwardSystemMessages` or `forwardDeveloperMessages` is set, which this
   * deployment never does (`builtInAgentConfiguration` in `copilot.ts`). So a call answered after a
   * system row a browser inserted is answered as far as the model call is concerned, and treating
   * the row as a boundary would drop a call the request would have carried fine. If either forwarding flag is
   * ever turned on, that role becomes a boundary here too.
   */
  const boundaryAfter: number[] = new Array(history.length).fill(
    history.length,
  );
  for (
    let index = history.length - 1, next = history.length;
    index >= 0;
    index -= 1
  ) {
    boundaryAfter[index] = next;
    const { role } = history[index] as { role?: string };
    if (role === "user") next = index;
  }

  /** Where each call was made: the first assistant row carrying its id. */
  const callAt = new Map<string, number>();
  for (const [index, message] of history.entries()) {
    const { toolCalls } = message as { toolCalls?: ToolCall[] };
    for (const call of toolCalls ?? []) {
      if (!callAt.has(call.id)) callAt.set(call.id, index);
    }
  }
  /*
   * The one position that answers each call: the first result after the call and before the
   * boundary. Recording every position instead would let a result AHEAD of its call survive on
   * the strength of a real answer behind it, and send a `tool` row before any call — the exact
   * shape the browser's `repair-history.ts` treats as misplaced.
   */
  const answerAt = new Map<string, number>();
  for (const [index, message] of history.entries()) {
    const { toolCallId } = message as { toolCallId?: string };
    if (toolCallId === undefined || answerAt.has(toolCallId)) continue;
    const called = callAt.get(toolCallId);
    if (called === undefined || index <= called) continue;
    if (index >= (boundaryAfter[called] ?? history.length)) continue;
    answerAt.set(toolCallId, index);
  }

  /** 第 4 条：站在答案位置上的那一条没说结果，真正的答案在它后面。位置 → 真正的那一条。 */
  const realAt = new Map<number, Message>();
  for (const [index, message] of history.entries()) {
    const { toolCallId, content } = message as {
      toolCallId?: string;
      content?: unknown;
    };
    if (toolCallId === undefined || saysNothingOfTheStep(content)) continue;
    const at = answerAt.get(toolCallId);
    if (at === undefined || index <= at || realAt.has(at)) continue;
    if (saysNothingOfTheStep((history[at] as { content?: unknown }).content))
      realAt.set(at, message);
  }

  const surviving = new Set<string>();
  const kept: (Message | undefined)[] = history.map((message, index) => {
    const real = realAt.get(index);
    if (real) return real;
    const { toolCalls } = message as { toolCalls?: ToolCall[] };
    if (toolCalls === undefined) return message;

    const answered = toolCalls.filter(
      (call) => answeredElsewhere.has(call.id) || answerAt.has(call.id),
    );
    for (const call of answered) surviving.add(call.id);

    // The husk check goes FIRST so it also catches a row that arrived with no calls and nothing
    // said — the same invalid shape, reached without a dangle.
    if (answered.length === 0 && isSilent(message)) return undefined;
    // The healthy path, and the only one that returns the very same object.
    if (answered.length === toolCalls.length) return message;

    /*
     * Cast for the same reason `toAgentMessage` casts: `Message` is a union discriminated on `role`,
     * and a spread over the union widens past every branch of it. Neither rewrite here can change
     * the role or the shape — one narrows the `toolCalls` array, the other removes the key — so
     * there is nothing to narrow against and nothing that could stop being a `Message`.
     */
    if (answered.length > 0) {
      return { ...message, toolCalls: answered } as Message;
    }
    // Text it did say, minus a call it cannot complete.
    const { toolCalls: _dropped, ...rest } = message as Message & {
      toolCalls?: ToolCall[];
    };
    return rest as Message;
  });

  return kept.filter((message, index): message is Message => {
    if (message === undefined) return false;
    const { toolCallId } = message as { toolCallId?: string };
    if (toolCallId === undefined) return true;
    return surviving.has(toolCallId) && answerAt.get(toolCallId) === index;
  });
}

/** 这段对话里还没有说出结果的那几步（工具调用 id）：一条答复都没有，或者只有占着位置的。 */
export function callsWithoutResult(history: readonly Message[]): string[] {
  const calls = new Set<string>();
  for (const message of history)
    for (const { id } of (message as { toolCalls?: ToolCall[] }).toolCalls ??
      [])
      calls.add(id);
  for (const message of history) {
    const { toolCallId, content } = message as {
      toolCallId?: string;
      content?: unknown;
    };
    if (toolCallId !== undefined && !saysNothingOfTheStep(content))
      calls.delete(toolCallId);
  }
  return [...calls];
}

/**
 * 每一步的结果放在它的调用后面，本人的下一句话以前：排在那句话后面的挪上来；对话里没有的，用 `known` 里的答案补上，
 * 为 null 的还没有结果，叫员工别重复。都放对了的，原样返回。
 *
 * 问过本人的一步由服务器来做，接着说的那一轮把结果写进对话。本人先说了别的话，结果就排在那句话后面；那一轮被顶掉
 * 了，结果就不在对话里。两种 `sanitizeSeededHistory` 都会把这一步整个拿掉：员工以为自己没做过，再做一遍。
 */
export function withAnswersInPlace(
  history: Message[],
  known: ReadonlyMap<string, string | null> = new Map(),
): Message[] {
  /** 还开着的调用，到本人的下一句话为止。 */
  const open = new Set<string>();
  const called = new Set<string>();
  const inPlace = new Set<string>();
  const late = new Map<string, Message>();
  for (const message of history) {
    const { role, toolCalls, toolCallId, content } = message as {
      role: string;
      toolCalls?: ToolCall[];
      toolCallId?: string;
      content?: unknown;
    };
    if (role === "user") open.clear();
    for (const { id } of toolCalls ?? [])
      if (!called.has(id)) {
        called.add(id);
        open.add(id);
      }
    if (toolCallId === undefined || saysNothingOfTheStep(content)) continue;
    if (open.has(toolCallId)) inPlace.add(toolCallId);
    else if (called.has(toolCallId) && !late.has(toolCallId))
      late.set(toolCallId, message);
  }
  const answers = new Map<string, Message>();
  for (const id of called) {
    if (inPlace.has(id)) continue;
    const answer = known.get(id);
    const message =
      late.get(id) ??
      (answer === undefined
        ? undefined
        : ({
            // 「还没有结果」另用一个编号：存着的对话不改已有的编号，用同一个，真正的答案以后就存不进去。
            id: answer === null ? `no-answer-yet:${id}` : `answer:${id}`,
            role: "tool",
            toolCallId: id,
            content: answer ?? NO_ANSWER_YET,
          } as Message));
    if (message) answers.set(id, message);
  }
  if (!answers.size) return history;
  const placed = new Set<string>();
  return history.flatMap((message) => {
    const { toolCalls, toolCallId } = message as {
      toolCalls?: ToolCall[];
      toolCallId?: string;
    };
    if (toolCallId !== undefined && answers.has(toolCallId)) return [];
    return [
      message,
      ...(toolCalls ?? []).flatMap(({ id }) => {
        const answer = answers.get(id);
        if (!answer || placed.has(id)) return [];
        placed.add(id);
        return [answer];
      }),
    ];
  });
}
