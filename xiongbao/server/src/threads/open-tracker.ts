import { type BaseEvent, EventType } from "@ag-ui/client";
import { NO_ANSWER_YET } from "@xiongbao/shared/approval-outcomes";
import { HEADLESS_WAITING_EVENT } from "@xiongbao/toolkit/headless-tools";

/** What a stream has opened and not closed, so a turn cut short can be closed in order. */
export function openTracker() {
  const texts = new Set<string>();
  const reasoning = new Set<string>();
  const reasoningMessages = new Set<string>();
  const steps = new Set<string>();
  const calls = new Set<string>();
  const unanswered = new Set<string>();
  /** Calls that wait for the person's decision, while the turn still does the rest of what was asked with them. */
  const asking = new Set<string>();
  let started = false;
  const idOf = (event: BaseEvent, key: string) =>
    String((event as unknown as Record<string, unknown>)[key]);
  return {
    get started() {
      return started;
    },
    /** How many tool calls were started and never answered: a turn that ends on one waits for somebody. */
    get unanswered() {
      return unanswered.size;
    },
    see(event: BaseEvent) {
      switch (event.type) {
        case EventType.RUN_STARTED:
          started = true;
          break;
        case EventType.TEXT_MESSAGE_START:
          texts.add(idOf(event, "messageId"));
          break;
        case EventType.TEXT_MESSAGE_END:
          texts.delete(idOf(event, "messageId"));
          break;
        case EventType.REASONING_START:
          reasoning.add(idOf(event, "messageId"));
          break;
        case EventType.REASONING_END:
          reasoning.delete(idOf(event, "messageId"));
          break;
        case EventType.REASONING_MESSAGE_START:
          reasoningMessages.add(idOf(event, "messageId"));
          break;
        case EventType.REASONING_MESSAGE_END:
          reasoningMessages.delete(idOf(event, "messageId"));
          break;
        case EventType.STEP_STARTED:
          steps.add(idOf(event, "stepName"));
          break;
        case EventType.STEP_FINISHED:
          steps.delete(idOf(event, "stepName"));
          break;
        case EventType.TOOL_CALL_START:
          calls.add(idOf(event, "toolCallId"));
          unanswered.add(idOf(event, "toolCallId"));
          break;
        case EventType.TOOL_CALL_END:
          calls.delete(idOf(event, "toolCallId"));
          break;
        case EventType.TOOL_CALL_RESULT:
          calls.delete(idOf(event, "toolCallId"));
          unanswered.delete(idOf(event, "toolCallId"));
          break;
        case EventType.CUSTOM: {
          const { name, value } = event as unknown as {
            name?: string;
            value?: { asking?: unknown };
          };
          if (name === HEADLESS_WAITING_EVENT && Array.isArray(value?.asking))
            for (const toolCallId of value.asking)
              asking.add(String(toolCallId));
          break;
        }
      }
    },
    /**
     * The events that close what is open, then answer every call nobody answered. `unwrittenText`
     * answers one the Bot was still writing: nothing had been asked of anything yet. `said` is what the
     * Bot itself said of a call as it was stopped, and stands.
     */
    closing(
      unansweredText: string,
      unwrittenText = unansweredText,
      said?: ReadonlyMap<string, string>,
    ): BaseEvent[] {
      const timestamp = Date.now();
      const events: unknown[] = [];
      for (const messageId of texts)
        events.push({ type: EventType.TEXT_MESSAGE_END, messageId });
      for (const messageId of reasoningMessages)
        events.push({
          type: EventType.REASONING_MESSAGE_END,
          messageId,
          timestamp,
        });
      for (const messageId of reasoning)
        events.push({ type: EventType.REASONING_END, messageId, timestamp });
      for (const toolCallId of calls)
        events.push({ type: EventType.TOOL_CALL_END, toolCallId, timestamp });
      for (const stepName of steps)
        events.push({ type: EventType.STEP_FINISHED, stepName });
      for (const toolCallId of unanswered)
        events.push({
          type: EventType.TOOL_CALL_RESULT,
          messageId: crypto.randomUUID(),
          toolCallId,
          role: "tool",
          content:
            said?.get(toolCallId) ??
            (asking.has(toolCallId)
              ? NO_ANSWER_YET
              : JSON.stringify({
                  ok: false,
                  error: calls.has(toolCallId) ? unwrittenText : unansweredText,
                })),
          timestamp,
        });
      texts.clear();
      reasoning.clear();
      reasoningMessages.clear();
      steps.clear();
      calls.clear();
      unanswered.clear();
      asking.clear();
      return events as BaseEvent[];
    },
  };
}
