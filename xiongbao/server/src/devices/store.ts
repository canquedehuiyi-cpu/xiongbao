import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import {
  type DeviceApp,
  type DeviceRoot,
  devicePairCodes,
  intelligenceChannelMappings,
  OFFLINE_AFTER_MS,
  registeredDevices,
  tasks,
  threads,
  users,
} from "../db/schema";
import type { QuotaService } from "../quota/limits";
import { accessNotRevoked, isAccessRevoked } from "../tenant/access";
import { runAsTenant } from "../tenant/context";
import {
  chosenFor,
  computerRemoved,
  type Moment,
  removedAt,
  writeTakenBack,
} from "../threads/called-off";
import { stillStands, type WatchedTurn } from "../threads/last-turn";
import type { DispatchTarget } from "./channel";
import { dropWaiting, giveUpWaiting, type Left, waitingFrom } from "./queue";

/**
 * Devices and the pairing that admits one (ticket 016).
 *
 * The machine a coworker works on belongs to a tenant and reaches this server from wherever it is, so
 * there is no address here to connect to and no port to open: the runner dials out, and the only
 * credential it ever presents is the token this module handed out once, at pairing.
 */

/** Recognisable on sight, so a leaked one can be found in a log or by a secret scanner. */
const DEVICE_TOKEN_PREFIX = "obot_dev_";
/** Pairing codes are read aloud and typed once, so they stay short and unmistakable. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);
/** Epoch expiry marks a cancelled unused code invalid even against a redeem that read `now()` earlier. */
const CANCELLED_CODE_EXPIRES_AT = new Date(0);
/** How long a code survives unspent. Long enough to copy, short enough to be nothing by morning. */
const CODE_TTL_MS = 10 * 60 * 1000;

/** Trim and uppercase a candidate pairing code, or return null when its format is invalid. */
export function normalizePairCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return CODE_PATTERN.test(normalized) ? normalized : null;
}

/** Exact status of one pairing code visible strictly to the tenant and user who minted it. */
export type PairCodeStatus =
  | { state: "waiting" }
  | { state: "used"; deviceId: string }
  | { state: "unavailable" };

/** Aggregate count and latest expiry of a user's own unused live pairing codes, without revealing codes. */
export type PendingPairCodes = {
  count: number;
  latestExpiresAt: Date | null;
};

export type DeviceRecord = {
  id: string;
  deviceId: string;
  name: string;
  platform: string | null;
  lastSeenAt: Date | null;
  online: boolean;
  /** When this machine was last paired: how the page tells the one paired just now. */
  pairedAt: Date;
  /** The one the person's coworkers use where there is one per person ({@link computerInUse}). */
  inUse: boolean;
  /** Who minted the pair code that admitted this machine; null for a machine paired before this was recorded. */
  pairedByUserId: string | null;
  /** The read-only folders the machine offers (story F1, stage 2): a reference and a name, no path. */
  roots: DeviceRoot[];
  /**
   * The local apps (MCP) the machine offers: a reference and a name, no command or path, and whether
   * the owner trusts the app's own "read-only" claims (`trustReadOnly`, migration 0012).
   */
  apps: TrustedDeviceApp[];
};

/** A local app as the owner sees it: what the machine reported, and whether its read-only claims count. */
export type TrustedDeviceApp = DeviceApp & { trustReadOnly: boolean };

/**
 * A folder as a report keeps it: the stored `DeviceRoot`, and, when the machine's owner registered it
 * for a project they let coworkers write in (story RES2, decision D3), its mode. No mode is `read`,
 * which is what every folder F1 offers and what an older runner reports.
 */
export type ReportedDeviceRoot = DeviceRoot & { mode?: "read" | "write" };

/** At most this many folders are kept from one report; the runner offers at most 20. */
export const DEVICE_ROOT_LIMIT = 50;
/** The runner's reference shape: `fld_` and 128 random bits in base64url. */
const ROOT_REF = /^fld_[A-Za-z0-9_-]{22}$/;

/**
 * A runner's report of its folders, as this server keeps it, or undefined when the frame carried no
 * report at all (an older runner), which leaves what is stored alone.
 *
 * Whatever the machine sent is untrusted input from a device, so each entry is kept only when its
 * reference has the runner's shape and its name is text of at most 60 characters (with its mode,
 * `read` or `write`, when the runner said one: story RES2, decision D3), and a reference
 * named twice is kept once. Anything else is dropped rather than failing the heartbeat: a machine
 * with one odd entry is still online. A field that looks like a path is never read, so a runner
 * that sent one would not get it stored.
 */
export function reportedRoots(
  value: unknown,
): ReportedDeviceRoot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept: ReportedDeviceRoot[] = [];
  for (const entry of value) {
    if (kept.length >= DEVICE_ROOT_LIMIT) break;
    const { ref, name, mode } = (entry ?? {}) as {
      ref?: unknown;
      name?: unknown;
      mode?: unknown;
    };
    if (typeof ref !== "string" || !ROOT_REF.test(ref)) continue;
    if (typeof name !== "string") continue;
    const shown = name.trim();
    if (!shown || [...shown].length > 60) continue;
    if (kept.some((root) => root.ref === ref)) continue;
    // A mode is kept only when it is one of the two the runner knows; anything else is read-only.
    kept.push(
      mode === "write" || mode === "read"
        ? { ref, name: shown, mode }
        : { ref, name: shown },
    );
  }
  return kept;
}

/** At most this many apps are kept from one report. */
export const DEVICE_APP_LIMIT = 20;
/** The runner's app reference shape: `app_` and 128 random bits in base64url. */
const APP_REF = /^app_[A-Za-z0-9_-]{22}$/;

/** The shape of a registered device's row id (a uuid), checked before a URL's id reaches a query. */
const DEVICE_ROW_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A runner's report of its local apps, as this server keeps it, or undefined when the frame carried
 * none (an older runner), which leaves what is stored alone. Untrusted input from a device: an entry
 * is kept only with a reference of the runner's shape and a name of 1 to 40 characters, a reference
 * named twice is kept once, at most 20 are kept, and anything else is dropped, not failed.
 */
