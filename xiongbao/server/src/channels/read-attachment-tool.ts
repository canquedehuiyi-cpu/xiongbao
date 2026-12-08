/**
 * `read_attachment`：按引用再读一次这段对话里早先附带的文件。
 *
 * 为什么要它：一轮里，历史消息上的附件本来每轮都直接放进模型输入（`inlineAttachments`）。但对话压缩后，较早的
 * 消息换成了「早前对话摘要」，摘要里按约定只留下附件的文件名和引用（`/api/attachments/<id>`，见
 * `threads/compaction.ts`），文件本身就不在模型面前了；一个超过 `MAX_EXTRACTED_CHARACTERS` 的长文本，每轮也只
 * 放得进开头一段。员工凭引用找不回文件，只能去搜一个不存在的工具。这个工具就是那条「凭引用找回」的路。
 *
 * 谁能读什么：和这一轮自己的附件同一个加载器（`loadAttachmentForTurn`），以这一轮的人、在这一轮所在的对话里读：
 * 不是这个频道的成员、频道已删除、文件属于别的对话、或别人还没发出的文件，一律答「找不到」，不说是哪一种。
 * 引用来自模型写的参数，和来自浏览器写的消息一样不可信，所以检查在加载器里，不在这里推断。
 *
 * 只读文字：文本类附件按字符分段读（`offset`/`limit`，一次至多 {@link MAX_WINDOW} 字），超出的给出下一段的
 * `nextOffset`。图片和其他类型只报文件名和类型，并照实说从这里看不到内容。
 *
 * 每位员工默认都有，工具权限里关掉 `bot/read_attachment` 即不给。
 */
import { classifyAttachment } from "@xiongbao/shared/attachments";
import { z } from "zod";
import { currentApprovalContext } from "../approvals/types";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import { withUntrustedNotice } from "../untrusted-content";
import type { StoredAttachment } from "./attachment-parts";

export const READ_ATTACHMENT_TOOL = "read_attachment";
export const READ_ATTACHMENT_REF = `bot/${READ_ATTACHMENT_TOOL}`;

/** 一次最多交回这么多字：一段够读一份普通文件，又不至于一次占满上下文。 */
const MAX_WINDOW = 50_000;
/** 没说要多少时交回这么多字。 */
const DEFAULT_WINDOW = 20_000;

const ATTACHMENT_ID = /\/api\/attachments\/([0-9a-f-]{36})(?:[/?#]|$)/i;
const BARE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 引用里的附件编号：摘要里的 `/api/attachments/<id>`、带域名的完整链接，或编号本身。认不出就是 null。 */
export function attachmentIdOfRef(ref: string): string | null {
  const trimmed = ref.trim();
  if (BARE_ID.test(trimmed)) return trimmed.toLowerCase();
  const match = ATTACHMENT_ID.exec(trimmed);
  return match?.[1] ? match[1].toLowerCase() : null;
}

const parameters = z.object({
  ref: z
    .string()
    .describe(
      "附件的引用：早前对话摘要或消息里写的 /api/attachments/<id>，或其中的编号。",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "从第几个字开始读，默认 0。上一次结果里有 nextOffset 时，用它接着读。",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(`这次读多少字，默认 ${DEFAULT_WINDOW}，最多 ${MAX_WINDOW}。`),
});

/** How the trust notice names where the words came from. */
const ATTACHMENT_SOURCE = "conversation attachment";

const refused = (why: string) => `${REFUSAL_MARKER} ${why}`;

/** 一段字符，不从一个字的中间切开（一个表情、一个生僻字是两个 UTF-16 单元）。 */
function windowOf(
  full: string,
  offset: number,
  limit: number,
): { start: number; end: number } {
  let start = offset;
  const first = full.charCodeAt(start);
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start -= 1;
  let end = Math.min(full.length, start + limit);
  const last = full.charCodeAt(end - 1);
  if (end < full.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { start, end };
}

export function readAttachmentTools(options: {
  /** 以这一轮的人读一个附件，限在 `threadId` 这段对话里；读不到是 null。 */
  load: (id: string, threadId: string) => Promise<StoredAttachment | null>;
  /** 这一轮所在的对话。默认取这次运行的上下文。 */
  threadId?: () => string | undefined;
}): GrantedTool[] {
  const threadOf =
    options.threadId ?? (() => currentApprovalContext()?.threadId || undefined);
  return [
    {
      name: READ_ATTACHMENT_TOOL,
      ref: READ_ATTACHMENT_REF,
      description:
        "按引用再读一次这段对话里早先附带的文件：早前对话摘要里只留了附件的文件名和引用（/api/attachments/<id>）时，用它读回文件内容；长文本可以用 offset 接着往后读。只读文字类文件。",
      parameters,
      async execute(args) {
        const parsed = parameters.safeParse(args);
        if (!parsed.success)
          return refused("需要附件的引用 ref（/api/attachments/<id>）。");
        const id = attachmentIdOfRef(parsed.data.ref);
        if (!id)
          return refused(
            "这不是这段对话里附件的引用。引用写作 /api/attachments/<id>，在早前对话摘要或消息里。",
          );
        const threadId = threadOf();
        if (!threadId) return refused("这次运行不在一段对话里，没有附件可读。");
        const attachment = await options.load(id, threadId);
        if (!attachment)
          return refused(
            "找不到这个附件：它可能已被删除，或不属于这段对话，或你在这里无权读它。",
          );
        const kind = classifyAttachment(attachment.mimeType);
        if (kind !== "text")
          return JSON.stringify(
            withUntrustedNotice(
              {
                name: attachment.name,
                mimeType: attachment.mimeType,
                note:
                  kind === "image"
                    ? "这是一张图片，这个工具只读文字，从这里看不到图片内容。需要看图时，请本人重新发送这张图片。"
                    : "这个文件不是文字类的，这个工具读不了它的内容。",
              },
              ATTACHMENT_SOURCE,
              ["name"],
            ),
          );
        const full = attachment.bytes.toString("utf8");
        const offset = Math.min(parsed.data.offset ?? 0, full.length);
        const limit = Math.min(parsed.data.limit ?? DEFAULT_WINDOW, MAX_WINDOW);
        const { start, end } = windowOf(full, offset, limit);
        // Whoever wrote the file is not the person this Bot works for: its words are data.
        return JSON.stringify(
          withUntrustedNotice(
            {
              name: attachment.name,
              mimeType: attachment.mimeType,
              totalCharacters: full.length,
              offset: start,
              text: full.slice(start, end),
              ...(end < full.length ? { nextOffset: end } : {}),
            },
            ATTACHMENT_SOURCE,
            ["name", "text"],
          ),
        );
      },
    },
  ];
}
