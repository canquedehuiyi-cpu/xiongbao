import type { Attachment } from "@copilotkit/react-core/v2";
import {
  chip,
  getChipsByTrigger,
  isSegmentsEmpty,
  mergeAdjacentTextSegments,
  type Segment,
  segmentsToPlainText,
  text,
} from "prompt-area/helpers";

/**
 * Pure boundary between prompt-area segments and XiongBao's message draft model.
 */

export const AGENT_TRIGGER = "@";
export const COMMAND_TRIGGER = "/";
/**
 * A `@` chip whose value carries this prefix names a crew's flow rather than a coworker.
 *
 * The mention menu has one list because that is where a person looks to say who answers, and a crew
 * is not an addressable answering agent — picking one starts a run instead of sending a turn, so the
 * two cannot share the `agentId` field.
 */
export const CREW_CHIP_PREFIX = "crew:";

/**
 * A `@` chip whose value carries this prefix names a coworker picked from under a Group (spec B1).
 *
 * It is still a coworker, and `toDraft` reads it as one: the prefix exists only because the menu keys
 * its rows by value, and the same coworker can be listed on its own and under every Group it belongs
 * to. The Group id travels in the value so each of those rows is distinct; nothing downstream reads it.
 */
export const MEMBER_CHIP_PREFIX = "member:";

/** The chip value for one coworker listed under one Group. */
export function memberChipValue(groupId: string, agentId: string): string {
  return `${MEMBER_CHIP_PREFIX}${encodeURIComponent(groupId)}:${agentId}`;
}

/** The coworker a `@` chip names: its value, or the agent inside a Group member's value. */
export function chipAgentId(value: string): string {
  if (!value.startsWith(MEMBER_CHIP_PREFIX)) {
    return value;
  }
  const rest = value.slice(MEMBER_CHIP_PREFIX.length);
  // The Group id is URI-encoded, so the first colon is the separator however the agent id is spelled.
  return rest.slice(rest.indexOf(":") + 1);
}

export type ComposerDraft = {
  /**
   * Plain text, with chips flattened back to `@Agent` / `/command`.
   *
   * A `/` chip shows a skill's name in the box, but flattens to its command (`/standup`, not
   * `/Standup notes`): the command never changes, while a skill can be renamed, so a message keeps
   * naming the skill it ran, and the transcript can find the skill again to draw its badge.
   */
  text: string;
  /**
   * The single agent this message is addressed to, or `null` to let the channel pick its default.
   *
   * Exactly one responding agent per message, which is enforced on the
   * way in by `enforceSingleAgent` rather than validated here.
   */
  agentId: string | null;
  /**
   * The template of the crew this message asks to run, or `null`.
   *
   * Set from a crew chip's value with the prefix taken off, which is the template id the run
   * endpoint wants. A draft carrying this is not a chat turn, and the caller that sends it branches
   * on it before anything reaches the turn machinery.
   */
  crewTemplateId: string | null;
  /** Commands that survive into the sent message, in the order they were typed. */
  commandIds: string[];
  isEmpty: boolean;
  attachments: Attachment[];
  /**
   * 还没上传的文件：新对话（`/channel/new`）上选的、粘贴的、拖进来的附件。那时对话还不存在，上传接口无处可
   * 传，所以输入框只在本地放着（`Composer` 的 `deferUploads`），由开始对话的流程在建好对话之后上传，再随第一
   * 条消息发出。和 `attachments` 分开放，因为两者不是一回事：`attachments` 都已经在服务器上，带着行 id；这里
   * 只有字节。没有这类文件时不带这个字段。
   */
  files?: File[];
};