export function reportedApps(value: unknown): DeviceApp[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept: DeviceApp[] = [];
  for (const entry of value) {
    if (kept.length >= DEVICE_APP_LIMIT) break;
    const { ref, name } = (entry ?? {}) as { ref?: unknown; name?: unknown };
    if (typeof ref !== "string" || !APP_REF.test(ref)) continue;
    if (typeof name !== "string") continue;
    const shown = name.trim();
    if (!shown || [...shown].length > 40) continue;
    if (kept.some((app) => app.ref === ref)) continue;
    kept.push({ ref, name: shown });
  }
  return kept;
}

/** At most this many trusted references are kept (the column's CHECK); the oldest go first. */
export const TRUSTED_APP_REF_LIMIT = 50;

/**
 * The stored list of trusted app references, kept to the runner's reference shape, each once. Not
 * filtered by what the machine reports now: an app switched off on the machine and back on keeps its
 * trust; one removed and added again has a new reference and starts untrusted.
 */
export function trustedAppRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const kept: string[] = [];
  for (const ref of value) {
    if (typeof ref !== "string" || !APP_REF.test(ref)) continue;
    if (!kept.includes(ref)) kept.push(ref);
  }
  return kept.slice(-TRUSTED_APP_REF_LIMIT);
}

/** One answer of {@link DeviceStore.setAppTrust}. */
export type AppTrustResult =
  | { ok: true; app: TrustedDeviceApp }
  | { ok: false; reason: "no_device" | "no_app" };

export type DeviceStore = {
  /** A code for the person's screen, minted under their own tenant. */
  mintPairCode: (
    tenantId: string,
    mintedByUserId: string,
  ) => Promise<{ code: string; expiresAt: Date }>;
  /**
   * Atomically expire one unused pairing code minted by this user in this tenant.
   *
   * Leaves the row intact, never touches used codes, other codes, or paired devices, and sets
   * `expires_at` to the Unix epoch so even a concurrent redeem started before cancellation sees it
   * as expired once it acquires the row lock.
   */
  cancelPairCode: (
    tenantId: string,
    mintedByUserId: string,
    code: string,
  ) => Promise<void>;
  /**
   * Read the exact state of one pairing code visible strictly to the tenant and user who minted it.
   *
   * Returns `"waiting"` only for an own unused live code, `"used"` with the admitted `deviceId` only
   * for an own consumed code, and `"unavailable"` for everything else (missing, expired, cancelled,
   * another tenant's, or another minter's code).
   */
  pairCodeStatus: (
    tenantId: string,
    mintedByUserId: string,
    code: string,
  ) => Promise<PairCodeStatus>;
  /**
   * Count and report the latest expiry of this user's own unused live pairing codes in this tenant,
   * without returning plaintext codes.
   */
  pendingPairCodes: (
    tenantId: string,
    mintedByUserId: string,
  ) => Promise<PendingPairCodes>;
  /**
   * Atomically expire every unused live pairing code minted by this user in this tenant.
   *
   * Sets `expires_at` to the Unix epoch without deleting rows, touching used codes, other users' or
   * tenants' codes, unattributed rows, or registered devices, and never reads plaintext codes back.
   */
  cancelPendingPairCodes: (
    tenantId: string,
    mintedByUserId: string,
  ) => Promise<{ cancelled: number }>;
  /**
   * Turn a code into a device, and return the token exactly once.
   *
   * Null is the answer for a code that is unknown, expired, or already spent — three different
   * reasons the caller is not told apart, because which one it was is only useful to somebody
   * trying codes.
   */
  redeemPairCode: (
    input: {
      code: string;
      deviceId: string;
      name: string;
      platform: string | null;
      /**
       * Whose things lie open on the computer, as {@link accountName} names it: null when they are
       * nobody's or an account's on another server, undefined when it did not say.
       */
      openAccount?: string | null | undefined;
      /** Those things are in use there and cannot be put away: {@link AnotherAccount} for anybody else. */
      onlyOpenAccount?: boolean;
    },
    quota?: QuotaService,
  ) => Promise<{
    token: string;
    device: DeviceRecord;
    /** {@link accountName} of whoever the computer belongs to now. */
    account: string | null;
  } | null>;
  list: (tenantId: string) => Promise<DeviceRecord[]>;
  /**
   * Whose machine a live code would admit, without spending it.
   *
   * An informational lookup. Admission itself runs on the claiming transaction's session, so a
   * quota refusal rolls back the claim and concurrent pairings cannot spend the same device slot.
   */
  tenantForCode: (code: string) => Promise<string | null>;
  /** The device a token belongs to, or null. Read by the socket that carries it. */
  deviceForToken: (token: string) => Promise<DeviceOwner | null>;
  isCurrent: (owner: DeviceOwner) => Promise<boolean>;
  isRegistered: (
    target: { tenantId: string; deviceId: string },
    credentialVersion?: string,
  ) => Promise<boolean>;
  /** Presence, and, when the frame carried one, the machine's report of its folders. */
  heartbeat: (
    tenantId: string,
    deviceId: string,
    roots?: DeviceRoot[],
    apps?: DeviceApp[],
  ) => Promise<void>;
  // --- app discovery (sub-project 3) ---
  /**
   * One app the machine just enabled, added to what it reported, so it can be used before the next
   * heartbeat (which reports the machine's whole list again and replaces this one).
   */
  rememberApp: (
    tenantId: string,
    deviceId: string,
    app: DeviceApp,
  ) => Promise<void>;
  // --- end app discovery ---
  /**
   * Trust, or stop trusting, one local app's own "read-only" claims (migration 0012). The device is
   * named by its row id and must be the tenant's; the app by its reference and must be one the
   * machine reports now. Returns the app as it now stands.
   */
  setAppTrust: (
    tenantId: string,
    id: string,
    ref: string,
    trusted: boolean,
  ) => Promise<AppTrustResult>;
  /** The person says which of their machines their coworkers use, from here on and on every server. */
  choose: (target: { tenantId: string; deviceId: string }) => Promise<void>;
  /**
   * What the person pressed on a card in a conversation that asks for a computer: not now, or connect
   * one. Kept here for their other windows, since a browser and the desktop client share nothing: where
   * they said no, or chose another computer, in one of them, no other goes on by itself. `press` tells
   * one 「connect」 from the next.
   */
  sayOnCard: (
    tenantId: string,
    said: OnCard & { said: "later" | "connect"; press?: number | undefined },
  ) => Promise<void>;
  /**
   * A card goes on with its task on this computer, which is the one their coworkers use from then on
   * (`choose`, where a person has one for all). `yes`, or why not: it has already, in another window
   * perhaps (`gone`); or it would go on by itself, a while after they pressed 「连接」 on it, and that is
   * no longer what they last said (`theirs`): nothing was pressed on it, they said not now, they pressed
   * 「连接」 again elsewhere (`press` is another one), they picked another computer meanwhile, or the turn
   * it was asked in (`after`) is not where things stand any more.
   */
  goesOn: (
    tenantId: string,
    going: OnCard & {
      deviceId: string;
      choose: boolean;
      byItself: boolean;
      press?: number | undefined;
      after?: WatchedTurn | undefined;
      again?: boolean;
    },
  ) => Promise<"yes" | "gone" | "theirs">;
  /**
   * Where each piece of work has a computer of its own: the one this conversation's goes to, as far as that
   * is known and the computer still theirs, and how many steps asked for here, or by a colleague it was
   * handed to, wait for which. Going on with another one gives those up. By the computers' row ids.
   */
  inConversation: (
    tenantId: string,
    conversation: string,
  ) => Promise<{ uses: string | null; waiting: Record<string, number> }>;
  /** That same one, by the conversation's thread: what the sidebar shows is what its card says. */
  usedInThread: (
    tenantId: string,
    threadId: string,
  ) => Promise<string | undefined>;
  remove: (tenantId: string, id: string) => Promise<boolean>;
};

