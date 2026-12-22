import {
  DESKTOP_LIMITS,
  DESKTOP_REF,
  DESKTOP_WINDOW_ID,
  type DesktopElement,
  type DesktopSnapshot,
  type DesktopWindow,
} from "../../../shared/desktop-control";

/**
 * The window lists a machine last answered, per tenant, machine and Bot (device-side desktop viewing,
 * Phase 1). A read names a window by its id; the title the approval floor judges, the row records and
 * the gate shows is taken from here, never from the model's arguments. A list that is not here, or is
 * older than five minutes, counts as not known, and the gateway asks the machine again.
 */

export const DESKTOP_WINDOWS_TTL_MS = 300_000;
export const DESKTOP_WINDOWS_CACHE_LIMIT = 1000;

export function desktopCacheKey(
  machine: { tenantId: string; deviceId: string },
  botId: string,
): string {
  return `${machine.tenantId}/${machine.deviceId}/${botId}`;
}

export type DesktopWindowCache = {
  /** Replaces the whole list for `key`; the newest key is kept, the oldest dropped past the limit. */
  remember(key: string, windows: DesktopWindow[]): void;
  /** The window with this id in `key`'s list, or undefined when the list is absent or expired. */
  find(key: string, windowId: string): DesktopWindow | undefined;
  /**
   * The title the device just gave for one window of `key`'s list (a read, a done write): a page or a
   * chat changes it while the list is still good. What an approval card shows, and what the device is
   * told the owner saw, comes from here. The list is no newer for it.
   */
  retitle(key: string, windowId: string, title: unknown): void;
};

export function createDesktopWindowCache(
  options: { now?: () => number; ttlMs?: number; limit?: number } = {},
): DesktopWindowCache {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DESKTOP_WINDOWS_TTL_MS;
  const limit = options.limit ?? DESKTOP_WINDOWS_CACHE_LIMIT;
  // A Map iterates in insertion order, so its first key is always the oldest list.
  const lists = new Map<string, { windows: DesktopWindow[]; at: number }>();
  return {
    remember(key, windows) {
      lists.delete(key);
      lists.set(key, { windows: [...windows], at: now() });
      while (lists.size > limit) {
        const oldest = lists.keys().next().value;
        if (oldest === undefined) break;
        lists.delete(oldest);
      }
    },
    find(key, windowId) {
      const entry = lists.get(key);
      if (!entry) return undefined;
      if (now() - entry.at > ttlMs) {
        lists.delete(key);
        return undefined;
      }
      return entry.windows.find((window) => window.windowId === windowId);
    },
    retitle(key, windowId, title) {
      const entry = lists.get(key);
      if (!entry || typeof title !== "string") return;
      entry.windows = entry.windows.map((window) =>
        window.windowId === windowId ? { ...window, title } : window,
      );
    },
  };
}

/**
 * The controls a machine last showed in its windows, per tenant, machine and Bot (desktop write,
 * phase 2; plan Task 22): ref → which window it is in, its type and name, and whether it is a password
 * box or a single-line field. A write names a control by its ref; what the per-action floors judge
 * (the control's name, whether it is a text box) comes from here, never from the model's arguments.
 *
 * NOT AUTHORITATIVE, and only ever errs towards asking. Another replica may have read the window, so a
 * ref missing here is "the control could not be confirmed" and asks the owner; the device checks the
 * same again against its own snapshot. A window's refs are replaced by its next snapshot (the device
 * keeps only the latest one per window) and forgotten after a write in it, which may have changed it.
 */
export type DesktopControlEntry = {
  windowId: string;
  type: string;
  name: string;
  password?: true;
  singleLine?: true;
};

export type DesktopControlCache = {
  /** Replaces the refs of the snapshot's window with the snapshot's. */
  rememberSnapshot(key: string, snapshot: DesktopSnapshot): void;
  /** The control `ref` names in `key`, or undefined when unknown, replaced, forgotten or too old. */
  control(key: string, ref: string): DesktopControlEntry | undefined;
  /** Forgets every ref of one window in `key`. */
  forgetWindow(key: string, windowId: string): void;
};