export function toDraft(
  segments: Segment[],
  attachments: Attachment[] = [],
  files: readonly File[] = [],
): ComposerDraft {
  const agentChips = getChipsByTrigger(segments, AGENT_TRIGGER);
  const crewChips = agentChips.filter((chip) =>
    chip.value.startsWith(CREW_CHIP_PREFIX),
  );
  const coworkerChips = agentChips.filter(
    (chip) => !chip.value.startsWith(CREW_CHIP_PREFIX),
  );
  const commandChips = getChipsByTrigger(segments, COMMAND_TRIGGER);
  const lastCoworker = coworkerChips.at(-1);

  return {
    text: segmentsToPlainText(
      segments.map((segment) =>
        segment.type === "chip" && segment.trigger === COMMAND_TRIGGER
          ? { ...segment, displayText: segment.value }
          : segment,
      ),
    ).trim(),
    agentId: lastCoworker ? chipAgentId(lastCoworker.value) : null,
    crewTemplateId:
      crewChips.at(-1)?.value.slice(CREW_CHIP_PREFIX.length) ?? null,
    commandIds: commandChips.map((chip) => chip.value),
    isEmpty: isSegmentsEmpty(segments),
    attachments,
    ...(files.length > 0 ? { files: [...files] } : {}),
  };
}

/**
 * Words that left the box and are going back into it, with the `@` they were addressed with as a chip
 * again. A draft's text has the chip flattened to `@Agent`, and put back as text it no longer
 * addresses anybody: sent again, the message could go to somebody else.
 */
export function readdressed(
  words: string,
  to: { id: string; name: string } | undefined,
): string | Segment[] {
  const at = to ? words.lastIndexOf(`@${to.name}`) : -1;
  if (!to || at < 0) return words;
  const before = words.slice(0, at);
  const after = words.slice(at + 1 + to.name.length);
  return [
    ...(before ? [text(before)] : []),
    chip({ trigger: AGENT_TRIGGER, value: to.id, displayText: to.name }),
    ...(after ? [text(after)] : []),
  ];
}

/**
 * A pasted screenshot with no text is the whole feature: `isEmpty` only answers "is there text",
 * so an attachment alone must be enough to unlock Send rather than riding on top of it. An
 * upload still in flight holds the gate either way, since sending would race the file that has
 * not finished becoming a source yet.
 */
export function canSendDraft(draft: ComposerDraft): boolean {
  if (
    draft.attachments.some((attachment) => attachment.status === "uploading")
  ) {
    return false;
  }

  return (
    draft.attachments.length > 0 ||
    (draft.files?.length ?? 0) > 0 ||
    !draft.isEmpty
  );
}

/**
 * Collapse repeated mentions of one kind to the most recent of that kind, identity on no-op.
 *
 * A coworker and a crew can both be in the draft — "ask the crew, and 阿审 specifically" is a thing
 * a person means — so the single-answer rule runs per kind rather than across every `@` chip.
 * Position decides which one stays, because the same name can legitimately be picked twice.
 */
export function enforceSingleAgent(segments: Segment[]): Segment[] {
  const agentChips = getChipsByTrigger(segments, AGENT_TRIGGER);
  if (agentChips.length <= 1) {
    return segments;
  }

  const kindOf = (value: string) =>
    value.startsWith(CREW_CHIP_PREFIX) ? "crew" : "coworker";
  const lastOfKind = new Map<string, number>();
  segments.forEach((segment, position) => {
    if (segment.type === "chip" && segment.trigger === AGENT_TRIGGER) {
      lastOfKind.set(kindOf(segment.value), position);
    }
  });

  const kept = segments.filter((segment, position) => {
    if (segment.type !== "chip" || segment.trigger !== AGENT_TRIGGER) {
      return true;
    }
    return lastOfKind.get(kindOf(segment.value)) === position;
  });

  return mergeAdjacentTextSegments(kept);
}

/**
 * What a `/command` does once it has been picked from the dropdown.
 *
 * - `chip` keeps the chip in the message, so the runtime receives it as structured data.
 * - `prompt` expands into editable text, for the channel's seeded suggested prompts.
 * - `action` runs client-side and never reaches the runtime.
 *
 * prompt-area always resolves a dropdown selection into a chip, so `prompt` and `action` are
 * applied here on the next change instead of being special-cased inside the editor.
 */
export type CommandKind = "chip" | "prompt" | "action";

