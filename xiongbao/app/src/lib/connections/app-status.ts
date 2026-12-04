import type { AgentReadiness } from "@/lib/agents/readiness";
import type { AppAccess } from "@/lib/app-access/queries";
import { appKeyOf, type PluginServer } from "@/lib/plugins/queries";
import type { AppStatusInput } from "@/lib/settings/status-words";
import type { SharedUseRead } from "./shared-use";

/*
 * 应用的有效状态（spec §5.3.4 `#app-status`、§5.5 第二张表）：每个应用一行，按员工写能不能用。判定在前端用现有
 * 读取拼，所以页面上每行标「据当前设置判断」，运行时以服务器结果为准（§5.5「数据从哪来」）。
 *
 * 判定顺序照服务器运行入口：先看有没有（员工持有没有），再看连不连得上（账号），再看准不准用（团队规则、团队
 * 账号的批准），最后看在哪儿跑（电脑在不在线）。原因词一律交给 `appStatusLine`，这里只决定是哪一种。
 */

/** 一位员工的几份读取。`apps` 为 null：读不到这位员工持有哪些应用。 */
export type BotAppFacts = {
  /**
   * `mine`：是不是看的人自己的员工。只有自己的员工才拿看的人的连接去说「还不能用」：别人的员工用的是它主人的
   * 账号，主人的连接这里读不到，就不说。
   */
  bot: { id: string; name: string; mine: boolean };
  apps: AppAccess[] | null;
  /** 读不到时为 null；它只用来看电脑在不在线、能力开关有没有关。 */
  readiness: AgentReadiness | null;
  /** 只在员工持有团队账号的应用时读；没读、还在读为 null。 */
  sharedUse: SharedUseRead | null;
};

export type AppStatusEntry = {
  /** null：这一条说的是应用本身（你的账号），不分员工。 */
  bot: { id: string; name: string } | null;
  input: AppStatusInput;
  /** 诊断详情的原文（显示前再脱敏）：员工、原因码、工具名、读取出错的原因。 */
  diagnostics: string[];
};

export type AppStatusRow = {
  /** 服务器行 id（`team:notion`），也是员工持有的应用和你的连接共同的名字。 */
  id: string;
  /** 应用页 `/settings/connections/apps/$key` 的 key。 */
  pageKey: string;
  title: string;
  entries: AppStatusEntry[];
};

/*
 * 读不到的是什么。页面把 `appStatusLine` 的「读不到」和这里的宾语直接连成一句（「读不到它用团队账号的情况」），
 * 所以这几句写成「读不到」的宾语，自己不再说一遍「读不到」。真正的出错原因在诊断详情里。
 */
const READ_FAILED = "它用团队账号的情况";
const TOOLS_UNREAD = "应用的工具";
/** 插件页读不到时整节的那一句。 */
export const SERVERS_UNREAD = "应用的工具和名字，请刷新页面。";

/** 同一个应用里「还不能用」的员工超过这么多位时，合成一行「N 位员工还不能用<应用>」。 */
const MERGE_ABOVE = 3;

/** 应用页的 key：有插件页那一行就照 `appKeyOf`（含工具全部撤下时的回退），没有就去掉 `team:`。 */
function pageKeyOf(id: string, server: PluginServer | undefined): string {
  if (server) return appKeyOf(server);
  return id.startsWith("team:") ? id.slice(5) : id;
}

/** 这位员工在这个应用上拿到的工具，和其中有没有会改动东西的。读不到工具时按会改动算（宁可说宽）。 */
function toolsOf(server: PluginServer | undefined, botId: string) {
  const tools = (server?.tools ?? []).filter((tool) =>
    tool.grantedTo.includes(botId),
  );
  return {
    names: tools.map((tool) => tool.name),
    writes: tools.length === 0 || tools.some((tool) => tool.effect === "write"),
  };
}

