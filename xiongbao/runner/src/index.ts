#!/usr/bin/env bun
/**
 * The runner: this machine, offered to a tenant's coworkers (ticket 016).
 *
 * IT DIALS OUT AND LISTENS TO NOTHING. That is the whole shape of it, and it is not a convenience —
 * the machine a coworker works on is a laptop behind a router, on a café network, with a firewall that
 * should never have to be opened for a piece of software somebody installed. So the connection is
 * always initiated from here, the server answers a socket it did not open, and nothing on this machine
 * binds a port.
 *
 * The credential is a pairing code typed once, from the owner's own screen, and the device token it
 * bought — kept here, on disk, in a file this process creates for itself. There is no password to
 * enter, no login to keep alive, and nothing a screenshot could give away.
 */
import { dlopen } from "bun:ffi";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { hostname, platform, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ACCOUNT_FILE,
  ACCOUNTS_DIR,
  ADAPTERS_DIR,
  AccountsError,
  createAccounts,
  FilesInUse,
  type Held,
  NOT_CONNECTED,
  NoteUnreadable,
  type OpenAccount,
} from "./accounts";
import {
  APP_REF,
  type AppEntry,
  type AppInput,
  createAppRegistry,
} from "./apps";
import { type AcpHost, createAcpHost } from "./acp/host";
import { createAppHost } from "./app-host";
import { createRunnerBrowser, type RunnerBrowser } from "./browser";
import { createBusyReport } from "./busy";
import { createCommandGroups } from "./commands";
import {
  type CredentialStore,
  createFileCredentialStore,
  deviceIdFor,
} from "./credentials";
// --- desktop control (sub-project 2) ---
import type { DesktopEngine } from "../../shared/desktop-control";
import {
  compareDesktopEngines,
  createDesktopActions,
  desktopEngineFor,
  formatEngineComparison,
} from "./desktop/actions";
import {
  type ControlChannel,
  createControlChannel,
  linesOf,
  NO_CONTROL,
} from "./desktop/control";
import { createDesktopSessions, type DesktopSessions } from "./desktop/session";
// --- end desktop control ---
import { createRunnerDispatcher } from "./dispatch";
// --- app discovery (sub-project 3) ---
import type { DiscoverDeps } from "./discover";
import { createDiscoverActions } from "./discover-actions";
// --- end app discovery ---
import {
  browserProfileRootFor,
  createRunnerExecutor,
  type RunnerExecutor,
} from "./execute";
import { createGit } from "./git";
import { createActionJournal } from "./journal";
import { createLeftovers, type Leftovers } from "./leftovers";
import { createRedialWait, holdLink, linkTiming } from "./link";
import { createRootRegistry, type RootMode, type RootRegistry } from "./roots";
import { createRunnerScreens } from "./screencast";

/** The environment twin of `--data-dir`, for a desktop shell that starts the runner as a sidecar. */
export const DATA_DIR_ENV = "XIONGBAO_RUNNER_DATA_DIR";

/**
 * Every place this process writes to, worked out once from the arguments.
 *
 * `dataDir` is the one root. With `--data-dir` (or its environment variable) it is that directory;
 * without, it is the directory the runner was started in, which is where a runner has always put its
 * files — so a machine started the old way finds its token where it left it. Everything else is named
 * relative to it, with the same file names as before:
 *
 *   <dataDir>/runner-state.json                 the credentials (see `credentials.ts`)
 *   <dataDir>/runner-state.json.actions.sqlite  the action journal, beside whichever state file is used
 *   <dataDir>/runner-workspace/                 what the file and shell tools reach
 *   <dataDir>/runner-browser-profiles/          browser profiles, beside the workspace, never inside
 *   <dataDir>/runner-account.json               whose workspace, profiles, folders and apps these are
 *   <dataDir>/runner-accounts/                  those of the accounts that are not connected (accounts.ts)
 */
export type RunnerPaths = {
  dataDir: string;
  /** True when the root was asked for, rather than defaulted to the launch directory. */
  explicitDataDir: boolean;
  workspaceDir: string;
  stateFile: string;
  journalFile: string;
};

export type Options = {
  server: string;
  name: string;
  pair?: string;
  paths: RunnerPaths;
  intervalMs: number;
  browser: {
    /** Of every account. One account's is `profilesOf`. */
    profileRoot: string;
    headless: boolean;
    allowPrivateHosts: boolean;
    executablePath?: string;
    channel?: string;
  };
  // --- desktop control (sub-project 2) ---
  desktop: {
    /** The agent-desktop binary. */
    helper: string;
    /** As asked for; `desktopEngineFor` decides with the platform. */
    engine?: DesktopEngine;
    /** agent-desktop's private state directory, emptied when the runner stops. */
    stateDir: string;
    /** `stdio` when the device app started this runner and talks to it over stdin and stdout. */
    control?: "stdio";
  };
  // --- end desktop control ---
};

// --- desktop control (sub-project 2) ---
const DESKTOP_HELPER_ENV = "XIONGBAO_DESKTOP_HELPER";
const DESKTOP_ENGINE_ENV = "XIONGBAO_DESKTOP_ENGINE";
const DESKTOP_ENGINES: ReadonlySet<string> = new Set<DesktopEngine>([
  "legacy",
  "agent-desktop",
]);

/** Where the external employees' adapters start (acp/manifest.ts): a folder of the runner's own. */
export function acpAdapterDir(dataDir: string): string {
  return join(dataDir, ADAPTERS_DIR);
}

/** Where agent-desktop's state lives inside the data directory. */
function desktopStateDir(dataDir: string): string {
  return join(dataDir, "agent-desktop-state");
}

/**
 * Wipes agent-desktop's state directory at start-up. The CLI only starts when a desktop action needs
 * it, so without this a leftover from a crashed run (control names, the values of fields it read)
 * would survive every later run that never touches the desktop. Best effort: a failure is logged and
 * the runner carries on; the CLI wipes it again on its idle timer and at close.
 */
export function clearDesktopState(
  stateDir: string,
  log: (line: string) => void = console.log,
): void {
  try {
    rmSync(stateDir, { recursive: true, force: true });
  } catch (error) {
    log(
      `runner: could not clear the desktop state directory (${error instanceof Error ? error.message : String(error)}); carrying on`,
    );
  }
}

/**
 * The agent-desktop binary: `--desktop-helper`, else `XIONGBAO_DESKTOP_HELPER`, else the one shipped
 * next to the runner's own executable. Undefined when the flag is there without a path.
 */
function desktopHelperPath(
  args: Map<string, string>,
  env: Record<string, string | undefined>,
  cwd: string,
): string | undefined {
  const helperFlag = args.has("desktop-helper")
    ? (args.get("desktop-helper")?.trim() ?? "")
    : undefined;
  if (helperFlag === "") return undefined;
  const helper = helperFlag || env[DESKTOP_HELPER_ENV]?.trim() || "";
  return helper
    ? resolve(cwd, helper)
    : join(
        dirname(process.execPath),
        `agent-desktop${process.platform === "win32" ? ".exe" : ""}`,
      );
}

/**
 * `--desktop-compare [--desktop-helper PATH]`: null when the arguments are not that command, or the
 * sentence that says what was wrong. Nothing else goes with it: no server, no data directory.
 */
export function parseDesktopCompare(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): { helper: string } | string | null {
  if (!argv.includes("--desktop-compare")) return null;
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index] ?? "";
    if (entry === "--desktop-compare") continue;
    if (entry !== "--desktop-helper")
      return "--desktop-compare takes only --desktop-helper PATH.";
    args.set("desktop-helper", argv[index + 1] ?? "");
    index += 1;
  }
  const helper = desktopHelperPath(args, env, cwd);
  if (helper === undefined) return "--desktop-helper needs a path.";
  return { helper };
}

