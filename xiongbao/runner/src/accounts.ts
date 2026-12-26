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
import { dirname, join } from "node:path";
import { APPS_FILE, createAppRegistry } from "./apps";
import { type RunnerCredentials, readCredentials } from "./credentials";
import { claimUnmarked } from "./journal";
import { createRootRegistry, PROJECTS_DIR, ROOTS_FILE } from "./roots";

/**
 * Whose computer this is, and that what one account shared here is never the next one's.
 *
 * A computer is connected to one account at a time, and pairing it again moves it to another. What the
 * first one allowed on it (folders, local apps) and what its coworkers left on it (the workspace,
 * project clones, browser sign-ins, the external agents' adapters) stays that account's: another
 * account on the same server, another tenant, or the same person on another server gets none of it.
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
 * connected. A computer that provably was only ever paired once has one possible owner, and keeps
 * everything ({@link Accounts.settle}). On any other, all of it is put into a box that no account opens,
 * also what was added since the last pairing: the only thing that could tell it apart is the computer's
 * clock, which anybody can set. The person is told how much it was, and chooses again what to share.
 *
 * WHO THE OWNER IS, THE SERVER SAYS (`account`, when pairing and in its welcome). A server that does
 * not say leaves every pairing on its own: the same account starts empty after pairing again, which is
 * the safe way to be wrong.
 */

/** Beside what lies open: whose it is. Moves with it. */
export const ACCOUNT_FILE = "runner-account.json";
/** The boxes of the accounts that are not connected. */
export const ACCOUNTS_DIR = "runner-accounts";
/** Where the external employees' adapters start (acp/manifest.ts): what one leaves there, the next runs. */
export const ADAPTERS_DIR = "acp-adapters";
/** A box no account opens. */
const HELD = "held-";
/** More than one, so a pairing whose token could not be written down leaves the one before in force. */
const PAIRINGS_KEPT = 5;
/** Writing a new file takes no longer; pairing again by hand takes longer. */
const SAME_MOMENT_MS = 1_000;
/** What a program that holds a file open answers with, on Windows for the most part. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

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

/** Something here could not be moved, so the switch was taken back. */
export class FilesInUse extends AccountsError {
  /** `whole`: everything is where it was. Otherwise the next start puts the rest right. */
  constructor(readonly whole: boolean) {
    super(FILES_IN_USE);
  }
}

export const NOT_CONNECTED =
  "这台电脑还没有连接到账号。请先连接，再添加文件夹或本机应用。";
export const MOVED_AWAY =
  "这台电脑刚刚换了账号，这次操作没有进行。请重新打开设备端再试。";
/** With a token kept elsewhere (`--state`), a command that does not name it finds none. */
const NOT_CONNECTED_HERE =
  "这台电脑现在没有连接到账号。请先连接，再查看或添加文件夹和本机应用。如果连接时用了 --state，这里也要带上同样的 --state。";
const UNREADABLE =
  "读不出这台电脑现在属于哪个账号，所以没有打开任何账号的文件夹和本机应用。请重新打开设备端再试。";
const FILES_IN_USE =
  "要先把以前的文件收起来，但其中有文件正在使用。请关掉打开着这些文件的程序或文件夹窗口，再试一次。";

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

/** Nothing is there: the only failure to look that says so. */
const isMissing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function isEmptyFolder(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

function writePrivately(
  file: string,
  contents: string,
  move: (from: string, to: string) => void,
): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
  } catch {
    // A filesystem without modes still got a file it created private.
  }
  move(temporary, file);
}

/** What `step` gives, waited for while another program holds the file. */
function patiently<T>(patienceMs: number, step: () => T): T {
  const until = Date.now() + patienceMs;
  for (;;) {
    try {
      return step();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (!BUSY.has(code ?? "") || Date.now() >= until) throw error;
      Bun.sleepSync(200);
    }
  }
}

function parseNote(text: string): Note | null {
  try {
    const note = JSON.parse(text) as Partial<Note>;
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
    // Not one of ours: then nobody is known to own what lies here.
  }
  return null;
}

/** The larger of the two, so that a switch tried twice counts nothing twice. */
function bothHeld(one: Held | undefined, other: Held | undefined) {
  const held: Held = {
    folders: Math.max(one?.folders ?? 0, other?.folders ?? 0),
    apps: Math.max(one?.apps ?? 0, other?.apps ?? 0),
    files: Boolean(one?.files || other?.files),
  };
  return held.folders || held.apps || held.files ? { held } : {};
}

