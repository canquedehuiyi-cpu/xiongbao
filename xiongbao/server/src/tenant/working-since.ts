import { AsyncLocalStorage } from "node:async_hooks";

/**
 * SINCE WHEN THE WORK RUNNING HERE HAS BEEN WAITING.
 *
 * Work left from before a ban is void once the person is back (`./void-waiting.ts`), and that is done to
 * the rows it waits in. A worker that had already taken a row is past them: it holds the work in memory,
 * and by the time it starts the ban may be over, so asking "are they banned now" lets it through. It says
 * here how long its work has been waiting, and what starts a turn asks whether the person has had access
 * without a break since then (`accessLost`, ./access.ts).
 */
type Work = { person: string; since: number; row?: string };

/** A queue row a worker has in hand. */
export type QueueRow = { kind?: unknown; key?: unknown; createdAt?: unknown };
export const rowName = ({ kind, key }: QueueRow): string => `${kind}/${key}`;

const store = new AsyncLocalStorage<Work>();

/**
 * Run `work`, which has been waiting for this person since `since`: a moment, or the row it was taken from.
 * Without a moment, one an outer frame named still holds.
 */
export function workingFrom<T>(
  person: string,
  since: unknown,
  work: () => T,
): T {
  const from =
    typeof since === "object" && since !== null && !(since instanceof Date)
      ? (since as QueueRow)
      : undefined;
  const moment = from ? from.createdAt : since;
  const at =
    moment instanceof Date || typeof moment === "number" ? Number(moment) : NaN;
  const row = from?.key === undefined ? workingRow(person) : rowName(from);
  return Number.isNaN(at)
    ? work()
    : store.run({ person, since: at, row }, work);
}

/** The queue row of this person's that what runs here was taken from ({@link rowName}). */
export function workingRow(person: string): string | undefined {
  const work = store.getStore();
  return work?.person === person ? work.row : undefined;
}

/** Since when what runs here has been waiting, when it is this person's; undefined where nobody said. */
export function workingSince(person: string): number | undefined {
  const work = store.getStore();
  return work?.person === person ? work.since : undefined;
}
