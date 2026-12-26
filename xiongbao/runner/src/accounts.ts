import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { APPS_FILE, createAppRegistry } from "./apps";
import { type RunnerCredentials, readCredentials } from "./credentials";
import { claimUnmarked } from "./journal";
import {
  createRootRegistry,
  PROJECTS_DIR,
  type RegisteredRoot,
  ROOTS_FILE,
} from "./roots";

/**
 * Whose computer this is, and that what one account shared here is never the next one's.
 *
 * A computer is connected to one account at a time, and pairing it again moves it to another. What the
 * first one allowed on it (folders, local apps) and what its coworkers left on it (the workspace,
 * project clones, browser sign-ins) stays that account's: another account on the same server, another
 * tenant, or the same person on another server gets none of it.
 *
 * ONE ACCOUNT'S THINGS LIE OPEN AT A TIME. The data directory holds exactly what the connected account
 * has, under the names every version of the runner uses, and `runner-account.json` beside it says
 * whose that is. When the computer moves to another account, all of it is moved into a box of its own
 * (`runner-accounts/<id>/`), and what the other account had, if it was here before, comes out of its
 * box. Nothing is copied and nothing is deleted, so an account that comes back finds its folders and
 * files as it left them, with nothing to confirm again. A version from before this one, put back in
 * place, still sees only the connected account's things, because only those are where it looks.
 *
 * WHAT NOBODY CAN BE SHOWN TO OWN IS GIVEN TO NOBODY. The versions before kept one list for whoever was
 * connected. A computer that was only ever paired once has one possible owner, and keeps everything
 * ({@link Accounts.settle}). On any other, what was added since the last pairing is the connected
 * account's; the rest is put into a box that no account opens, and the person chooses again what to share.
 *
 * WHO THE OWNER IS, THE SERVER SAYS (`account`, when pairing and in its welcome). A server that does
 * not say leaves every pairing on its own: the same account starts empty after pairing again, which is
 * the safe way to be wrong.
 */

/** Beside what lies open: whose it is. Moves with it. */
export const ACCOUNT_FILE = "runner-account.json";
/** The boxes of the accounts that are not connected. */
export const ACCOUNTS_DIR = "runner-accounts";
/** A box no account opens. */
const HELD = "held-";
/** More than one, so a pairing whose token could not be written down leaves the one before in force. */
const PAIRINGS_KEPT = 5;
/** Writing a new file takes no longer; pairing again by hand takes longer. */
const SAME_MOMENT_MS = 1_000;

type Note = {
  id: string;
  server: string | null;
  /** The server's own name for the account, never shown. Null until a server has said it. */
  account: string | null;
  /** Hashes of the device tokens this account was given here. None: no account was ever connected. */
  pairings: string[];
  connectedAt: string;
  held?: Held;
};

/** What was put aside because nobody can be shown to own it. Counts: a name would already be telling. */
export type Held = { folders: number; apps: number; files: boolean };

export type OpenAccount = { id: string; held?: Held };

/** Asked by whatever reads or changes one account's things while the runner runs. */
export type AccountHold = {
  /** False once the computer was moved to another account, by another process. */
  mine(): boolean;
  /** Runs `change` with nobody moving anything meanwhile; throws when this is no longer the account's. */
  change<T>(change: () => T): T;
};

/** A refusal a person can act on. Chinese, because the device app shows it as it stands. */
export class AccountsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountsError";
  }
}

export const NOT_CONNECTED =
  "这台电脑还没有连接到账号。请先连接，再添加文件夹或本机应用。";
export const MOVED_AWAY =
  "这台电脑刚刚换了账号，这次操作没有进行。请重新打开设备端再试。";
const IN_USE =
  "换账号要先把原来账号的文件收起来，但其中有文件正在使用，所以没有更换，原来的连接不变。请关掉打开着这些文件的程序或文件夹窗口，再试一次。";

const hashOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** One spelling for one server. */
function serverOf(address: string): string {
  try {
    return new URL(address).href.replace(/\/+$/, "");
  } catch {
    return address;
  }
}

const isThere = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function isEmptyFolder(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

function writePrivately(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
  } catch {
    // A filesystem without modes still got a file it created private.
  }
  renameSync(temporary, file);
}