export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(
  places: {
    dataDir: string;
    stateFile: string;
    journalFile: string;
    workspaceDir: string;
    /** Where profiles lie unless another place was asked for; there, each account has its own folder. */
    profileRoot: string;
  },
  /** Tests make a move or a look fail, or end the process in the middle of a switch. */
  deps: {
    rename?: typeof renameSync;
    read?: (file: string) => string;
    patienceMs?: number;
  } = {},
) {
  const rename = deps.rename ?? renameSync;
  const read = deps.read ?? ((file: string) => readFileSync(file, "utf8"));
  // Windows refuses to move what a program has open, and a scanner opens a file for a moment.
  const patienceMs =
    deps.patienceMs ?? (process.platform === "win32" ? 10_000 : 0);
  const noteFile = join(places.dataDir, ACCOUNT_FILE);
  const boxes = join(places.dataDir, ACCOUNTS_DIR);
  const rootsFile = join(places.dataDir, ROOTS_FILE);
  const appsFile = join(places.dataDir, APPS_FILE);
  const projects = join(places.dataDir, PROJECTS_DIR);
  const adapters = join(places.dataDir, ADAPTERS_DIR);
  /** Everything that is one account's: where it lies open, and where in a box. */
  const belongings = (box: string): [open: string, boxed: string][] => [
    [places.workspaceDir, join(boxes, box, "runner-workspace")],
    [projects, join(boxes, box, PROJECTS_DIR)],
    [places.profileRoot, join(boxes, box, "runner-browser-profiles")],
    [adapters, join(boxes, box, ADAPTERS_DIR)],
    [rootsFile, join(boxes, box, ROOTS_FILE)],
    [appsFile, join(boxes, box, APPS_FILE)],
  ];

  /**
   * Whose things a note says these are; null when there is none, or not one of ours. A note that is
   * there and cannot be read is neither: then nothing is moved and nothing is served.
   */
  const readNote = (file: string): Note | null => {
    let text: string;
    try {
      text = patiently(Math.min(patienceMs, 2_000), () => read(file));
    } catch (error) {
      if (isMissing(error)) return null;
      console.error(
        `runner: could not read whose files these are (${error instanceof Error ? error.message : String(error)})`,
      );
      throw new AccountsError(UNREADABLE);
    }
    return parseNote(text);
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

  const move = (from: string, to: string) =>
    patiently(patienceMs, () => rename(from, to));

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
      let whole = true;
      try {
        for (const [from, to] of done.reverse()) move(to, from);
      } catch {
        // Stopped where it is, so the notes still say whose the rest is: the next start brings it.
        whole = false;
      }
      console.error(
        `runner: could not move this account's files (${error instanceof Error ? error.message : String(error)})`,
      );
      throw new FilesInUse(whole);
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

  const write = (note: Note, file = noteFile) => {
    try {
      writePrivately(file, `${JSON.stringify(note, null, 2)}\n`, move);
    } catch (error) {
      if (BUSY.has((error as NodeJS.ErrnoException).code ?? ""))
        throw new FilesInUse(true);
      throw error;
    }
  };
  const fresh = (pairings: string[], server: string | null): Note => ({
    id: randomUUID(),
    server,
    account: null,
    pairings,
    connectedAt: new Date().toISOString(),
  });
  const opened = (note: Note): OpenAccount => ({
    id: note.id,
    ...(note.held ? { held: note.held } : {}),
  });
  const boxed = (): Note[] => {
    let names: string[];
    try {
      names = readdirSync(boxes);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return names.flatMap((box) => {
      const note = box.startsWith(HELD)
        ? null
        : readNote(join(boxes, box, ACCOUNT_FILE));
      return note?.id === box ? [note] : [];
    });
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

  /** How much lies here that a person would miss. */
  const lying = (): Held => ({
    folders: createRootRegistry(places).list().length,
    apps: createAppRegistry(places).list().length,
    files: [places.workspaceDir, projects, places.profileRoot].some(
      (folder) => isThere(folder) && !isEmptyFolder(folder),
    ),
  });

  /**
   * Puts away what lies here, into the box of `here` or, when nobody is known to own it, into one that
   * no account opens; and brings out what `next` has. Its note is written into its box first, so that a
   * switch that is cut off is finished as this one, with what the person is to be told in it.
   */
  const replace = (here: Note | null, next: Note) => {
    const box = join(boxes, next.id);
    const first = !isThere(box);
    write(next, join(box, ACCOUNT_FILE));
    try {
      moveAll([
        ...away(here?.id ?? `${HELD}${randomUUID()}`),
        ...back(next.id),
      ]);
    } catch (error) {
      if (first && error instanceof FilesInUse && error.whole)
        try {
          // Nobody's yet, and nothing but its note is in it.
          rmSync(join(box, ACCOUNT_FILE), { force: true });
          rmdirSync(box);
        } catch {
          // Left there, it is an empty box.
        }
      throw error;
    }
  };

  /**
   * Whether this file system keeps the time a file was made when it is written over in place, which is
   * how every version pairs a computer again. Tried rather than assumed.
   */
  const keepsBirthTimes = (): boolean =>
    patiently(patienceMs, () => {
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
      } finally {
        try {
          rmSync(trial, { recursive: true, force: true });
        } catch {
          // An empty trial left behind says nothing about the file system.
        }
      }
    });

  /**
   * Whether this computer was only ever paired once: the token was never written over since its file
   * was made, nothing that belongs to an account is older than that, no other token was ever used here
   * (`--state`), and none of it was made in the same moment, as in a copy of another computer's files.
   */
  const pairedOnlyOnce = (): boolean => {
    try {
      const state = statSync(places.stateFile);
      const made = state.birthtimeMs;
      if (!made || Math.abs(state.mtimeMs - made) > SAME_MOMENT_MS)
        return false;
      const born = (file: string) =>
        statSync(file, { throwIfNoEntry: false })?.birthtimeMs;
      const older = (at: number) => !(at >= made - SAME_MOMENT_MS);
      const later = (at: number | undefined) =>
        at === undefined || at > made + SAME_MOMENT_MS;
      const files = belongings("").map(([open]) => open);
      if (
        [places.journalFile, ...files].some((file) => {
          const at = born(file);
          return at !== undefined && older(at);
        })
      )
        return false;
      if (
        readdirSync(places.dataDir).some(
          (name) =>
            name.endsWith(".actions.sqlite") &&
            join(places.dataDir, name) !== places.journalFile,
        )
      )
        return false;
      const contents = [
        appsFile,
        ...[places.workspaceDir, projects, places.profileRoot].flatMap(
          (folder) =>
            isThere(folder)
              ? readdirSync(folder).map((name) => join(folder, name))
              : [],
        ),
      ];
      if (!contents.every((file) => later(born(file)))) return false;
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

  /** What a version without accounts left here, for the one pairing it has. */
  const adopt = (credentials: RunnerCredentials, note: Note | null): Note => {
    const own = fresh(
      [hashOf(credentials.token)],
      serverOf(credentials.server),
    );
    if (!note && pairedOnlyOnce()) {
      write(own);
      claimUnmarked(places.journalFile, own.id);
      return own;
    }
    const next = { ...own, ...bothHeld(lying(), note?.held) };
    replace(null, next);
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
      const next = here ? own : { ...own, ...bothHeld(own.held, lying()) };
      replace(here, next);
      return opened(next);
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
      // Shown to be another account's, it is that one's to miss. Otherwise it may be this one's.
      const another =
        here && here.account !== null && paired.account !== undefined;
      const note: Note = {
        ...(own ?? fresh([], server)),
        server,
        account: paired.account ?? null,
        connectedAt: new Date().toISOString(),
        ...bothHeld(own?.held, stays || another ? undefined : lying()),
      };
      note.pairings = [...note.pairings, hashOf(paired.token)].slice(
        -PAIRINGS_KEPT,
      );
      if (stays) write(note);
      else replace(here, note);
      return opened(note);
    },

    /**
     * Whether what lies here can be put away: does it, and brings it back. Asked before a pairing code
     * is spent, because a file in use found after that leaves the computer connected to nobody. Throws
     * {@link FilesInUse}. Inside {@link exclusive}.
     */
    rehearse(): void {
      const here = readNote(noteFile);
      if (here?.pairings.length === 0) return;
      const box = here?.id ?? `${HELD}${randomUUID()}`;
      const moves = away(box).filter(([open]) => isThere(open));
      moveAll(moves);
      moveAll(
        moves.map(([open, boxed]): [string, string] => [boxed, open]).reverse(),
      );
      if (!here && moves.length) rmdirSync(join(boxes, box));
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
        if (account) return account;
        if (isThere(noteFile)) throw new AccountsError(NOT_CONNECTED_HERE);
        if (!adds) return null;
        if (!nothingHere()) throw new AccountsError(NOT_CONNECTED);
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

    /** The person chose again, so there is nothing left to remind them of. What is left, if anything. */
    choseAgain(id: string, what: "folders" | "apps"): Held | undefined {
      return exclusive(() => {
        const note = readNote(noteFile);
        if (note?.id !== id || !note.held) return undefined;
        const { held: before, ...rest } = note;
        // The working files are spoken of with the folders, so they go together.
        const held =
          what === "folders"
            ? { ...before, folders: 0, files: false }
            : { ...before, apps: 0 };
        const next: Note = { ...rest, ...bothHeld(held, undefined) };
        write(next);
        return next.held;
      });
    },

    hold(id: string): AccountHold {
      const theirs = () => {
        try {
          return readNote(noteFile)?.id === id;
        } catch {
          // Whose it is cannot be read, so it is not served as this one's.
          return false;
        }
      };
      return {
        // Looked at again with nobody moving anything: a switch may only be tried ({@link rehearse}).
        mine: () => theirs() || exclusive(theirs),
        change: (change) =>
          exclusive(() => {
            if (!theirs()) throw new AccountsError(MOVED_AWAY);
            return change();
          }),
      };
    },
  };
  return accounts;
}
