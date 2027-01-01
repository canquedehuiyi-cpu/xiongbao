import type { Attachment } from "@copilotkit/react-core/v2";
import type { QueuedMessage } from "@/components/channels/composer/queue";
import {
  classifySendFailure,
  DISCONNECTED_UNSENT_REASON,
} from "@/components/channels/composer/queue-recovery";
import {
  checkSessionIfRefused,
  onSessionEvent,
} from "@/lib/auth/session-watch";
import { client, RequestError } from "@/lib/client";
import { newId } from "@/lib/new-id";
import { rememberForSession } from "@/lib/session-memory";

/**
 * 人按了发送、还没确认送到的话。断网、账号断开、登录失效、切到别的对话、关掉页面，都不能让一句话悄悄没了。
 *
 * 一句话离开输入框就记在这里（原文、技能、附件、交给谁、用哪些编号发过），确认送到了才删。记在浏览器里，一条一个
 * 键，键里有账号和对话：换了账号读不到，也列不出来。关掉窗口、退出登录以后再回来，仍然在。
 *
 * **从不自己重发。** 没听到回音的，先问服务器收到没有（`POST /api/channels/:id/taken`，
 * `server/src/channels/taken.ts`）：收到了就删，没收到才给「重新发送」，由本人按；说不准的照实说，让人先看一眼。
 * 按下以后还要再问一次，所以同一件事不会因为重发做两遍。
 *
 * 几个窗口共用这一份。正在发、正排着队的归开着的那一页拿着（`holder`，定时报到），别的窗口不列它，免得两边各发
 * 一遍；那一页走了或者没了声音，就放给别人。
 */

/** 一句话属于谁、哪段对话。 */
export type UnsentPlace = {
  accountId: string;
  workspaceId?: string | null;
  channelId: string;
  /** 不知道是谁、或者还没有对话：只记在这一页里，页面走了就没了，也没法问服务器。 */
  pageOnly?: boolean;
};

export type UnsentMessage = QueuedMessage & {
  status: NonNullable<QueuedMessage["status"]>;
  /** 第一次离开输入框的时间，也是排列的次序。 */
  at: number;
  /** 发出去时用过的消息编号，按先后。空的就是一次也没发过。 */
  sentAs: readonly string[];
  /** 发出去不带编号的（启动群组流程），没听到回音也没法问：要对人说的话。 */
  untraceable?: string;
  /** 每次重发都用 `sentAs` 里最后那个编号（`not-started.ts`）：别处发过了，一问就知道。 */
  sameId?: boolean;
  /** 还没有对话的（`unstarted.ts`）：「发给」里选了谁，按顺序；空的是交给系统挑。 */
  to?: readonly string[];
  /** 同上：随它选的文件叫什么。文件本身在 `kept-files.ts`，那时还没有地方可传。 */
  files?: readonly string[];
};

type Stored = {
  place: { accountId: string; workspaceId: string; channelId: string };
  message: UnsentMessage;
  holder: { page: string; at: number } | null;
};

const PREFIX = "xiongbao:unsent:";
/** 和服务器给登不进来的人留附件的时间一样长（`scripts/cull-staged-attachments.ts`）。 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** 拿着的那一页隔多久报到一次。后台窗口的定时器最慢一分钟一次，所以过了一分半还没声音才算没了。 */
const REPORT_MS = 20_000;
const SILENT_MS = 100_000;

export const LEFT_BEHIND_REASON =
  "离开这段对话时它还排着队，没有发出去。原文和附件都在。";
export const NOT_TAKEN_REASON = "没有送到，员工没有看到。原文和附件都在。";
export const UNCLEAR_REASON =
  "说不准员工看到没有。先看一眼对话里有没有它、做了没有，再决定要不要重新发送。";
export const ASKING_REASON = "正在确认有没有送到…";
export const UNREACHABLE_REASON = "暂时连不上，连上以后再确认有没有送到。";

/** 还没有对话的话记在这里，`channelId` 的位置写它。 */
export const NOWHERE = "new";

/** 存储不可用时、以及只记在这一页的，放在这里。 */
const memory = new Map<string, string>();
const page = newId();
const PAGE_PREFIX = `${PREFIX}${encodeURIComponent(`page-${page}`)}:`;
/** 这一页拿着的键。 */
const holding = new Set<string>();
const listeners = new Set<() => void>();
let reporting: ReturnType<typeof setInterval> | undefined;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function prefixOf(place: UnsentPlace): string {
  return `${PREFIX}${[
    place.pageOnly ? `page-${page}` : place.accountId,
    place.workspaceId?.trim() || "default",
    place.channelId,
  ]
    .map(encodeURIComponent)
    .join(":")}:`;
}

