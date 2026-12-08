/**
 * The next thing to say, offered after an employee finishes a turn. The server writes it, the input
 * box shows it; nothing here is ever sent on its own.
 */

/** How a turn ended: it finished, it ran out of steps, or it failed. */
export const NEXT_STEP_ENDINGS = ["done", "limit", "error"] as const;
export type NextStepEnding = (typeof NEXT_STEP_ENDINGS)[number];

/** Used when the model is slow, absent or unusable: a person always gets three lines. */
export const NEXT_STEP_FALLBACK: Record<
  NextStepEnding,
  readonly [string, string, string]
> = {
  done: ["检查一遍结果", "把结果整理成文件给我", "接下来还能做什么"],
  limit: ["继续", "先说说做到哪了", "换个思路试试"],
  error: ["再试一次", "说说卡在哪了", "换个办法"],
};

export type NextSteps = {
  /** The last message of the turn these were written for. */
  messageId: string;
  suggestions: [string, string, string];
  source: "model" | "fallback";
};
