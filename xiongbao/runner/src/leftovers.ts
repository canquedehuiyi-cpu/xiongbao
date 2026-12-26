import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

/**
 * The programs that would go on in one account's folders after the computer moved to another.
 *
 * A command's own group is ended with the runner (`commands.ts`). A program that made a session of its
 * own (tmux, screen, a daemon) is in no such group any more, and nobody's child: on macOS and Linux it
 * goes on when the runner has ended, was killed, or serves another account by now. It knows the folders
 * it works in by their full path, and that path is the next account's folder after a move
 * (`accounts.ts`). So nothing is moved before {@link Leftovers.clear} has found nobody. On Windows the
 * device app's job object ends all of it, and a folder that somebody works in cannot be moved.
 *
 * A COWORKER'S ARE ENDED. Everything a coworker starts here is marked ({@link Leftovers.mark}), and what
 * it starts inherits the mark. The versions from before marked nothing, but gave each command the
 * workspace as its HOME, which nothing else on a computer has (unless it is the owner's own). macOS
 * shows nobody the environment of the system's own programs (`/bin/sh`, `/usr/bin/perl`): one of those
 * that nobody started any more, in one of these folders, is taken for a coworker's too. They are asked
 * first (SIGTERM), because it may be an editor that a coworker opened for the person. And only here, not
 * whenever the runner ends: the device app is restarted and updated with the same account's work open.
 *
 * ANYBODY ELSE'S IS IN THE WAY. A coworker can also start one through a program of the owner's, a tmux
 * they had open, and then nothing tells it from the owner's own. So what works in these folders, or
 * was started with one of them in its arguments, is not ended but named, and nothing is moved.
 *
 * NOT KNOWING IS NOT NOBODY. When the system does not say what is running, nothing is moved either.
 *
 * NOT FOUND: one that wiped its environment, or was started through the owner's own programs, and that
 * neither works in these folders nor names them; and one that Linux shows only to root (`ssh-agent`). The owner's local apps are theirs, and are not marked.
 */
export const STARTED_FOR = "XB_STARTED_FOR";

/** Looked at again until nothing is found, at most this long; asked to end first, then killed. */
const CLEAR_MS = 5_000;
const ASKED_MS = 2_000;

export type RunningProgram = {
  pid: number;
  parent: number;
  name: string;
  /** What it was started with; null where the system shows it to nobody. */
  env: { mark: string | null; home: string | null } | null;
  args: string;
  /** Where it works. Looked up only when asked, since on macOS that takes a program of its own. */
  cwd?: () => string | null;
};

/** Why nothing may be moved, and the programs it is about. */
export type StillHere = {
  why: "will not end" | "works here" | "cannot tell";
  programs: string[];
};

export type Leftovers = {
  /** Goes into the environment of whatever a coworker starts. */
  mark: Record<string, string>;
  /**
   * Ends what coworkers left running, and says what still keeps these folders from being moved; null
   * when nothing does. What this process started, and what it was started from, does not count.
   */
  clear: (folders: string[]) => StillHere | null;
};

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const isWithin = (folder: string, path: string) => {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
};
/** Whether this path, or one below it, stands in what a program was started with. */
const names = (args: string, folder: string) => {
  const isPartOfName = (letter = "") => /[\p{L}\p{N}._-]/u.test(letter);
  for (
    let at = args.indexOf(folder);
    at >= 0;
    at = args.indexOf(folder, at + 1)
  )
    if (!isPartOfName(args[at - 1]) && !isPartOfName(args[at + folder.length]))
      return true;
  return false;
};

/** The processes that parent links lead to from these, themselves included. */
function withChildren(
  roots: Iterable<number>,
  programs: RunningProgram[],
): Set<number> {
  const all = new Set(roots);
  for (let more = true; more; ) {
    more = false;
    for (const { pid, parent } of programs)
      if (all.has(parent) && !all.has(pid)) {
        all.add(pid);
        more = true;
      }
  }
  return all;
}

