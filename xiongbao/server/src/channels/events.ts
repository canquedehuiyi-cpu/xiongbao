import { sql } from "drizzle-orm";
import postgres from "postgres";
import type { Database } from "../db/client";
import { runAsTenant } from "../tenant/context";
import type { ChannelWorkWire } from "./working";

/**
 * Live channel activity, from whoever ran an agent to everybody else in the channel.
 *
 * The person who ran it already has the reply and reports it over HTTP; this is the other direction,
 * telling the channel's other members that something was said. It is an optimisation and never a
 * source of truth: the roster query stays authoritative, and a client that misses events while
 * disconnected recovers by refetching on reconnect. Nothing may be knowable only through the socket.
 *
 * Delivery goes through Postgres rather than an in-process list, because an in-process list is
 * silently wrong the moment a second server instance exists: the writer is on one and the listener
 * on the other, and the message is never delivered.
 *
 * A NOTIFY is never replayed, so an announcement made while this subscription is down is gone. The
 * client's own "refetch on reconnect" does not cover it: the socket that dropped is this server's,
 * not the browser's. `resyncAll` is the signal that closes that gap.
 */

export const CHANNEL_ACTIVITY_TOPIC = "channel_activity";

/**
 * A system notification for an open page to show: a conversation's turn ended while the person was not
 * looking at it (`threads/turn-notice.ts`). The page shows it when it is itself out of sight, as it does
 * for a Bot's reply (`app/src/lib/notifications`), with `tag` and `path` as that notice takes them.
 */
export type RunNoticeWire = {
  /** The conversation it is about. The event's own `channelId` is empty, see {@link announceRunNotice}. */
  channelId: string;
  title: string;
  body: string;
  tag: string;
  path: string;
};

export type ChannelActivityEvent = {
  channelId: string;
  /** Who may receive it. Resolved by the writer, which already had to check membership. */
  memberIds: string[];
  lastMessage: string | null;
  lastMessageAt: string | null;
  lastMessageAgentId: string | null;
  /**
   * A Bot's reply, its first line as plain text: what a notification says when the reply lands while
   * XiongBao is out of sight. `lastMessage` runs every line into one. Only on a Bot's message.
   */
  firstLine?: string;
  /**
   * What the conversation is called now, on its own event: the sweep's summary, written seconds after
   * the activity it follows, or a rename. Null when a cleared name leaves it with no summary yet.
   */
  summary?: string | null;
  /** A person's first words, newly written, on its own event: the row's name until `summary`. */
  opening?: string;
  /** The channel is hidden from every member's roster. Absent on an ordinary activity event. */
  deleted?: true;
  /**
   * One member's pin, changed. Absent on an ordinary activity event.
   *
   * A pin lives on one membership row, so the writer names that member alone in `memberIds` and the
   * hub's delivery rule does the rest: nobody else in the channel hears a pin they did not make.
   */
  pinned?: boolean;
  /**
   * A turn started or ended in this channel. Absent on an ordinary activity event.
   *
   * Transient and message-less: it is never written to a table, only announced, so the roster can
   * show a working indicator for a headless turn — a handoff hop, a relay — that no browser
   * streams. A missed one costs at most a stuck-looking dot until the next real event, never data.
   */
  busy?: boolean;
  /**
   * The tenant's task board changed somewhere; refetch it.
   *
   * Same posture as `busy`: transient, never table-backed, cheap to miss. The approvals inbox and
   * the run machinery announce through it so a decision made in one window moves the board in
   * another within the second, without either window owning the truth.
   */
  taskUpdated?: true;
  /**
   * A conversation's turn ended while its person was away: a system notification for a page to show.
   * Alone on its event, addressed to the person and to no roster row (`announceRunNotice`).
   */
  runNotice?: RunNoticeWire;
  /**
   * A group's shared transcript changed without anybody saying anything (an external employee's
   * permission line, 外部员工 Task 12): its members read it again. Carries nothing else, and patches
   * no roster row.
   */
  groupTranscript?: true;
  /**
   * Everything this channel is waiting on right now: a Bot it asked, a routine firing into it.
   * Absent on an ordinary activity event.
   *
   * The WHOLE list, never a change to it, so the newest event is the answer and a missed one is
   * corrected by the next. Read from the queue and the run history at the moment of sending, which
   * is also what the roster and the channel read return. See `working.ts`.
   */
  work?: ChannelWorkWire[];
  /**
   * When `work` was read, by the database's clock: ISO-8601 in UTC to the microsecond, fixed width
   * so two compare as strings. Present whenever `work` is. Events
   * can arrive out of order across replicas, so a browser keeps the list with the latest stamp.
   */
  workAt?: string;
  /**
   * This person was just signed out everywhere: every live connection of theirs is closed rather than
   * told: the page's socket, an answer being written, a Bot's screen or terminal. Each is checked only
   * when it opens, so without this one stays up after its session is gone. Alone on its event
   * ({@link announceSessionEnded}); the page finds out why by asking who it is.
   */
  sessionEnded?: true;
};