export const DESKTOP_CONTROLS_TTL_MS = 300_000;
export const DESKTOP_CONTROLS_CACHE_LIMIT = 1000;

export function createDesktopControlCache(
  options: { now?: () => number; ttlMs?: number; limit?: number } = {},
): DesktopControlCache {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DESKTOP_CONTROLS_TTL_MS;
  const limit = options.limit ?? DESKTOP_CONTROLS_CACHE_LIMIT;
  type Window = { at: number; refs: Map<string, DesktopControlEntry> };
  // Per key, the windows read, oldest first; the keys themselves oldest first (a Map keeps order).
  const machines = new Map<string, Map<string, Window>>();
  return {
    rememberSnapshot(key, snapshot) {
      const windowId = snapshot?.window?.windowId;
      if (typeof windowId !== "string" || !DESKTOP_WINDOW_ID.test(windowId))
        return;
      const refs = new Map<string, DesktopControlEntry>();
      for (const element of Array.isArray(snapshot.elements)
        ? snapshot.elements
        : []) {
        // Untrusted input from the device: a malformed entry is left out, so it is asked about.
        if (
          !element ||
          typeof element.ref !== "string" ||
          !DESKTOP_REF.test(element.ref) ||
          typeof element.type !== "string" ||
          typeof element.name !== "string"
        )
          continue;
        refs.set(element.ref, {
          windowId,
          type: element.type,
          name: element.name,
          ...(element.password === true ? { password: true as const } : {}),
          ...(element.singleLine === true ? { singleLine: true as const } : {}),
        });
      }
      const windows = machines.get(key) ?? new Map<string, Window>();
      machines.delete(key);
      machines.set(key, windows);
      windows.delete(windowId);
      windows.set(windowId, { at: now(), refs });
      // As many windows as the device keeps a snapshot for; the oldest goes first.
      while (windows.size > DESKTOP_LIMITS.snapshotsKept) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
      while (machines.size > limit) {
        const oldest = machines.keys().next().value;
        if (oldest === undefined) break;
        machines.delete(oldest);
      }
    },
    control(key, ref) {
      const windows = machines.get(key);
      if (!windows || typeof ref !== "string") return undefined;
      for (const [windowId, window] of windows) {
        const entry = window.refs.get(ref);
        if (!entry) continue;
        if (now() - window.at > ttlMs) {
          windows.delete(windowId);
          return undefined;
        }
        return entry;
      }
      return undefined;
    },
    forgetWindow(key, windowId) {
      machines.get(key)?.delete(windowId);
    },
  };
}

/*
 * --- Reading only what changed (2026-12-18) ---
 *
 * After a write the model reads the window again, and a full tree for one checkbox ticked is most of
 * what fills its context on desktop work. The last full tree of each window is kept here, so a read
 * can answer with only the controls that changed, were added or went away since the read before; and
 * the refs of the controls that did not change are carried over to the new read, so the model can go
 * on naming them by the refs it already has.
 *
 * Like the control cache, this is this replica's memory and NOT AUTHORITATIVE. A carried-over ref is
 * only ever sent as the new read's ref of the same control; the per-action floors judge that control
 * as the new read showed it, and the device resolves the ref against its own latest read (stale
 * otherwise). A replica that did not serve the read carries nothing over: the old ref goes to the
 * device as it is, and the device refuses it as stale.
 */

/** What a diff compares of one control, besides where it is: its value and whether it is usable. */
type DesktopTreeElement = Pick<
  DesktopElement,
  "ref" | "type" | "name" | "depth" | "value" | "disabled"
>;

export type DesktopTree = {
  snapshotId: string;
  elements: DesktopTreeElement[];
};

/** A control the diff names: the new read's own entry, and for a changed one what it was before. */
export type DesktopChangedElement = DesktopElement & {
  was?: { value?: string; disabled?: boolean };
};