export type CommandOption = {
  id: string;
  name: string;
  description?: string;
  /** Defaults to `chip`. */
  kind?: CommandKind;
  /** Text substituted for the command when `kind` is `prompt`. */
  prompt?: string;
  /** Side effect run when `kind` is `action`. */
  run?: () => void;
};

export type AppliedCommands = {
  segments: Segment[];
  /** Actions to run after the new segments are committed to state. */
  actions: (() => void)[];
};

/**
 * Rewrites `prompt` and `action` command chips, leaving `chip` commands (and everything else)
 * alone. Side effects are returned rather than run so the transform stays pure and testable.
 */
export function applyCommandChips(
  segments: Segment[],
  commands: readonly CommandOption[],
): AppliedCommands {
  const byId = new Map(commands.map((command) => [command.id, command]));
  const actions: (() => void)[] = [];
  let changed = false;

  const rewritten = segments.flatMap<Segment>((segment) => {
    if (segment.type !== "chip" || segment.trigger !== COMMAND_TRIGGER) {
      return [segment];
    }

    const command = byId.get(segment.value);
    const kind = command?.kind ?? "chip";

    if (kind === "prompt") {
      changed = true;
      return command?.prompt ? [text(command.prompt)] : [];
    }

    if (kind === "action") {
      changed = true;
      if (command?.run) {
        actions.push(command.run);
      }
      return [];
    }

    return [segment];
  });

  return {
    segments: changed ? mergeAdjacentTextSegments(rewritten) : segments,
    actions,
  };
}

/*
 * 去连接、去申请授权之前记下的返回点，和离开对话时输入框里的草稿（settings consolidation §5.7.3；
 * 交付前审计 F10：切换到别的对话再回来，没发出的字和附件也要在）。
 *
 * 发送区状态行里的「去连接」「申请管理员授权」「去员工设置改」都会离开对话页，输入框跟着卸载。点之前先记一个
 * 返回点（`saveReturnPoint`），输入框卸载时看到返回点是自己这段对话的，就把没发出的字和已经传好的附件存下来
 * （`stashDraft`）；回到这段对话时输入框从存的草稿里接着写（`readStashedDraft`），并把返回点和草稿一起清掉。
 * 设置的外壳和应用页顶部读返回点，画「回到原来的对话」。
 *
 * 存在本标签页的 sessionStorage 里：去连接时可能要跳到应用方的授权页再回来，整页重新加载，内存里的东西会丢。
 * 存储读写可能抛错（隐私窗口、禁用了站点数据），那时退回到本页内存，同一次加载里照样能用。附件只存已经传好
 * 的（有服务器行的），还在上传的存不下来。
 */

export type ReturnPoint = { channelId: string };

export type StashedDraft = {
  segments: Segment[];
  attachments: Attachment[];
};

/** 隔离键：同时按站点来源、工作区与账号分开，避免换号时串读草稿或返回点。 */
export type DraftScope = {
  origin?: string | null;
  workspaceId?: string | null;
  accountId?: string | null;
};

const RETURN_POINT_KEY = "xiongbao:composer:return-point";
const DRAFT_KEY_PREFIX = "xiongbao:composer:draft:";
/** 返回点留这么久；过了还没回来，就不再提醒。 */
const KEEP_MS = 60 * 60 * 1000;
/**
 * 草稿留这么久（交付前审计 F10：切换对话不丢草稿）。比服务器清理没发出附件的 24 小时窗口短得多，
 * 带回来的附件行还在。
 */
const DRAFT_KEEP_MS = 12 * 60 * 60 * 1000;

/** 存储不可用时的退路，只活在这次页面加载里。 */
const memory = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function currentOrigin(): string {
  try {
    if (typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin;
    }
  } catch {
    // 非浏览器环境。
  }
  return "default";
}

function scopePrefix(scope?: DraftScope): string | null {
  const accountId = scope?.accountId?.trim();
  if (!accountId) return null;
  const origin = scope?.origin?.trim() || currentOrigin();
  const workspace = scope?.workspaceId?.trim() || "default";
  return [origin, workspace, accountId].map(encodeURIComponent).join(":");
}