/**
 * Tell every instance that a tenant's task board changed, so each one's sockets refetch it.
 *
 * Executed here, not merely built: drizzle's `execute` answers with a lazy query whose statement
 * runs only when `then` is called, so `void database.execute(...)` sends nothing at all — the board
 * moved on the instance that made the change and on no other. The returned promise settles once the
 * NOTIFY has been sent or has failed, and never rejects: a lost announcement leaves other
 * instances' boards stale until their next refetch, but loses no data, so the caller can fire and
 * forget it.
 *
 * `pg_notify` reads no table, so its frame grants and withholds nothing; the recipients are named by
 * `memberIds` alone. It still runs in the board owner's own frame, opened here: the projector
 * announces after its own frame has closed, from whatever frame its caller had (a background run may
 * have none), and a statement with no frame is refused before it is sent (G01-E). The failure line
 * carries the error's name and SQLSTATE, not its message, which can quote the statement and its
 * payload.
 */
export function announceTaskUpdate(
  database: Pick<Database, "execute">,
  tenantId: string,
): Promise<void> {
  const event = {
    channelId: "",
    memberIds: [tenantId],
    lastMessage: null,
    lastMessageAt: null,
    lastMessageAgentId: null,
    taskUpdated: true,
  } satisfies ChannelActivityEvent;
  const failed = (error: unknown) => {
    const code =
      typeof error === "object" &&
      error !== null &&
      typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;
    console.error(
      JSON.stringify({
        type: "task-board-announce-failed",
        tenantId,
        error: error instanceof Error ? error.name : typeof error,
        ...(code === undefined ? {} : { code }),
      }),
    );
  };
  try {
    // `then` is called inside the frame, so the statement starts while the frame is open.
    return runAsTenant(tenantId, () =>
      database
        .execute(
          sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(event)})`,
        )
        .then(() => undefined, failed),
    );
  } catch (error) {
    // Opening the frame or building the statement threw before there was a query to run.
    failed(error);
    return Promise.resolve();
  }
}

/**
 * Tell a person's open pages that a conversation's turn ended while they were away, for a system
 * notification (期九·五).
 *
 * Addressed to the person alone (`memberIds`), so nobody else in a shared channel hears it. The event's
 * own `channelId` is empty and the conversation rides in the notice: a page that does not know this
 * field reads an event with a real channel id as that row's new preview (a null message wipes it), while
 * one with none names no row and is dropped at worst with a refetch of the list. The page that knows it
 * must look at `runNotice` before anything else on the event.
 *
 * Unlike the other announcements this rejects when the NOTIFY cannot be sent, because the caller keeps a
 * count of the places it told. Runs in the person's frame, opened here.
 */
export function announceRunNotice(
  database: Pick<Database, "execute">,
  ownerUserId: string,
  notice: RunNoticeWire,
): Promise<void> {
  const event = {
    channelId: "",
    memberIds: [ownerUserId],
    lastMessage: null,
    lastMessageAt: null,
    lastMessageAgentId: null,
    runNotice: notice,
  } satisfies ChannelActivityEvent;
  return runAsTenant(ownerUserId, () =>
    database
      .execute(
        sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(event)})`,
      )
      .then(() => undefined),
  );
}

/**
 * Announce one event as it is, in the caller's frame (`pg_notify` reads no table; the recipients are
 * its `memberIds`). Never rejects: a lost announcement only leaves a screen stale until its next read.
 */
