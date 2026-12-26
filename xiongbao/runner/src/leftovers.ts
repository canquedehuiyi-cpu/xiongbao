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
import { basename, isAbsolute, relative, resolve } from "node:path";

/**
 * The programs that this computer's coworkers started and that outlived what started them.
 *
 * A command's own group is ended with the runner (`commands.ts`). A program that made a session of its
 * own (tmux, screen, a daemon) is in no such group any more, and nobody's child: on macOS and Linux it
 * goes on when the runner has ended, was killed, or serves another account by now. It knows the folders
 * it works in by their full path, and that path is the next account's folder after a move
 * (`accounts.ts`). So everything a coworker starts here is marked ({@link Leftovers.mark}), what it
 * starts inherits the mark, and whatever bears it is ended with the runner and once more before
 * anything is moved. On Windows the device app's job object ends all of it.
 *
 * WHAT IS NOT MARKED. The versions from before marked nothing, but gave each command the workspace as
 * its HOME, which nothing else on a computer has (unless it is the owner's own). macOS shows nobody the environment of the system's own
 * programs (`/bin/sh`, `/usr/bin/perl`): one of those that nobody started any more, in a folder of this
 * data directory, is taken for a leftover too. A program that wiped its environment and went elsewhere is
 * not found. Neither are the owner's local apps, which run as the owner's own programs do.
 */
export const STARTED_FOR = "XB_STARTED_FOR";

/** Killed and looked at again until nothing is found, at most this long. */
const END_MS = 2_000;

export type RunningProgram = {
  pid: number;
  parent: number;
  name: string;
  /** What it was started with; null where the system shows it to nobody. */
  env: { mark: string | null; home: string | null } | null;
  /** Where it works, looked up only for those whose environment cannot be seen. */
  cwd?: () => string | null;
};

export type Leftovers = {
  /** Goes into the environment of whatever a coworker starts. */
  mark: Record<string, string>;
  /**
   * Ends what bears the mark, and gives the names of what would not end. What this process itself still
   * has running is left alone unless `mine`: it is ended by whoever started it, in good order.
   */
  end: (options?: { mine?: boolean }) => string[];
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
  return !way.startsWith("..") && !isAbsolute(way);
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
    kill?: (pid: number) => void;
    self?: number;
    endMs?: number;
    platform?: NodeJS.Platform;
  } = {},
): Leftovers {
  const platform = deps.platform ?? process.platform;
  const look = deps.look ?? (platform === "darwin" ? lookOnMacOS : lookOnLinux);
  const kill = deps.kill ?? ((pid) => process.kill(pid, "SIGKILL"));
  const self = deps.self ?? process.pid;
  // Not the path itself: an external employee in a shared folder has no business with where this is.
  const markOf = () =>
    createHash("sha256")
      .update(real(places.dataDir))
      .digest("hex")
      .slice(0, 32);

  const found = (mine: boolean): RunningProgram[] => {
    const programs = look();
    const byPid = new Map(programs.map((program) => [program.pid, program]));
    const mark = markOf();
    const homes = new Set([places.workspaceDir, real(places.workspaceDir)]);
    // `--workspace` may be the owner's home folder itself: then everything they run has it.
    for (const own of [homedir(), process.env.HOME ?? homedir()])
      if (homes.has(own) || homes.has(real(own))) homes.clear();
    const dataDir = real(places.dataDir);
    const isLeft = ({ parent, env, cwd }: RunningProgram): boolean => {
      if (env) return env.mark === mark || homes.has(env.home ?? "");
      // Somebody's own terminal in that folder has the terminal above it; this has nobody.
      const above = byPid.get(parent);
      if (parent !== 1 && above?.name !== "systemd") return false;
      const where = cwd?.() ?? null;
      return where !== null && isWithin(dataDir, where);
    };
    const left = withChildren(
      programs.filter(isLeft).map(({ pid }) => pid),
      programs,
    );
    // Never this process, or what it was itself started from.
    for (let pid = self; pid > 1; pid = byPid.get(pid)?.parent ?? 0)
      left.delete(pid);
    if (!mine)
      for (const pid of withChildren([self], programs)) left.delete(pid);
    return programs.filter(({ pid }) => left.has(pid));
  };

  return {
    get mark() {
      return { [STARTED_FOR]: markOf() };
    },
    end({ mine = false } = {}) {
      if (platform !== "darwin" && platform !== "linux") return [];
      const until = Date.now() + (deps.endMs ?? END_MS);
      for (;;) {
        let left: RunningProgram[];
        try {
          left = found(mine);
        } catch (error) {
          console.error(
            `runner: could not look for programs left running (${error instanceof Error ? error.message : String(error)})`,
          );
          return [];
        }
        if (!left.length) return [];
        if (Date.now() >= until)
          return left.map(({ name, pid }) => `${name}（进程号 ${pid}）`);
        for (const { pid } of left)
          try {
            kill(pid);
          } catch {
            // Over already, or not ours to end: the next look tells.
          }
        // What it was just starting is found by the next look.
        Bun.sleepSync(30);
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

/** What `ps` prints on macOS with `-E`: the environment stands after the arguments, with nothing between. */
export function readMacOSPrograms(
  printed: string,
  uid: number | undefined,
  cwdOf: (pids: number[]) => Map<number, string>,
): RunningProgram[] {
  const unseen: number[] = [];
  let places: Map<number, string> | undefined;
  return printed.split("\n").flatMap((line) => {
    const [, pid, parent, owner, state, command] =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    if (!pid || !command || Number(owner) !== uid || state?.startsWith("Z"))
      return [];
    const shown = / (PATH|HOME)=/.test(command);
    const mark = new RegExp(` ${STARTED_FOR}=([0-9a-f]+)`).exec(command);
    // A path may hold spaces, so it ends where the next name begins.
    const home = / HOME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/.exec(command);
    // The system's own services and the person's applications: nobody started them here.
    const isService =
      /^(\/System\/|\/usr\/libexec\/|\/Library\/|\/Applications\/)|\.app\/Contents\//.test(
        command,
      );
    if (!shown && Number(parent) === 1 && !isService) unseen.push(Number(pid));
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        name: basename(command.split(" ")[0] ?? ""),
        env: shown
          ? { mark: mark?.[1] ?? null, home: home?.[1] ?? null }
          : null,
        cwd: () => {
          if (!unseen.includes(Number(pid))) return null;
          places ??= cwdOf(unseen);
          return places.get(Number(pid)) ?? null;
        },
      },
    ];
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
  const print = (command: string, args: string[]) =>
    spawnSync(command, args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).stdout ?? "";
  return readMacOSPrograms(
    print("/bin/ps", [
      ...["-A", "-E", "-ww"],
      ...["-o", "pid=", "-o", "ppid=", "-o", "uid=", "-o", "state="],
      ...["-o", "command="],
    ]),
    process.getuid?.(),
    (pids) =>
      pids.length
        ? readCwds(
            print("/usr/sbin/lsof", [
              ...["-a", "-n", "-P", "-d", "cwd", "-Fpn"],
              ...["-p", pids.join(",")],
            ]),
          )
        : new Map(),
  );
}