function entryFor(
  facts: BotAppFacts,
  held: AppAccess,
  server: PluginServer | undefined,
  ctx: {
    isAdmin: boolean;
    edition: "team" | "personal";
    serversRead: boolean;
  },
): AppStatusEntry {
  const app = held.displayName;
  const tools = toolsOf(server, facts.bot.id);
  const shared = held.account === "shared" ? facts.sharedUse : null;
  /** 诊断详情：员工、这一条说法对应的原因码（不是一律写服务器的应用状态）、工具名、团队账号记录的读取结果。 */
  const diagnostics = (code: string) => [
    `员工：${facts.bot.name}`,
    `原因码：${code}`,
    ...(tools.names.length ? [`工具：${tools.names.join("、")}`] : []),
    ...(shared?.kind === "error"
      ? [`团队账号的使用记录：${shared.reason}`]
      : shared?.kind === "identity_mismatch"
        ? ["团队账号的使用记录：身份不符，只有员工的主人和管理员看得到"]
        : []),
  ];
  const perBot = (input: AppStatusInput, code: string = held.state) => ({
    bot: facts.bot,
    input,
    diagnostics: diagnostics(code),
  });
  const appLevel = (input: AppStatusInput) => ({
    bot: null,
    input,
    diagnostics: diagnostics(held.state),
  });

  // 连不连得上：你的账号、团队账号、应用本身没打开。
  switch (held.state) {
    case "not_connected":
    case "reconnect":
      // 别人的 Team Bot 用的是它主人的账号，只有主人能连。
      return appLevel({
        kind: "not_connected",
        app,
        canConnect: held.accountHolder !== "owner",
      });
    case "shared_not_connected":
      // 站点的共用账号：服务器在那一行上答谁能连（管理员）；读不到那一行时照旧按角色。
      return appLevel({
        kind: "not_connected",
        app,
        canConnect: server?.canConnect ?? ctx.isAdmin,
      });
    case "disabled":
      // 还没加的应用人人都能加到「我的应用」，自己的应用自己处理（规格 §5.6）；站点预置的事只有管理员能做。
      return appLevel({
        kind: "not_connected",
        app,
        canConnect: ctx.isAdmin || server === undefined || server.mine === true,
      });
    case "not_granted":
    case "owner_grantable":
      // 个人版每位员工都有每个连上的应用，没有「授予」这一步。
      return ctx.edition === "personal"
        ? appLevel({ kind: "not_connected", app, canConnect: true })
        : perBot({ kind: "not_granted", app, bot: facts.bot.name });
    case "shared_not_approved":
      return perBot({ kind: "blocked_by_rule" });
  }

  // 准不准用：能力开关（服务器 readiness 的 capability_off）、团队账号的批准。
  const readiness = facts.readiness;
  const blocked = readiness?.verdict === "blocked" ? readiness.reason : null;
  if (blocked === "capability_off")
    return perBot({ kind: "blocked_by_rule" }, blocked);
  // 团队账号：读不到记录就说读不到，不当成没授予，也不当成能用（§5.5 末）；身份不符时照服务器的状态说。
  if (shared?.kind === "error")
    return perBot(
      { kind: "unreadable", reason: READ_FAILED },
      "shared_use_unreadable",
    );
  if (shared?.kind === "ok") {
    const record = shared.grants.apps.find((one) => one.serverId === held.key);
    if (record && !record.covered)
      return perBot({ kind: "blocked_by_rule" }, "shared_use_not_covered");
  }

  // 在哪儿跑：它要用的电脑不在线。
  if (blocked === "device_offline" || blocked === "remote_offline")
    return perBot({ kind: "needs_device", bot: { id: facts.bot.id } }, blocked);

  // 插件页读不到就说不准它能读取还是能改动：说「读不到」，不按会改动说成「可以使用」。
  if (!ctx.serversRead)
    return perBot(
      { kind: "unreadable", reason: TOOLS_UNREAD },
      "plugins_unreadable",
    );
  return perBot({ kind: "granted", app, writes: tools.writes });
}