export function createLeftovers(
  places: { dataDir: string; workspaceDir: string },
  deps: {
    look?: () => RunningProgram[];
    kill?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
    self?: number;
    clearMs?: number;
    askedMs?: number;
    platform?: NodeJS.Platform;
  } = {},
): Leftovers {
  const platform = deps.platform ?? process.platform;
  const look = deps.look ?? (platform === "darwin" ? lookOnMacOS : lookOnLinux);
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const self = deps.self ?? process.pid;
  // Not the path itself: an external employee in a shared folder has no business with where this is.
  const markOf = () =>
    createHash("sha256")
      .update(real(places.dataDir))
      .digest("hex")
      .slice(0, 32);

  const find = (folders: string[]) => {
    const programs = look();
    const byPid = new Map(programs.map((program) => [program.pid, program]));
    // A list without the one who asks is not the list.
    if (!byPid.has(self)) throw new Error("this process is not on the list");
    const mark = markOf();
    const homes = new Set([places.workspaceDir, real(places.workspaceDir)]);
    // `--workspace` may be the owner's home folder itself: then everything they run has it.
    const owners = [homedir(), process.env.HOME ?? homedir()].map(real);
    if (owners.includes(real(places.workspaceDir))) homes.clear();
    const isHere = ({ args, cwd }: RunningProgram) => {
      const where = cwd?.() ?? null;
      return folders.some(
        (folder) =>
          (where !== null && isWithin(real(folder), where)) ||
          [folder, real(folder)].some((path) => names(args, path)),
      );
    };
    /** Nobody started it any more; somebody's own terminal in that folder has the terminal above it. */
    const isAlone = ({ parent }: RunningProgram) =>
      parent === 1 || byPid.get(parent)?.name === "systemd";
    const isCoworkers = (program: RunningProgram): boolean =>
      program.env
        ? program.env.mark === mark || homes.has(program.env.home ?? "")
        : isAlone(program) && isHere(program);

    // This process, what it started, and what it was itself started from.
    const ours = withChildren([self], programs);
    for (let pid = self; pid > 1; pid = byPid.get(pid)?.parent ?? 0)
      ours.add(pid);
    const others = programs.filter(({ pid }) => !ours.has(pid));
    const left = withChildren(
      programs.filter(isCoworkers).map(({ pid }) => pid),
      programs,
    );
    const theirs = others.filter(({ pid }) => left.has(pid));
    return {
      theirs,
      // Asked only once the coworkers' are gone.
      others: () => others.filter((one) => !left.has(one.pid) && isHere(one)),
      say: ({ name, pid, parent }: RunningProgram) => {
        const above = parent > 1 ? byPid.get(parent)?.name : undefined;
        return above && above !== "systemd"
          ? `${name}（进程号 ${pid}，由 ${above} 打开）`
          : `${name}（进程号 ${pid}）`;
      },
    };
  };

  return {
    get mark() {
      return { [STARTED_FOR]: markOf() };
    },
    clear(folders) {
      if (platform !== "darwin" && platform !== "linux") return null;
      const askedMs = deps.askedMs ?? ASKED_MS;
      const clearMs = deps.clearMs ?? CLEAR_MS;
      const asked = new Map<number, number>();
      /** From the end of the first look: on a busy computer that alone may take long. */
      let began: number | undefined;
      let hasKilled = false;
      let looksTooLate = 0;
      for (;;) {
        let still: StillHere | null;
        let because = "";
        let killedBefore = false;
        try {
          const { theirs, others, say } = find(folders);
          const now = Date.now();
          began ??= now;
          killedBefore = hasKilled;
          for (const { pid } of theirs) {
            const since = asked.get(pid);
            const isLate =
              now - began >= clearMs ||
              (since !== undefined && now - since >= askedMs);
            if (since !== undefined && !isLate) continue;
            if (since === undefined) asked.set(pid, now);
            if (isLate) hasKilled = true;
            try {
              kill(pid, isLate ? "SIGKILL" : "SIGTERM");
            } catch {
              // Over already, or not ours to end: the next look tells.
            }
          }
          const inTheWay = theirs.length ? [] : others();
          still = theirs.length
            ? { why: "will not end", programs: theirs.map(say) }
            : inTheWay.length
              ? { why: "works here", programs: inTheWay.map(say) }
              : null;
        } catch (error) {
          still = { why: "cannot tell", programs: [] };
          because = error instanceof Error ? error.message : String(error);
        }
        if (!still) return null;
        began ??= Date.now();
        const isOver = Date.now() - began >= clearMs;
        if (isOver) looksTooLate += 1;
        // However late a look came: what it killed is looked at again, and what it only saw once more.
        const isKnown =
          still.why === "will not end" ? killedBefore : looksTooLate > 1;
        if (isOver && isKnown) {
          if (because)
            console.error(
              `runner: could not look for programs left running (${because})`,
            );
          return still;
        }
        // One that is just ending, or was just started by one that is.
        Bun.sleepSync(Math.min(100, askedMs));
      }
    },
  };
}