/**
 * Reads the first ten windows through both engines and prints the table. The old PowerShell reader
 * exists only on Windows; elsewhere its column says so. Nothing is written but what agent-desktop
 * itself needs: its private state directory, made afresh under the system's temporary directory and
 * removed before this returns (a running runner's own state directory is never touched).
 */
export async function runDesktopCompare(
  parsed: { helper: string },
  print: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "xiongbao-desktop-compare-"));
  const legacy = createDesktopActions({
    platform: process.platform,
    engine: "legacy",
  });
  const agentDesktop = createDesktopActions({
    platform: process.platform,
    engine: "agent-desktop",
    helper: parsed.helper,
    stateDir: join(scratch, "agent-desktop-state"),
  });
  try {
    print(
      formatEngineComparison(
        await compareDesktopEngines({ legacy, agentDesktop }),
      ),
    );
    return 0;
  } finally {
    await Promise.allSettled([legacy.close(), agentDesktop.close()]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The desktop engine's settings. The flag wins over the environment; an engine that is neither is
 * never guessed at. With somewhere to say so (`warn`: the runner itself, on stderr), it is taken as
 * not set, the default engine, and said once (final review M7): a misspelt setting must not take the
 * whole device offline. With nowhere to say so, it is refused. Without `--desktop-helper` the binary
 * is the one shipped next to the runner's own executable. Whether it exists is found out when a
 * desktop action first needs it.
 */
function desktopOptions(
  args: Map<string, string>,
  env: Record<string, string | undefined>,
  cwd: string,
  dataDir: string,
  warn?: (line: string) => void,
): Options["desktop"] | string {
  const engineFlag = args.has("desktop-engine")
    ? (args.get("desktop-engine")?.trim() ?? "")
    : undefined;
  let engine = engineFlag ?? env[DESKTOP_ENGINE_ENV]?.trim() ?? "";
  if ((engineFlag !== undefined || engine) && !DESKTOP_ENGINES.has(engine)) {
    if (!warn) return "--desktop-engine must be legacy or agent-desktop.";
    warn(
      `runner: 桌面引擎「${engine.slice(0, 64)}」不认识（只能是 legacy 或 agent-desktop），按未设置处理。`,
    );
    engine = "";
  }
  const helper = desktopHelperPath(args, env, cwd);
  if (helper === undefined) return "--desktop-helper needs a path.";
  const control = args.has("desktop-control")
    ? args.get("desktop-control")?.trim()
    : undefined;
  if (control !== undefined && control !== "stdio")
    return "--desktop-control must be stdio.";
  return {
    helper,
    ...(engine ? { engine: engine as DesktopEngine } : {}),
    stateDir: desktopStateDir(dataDir),
    ...(control ? { control } : {}),
  };
}

/**
 * The channel to the device app: its lines on stdin (UTF-8, split on `\n`) and ours on stdout, when
 * it started this runner with `--desktop-control stdio`. Otherwise none, and no session can start.
 */
export function desktopControlFor(
  options: Pick<Options, "desktop">,
): ControlChannel {
  if (options.desktop.control !== "stdio") return NO_CONTROL;
  return createControlChannel({
    lines: linesOf(process.stdin),
    write: (line) => console.log(line),
  });
}
// --- end desktop control ---

const DEFAULT_INTERVAL_MS = 20_000;
/** The browsers `playwright-core` knows how to find on a machine, by the name it expects. */
const BROWSER_CHANNELS = new Set(["chrome", "msedge", "chromium"]);

function usage(): string {
  return [
    "usage: bun runner/src/index.ts --server https://bot.example.com [options]",
    "",
    "  --pair CODE     the pairing code shown on the owner's Devices screen",
    "  --name NAME     what this machine is called (default: its hostname)",
    "  --data-dir PATH where this runner keeps everything it writes: its token, its action journal,",
    "                  the workspace and browser profiles. Also read from XIONGBAO_RUNNER_DATA_DIR.",
    "                  Default: the directory the runner is started in.",
    "  --state PATH    where to keep the device token (default: <data dir>/runner-state.json;",
    "                  a relative path is taken inside the data directory)",
    "  --interval SEC  heartbeat interval, default 20",
    "",
    "Browser. A coworker's assistant can drive a real browser on this machine. Nothing is downloaded:",
    "by default it uses the Chrome installed here, in a window you can see and can close.",
    "  --browser-executable PATH  a Chrome or Chromium binary already on this machine",
    "  --browser-channel NAME     chrome | msedge | chromium, to use an installed one by name",
    "  --browser-profile PATH     where browser profiles live (default: beside the workspace); each",
    "                             account this machine is connected to has a folder of its own there",
    "  --browser-headless BOOL    run without a window (default: false; for tests, not for work)",
    "  --browser-private-hosts BOOL  let it open addresses on your own network (default: false)",
    "",
    "Desktop. A coworker's assistant can read the windows on this machine (macOS and Linux: agent-desktop;",
    "Windows: the built-in PowerShell reader unless agent-desktop is asked for).",
    "  --desktop-helper PATH      the agent-desktop binary (default: next to this runner).",
    "                             Also read from XIONGBAO_DESKTOP_HELPER.",
    "  --desktop-engine NAME      legacy | agent-desktop, on Windows. Also read from XIONGBAO_DESKTOP_ENGINE.",
    "  --desktop-control stdio    set by the device app that starts this runner: its banner and stop key",
    "                             talk to the runner over stdin and stdout. Without it nothing is written.",
    "  --desktop-compare          read the first ten windows through both engines, print a table and exit",
    "                             (with --desktop-helper PATH only; nothing is kept).",
    "",
    "A headless browser is a browser nobody is watching: it cannot be closed by hand when it goes",
    "wrong, and a site that asks you to prove you are a person has nobody to answer. Leave it off.",
    "",
    "The private-hosts switch is for a local fixture you are throwing away, not for working days:",
    "it lets an assistant reach services on the network this machine is plugged into. Cloud metadata",
    "addresses stay refused either way.",
    "",
    "Folders. Your 分身 can read folders you name here, and only those, and never write to them.",
    "Each command below changes this machine's list and exits; a running runner picks it up.",
    "  --add-root NAME=PATH       offer the folder at PATH (absolute) under the name NAME",
    "  --root-mode read|write     with --add-root: write lets a coworker change files and run commands",
    "                             there, when a project on that folder is also set writable. Default: read.",
    "                             Your 分身 only ever reads, whatever the mode.",
    "  --remove-root REF|NAME     stop offering a folder",
    "  --list-roots               print the folders offered, as JSON",
    "The server is told each folder's name and an opaque reference, never its path.",
    "They belong to the account this machine is connected to. Paired to another account, it offers none",
    "of them there; back with the first one, they are all there again.",
    "",
    "The runner makes no inbound connections: it dials out, and the server never reaches this machine.",
  ].join("\n");
}

/** A `true`/`false` switch, refused rather than guessed at when it is neither. */
function booleanFlag(
  args: Map<string, string>,
  name: string,
  fallback: boolean,
): boolean | string {
  const value = args.get(name)?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return `--${name} must be true or false.`;
}

/**
 * The browser settings, checked at startup.
 *
 * A typo'd executable and a profile directory inside the workspace both fail later, in a place where
 * the answer reaches a model as "the computer failed". Saying which field was wrong, before pairing,
 * is the only point at which a person can still fix it.
 *
 * The defaults are the owner's installed Chrome in a window they can see. Headless is a switch a test
 * may turn on, and the reason it is not the default is in `usage()`.
 */
function browserOptions(
  args: Map<string, string>,
  paths: RunnerPaths,
): Options["browser"] | string {
  const headless = booleanFlag(args, "browser-headless", false);
  if (typeof headless === "string") return headless;
  const allowPrivateHosts = booleanFlag(args, "browser-private-hosts", false);
  if (typeof allowPrivateHosts === "string") return allowPrivateHosts;

  const executablePath = args.get("browser-executable")?.trim() ?? "";
  if (executablePath && !existsSync(resolve(executablePath))) {
    return `--browser-executable is not a file I can see: ${executablePath}`;
  }
  const channel = args.get("browser-channel")?.trim().toLowerCase() ?? "";
  if (channel && !BROWSER_CHANNELS.has(channel)) {
    return `--browser-channel must be one of ${[...BROWSER_CHANNELS].join(", ")}.`;
  }

  const given = args.get("browser-profile")?.trim() ?? "";
  const workspaceDir = paths.workspaceDir;
  // The default is the same helper the executor uses when it is handed only a workspace, so the two
  // cannot drift into two profile roots on one machine. A relative path is taken inside the data
  // directory, like `--state`.
  const profileRoot = given
    ? resolve(paths.dataDir, given)
    : browserProfileRootFor(workspaceDir);
  /*
   * A profile beside the workspace is a set of live sessions the file tools can read.
   *
   * `files.read` is confined to the workspace and reaches every byte inside it, so a profile asked to
   * live in there would hand an assistant the owner's cookies. Refusing the overlap is the one rule
   * here that cannot be relaxed by a flag, because the person who would relax it is the one being
   * protected from it.
   */
  if (
    profileRoot === workspaceDir ||
    profileRoot.startsWith(workspaceDir + sep)
  ) {
    return "--browser-profile cannot be inside the runner's workspace, where the file tools reach.";
  }

  return {
    profileRoot,
    headless,
    allowPrivateHosts,
    ...(executablePath ? { executablePath } : {}),
    ...(channel ? { channel } : {}),
  };
}

/**
 * The data directory and everything named inside it.
 *
 * The flag wins over the environment, and either one means nothing is written to the launch directory:
 * a packaged app is started from wherever its launcher happens to be, and a file left there is a
 * token nobody knows to protect. A relative `--state` is taken inside the root for the same reason.
 * Absolute paths are honoured as given, because a person who typed one meant it.
 */
function runnerPaths(
  args: Map<string, string>,
  env: Record<string, string | undefined>,
  cwd: string,
): RunnerPaths | string {
  const flag = args.has("data-dir") ? (args.get("data-dir") ?? "") : undefined;
  if (flag !== undefined && !flag.trim()) {
    return "--data-dir needs a directory.";
  }
  const asked = flag?.trim() || env[DATA_DIR_ENV]?.trim() || "";
  const dataDir = resolve(cwd, asked || ".");
  const stateFile = resolve(dataDir, args.get("state") || "runner-state.json");
  const workspaceDir = join(dataDir, "runner-workspace");
  // The same reason as the browser profile below: `files.read` reaches everything in the workspace,
  // and the state file is the device token.
  if (stateFile.startsWith(workspaceDir + sep)) {
    return "--state cannot be inside the runner's workspace, where the file tools reach.";
  }
  return {
    dataDir,
    explicitDataDir: Boolean(asked),
    workspaceDir,
    stateFile,
    journalFile: `${stateFile}.actions.sqlite`,
  };
}

/**
 * The runner's own files, which no read-only folder may overlap: the token, the journal, the
 * workspace, the browser profiles, and, when a data directory was asked for, all of it (a packaged
 * app's data directory holds nothing a model should read). Without one the data directory is
 * wherever the runner was started, often a home directory, so only the files themselves are named.
 */
function runnerPrivatePaths(paths: RunnerPaths, profileRoot: string): string[] {
  return [
    paths.stateFile,
    paths.journalFile,
    paths.workspaceDir,
    profileRoot,
    join(paths.dataDir, ACCOUNT_FILE),
    join(paths.dataDir, ACCOUNTS_DIR),
    // --- desktop control (sub-project 2) ---
    // Control names and the values of fields agent-desktop read.
    desktopStateDir(paths.dataDir),
    // --- end desktop control ---
    // A shared folder there could plant an `.npmrc` or `node_modules` for the adapters.
    acpAdapterDir(paths.dataDir),
    ...(paths.explicitDataDir ? [paths.dataDir] : []),
  ];
}

/** Where this machine's accounts are kept apart, for a run and for a command alike. */
type AccountPlaces = Parameters<typeof createAccounts>[0];

function accountPlaces(paths: RunnerPaths): AccountPlaces {
  const { dataDir, stateFile, journalFile, workspaceDir } = paths;
  const profileRoot = browserProfileRootFor(workspaceDir);
  return { dataDir, stateFile, journalFile, workspaceDir, profileRoot };
}

/**
 * Where one account's browser profiles are. In the usual place they are moved with the rest of what is
 * the account's. Where another place was asked for (`--browser-profile`), which a command typed without
 * that flag knows nothing of and which may be on another disk, each account has its own folder there.
 */
export function profilesOf(
  paths: RunnerPaths,
  profileRoot: string,
  accountId: string,
): string {
  return profileRoot === browserProfileRootFor(paths.workspaceDir)
    ? profileRoot
    : join(profileRoot, accountId);
}

/** What a command's answer adds when something was put aside that the person may want to add again. */
const reminder = (
  held: Held | undefined,
  { places }: { places: { dataDir: string } },
) =>
  held
    ? {
        held: {
          ...held,
          // Files are found again only by who knows where they are. Printed on this machine only.
          ...(held.files ? { place: join(places.dataDir, ACCOUNTS_DIR) } : {}),
        },
      }
    : {};

/** One change to this machine's read-only folders, asked for on the command line. */
export type RootCommand =
  | { kind: "add"; name: string; path: string; mode: RootMode }
  | { kind: "remove"; target: string }
  | { kind: "list" };

/** The flags that are an app command rather than a run (spec §3.1), and the one that takes no value. */
const APP_FLAGS = new Set([
  "list-apps",
  "add-app",
  "remove-app",
  "test-app",
  "enable-app",
  "disable-app",
  // --- app discovery (sub-project 3) ---
  "discover-apps",
  "enable-candidate",
  // --- end app discovery ---
]);
/** The app flags that take no value. */
const VALUELESS_APP_FLAGS = new Set(["list-apps", "discover-apps"]);
const MIXED_FLAGS =
  "Folder flags (--add-root, --remove-root, --list-roots) and app flags (--list-apps, --add-app, --remove-app, --test-app, --enable-app, --disable-app, --discover-apps, --enable-candidate) cannot be used together.";

/** The flags that are a root command rather than a run, and the one of them that takes no value. */
const ROOT_FLAGS = new Set(["add-root", "remove-root", "list-roots"]);

export type ParsedRootCommand = {
  command: RootCommand;
  dataDir: string;
  privatePaths: string[];
  places: AccountPlaces;
};

/**
 * A root command and where its registry lives, null when the arguments are a normal run, or the
 * sentence that says what was wrong.
 *
 * No `--server`: the folders are those of the account this machine is connected to, and with none yet
 * they are the first one's (`accounts.ts`). The data directory is worked out exactly as a run works it out, so the command
 * and the runner read the same file; the state file and the browser profiles are named too, because
 * no folder may be registered over them.
 */
export function parseRootCommand(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): ParsedRootCommand | string | null {
  if (!argv.some((entry) => ROOT_FLAGS.has(entry.replace(/^--/, "")))) {
    return null;
  }
  if (argv.some((entry) => APP_FLAGS.has(entry.replace(/^--/, "")))) {
    return MIXED_FLAGS;
  }
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    if (!entry?.startsWith("--")) return `Unknown argument: ${entry ?? ""}`;
    const name = entry.slice(2);
    if (name === "list-roots") {
      args.set(name, "");
      continue;
    }
    args.set(name, argv[index + 1] ?? "");
    index += 1;
  }
  const asked = [...ROOT_FLAGS].filter((flag) => args.has(flag));
  if (asked.length > 1)
    return "Pass one of --add-root, --remove-root or --list-roots.";
  if (args.has("root-mode") && !args.has("add-root"))
    return "--root-mode goes with --add-root.";
  const modeFlag = (args.get("root-mode") ?? "read").trim().toLowerCase();
  if (modeFlag !== "read" && modeFlag !== "write")
    return "--root-mode must be read or write.";
  const paths = runnerPaths(args, env, cwd);
  if (typeof paths === "string") return paths;
  const profileRoot = profileRootOf(args, paths);
  let command: RootCommand;
  if (args.has("add-root")) {
    const value = args.get("add-root") ?? "";
    const split = value.indexOf("=");
    if (split <= 0)
      return "--add-root needs NAME=PATH, for example 周报=/Users/me/Documents/周报.";
    command = {
      kind: "add",
      name: value.slice(0, split),
      path: value.slice(split + 1),
      mode: modeFlag,
    };
  } else if (args.has("remove-root")) {
    const target = args.get("remove-root")?.trim() ?? "";
    if (!target) return "--remove-root needs the folder's reference or name.";
    command = { kind: "remove", target };
  } else {
    command = { kind: "list" };
  }
  return {
    command,
    dataDir: paths.dataDir,
    privatePaths: runnerPrivatePaths(paths, profileRoot),
    places: accountPlaces(paths),
  };
}

/** Where this command line keeps browser profiles, as a run with the same flags does. */
function profileRootOf(args: Map<string, string>, paths: RunnerPaths): string {
  const profile = args.get("browser-profile")?.trim();
  return profile
    ? resolve(paths.dataDir, profile)
    : browserProfileRootFor(paths.workspaceDir);
}

/**
 * Carry out a root command and print one JSON line, which the device app reads and a person can too.
 *
 * The printed list includes each folder's path: it is printed here, on this machine, to its owner.
 * What the server is sent is `reported()`, which has no path.
 */
export function runRootCommand(
  parsed: ParsedRootCommand,
  print: (line: string) => void = (line) => console.log(line),
): number {
  try {
    const { command } = parsed;
    const accounts = createAccounts(parsed.places);
    const account = accounts.command(command.kind === "add");
    if (!account) {
      print(
        JSON.stringify(
          command.kind === "list"
            ? { ok: true, roots: [] }
            : { ok: false, error: NOT_CONNECTED },
        ),
      );
      return command.kind === "list" ? 0 : 2;
    }
    const registry = createRootRegistry({
      dataDir: parsed.dataDir,
      privatePaths: parsed.privatePaths,
      account: accounts.hold(account.id),
    });
    if (command.kind === "add") {
      const root = registry.add(command.name, command.path, command.mode);
      const held = accounts.choseAgain(account.id, "folders");
      print(
        JSON.stringify({
          ok: true,
          root,
          roots: registry.list(),
          ...reminder(held, parsed),
        }),
      );
      return 0;
    }
    if (command.kind === "remove") {
      if (!registry.remove(command.target)) {
        print(JSON.stringify({ ok: false, error: "没有找到这个文件夹。" }));
        return 2;
      }
      print(
        JSON.stringify({
          ok: true,
          roots: registry.list(),
          ...reminder(account.held, parsed),
        }),
      );
      return 0;
    }
    print(
      JSON.stringify({
        ok: true,
        roots: registry.list(),
        ...reminder(account.held, parsed),
      }),
    );
    return 0;
  } catch (error) {
    print(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : "操作没有成功。",
      }),
    );
    return 2;
  }
}

