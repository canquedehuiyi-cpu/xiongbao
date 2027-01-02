import { outcomeForPerson } from "@xiongbao/shared/approval-outcomes";
import { ownToolLabel } from "@xiongbao/shared/tool-name";
import { readOutcome } from "@/lib/computers/activity";
import type { VisibleChatItem } from "./chat-messages";

type BrowserStep = Extract<VisibleChatItem, { kind: "tool" }>;

/** The browser steps, named in the words every other line uses for them (`shared/tool-name.ts`). */
const BROWSER_STEPS: ReadonlySet<string> = new Set([
  "computer_navigate",
  "computer_read",
  "computer_snapshot",
  "computer_click",
  "computer_type",
  "computer_key",
  "computer_scroll",
]);

/** The ones that only look at the page: with no answer they saw nothing, and changed nothing. */
const LOOKS: ReadonlySet<string> = new Set([
  "computer_read",
  "computer_snapshot",
]);

/** 只排了队、或者还没有结果的一步怎么说：未完成式，「打开页面」，不是「打开了页面」。 */
const NOT_DONE_YET: Readonly<Record<string, string>> = {
  computer_navigate: "打开页面",
  computer_read: "读取页面",
  computer_snapshot: "查看页面结构",
  computer_click: "点击页面",
  computer_type: "填写字段",
  computer_key: "按键",
  computer_scroll: "滚动页面",
};

/** Whether a tool call is one of the browser steps a tool group draws with its page link. */
export function isBrowserStep(item: BrowserStep): boolean {
  return BROWSER_STEPS.has(item.toolCall.function.name);
}

function objectOf(value: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Whether the computer turned a browser step away until the Bot looked at the page again.
 *
 * After a person hands the browser back, the computer asks the Bot for a fresh snapshot before it
 * acts on the page. That answer is an instruction for the Bot: nothing happened on the page, and the
 * Bot takes the snapshot and acts again on its own. Drawn, it put the instruction in red under a
 * turn that went on to work, so the transcript leaves it out.
 *
 * Not a handback whose closing snapshot failed. That result also says `snapshotRequired`, carries
 * the handoff's status, and is a real failure the person may need to resume.
 */
export function awaitingFreshLook(step: BrowserStep): boolean {
  if (!isBrowserStep(step)) return false;
  const result = objectOf(step.result);
  return (
    result.ok === false &&
    result.snapshotRequired === true &&
    result.handoffStatus === undefined
  );
}

export function browserStepDetails(step: BrowserStep) {
  const result = objectOf(step.result);
  const args = objectOf(step.toolCall.function.arguments);
  const navigation = step.toolCall.function.name === "computer_navigate";
  const rawUrl = navigation ? (result.url ?? args.url) : undefined;
  let url: URL | undefined;
  try {
    if (typeof rawUrl === "string") {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "https:" || parsed.protocol === "http:")
        url = parsed;
    }
  } catch {
    /* A partial streaming URL is not a link yet. */
  }
  /*
   * Read as the Computer panel reads it (`readOutcome`): a step the person declined, one the turn
   * stopped before, and one nobody knows the end of are not drawn as done, nor as a plain failure.
   */
  const outcome = readOutcome(step.result);
  const queued = outcome?.queued === true;
  // 没有答复，或者只有一条占位的：还不知道做没做。
  const pending = outcome === null;
  const notDone = !queued && (outcome?.ok === false || result.refused === true);
  const unknown =
    notDone &&
    outcome?.unknown === true &&
    !LOOKS.has(step.toolCall.function.name);
  return {
    label:
      (queued || (pending && step.result !== undefined)
        ? NOT_DONE_YET[step.toolCall.function.name]
        : undefined) ??
      ownToolLabel(step.toolCall.function.name) ??
      undefined,
    href: url?.href,
    title:
      navigation && typeof result.title === "string" && result.title.trim()
        ? result.title
        : url?.hostname,
    failed: notDone && !unknown,
    unknown,
    queued,
    // The SDK's own `Error: <message>` is about the page's code, not something a person can act on.
    reason:
      typeof outcome?.reason === "string" && !step.result?.startsWith("Error:")
        ? outcomeForPerson(outcome.reason)
        : undefined,
    visited: navigation && result.ok === true && !queued,
    pending,
  };
}