export type DesktopTreeDiff = {
  changed: DesktopChangedElement[];
  added: DesktopElement[];
  removed: { type: string; name: string; depth: number }[];
  unchanged: number;
  /** The earlier read's ref → the new read's ref, for every control found in both and as it was. */
  carried: Map<string, string>;
};

/**
 * How many controls a nameless container may hold and still be told by what is in it (a row of a
 * list: a checkbox, a line of text, a Delete button). A bigger one is a wrapper around a part of the
 * window, and what is in it changes whenever anything there does.
 */
const DESKTOP_ROW_LIMIT = 20;

/**
 * Where a control is, as one unambiguous string (JSON, so no name the device sends can pass for a
 * different path): its ancestors' types and names, then its own. A nameless container small enough to
 * be a row (see `DESKTOP_ROW_LIMIT`) is told by the types and names (not the values) of what is in it,
 * so the Delete button in the row for A and the one in the row for B are in different places, and the
 * row for A deleted and the row for B in its stead is a different row.
 */
function treePlaces(elements: readonly DesktopTreeElement[]): string[] {
  // Where each control's subtree ends (exclusive).
  const ends = elements.map(() => elements.length);
  const open: number[] = [];
  elements.forEach((element, index) => {
    while (open.length > 0) {
      const last = open[open.length - 1] ?? 0;
      if ((elements[last]?.depth ?? 0) < element.depth) break;
      ends[last] = index;
      open.pop();
    }
    open.push(index);
  });
  const contents = (index: number): string | undefined => {
    const element = elements[index];
    const end = ends[index] ?? elements.length;
    if (element?.name !== "" || end - index - 1 > DESKTOP_ROW_LIMIT)
      return undefined;
    return JSON.stringify(
      elements
        .slice(index + 1, end)
        .map((inside) => [
          inside.type,
          inside.name,
          inside.depth - element.depth,
        ]),
    );
  };
  const path: unknown[][] = [];
  return elements.map((element, index) => {
    const depth = Math.max(0, Math.min(element.depth, path.length));
    path.length = depth;
    const inside = contents(index);
    path.push(
      inside === undefined
        ? [element.type, element.name]
        : [element.type, element.name, inside],
    );
    return JSON.stringify(path);
  });
}

function sameState(a: DesktopTreeElement, b: DesktopTreeElement): boolean {
  return (
    (a.value ?? null) === (b.value ?? null) && !!a.disabled === !!b.disabled
  );
}

/**
 * Each control's identity in one read: its place (see `treePlaces`), or null where another control in
 * the same read has the same place. One with no identity is never matched with a control of another
 * read, so its ref is never carried over to a control that only stands where it stood (a list
 * re-sorted, a row deleted and another added).
 */
function treeIdentities(
  elements: readonly DesktopTreeElement[],
): (string | null)[] {
  const places = treePlaces(elements);
  const counts = new Map<string, number>();
  for (const place of places) counts.set(place, (counts.get(place) ?? 0) + 1);
  return places.map((place) => (counts.get(place) === 1 ? place : null));
}

/**
 * The controls of `after` that changed or are new since `before`, the ones of `before` that are gone,
 * and how many stayed as they were. A control is the same one when it has the same identity in both
 * reads (see `treeIdentities`). A ref is carried over only for a control that is also exactly as it
 * was: one that changed is listed with its new ref, and its old one goes to the device as it is and
 * is refused as stale.
 */