/** One change to, or check of, this machine's local MCP apps, asked for on the command line. */
export type AppCommand =
  | { kind: "list" }
  | { kind: "add"; input: AppInput }
  /** `--add-app -`: the app's JSON is read from stdin, so its keys are never on a command line. */
  | { kind: "add-stdin" }
  | { kind: "remove"; target: string }
  | { kind: "test"; target: string }
  | { kind: "enable"; target: string }
  | { kind: "disable"; target: string }
  /** `--discover-apps`: what this machine could offer, by name (app discovery). */
  | { kind: "discover" }
  /** `--enable-candidate <ref>`: register (or switch back on) what discovery offered, and test it. */
  | { kind: "enable-candidate"; candidate: string };

export type ParsedAppCommand = {
  command: AppCommand;
  dataDir: string;
  places: AccountPlaces;
};

/**
 * An app command and where its registry lives, null when the arguments are not one, or the sentence
 * that says what was wrong. Like a root command it needs no `--server`, and it never mixes with a
 * root command in one invocation.
 */
export function parseAppCommand(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): ParsedAppCommand | string | null {
  if (!argv.some((entry) => APP_FLAGS.has(entry.replace(/^--/, "")))) {
    return null;
  }
  if (argv.some((entry) => ROOT_FLAGS.has(entry.replace(/^--/, "")))) {
    return MIXED_FLAGS;
  }
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    if (!entry?.startsWith("--")) return `Unknown argument: ${entry ?? ""}`;
    const name = entry.slice(2);
    if (VALUELESS_APP_FLAGS.has(name)) {
      args.set(name, "");
      continue;
    }
    args.set(name, argv[index + 1] ?? "");
    index += 1;
  }
  const asked = [...APP_FLAGS].filter((flag) => args.has(flag));
  if (asked.length > 1)
    return "Pass one of --list-apps, --add-app, --remove-app, --test-app, --enable-app, --disable-app, --discover-apps or --enable-candidate.";
  const paths = runnerPaths(args, env, cwd);
  if (typeof paths === "string") return paths;
  const flag = asked[0] ?? "";
  const value = args.get(flag)?.trim() ?? "";
  let command: AppCommand;
  if (flag === "add-app") {
    if (value === "-") {
      command = { kind: "add-stdin" };
    } else {
      const input = parseAppInput(args.get(flag) ?? "");
      if (typeof input === "string") return input;
      command = { kind: "add", input };
    }
  } else if (flag === "list-apps") {
    command = { kind: "list" };
  } else if (flag === "discover-apps") {
    command = { kind: "discover" };
  } else if (flag === "enable-candidate") {
    if (!value) return "--enable-candidate needs the candidate's reference.";
    command = { kind: "enable-candidate", candidate: value };
  } else {
    if (!value) return `--${flag} needs the app's name or reference.`;
    command = {
      kind: flag.replace("-app", "") as
        | "remove"
        | "test"
        | "enable"
        | "disable",
      target: value,
    };
  }
  return {
    command,
    dataDir: paths.dataDir,
    places: accountPlaces(paths),
  };
}