/**
 * 同一个应用里「还不能用」（`not_granted`）的员工超过 `MERGE_ABOVE` 位时合成一条「N 位员工还不能用<应用>」，下一步
 * 相同（`appStatusLine` 按 `not_granted` 给）；诊断详情仍逐个列出每位员工和原因码。3 位及以下照旧逐个写，其他
 * 状态不合并。
 */
function mergeNotGranted(
  entries: AppStatusEntry[],
  app: string,
): AppStatusEntry[] {
  const waiting = entries.filter((entry) => entry.input.kind === "not_granted");
  if (waiting.length <= MERGE_ABOVE) return entries;
  const merged: AppStatusEntry = {
    bot: null,
    input: { kind: "not_granted", app, bot: `${waiting.length} 位员工` },
    diagnostics: waiting.flatMap((entry) => entry.diagnostics),
  };
  const first = entries.indexOf(waiting[0] as AppStatusEntry);
  const rest = entries.filter((entry) => entry.input.kind !== "not_granted");
  return [...rest.slice(0, first), merged, ...rest.slice(first)];
}

/**
 * 每个应用一行：你自己连上的应用，加上任何一位员工持有的应用，按名字排。一行里每位员工一条；说应用本身的那条
 * （你的账号没连上）只写一次。团队版里，你连上了而员工没持有的应用，写「<员工>还不能用<应用>」（§5.5：按员工写，
 * 不写总数）。
 */
export function appStatusRows(input: {
  bots: BotAppFacts[];
  /** 你自己连上的应用（服务器行 id），不含团队账号。 */
  connected: string[];
  /** 插件页的应用；读不到为 null。 */
  servers: PluginServer[] | null;
  isAdmin: boolean;
  edition: "team" | "personal";
}): AppStatusRow[] {
  const servers = new Map(
    (input.servers ?? []).map((server) => [server.id, server]),
  );
  const ctx = { ...input, serversRead: input.servers !== null };
  const connected = new Set(input.connected);
  const titles = new Map<string, string>();
  // 应用名只取读到的名字：插件页的、员工持有的应用自己的。叫不出名字的连接不画，不拿服务器 id 顶替。
  for (const id of connected) {
    const title = servers.get(id)?.title;
    if (title) titles.set(id, title);
  }
  for (const facts of input.bots)
    for (const held of facts.apps ?? []) titles.set(held.key, held.displayName);

  const rows: AppStatusRow[] = [];
  for (const [id, title] of titles) {
    const server = servers.get(id);
    const entries: AppStatusEntry[] = [];
    let appLevel: AppStatusEntry | null = null;
    for (const facts of input.bots) {
      if (!facts.apps) continue;
      const held = facts.apps.find((app) => app.key === id);
      if (!held) {
        if (connected.has(id) && input.edition === "team" && facts.bot.mine)
          entries.push({
            bot: facts.bot,
            input: { kind: "not_granted", app: title, bot: facts.bot.name },
            diagnostics: [`员工：${facts.bot.name}`, "原因码：not_held"],
          });
        continue;
      }
      const entry = entryFor(facts, held, server, ctx);
      if (entry.bot === null) {
        // 说应用本身的那条只写一次；后面几位员工的诊断并进同一条。
        if (appLevel) appLevel.diagnostics.push(...entry.diagnostics);
        else {
          appLevel = { ...entry, diagnostics: [...entry.diagnostics] };
          entries.unshift(appLevel);
        }
        continue;
      }
      entries.push(entry);
    }
    if (entries.length > 0)
      rows.push({
        id,
        pageKey: pageKeyOf(id, server),
        title,
        entries: mergeNotGranted(entries, title),
      });
  }
  return rows.sort((left, right) =>
    left.title.localeCompare(right.title, "zh"),
  );
}
