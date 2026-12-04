import { posix } from "node:path";
import type { HeadlessTool } from "@xiongbao/toolkit/headless-tools";
import { sensitivePath } from "../approvals/policy";
import { NOT_ASKED } from "../approvals/service";
import { ApprovalRefusedError } from "../approvals/types";
import { DeviceDeliveryError } from "../devices/queue";

/**
 * 写说明书那一轮的读取守门（规格 §5.2）：员工读项目文件之前先过这里。
 *
 *  - 敏感文件（和审批的敏感路径底线同一份清单）、`.gitignore` 里的、依赖目录、构建产物、二进制文件，
 *    根本不发给设备，答员工「按说明书规则跳过」，并记下这个路径没读（页末「这部分没读」）。
 *  - 规则要问的读取（这一轮不开审批卡，`withoutAsking`）当作跳过，同样记下。
 *  - 超过 1MB 的文件丢掉正文，记下没读。
 *  - 每次读文件、每次按内容搜索都算一次读取；本轮或整本到了上限，答上限句，不读。
 *  - 设备离线就停下这一轮（`abort`），不把读取排进设备队列里等。
 *  - 只读这个项目：带 `root`（别的共享文件夹）的读取一律拒绝。
 *  - 按内容搜索的结果里，落在跳过文件上的行去掉。
 *  - 不发一定会失败的读取：读目录（末尾带 `/`，或列表里是文件夹）答「这是目录」；读、列、查找、搜索之前
 *    先按所在目录的列表（每轮每个目录列一次）确认路径在，不在就答「没有」，不发给设备。设备上一次失败的
 *    操作会让设备暂停，等主人核查（`devices/queue.ts`）。列表被截断、判不准时照常发（这一轮的读取不进
 *    设备队列，失败不会让设备暂停，见 `computer/runner-transport.ts` 的 `withUnqueuedReads`）。
 *  - 别的原因读失败的文件记下「读取失败」；设备已暂停（结果不明的操作等着核查）就停下这一轮。
 *
 * 与规格 §5.2 的出入：不判「大仓库」（超过 10,000 个文件只按规划读）。设备一次最多列 500 条，判不准；
 * 读取量由每轮 `filesPerRound`、每本 `filesPerBook` 兜住（`limits.ts`）。
 */

/** 依赖目录、构建产物和常见的二进制文件：一律不读。 */
export const ALWAYS_SKIPPED =
  /(^|\/)(node_modules|dist|build|out|\.next|coverage|target|vendor|\.git)\/|\.(png|jpe?g|gif|webp|ico|bmp|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|exe|dll|so|dylib|a|o|obj|bin|wasm|woff2?|ttf|otf|eot|mp3|mp4|mov|avi|mkv|wav|flac|ogg|webm|sqlite3?|db|pyc)$/i;

/** 这一轮只包这几个读取工具；名字不变，包的是原来的定义。 */
const GUARDED = new Set([
  "computer_read_file",
  "computer_glob",
  "computer_list_files",
  "computer_grep",
]);

export const SKIPPED_BY_RULE = (reason: string) =>
  `这个文件按说明书规则跳过：${reason}。`;
export const READ_LIMIT_REACHED =
  "本轮读取文件数已到上限，请写完手头的页后结束。";
export const TOO_LARGE = "文件超过 1MB，已跳过。";
export const NEEDS_ASKING = "需要先问，已跳过";
const OTHER_FOLDER = "说明书只读这个项目里的文件，不读别的文件夹。";
const DEVICE_OFFLINE = "项目所在的设备离线了，这一轮先停下。";
const DEVICE_PAUSED_HERE = "项目所在的设备暂停了，这一轮先停下。";
export const IS_DIRECTORY =
  "这是目录，请用 computer_list_files 或 computer_glob 查看。";
export const NO_SUCH_FILE = "没有这个文件。";
const NO_SUCH_FOLDER = "没有这个文件夹。";
const NOT_A_FOLDER = "这是文件，不是文件夹。";
const NO_SUCH_PATH = "没有这个文件或文件夹。";
export const READ_FAILED = "读取失败";