/** The app `--add-app` was given, as JSON text, or the sentence that says what was wrong. */
function parseAppInput(text: string): AppInput | string {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return '--add-app needs the app as a JSON object, for example \'{"kind":"stdio","name":"笔记","command":"npx","args":["-y","some-mcp"],"env":{}}\'.';
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return "--add-app needs the app as a JSON object.";
  return input as AppInput;
}

/** All of stdin, as UTF-8 text. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Every environment value hidden: what is printed is read on screen, and a key must not be. */
function maskedApp(app: AppEntry): AppEntry {
  if (app.kind !== "stdio") return app;
  return {
    ...app,
    env: Object.fromEntries(Object.keys(app.env).map((key) => [key, "••••"])),
  };
}

/** Carry out an app command and print one JSON line, as `runRootCommand` does. */
export async function runAppCommand(
  parsed: ParsedAppCommand,
  print: (line: string) => void = (line) => console.log(line),
  /** Where `--add-app -` reads the app from. Tests hand in their own. */
  stdin: () => Promise<string> = readStdin,
  /** What `--discover-apps` and `--enable-candidate` read instead of this machine. Tests hand in their own. */
  discoverDeps?: Partial<DiscoverDeps>,
): Promise<number> {
  try {
    let { command } = parsed;
    const accounts = createAccounts(parsed.places);
    const account = accounts.command(
      ["add", "add-stdin", "enable-candidate"].includes(command.kind),
    );
    if (!account) {
      const listing = command.kind === "list";
      print(
        JSON.stringify(
          listing
            ? { ok: true, apps: [] }
            : { ok: false, error: NOT_CONNECTED },
        ),
      );
      return listing ? 0 : 2;
    }
    const registry = createAppRegistry({
      dataDir: parsed.dataDir,
      account: accounts.hold(account.id),
    });
    const apps = () => registry.list().map(maskedApp);
    // --- app discovery (sub-project 3) ---
    if (command.kind === "discover") {
      const outcome = await createDiscoverActions({
        dataDir: parsed.dataDir,
        registry,
        ...(discoverDeps ? { deps: discoverDeps } : {}),
      })("apps.discover", {});
      print(
        JSON.stringify(
          outcome.ok
            ? { ok: true, ...(outcome.output as object) }
            : { ok: false, error: outcome.error },
        ),
      );
      return outcome.ok ? 0 : 2;
    }
    if (command.kind === "enable-candidate") {
      const host = createAppHost(registry);
      try {
        const outcome = await createDiscoverActions({
          dataDir: parsed.dataDir,
          registry,
          host,
          // Printed for the device window on this machine only: why it failed, in full.
          detailedErrors: true,
          ...(discoverDeps ? { deps: discoverDeps } : {}),
        })("apps.enable", { candidate: command.candidate });
        if (!outcome.ok) {
          print(JSON.stringify({ ok: false, error: outcome.error }));
          return 2;
        }
        const { app, tools } = outcome.output as {
          app: { ref: string; name: string };
          tools: { name: string }[];
        };
        const held = accounts.choseAgain(account.id, "apps");
        print(
          JSON.stringify({
            ok: true,
            app,
            tools: tools.map((tool) => tool.name),
            apps: apps(),
            ...reminder(held, parsed),
          }),
        );
        return 0;
      } finally {
        await host.closeAll();
      }
    }
    // --- end app discovery ---
    if (command.kind === "add-stdin") {
      const input = parseAppInput(await stdin());
      if (typeof input === "string") {
        print(JSON.stringify({ ok: false, error: input }));
        return 2;
      }
      command = { kind: "add", input };
    }
    if (command.kind === "add") {
      const app = maskedApp(registry.add(command.input));
      const held = accounts.choseAgain(account.id, "apps");
      print(
        JSON.stringify({
          ok: true,
          app,
          apps: apps(),
          ...reminder(held, parsed),
        }),
      );
      return 0;
    }
    if (command.kind === "remove") {
      if (!registry.remove(command.target)) {
        print(JSON.stringify({ ok: false, error: "没有找到这个应用。" }));
        return 2;
      }
      print(
        JSON.stringify({
          ok: true,
          apps: apps(),
          ...reminder(account.held, parsed),
        }),
      );
      return 0;
    }
    if (command.kind === "enable" || command.kind === "disable") {
      registry.setEnabled(command.target, command.kind === "enable");
      print(
        JSON.stringify({
          ok: true,
          apps: apps(),
          ...reminder(account.held, parsed),
        }),
      );
      return 0;
    }
    if (command.kind === "test") {
      const app = APP_REF.test(command.target)
        ? registry.byRef(command.target)
        : registry.byName(command.target);
      if (!app) {
        print(JSON.stringify({ ok: false, error: "没有找到这个应用。" }));
        return 2;
      }
      const host = createAppHost(registry);
      try {
        const tools = await host.tools(app.ref);
        print(
          JSON.stringify({
            ok: true,
            tools: tools.map((tool) => tool.name),
            count: tools.length,
          }),
        );
        return 0;
      } finally {
        await host.closeAll();
      }
    }
    print(
      JSON.stringify({
        ok: true,
        apps: apps(),
        ...reminder(account.held, parsed),
      }),
    );
    return 0;
  } catch (error) {
    print(
      JSON.stringify({
        ok: false,
        error:
          error instanceof Error && error.message
            ? error.message
            : "操作没有成功。",
      }),
    );
    return 2;
  }
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  /** Where a setting taken as not set is said (an unknown desktop engine); refused without it. */
  warn?: (line: string) => void,
): Options | string {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    if (!entry?.startsWith("--")) return `Unknown argument: ${entry ?? ""}`;
    args.set(entry.slice(2), argv[index + 1] ?? "");
    index += 1;
  }
  if (args.has("help")) return usage();
  const server = args.get("server") ?? "";
  if (!/^https?:\/\//.test(server)) {
    return "Pass --server with the http(s) address of your deployment.";
  }
  const interval = Number(args.get("interval") ?? DEFAULT_INTERVAL_MS / 1000);
  if (!Number.isFinite(interval) || interval < 5) {
    return "--interval must be at least 5 seconds.";
  }
  const paths = runnerPaths(args, env, cwd);
  if (typeof paths === "string") return paths;
  const browser = browserOptions(args, paths);
  if (typeof browser === "string") return browser;
  // --- desktop control (sub-project 2) ---
  const desktop = desktopOptions(args, env, cwd, paths.dataDir, warn);
  if (typeof desktop === "string") return desktop;
  // --- end desktop control ---
  return {
    server: server.replace(/\/+$/, ""),
    name: (args.get("name") || hostname()).slice(0, 120),
    ...(args.get("pair") ? { pair: args.get("pair") as string } : {}),
    paths,
    intervalMs: interval * 1000,
    browser,
    // --- desktop control (sub-project 2) ---
    desktop,
    // --- end desktop control ---
  };
}

