/** 一轮里走过的步骤：员工用了哪样工具，工具怎么答的。 */
import { type BaseEvent, EventType } from "@ag-ui/client";
import { sql } from "drizzle-orm";
import type { Database } from "../../src/db/client";
import { threadRunEvents, threadRuns, threads } from "../../src/db/schema";
import { runAsTenant } from "../../src/tenant/context";

/** `answer` 不给：还没有答回来。 */
export const callOf = (tool: string, answer?: string, id = "call") => {
  const toolCallId = `${id}-${tool}`;
  return [
    { type: EventType.TOOL_CALL_START, toolCallId, toolCallName: tool },
    { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
    { type: EventType.TOOL_CALL_END, toolCallId },
    ...(answer === undefined
      ? []
      : [
          {
            type: EventType.TOOL_CALL_RESULT,
            toolCallId,
            messageId: `r-${toolCallId}`,
            role: "tool",
            content: answer,
          },
        ]),
  ] as unknown as BaseEvent[];
};

/** 这一轮已经存下的步骤，和对话运行器存的一样。文字的那种原样存：读不懂的一步。 */
export const storeSteps = (
  database: Database,
  {
    person,
    bot,
    threadId,
    runId,
    steps,
    at = new Date(),
  }: {
    person: string;
    bot: string;
    threadId: string;
    runId: string;
    steps: readonly (BaseEvent | string)[];
    at?: Date;
  },
) =>
  runAsTenant(person, async () => {
    await database
      .insert(threads)
      .values({ id: threadId, agentId: bot } as never)
      .onConflictDoNothing();
    await database.insert(threadRuns).values({
      id: runId,
      threadId,
      agentId: bot,
      eventCount: steps.length,
      createdAt: at,
    } as never);
    await database.insert(threadRunEvents).values(
      steps.map((event, seq) => ({
        threadId,
        runId,
        seq,
        event: sql`to_jsonb(${typeof event === "string" ? event : JSON.stringify(event)}::text)`,
      })) as never,
    );
  });