function readNote(file: string): Note | null {
  try {
    const note = JSON.parse(readFileSync(file, "utf8")) as Partial<Note>;
    if (
      typeof note.id === "string" &&
      /^[0-9a-f-]{36}$/.test(note.id) &&
      Array.isArray(note.pairings) &&
      note.pairings.every((hash) => typeof hash === "string")
    )
      return {
        id: note.id,
        server: typeof note.server === "string" ? note.server : null,
        account: typeof note.account === "string" ? note.account : null,
        pairings: note.pairings,
        connectedAt: String(note.connectedAt ?? ""),
        ...(note.held ? { held: note.held } : {}),
      };
  } catch {
    // None, or not one of ours: then nobody is known to own what lies here.
  }
  return null;
}

export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(
  places: {
    dataDir: string;
    stateFile: string;
    journalFile: string;
    workspaceDir: string;
    profileRoot: string;
  },
  /** Tests make a move fail, or end the process in the middle of one. */
  deps: { rename?: typeof renameSync; patienceMs?: number } = {},
) {
  const rename = deps.rename ?? renameSync;
  // Windows refuses to move what a program has open, and a scanner opens a file for a moment.
  const patienceMs =
    deps.patienceMs ?? (process.platform === "win32" ? 10_000 : 0);
  const noteFile = join(places.dataDir, ACCOUNT_FILE);
  const boxes = join(places.dataDir, ACCOUNTS_DIR);
  const rootsFile = join(places.dataDir, ROOTS_FILE);
  const appsFile = join(places.dataDir, APPS_FILE);
  const projects = join(places.dataDir, PROJECTS_DIR);
  /** Everything that is one account's: where it lies open, and where in a box. */
  const belongings = (box: string): [open: string, boxed: string][] => {
    const inside = relative(places.dataDir, places.profileRoot);
    // Profiles kept elsewhere stay on their own disk: beside where they lie open.
    const profiles = inside.startsWith("..")
      ? `${places.profileRoot}.${box}`
      : join(boxes, box, "runner-browser-profiles");
    return [
      [places.workspaceDir, join(boxes, box, "runner-workspace")],
      [projects, join(boxes, box, PROJECTS_DIR)],
      [places.profileRoot, profiles],
      [rootsFile, join(boxes, box, ROOTS_FILE)],
      [appsFile, join(boxes, box, APPS_FILE)],
    ];
  };

  /** One process at a time. Held by an open transaction, so a process that dies lets go of it. */
  const lock = (): (() => void) => {
    mkdirSync(boxes, { recursive: true, mode: 0o700 });
    const database = new Database(join(boxes, "lock.sqlite"), { create: true });
    try {
      database.exec("PRAGMA busy_timeout=30000");
      database.exec("BEGIN IMMEDIATE");
    } catch (error) {
      database.close();
      throw error;
    }
    return () => database.close();
  };

  const exclusive = <T>(run: () => T): T => {
    const release = lock();
    let result: T;
    try {
      result = run();
    } catch (error) {
      release();
      throw error;
    }
    if (result instanceof Promise) return result.finally(release) as T;
    release();
    return result;
  };

  const move = (from: string, to: string) => {
    const until = Date.now() + patienceMs;
    for (;;) {
      try {
        rename(from, to);
        return;
      } catch (error) {
        const busy = ["EPERM", "EACCES", "EBUSY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        );
        if (!busy || Date.now() >= until) throw error;
        Bun.sleepSync(200);
      }
    }
  };

  /** All of these moves or none. A process that ends in between is picked up by {@link settle}. */
  const moveAll = (moves: [from: string, to: string][]) => {
    const done: [string, string][] = [];
    try {
      for (const [from, to] of moves) {
        if (!isThere(from)) continue;
        // Never over something: what is in the way is left beside it.
        if (isThere(to)) move(to, `${to}.${randomUUID().slice(0, 8)}`);
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        move(from, to);
        done.push([from, to]);
      }
    } catch (error) {
      for (const [from, to] of done.reverse())
        try {
          rename(to, from);
        } catch {
          // Its note is back in place or never left: the next start brings the rest.
        }
      console.error(
        `runner: could not move this account's files (${error instanceof Error ? error.message : String(error)})`,
      );
      throw new AccountsError(IN_USE);
    }
  };
  /** The note goes last: while it is still here, what is left here is its account's. */
  const away = (box: string): [string, string][] => [
    ...belongings(box),
    [noteFile, join(boxes, box, ACCOUNT_FILE)],
  ];
  /** The note comes first, for the same reason. */
  const back = (box: string): [string, string][] =>
    away(box)
      .map(([open, boxed]): [string, string] => [boxed, open])
      .reverse();

  const write = (note: Note) =>
    writePrivately(noteFile, `${JSON.stringify(note, null, 2)}\n`);
  const fresh = (
    pairings: string[],
    server: string | null,
    account: string | null = null,
    held?: Held,
  ): Note => ({
    id: randomUUID(),
    server,
    account,
    pairings,
    connectedAt: new Date().toISOString(),
    ...(held && (held.folders || held.apps || held.files) ? { held } : {}),
  });
  const opened = (note: Note): OpenAccount => ({
    id: note.id,
    ...(note.held ? { held: note.held } : {}),
  });
  const boxed = (): Note[] => {
    try {
      return readdirSync(boxes).flatMap((box) => {
        const note = box.startsWith(HELD)
          ? null
          : readNote(join(boxes, box, ACCOUNT_FILE));
        return note?.id === box ? [note] : [];
      });
    } catch {
      return [];
    }
  };

  /** The rest of a move that was cut off. */
  const finish = (note: Note) => {
    const left = back(note.id).filter(([from, to]) => {
      if (!isThere(from)) return false;
      if (isEmptyFolder(to)) rmdirSync(to);
      return !isThere(to);
    });
    if (left.length) moveAll(left);
  };

  const nothingHere = () =>
    belongings("").every(([open]) => !isThere(open) || isEmptyFolder(open));

  /** Everything that lies here, into a box no account opens. */
  const putAside = (kept = 0): Held => {
    const held = {
      folders: createRootRegistry(places).list().length - kept,
      apps: createAppRegistry(places).list().length,
      files:
        isThere(places.workspaceDir) && !isEmptyFolder(places.workspaceDir),
    };
    moveAll(away(`${HELD}${randomUUID()}`));
    return held;
  };

  /**
   * Whether this file system keeps the time a file was made when it is written over in place, which is
   * how every version pairs a computer again. Tried rather than assumed.
   */
  const keepsBirthTimes = (): boolean => {
    const trial = mkdtempSync(join(places.dataDir, ".birth-"));
    try {
      const file = join(trial, "file");
      writeFileSync(file, "1");
      const first = statSync(file);
      Bun.sleepSync(50);
      writeFileSync(file, "2");
      const second = statSync(file);
      return (
        first.birthtimeMs > 0 &&
        Math.abs(second.birthtimeMs - first.birthtimeMs) < 5 &&
        second.mtimeMs - second.birthtimeMs >= 25
      );
    } catch {
      return false;
    } finally {
      rmSync(trial, { recursive: true, force: true });
    }
  };

  /**
   * Whether this computer was only ever paired once: the token was never written over since its file
   * was made, and nothing that belongs to an account is older than that.
   */
  const pairedOnlyOnce = (): boolean => {
    try {
      const state = statSync(places.stateFile);
      const made = state.birthtimeMs;
      if (!made || Math.abs(state.mtimeMs - made) > SAME_MOMENT_MS)
        return false;
      const older = (at: number) => !(at >= made - SAME_MOMENT_MS);
      const files = [
        places.journalFile,
        ...belongings("").map(([open]) => open),
      ];
      if (
        files.some((file) => {
          const found = statSync(file, { throwIfNoEntry: false });
          return found !== undefined && older(found.birthtimeMs);
        })
      )
        return false;
      const listed = JSON.parse(
        isThere(rootsFile) ? readFileSync(rootsFile, "utf8") : '{"roots":[]}',
      ) as { roots?: { addedAt?: string }[] };
      return (
        (listed.roots ?? []).every(
          (root) => !older(Date.parse(root?.addedAt ?? "")),
        ) && keepsBirthTimes()
      );
    } catch {
      return false;
    }
  };

  /**
   * The folders a person added since this computer was paired. The list only ever grew at its end and
   * the token's file was written at that moment, so it is the run of later dates at the end of it; a
   * date that goes back, or lies ahead, says the clock was changed, and ends it.
   */
  const addedSincePairing = (): RegisteredRoot[] => {
    let paired: number;
    try {
      paired = statSync(places.stateFile).mtimeMs;
    } catch {
      return [];
    }
    const folders = createRootRegistry(places).list();
    let next = Date.now() + SAME_MOMENT_MS;
    let from = folders.length;
    for (; from > 0; from -= 1) {
      const at = Date.parse(folders[from - 1]?.addedAt ?? "");
      if (!(at >= paired && at <= next)) break;
      next = at;
    }
    return folders.slice(from);
  };

  /** What a version without accounts left here, for the one pairing it has. */
  const adopt = (credentials: RunnerCredentials, note: Note | null): Note => {
    const pairings = [hashOf(credentials.token)];
    const server = serverOf(credentials.server);
    if (!note && pairedOnlyOnce()) {
      const only = fresh(pairings, server);
      write(only);
      claimUnmarked(places.journalFile, only.id);
      return only;
    }
    const added = addedSincePairing();
    const next = fresh(pairings, server, null, putAside(added.length));
    write(next);
    if (added.length)
      writePrivately(
        rootsFile,
        `${JSON.stringify({ roots: added }, null, 2)}\n`,
      );
    return next;
  };

  const accounts = {
    /** Runs with no other process reading a token, moving or changing anything. Not to be nested. */
    exclusive,

    /**
     * Makes what lies open the things of the account this token connects, and says whose they are. Null
     * when no account is connected and something here belongs to one. Inside {@link exclusive}.
     */
    settle(credentials: RunnerCredentials | null): OpenAccount | null {
      const here = readNote(noteFile);
      if (here) finish(here);
      if (!credentials)
        return here && here.pairings.length === 0 ? opened(here) : null;
      const hash = hashOf(credentials.token);
      if (here?.pairings.includes(hash)) return opened(here);
      // Cut off between moving the files and writing the token down: the token decides.
      const own = boxed().find((note) => note.pairings.includes(hash));
      if (!own) return opened(adopt(credentials, here));
      if (!here && !nothingHere()) putAside();
      moveAll([...(here ? away(here.id) : []), ...back(own.id)]);
      return opened(own);
    },

    /**
     * This computer was just paired: puts away what another account has here, and brings out what this
     * one had. All or nothing. Inside {@link exclusive}, together with writing the token down.
     */
    connect(paired: {
      token: string;
      server: string;
      /** As the server names it; undefined from one that does not. */
      account?: string;
    }): OpenAccount {
      const server = serverOf(paired.server);
      const same = (note: Note) =>
        paired.account !== undefined &&
        note.account === paired.account &&
        note.server === server;
      const here = readNote(noteFile);
      const stays = here && (same(here) || here.pairings.length === 0);
      const own = stays
        ? here
        : boxed()
            .filter(same)
            .sort((a, b) => (a.connectedAt < b.connectedAt ? 1 : -1))[0];
      let held: Held | undefined;
      if (!stays) {
        if (!here && !nothingHere()) held = putAside();
        moveAll([...(here ? away(here.id) : []), ...(own ? back(own.id) : [])]);
      }
      const note: Note = {
        ...(own ?? fresh([], server, null, held)),
        server,
        account: paired.account ?? null,
        connectedAt: new Date().toISOString(),
      };
      note.pairings = [...note.pairings, hashOf(paired.token)].slice(
        -PAIRINGS_KEPT,
      );
      write(note);
      return opened(note);
    },

    /**
     * Whose things a command typed on this computer is about; null when nobody's. One that adds
     * something may come before any account was ever connected here: it is then the first one's.
     */
    command(adds: boolean): OpenAccount | null {
      // Looking at a place where nothing ever was leaves nothing there.
      if (!adds && !isThere(places.stateFile) && !isThere(noteFile))
        return null;
      return exclusive(() => {
        const account = accounts.settle(readCredentials(places.stateFile));
        if (account || !adds) return account;
        if (isThere(noteFile) || !nothingHere())
          throw new AccountsError(NOT_CONNECTED);
        const note = fresh([], null);
        write(note);
        return opened(note);
      });
    },

    /** The server says whose computer this is. False when it is not the account whose things lie open. */
    named(id: string, account: string): boolean {
      const known = readNote(noteFile);
      if (known?.id === id && known.account === account) return true;
      return exclusive(() => {
        const note = readNote(noteFile);
        if (note?.id !== id) return false;
        if (note.account !== null) return note.account === account;
        write({ ...note, account });
        return true;
      });
    },

    /** The person chose again, so there is nothing left to remind them of. */
    choseAgain(id: string, what: "folders" | "apps"): void {
      exclusive(() => {
        const note = readNote(noteFile);
        if (note?.id !== id || !note.held) return;
        const { held: before, ...rest } = note;
        // The working files are spoken of with the folders, so they go together.
        const held =
          what === "folders"
            ? { ...before, folders: 0, files: false }
            : { ...before, apps: 0 };
        write(
          held.folders || held.apps || held.files ? { ...rest, held } : rest,
        );
      });
    },

    hold(id: string): AccountHold {
      const mine = () => readNote(noteFile)?.id === id;
      return {
        mine,
        change: (change) =>
          exclusive(() => {
            if (!mine()) throw new AccountsError(MOVED_AWAY);
            return change();
          }),
      };
    },
  };
  return accounts;
}
