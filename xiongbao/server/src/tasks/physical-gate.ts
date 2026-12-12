/**
 * 只交了文字结论、这件活要的却是实物：交付第一次被挡回（交付即可用，规格 D）。
 *
 * 交付里全是 `note`，而验收标准、卡标题或交付项标题里提到「文件/网页/程序/PPT/文档/表格/视频/图片」这类实物词，
 * `deliver_task` 第一次被挡回，让员工把产物存成文件交付。逃生口：note 里写明「这件活没有文件产物」就放行。
 *
 * 只读的活不挡：卡标题、验收标准或这一轮的用户消息写明了只读（{@link READ_ONLY_PHRASES}），要的本来就是文字结论，
 * 挡回只会逼员工去申请写文件（v0.2.21 验收第 13 条）。「文件夹、文件名、文件路径、文件列表」说的是要读的东西，
 * 不是要交的产物，不算实物词。挡回的话也给只读的活指了逃生口，免得员工为了交付另写文件。
 *
 * 只看这一轮的对话（最后一条用户消息之后），不另存状态：「已经挡回过」从历史里的挡回结果标记认出来，
 * 每轮最多挡一次。部署开关 `XIONGBAO_PHYSICAL_GATE=off` 关掉，默认开。被挡回的交付不算已交付：卡片没动，
 * 交付即收尾（`tasks/delivery-end.ts`）只认 `delivered: true`。
 */

import type { DeliveryItem } from "./evidence-gate";

export const PHYSICAL_GATE_ENV = "XIONGBAO_PHYSICAL_GATE";

/** 开着吗：默认开，只有明确写 `off` 才关。 */
export function physicalGateOn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[PHYSICAL_GATE_ENV]?.trim().toLowerCase() !== "off";
}

/** 挡回结果里的标记：历史里有它，就是这一轮已经挡回过一次。 */
export const PHYSICAL_BOUNCE_KEY = "physicalDeliverableBounce";

/** 确实没有文件产物时，员工在 note 里写的固定说法。 */
export const NO_FILE_PHRASE = "这件活没有文件产物";
/** 给员工看的一句：交付的是文件就存进工作区交付，别只贴在对话里；真没有文件就按 {@link NO_FILE_PHRASE} 写明。 */
/** 只是查询、检查、读取的活该怎么交：给挡回的话用。 */
const READ_ONLY_WAY_OUT = `只是查询、检查或读取、不需要产出文件的，重交时在 note 里写「${NO_FILE_PHRASE}」，不要为了交付另写文件。`;
export const FILE_DELIVERY_HINT = `交付的是文件/网页/程序就把它存在工作区里并作为 workspace_file / app 交付；不要只把内容贴在对话里。确实没有文件产物，就在 note 里写「${NO_FILE_PHRASE}」。`;

export const PHYSICAL_WORDS = [
  "文件",
  "网页",
  "程序",
  "PPT",
  "文档",
  "表格",
  "视频",
  "图片",
] as const;

/** 写明这件活只读的说法：出现在卡标题、验收标准或这一轮的用户消息里，就不挡。 */
export const READ_ONLY_PHRASES = [
  "只读",
  "不要写入",
  "不写入",
  "不要写文件",
  "不写文件",
  "别写文件",
] as const;

/** 带「文件」却说的是要读的东西，不是要交的产物。 */
const NOT_A_PRODUCT = ["文件夹", "文件名", "文件路径", "文件列表"] as const;

type Turn = { role?: string; content?: unknown };

/** 消息正文：字符串，或多段内容里的文字段。 */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
};

/** 这一轮的用户消息：最后一条。 */
function lastRequest(messages: readonly Turn[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user")
      return textOf(messages[index]?.content);
  }
  return "";
}

const saysReadOnly = (text: string): boolean =>
  READ_ONLY_PHRASES.some((phrase) => text.includes(phrase));

/** 这一轮的消息：最后一条用户消息之后的。 */
function thisTurn(messages: readonly Turn[]): Turn[] {
  let start = 0;
  messages.forEach((message, index) => {
    if (message.role === "user") start = index + 1;
  });
  return messages.slice(start);
}

const mentionsPhysical = (text: string): boolean => {
  const upper = NOT_A_PRODUCT.reduce(
    (rest, word) => rest.split(word).join(" "),
    text,
  ).toUpperCase();
  return PHYSICAL_WORDS.some((word) => upper.includes(word.toUpperCase()));
};

/** 真 = 应该挡回。 */
export function uncheckedPhysical(input: {
  items: readonly DeliveryItem[];
  criteria: string | null;
  title: string | null;
  messages: readonly unknown[];
}): boolean {
  if (input.items.length === 0) return false;
  if (!input.items.every((item) => item.kind === "note")) return false;
  const said = input.items.flatMap((item) => [item.ref, item.title ?? ""]);
  if (said.some((text) => text.includes(NO_FILE_PHRASE))) return false;
  const named = [
    input.criteria ?? "",
    input.title ?? "",
    ...input.items.map((item) => item.title ?? ""),
  ];
  if (!named.some(mentionsPhysical)) return false;
  const messages = input.messages as readonly Turn[];
  if (
    [input.criteria ?? "", input.title ?? "", lastRequest(messages)].some(
      saysReadOnly,
    )
  )
    return false;
  const bounced = thisTurn(messages).some(
    (message) =>
      message.role === "tool" &&
      textOf(message.content).includes(`"${PHYSICAL_BOUNCE_KEY}"`),
  );
  return !bounced;
}

export function physicalBounceReason(): string {
  return `只给了文字结论，但这件活要的是实物。把产物存成文件放在工作区，用 workspace_file 交付。${READ_ONLY_WAY_OUT}`;
}

/** 挡回结果里那句「没交上」。 */
export function physicalBounceNote(): string {
  return `没交上：卡片没动。有产物就存成文件后用 workspace_file 交付；${READ_ONLY_WAY_OUT}`;
}

/**
 * 交付说明里关于汇总表的那句（规格 2026-12-11-delivery-file-checks §4.5），长短两份说明共用。
 */
export const RECOMPUTE_HINT =
  "交付的 CSV/JSON 会被检查格式。交汇总表（按某列分组求和、计数）时，在那个 workspace_file 上写 recompute 声明口径：source 写来源文件路径，group_by、sum 写列名数组，where 写 {列: 值或值数组}，count_as 写笔数列名，要求固定小数位写 decimals、要求合计行写 total: true；服务器从来源文件重算核对。验收标准的必需项要求核算时，汇总表必须写 recompute。金额、合计、笔数用代码从来源数据算，不要心算。";