function returnPointKey(scope?: DraftScope): string {
  const prefix = scopePrefix(scope);
  return prefix ? `${RETURN_POINT_KEY}:scoped:${prefix}` : RETURN_POINT_KEY;
}

function draftKey(channelId: string, scope?: DraftScope): string {
  const prefix = scopePrefix(scope);
  return prefix
    ? `${DRAFT_KEY_PREFIX}scoped:${prefix}:${encodeURIComponent(channelId)}`
    : DRAFT_KEY_PREFIX + channelId;
}

function writeItem(key: string, value: string): void {
  // 存储写得进去就只放存储里：内存里不再留一份，清掉存储就真的清掉了。
  const store = storage();
  if (store) {
    try {
      store.setItem(key, value);
      memory.delete(key);
      return;
    } catch {
      // 写不进去（满了、被禁用），退到内存。
    }
  }
  memory.set(key, value);
}

function readItem(key: string): string | null {
  try {
    const stored = storage()?.getItem(key);
    if (stored != null) return stored;
  } catch {
    // 读内存里的。
  }
  return memory.get(key) ?? null;
}

function removeItem(key: string): void {
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // 内存里的已经删了。
  }
}

/** 读一条带时间的记录；坏的、过期的当没有，并顺手删掉。 */
function readFresh<T>(key: string, keepMs = KEEP_MS): T | null {
  const raw = readItem(key);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { savedAt?: unknown; value?: T };
    if (
      typeof parsed.savedAt === "number" &&
      Date.now() - parsed.savedAt <= keepMs &&
      parsed.value !== undefined
    )
      return parsed.value;
  } catch {
    // 坏记录，删掉。
  }
  removeItem(key);
  return null;
}

function writeFresh(key: string, value: unknown): void {
  writeItem(key, JSON.stringify({ savedAt: Date.now(), value }));
}

/** 离开对话页去连接、去申请授权之前调：记下要回到哪段对话。 */
export function saveReturnPoint(channelId: string, scope?: DraftScope): void {
  writeFresh(returnPointKey(scope), { channelId } satisfies ReturnPoint);
}

/** 看一眼返回点，不清掉。连接页和应用页画「回到原来的对话」用。 */
export function peekReturnPoint(scope?: DraftScope): ReturnPoint | null {
  const point = readFresh<ReturnPoint>(returnPointKey(scope));
  return point && typeof point.channelId === "string" && point.channelId
    ? { channelId: point.channelId }
    : null;
}

/** 取走返回点：回到了那段对话，或者点了「回到原来的对话」。 */
export function takeReturnPoint(scope?: DraftScope): ReturnPoint | null {
  const point = peekReturnPoint(scope);
  removeItem(returnPointKey(scope));
  return point;
}

/**
 * 存下一段对话没发出的草稿。没有字也没有附件就不存（并清掉旧的）。还在上传的附件存不下来，只存传好的。
 */
export function stashDraft(
  channelId: string,
  draft: StashedDraft,
  scope?: DraftScope,
): void {
  const key = draftKey(channelId, scope);
  const attachments = draft.attachments.filter(
    (attachment) => attachment.status !== "uploading",
  );
  if (isSegmentsEmpty(draft.segments) && attachments.length === 0) {
    removeItem(key);
    return;
  }
  writeFresh(key, {
    segments: draft.segments,
    attachments,
  } satisfies StashedDraft);
}

/** 读这段对话存下的草稿，不清掉（React 可能把初始化跑两遍）。清掉用 `clearStashedDraft`。 */
export function readStashedDraft(
  channelId: string,
  scope?: DraftScope,
): StashedDraft | null {
  const draft = readFresh<StashedDraft>(
    draftKey(channelId, scope),
    DRAFT_KEEP_MS,
  );
  if (!draft || !Array.isArray(draft.segments)) return null;
  return {
    segments: draft.segments,
    attachments: Array.isArray(draft.attachments) ? draft.attachments : [],
  };
}

export function clearStashedDraft(channelId: string, scope?: DraftScope): void {
  removeItem(draftKey(channelId, scope));
}
