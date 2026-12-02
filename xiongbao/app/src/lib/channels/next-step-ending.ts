import type { NextStepEnding } from "@xiongbao/shared/next-steps";

/**
 * 这一轮怎么结束的，随下一步提示的请求一起带给服务器，服务器的兜底三句按它挑。出过错就是「出错」，哪怕
 * 同一轮也跑满了步数：先要解决的是错。
 */
export function endingOf(flags: {
  errored: boolean;
  stepLimited: boolean;
}): NextStepEnding {
  if (flags.errored) return "error";
  if (flags.stepLimited) return "limit";
  return "done";
}

/**
 * 缓存里的下一步提示是不是为对话现在的最后一句写的。服务器按「对话 + 最后一条消息」存，读到的可能是
 * 上一轮的（这之后又说过话、别的标签页又跑了一轮）：那就不出。
 *
 * 那条消息之后只要还有人或员工说过话就算过时；之后只跟着别的行（界面自己插的活动行之类，没人说过）不算。
 * 对话里找不到那条消息（历史还没读到、或者根本不是这段对话的）也不出。
 */
export function nextStepsAreCurrent(
  messages: readonly { id: string; role: string }[],
  messageId: string,
): boolean {
  const index = messages.findLastIndex((message) => message.id === messageId);
  if (index === -1) return false;
  return messages
    .slice(index + 1)
    .every(
      (message) => message.role !== "user" && message.role !== "assistant",
    );
}

/**
 * 群聊里的下一步提示点名给谁。群里不 @ 谁，每个员工都会回（`server/src/channels/group.ts` 的 `submit`），
 * 所以「继续」这类提示原样发出去，会把这一轮没干活的员工也叫起来。
 *
 * 这一轮（最后一条人说的话之后）只有一位员工回过话、叫得出名字：每句前面加上「@名字 」，只叫它接着做。
 * 好几位都回过、或一位都没有、或名字查不到：原样不动，和人自己不 @ 时一样由全员接。已经以 @ 开头的句子
 * （模型自己点了名）也不动。
 */
export function addressedNextSteps(
  suggestions: readonly string[],
  messages: readonly { agentId: string | null }[],
  names: ReadonlyMap<string, string>,
): string[] {
  const lastPerson = messages.findLastIndex(
    (message) => message.agentId === null,
  );
  const speakers = new Set(
    messages
      .slice(lastPerson + 1)
      .flatMap((message) =>
        message.agentId === null ? [] : [message.agentId],
      ),
  );
  const [only] = speakers;
  const name = speakers.size === 1 && only ? names.get(only) : undefined;
  if (!name) return [...suggestions];
  return suggestions.map((text) =>
    text.startsWith("@") ? text : `@${name} ${text}`,
  );
}
