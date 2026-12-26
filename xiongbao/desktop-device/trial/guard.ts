/**
 * What the trial's runner may do (runner.ts puts these rules in front of the runner itself).
 *
 * The trial runs in the same Windows account as the installed device app, and Windows does not keep one
 * program of an account out of another's files. So it is not enough that the trial never looks: nobody
 * who can give it work may be able to make it look. A command, a click on the desktop, a browser with
 * the account's profile or a program started for a tool could each reach the installed app's token; the
 * trial has none of them. What is left is the file tools that start no program, held by the runner's own
 * confinement to the trial's workspace and to the folders the person added. `folderToAdd` keeps the
 * installed app's folders from being added, and `rootRefusal` asks again whenever one is used.
 *
 * EACH LIST HERE NAMES WHAT IS LET THROUGH. An action, a frame or a flag the runner learns later is
 * refused until somebody adds it.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

const LEFT_OUT = "这是试用版，没有这一项";
/** To the coworker who asked, and through them to the person. */
export const NO_ACTION = `${LEFT_OUT}：在这台电脑上，员工只能查看和修改试用版工作文件夹、以及用户自己添加的文件夹里的文件，不能运行命令、操作桌面、打开浏览器或使用本机应用。`;
/** A search in files' text runs `rg` or `grep`, whichever program of that name the computer finds. */
export const NO_SEARCH = `${LEFT_OUT}：试用版不能搜索文件里的文字。可以按文件名查找，再打开文件看。`;
export const NO_APPS = `${LEFT_OUT}：试用版不使用本机应用。`;
export const NO_AGENT = `${LEFT_OUT}：试用版不在这台电脑上启动外部智能体。`;
export const NO_SCREEN = `${LEFT_OUT}：试用版不在这台电脑上打开浏览器。`;

// --- where it may connect ---

/** `address` as the trial then uses it, or null when it is not this computer's own. */
export function onlyThisComputer(
  address: string,
  schemes: readonly string[] = ["http:", "https:"],
): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const here =
    schemes.includes(url.protocol) &&
    !url.username &&
    !url.password &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return here ? url.href : null;
}

// --- what it may be started with ---

/** Flags of a run and of a folder command the trial passes on. */
const PASSED = new Set([
  "server",
  "data-dir",
  "name",
  "pair",
  "add-root",
  "root-mode",
  "remove-root",
  "list-roots",
]);
/** What the shell always adds, for things the trial does not have. */
const DROPPED = new Set([
  "browser-executable",
  "desktop-helper",
  "desktop-engine",
  "desktop-control",
]);
const VALUELESS = new Set(["list-roots", "list-apps", "discover-apps"]);
const APP_COMMAND = /-apps?$|^enable-candidate$/;

export type Refused = {
  /** For the device window, which reads one line of JSON from a command's output. */
  reply?: { ok: false; error: string };
  message: string;
};

/**
 * The arguments the runner is started with, from the ones the shell gave; or why it is not started.
 *
 * `home` is the folder the trial was unpacked into. Its data directory is the one place the runner may
 * keep anything, so another one is refused: pointed at the installed app's, the runner would read its
 * token and answer in its name.
 */
export function trialArgs(
  argv: readonly string[],
  home: string,
  protectedFolders: readonly string[] = accountFolders(),
): string[] | Refused {
  const passed = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    const name = flag.startsWith("--") ? flag.slice(2) : "";
    const value = VALUELESS.has(name) ? "" : argv[++index];
    if (DROPPED.has(name)) continue;
    if (APP_COMMAND.test(name)) return refusedReply(NO_APPS);
    if (!PASSED.has(name) || value === undefined || passed.has(name))
      return { message: `The trial's runner does not take ${flag}.` };
    passed.set(name, value);
  }

  const dataDir = join(home, "data", "runner");
  const given = passed.get("data-dir") ?? "";
  // Windows can know one folder by two names: `C:\Users\RUNNER~1` is also `C:\Users\runneradmin`.
  if (
    !given ||
    (relative(dataDir, resolve(given)) !== "" &&
      relative(realOf(dataDir), realOf(resolve(given))) !== "")
  )
    return { message: `The trial keeps its files in ${dataDir} only.` };
  passed.set("data-dir", dataDir);

  const server = passed.get("server");
  if (server !== undefined) {
    const here = onlyThisComputer(server);
    if (!here)
      return {
        message: "The trial connects to this computer only (localhost).",
      };
    passed.set("server", here.replace(/\/+$/, ""));
  }

  const added = passed.get("add-root");
  if (added !== undefined) {
    const at = added.indexOf("=") + 1;
    const folder = folderToAdd(added.slice(at), home, protectedFolders);
    if ("refusal" in folder) return refusedReply(folder.refusal);
    // The folder that was looked at, not a name for it that could be read another way next time.
    passed.set("add-root", `${added.slice(0, at)}${folder.path}`);
  }
  return [...passed].flatMap(([name, value]) =>
    VALUELESS.has(name) ? [`--${name}`] : [`--${name}`, value],
  );
}