export function diffDesktopTrees(
  before: readonly DesktopTreeElement[],
  after: readonly DesktopElement[],
): DesktopTreeDiff {
  const oldIds = treeIdentities(before);
  const newIds = treeIdentities(after);
  const earlier = new Map<string, DesktopTreeElement>();
  before.forEach((element, index) => {
    const id = oldIds[index];
    if (id !== null && id !== undefined) earlier.set(id, element);
  });
  const matched = new Set<string>();
  const diff: DesktopTreeDiff = {
    changed: [],
    added: [],
    removed: [],
    unchanged: 0,
    carried: new Map(),
  };
  after.forEach((element, index) => {
    const id = newIds[index];
    const counterpart =
      id === null || id === undefined ? undefined : earlier.get(id);
    if (!counterpart || id === null || id === undefined) {
      diff.added.push(element);
      return;
    }
    matched.add(id);
    if (sameState(counterpart, element)) {
      diff.carried.set(counterpart.ref, element.ref);
      diff.unchanged += 1;
      return;
    }
    diff.changed.push({
      ...element,
      was: {
        ...(counterpart.value !== undefined
          ? { value: counterpart.value }
          : {}),
        ...(!!counterpart.disabled !== !!element.disabled
          ? { disabled: !!counterpart.disabled }
          : {}),
      },
    });
  });
  before.forEach((element, index) => {
    const id = oldIds[index];
    if (id !== null && id !== undefined && matched.has(id)) return;
    diff.removed.push({
      type: element.type,
      name: element.name,
      depth: element.depth,
    });
  });
  return diff;
}

/**
 * The last full read of each window, per tenant, machine and Bot, and the refs carried over from the
 * reads before it. A read under one control (`from`) or a truncated one is not a full tree: it is not
 * kept, and the next read is compared with the last full one.
 */
export type DesktopTreeCache = {
  /** The last full read of this window, unless absent or too old. */
  last(key: string, windowId: string): DesktopTree | undefined;
  /**
   * Keeps `tree` as this window's last full read, and the refs `carried` from the one before it, so
   * a ref from any earlier read that the reads since have carried along still finds its control.
   */
  remember(
    key: string,
    windowId: string,
    tree: DesktopTree,
    carried: ReadonlyMap<string, string>,
  ): void;
  /** The current read's ref for `ref`, when a later read of the same window carried it over. */
  carry(key: string, ref: string): string | undefined;
};

/** How many earlier refs one window keeps carrying; older ones go first. */
export const DESKTOP_CARRIED_REFS_LIMIT = 4000;

export function createDesktopTreeCache(
  options: { now?: () => number; ttlMs?: number; limit?: number } = {},
): DesktopTreeCache {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DESKTOP_CONTROLS_TTL_MS;
  const limit = options.limit ?? DESKTOP_CONTROLS_CACHE_LIMIT;
  type Window = { at: number; tree: DesktopTree; carried: Map<string, string> };
  const machines = new Map<string, Map<string, Window>>();
  const fresh = (window: Window | undefined) =>
    window && now() - window.at <= ttlMs ? window : undefined;
  return {
    last(key, windowId) {
      return fresh(machines.get(key)?.get(windowId))?.tree;
    },
    remember(key, windowId, tree, carried) {
      const windows = machines.get(key) ?? new Map<string, Window>();
      const previous = fresh(windows.get(windowId));
      // Refs carried before: each now points at the new read's ref of its control, or is dropped.
      const next = new Map<string, string>();
      if (previous)
        for (const [old, mid] of previous.carried) {
          const latest = carried.get(mid);
          if (latest !== undefined) next.set(old, latest);
        }
      for (const [old, latest] of carried) next.set(old, latest);
      while (next.size > DESKTOP_CARRIED_REFS_LIMIT) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      machines.delete(key);
      machines.set(key, windows);
      windows.delete(windowId);
      windows.set(windowId, {
        at: now(),
        tree: {
          snapshotId: tree.snapshotId,
          elements: tree.elements.map(
            ({ ref, type, name, depth, value, disabled }) => ({
              ref,
              type,
              name,
              depth,
              ...(value !== undefined ? { value } : {}),
              ...(disabled ? { disabled } : {}),
            }),
          ),
        },
        carried: next,
      });
      while (windows.size > DESKTOP_LIMITS.snapshotsKept) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
      while (machines.size > limit) {
        const oldest = machines.keys().next().value;
        if (oldest === undefined) break;
        machines.delete(oldest);
      }
    },
    carry(key, ref) {
      const windows = machines.get(key);
      if (!windows) return undefined;
      for (const window of windows.values()) {
        const latest = fresh(window)?.carried.get(ref);
        if (latest !== undefined) return latest;
      }
      return undefined;
    },
  };
}
