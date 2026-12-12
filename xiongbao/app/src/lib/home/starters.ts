import { appKey } from "@xiongbao/shared/audit-filters";
import type { AgentReadiness } from "@/lib/agents/readiness";

/*
 * 首页起点（settings consolidation §5.7.1、T03）：「开始新对话」下面的三张示例。点一张只把交办草稿填进输入框，
 * 收件人选成推荐员工，由人改好再发；不新增服务器的任务对象，草稿就是消息正文。
 */

export type Starter = {
  id: "attachment" | "workspace-list" | "netdisk";
  label: string;
  /**
   * 消息正文。开头四行依次是「员工」「资料」「预期产物」「验收条件」；「员工：」那一行留空，首页在它后面放推荐员工
   * 的 `@`。其余三行冒号后面是写给人看的提示，告诉他这一行该填什么。
   */
  draft: string;
  /**
   * 这件事离不开附件：点这张示例时，草稿填好的同时打开选文件（审计 F10）。首页输入框和新对话页一样先把文件
   * 放在本地，发出第一条消息、对话建好之后再上传。
   */
  attach?: true;
};

export const STARTERS: readonly Starter[] = [
  {
    id: "attachment",
    label: "整理这份附件",
    attach: true,
    draft: [
      "员工：",
      "资料：写上要整理的是哪份附件，用输入框左下角的 + 把它附上。",
      "预期产物：写上想拿到什么，比如一页摘要或一张表。",
      "验收条件：写上怎样算整理好，比如每条要点都标出在原文哪里。",
    ].join("\n"),
  },
  {
    id: "workspace-list",
    label: "在工作区生成清单",
    draft: [
      "员工：",
      "资料：写上清单依据什么，比如这周的会议记录或一份需求。",
      "预期产物：在工作区里生成一份清单文件，写上想用的文件名。",
      "验收条件：写上怎样算完成，比如每一项都有负责人和截止日期。",
    ].join("\n"),
  },
  {
    id: "netdisk",
    label: "列出我能读取的网盘资料",
    draft: [
      "员工：",
      "资料：我已连接的网盘。写上要看哪个文件夹，不写就从最上层开始。",
      "预期产物：一份文件清单，写上每个文件要列出哪些信息，比如名称和修改时间。",
      "验收条件：只读取，不改动任何文件；写上怎样算列全了。",
    ].join("\n"),
  },
];

/**
 * 网盘类应用，按 `appKey` 的写法：连接方式不算在内，`google-drive`、`composio-googledrive` 都是 `googledrive`。
 */
const NETDISK_APPS: ReadonlySet<string> = new Set([
  "googledrive",
  "baidunetdisk",
  "onedrive",
  "microsoftonedrive",
  "dropbox",
]);

/** 这个应用（服务器名或应用键）是不是网盘。 */
export function isNetdiskApp(server: string): boolean {
  return NETDISK_APPS.has(appKey(server));
}

/**
 * 每张示例要员工拿到的应用。没写的示例不要特定应用：附件随消息发来，清单写在员工自己的工作区里。
 */
const NEEDS: Partial<Record<Starter["id"], (app: string) => boolean>> = {
  netdisk: isNetdiskApp,
};

/** 可派发：readiness 为 ready 或 untested（§5.5、第十四节问题 3）。 */
export function isDispatchable(readiness: AgentReadiness): boolean {
  return readiness.verdict === "ready" || readiness.verdict === "untested";
}

/**
 * 推荐员工：按 `bots` 的顺序，readiness 为 ready 或 untested 的第一位，且技能或授权匹配这个示例；没有则 null。
 *
 * 现有数据说不出员工的技能和示例对不对得上，所以按授权判断：网盘示例要员工拿到网盘类应用（`apps` 是它拿到、
 * 此刻用得上的应用）；附件和清单不要特定应用，取第一位可派发的。
 */
export function recommendBot(
  starter: Starter,
  bots: readonly {
    id: string;
    readiness: AgentReadiness;
    apps: readonly string[];
  }[],
): string | null {
  const needs = NEEDS[starter.id];
  const match = bots.find(
    (bot) => isDispatchable(bot.readiness) && (!needs || bot.apps.some(needs)),
  );
  return match?.id ?? null;
}

/** 当前环境走得通的示例：没连网盘去掉 netdisk */
export function availableStarters(ctx: {
  netdiskConnected: boolean;
}): Starter[] {
  return STARTERS.filter(
    (starter) => starter.id !== "netdisk" || ctx.netdiskConnected,
  );
}