export type ReadGuardContext = {
  /** 敏感路径清单：`sensitivePathsInForce(这位员工的安全设置)`。 */
  sensitive: readonly string[];
  /** 根目录 `.gitignore` 里忽略的路径。 */
  ignored: (path: string) => boolean;
  /** 一个文件读回来超过这么多字节就丢掉正文。 */
  maxFileBytes: number;
  onSkipped: (path: string, reason: string) => void;
  /** 本轮、整本的读取数都还没到上限时记一次并答真。 */
  takeRead: () => boolean;
  deviceOnline: () => boolean;
  /** 停下这一轮：设备离线了，或者暂停了（有结果不明的操作等主人核查）。 */
  abort: (why: "offline" | "paused") => void;
};

/** 项目里一个路径是什么：文件、文件夹、没有，或者判不准（列表被截断）。 */
type Located = "file" | "folder" | "missing" | "unknown";

/** 一个目录的列表（设备列的是整棵子树，路径相对项目根目录）。 */
type Listing = { kinds: Map<string, "file" | "folder">; truncated: boolean };

/** 设备暂停了：上一项操作结果不明，新的操作一概不接。 */
export function devicePaused(error: unknown): boolean {
  return error instanceof DeviceDeliveryError;
}

/** `./a/../b` 这样的写法化成仓库里的相对路径；跑出项目、绝对路径答 null。 */
export function projectPath(path: string): string | null {
  const raw = path.replace(/\\/g, "/").trim();
  if (raw === "" || raw === ".") return "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return null;
  const normal = posix.normalize(raw).replace(/\/+$/, "");
  if (normal === "..") return null;
  if (normal.startsWith("../")) return null;
  return normal === "." ? "" : normal;
}

/** 把一行 `.gitignore` 的通配写法变成正则：`*` 不跨目录，`**` 跨，`?` 一个字符。 */
function globSource(pattern: string): string {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] as string;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        source += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return source;
}

type IgnoreRule = {
  negate: boolean;
  dirOnly: boolean;
  /** 带 `/` 的写法从根目录起算；不带的比每一层的名字。 */
  anchored: boolean;
  regex: RegExp;
};

/**
 * 根目录 `.gitignore` 的一个子集：名字、`dir/`、`*.ext`、开头的 `/`、`!` 取反、`#` 注释。一个路径
 * 本身或它所在的任一层目录被某条规则命中，就看最后命中的那条是不是取反。
 */
export function gitignoreMatcher(text: string): (path: string) => boolean {
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    let pattern = line.trim();
    if (pattern === "" || pattern.startsWith("#")) continue;
    const negate = pattern.startsWith("!");
    if (negate) pattern = pattern.slice(1);
    const dirOnly = pattern.endsWith("/");
    pattern = pattern.replace(/\/+$/, "");
    const anchored = pattern.includes("/");
    pattern = pattern.replace(/^\/+/, "");
    if (pattern === "") continue;
    rules.push({
      negate,
      dirOnly,
      anchored,
      regex: new RegExp(`^${globSource(pattern)}$`),
    });
  }
  return (path) => {
    const asDir = /[\\/]$/.test(path);
    const normal = projectPath(path);
    if (!normal) return false;
    const segments = normal.split("/");
    let ignored = false;
    for (const rule of rules) {
      const hit = segments.some((segment, index) => {
        const isDir = index < segments.length - 1 || asDir;
        if (rule.dirOnly && !isDir) return false;
        return rule.anchored
          ? rule.regex.test(segments.slice(0, index + 1).join("/"))
          : rule.regex.test(segment);
      });
      if (hit) ignored = !rule.negate;
    }
    return ignored;
  };
}

/** 说明书为什么不读这个路径；能读答 null。末尾带 `/` 的当目录看。 */
export function skipReason(
  path: string,
  ctx: { ignored: (path: string) => boolean; sensitive: readonly string[] },
): string | null {
  if (typeof path !== "string") return "路径不对";
  const asDir = /[\\/]$/.test(path.trim());
  const normal = projectPath(path);
  if (normal === null) return "不在这个项目里";
  if (normal === "") return null;
  if (sensitivePath(normal, ctx.sensitive)) return "敏感文件";
  if (ALWAYS_SKIPPED.test(asDir ? `${normal}/` : normal))
    return "依赖目录、构建产物或二进制文件";
  if (ctx.ignored(asDir ? `${normal}/` : normal)) return "在 .gitignore 里";
  return null;
}

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const refusal = (error: string) => ({ ok: false, error });