/**
 * Which of a person's machines their coworkers use: the one they said, whether it is there or not.
 *
 * Somebody with a single machine never has to say it. In every other case nothing is assumed, and the
 * answer is none until they say: several and none of them said (paired before this was kept), or the
 * one they said is no longer theirs. Its work does not go to another by itself.
 */
export function computerInUse<Machine extends { deviceId: string }>(
  machines: readonly Machine[],
  chosen: string | null | undefined,
): Machine | undefined {
  if (chosen) return machines.find((each) => each.deviceId === chosen);
  return machines.length === 1 ? machines[0] : undefined;
}

/** The code is not the account's whose things are in use on the computer. It is not spent. */
export class AnotherAccount extends Error {}

/** What the person said, read from the row that keeps their preferences. */
const CHOSEN = sql<string | null>`${users.preferences} ->> 'computer'`;
/** Kept where they have to say which one first. No runner's id: those are random and longer. */
const NONE_SAID = "none";
/** Merged in Postgres, so a preference saved at the same moment is not lost. */
const choosing = (deviceId: string) => ({
  preferences: sql`${users.preferences} || ${{ computer: deviceId }}::jsonb`,
  updatedAt: new Date(),
});

/** The preferences row's note of what was said on cards that ask for a computer, the oldest first. */
const CARDS = sql<unknown>`${users.preferences} -> 'computerCards'`;
/** Enough for the conversations a person has open at once; an older card is nobody's to go on with. */
const CARDS_KEPT = 20;
/** A no is kept longer: its conversation may be opened again after many others. */
const NOES_KEPT = 100;

type OnCard = { card: string; conversation?: string | undefined };
type Kept = OnCard & {
  said: "later" | "connect" | "gone";
  press?: number | undefined;
  /** When it was said, as Postgres writes it. */
  at?: string;
  /** The computer they picked after they pressed 「连接」 here, on another card or in the settings. */
  picked?: string;
};
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const keptCards = (stored: unknown): Kept[] =>
  Array.isArray(stored)
    ? stored.filter(
        (each): each is Kept =>
          typeof each?.card === "string" && typeof each.said === "string",
      )
    : [];

/**
 * Reads the cards under the person's row, held so two windows answering at once are told apart, and puts
 * down what `next` makes of them: one entry to a card, the newest last. Only the last one of a conversation
 * says which it was in: that is its last word, whichever card it was said on.
 */
async function onCards(
  transaction: Transaction,
  tenantId: string,
  next: (
    cards: Kept[],
    now: string,
  ) => Kept | undefined | Promise<Kept | undefined>,
): Promise<void> {
  const [person] = await transaction
    .select({ cards: CARDS, now: sql<string>`clock_timestamp()::text` })
    .from(users)
    .where(eq(users.id, tenantId))
    .for("no key update");
  if (!person) return;
  const cards = keptCards(person.cards);
  const said = await next(cards, person.now);
  if (!said) return;
  const all = [
    ...cards
      .filter((each) => each.card !== said.card)
      .map((each) =>
        said.conversation && each.conversation === said.conversation
          ? { ...each, conversation: undefined }
          : each,
      ),
    said,
  ];
  const computerCards = all
    .filter(
      (each, index) =>
        index >= all.length - CARDS_KEPT || each.said === "later",
    )
    .slice(-NOES_KEPT);
  await transaction
    .update(users)
    .set({
      preferences: sql`${users.preferences} || ${{ computerCards }}::jsonb`,
    })
    .where(eq(users.id, tenantId));
}

/** The threads behind one of the person's own conversations, and who answers there. */
const threadsIn = (
  transaction: Pick<Database, "select">,
  tenantId: string,
  conversation: string | undefined,
) =>
  conversation === undefined
    ? []
    : transaction
        .select({ id: threads.id, agentId: threads.agentId })
        .from(intelligenceChannelMappings)
        .innerJoin(
          threads,
          eq(threads.id, intelligenceChannelMappings.threadId),
        )
        .where(
          and(
            eq(intelligenceChannelMappings.userId, tenantId),
            eq(intelligenceChannelMappings.channelId, conversation),
          ),
        );