function refusedReply(error: string): Refused {
  return { reply: { ok: false, error }, message: error };
}

// --- which folders may be added ---

/**
 * Where Windows keeps this account's application data, the installed device app's included: its token,
 * its settings, its web view's sign-ins and, unless the person chose another folder, the app itself.
 */
export function accountFolders(
  env: Record<string, string | undefined> = process.env,
  user: string = homedir(),
): string[] {
  return [
    env.APPDATA,
    env.LOCALAPPDATA,
    env.USERPROFILE && join(env.USERPROFILE, "AppData"),
    join(user, "AppData"),
  ].filter((folder): folder is string => Boolean(folder));
}

const INSTALLED_APP = `xiongbao-device${process.platform === "win32" ? ".exe" : ""}`;

const IN_APPDATA =
  "这个文件夹包含或位于 AppData，正式版和其他程序的数据都在那里，试用版不能添加。请另选一个文件夹。";

const INSTALLED_HERE =
  "这里装着正式版设备端，试用版不能使用。请另选一个文件夹。";

/** The folder `asked` names, as it is on disk, or why the trial may not use it. */
export function folderToAdd(
  asked: string,
  home: string,
  protectedFolders: readonly string[],
): { path: string } | { refusal: string } {
  const typed = asked.trim();
  // A share of this very computer (`\\localhost\C$`) is another name for the same files.
  if (/^[\\/]{2}/.test(typed))
    return {
      refusal:
        "试用版只能添加这台电脑上的文件夹，请填写带盘符的路径，例如 D:\\工作资料。",
    };
  if (!typed || !isAbsolute(typed))
    return { refusal: "请填写文件夹的完整路径，例如 D:\\工作资料。" };
  if (/^[a-z]:/i.test(typed) && isReadTwoWays(typed.slice(2)))
    return {
      refusal: "文件夹的名字不能以句点或空格结尾，也不能带冒号，请检查路径。",
    };
  // By its name alone first, so that naming the installed app's folder does not even touch it.
  if (protectedFolders.some((own) => overlaps(resolve(typed), resolve(own))))
    return { refusal: IN_APPDATA };
  let real: string;
  try {
    real = realpathSync.native(typed);
  } catch {
    return { refusal: "找不到这个文件夹。" };
  }
  if (/^[\\/]{2}/.test(real))
    return {
      refusal: "试用版只能添加这台电脑上的文件夹，这个位置在网络上。",
    };
  if (dirname(real) === real)
    return { refusal: "不能添加整个磁盘，请选里面具体的文件夹。" };
  if (overlaps(real, realOf(home)))
    return {
      refusal:
        "这个文件夹包含或位于试用版自己的文件夹，不能添加。请另选一个文件夹。",
    };
  if (protectedFolders.some((own) => overlaps(real, realOf(own))))
    return { refusal: IN_APPDATA };
  if (inInstalledApp(real) || holdsInstalledApp(real))
    return { refusal: INSTALLED_HERE };
  return { path: real };
}

/** `AppData.` and `AppData::$INDEX_ALLOCATION` are AppData to some of Windows and not to the rest. */
function isReadTwoWays(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((name) => !/^\.{0,2}$/.test(name) && /:|[. ]$/.test(name));
}

/**
 * Why a file action may not have what it names in an added folder, or null.
 *
 * A folder that could be added then may not be one now: a link was pointed elsewhere, a drive letter
 * given to another place, or the app installed in it, at any depth. So both are looked at on each use.
 */
export function rootRefusal(
  payload: unknown,
  folderOf: (ref: string) => string | undefined,
  home: string,
  protectedFolders: readonly string[] = accountFolders(),
): string | null {
  const { root, path } = (payload ?? {}) as { root?: unknown; path?: unknown };
  const folder = typeof root === "string" ? folderOf(root) : undefined;
  // The trial's own workspace, or a folder the runner says it does not have.
  if (folder === undefined) return null;
  const now = folderToAdd(folder, home, protectedFolders);
  if ("refusal" in now) return now.refusal;
  // The runner would make text of anything else, and look somewhere this did not.
  if (path !== undefined && path !== null && typeof path !== "string")
    return "文件的路径不对。";
  // As the runner reads it: without the spaces around it.
  const wanted = (path ?? "").trim();
  // The runner refuses these too, but by then this would have asked the disk where they lead.
  if (isAbsolute(wanted) || wanted.split(/[\\/]/).includes(".."))
    return "只能用这个文件夹里的相对路径，不能带「..」。";
  if (isReadTwoWays(wanted))
    return "文件和文件夹的名字不能以句点或空格结尾，也不能带冒号。";
  return inInstalledApp(realOf(join(now.path, wanted))) ? INSTALLED_HERE : null;
}