export function notifyChannelActivity(
  database: Pick<Database, "execute">,
  event: ChannelActivityEvent,
): Promise<void> {
  try {
    return database
      .execute(
        sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(event)})`,
      )
      .then(
        () => undefined,
        (error: unknown) =>
          console.error(
            JSON.stringify({
              type: "channel-activity-announce-failed",
              channelId: event.channelId,
              error: error instanceof Error ? error.name : typeof error,
            }),
          ),
      );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "channel-activity-announce-failed",
        channelId: event.channelId,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return Promise.resolve();
  }
}

const sessionEnded = (userId: string): ChannelActivityEvent => ({
  channelId: "",
  memberIds: [userId],
  lastMessage: null,
  lastMessageAt: null,
  lastMessageAgentId: null,
  sessionEnded: true,
});

/** Close every live connection this person has open, on every instance. Call it once their sessions are gone. */
export function announceSessionEnded(
  database: Pick<Database, "execute">,
  userId: string,
): Promise<void> {
  return runAsTenant(userId, () =>
    notifyChannelActivity(database, sessionEnded(userId)),
  );
}

/**
 * The same, as a statement of the transaction that takes their access away: sent when that commits, and
 * not at all when it does not. In the caller's frame.
 */
export async function endLiveConnections(
  transaction: Pick<Database, "execute">,
  userId: string,
): Promise<void> {
  await transaction.execute(
    sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(sessionEnded(userId))})`,
  );
}

/** "The roster you hold may be wrong." Carries no delta, because what was lost is not recoverable. */
export type ChannelResyncEvent = { resync: true };

const RESYNC_PAYLOAD = JSON.stringify({
  resync: true,
} satisfies ChannelResyncEvent);

type Send = (payload: string) => void;

/** 登录没了怎么断开它，以及它是凭哪次登录开的（{@link signInOf}）。没带登录的只听通知，不补查。 */
type Closable = { close: () => void; signIn?: Headers };

/** 开这条连接的请求里，认登录的那几个头。抄一份：连接升级以后，请求本身就不能再读了。 */
export function signInOf(headers: Headers): Headers {
  const kept = new Headers();
  for (const name of ["cookie", "authorization"]) {
    const value = headers.get(name);
    if (value !== null) kept.set(name, value);
  }
  return kept;
}

export type ChannelEventHub = {
  /**
   * 这次登录现在能不能开连接。不能的在门口就拒绝：先放进来再断开，开着的页面会当成是掉线，马上又来连，一秒两回。
   * 查不出来就放行，登记以后还会再问。
   */
  admits(userId: string, signIn: Headers): Promise<boolean>;
  /**
   * Attach a connection for a person, with how to close it when they are signed out and the sign-in it
   * was opened by. Returns the detach.
   */
  register(
    userId: string,
    send: Send,
    close?: () => void,
    signIn?: Headers,
  ): () => void;
  /** 别的连接（员工的屏幕和终端、正在写的回答）：不收消息，只在他的登录被收回时断开。答「不用管了」。 */
  closeOnSignOut(
    userId: string,
    close: () => void,
    signIn?: Headers,
  ): () => void;
  /**
   * 逐条再问一遍登录还在不在，不在的断开。{@link announceSessionEnded} 的通知只发一次，丢了不补（数据库断线、
   * 发的时候出错），所以每分钟和重新连上数据库时都问一遍。
   */
  recheckSignIns(): Promise<void>;
  /** Fan one event out to this instance's own connections. */
  deliver(event: ChannelActivityEvent): void;
  /** Tell every connection to refetch. Everybody, because the lost events named their own members. */
  resyncAll(): void;
  connectionCount(userId: string): number;
};

