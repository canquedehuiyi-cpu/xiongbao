import type { Message } from "@ag-ui/core";
import type { Attachment } from "@copilotkit/react-core/v2";
import { toVisibleChatItems } from "@/components/channels/chat-messages";
import { NOT_TAKEN_REASON, newUnsent, type UnsentMessage } from "./unsent";

/**
 * 服务器收下了、还没交给员工账号就断开的那句话：原话和附件都在对话里，下面跟着一句「还没有交给员工，什么都没有做」
 * （`server/src/threads/postgres-runner.ts` 的 `neverRuns`）。这里把它拿出来，给本人一个「重新发送」，不用再打一遍、
 * 再传一遍附件。不自己发。
 */

/** 服务器写那一句用的编号，后面是那一轮的编号。 */
const NOT_STARTED = "not-started-";
/**
 * 重新发送用的编号，跟着那一句走，不是每按一次换一个：在别的窗口、别的设备上按过了，问服务器（`/taken`）就知道
 * 已经收到，不会做第二遍。
 */
const AGAIN = "-again";

/** 对话停在这样一句上时，它前面那句话，当作一条没发出去的。别的情况、拼不完整的都不给。 */
export function notStartedMessage(
  messages: readonly Message[],
): UnsentMessage | null {
  const told = messages.at(-1);
  const said = messages.at(-2);
  if (
    told?.role !== "assistant" ||
    !told.id.startsWith(NOT_STARTED) ||
    said?.role !== "user"
  )
    return null;
  const items = toVisibleChatItems([said]);
  const text = items.find((item) => item.kind === "text")?.text ?? "";
  const attachments = items.flatMap((item) =>
    item.kind === "attachments"
      ? item.attachments.map(
          ({ attachmentId, filename, modality, url }): Attachment => ({
            id: attachmentId,
            type: modality,
            source: { type: "url", value: url },
            status: "ready",
            ...(filename ? { filename } : {}),
            metadata: { attachmentId, ...(filename ? { filename } : {}) },
          }),
        )
      : [],
  );
  // 有一份附件读不出来，重发的就不是原来那句了：不给按钮，由本人看着重新说。
  const files = Array.isArray(said.content)
    ? said.content.filter((part) => part?.type !== "text").length
    : 0;
  if (files !== attachments.length || (!text.trim() && files === 0))
    return null;
  return newUnsent({
    id: told.id,
    text,
    attachments,
    status: "unsent",
    reason: NOT_TAKEN_REASON,
    sentAs: [`${told.id}${AGAIN}`],
    sameId: true,
  });
}