/**
 * Where each piece of work has a computer of its own: the one this conversation's goes to as far as that is
 * written down, and since when. What they last said here (`said`; none once that one was removed), else the
 * one its latest task was given: with nothing said, two conversations of one employee may be on two.
 */
async function usedIn(
  transaction: Pick<Database, "execute" | "select">,
  tenantId: string,
  threadId: string,
  conversation: string | undefined,
): Promise<{ deviceId?: string; at?: Moment; said: boolean } | undefined> {
  const choice = await chosenFor(transaction, tenantId, threadId);
  if (choice)
    return choice.removed
      ? { said: true }
      : { deviceId: choice.deviceId, at: choice.since, said: true };
  const [task] = await transaction
    .select({
      deviceId: tasks.deviceId,
      at: sql<string>`${tasks.createdAt}::text`,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        inArray(tasks.channelRef, [
          threadId,
          ...(conversation ? [conversation] : []),
        ]),
        isNotNull(tasks.deviceId),
      ),
    )
    .orderBy(desc(tasks.createdAt))
    .limit(1);
  return task?.deviceId
    ? { deviceId: task.deviceId, at: task.at, said: false }
    : undefined;
}

/** Their coworkers use this computer from here on, and every card that still waits for one knows it. */
async function pick(
  transaction: Transaction,
  tenantId: string,
  deviceId: string,
): Promise<void> {
  const [person] = await transaction
    .select({ cards: CARDS })
    .from(users)
    .where(eq(users.id, tenantId))
    .for("no key update");
  const computerCards = keptCards(person?.cards).map((each) =>
    each.said === "connect" ? { ...each, picked: deviceId } : each,
  );
  await transaction
    .update(users)
    .set({
      preferences: sql`${users.preferences} || ${{ computer: deviceId, computerCards }}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, tenantId));
}

function mintCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  return Array.from(
    bytes,
    (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length],
  ).join("");
}

function mintDeviceToken(): string {
  return `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * The token as stored: a hash, never the token.
 *
 * A dump of this table would otherwise be a working credential for every desktop in the deployment,
 * and a device token lets its holder receive the work a coworker is told to do on that machine.
 */
function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Compared without leaking how much of one was right. */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Which device a presented token belongs to, and whose it is.
 *
 * Read under the `platform` scope on purpose, and only this read: a socket presents a token and
 * nothing else — no cookie, no session, because an upgrade cannot carry one — so there is no tenant
 * to scope the search by until the search is over. What comes back IS the tenant, and every write that
 * follows is made to run inside that tenant's own scope, so the one unscoped read opens no door.
 *
 * Hashes are compared in constant time rather than in SQL, so a wrong token teaches nobody how much
 * of it was right.
 */
export async function authenticateDeviceToken(
  database: Database,
  token: string,
): Promise<DeviceOwner | null> {
  const rows = await runAsTenant("platform", () =>
    database
      .select({
        id: registeredDevices.id,
        tenantId: registeredDevices.tenantId,
        deviceId: registeredDevices.deviceId,
        pairedByUserId: registeredDevices.pairedByUserId,
        tokenHash: registeredDevices.tokenHash,
        personSince: users.createdAt,
      })
      .from(registeredDevices)
      .leftJoin(users, eq(users.id, registeredDevices.pairedByUserId)),
  );
  const wanted = hashDeviceToken(token);
  const hit = rows.find((row) => sameHash(row.tokenHash, wanted));
  return hit
    ? {
        id: hit.id,
        tenantId: hit.tenantId,
        deviceId: hit.deviceId,
        account: accountName(hit.tenantId, hit.pairedByUserId, hit.personSince),
        credentialVersion: hit.tokenHash,
      }
    : null;
}

/**
 * What a computer is told about whose it is, so that it can keep one account's folders, apps and
 * files from the next (`runner/src/accounts.ts`): the same for the same person in the same tenant,
 * another for anybody else. A hash, because the computer only ever compares it. Null for a computer
 * paired before it was recorded by whom: it is then told nothing, and shares nothing on a guess.
 *
 * With when the person's account was made, because without a sign-in everybody has the same id: a
 * second such server at the address of the first would be taken for the same person. It never changes,
 * also not when the database is restored somewhere else.
 */
export function accountName(
  tenantId: string,
  pairedByUserId: string | null,
  personSince: Date | null,
): string | null {
  return pairedByUserId === null
    ? null
    : createHash("sha256")
        .update(
          JSON.stringify([
            tenantId,
            pairedByUserId,
            personSince?.toISOString() ?? null,
          ]),
        )
        .digest("base64url");
}

/** Who a token belongs to: the row, the machine, and the tenant that owns the scope. */
export type DeviceOwner = {
  id: string;
  tenantId: string;
  deviceId: string;
  /** {@link accountName}: what the machine is told about whose it is. */
  account: string | null;
  /** A fingerprint, never the token; changes when the device is re-paired. */
  credentialVersion: string;
};

const record = (row: {
  inUse: boolean;
  id: string;
  deviceId: string;
  name: string;
  platform: string | null;
  lastSeenAt: Date | null;
  pairedByUserId?: string | null;
  roots?: DeviceRoot[] | null;
  apps?: DeviceApp[] | null;
  trustedAppRefs?: string[] | null;
  createdAt: Date;
}): DeviceRecord => ({
  id: row.id,
  deviceId: row.deviceId,
  name: row.name,
  platform: row.platform,
  lastSeenAt: row.lastSeenAt,
  pairedAt: row.createdAt,
  inUse: row.inUse,
  pairedByUserId: row.pairedByUserId ?? null,
  roots: reportedRoots(row.roots) ?? [],
  apps: withTrust(
    reportedApps(row.apps) ?? [],
    trustedAppRefs(row.trustedAppRefs),
  ),
  online: present(row).online,
});

const present = (row: { deviceId: string; lastSeenAt: Date | null }) => ({
  deviceId: row.deviceId,
  online:
    row.lastSeenAt !== null &&
    Date.now() - row.lastSeenAt.getTime() < OFFLINE_AFTER_MS,
});

/** A person's computers, most recently seen first, and which one they chose. */
const machinesOf = async (
  handle: Pick<Database, "select">,
  tenantId: string,
) => {
  const rows = await handle
    .select({ device: registeredDevices, chosen: CHOSEN })
    .from(registeredDevices)
    .leftJoin(users, eq(users.id, registeredDevices.tenantId))
    .where(eq(registeredDevices.tenantId, tenantId))
    .orderBy(desc(registeredDevices.lastSeenAt));
  return { machines: rows.map((row) => row.device), chosen: rows[0]?.chosen };
};

const withTrust = (
  apps: DeviceApp[],
  trusted: readonly string[],
): TrustedDeviceApp[] =>
  apps.map((app) => ({ ...app, trustReadOnly: trusted.includes(app.ref) }));

export function createDeviceStore(
  database: Database,
  options?: {
    /** Paired again: its old connection is closed, and what it is doing goes on. */
    onRevoked?: (target: { tenantId: string; deviceId: string }) => void;
    /** What waited for these computers was given up with a press on a card: its conversation is to be told. */
    onGivenUp?: (computers: DispatchTarget[]) => void;
    /** Taken away by its owner: what it is doing is stopped, then its connection is closed. */
    onRemoved?: (target: {
      tenantId: string;
      deviceId: string;
    }) => Promise<void>;
  },
): DeviceStore {
  const revoke = (target: { tenantId: string; deviceId: string }) =>
    options?.onRevoked?.(target);
  async function isRegistered(
    target: { tenantId: string; deviceId: string },
    credentialVersion?: string,
  ) {
    const [device] = await runAsTenant("platform", () =>
      database
        .select({
          id: registeredDevices.id,
          tokenHash: registeredDevices.tokenHash,
        })
        .from(registeredDevices)
        .innerJoin(users, eq(users.id, registeredDevices.tenantId))
        .where(
          and(
            eq(registeredDevices.tenantId, target.tenantId),
            eq(registeredDevices.deviceId, target.deviceId),
          ),
        )
        .limit(1),
    );
    if (
      !device ||
      (credentialVersion !== undefined &&
        !sameHash(device.tokenHash, credentialVersion))
    )
      return false;
    return !(await isAccessRevoked(database, target.tenantId));
  }
  /*
   * Every operation names the tenant it writes to and runs inside it, rather than reading whichever
   * scope the caller happened to leave on.
   *
   * Three kinds of caller reach this store: a signed-in person (their own scope), a runner with a
   * device token (no scope, because no session), and a socket callback (likewise). A store that relied
   * on the ambient scope would answer the last two as `system`, which row-level security lets it see
   * nothing of — and "nothing" arriving quietly is how a device ends up permanently offline.
   */
  return {
    async mintPairCode(tenantId, mintedByUserId) {
      const code = mintCode();
      const expiresAt = new Date(Date.now() + CODE_TTL_MS);
      await runAsTenant(tenantId, () =>
        database
          .insert(devicePairCodes)
          .values({ code, tenantId, mintedByUserId, expiresAt }),
      );
      return { code, expiresAt };
    },

    async cancelPairCode(tenantId, mintedByUserId, code) {
      const wanted = normalizePairCode(code);
      if (!wanted) return;
      await runAsTenant(tenantId, () =>
        database
          .update(devicePairCodes)
          .set({ expiresAt: CANCELLED_CODE_EXPIRES_AT })
          .where(
            and(
              eq(devicePairCodes.code, wanted),
              eq(devicePairCodes.tenantId, tenantId),
              eq(devicePairCodes.mintedByUserId, mintedByUserId),
              isNull(devicePairCodes.usedAt),
              gt(devicePairCodes.expiresAt, sql<Date>`now()`),
            ),
          ),
      );
    },

    async pairCodeStatus(tenantId, mintedByUserId, code) {
      const wanted = normalizePairCode(code);
      if (!wanted) return { state: "unavailable" };
      const [row] = await runAsTenant(tenantId, () =>
        database
          .select({
            usedAt: devicePairCodes.usedAt,
            deviceId: devicePairCodes.deviceId,
            live: sql<boolean>`${devicePairCodes.expiresAt} > now()`,
          })
          .from(devicePairCodes)
          .where(
            and(
              eq(devicePairCodes.code, wanted),
              eq(devicePairCodes.tenantId, tenantId),
              eq(devicePairCodes.mintedByUserId, mintedByUserId),
            ),
          )
          .limit(1),
      );
      if (!row) return { state: "unavailable" };
      if (row.usedAt !== null) {
        return row.deviceId
          ? { state: "used", deviceId: row.deviceId }
          : { state: "unavailable" };
      }
      return row.live === true
        ? { state: "waiting" }
        : { state: "unavailable" };
    },

    async pendingPairCodes(tenantId, mintedByUserId) {
      const [row] = await runAsTenant(tenantId, () =>
        database
          .select({
            count: sql<number>`count(*)::int`,
            latestExpiresAt: sql<
              Date | string | null
            >`max(${devicePairCodes.expiresAt})`,
          })
          .from(devicePairCodes)
          .where(
            and(
              eq(devicePairCodes.tenantId, tenantId),
              eq(devicePairCodes.mintedByUserId, mintedByUserId),
              isNull(devicePairCodes.usedAt),
              gt(devicePairCodes.expiresAt, sql<Date>`now()`),
            ),
          ),
      );
      const count = row?.count ?? 0;
      const latest =
        count > 0 && row?.latestExpiresAt
          ? row.latestExpiresAt instanceof Date
            ? row.latestExpiresAt
            : new Date(row.latestExpiresAt)
          : null;
      return {
        count,
        latestExpiresAt:
          latest && Number.isFinite(latest.getTime()) ? latest : null,
      };
    },

    async cancelPendingPairCodes(tenantId, mintedByUserId) {
      const updated = await runAsTenant(tenantId, () =>
        database
          .update(devicePairCodes)
          .set({ expiresAt: CANCELLED_CODE_EXPIRES_AT })
          .where(
            and(
              eq(devicePairCodes.tenantId, tenantId),
              eq(devicePairCodes.mintedByUserId, mintedByUserId),
              isNull(devicePairCodes.usedAt),
              gt(devicePairCodes.expiresAt, sql<Date>`now()`),
            ),
          )
          .returning({ one: sql<number>`1` }),
      );
      return { cancelled: updated.length };
    },

    async redeemPairCode(input, quota) {
      /*
       * The claim is one UPDATE guarded on `used_at IS NULL`, so a code spent twice at the same instant
       * is spent once: a read-then-write would let both runners through the same check.
       *
       * Read under the `platform` scope because a code is the only thing the caller holds, and there is
       * no tenant to scope by until the code names one. Nothing after that trusts the caller for a
       * tenant either — `claimed.tenantId` is the tenant that minted the code, and the device row is
       * written with it.
       */
      const claimed = await runAsTenant("platform", () =>
        database.transaction(async (transaction) => {
          const [code] = await transaction
            .update(devicePairCodes)
            .set({ usedAt: new Date(), deviceId: input.deviceId })
            .where(
              and(
                eq(devicePairCodes.code, input.code.trim().toUpperCase()),
                isNull(devicePairCodes.usedAt),
                gt(devicePairCodes.expiresAt, new Date()),
                // A computer let in during a ban would come alive the moment it is lifted.
                accessNotRevoked(devicePairCodes.tenantId),
              ),
            )
            .returning({
              tenantId: devicePairCodes.tenantId,
              mintedByUserId: devicePairCodes.mintedByUserId,
            });
          if (!code) return null;
          const [minter] = code.mintedByUserId
            ? await transaction
                .select({ since: users.createdAt })
                .from(users)
                .where(eq(users.id, code.mintedByUserId))
            : [];
          const account = accountName(
            code.tenantId,
            code.mintedByUserId,
            minter?.since ?? null,
          );
          if (input.onlyOpenAccount && input.openAccount !== account)
            throw new AnotherAccount();
          // A refusal rolls the code claim back too. Re-pairing an existing id consumes no new seat.
          if (quota)
            await transaction.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${code.tenantId}`}, 0))`,
            );
          // The person's row is held first, so of two machines paired at once one sees the other.
          const [person] = await transaction
            .select({ chosen: CHOSEN })
            .from(users)
            .where(eq(users.id, code.tenantId))
            .for("no key update");
          const before = await transaction
            .select({
              deviceId: registeredDevices.deviceId,
              pairedByUserId: registeredDevices.pairedByUserId,
              pairedAt: registeredDevices.createdAt,
            })
            .from(registeredDevices)
            .where(eq(registeredDevices.tenantId, code.tenantId));
          const listed = before.find(
            (each) => each.deviceId === input.deviceId,
          );
          if (!listed)
            await quota?.assertCapacityWithin(
              transaction,
              code.tenantId,
              "devices",
            );
          const samePerson =
            code.mintedByUserId !== null &&
            listed?.pairedByUserId === code.mintedByUserId;
          // Every code a computer ever spent is kept, with whose it was. Another tenant does not take
          // it off this list: it only stopped answering here while it was theirs. One they removed is
          // not on it, and what they approved even after that is for it as it was.
          const since =
            listed?.pairedAt ??
            (await removedAt(transaction, code.tenantId, input.deviceId));
          const [elsewhere] = since
            ? await transaction
                .select({ usedAt: devicePairCodes.usedAt })
                .from(devicePairCodes)
                .where(
                  and(
                    eq(devicePairCodes.deviceId, input.deviceId),
                    ne(devicePairCodes.tenantId, code.tenantId),
                    gt(devicePairCodes.usedAt, since),
                  ),
                )
                .limit(1)
            : [];
          const handed =
            (listed !== undefined && !samePerson) ||
            elsewhere !== undefined ||
            (input.openAccount !== undefined && input.openAccount !== account);
          // Nothing asked of it before it was removed is carried out now that it is back, nor what was
          // asked of it while it was somebody else's, which on another server only the computer knows.
          if (!listed || handed)
            await dropWaiting(transaction, {
              tenantId: code.tenantId,
              deviceId: input.deviceId,
            });
          // Nor what they had approved by then. One that is new here had nothing approved for it, and
          // that they removed one says so itself (`remove`).
          if (since && handed)
            await writeTakenBack(
              transaction,
              code.tenantId,
              `handed:${input.deviceId}`,
              { why: "moved" },
            );
          /*
           * Spent or expired codes are refused the same way and for the same reason: a code that reads
           * `expired` is a hint that the format was right, which is a hint nobody outside needs.
           */
          const token = mintDeviceToken();
          const [device] = await transaction
            .insert(registeredDevices)
            .values({
              tenantId: code.tenantId,
              deviceId: input.deviceId,
              name: input.name,
              platform: input.platform,
              pairedByUserId: code.mintedByUserId,
              tokenHash: hashDeviceToken(token),
              lastSeenAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [registeredDevices.tenantId, registeredDevices.deviceId],
              set: {
                name: input.name,
                platform: input.platform,
                pairedByUserId: code.mintedByUserId,
                tokenHash: hashDeviceToken(token),
                lastSeenAt: new Date(),
                // When it was paired: pairing it again is told from one that was there all along.
                createdAt: new Date(),
                updatedAt: new Date(),
                // What somebody else shared there is not offered to this person, not even until the
                // computer reports for the first time.
                ...(samePerson ? {} : { roots: [], apps: [] }),
              },
            })
            .returning();
          /*
           * The first one is the one that is used, and a second does not take its place: from here on it
           * is written down which. Somebody who changed computers says so (`choose`).
           */
          const inUse =
            computerInUse(before, person?.chosen)?.deviceId ??
            (before.length === 0 ? input.deviceId : null);
          if (inUse && inUse !== person?.chosen)
            await transaction
              .update(users)
              .set(choosing(inUse))
              .where(eq(users.id, code.tenantId));
          return {
            token,
            account,
            device: {
              ...device,
              inUse: (inUse ?? person?.chosen) === input.deviceId,
            },
          };
        }),
      );
      if (!claimed) return null;
      revoke({
        tenantId: claimed.device.tenantId,
        deviceId: claimed.device.deviceId,
      });
      return {
        token: claimed.token,
        device: record(claimed.device),
        account: claimed.account,
      };
    },

    async list(tenantId) {
      const { machines, chosen } = await runAsTenant(tenantId, () =>
        machinesOf(database, tenantId),
      );
      const used = computerInUse(machines, chosen);
      return machines.map((each) => record({ ...each, inUse: each === used }));
    },

    async choose({ tenantId, deviceId }) {
      await runAsTenant(tenantId, () =>
        database.transaction((transaction) =>
          pick(transaction, tenantId, deviceId),
        ),
      );
    },

    async sayOnCard(tenantId, { card, conversation, said, press }) {
      const givenUp = await runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          await onCards(transaction, tenantId, (_, at) => ({
            card,
            conversation,
            said,
            press,
            at,
          }));
          // Not now: nor what was queued here for a computer that comes back by itself.
          if (said !== "later") return [];
          const asked = await threadsIn(transaction, tenantId, conversation);
          return giveUpWaiting(transaction, tenantId, {
            cardIn: asked.map((thread) => thread.id),
            own: true,
          });
        }),
      );
      if (givenUp.length > 0) options?.onGivenUp?.(givenUp);
    },

    async goesOn(tenantId, going) {
      const { card, conversation, deviceId, byItself, press, after, again } =
        going;
      const { answer, givenUp } = await runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          let answer: "yes" | "gone" | "theirs" = "yes";
          await onCards(transaction, tenantId, async (cards) => {
            const before = cards.find((each) => each.card === card);
            const last = conversation
              ? cards.find((each) => each.conversation === conversation)
              : undefined;
            if (before?.said === "gone" && !again) answer = "gone";
            else if (
              byItself &&
              (before?.said !== "connect" ||
                before.press !== press ||
                (before.picked ?? deviceId) !== deviceId ||
                last?.said === "later" ||
                !after ||
                !(await stillStands(transaction, tenantId, after, before.at)))
            )
              answer = "theirs";
            return answer === "yes"
              ? { card, conversation, said: "gone" }
              : undefined;
          });
          if (answer !== "yes") return { answer, givenUp: [] };
          const asked = await threadsIn(transaction, tenantId, conversation);
          const { machines, chosen } = await machinesOf(transaction, tenantId);
          const pairedAt = machines.find(
            (each) => each.deviceId === deviceId,
          )?.createdAt;
          const inUse = computerInUse(machines, chosen)?.deviceId;
          const left = new Map<string, Left>();
          for (const { id, agentId } of asked) {
            // One computer per person, which was none or this one: the press leaves no other.
            if (going.choose) {
              if ((inUse ?? deviceId) === deviceId) left.set(id, "none");
              continue;
            }
            /*
             * Else a folder's does not, and what they approved before this one was in use here may have been
             * for another, which was left in some other way than on this card.
             */
            const used = await usedIn(transaction, tenantId, id, conversation);
            const same = used?.deviceId === deviceId;
            const since =
              pairedAt && same
                ? used.at && new Date(used.at) > pairedAt
                  ? used.at
                  : pairedAt
                : undefined;
            const said = used?.said === true;
            left.set(id, {
              at: since,
              why: said || (used && !same) ? "moved" : "unsure",
            });
            // From here on what this conversation has done is done there. Said already, it stays said.
            if (!(same && said))
              await writeTakenBack(transaction, tenantId, `moved:${id}`, {
                why: "moved",
                deviceId,
                agentId,
                usedSince: since,
              });
          }
          if (going.choose) await pick(transaction, tenantId, deviceId);
          // It is done on this one now: not on the one it waited for as well, when that comes back.
          const givenUp = await giveUpWaiting(transaction, tenantId, {
            cardIn: asked.map((thread) => thread.id),
            deviceId,
            left,
            own: !going.choose,
          });
          return { answer, givenUp };
        }),
      );
      if (givenUp.length > 0) options?.onGivenUp?.(givenUp);
      return answer;
    },

    async inConversation(tenantId, conversation) {
      return runAsTenant(tenantId, async () => {
        const asked = await threadsIn(database, tenantId, conversation);
        const { machines } = await machinesOf(database, tenantId);
        const rows = new Map(machines.map((each) => [each.deviceId, each.id]));
        const [first] = asked;
        const used =
          first &&
          (await usedIn(database, tenantId, first.id, conversation))?.deviceId;
        const waiting: Record<string, number> = {};
        if (first)
          for (const { deviceId, steps } of await waitingFrom(
            database,
            tenantId,
            asked.map((thread) => thread.id),
          )) {
            const row = rows.get(deviceId);
            if (row) waiting[row] = (waiting[row] ?? 0) + steps;
          }
        return { uses: (used && rows.get(used)) ?? null, waiting };
      });
    },

    async usedInThread(tenantId, threadId) {
      return runAsTenant(tenantId, async () => {
        const [shown] = await database
          .select({ conversation: intelligenceChannelMappings.channelId })
          .from(intelligenceChannelMappings)
          .where(
            and(
              eq(intelligenceChannelMappings.userId, tenantId),
              eq(intelligenceChannelMappings.threadId, threadId),
            ),
          )
          .limit(1);
        return (await usedIn(database, tenantId, threadId, shown?.conversation))
          ?.deviceId;
      });
    },

    async tenantForCode(code) {
      const wanted = code.trim().toUpperCase();
      if (!wanted) return null;
      const [row] = await runAsTenant("platform", () =>
        database
          .select({ tenantId: devicePairCodes.tenantId })
          .from(devicePairCodes)
          .where(
            and(
              eq(devicePairCodes.code, wanted),
              isNull(devicePairCodes.usedAt),
              gt(devicePairCodes.expiresAt, new Date()),
            ),
          )
          .limit(1),
      );
      return row?.tenantId ?? null;
    },

    async deviceForToken(token) {
      if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
      const owner = await authenticateDeviceToken(database, token);
      if (!owner) return null;
      if (!(await isRegistered(owner, owner.credentialVersion))) return null;
      /*
       * Spec J5: a ban freezes the runner, it does not merely sign the person out of a page. The
       * answer is the same null a wrong token gets, because the alternative — a distinct refusal —
       * tells whoever holds a valid token that the workspace is banned, which is information an
       * abandoned machine has no business receiving. Said in the log, where the operator looking
       * for "why did my device stop" will find it.
       */
      if (await isAccessRevoked(database, owner.tenantId)) {
        console.warn(
          JSON.stringify({
            type: "device-refused-banned-tenant",
            tenantId: owner.tenantId,
            deviceId: owner.deviceId,
          }),
        );
        return null;
      }
      return owner;
    },

    isRegistered,
    async isCurrent(owner) {
      if (!owner.credentialVersion) return false;
      if (!(await isRegistered(owner, owner.credentialVersion))) return false;
      const [row] = await runAsTenant(owner.tenantId, () =>
        database
          .select({ id: registeredDevices.id })
          .from(registeredDevices)
          .where(
            and(
              eq(registeredDevices.id, owner.id),
              eq(registeredDevices.tenantId, owner.tenantId),
              eq(registeredDevices.deviceId, owner.deviceId),
            ),
          )
          .limit(1),
      );
      return Boolean(row);
    },

    async heartbeat(tenantId, deviceId, roots, apps) {
      await runAsTenant(tenantId, () =>
        database
          .update(registeredDevices)
          .set({
            lastSeenAt: new Date(),
            updatedAt: new Date(),
            ...(roots ? { roots } : {}),
            ...(apps ? { apps } : {}),
          })
          .where(
            and(
              eq(registeredDevices.tenantId, tenantId),
              eq(registeredDevices.deviceId, deviceId),
            ),
          ),
      );
    },

    // --- app discovery (sub-project 3) ---
    async rememberApp(tenantId, deviceId, app) {
      /*
       * Not locked against a heartbeat: one composed before the enable and written after this puts
       * the old list back until the next heartbeat (within 20 seconds), which reports the new app.
       */
      await runAsTenant(tenantId, async () => {
        const where = and(
          eq(registeredDevices.tenantId, tenantId),
          eq(registeredDevices.deviceId, deviceId),
        );
        const [row] = await database
          .select({ apps: registeredDevices.apps })
          .from(registeredDevices)
          .where(where)
          .limit(1);
        if (!row) return;
        const stored = reportedApps(row.apps) ?? [];
        if (stored.some((known) => known.ref === app.ref)) return;
        // Checked like a report: a bad reference or name is dropped, and at most 20 are kept.
        const apps = reportedApps([...stored, app]) ?? stored;
        await database
          .update(registeredDevices)
          .set({ apps, updatedAt: new Date() })
          .where(where);
      });
    },
    // --- end app discovery ---

    async setAppTrust(tenantId, id, ref, trusted) {
      // Both come from a URL: a malformed one names nothing, rather than reaching the database.
      if (!DEVICE_ROW_ID.test(id)) return { ok: false, reason: "no_device" };
      if (!APP_REF.test(ref)) return { ok: false, reason: "no_app" };
      return runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const where = and(
            eq(registeredDevices.tenantId, tenantId),
            eq(registeredDevices.id, id),
          );
          // Locked so two switches flipped at once on one machine both land.
          const [row] = await transaction
            .select({
              apps: registeredDevices.apps,
              trustedAppRefs: registeredDevices.trustedAppRefs,
            })
            .from(registeredDevices)
            .where(where)
            .limit(1)
            .for("update");
          if (!row) return { ok: false, reason: "no_device" } as const;
          const app = (reportedApps(row.apps) ?? []).find(
            (known) => known.ref === ref,
          );
          if (!app) return { ok: false, reason: "no_app" } as const;
          const stored = trustedAppRefs(row.trustedAppRefs).filter(
            (known) => known !== ref,
          );
          const next = trustedAppRefs(trusted ? [...stored, ref] : stored);
          await transaction
            .update(registeredDevices)
            .set({ trustedAppRefs: next, updatedAt: new Date() })
            .where(where);
          return {
            ok: true,
            app: { ...app, trustReadOnly: next.includes(ref) },
          } as const;
        }),
      );
    },

    async remove(tenantId, id) {
      const removed = await runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          // The person's row first, as pairing does.
          const [person] = await transaction
            .select({ chosen: CHOSEN })
            .from(users)
            .where(eq(users.id, tenantId))
            .for("no key update");
          const before = await transaction
            .select({ deviceId: registeredDevices.deviceId })
            .from(registeredDevices)
            .where(eq(registeredDevices.tenantId, tenantId));
          const [device] = await transaction
            .delete(registeredDevices)
            .where(
              and(
                eq(registeredDevices.tenantId, tenantId),
                eq(registeredDevices.id, id),
              ),
            )
            .returning({ deviceId: registeredDevices.deviceId });
          if (!device) return undefined;
          await dropWaiting(transaction, {
            tenantId,
            deviceId: device.deviceId,
          });
          // What they approved for it and is not carried out yet, should it be paired again before then.
          await computerRemoved(transaction, tenantId, device.deviceId);
          /*
           * Several and none of them said: the last one left would be used without a word, as a single
           * machine is, though nobody ever said it. A name no machine has is written down instead, so that
           * the work stops and asks until they say (`computerInUse`), this one too if it comes back.
           */
          if (person && !person.chosen && before.length > 1)
            await transaction
              .update(users)
              .set(choosing(NONE_SAID))
              .where(eq(users.id, tenantId));
          return device;
        }),
      );
      if (removed)
        await options?.onRemoved?.({ tenantId, deviceId: removed.deviceId });
      return Boolean(removed);
    },
  };
}
