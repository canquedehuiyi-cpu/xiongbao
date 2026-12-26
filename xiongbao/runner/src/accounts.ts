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
import { createLeftovers, type StillHere } from "./leftovers";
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
 * clock, which anybody can set. Every account that may have owned some of it is told how much lies there
 * ({@link Held}) until it has chosen again what to share.
 *
 * NOTHING CHANGES HANDS WHILE SOMEBODY STILL WORKS HERE. The runner that serves holds a lock for as long
 * as it runs. Another one that starts asks it to end, and waits until it has, before anything is moved
 * ({@link Accounts.takeOver}); a runner of a version that knows nothing of this is noticed by its journal.
 * What an account's coworkers started and left running, also under a runner that was killed, is ended
 * before the move (`leftovers.ts`). What will not end, any other program that works in these folders,
 * and not being able to tell keep the computer where it is.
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
const BOX = /^(held-)?[0-9a-f-]{36}$/;
/** In the folder of the boxes: held by the runner that serves, and what asks that one to end. */
const SERVING = "serving.sqlite";
const LEAVE = "leave";
/** A runner asked to end looks within two seconds, and gives its browser eight. */
const LET_GO_MS = 15_000;
/** One from before cannot be asked, only waited for while it is ending. */
const OLDER_LET_GO_MS = 3_000;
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
  /** The boxes this account need not be told of any more ({@link Held}): it chose again since. */
  chosen?: { folders: string[]; apps: string[] };
};

/**
 * What lies in boxes that may hold this account's things and cannot be shown to: those of nobody, of an
 * account no server named, and of this one's name on another server. Counted where it lies, so that no
 * switch that was cut off can lose count. Only how much: a name would already be telling.
 */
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
  /**
   * `whole`: everything is where it was. Otherwise the next start puts the rest right. `what` is in the
   * way, as a clause, and the `advice` to a person, as sentences.
   */
  constructor(
    readonly whole: boolean,
    readonly what = "其中有文件正在使用",
    readonly advice = "请关掉打开着这些文件的程序或文件夹窗口，再试一次。",
  ) {
    super(`要先把以前的文件收起来，但${what}。${advice}`);
  }

  /** `path` could not be moved. */
  static at(whole: boolean, path: string): FilesInUse {
    const { what, advice } = new FilesInUse(whole);
    return new FilesInUse(whole, what, `${advice}挪不动的是「${path}」。`);
  }

  /** Nothing was moved, because of what still runs here. */
  static by({ why, programs }: StillHere): FilesInUse {
    const which = programs.join("、");
    if (why === "will not end")
      return new FilesInUse(
        true,
        "原来账号的员工启动的程序停不下来",
        `没停下来的是：${which}。请关掉它，或者重新启动电脑，再试一次。`,
      );
    if (why === "works here")
      return new FilesInUse(
        true,
        "还有程序在这些文件夹里运行",
        `正在运行的是：${which}。请先关掉它，再试一次。`,
      );
    return new FilesInUse(
      true,
      "查不出原来账号的程序是不是都停了",
      "请过一会儿再试；还是这样，就重新启动电脑，再试一次。",
    );
  }
}

/** What another account put away here says of itself cannot be read, so nothing can be told apart. */
export class NoteUnreadable extends AccountsError {
  constructor(readonly file: string) {
    super(UNREADABLE);
  }
}

/** A runner works in what would have to be moved. */
export class StillRunning extends AccountsError {
  constructor(message = STILL_RUNNING) {
    super(message);
  }
}

export const NOT_CONNECTED =
  "这台电脑还没有连接到账号。请先连接，再添加文件夹或本机应用。";
export const MOVED_AWAY =
  "这台电脑刚刚换了账号，这次操作没有进行。请重新打开设备端再试。";
/** With a token kept elsewhere (`--state`), a command that does not name it finds none. */
const NOT_CONNECTED_HERE =
  "这台电脑现在没有连接到账号。请先连接，再查看或添加文件夹和本机应用。如果连接时用了 --state，这里也要带上同样的 --state。";