const valueIn = (env: string[], name: string) =>
  env.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1) ??
  null;

function lookOnLinux(): RunningProgram[] {
  const uid = process.getuid?.();
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      const at = `/proc/${name}`;
      try {
        if (statSync(at).uid !== uid) return [];
        // `pid (name) state parent …`, where the name may hold anything.
        const stat = readFileSync(`${at}/stat`, "utf8");
        const [state, parent] = stat
          .slice(stat.lastIndexOf(")") + 2)
          .split(" ");
        if (state === "Z" || state === "X") return [];
        const env = readFileSync(`${at}/environ`, "utf8").split("\0");
        return [
          {
            pid: Number(name),
            parent: Number(parent),
            name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
            // Some programs write their title over it.
            env: env.some((entry) => /^(PATH|HOME)=/.test(entry))
              ? { mark: valueIn(env, STARTED_FOR), home: valueIn(env, "HOME") }
              : null,
            args: readFileSync(`${at}/cmdline`, "utf8").replaceAll("\0", " "),
            cwd: () => {
              try {
                return readlinkSync(`${at}/cwd`);
              } catch {
                return null;
              }
            },
          },
        ];
      } catch {
        // Over already, or closed to us as another person's is.
        return [];
      }
    });
}

/**
 * What `ps` prints on macOS, without the environments and with them (`-E`): there the environment
 * stands after the arguments, with nothing between.
 */
export function readMacOSPrograms(
  printed: { plain: string; withEnv: string },
  uid: number | undefined,
  readPlaces: () => Map<number, string>,
): RunningProgram[] {
  const read = (lines: string) =>
    lines.split("\n").flatMap((line) => {
      const [, pid, parent, owner, state, command] =
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
      return pid && command && Number(owner) === uid && !state?.startsWith("Z")
        ? [{ pid: Number(pid), parent: Number(parent), command }]
        : [];
    });
  const args = new Map(
    read(printed.plain).map(({ pid, command }) => [pid, command]),
  );
  let places: Map<number, string> | undefined;
  return read(printed.withEnv).map(({ pid, parent, command }) => {
    const shown = / (PATH|HOME)=/.test(command);
    const mark = new RegExp(` ${STARTED_FOR}=([0-9a-f]+)`).exec(command);
    // A path may hold spaces, so it ends where the next name begins.
    const home = / HOME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/.exec(command);
    return {
      pid,
      parent,
      name: basename(command.split(" ")[0] ?? ""),
      env: shown ? { mark: mark?.[1] ?? null, home: home?.[1] ?? null } : null,
      args: args.get(pid) ?? "",
      cwd: () => {
        places ??= readPlaces();
        return places.get(pid) ?? null;
      },
    };
  });
}

/** `lsof -Fpn`: a line `p<pid>`, then what was asked about it, the path on a line `n<path>`. */
export function readCwds(printed: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of printed.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n")) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

function lookOnMacOS(): RunningProgram[] {
  const print = (command: string, args: string[]) => {
    const { stdout, error, signal } = spawnSync(command, args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    // Its status says little: `lsof` gives 1 when one of many had ended meanwhile.
    if (error || signal || !stdout)
      throw (
        error ?? new Error(`${command} said nothing (${signal ?? "ended"})`)
      );
    return stdout;
  };
  const columns = ["pid", "ppid", "uid", "state", "command"].flatMap((name) => [
    "-o",
    `${name}=`,
  ]);
  const uid = process.getuid?.();
  return readMacOSPrograms(
    {
      withEnv: print("/bin/ps", ["-A", "-E", "-ww", ...columns]),
      plain: print("/bin/ps", ["-A", "-ww", ...columns]),
    },
    uid,
    () => {
      const places = readCwds(
        print("/usr/sbin/lsof", [
          ...["-a", "-n", "-P", "-w", "-d", "cwd", "-Fpn"],
          ...["-u", String(uid)],
        ]),
      );
      if (!places.has(process.pid))
        throw new Error("lsof did not say where this process works");
      return places;
    },
  );
}