/** 读取因为规则要问（这一轮不问）或审批不让而被拒。 */
function refusedByApproval(error: unknown): boolean {
  return (
    error instanceof ApprovalRefusedError ||
    (error instanceof Error && error.message === NOT_ASKED)
  );
}

/** 列表、按名查找的结果里去掉跳过的路径；目录按目录看。 */
function listedPathKept(entry: unknown, ctx: ReadGuardContext): boolean {
  const path = field(entry, "path");
  if (typeof path !== "string") return typeof entry === "string";
  const folder = field(entry, "kind") === "folder";
  return skipReason(folder ? `${path}/` : path, ctx) === null;
}

/** 按内容搜索的一行 `path:line:text`；认不出的行不留（宁可少给，不给到敏感文件）。 */
function grepLineKept(line: string, ctx: ReadGuardContext): boolean {
  const match = /^(.*?):(\d+):/.exec(line);
  if (!match) return false;
  return skipReason(match[1] ?? "", ctx) === null;
}

/**
 * 包住这一轮的只读文件工具（定义、名字不变），按上面的规则守门。其余工具原样返回。
 */
export function guardReadTools(
  tools: readonly HeadlessTool[],
  ctx: ReadGuardContext,
): HeadlessTool[] {
  const lister = tools.find(
    (tool) => tool.definition.name === "computer_list_files",
  );
  /** 这一轮列过的目录（守门自己列的）。 */
  const listings = new Map<string, Promise<Listing>>();

  const listingOf = (
    folder: string,
    context: Parameters<HeadlessTool["execute"]>[1],
  ): Promise<Listing> => {
    let listing = listings.get(folder);
    if (!listing) {
      listing = (async () => {
        const result = await lister?.execute(folder ? { path: folder } : {}, {
          ...context,
          toolCallId: `${context.toolCallId}-where-${listings.size}`,
        });
        const kinds = new Map<string, "file" | "folder">();
        const entries = field(result, "entries");
        for (const entry of Array.isArray(entries) ? entries : []) {
          const path = field(entry, "path");
          const normal = typeof path === "string" ? projectPath(path) : null;
          if (normal)
            kinds.set(
              normal,
              field(entry, "kind") === "folder" ? "folder" : "file",
            );
        }
        return { kinds, truncated: field(result, "truncated") !== false };
      })();
      // A listing that failed is not kept: the next question asks again.
      listing.catch(() => listings.delete(folder));
      listings.set(folder, listing);
    }
    return listing;
  };

  /**
   * 路径在不在：从根目录往下，每层用这个目录的列表回答。列表是整棵子树，没截断就说得准；截断了而下一层
   * 目录在列表里，就列那一层再看；下一层也不在列表里，判不准。只列确认在的目录，列表本身不会因为没有而失败。
   */
  const locate = async (
    normal: string,
    context: Parameters<HeadlessTool["execute"]>[1],
  ): Promise<Located> => {
    if (normal === "") return "folder";
    if (!lister) return "unknown";
    let folder = "";
    for (;;) {
      const listing = await listingOf(folder, context);
      const kind = listing.kinds.get(normal);
      if (kind) return kind;
      if (!listing.truncated) return "missing";
      const rest = folder ? normal.slice(folder.length + 1) : normal;
      const next = rest.split("/")[0] ?? "";
      const child = folder ? `${folder}/${next}` : next;
      if (child === normal || listing.kinds.get(child) !== "folder")
        return "unknown";
      folder = child;
    }
  };

  /** 设备上出了错：离线、暂停就停下这一轮，答一句；别的错答 null，由调用的地方处理。 */
  const stopped = (error: unknown) => {
    if (devicePaused(error)) {
      ctx.abort("paused");
      return refusal(DEVICE_PAUSED_HERE);
    }
    if (!ctx.deviceOnline()) {
      ctx.abort("offline");
      return refusal(DEVICE_OFFLINE);
    }
    return null;
  };

  return tools.map((tool) => {
    const name = tool.definition.name;
    if (!GUARDED.has(name)) return tool;
    const reading = name === "computer_read_file";
    const guarded: HeadlessTool = {
      ...tool,
      execute: async (args, context) => {
        if (field(args, "root") !== undefined) return refusal(OTHER_FOLDER);
        if (!ctx.deviceOnline()) {
          ctx.abort("offline");
          return refusal(DEVICE_OFFLINE);
        }
        const asked = field(args, "path");
        const path = typeof asked === "string" ? asked : "";
        if (path) {
          // 列表、查找、搜索给的是目录（搜索也可能是文件，按目录看一样命中敏感清单）。
          const reason = skipReason(reading ? path : `${path}/`, ctx);
          if (reason) {
            if (reading) ctx.onSkipped(path, reason);
            return { ...refusal(SKIPPED_BY_RULE(reason)), skipped: true };
          }
          if (reading && /[\\/]$/.test(path.trim()))
            return refusal(IS_DIRECTORY);
          const normal = projectPath(path) ?? "";
          let where: Located;
          try {
            where = await locate(normal, context);
          } catch (error) {
            const stop = stopped(error);
            if (stop) return stop;
            // The listing itself was refused or failed: not known, and the call goes as asked.
            where = "unknown";
          }
          if (where === "missing")
            return refusal(
              reading
                ? NO_SUCH_FILE
                : name === "computer_grep"
                  ? NO_SUCH_PATH
                  : NO_SUCH_FOLDER,
            );
          if (reading && where === "folder") return refusal(IS_DIRECTORY);
          if (!reading && name !== "computer_grep" && where === "file")
            return refusal(NOT_A_FOLDER);
        }
        const counted = reading || name === "computer_grep";
        if (counted && !ctx.takeRead()) return refusal(READ_LIMIT_REACHED);
        let result: unknown;
        try {
          result = await tool.execute(args, context);
        } catch (error) {
          if (refusedByApproval(error)) {
            if (reading && path) ctx.onSkipped(path, NEEDS_ASKING);
            return { ...refusal(`这个文件${NEEDS_ASKING}。`), skipped: true };
          }
          const stop = stopped(error);
          if (stop) return stop;
          if (!reading) throw error;
          if (path) ctx.onSkipped(path, READ_FAILED);
          return {
            ...refusal(`这个文件没读成，已跳过：${errorText(error)}`),
            skipped: true,
          };
        }
        return filtered(name, path, result, ctx);
      },
    };
    return guarded;
  });
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** 设备答回来之后：大文件丢正文，列表和搜索结果去掉跳过的路径。 */
function filtered(
  name: string,
  path: string,
  result: unknown,
  ctx: ReadGuardContext,
): unknown {
  if (!result || typeof result !== "object") return result;
  const value = result as Record<string, unknown>;
  if (name === "computer_read_file") {
    const bytes = value.bytes;
    if (typeof bytes === "number" && bytes > ctx.maxFileBytes) {
      ctx.onSkipped(path, "文件超过 1MB");
      return { ...refusal(TOO_LARGE), skipped: true };
    }
    return result;
  }
  if (name === "computer_list_files" && Array.isArray(value.entries))
    return {
      ...value,
      entries: value.entries.filter((entry) => listedPathKept(entry, ctx)),
    };
  if (name === "computer_glob" && Array.isArray(value.paths))
    return {
      ...value,
      paths: value.paths.filter(
        (entry) => typeof entry === "string" && skipReason(entry, ctx) === null,
      ),
    };
  if (name === "computer_grep" && typeof value.text === "string") {
    const lines = value.text === "" ? [] : value.text.split("\n");
    const kept = lines.filter((line) => grepLineKept(line, ctx));
    if (kept.length === lines.length) return result;
    const dropped = `已去掉 ${lines.length - kept.length} 行：按说明书规则跳过的文件。`;
    return {
      ...value,
      text: kept.join("\n"),
      matches: kept.length,
      note:
        typeof value.note === "string" ? `${value.note} ${dropped}` : dropped,
    };
  }
  return result;
}