/** Spends the pairing code. `account` is whose computer this now is, when the server says so. */
const PAIRING_WAIT_MS = 30_000;
/** What `fetch` calls a server that was not there to take anything, by one version of Bun or another. */
const NEVER_REACHED = new Set([
  "ECONNREFUSED",
  "ConnectionRefused",
  "ENOTFOUND",
  "EAI_AGAIN",
  "FailedToOpenSocket",
]);
/** The server may have taken the code all the same. */
class NoAnswer extends Error {
  constructor() {
    super("服务器没有答复，不知道有没有连上。请检查网络，再连接一次。");
  }
}

/** The code is good, and not that of the only account that could be connected here; it was not spent. */
class AnotherAccount extends Error {}

async function pair(
  options: Options,
  deviceId: string,
  lies: {
    /** Whose things lie open here ({@link Accounts.whose}). */
    openAccount?: string | null;
    /** They cannot be put away, so the code is only good if it is that account's: otherwise not spent. */
    onlyOpenAccount?: true;
  },
): Promise<{ token: string; account?: string }> {
  const response = await fetch(`${options.server}/api/runner/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: options.pair,
      deviceId,
      name: options.name,
      platform: platform(),
      // A version that would hand one account's folders to the next does not say this (accounts.ts).
      keepsAccountsApart: true,
      ...lies,
    }),
    signal: AbortSignal.timeout(PAIRING_WAIT_MS),
  }).catch((error: NodeJS.ErrnoException) => {
    console.error(`runner: could not ask the server (${error.message})`);
    throw NEVER_REACHED.has(error.code ?? "")
      ? new Error("连不上服务器。请检查网络，再试一次。")
      : new NoAnswer();
  });
  const body = (await response.json().catch(() => null)) as {
    token?: string;
    account?: unknown;
    error?: string;
    otherAccount?: unknown;
  } | null;
  if (body?.otherAccount === true) throw new AnotherAccount();
  // Something between here and the server says this much too, whatever became of the code.
  if (response.ok ? !body?.token : response.status >= 500) throw new NoAnswer();
  if (!body?.token) {
    throw new Error(
      body?.error ??
        `服务器没有同意连接（HTTP ${response.status}）。请稍后再试一次。`,
    );
  }
  return {
    token: body.token,
    ...(typeof body.account === "string" && body.account
      ? { account: body.account }
      : {}),
  };
}

/**
 * A heartbeat, and the folders this machine offers: their references and names, never their paths.
 *
 * Carried on every beat rather than once, so a folder added or removed with `--add-root` while this
 * runs reaches the owner's screen within one interval, without a restart.
 *
 * `desktopStopped` is the owner's latest stop of a desktop session, carried once (Task 13).
 */
export function heartbeatFrame(
  roots: Pick<RootRegistry, "reported">,
  apps?: Pick<ReturnType<typeof createAppRegistry>, "reported">,
  desktopStopped?: {
    botId: string;
    actorId: string;
    reason: string;
    at: number;
  },
): string {
  return JSON.stringify({
    type: "heartbeat",
    roots: roots.reported(),
    ...(apps ? { apps: apps.reported() } : {}),
    ...(desktopStopped ? { desktopStopped } : {}),
  });
}

/**
 * Sends one heartbeat. The desktop stop it carries is handed back when the send throws, so the next
 * beat on the next connection still reports it; the throw goes on to the caller.
 */
export function sendHeartbeat(
  send: (frame: string) => void,
  roots: Pick<RootRegistry, "reported">,
  apps: Pick<ReturnType<typeof createAppRegistry>, "reported"> | undefined,
  sessions: Pick<DesktopSessions, "takeStopped" | "returnStopped">,
): void {
  const stopped = sessions.takeStopped();
  try {
    send(heartbeatFrame(roots, apps, stopped));
  } catch (error) {
    if (stopped) sessions.returnStopped(stopped);
    throw error;
  }
}

/** The desktop session's part in the heartbeat: what to report, and a beat sent at once on a stop. */
export type DesktopBeat = {
  sessions: Pick<DesktopSessions, "takeStopped" | "returnStopped" | "linkLost">;
  /** Set while a connection is up. */
  now?: () => void;
};

/** Whose things the runner is serving, asked before every beat and every frame. */
export type ServedAccount = {
  mine: () => boolean;
  /** The server says whose computer this is: false when it is not the one served. */
  named: (account: string) => boolean;
  /** Serving is over: the computer is somebody else's now. */
  over: (reason: string, code: number) => void;
};

const TAKEN_OVER =
  "this computer was connected to another account meanwhile; stopping";
/** How often a running runner looks whose computer it is, beside every beat and every frame. */
const LOOK_EVERY_MS = 2_000;
/** How long files that are in use when the app starts are waited for, before a person is asked. */
const IN_USE_WAIT_MS = 60_000;
const ANOTHER_STARTED =
  "另一个设备端要用这台电脑上的文件，所以这一个停下来了。";
/**
 * What a pairing that failed left of the one this computer had, whose runner was ended for it. The
 * window says from this whether there is anything to go back to (`desktop-device/src-tauri/src/supervise.rs`
 * reads the line), and the code is used up in every case but the first.
 *
 * - `untouched`: the server took nothing.
 * - `kept`: the code was another account's, so the token from before is still good.
 * - `ended`: it was the same account's, and a computer has one token for an account.
 * - `unsure`: the server did not answer, or does not say whose the code was.
 */
type Before = "untouched" | "kept" | "ended" | "unsure";
const notPaired = (before: Before) =>
  `runner: not paired, the one before: ${before}`;
/** Before what went wrong with a pairing, where another runner served until it was asked to end. */
const STOPPED_FOR_THIS =
  "原来在运行的设备端已经停下，好让这一次连接。这次没有连上，要接着用原来的账号，请重新启动设备端；还是连不上，就再连接一次。";
/** The code was still good. Whether this computer is still connected is the shell's to say. */
const NOT_CHANGED =
  "要先把这台电脑上原来的文件收起来，但其中有文件正在使用，所以这次没有连接，文件和账号都没有变。请关掉打开着这些文件的程序或文件夹窗口，再试一次。";
/** It was not. Whoever pressed a button never saw a code: the window speaks of it to whoever typed one. */
const CODE_SPENT =
  "服务器已经同意连接，但原来账号的文件正在使用，收不起来，所以这次没有连上。请关掉打开着这些文件的程序或文件夹窗口，再连接一次。";
const othersUnreadable = (file: string) =>
  `读不出这台电脑上另一个账号留下的记录，分不清哪些文件是谁的，所以这次没有连接，文件和账号都没有变。读不出的是「${file}」。请重新启动电脑，再试一次。`;
const pairedElsewhere = (server: string) =>
  `runner: this machine is already paired to ${server}. Remove it on that deployment's Devices screen before pointing it somewhere else.`;
/** Read in the device window as it stands. */
const NOT_THE_OWNER =
  "服务器说这台电脑现在属于另一个账号。为了不把原来账号的文件夹给它，已停止连接。请重新连接这台电脑。";

/** One connection's life (link.ts), resolved when it is over with how long it was open. */
export function connect(
  options: Pick<Options, "server" | "intervalMs">,
  token: string,
  deviceId: string,
  dispatch: ReturnType<typeof createRunnerDispatcher>,
  browser: RunnerBrowser,
  roots: RootRegistry,
  apps: ReturnType<typeof createAppRegistry>,
  desktop: DesktopBeat,
  acp: AcpHost,
  account: ServedAccount,
): Promise<number> {
  const url = `${options.server.replace(/^http/, "ws")}/api/runner/ws?token=${encodeURIComponent(token)}`;
  /*
   * The live screen, per connection: it rides this socket and dies with it. The server starts it
   * again on the next connection for whoever is still watching, so nothing is cast to a socket that
   * is gone.
   */
  let screens: ReturnType<typeof createRunnerScreens> | undefined;
  return holdLink(url, linkTiming(options.intervalMs), {
    opened(socket, beat) {
      console.log(`runner: connected as ${deviceId}`);
      screens = createRunnerScreens({
        source: browser,
        send: (frame) => socket.send(JSON.stringify(frame)),
        buffered: () => socket.bufferedAmount,
      });
      beat();
      // That beat found the socket gone already: `ended` has run.
      if (socket.readyState !== WebSocket.OPEN) return;
      desktop.now = beat;
      // A throw keeps the frame in the host: a socket that is closing would drop it without one.
      acp.attach((frame) => {
        if (socket.readyState !== WebSocket.OPEN)
          throw new Error("The runner socket is not open.");
        socket.send(JSON.stringify(frame));
      });
    },
    beat(socket) {
      if (!account.mine()) return account.over(TAKEN_OVER, 1);
      sendHeartbeat(
        (frame) => socket.send(frame),
        roots,
        apps,
        desktop.sessions,
      );
      // Its ack proves the external agents' frames sent before it arrived (acp/host.ts).
      acp.heartbeatSent();
    },
    frame(socket, text) {
      if (!screens) return;
      if (!account.mine()) return account.over(TAKEN_OVER, 1);
      void handleFrame(
        socket,
        text,
        dispatch,
        `${options.server}/${deviceId}`,
        screens,
        acp,
        account,
      );
    },
    ended(wasOpen) {
      desktop.now = undefined;
      // The desktop is given to the server for as long as it is there; back again, it asks again.
      desktop.sessions.linkLost();
      void screens?.stopAll();
      // The external agents keep working; what they say waits in the host for the next connection.
      acp.detach();
      // Said once per connection. A desktop shell reads these lines for its tray
      // (desktop-device/src-tauri/src/supervise.rs `classify`): without them, a dropped connection
      // would look online until the next dial failed, which can be half a minute away.
      console.log(
        wasOpen
          ? "runner: disconnected"
          : "runner: the connection failed; retrying in a moment",
      );
    },
  });
}

/**
 * Run the runner until it is stopped.
 *
 * `credentialsAt` is the seam a desktop shell replaces: it is handed the state file path this run
 * would use and answers with the store to keep the token in. The default is the 0600 file.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  credentialsAt: (
    stateFile: string,
  ) => CredentialStore = createFileCredentialStore,
): Promise<number> {
  // --- desktop control (sub-project 2) ---
  const compare = parseDesktopCompare(argv);
  if (typeof compare === "string") {
    console.error(compare);
    return 2;
  }
  if (compare) return runDesktopCompare(compare);
  // --- end desktop control ---
  const rootCommand = parseRootCommand(argv);
  if (typeof rootCommand === "string") {
    console.error(rootCommand);
    return 2;
  }
  if (rootCommand) return runRootCommand(rootCommand);
  const appCommand = parseAppCommand(argv);
  if (typeof appCommand === "string") {
    console.error(appCommand);
    return 2;
  }
  if (appCommand) return runAppCommand(appCommand);
  // The runner itself can say what it did not recognise, so a misspelt engine does not stop it.
  const parsed = parseArgs(argv, process.env, process.cwd(), (line) =>
    console.error(line),
  );
  if (typeof parsed === "string") {
    console.error(parsed);
    return 2;
  }
  const { paths } = parsed;
  if (paths.explicitDataDir) {
    // Private by default, like the token inside it. An existing directory keeps the mode it has.
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  }
  const credentials = credentialsAt(paths.stateFile);
  const stored = await credentials.load();
  let deviceId = deviceIdFor(stored);

  const accounts = createAccounts(accountPlaces(paths));
  let token = stored?.token ?? "";
  let account: OpenAccount | null;
  let elsewhere: string | undefined;
  let journal: ReturnType<typeof createActionJournal> | undefined;
  // Together with taking the account: from here on another runner sees that this one works here.
  const openJournal = (open: OpenAccount | null) => {
    if (open) journal = createActionJournal(paths.journalFile, open.id);
  };
  if (parsed.pair) {
    let before: Before = "untouched";
    let stoppedOne = false;
    /** Why no other account than the one from before can be connected here. */
    let inTheWay: FilesInUse | NoteUnreadable | undefined;
    try {
      await accounts.takeOver(true, () => {
        stoppedOne = true;
      });
      // What lies here is told apart by the pairing it was added under, so that comes first.
      const lies = await accounts.exclusive(async () => {
        accounts.settle(await credentials.load());
        const openAccount = accounts.whose(parsed.server);
        try {
          accounts.rehearse();
          return { openAccount };
        } catch (error) {
          const isInTheWay =
            (error instanceof FilesInUse && error.whole) ||
            error instanceof NoteUnreadable;
          if (!isInTheWay) throw error;
          inTheWay = error;
          // For the same account nothing has to be moved. Whose the code is, only the server knows.
          if (!openAccount) throw error;
          return { openAccount, onlyOpenAccount: true as const };
        }
      });
      const paired = await pair(parsed, deviceId, lies);
      before =
        paired.account === undefined || lies.openAccount === undefined
          ? "unsure"
          : paired.account === lies.openAccount
            ? "ended"
            : "kept";
      token = paired.token;
      account = await accounts.exclusive(async () => {
        const next = accounts.connect({ ...paired, server: parsed.server });
        await credentials.save({ deviceId, token, server: parsed.server });
        openJournal(next);
        return next;
      });
    } catch (thrown) {
      const error = thrown instanceof AnotherAccount ? inTheWay : thrown;
      if (error instanceof NoAnswer) before = "unsure";
      console.error(notPaired(before));
      if (stoppedOne) console.error(STOPPED_FOR_THIS);
      if (!(error instanceof AccountsError)) throw error;
      let why = error.message;
      if (error instanceof FilesInUse)
        why = `${before === "untouched" ? NOT_CHANGED : CODE_SPENT}${error.detail}`;
      if (error === inTheWay && error instanceof NoteUnreadable)
        why = othersUnreadable(error.file);
      console.error(why);
      return 2;
    }
    console.log(`runner: paired as ${deviceId}`);
  } else if (!token) {
    console.error(
      "runner: no device token yet. Ask for a pairing code on the Devices screen, then run with --pair CODE.",
    );
    return 2;
  } else if (stored && stored.server !== parsed.server) {
    console.error(pairedElsewhere(stored.server));
    return 2;
  } else {
    const until = Date.now() + IN_USE_WAIT_MS;
    for (;;) {
      try {
        await accounts.takeOver();
        account = await accounts.exclusive(async () => {
          // Whoever was waited for may have connected this computer to another account.
          const now = await credentials.load();
          if (now?.server !== parsed.server) {
            if (now) elsewhere = now.server;
            return null;
          }
          ({ token, deviceId } = now);
          const mine = accounts.settle(now);
          openJournal(mine);
          return mine;
        });
        break;
      } catch (error) {
        if (!(error instanceof AccountsError)) throw error;
        // A backup or a scanner at start-up lets go by itself.
        if (Date.now() < until) {
          await Bun.sleep(LOOK_EVERY_MS);
          continue;
        }
        console.error(error.message);
        return 2;
      }
    }
  }
  if (!account || !journal) {
    // Between the two looks at its token, this computer was connected to another server, or to none.
    console.error(elsewhere ? pairedElsewhere(elsewhere) : NOT_CONNECTED);
    return 2;
  }
  const accountId = account.id;
  const hold = accounts.hold(accountId);

  // Made now rather than by the first command: listing the files of a machine that was just paired
  // is an empty folder, not an error about a folder that does not exist yet.
  mkdirSync(paths.workspaceDir, { recursive: true });

  /*
   * Built after the arguments are known, and held for the shutdown handler.
   *
   * It used to be a module-level constant, which was fine while it could only ever be handed a
   * workspace directory. Now it can also be given a browser profile root, and building it at module
   * scope would read those settings before `parseArgs` had run: the runner would make a profile
   * directory for the default path and then be told to use another one, leaving a coworker's cookies
   * in a folder nothing was looking at.
   */
  const browser = createRunnerBrowser({
    ...parsed.browser,
    profileRoot: profilesOf(paths, parsed.browser.profileRoot, accountId),
  });
  // The owner's read-only folders. Never over the runner's own files: see roots.ts.
  const roots = createRootRegistry({
    dataDir: paths.dataDir,
    privatePaths: runnerPrivatePaths(paths, parsed.browser.profileRoot),
    account: hold,
  });
  // The owner's local MCP apps: registered with --add-app, started only when a call needs one.
  const apps = createAppRegistry({ dataDir: paths.dataDir, account: hold });
  // One host for the executor and for discovery, so an app is never started twice.
  const appHost = createAppHost(apps);
  // --- desktop control (sub-project 2) ---
  clearDesktopState(parsed.desktop.stateDir);
  const desktopEngine = desktopEngineFor(
    process.platform,
    parsed.desktop.engine,
  );
  const desktopControl = desktopControlFor(parsed);
  const desktopSessions = createDesktopSessions({ control: desktopControl });
  const desktopBeat: DesktopBeat = { sessions: desktopSessions };
  // After the sessions' own listener: the stop is recorded by the time this beat carries it.
  desktopControl.onStop(() => desktopBeat.now?.());
  // --- end desktop control ---
  const commands = createCommandGroups();
  leftovers = createLeftovers(paths);
  const executor = createRunnerExecutor(
    paths.workspaceDir,
    browser,
    roots,
    createGit({ env: leftovers.mark }),
    appHost,
    {
      // --- app discovery (sub-project 3) ---
      discovery: createDiscoverActions({
        dataDir: paths.dataDir,
        registry: apps,
        host: appHost,
      }),
      // --- end app discovery ---
      // --- desktop control (sub-project 2) ---
      // Nothing starts until a desktop action needs it; closeDesktop empties the state directory.
      desktop: createDesktopActions({
        ...(desktopEngine ? { engine: desktopEngine } : {}),
        helper: parsed.desktop.helper,
        stateDir: parsed.desktop.stateDir,
        control: desktopControl,
        sessions: desktopSessions,
      }),
      // --- end desktop control ---
      commands,
      mark: leftovers.mark,
    },
  );
  running = executor;
  // Also when the runner ends in a way nobody planned: the last thing it does.
  process.on("exit", commands.endAll);
  /*
   * The external employees' adapters (acp/host.ts). One host for the whole run: it outlives each
   * connection, so a turn keeps going while the network is away. Working folders are the shared
   * folders the heartbeat reports; a custom agent is a registered app.
   */
  const beginWork = createBusyReport();
  const acpHost = createAcpHost({
    roots: (ref) => roots.list().find((root) => root.ref === ref)?.path ?? null,
    apps: (ref) => apps.byRef(ref) ?? null,
    adapterDir: acpAdapterDir(parsed.paths.dataDir),
    beginWork,
    mark: leftovers.mark,
  });
  runningAcp = acpHost;

  const dispatch = createRunnerDispatcher(journal, executor, beginWork);
  let serving = true;
  const served: ServedAccount = {
    mine: () => serving && hold.mine(),
    named: (name) => accounts.named(accountId, name),
    over: (reason, code) => {
      serving = false;
      // Before anything that takes a while: what they work in may be the next account's already.
      journal?.cutOff();
      commands.endAll();
      leftovers?.end();
      if (code === 2) console.error(reason);
      void shutDown(reason, code);
    },
  };
  // A computer that was removed on the server answers nothing more, so nothing else would ask.
  setInterval(() => {
    commands.prune();
    if (!serving) return;
    if (accounts.askedToLeave()) served.over(ANOTHER_STARTED, 2);
    else if (!served.mine()) served.over(TAKEN_OVER, 1);
  }, LOOK_EVERY_MS);
  const redial = createRedialWait();
  for (;;) {
    const upMs = await connect(
      parsed,
      token,
      deviceId,
      dispatch,
      browser,
      roots,
      apps,
      desktopBeat,
      acpHost,
      served,
    );
    const wait = redial.after(upMs);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** How long a browser is given to write its profile before a Ctrl-C stops waiting for it. */
const SHUTDOWN_BUDGET_MS = 8_000;

let running: RunnerExecutor | undefined;
let runningAcp: AcpHost | undefined;
let leftovers: Leftovers | undefined;
let stopping = false;

/**
 * Hand every browser back, then leave.
 *
 * Chromium batches its cookie writes and commits them as it exits, so a SIGKILL a second after a
 * Ctrl-C is how a person closing a terminal ends up signed out of everything. The budget is what keeps
 * a browser that has stopped answering from turning that Ctrl-C into a hung terminal.
 *
 * SIGTERM as well as SIGINT: a laptop stops this with Ctrl-C, and a service manager on Linux sends
 * SIGTERM. Both mean the same thing here — finish, then go. So do a closed terminal (SIGHUP) and
 * Ctrl-\ (SIGQUIT): unanswered, they would end the runner and leave its commands running.
 */
async function shutDown(reason: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(
    `runner: ${reason}; closing any open browser so it can save its state`,
  );
  const budget = new Promise((wait) => setTimeout(wait, SHUTDOWN_BUDGET_MS));
  try {
    await Promise.race([
      // allSettled: a browser that fails to close must not stop the apps' process trees being killed.
      Promise.allSettled([
        running?.closeBrowser() ?? Promise.resolve(),
        running?.closeApps() ?? Promise.resolve(),
        // --- desktop control (sub-project 2) ---
        running?.closeDesktop() ?? Promise.resolve(),
        // --- end desktop control ---
        runningAcp?.closeAll() ?? Promise.resolve(),
      ]),
      budget,
    ]);
  } catch {
    // Best effort. A browser that would not close is not a reason to stay alive.
  }
  // What left its command behind goes on otherwise. The commands' own groups end with the process.
  leftovers?.end({ mine: true });
  process.exit(code);
}

/**
 * One frame from the deployment: a heartbeat answer, or work it has already decided to allow.
 *
 * The answer goes back with the same id it arrived with and nothing else attached — no session, no
 * token — because the socket it travels on is the credential.
 */
async function handleFrame(
  socket: WebSocket,
  text: string,
  dispatch: ReturnType<typeof createRunnerDispatcher>,
  scope: string,
  screens: ReturnType<typeof createRunnerScreens>,
  acp: AcpHost,
  account: ServedAccount,
): Promise<void> {
  let frame: {
    type?: unknown;
    id?: unknown;
    key?: unknown;
    action?: unknown;
    payload?: unknown;
    account?: unknown;
  };
  try {
    frame = JSON.parse(text);
  } catch {
    return;
  }
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
  if (frame?.type === "error") {
    console.log(`runner: the deployment said ${JSON.stringify(frame)}`);
    return;
  }
  // Whose computer this is. A server from before accounts were told apart says nothing.
  if (frame.type === "welcome") {
    if (typeof frame.account !== "string") return;
    try {
      if (!account.named(frame.account)) account.over(NOT_THE_OWNER, 2);
    } catch (error) {
      // Not known is not served. Started again, it looks again.
      account.over(error instanceof Error ? error.message : String(error), 1);
    }
    return;
  }
  // A heartbeat's answer: what the external agents sent before that beat has arrived.
  if (frame.type === "ack") {
    acp.acked();
    return;
  }
  // The live screen is not an action: nothing is journalled, and nothing is answered with a result.
  if (await screens.handle(frame as Record<string, unknown>).catch(() => true))
    return;
  // Nor are the external agents' frames (acp/host.ts): they answer with acp.* frames of their own.
  if (await acp.handle(frame as Record<string, unknown>).catch(() => true))
    return;
  try {
    await dispatch(scope, frame as Record<string, unknown>, (result) => {
      // Moved while it worked: what it found may be the other account's, so it is told to nobody.
      if (!account.mine()) return account.over(TAKEN_OVER, 1);
      socket.send(JSON.stringify(result));
    });
  } catch {
    // The socket died mid-action. The server's own deadline settles the request.
    console.log(
      `runner: lost the connection while running ${String(frame.action)}`,
    );
  }
}

/** Whether a closed terminal does not matter: SIGHUP was turned off before the start, as `nohup` does. */
function hangupIgnored(): boolean {
  if (process.platform === "linux") {
    // A hexadecimal mask, the first signal, SIGHUP, last.
    const mask = /^SigIgn:\s*[0-9a-f]*([0-9a-f])$/m.exec(
      readFileSync("/proc/self/status", "utf8"),
    )?.[1];
    return mask !== undefined && (Number.parseInt(mask, 16) & 1) === 1;
  }
  try {
    const system = dlopen("/usr/lib/libSystem.B.dylib", {
      sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" },
    });
    // What is in force comes back in a `struct sigaction`: the handler first, and SIG_IGN is 1.
    const inForce = new BigUint64Array(4);
    const answer = system.symbols.sigaction(1, null, inForce);
    system.close();
    return answer === 0 && inForce[0] === 1n;
  } catch {
    // Not known is not ignored: then nothing this one started outlives it.
    return false;
  }
}

/** Not SIGHUP where it is ignored: answering it would turn it on again. */
function stopSignals(): NodeJS.Signals[] {
  if (process.platform === "win32") return ["SIGINT", "SIGTERM"];
  return [
    "SIGINT",
    "SIGTERM",
    "SIGQUIT",
    ...(hangupIgnored() ? [] : ["SIGHUP" as const]),
  ];
}

/*
 * Started, not imported. A test reads `parseArgs` without dialling anything, and the compiled binary
 * (`bun build --compile`) reports itself as the main module the same way `bun src/index.ts` does.
 */
if (import.meta.main) {
  for (const signal of stopSignals()) {
    process.on(signal, () => {
      void shutDown(signal);
    });
  }
  process.exit(await main());
}