const keyOf = (place: UnsentPlace, id: string) =>
  prefixOf(place) + encodeURIComponent(id);

function read(key: string): Stored | null {
  let raw = memory.get(key) ?? null;
  try {
    raw ??= storage()?.getItem(key) ?? null;
  } catch {
    // 读不到就当没有。
  }
  if (raw === null) return null;
  try {
    const stored = JSON.parse(raw) as Stored;
    if (
      isMessage(stored.message) &&
      Date.now() - stored.message.at <= KEEP_MS &&
      typeof stored.place?.accountId === "string" &&
      typeof stored.place.channelId === "string"
    )
      return stored;
  } catch {
    // 坏的，删掉。
  }
  drop(key);
  return null;
}

function write(key: string, stored: Stored, pageOnly: boolean): void {
  const raw = JSON.stringify(stored);
  if (!pageOnly) {
    try {
      const store = storage();
      if (store) {
        store.setItem(key, raw);
        memory.delete(key);
        return;
      }
    } catch {
      // 满了、被禁用：退到这一页的内存里。
    }
  }
  memory.set(key, raw);
}

function drop(key: string): void {
  memory.delete(key);
  holding.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // 内存里的已经删了。
  }
}

function keysUnder(prefix: string): string[] {
  const keys = new Set([...memory.keys()].filter((k) => k.startsWith(prefix)));
  try {
    const store = storage();
    for (let index = 0; index < (store?.length ?? 0); index++) {
      const key = store?.key(index);
      if (key?.startsWith(prefix)) keys.add(key);
    }
  } catch {
    // 只有内存里的。
  }
  return [...keys];
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function isAttachment(value: unknown): value is Attachment {
  const item = value as Partial<Attachment> | null;
  const source = item?.source as
    | { type?: unknown; value?: unknown }
    | undefined;
  return (
    typeof item?.id === "string" &&
    typeof item.type === "string" &&
    typeof source?.type === "string" &&
    typeof source.value === "string"
  );
}

const STATUSES = ["queued", "sending", "checking", "unsent", "unknown"];

function isMessage(value: unknown): value is UnsentMessage {
  const item = value as Partial<UnsentMessage> | null;
  return (
    typeof item?.id === "string" &&
    typeof item.text === "string" &&
    typeof item.at === "number" &&
    STATUSES.includes(item.status as string) &&
    strings(item.commandIds) &&
    strings(item.sentAs) &&
    Array.isArray(item.attachments) &&
    item.attachments.every(isAttachment)
  );
}

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** 有变化就叫一声：这一页改的、别的窗口改的都算。 */
export function watchUnsent(listener: () => void): () => void {
  settleIn();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 别的窗口改了要知道，这一页要走时把拿着的放下。每次用到都挂一遍：同一个函数，浏览器只认一次。 */
function settleIn(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("storage", onStorage);
  window.addEventListener("pagehide", onPageHide);
  onSessionEvent(onSession);
}
const onStorage = (event: StorageEvent) => {
  if (event.key === null || event.key.startsWith(PREFIX)) changed();
};
const onPageHide = () => letGo(LEFT_BEHIND_REASON);
const onSession = () => letGo(DISCONNECTED_UNSENT_REASON);

/**
 * 这一页要走了：排着队的不会再自己发出去，正在发的没人等回音了。都放下，下次打开这段对话时列出来。整页离开时
 * React 不卸载，所以不能等组件自己收尾。
 */
function letGo(reason: string): void {
  for (const key of [...holding]) {
    const stored = read(key);
    if (stored?.holder?.page === page)
      write(key, released(stored, reason), key.startsWith(PAGE_PREFIX));
  }
  holding.clear();
  report();
  changed();
}

// 在这一页退出登录不重新加载页面：拿着的一样要放下，原来的人再登录回来才看得到；没有主人的不留给下一个人。
rememberForSession(() => {
  letGo(LEFT_BEHIND_REASON);
  for (const key of keysUnder(PAGE_PREFIX)) drop(key);
});

function released(stored: Stored, reason = LEFT_BEHIND_REASON): Stored {
  const { message } = stored;
  return {
    ...stored,
    holder: null,
    message:
      message.status === "queued"
        ? {
            ...message,
            status: "unsent",
            reason,
          }
        : message,
  };
}

function report(): void {
  if (holding.size === 0) {
    clearInterval(reporting);
    reporting = undefined;
    return;
  }
  reporting ??= setInterval(() => {
    for (const key of [...holding]) {
      const stored = read(key);
      if (stored?.holder?.page === page)
        write(
          key,
          { ...stored, holder: { page, at: Date.now() } },
          key.startsWith(PAGE_PREFIX),
        );
      else holding.delete(key);
    }
    report();
    // 拿着某一条的窗口没了声音，浏览器不会来说：顺便看一眼，排在它后面的才有人去问。
    changed();
  }, REPORT_MS);
}

/** 记下（或者改掉）一句话。`held` 是这一页正拿着它：排着队，或者正在发。 */
export function keepUnsent(
  place: UnsentPlace,
  message: UnsentMessage,
  held = message.status === "queued" || message.status === "sending",
): void {
  settleIn();
  const key = keyOf(place, message.id);
  write(
    key,
    {
      place: {
        accountId: place.accountId,
        workspaceId: place.workspaceId?.trim() || "default",
        channelId: place.channelId,
      },
      message,
      holder: held ? { page, at: Date.now() } : null,
    },
    place.pageOnly === true,
  );
  if (held) holding.add(key);
  else holding.delete(key);
  report();
  changed();
}

/** 把对话里写着没交给员工的那句拿出来，当作一条没发出去的。已经拿出来过（别的窗口也算）就用那一条。 */
export function takeUpUnsent(place: UnsentPlace, message: UnsentMessage): void {
  if (read(keyOf(place, message.id)) === null)
    keepUnsent(place, message, false);
}

/** 送到了，或者本人不要了。附件在服务器上的那一行由调用的人管。 */
export function forgetUnsent(place: UnsentPlace, id: string): void {
  drop(keyOf(place, id));
  report();
  changed();
}

/** 对话页自己问到的：这几个编号送到了，不用等下一次问。 */
export function forgetArrived(
  place: UnsentPlace,
  taken: readonly string[],
): void {
  for (const message of unsentAt(place))
    if (message.sentAs.some((id) => taken.includes(id)))
      forgetUnsent(place, message.id);
}

/** 对话删掉了，或者本人一条也不要了。 */
export function forgetUnsentAt(place: UnsentPlace): void {
  for (const key of keysUnder(prefixOf(place))) drop(key);
  report();
  changed();
}

/** 离开一段对话：还排着队的不会再自己发，改成没发出去，留着。 */
export function leaveUnsent(place: UnsentPlace, id: string): void {
  const key = keyOf(place, id);
  const stored = read(key);
  if (stored?.holder?.page !== page) return;
  write(key, released(stored), place.pageOnly === true);
  holding.delete(key);
  report();
  changed();
}

/** 由这一页拿着：别处不再列它。已经没有了，或者别的窗口正拿着，就拿不到。 */
export function holdUnsent(place: UnsentPlace, id: string): boolean {
  if (!claim(place, id)) return false;
  changed();
  return true;
}

/** 同上，这一页上画着的先不动：重新发送前问的那一下，那一条还在原处。 */
function claim(place: UnsentPlace, id: string): boolean {
  const key = keyOf(place, id);
  const stored = read(key);
  if (!stored || (isHeld(stored) && stored.holder?.page !== page)) return false;
  write(
    key,
    { ...stored, holder: { page, at: Date.now() } },
    place.pageOnly === true,
  );
  holding.add(key);
  report();
  return true;
}

/** 自己拿着的不看时间：电脑睡了一会儿，这一页还在。 */
const isHeld = ({ holder }: Stored) =>
  holder !== null &&
  (holder.page === page || Date.now() - holder.at < SILENT_MS);

/** 这段对话里这一页正拿着的。电脑睡着时别的窗口可能已经接过去发了，那样的这里就不能再发。 */
export function heldHere(place: UnsentPlace): Set<string> {
  return new Set(
    keysUnder(prefixOf(place)).flatMap((key) => {
      const stored = read(key);
      return stored?.holder?.page === page ? [stored.message.id] : [];
    }),
  );
}

/** 没人拿着的一条，现在算什么。拿着它的那一页没了声音时，存的还是它走之前的样子。 */
function asFound(stored: Stored): UnsentMessage {
  const { message } = released(stored);
  if (message.status !== "sending") return message;
  if (message.untraceable)
    return { ...message, status: "unknown", reason: message.untraceable };
  return message.sentAs.length > 0
    ? { ...message, status: "checking", reason: ASKING_REASON }
    : { ...message, status: "unsent", reason: NOT_TAKEN_REASON };
}

/** 这段对话里没发出去的、说不准的，先发的在前。正排着队、正在发的不在里面。 */
export function unsentAt(place: UnsentPlace): UnsentMessage[] {
  return keysUnder(prefixOf(place))
    .flatMap((key) => {
      const stored = read(key);
      if (!stored || isHeld(stored)) return [];
      const { hereOnly: _, ...message } = asFound(stored);
      // 存没存进浏览器，读的时候看，不信写下的。
      return memory.has(key) ? { ...message, hereOnly: true } : message;
    })
    .sort((a, b) => a.at - b.at);
}

/** 浏览器没存下、只在这一页里的：关掉页面就没了。还不知道是谁的那一会儿不算，认出来以后会再存。 */
export const isHereOnly = (place: UnsentPlace, id: string): boolean =>
  !place.pageOnly && memory.has(keyOf(place, id));

/** 一个人在哪几段对话里有没发出去的，各有几条。首页用它带人回去。`asking`：那几条都还在确认有没有送到。 */
export function unsentPlaces(
  accountId: string,
): { channelId: string; count: number; asking?: true }[] {
  const counts = new Map<string, number>();
  const settled = new Set<string>();
  for (const key of keysUnder(`${PREFIX}${encodeURIComponent(accountId)}:`)) {
    const stored = read(key);
    if (!stored || isHeld(stored)) continue;
    const { channelId } = stored.place;
    // 还没有对话的另有列法（`unstarted.ts`）。
    if (channelId === NOWHERE) continue;
    counts.set(channelId, (counts.get(channelId) ?? 0) + 1);
    if (asFound(stored).status !== "checking") settled.add(channelId);
  }
  return [...counts].map(([channelId, count]) => ({
    channelId,
    count,
    ...(settled.has(channelId) ? {} : { asking: true as const }),
  }));
}

/** 附件在服务器上的编号。没传完的没有。 */
export function attachmentRow(attachment: Attachment): string | undefined {
  const id = (attachment.metadata as { attachmentId?: unknown } | undefined)
    ?.attachmentId;
  return typeof id === "string" ? id : undefined;
}

type Taken = {
  running: boolean;
  taken: string[];
  unclear: boolean;
  gone: string[];
  /** 已经到了服务器、正在准备或刚开工，还没落库的。升级时旧的进程不答这一项。 */
  arriving?: string[];
};

/** 问服务器：这些编号收到没有，这些附件还在不在，现在有没有一轮在跑。只问，不改。 */
export async function askTaken(
  channelId: string,
  asked: { ids: readonly string[]; since: number; files?: readonly string[] },
): Promise<Taken> {
  try {
    const response = await client(
      `/api/channels/${encodeURIComponent(channelId)}/taken`,
      {
        method: "POST",
        body: {
          ids: asked.ids.slice(-100),
          since: asked.since,
          files: (asked.files ?? []).slice(0, 200),
        },
        fallback: UNREACHABLE_REASON,
        signal: AbortSignal.timeout(10_000),
      },
    );
    return (await response.json()) as Taken;
  } catch (error) {
    checkSessionIfRefused(error);
    throw error;
  }
}

/** 问过以后的结果。编号都是消息在对话里的编号（`sentAs`），对话页拿它去找自己画的那一条。 */
export type Settled = {
  /** 已经送到的。 */
  taken: string[];
  /** 确定没有送到的，和说不准的：对话页上不该再当作说过的话画着。 */
  missing: string[];
  /** 还在确认的，和那句话是什么时候发的。 */
  waiting: { id: string; since: number }[];
  /** 送到了的、还在确认的，有一轮正在服务器上跑，多半就是它。 */
  running: boolean;
  /** 服务器上这段对话什么都没在跑。在跑的是别的一轮时，两样都是 false。 */
  idle: boolean;
  /** 只是排着的那一句在等：别处的一轮还在跑，不是这一页断了线。 */
  elsewhere?: true;
};

const NOTHING: Settled = {
  taken: [],
  missing: [],
  waiting: [],
  running: false,
  idle: false,
};

/** 这段对话服务器上已经没有了，或者不再给这个人看：什么都不用等了。 */
export const CONVERSATION_GONE: Settled = { ...NOTHING, idle: true };

/**
 * 服务器这一次怎么说这几个编号。不答 `arriving` 的（升级时旧的进程），有一轮在跑就当它正在路上：宁可多等一会儿，
 * 不能请人再发一遍。答了又不在里面的，在跑的是别的一轮：不用等它，更不该请人去停它。
 */
function standing(answer: Taken, ids: readonly string[]) {
  const arriving = answer.arriving ?? (answer.running ? ids : []);
  return {
    taken: ids.some((id) => answer.taken.includes(id)),
    arriving: ids.some((id) => arriving.includes(id)),
    /** 没有送到，说得准。 */
    missing:
      !answer.unclear && (!answer.running || answer.arriving !== undefined),
  };
}

/**
 * 对话页正等着的那几条，直接问服务器。不看也不改存着的那几行：另一个窗口先问到了、本人把那一行移除了，行就没了，
 * 那一轮可能还在做。
 */
export async function askAfter(
  channelId: string,
  awaited: ReadonlyMap<string, number>,
): Promise<Settled> {
  const answer = await askTaken(channelId, {
    ids: [...awaited.keys()],
    since: Math.min(Date.now(), ...awaited.values()),
  });
  const settled: Settled = {
    taken: [],
    missing: [],
    waiting: [],
    running: false,
    idle: !answer.running,
  };
  for (const [id, since] of awaited) {
    const found = standing(answer, [id]);
    if (found.taken) settled.taken.push(id);
    else if (found.arriving) settled.waiting.push({ id, since });
    // 说不准、又什么都没在跑：不再等，也不当作说过的话画着，和 `settleUnsent` 一样。
    else if (found.missing || !answer.running) settled.missing.push(id);
  }
  settled.running =
    answer.running && settled.taken.length + settled.waiting.length > 0;
  return settled;
}

/** 隔一会儿问一次这几条，直到服务器上这段对话什么都没在跑。连不上就接着等。 */
export function untilOver(
  channelId: string,
  asked: ReadonlyMap<string, number>,
  tell: (settled: Settled) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = async () => {
    const answer = await askAfter(channelId, asked).catch((error) =>
      error instanceof RequestError && error.status === 404
        ? CONVERSATION_GONE
        : undefined,
    );
    if (stopped) return;
    if (!answer?.idle) timer = setTimeout(() => void look(), 5_000);
    if (answer) tell(answer);
  };
  void look();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * 问一遍，把结果写回去。`only` 只问这几条；不给就是这段对话里没人拿着的全部。问不到时抛出，由调用的人决定怎么说。
 */
export async function settleUnsent(
  place: UnsentPlace,
  only?: readonly string[],
): Promise<Settled> {
  const asking = (
    only
      ? only.flatMap((id) => {
          const stored = read(keyOf(place, id));
          return stored ? [asFound({ ...stored, holder: null })] : [];
        })
      : unsentAt(place)
  ).filter(
    (message) =>
      message.sentAs.length > 0 ||
      message.attachments.some((file) => attachmentRow(file) !== undefined),
  );
  if (place.pageOnly || asking.length === 0) return NOTHING;
  const ids = asking.flatMap((message) => message.sentAs);
  const answer = await askTaken(place.channelId, {
    ids,
    since: Math.min(...asking.map((message) => message.at)),
    files: asking.flatMap((message) =>
      message.attachments.flatMap((file) => attachmentRow(file) ?? []),
    ),
  });
  const gone = new Set(answer.gone);
  const settled: Settled = {
    taken: [],
    missing: [],
    waiting: [],
    running: false,
    idle: !answer.running,
  };
  for (const message of asking) {
    // 问的这一会儿，本人可能已经删掉它，别的窗口可能已经在重发。
    const now = read(keyOf(place, message.id));
    if (!now || (!only && isHeld(now))) continue;
    const found = standing(answer, message.sentAs);
    if (found.taken) {
      settled.taken.push(...message.sentAs);
      settled.running = answer.running;
      forgetUnsent(place, message.id);
      continue;
    }
    const left = message.attachments.filter(
      (file) => !gone.has(attachmentRow(file) ?? ""),
    );
    const lost = [
      ...(message.lostFiles ?? []),
      ...message.attachments
        .filter((file) => !left.includes(file))
        .map((file) => file.filename ?? "附件"),
    ];
    const { status, reason } = message;
    // 确定没送到的，只有服务器说「在路上」才改口；别的一轮在跑，不算。
    const verdict: Pick<UnsentMessage, "status" | "reason"> = found.arriving
      ? { status: "checking", reason: ASKING_REASON }
      : status === "unsent" || message.untraceable
        ? { status, reason }
        : found.missing
          ? { status: "unsent", reason: NOT_TAKEN_REASON }
          : !answer.running || status === "unknown"
            ? { status: "unknown", reason: UNCLEAR_REASON }
            : { status: "checking", reason: ASKING_REASON };
    if (verdict.status === "checking") {
      settled.running = true;
      settled.waiting.push(
        ...message.sentAs.map((id) => ({ id, since: message.at })),
      );
    } else settled.missing.push(...message.sentAs);
    keepUnsent(place, {
      ...message,
      ...verdict,
      attachments: left,
      ...(lost.length > 0 ? { lostFiles: lost } : {}),
    });
  }
  return settled;
}

/**
 * 隔一会儿问一次，直到没有「正在确认」的。打开对话时先问一遍：说不准的这时可能已经清楚了，附件也可能已经过期。
 */
export function keepAsking(
  place: UnsentPlace,
  tell: (settled: Settled) => void,
): () => void {
  if (place.pageOnly) return () => undefined;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let rounds = 0;
  // 打开时还在确认的，和从这一页发出去的一样：这时排在它后面的等它。
  for (const { id, status, sentAs } of unsentAt(place)) {
    const as = sentAs.at(-1);
    if (status === "checking" && as !== undefined)
      sentFrom(place.channelId).set(id, as);
  }
  const waiting = () =>
    unsentAt(place).some((message) => message.status === "checking");
  const look = async (first = false) => {
    clearTimeout(timer);
    timer = undefined;
    if (over || busy || (!first && !waiting())) return;
    busy = true;
    try {
      tell(await settleUnsent(place));
    } catch (error) {
      // 对话读不到了（删了、不再给看）：问不出来，不再问。
      const found = !(error instanceof RequestError && error.status === 404);
      for (const message of unsentAt(place))
        if (message.status === "checking" && !found)
          keepUnsent(place, {
            ...message,
            status: "unknown",
            reason: UNCLEAR_REASON,
          });
        else if (
          message.status === "checking" &&
          message.reason !== UNREACHABLE_REASON
        )
          keepUnsent(place, { ...message, reason: UNREACHABLE_REASON });
    } finally {
      busy = false;
      rounds += 1;
      next();
    }
  };
  const next = () => {
    if (over || busy || timer !== undefined || !waiting()) return;
    timer = setTimeout(() => void look(), rounds < 4 ? 5_000 : 15_000);
  };
  const online = () => void look();
  window.addEventListener("online", online);
  const off = watchUnsent(next);
  void look(true);
  return () => {
    over = true;
    clearTimeout(timer);
    window.removeEventListener("online", online);
    off();
  };
}

/** 刚离开输入框的一条。 */
export function newUnsent(
  message: Pick<UnsentMessage, "text"> & Partial<UnsentMessage>,
): UnsentMessage {
  return {
    id: newId(),
    commandIds: [],
    attachments: [],
    status: "sending",
    at: Date.now(),
    sentAs: [],
    ...message,
  };
}

/** 一次发送用的编号。走别的编号的（回答员工的提问，编号跟着问题走）用 `as` 说一声。 */
export type Sending = {
  readonly id: string;
  /** 以前没发成的那几次用过的编号：上次是回答哪个问题，看它就知道。 */
  readonly before: readonly string[];
  as(id: string): void;
};

/**
 * 每段对话里从这一页发出去（或者打开时还在确认）、还不知道送到的是哪几条，各用的哪个编号。从哪儿发的都算：输入框、通话、卡片上的按钮、
 * 新对话的第一句。
 */
const sentFromHere = new Map<string, Map<string, string>>();
function sentFrom(channelId: string): Map<string, string> {
  const sent = sentFromHere.get(channelId) ?? new Map<string, string>();
  sentFromHere.set(channelId, sent);
  return sent;
}

/** 每段对话里，这一页知道做完了的那几轮，各是哪个编号的一句叫起来的。 */
const wentThrough = new Map<string, Set<string>>();
const NONE: ReadonlySet<string> = new Set();
export const turnsThrough = (channelId: string): ReadonlySet<string> =>
  wentThrough.get(channelId) ?? NONE;

/** 这个编号的一句，员工接下做完了：本人已经往下走了，以前没送到的那些不再拦着后面的。没收下的不算，照样拦着。 */
export function turnWentThrough(channelId: string, sentAs: string): void {
  wentThrough.set(channelId, new Set([...turnsThrough(channelId), sentAs]));
  const sent = sentFromHere.get(channelId);
  for (const [id, as] of sent ?? []) if (as !== sentAs) sent?.delete(id);
  takenOver.delete(channelId);
}

/**
 * 每段对话里，员工接下了、可是没做到头就被别处的一句顶掉了的那几轮，各是哪个编号的一句、什么时候说的。顶掉它的那一轮可能还在做，
 * 这一页看不见，排着的要先问过。
 */
const takenOver = new Map<string, Map<string, number>>();
export const turnsTakenOver = (
  channelId: string,
): ReadonlyMap<string, number> => takenOver.get(channelId) ?? NOTHING_OVER;
const NOTHING_OVER: ReadonlyMap<string, number> = new Map();
export function turnTakenOver(
  channelId: string,
  sentAs: string,
  at: number,
): void {
  takenOver.set(
    channelId,
    new Map([...turnsTakenOver(channelId), [sentAs, at]]),
  );
}
/** 问过了：这段对话里什么都没在跑。 */
export const nothingTakenOver = (channelId: string): void => {
  takenOver.delete(channelId);
};

/**
 * 排着的这一句还不能自己走：比它先打的这几句没送到，或者说不准。等它们送到了、删掉了，或者又做完了别的一轮。
 */
export function inFrontOf(place: UnsentPlace, id: string): UnsentMessage[] {
  const sent = sentFromHere.get(place.channelId);
  if (!sent?.size) return [];
  const at = read(keyOf(place, id))?.message.at ?? Number.POSITIVE_INFINITY;
  // 正拿在手里的也算：按了「重试」还在问的，别的窗口正在重发的。它们不在 `unsentAt` 里，可是还没有送到。
  return keysUnder(prefixOf(place)).flatMap((key) => {
    const message = read(key)?.message;
    return message !== undefined &&
      message.id !== id &&
      message.status !== "queued" &&
      sent.has(message.id) &&
      message.at <= at
      ? [message]
      : [];
  });
}

/** 这一条正在别的窗口手里。 */
export function inOtherHands(place: UnsentPlace, id: string): boolean {
  const stored = read(keyOf(place, id));
  return stored !== null && isHeld(stored) && stored.holder?.page !== page;
}

/** 这一页上还有排着队的。 */
const hasQueue = (place: UnsentPlace): boolean =>
  keysUnder(prefixOf(place)).some((key) => {
    const stored = read(key);
    return stored?.holder?.page === page && stored.message.status === "queued";
  });

/** 刚断的、服务器说没做成的，正在问它收到没有：这一会儿不接着发别的。 */
const beingAsked = new Map<string, number>();
export const isBeingAsked = (channelId: string): boolean =>
  (beingAsked.get(channelId) ?? 0) > 0;

/**
 * 把话发出去，从按下到有结果都记着。
 *
 * 成功就忘掉。失败分两种：服务器说清楚了的（拒绝了，或者这一轮出错收尾），`box` 那一条还给输入框，错误照旧抛出；
 * 没听到回音的，和账号断开的，一条都不还：留在这里，先问服务器收到没有，再告诉本人。还回输入框的话，人会以为没发，
 * 再按一次就是让员工做第二遍。后面还排着别的，也不还：还了就没有东西拦着后面的，员工会丢下这一句先做下一句。
 */
export async function sendUnsent(
  place: UnsentPlace,
  parts: readonly UnsentMessage[],
  send: (sending: Sending) => unknown,
  options: {
    /** 从输入框直接发的那一条，失败那一刻再问：输入框已经不在了就没有，留在这里。 */
    box?: () => string | undefined;
    /** 服务器按编号认重的（派给别的员工、群组）：重发用原来的编号。 */
    sameId?: boolean;
    tell?: (settled: Settled) => void;
  } = {},
): Promise<"sent" | "kept"> {
  const sent = sentFrom(place.channelId);
  let sending: readonly UnsentMessage[] = parts;
  const mark = (as: string) => {
    sending = parts.map((part) => ({
      ...part,
      status: "sending",
      sentAs: part.untraceable
        ? []
        : [...part.sentAs.filter((known) => known !== as), as],
    }));
    for (const part of sending) {
      sent.set(part.id, as);
      keepUnsent(place, part);
    }
  };
  const before = parts.flatMap((part) => part.sentAs);
  const last = before.at(-1);
  const same = options.sameId || parts.some((part) => part.sameId);
  const id = (same && last) || newId();
  mark(id);
  try {
    await send({ id, before, as: mark });
  } catch (error) {
    const failure = classifySendFailure(error);
    // 员工还忙着，没有接：它没有发过，不排在别的前面。
    if (failure.notNow) for (const part of parts) sent.delete(part.id);
    const stays =
      (failure.keep && !place.pageOnly) || (!failure.notNow && hasQueue(place));
    const box = stays ? undefined : options.box?.();
    if (box !== undefined) forgetUnsent(place, box);
    const kept = sending.filter((part) => part.id !== box);
    if (failure.outcome === "unknown" && !place.pageOnly)
      await ask(
        place,
        kept,
        failure.ended && !failure.accountCut ? failure.reason : undefined,
        options.tell,
      );
    else
      for (const part of kept)
        keepUnsent(place, {
          ...part,
          status: failure.outcome,
          reason: failure.reason,
        });
    if (box !== undefined) throw error;
    return "kept";
  }
  for (const part of sending) {
    sent.delete(part.id);
    forgetUnsent(place, part.id);
  }
  return "sent";
}

/** 没听到回音。多半一问就清楚了，先等这一下，免得「正在确认」一闪而过。 */
async function ask(
  place: UnsentPlace,
  parts: readonly UnsentMessage[],
  /** 服务器拒绝时说的原因：确实没收下的，写它。 */
  refused: string | undefined,
  tell: ((settled: Settled) => void) | undefined,
): Promise<void> {
  const ids = parts.map((part) => part.id);
  const { channelId } = place;
  let unreachable = false;
  beingAsked.set(channelId, (beingAsked.get(channelId) ?? 0) + 1);
  try {
    await Promise.race([
      settleUnsent(place, ids).then(
        // 答得慢、这里已经不等了，也要说。
        (settled) => tell?.(settled),
        () => {
          unreachable = true;
        },
      ),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
  } finally {
    beingAsked.set(channelId, (beingAsked.get(channelId) ?? 1) - 1);
  }
  for (const id of ids) {
    const stored = read(keyOf(place, id));
    if (stored?.message.status === "sending") {
      const found = asFound(stored);
      keepUnsent(place, {
        ...found,
        ...(unreachable && found.status === "checking"
          ? { reason: UNREACHABLE_REASON }
          : {}),
      });
    } else if (refused && stored?.message.reason === NOT_TAKEN_REASON)
      keepUnsent(place, { ...stored.message, reason: refused });
  }
}

/**
 * 本人按了「重新发送」。再问一次，确实该发才给出来，给出来时由这一页拿着（不发了要 `leaveUnsent`）；已经送到了、还在确认、连不上、或者刚发现附件没了，都给 null，
 * 那一条上写着为什么。
 */
export async function readyToResend(
  place: UnsentPlace,
  id: string,
  tell?: (settled: Settled) => void,
): Promise<UnsentMessage | null> {
  const before = unsentAt(place).find((message) => message.id === id);
  // 先拿住再问：两个窗口同时按，只有一个能往下走。
  if (!before || before.status === "checking" || !claim(place, id)) return null;
  let asked: Settled | undefined;
  try {
    asked = await settleUnsent(place, [id]);
  } catch {
    keepUnsent(place, {
      ...before,
      reason: `${before.status === "unknown" ? UNCLEAR_REASON : NOT_TAKEN_REASON}现在连不上，还没有重新发送。`,
    });
    return null;
  }
  tell?.(asked);
  leaveUnsent(place, id);
  const now = unsentAt(place).find((message) => message.id === id);
  if (!now || now.status !== before.status) return null;
  if ((now.lostFiles?.length ?? 0) !== (before.lostFiles?.length ?? 0))
    return null;
  if (!now.text.trim() && now.attachments.length === 0) return null;
  return claim(place, id) ? now : null;
}