const STILL_RUNNING =
  "这台电脑上还有另一个设备端在运行，用着原来账号的文件，所以这次没有连接。请先退出它（找不到的话，重新启动电脑），再试一次。";
const BUSY_HERE = "设备端正在整理这台电脑上的文件，请稍等一会儿再试。";
const UNREADABLE =
  "读不出这台电脑现在属于哪个账号，所以没有打开任何账号的文件夹和本机应用。请重新打开设备端再试。";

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

const isLocked = (error: unknown) =>
  String((error as NodeJS.ErrnoException).code ?? "").startsWith("SQLITE_BUSY");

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

const isChosen = (chosen: Note["chosen"]) =>
  Array.isArray(chosen?.folders) && Array.isArray(chosen.apps);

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
        ...(isChosen(note.chosen) ? { chosen: note.chosen } : {}),
      };
  } catch {
    // Not one of ours: then nobody is known to own what lies here.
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
    /** Where profiles lie unless another place was asked for; there, each account has its own folder. */
    profileRoot: string;
  },
  /** Tests make a move or a look fail, or end the process in the middle of a switch. */
  deps: {
    rename?: typeof renameSync;
    read?: (file: string) => string;
    patienceMs?: number;
    letGoMs?: number;
    /** Ends what an account left running here, and says what still works in these folders. */
    clearLeftovers?: (folders: string[]) => StillHere | null;
  } = {},
) {
  const rename = deps.rename ?? renameSync;
  const clearLeftovers = deps.clearLeftovers ?? createLeftovers(places).clear;
  const read = deps.read ?? ((file: string) => readFileSync(file, "utf8"));
  // Windows refuses to move what a program has open, and a scanner opens a file for a moment.
  const patienceMs =
    deps.patienceMs ?? (process.platform === "win32" ? 10_000 : 0);
  const noteFile = join(places.dataDir, ACCOUNT_FILE);
  const boxes = join(places.dataDir, ACCOUNTS_DIR);
  const leave = join(boxes, LEAVE);
  const rootsFile = join(places.dataDir, ROOTS_FILE);
  const appsFile = join(places.dataDir, APPS_FILE);
  const projects = join(places.dataDir, PROJECTS_DIR);
  const adapters = join(places.dataDir, ADAPTERS_DIR);
  /** While this process is the one that serves. Kept here: collected, it would let go. */
  let serving: Database | undefined;
  /** Everything that is one account's: where it lies open, and where in a box. */
  const belongings = (box: string): [open: string, boxed: string][] => [
    [places.workspaceDir, join(boxes, box, "runner-workspace")],
    [projects, join(boxes, box, PROJECTS_DIR)],
    [places.profileRoot, join(boxes, box, "runner-browser-profiles")],
    [adapters, join(boxes, box, ADAPTERS_DIR)],
    [rootsFile, join(boxes, box, ROOTS_FILE)],
    [appsFile, join(boxes, box, APPS_FILE)],
  ];
  const openPaths = belongings("").map(([open]) => open);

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
      throw new NoteUnreadable(file);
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
      if (isLocked(error)) throw new AccountsError(BUSY_HERE);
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

  /** Undefined while another runner serves. */
  const beginServing = (): Database | undefined => {
    mkdirSync(boxes, { recursive: true, mode: 0o700 });
    const database = new Database(join(boxes, SERVING), { create: true });
    try {
      database.exec("PRAGMA busy_timeout=0");
      database.exec("BEGIN IMMEDIATE");
      return database;
    } catch (error) {
      database.close();
      if (isLocked(error)) return undefined;
      throw error;
    }
  };

  /**
   * The journals of every token used here: beside the token (`--state`), so in the data directory or in
   * a folder of it that is not another runner's data directory. One kept elsewhere cannot be found.
   */
  const journals = (): string[] => {
    const journalsIn = (folder: string) => {
      try {
        return readdirSync(folder)
          .filter((name) => name.endsWith(".actions.sqlite"))
          .map((name) => join(folder, name));
      } catch {
        return [];
      }
    };
    const own = new Set([boxes, ...openPaths]);
    const anothers = (folder: string) => {
      try {
        return isThere(join(folder, "runner-workspace"));
      } catch {
        // Not this person's to look into, so nothing of theirs is kept there either.
        return true;
      }
    };
    const folders = readdirSync(places.dataDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(places.dataDir, entry.name))
      .filter((folder) => !own.has(folder) && !anothers(folder));
    return [
      ...new Set([
        ...(isThere(places.journalFile) ? [places.journalFile] : []),
        ...[places.dataDir, ...folders].flatMap(journalsIn),
      ]),
    ];
  };

  /** Every version keeps its journal open for as long as it runs. This one opens it once it serves. */
  const olderRuns = (): boolean =>
    journals().some((file) => {
      let database: Database | undefined;
      try {
        database = new Database(file, { create: false, readwrite: true });
        // In this mode the first look takes the whole file, which any other connection prevents.
        database.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE");
        database.exec("BEGIN EXCLUSIVE; COMMIT");
        return false;
      } catch (error) {
        return isLocked(error);
      } finally {
        database?.close();
      }
    });

  /** Runs `change` with nobody working in what it moves. */
  const alone = (change: () => void): void => {
    const held = serving ?? beginServing();
    try {
      // Only a command comes here beside a runner that serves; whoever connects took over first.
      if (!held) throw new StillRunning(BUSY_HERE);
      if (olderRuns()) throw new StillRunning();
      const still = clearLeftovers([...openPaths, boxes]);
      if (still) throw FilesInUse.by(still);
      change();
    } finally {
      if (held !== serving) held?.close();
    }
  };

  const move = (from: string, to: string) =>
    patiently(patienceMs, () => rename(from, to));

  /** All of these moves or none. A process that ends in between is picked up by {@link settle}. */
  const moveAll = (moves: [from: string, to: string][]) => {
    const done: [string, string][] = [];
    let at = "";
    try {
      for (const [from, to] of moves) {
        if (!isThere(from)) continue;
        at = from;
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
      throw FilesInUse.at(whole, at);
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
  const boxNames = (): string[] => {
    try {
      return readdirSync(boxes).filter((name) => BOX.test(name));
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  };
  /** Later than every connection known here: the last one stays the last, whatever the clock was set to. */
  const connectedNow = (): string => {
    let now = Date.now();
    for (const file of [
      noteFile,
      ...boxNames().map((box) => join(boxes, box, ACCOUNT_FILE)),
    ])
      try {
        const before = Date.parse(readNote(file)?.connectedAt ?? "");
        if (before >= now) now = before + 1;
      } catch {
        // Whoever needs what it says finds out.
      }
    return new Date(now).toISOString();
  };
  const fresh = (pairings: string[], server: string | null): Note => ({
    id: randomUUID(),
    server,
    account: null,
    pairings,
    connectedAt: connectedNow(),
  });
  /** The accounts that are not connected, the one that was last connected first. */
  const boxed = (): Note[] =>
    boxNames()
      .flatMap((box) => {
        const note = box.startsWith(HELD)
          ? null
          : readNote(join(boxes, box, ACCOUNT_FILE));
        return note?.id === box ? [note] : [];
      })
      .sort((a, b) => (a.connectedAt < b.connectedAt ? 1 : -1));

  /** How much lies in one place that a person would miss. */
  const lying = (dataDir: string, paths: string[]): Held => ({
    folders: createRootRegistry({ dataDir }).list().length,
    apps: createAppRegistry({ dataDir }).list().length,
    // The workspace, the clones and the browser profiles.
    files: paths
      .slice(0, 3)
      .some((folder) => isThere(folder) && !isEmptyFolder(folder)),
  });
  const lyingIn = (box: string) =>
    lying(
      join(boxes, box),
      belongings(box).map(([, boxed]) => boxed),
    );
  const isNothing = (held: Held) => !held.folders && !held.apps && !held.files;

  /** Without what this account chose anew in another of its boxes: that stays replaced, whatever became of it. */
  const notReplaced = (own: Note[]): Note[] =>
    own.filter(
      ({ id }) =>
        !own.some(
          ({ chosen }) =>
            chosen?.folders.includes(id) || chosen?.apps.includes(id),
        ),
    );
  const missed = (own: Note[]): Note | undefined =>
    notReplaced(own).find(({ id }) => !isNothing(lyingIn(id)));
  /**
   * An account's box. It has more than one if the server did not name it for a while ({@link reunite}):
   * the latest that holds something, or else the latest. A connection that failed leaves a later time
   * than it should, so what was replaced is told by the choice and not by the time.
   */
  const boxOf = (theirs: (note: Note) => boolean): Note | undefined => {
    const own = boxed().filter(theirs);
    return missed(own) ?? notReplaced(own)[0] ?? own[0];
  };

  /** The boxes of {@link Held} for this account. */
  const unclear = (own: Note): string[] =>
    boxNames().filter((box) => {
      if (box === own.id) return false;
      if (box.startsWith(HELD)) return true;
      try {
        const note = readNote(join(boxes, box, ACCOUNT_FILE));
        return (
          // Not one of ours any more, so nobody is known to own what lies there.
          note?.id !== box ||
          note.account === null ||
          own.account === null ||
          note.account === own.account
        );
      } catch {
        // Counted once it can be read.
        return false;
      }
    });
  const heldFor = (own: Note): Held | undefined => {
    const held: Held = { folders: 0, apps: 0, files: false };
    for (const box of unclear(own)) {
      const { folders, apps, files } = lyingIn(box);
      // The working files are spoken of with the folders, so they go together.
      if (!own.chosen?.folders.includes(box)) {
        held.folders += folders;
        held.files ||= files;
      }
      if (!own.chosen?.apps.includes(box)) held.apps += apps;
    }
    return isNothing(held) ? undefined : held;
  };
  const opened = (note: Note): OpenAccount => {
    const held = heldFor(note);
    return { id: note.id, ...(held ? { held } : {}) };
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
    openPaths.every((open) => !isThere(open) || isEmptyFolder(open));

  /**
   * Puts away what lies here, into the box of `here` or, when nobody is known to own it, into one that
   * no account opens; and brings out what `next` has. Its note is written into its box first, so that a
   * switch that is cut off is finished as this one.
   */
  const replace = (here: Note | null, next: Note) =>
    alone(() => {
      const box = join(boxes, next.id);
      const first = !isThere(box);
      const aside = away(here?.id ?? `${HELD}${randomUUID()}`);
      // A note that says whose this is, and is not believed, goes before anything says otherwise: cut
      // off after that, the next start would take what lies here for that account's.
      if (!here) moveAll(aside.splice(-1));
      write(next, join(box, ACCOUNT_FILE));
      try {
        moveAll([...aside, ...back(next.id)]);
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
    });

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
      // A token kept elsewhere (`--state`) says nothing of the others that were used here.
      if (dirname(places.stateFile) !== places.dataDir) return false;
      const state = statSync(places.stateFile);
      const made = state.birthtimeMs;
      if (!made || Math.abs(state.mtimeMs - made) > SAME_MOMENT_MS)
        return false;
      // Of a link, when it was made here: what it leads to is older, or not there, or closed to us.
      const born = (file: string) =>
        patiently(patienceMs, () => lstatSync(file, { throwIfNoEntry: false }))
          ?.birthtimeMs;
      const older = (at: number) => !(at >= made - SAME_MOMENT_MS);
      const later = (at: number | undefined) =>
        at === undefined || at > made + SAME_MOMENT_MS;
      if (
        [places.journalFile, ...openPaths].some((file) => {
          const at = born(file);
          return at !== undefined && older(at);
        })
      )
        return false;
      if (journals().some((file) => file !== places.journalFile)) return false;
      const contents = [
        appsFile,
        ...[places.workspaceDir, projects, places.profileRoot].flatMap(
          (folder) =>
            isThere(folder)
              ? patiently(patienceMs, () => readdirSync(folder)).map((name) =>
                  join(folder, name),
                )
              : [],
        ),
      ];
      if (!contents.every((file) => later(born(file)))) return false;
      const listed = JSON.parse(
        isThere(rootsFile)
          ? patiently(patienceMs, () => read(rootsFile))
          : '{"roots":[]}',
      ) as { roots?: { addedAt?: string }[] };
      return (
        (listed.roots ?? []).every(
          (root) => !older(Date.parse(root?.addedAt ?? "")),
        ) && keepsBirthTimes()
      );
    } catch (error) {
      // What could not be looked at says nothing, and this is decided only once: the next start asks again.
      if ((error as NodeJS.ErrnoException).code && !isMissing(error)) {
        console.error(
          `runner: could not look at what lies here (${error instanceof Error ? error.message : String(error)})`,
        );
        throw new AccountsError(UNREADABLE);
      }
      return false;
    }
  };

  /** It is opened by the token it was left with, so it was not replaced after all, whatever a note says. */
  const usedAgain = (id: string) => {
    const notes = boxed().map((note): [Note, string] => [
      note,
      join(boxes, note.id, ACCOUNT_FILE),
    ]);
    const here = readNote(noteFile);
    if (here) notes.push([here, noteFile]);
    for (const [note, file] of notes) {
      const { folders = [], apps = [] } = note.chosen ?? {};
      if (!folders.includes(id) && !apps.includes(id)) continue;
      const others = (list: string[]) => list.filter((box) => box !== id);
      write(
        { ...note, chosen: { folders: others(folders), apps: others(apps) } },
        file,
      );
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
    replace(null, own);
    return own;
  };

  /**
   * An account the server did not name for a while was started anew in between, and this one's things
   * stayed in its box. Now that it is known whose both are, they come back in place of nothing.
   */
  const reunite = (here: Note): Note => {
    if (here.account === null || !isNothing(lying(places.dataDir, openPaths)))
      return here;
    let others: Note[];
    try {
      others = boxed();
    } catch (error) {
      // One that cannot be read may say that another was replaced. Whose this is, is known all the same.
      if (error instanceof AccountsError) return here;
      throw error;
    }
    const before = missed([
      here,
      ...others.filter(
        ({ account, server }) =>
          account === here.account && server === here.server,
      ),
    ]);
    if (!before) return here;
    const next: Note = {
      ...before,
      pairings: [...before.pairings, ...here.pairings].slice(-PAIRINGS_KEPT),
      connectedAt: connectedNow(),
    };
    replace(here, next);
    return next;
  };

  const accounts = {
    /**
     * Makes this process the one that serves what lies here, until it ends. One that serves already is
     * asked to end, and waited for: what it started works in folders that may be somebody else's next.
     * One from before cannot be asked. Beside it the same account can be served, as ever; where the
     * computer may be about to change hands (`moving`), it has to be gone as well. `ended` hears of one
     * that was asked and ended, also when this then fails.
     */
    async takeOver(moving = false, ended?: () => void): Promise<void> {
      const letGo = async (waitMs: number, tried: () => boolean) => {
        const until = Date.now() + (deps.letGoMs ?? waitMs);
        while (!tried()) {
          if (Date.now() >= until) throw new StillRunning();
          await Bun.sleep(100);
        }
      };
      let asked = false;
      // Also when this process is told to end while it waits.
      const nobodyWaits = () => rmSync(leave, { force: true });
      process.on("exit", nobodyWaits);
      try {
        await letGo(LET_GO_MS, () => {
          serving ??= beginServing();
          // Written again each time: whoever was served first takes it away.
          if (!serving) {
            writeFileSync(leave, String(process.pid), { mode: 0o600 });
            asked = true;
          }
          return serving !== undefined;
        });
      } finally {
        process.off("exit", nobodyWaits);
        nobodyWaits();
      }
      if (asked) ended?.();
      if (moving) await letGo(OLDER_LET_GO_MS, () => !olderRuns());
    },

    /** Another runner is waiting for this one to end ({@link takeOver}). One that was killed is not. */
    askedToLeave(): boolean {
      let waits: number;
      try {
        waits = Number(readFileSync(leave, "utf8"));
      } catch (error) {
        return !isMissing(error);
      }
      if (!waits) return true;
      try {
        process.kill(waits, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
      }
      rmSync(leave, { force: true });
      return false;
    },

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
      if (here?.pairings.includes(hash))
        // Not under a runner that serves what lies here.
        return opened(serving ? reunite(here) : here);
      // Cut off between moving the files and writing the token down: the token decides.
      const own = boxOf((note) => note.pairings.includes(hash));
      if (!own) return opened(adopt(credentials, here));
      usedAgain(own.id);
      replace(here, own);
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
      const own = stays ? here : boxOf(same);
      const note: Note = {
        ...(own ?? fresh([], server)),
        server,
        account: paired.account ?? null,
        connectedAt: connectedNow(),
      };
      note.pairings = [...note.pairings, hashOf(paired.token)].slice(
        -PAIRINGS_KEPT,
      );
      if (!stays) {
        replace(here, note);
        return opened(note);
      }
      write(note);
      try {
        return opened(reunite(note));
      } catch (error) {
        // Where everything is as it was, it is connected all the same: the next start brings them back.
        if (
          error instanceof AccountsError &&
          !(error instanceof FilesInUse && !error.whole)
        )
          return opened(note);
        throw error;
      }
    },

    /**
     * Whether what lies here can be put away: does it, and brings it back. Asked before a pairing code
     * is spent, because a file in use found after that leaves the computer connected to nobody. Throws
     * {@link FilesInUse}. Inside {@link exclusive}.
     */
    rehearse(): void {
      const here = readNote(noteFile);
      if (here?.pairings.length === 0) return;
      // Whose code it is, is found among these.
      boxed();
      const box = here?.id ?? `${HELD}${randomUUID()}`;
      const moves = away(box).filter(([open]) => isThere(open));
      alone(() => {
        moveAll(moves);
        moveAll(
          moves
            .map(([open, boxed]): [string, string] => [boxed, open])
            .reverse(),
        );
      });
      if (!here && moves.length) rmdirSync(join(boxes, box));
    },

    /**
     * What this server calls the account whose things lie open: null when they are another server's or
     * nobody's, undefined when it has not said yet. Inside {@link exclusive}.
     */
    whose(server: string): string | null | undefined {
      const here = readNote(noteFile);
      if (!here || here.server !== serverOf(server)) return null;
      return here.account ?? undefined;
    },

    /**
     * Whose things a command typed on this computer is about; null when nobody's. One that adds
     * something may come before any account was ever connected here: it is then the first one's.
     */
    command(adds: boolean): OpenAccount | null {
      // Looking at a place where nothing ever was leaves nothing there.
      if (!adds && !isThere(places.stateFile) && !isThere(noteFile))
        return null;
      const look = () =>
        exclusive(() => {
          const account = accounts.settle(readCredentials(places.stateFile));
          if (account) return account;
          if (isThere(noteFile)) throw new AccountsError(NOT_CONNECTED_HERE);
          if (!adds) return null;
          if (!nothingHere()) throw new AccountsError(NOT_CONNECTED);
          const note = fresh([], null);
          write(note);
          return opened(note);
        });
      // A runner that has just started is about to put things in place itself.
      const until = Date.now() + (deps.letGoMs ?? OLDER_LET_GO_MS);
      for (;;)
        try {
          return look();
        } catch (error) {
          if (!(error instanceof StillRunning) || Date.now() >= until)
            throw error;
          Bun.sleepSync(200);
        }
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
        if (note?.id !== id || !heldFor(note)) return undefined;
        const next: Note = {
          ...note,
          chosen: {
            folders: [],
            apps: [],
            ...note.chosen,
            [what]: unclear(note),
          },
        };
        write(next);
        return heldFor(next);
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
        mine: () => {
          if (theirs()) return true;
          try {
            return exclusive(theirs);
          } catch {
            return false;
          }
        },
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