function isInstalledApp(folder: string): boolean {
  try {
    return statSync(join(folder, INSTALLED_APP)).isFile();
  } catch {
    // Nothing there, no folder at all, or one this account cannot look into, and so not the runner either.
    return false;
  }
}

/** Whether `path` is the installed app's folder or anything in it. */
function inInstalledApp(path: string): boolean {
  for (let place = path; ; place = dirname(place)) {
    if (isInstalledApp(place)) return true;
    if (dirname(place) === place) return false;
  }
}

/** Whether the installed app is right below `folder`. Further down, `rootRefusal` finds it. */
function holdsInstalledApp(folder: string): boolean {
  try {
    return readdirSync(folder, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() && isInstalledApp(join(folder, entry.name)),
    );
  } catch {
    return false;
  }
}

/** The path on disk behind links, junctions, substituted drives and short names. */
function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Not there yet: as its nearest folder that is.
    const parent = dirname(path);
    return parent === path ? path : join(realOf(parent), basename(path));
  }
}

function overlaps(one: string, other: string): boolean {
  const within = (outer: string, inner: string) => {
    const path = relative(outer, inner);
    return path === "" || (!/^\.\.([\\/]|$)/.test(path) && !isAbsolute(path));
  };
  return within(one, other) || within(other, one);
}

// --- what the server may ask for ---

export const ACTIONS: ReadonlySet<string> = new Set([
  "files.list",
  "files.read",
  "files.edit",
  "files.glob",
  "files.stat",
  "files.read_bytes",
  "files.write",
  // Takes a folder away again; it never adds one.
  "roots.forget",
]);
/** Answers and news that ask for nothing. */
const NEWS = new Set(["welcome", "ack", "error", "cancel"]);

/**
 * What becomes of one frame from the server: null passes it on to the runner, otherwise the runner
 * never sees it and these frames are the answer. Each has the shape the runner itself refuses with, so
 * the server tells the person instead of waiting. `deny` has the last word on an action that is let through.
 */
export function refusalOf(
  text: string,
  deny: (payload: unknown) => string | null = () => null,
): object[] | null {
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(text);
  } catch {
    return [];
  }
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return [];
  const { type, id, agentId, threadId, turnId, botId } = frame;
  if (typeof type !== "string") return [];
  if (NEWS.has(type)) return null;
  if (type === "action") {
    const { action, payload } = frame;
    const error =
      typeof action === "string" && ACTIONS.has(action)
        ? deny(payload)
        : action === "files.grep"
          ? NO_SEARCH
          : NO_ACTION;
    if (error === null) return null;
    return typeof id === "string"
      ? [{ type: "result", id, ok: false, error }]
      : [];
  }
  if (type === "acp.open" || type === "acp.prompt") {
    const turn = type === "acp.prompt" ? { turnId } : {};
    return [
      {
        type: "acp.error",
        agentId,
        threadId,
        ...turn,
        code: "start_failed",
        message: NO_AGENT,
      },
      ...(type === "acp.prompt"
        ? [
            {
              type: "acp.turn.end",
              agentId,
              threadId,
              turnId,
              stopReason: "error",
              interrupted: false,
            },
          ]
        : []),
    ];
  }
  if (type === "screen.start")
    return [{ type: "screen.status", botId, state: "error", error: NO_SCREEN }];
  return [];
}

// --- the runner's two ways out ---

/** `fetch`, to this computer only, and never led elsewhere by an answer. */
export function guardedFetch(base: typeof fetch): typeof fetch {
  const guarded = (input: string | URL | Request, init?: RequestInit) => {
    const address = input instanceof Request ? input.url : String(input);
    if (!onlyThisComputer(address))
      return Promise.reject(
        new Error("The trial connects to this computer only."),
      );
    return base(input, { ...init, redirect: "error" });
  };
  return Object.assign(guarded, { preconnect: () => {} }) as typeof fetch;
}

/** `WebSocket`, to this computer only, whose listener is handed no frame `refusalOf` answers. */
export function guardedWebSocket(
  Base: typeof WebSocket,
  deny?: (payload: unknown) => string | null,
): typeof WebSocket {
  return class extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      if (!onlyThisComputer(String(url), ["ws:", "wss:"]))
        throw new Error("The trial connects to this computer only.");
      super(url, protocols);
    }

    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void {
      if (type !== "message") {
        super.addEventListener(type, listener, options);
        return;
      }
      const hand = (event: Event) => {
        const answers = refusalOf(String((event as MessageEvent).data), deny);
        if (answers) {
          for (const answer of answers) this.send(JSON.stringify(answer));
          return;
        }
        if (typeof listener === "function") listener.call(this, event);
        else listener.handleEvent(event);
      };
      super.addEventListener("message", hand, options);
    }

    /** The other way to be handed a frame. Nothing uses it; if something did, it would be unguarded. */
    override set onmessage(_: WebSocket["onmessage"]) {
      throw new Error("The trial's runner listens with addEventListener.");
    }
  } as unknown as typeof WebSocket;
}