export function createChannelEventHub(
  /** 这次登录还在不在、是不是这个人。没给就只听通知；抛错当作不知道，连接留着，下一遍再问。 */
  signedIn?: (signIn: Headers, userId: string) => Promise<boolean>,
): ChannelEventHub {
  const connections = new Map<string, Set<Send>>();
  const owned = new Map<string, Set<Closable>>();
  let rechecking: Promise<void> | undefined;

  const end = ({ close }: Closable) => {
    try {
      close();
    } catch {
      // 正在关的，不耽误后面的。
    }
  };
  const recheck = async (userId: string, own: Closable) => {
    if (!signedIn || !own.signIn) return;
    const still = await signedIn(own.signIn, userId).catch(() => true);
    if (!still && owned.get(userId)?.has(own)) end(own);
  };

  const closeOnSignOut = (
    userId: string,
    close: () => void,
    signIn?: Headers,
  ) => {
    const own: Closable = { close, signIn };
    const all = owned.get(userId) ?? new Set();
    owned.set(userId, all.add(own));
    // 验过登录、还没登记上的这一会儿里登录被收回，通知就错过了，所以登记以后再问一次。
    void recheck(userId, own);
    return () => {
      all.delete(own);
      if (all.size === 0 && owned.get(userId) === all) owned.delete(userId);
    };
  };

  return {
    admits: async (userId, signIn) =>
      !signedIn || (await signedIn(signIn, userId).catch(() => true)),

    closeOnSignOut,

    recheckSignIns() {
      // 一条一条问，不跟正经请求抢连接；上一遍没问完就等它。
      rechecking ??= (async () => {
        for (const [userId, all] of [...owned])
          for (const own of [...all]) await recheck(userId, own);
      })().finally(() => {
        rechecking = undefined;
      });
      return rechecking;
    },

    register(userId, send, close, signIn) {
      const kept = close && closeOnSignOut(userId, close, signIn);
      const existing = connections.get(userId) ?? new Set<Send>();
      existing.add(send);
      connections.set(userId, existing);

      return () => {
        kept?.();
        const remaining = connections.get(userId);
        if (!remaining) return;
        remaining.delete(send);
        // Dropped entirely rather than left empty, so a long-lived process does not accumulate a
        // set per person who ever connected.
        if (remaining.size === 0) connections.delete(userId);
      };
    },

    deliver(event) {
      if (event.sessionEnded) {
        for (const userId of event.memberIds)
          for (const own of [...(owned.get(userId) ?? [])]) end(own);
        return;
      }
      for (const userId of event.memberIds) {
        for (const send of connections.get(userId) ?? []) {
          try {
            send(JSON.stringify(event));
          } catch {
            // A connection that cannot be written to is one that is closing. Its own close handler
            // detaches it; failing here would deny the event to everybody after it in the set.
          }
        }
      }
    },

    resyncAll() {
      for (const sends of connections.values()) {
        for (const send of sends) {
          try {
            send(RESYNC_PAYLOAD);
          } catch {
            // Closing, and detached by its own close handler. See `deliver`.
          }
        }
      }
    },

    connectionCount(userId) {
      return connections.get(userId)?.size ?? 0;
    },
  };
}

export type ChannelActivityListener = { stop: () => Promise<void> };

/** 多久把开着的连接都再问一遍登录还在不在。通知都收到时用不上它。 */
export const SIGN_IN_RECHECK_MS = 60_000;

/**
 * Listen for activity announced by any instance, including this one.
 *
 * On its own connection, because `LISTEN` holds one for the life of the subscription: taken from the
 * pool, it would be a connection the rest of the server never gets back.
 */
export async function startChannelActivityListener(
  databaseUrl: string,
  hub: ChannelEventHub,
  recheckMs = SIGN_IN_RECHECK_MS,
): Promise<ChannelActivityListener> {
  const connection = postgres(databaseUrl, { max: 1 });

  /*
   * `onlisten` fires on every establish, reconnects included — the same hook `policy-listener.ts`
   * uses to re-read its row. There is no row to re-read here, so the browsers are told to refetch
   * instead.
   *
   * The first establish is skipped so the message means one thing. It has no earlier subscription
   * behind it, so nothing can have been missed, and a resync there would say "possibly a gap" — not
   * something a client can act on differently.
   */
  let subscribed = false;
  const resync = () => {
    if (!subscribed) {
      subscribed = true;
      return;
    }
    void hub.recheckSignIns();
    hub.resyncAll();
  };

  await connection.listen(
    CHANNEL_ACTIVITY_TOPIC,
    (payload) => {
      try {
        hub.deliver(JSON.parse(payload) as ChannelActivityEvent);
      } catch {
        // A payload we cannot read is not a reason to tear down the subscription: the roster query
        // is still correct, and the next refetch shows whatever this event would have.
      }
    },
    resync,
  );

  const recheck = setInterval(() => void hub.recheckSignIns(), recheckMs);
  recheck.unref?.();

  return {
    stop: async () => {
      clearInterval(recheck);
      await connection.end();
    },
  };
}
