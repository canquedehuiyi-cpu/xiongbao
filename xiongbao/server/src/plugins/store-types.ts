import type { ApprovalGate } from "../approvals/types";
import type { AuditInitiator, AuditStore } from "../audit";
import type { ActionPolicy } from "../computer/policy";
import type { CredentialSecretReader, CredentialStore } from "../credentials";
import type { Database } from "../db/client";
import type {
  AppAccessRequestKind,
  AppAccessRequestStatus,
} from "../db/schema/app-access-requests";
import type { OutboundLookup, OutboundPolicy } from "../net/outbound-guard";
import type { CheckPrivateShare } from "../proactive/private-share";
import type { BrokerProvider } from "./access";
import type { SharedAudienceCheck } from "./app-access-store";
import type { ComposioBroker, Decides } from "./broker";
import type { CatalogueEntry, CredentialPlacement } from "./catalogue";
import type { EntraOnBehalf } from "./entra-access";
import { McpServerError } from "./mcp";
import type { SharedUseGate } from "./shared-use-store";
import type { VendorNameOf } from "./single-user-identity";

/**
 * Plugins: what this deployment has added, which Bots may use it, and the one path a call takes.
 *
 * The grant and the policy are two different questions and both are asked on every call. The grant
 * answers "is this Bot allowed this tool at all", which an operator decides on the Plugins page. The
 * policy answers "is this particular call permitted right now", which is written as a rule and can
 * say things a grant cannot: not on this host, not this argument, not a write. Collapsing them would
 * mean an operator who granted a Bot a server had also, invisibly, waived every rule about it.
 */

/**
 * What a grant is a grant OF.
 *
 * `bot` is one Bot's permission to hand work to another, and it lives here rather than in a table of
 * its own on purpose: an administrator already understands "this Bot may use that", a deployment's policy
 * layer already applies to grants, and reachability between Bots is the same kind of decision as
 * reachability to a vendor's tools. A second table would be a second thing to reason about and a
 * second thing for a deployment that customises it to reimplement.
 */
export type PluginKind = "mcp" | "skill" | "bot";

export type ToolRecord = {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** `<serverId>/<name>`. What a grant names and what the model's tool name is derived from. */
  ref: string;
  effect: "read" | "write";
  /**
   * Whether the vendor warns that this action destroys something.
   *
   * Beside {@link ToolRecord.effect} rather than folded into it: the rule engine judges reads and
   * writes and gains nothing from a third value, while a person deciding whether to switch an action
   * on is asking a different question. Recorded from the vendor's own labels, so false is an absence
   * of a claim rather than a claim of safety.
   */
  destructive: boolean;
  /**
   * 无人值守的 check-in 能不能把它当读来调用：厂商记录为读，或目录 `readTools` 审查过，见
   * {@link checkInRead}。`effect` 是聊天的判定，可能是 {@link classifyTool} 推断出来的读，所以
   * check-in 的读集合（`proactive/restriction.ts`）看的是这个字段，不是 `effect`。
   */
  checkInRead: boolean;
  grantedTo: string[];
};

/**
 * A grant naming a tool this server does not currently advertise.
 *
 * Held and not offered. `listForAgent` reads the grant against the tool list, so nothing reaches a
 * model — but that is a property of what the vendor is advertising today rather than of the grant, and
 * it changes the moment the vendor advertises the name again. Google's Drive entry says so in its own
 * comment: the REST transport is one line from being swapped back to MCP, and "tool names match
 * Google's MCP server exactly, so grants survive the swap in either direction".
 *
 * So it is reported rather than pruned. A grant is the record of a decision somebody made, and the
 * refresh that would have deleted it is not a safe place to decide from: the tool list is replaced by
 * a `delete` and then an `insert`, and a vendor answering with an empty list is a success, so one bad
 * answer would revoke every grant on that server and stamp the refresh as healthy.
 */
export type WithdrawnGrant = {
  /** `<serverId>/<toolName>`, exactly as the grant is stored. */
  ref: string;
  /** The tool half, for a screen that already has the server. */
  name: string;
  grantedTo: string[];
};

export type ServerRecord = {
  id: string;
  /** 目录条目的键；不是目录条目的行为 null。授予、上架、市场叫这个应用就用 `catalogueKey ?? id`。 */
  catalogueKey: string | null;
  /**
   * 这一行是不是看的人自己添加的（本人印记，规格 §5.1）：他是主人，令牌、登录方式、刷新、删除都归他。其余是
   * 站点预置（`team` 印记），只有管理员能改。服务器判断，页面照它画「我的应用」和「站点预置」两节。
   */
  mine: boolean;
  /**
   * 站点预置调用时会不会用站点的账号（共用账号的应用，或这一行存了令牌，{@link reachesSiteAccount} 的同一个
   * 判断，按预置本身读）。是的时候成员装不上，可以另加自己的一份（用户 2026-12-04 定）。本人行恒为 false。
   */
  siteAccount: boolean;
  title: string;
  logo: string | null;
  vendor: string;
  url: string;
  summary: string;
  docsUrl: string;
  /** `first-party` or `custom`. Shown wherever the server is, never inferred by a reader. */
  provenance: string;
  hasCredential: boolean;
  toolsRefreshedAt: string | null;
  lastError: string | null;
  addedBy: string | null;
  /**
   * Whether the catalogue entry registers its own OAuth client (RFC 7591) rather than waiting on
   * an administrator to paste one in. So the admin screen can hide the paste-a-client form where
   * there is nothing for it to collect.
   */
  dynamicClient: boolean;
  /**
   * How this server's authorization config was created, for the brokered rows that have one.
   *
   * WHAT WAS WRITTEN DOWN WHEN SOMEBODY ENABLED THE APP, NOT WHAT THE CATALOGUE PUBLISHES TODAY.
   * The catalogue is the vendor's, and an app it starts advertising under a different scheme has
   * not moved the config this deployment already created — so a reader deciding what a live
   * connection does must read this and not a fresh listing. The `authScheme` column carries the
   * same fact and the same warning about which vocabulary it holds: the vendor's own scheme
   * literals (`OAUTH2`, `DCR_OAUTH`, `API_KEY`, `NO_AUTH`, and the rest), never a
   * {@link BrokerConnection} kind.
   *
   * Null is not an older brokered row. It is a row that is not brokered at all.
   */
  authScheme: string | null;
  /**
   * Whether only an administrator may connect this app (`sharedOnly`, for a
   * deployment with no shared accounts). True for an app connected on this deployment's own OAuth client,
   * a server-to-server grant: what a person would type is a store subdomain and the credential is
   * the deployment's, so a person's account would be the organization's access under their name.
   * Read off the recorded scheme by `adminConnectOnly`, so a screen decides what to offer from this
   * and never from the app's name. The connect route and the store refuse whatever a screen draws.
   */
  adminConnectOnly: boolean;
  /**
   * The Entra scope a server added by URL is reached with as the signed-in person, or null where it
   * is reached on the deployment's own credential. See `mcpServers.entraScope`.
   */
  entraScope?: string | null;
  /**
   * `sharedOnly`：这个应用只能作为共享的团队账号连接（部署自己的 S2S 客户端）。与
   * `adminConnectOnly` 同一个判断；在 Personal 模式下仍允许管理员以自己的名义连接（既有行为），切到
   * Shared 后由团队账号承担（X1）。可选，只在 broker 行上出现。
   */
  sharedOnly?: boolean;
  /** broker 应用的账号模式（X1）：`personal` 或 `shared`；非 broker 行没有。 */
  accountMode?: string | null;
  /**
   * Shared 应用的团队账号：是否已连接、何时、由谁、是否经过检查。vendor 处的身份不在这里，不发给浏览器。
   */
  sharedAccount?: {
    connected: boolean;
    connectedAt: string | null;
    connectedBy: string | null;
    verified: boolean;
  } | null;
  /**
   * Shared 应用的团队账号是否已连接（`sharedVendorConnected`）。应用不是 Shared 时恒为 false：
   * Personal 应用的调用从不进团队账号，说它「已连接」只会让页面讲一件对调用毫无影响的事。和
   * `sharedAccount.connected` 是同一个事实，两种读法都留着。
   *
   * 这一个和下面三个在类型上都是可选的，为的是已有测试里手写的 `ServerRecord` 字面量不用改；
   * `listServers` 实际每一行都给。
   */
  sharedVendorConnected?: boolean;
  /**
   * 上一次存下清单时因为名字不能交给模型而略过的动作，照厂商的拼法（`skippedTools`，
   * `mcp_servers.skipped_tools`）。是提醒，不是失败；没有略过时是空数组。
   */
  skippedTools?: string[];
  /**
   * 谁可以把这个应用给员工，现在生效的（`ownerGrants`）：员工的主人（`any`）或只有管理员
   * （`admin`），没有人选过时是按账号的默认值。和 `GET /servers/:id/owner-grants` 同一个算法。
   */
  ownerGrants?: "any" | "admin";
  /**
   * 管理员明确选的那个值，没有管理员选过为 null（`ownerGrantsChosen`）。
   *
   * `mcp_servers.owner_grants` 里的 `admin` 有三个来源：管理员的 PUT、升级时的回填（迁移 0197 把已有应用
   * 都写成 `admin`）、切换账号模式（每次切换都写回 `admin`）。只有管理员的 PUT 在
   * `owner_grants_chosen_at` 上留下记号（迁移 0198），所以有记号的 `admin` 才报成选过；回填的、切换写回的
   * 报 null，把它们报成「管理员选过」对每一个升级前就有的应用都是假话。`any` 只有管理员的 PUT 能写，有
   * 没有记号都是选过（0198 之前放开的应用没有记号）。生效的值照样在 `ownerGrants` 里。
   *
   * `GET /servers/:id/owner-grants` 的 `chosen` 仍是 `owner_grants` 列的原值，所以回填的、切换写回的
   * `admin` 在那里是 `admin`、在这里是 null。
   */
  ownerGrantsChosen?: "any" | "admin" | null;
  tools: ToolRecord[];
  /**
   * Grants on tools this server no longer advertises.
   *
   * Empty for a healthy connector. Non-empty is the discrepancy an administrator should be reading
   * about, which is why it is here rather than inferred by a screen comparing two lists.
   */
  withdrawn: WithdrawnGrant[];
};

/**
 * A server row as the surfaces that only need to know where it is see it.
 *
 * Four columns of {@link ServerRecord} and none of what hangs off it, because the callers this is
 * for ask one question: which vendor is this row addressed at. The title travels with the url
 * because their refusals name it — "You already have an account connected to Linear" is the app's
 * name, which is the only one of the two a person has ever seen on a screen.
 */
export type ServerAddress = {
  id: string;
  /**
   * The catalogue entry this row instantiates, or null for a row that is its own thing (a URL an
   * administrator typed, a brokered app). Since G01-E a curated row's id is `team:<key>`, which no
   * catalogue entry is spelled as, so a reader resolving the entry reads `catalogueKey ?? id` — the
   * same rule as {@link serverKeyOfToolRow} — and never the address it was called with.
   */
  catalogueKey: string | null;
  title: string;
  url: string;
  /**
   * How this row's authorization config was created, for the brokered rows that have one.
   *
   * THE RECORDED SCHEME, NEVER A FRESH CATALOGUE READ. An app's config was created as one
   * particular scheme and every connection standing against that config depends on it, so the
   * connect path has to open the flow this column names rather than the one the catalogue
   * publishes for the app today. Re-derived from a listing instead, a vendor that starts
   * advertising a new scheme would silently move live connections onto a different flow — minting
   * a consent link against a config that holds keys, or asking for a key where a consent screen is
   * waiting.
   *
   * The same vocabulary the column holds, which the schema comment spells out: the vendor's own
   * scheme literals, never a {@link BrokerConnection} kind. Null is not an older brokered row; it
   * is a row that is not brokered.
   */
  authScheme: string | null;
};

export type SkillRecord = {
  id: string;
  slug: string;
  /** Whose it is. Null means the deployment's, written by an administrator or shipped. */
  ownerUserId: string | null;
  title: string;
  summary: string;
  instructions: string;
  origin: string;
  installedBy: string | null;
  /**
   * How completely the package this skill came from ports: `full | degraded | blocked`（移植方案
   * R3）. Null is a skill nobody audited — a person's own row here — and the page reads null as
   * "not graded" rather than guessing `full`. Optional because listSkills always carries it, but
   * a row predating the grade (or a fixture written before it) does not.
   */
  runnable?: string | null;
  /**
   * Why the grade is not `full`: the audit rule id and the reviewer-facing citation（R18 ——
   * 「每一条点进去都能看到缺什么」）. Null on a `full` row or a skill nobody audited; a
   * badged-but-unexplained row (grade below full, no reason) is a bug, not a state.
   */
  blockedReason?: string | null;
  blockedReasonRef?: string | null;
  grantedTo: string[];
  /**
   * The tools this skill says it needs, as `<serverId>/<toolName>` refs.
   *
   * A declaration, not a grant: what a Bot may call is `grantedTo` on the tool side and nothing here.
   * See the comment on `skillTools` in the schema for why that separation is load-bearing.
   */
  tools: string[];
};

/**
 * One expert team this person was given, for the 资源 page's team block（移植方案 P4-4b）.
 *
 * A team materializes as a `channels` row stamped `kind: "team"` by the package sync — its own
 * per-person copy carries the name and description the package declared, and its members ride
 * `channel_agents`. Only rows the package wrote are listed, so a conversation the person started
 * never dresses up as a team.
 */
export type PersonTeamRecord = {
  id: string;
  name: string;
  description: string;
  /** The 员工 who answer here, in the order the sync wrote them: the lead is first. */
  agentIds: string[];
};

/**
 * Who is asking, for the surfaces where the answer depends on it.
 *
 * An administrator sees and governs the whole deployment. Everybody else sees the deployment's
 * skills and their own, and may act only on their own.
 */
export type SkillActor = { id: string; isAdmin: boolean };

/** What one Bot holds. Everything the runtime needs to offer it, and nothing it does not. */
export type GrantedPlugins = {
  tools: {
    ref: string;
    /** The name the model is offered, which is the ref with the separator a tool name allows. */
    toolName: string;
    description: string;
    inputSchema: Record<string, unknown>;
    /** 应用把它标为破坏性（`mcp_tools.destructive`）；提供给模型时描述里会写明。 */
    destructive: boolean;
    /**
     * It only reads, by the rule a call to it is gated with (`classifyTool`). Absent reads as a
     * write, so a store that does not say never has an action offered as a read.
     */
    read?: boolean;
  }[];
  skills: {
    slug: string;
    title: string;
    summary: string;
    instructions: string;
    /**
     * 移植时审出来的档位：`full` 能照正文干，`degraded` 缺随包的附件，`blocked` 缺运行环境或授权。
     * 手写技能没有档位（null），没有档位不等于不能用。卡片上画的那枚徽章就是这一行。
     */
    runnable?: string | null;
    /** 规则名，如 `shell-command-prose`；`blockedReasonRef` 才是能给人读的那句。 */
    blockedReason?: string | null;
    blockedReasonRef?: string | null;
    /**
     * What this skill says it needs, as refs. Never a superset of `tools` above in effect: selection
     * intersects the two, because a skill naming a tool the Bot lacks must load nothing rather than
     * make it callable.
     */
    tools: string[];
  }[];
};

export type PluginDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * What one check of somebody's brokered account spent, and what came of it.
 *
 * FOUR OUTCOMES AND NOT A PAIR OF NULLABLE FIELDS, because the fourth one is what the pair could
 * not say and its absence was destructive. `verified: false` used to cover both "the app published
 * nothing safe to try" and "it ran and the vendor refused the key", which is why the action's name
 * travels beside the verdict at all — and a THIRD thing was quietly landing in the second of those:
 * a vendor nobody could reach. `callTool` never throws, so a Composio outage, a socket that closed
 * and a package that cannot parse an answer all arrived as `isError: true` and were read as the
 * vendor rejecting the key. See {@link ActionAnswer} in `./composio` for the reading that settles
 * it, and {@link composioConnections.probeAction} for what each of these may be written down as.
 *
 * `probe` IS THE ACTION A CHECK CAN BE SHOWN TO HAVE SPENT, and it is null on both outcomes where
 * nothing can be shown — which is the whole structural point of this shape rather than a nicety.
 * That field is what the writer records in `probe_action`, and a name beside `verified: false` is
 * the accusation "it ran and the vendor refused your key". An unreachable vendor therefore has no
 * name to give the writer, and cannot make that claim even by mistake; what was attempted is
 * carried separately, for the trail and for the sentence somebody reads.
 */
export type BrokeredProbe =
  /** The app published nothing safe to call, or no row for it is left. Nothing was tried. */
  | { outcome: "nothing"; probe: null }
  /** It ran in this person's account and the vendor took the key. */
  | { outcome: "answered"; probe: string }
  /**
   * It ran in this person's account and the app answered with a failure. `sentence` is Composio's
   * own account of it.
   *
   * AND THAT IS THE WHOLE OF WHAT IT PROVES, WHICH IS WHY IT IS NOT CALLED `refused`. It was, and
   * every reader took the name at its word: the connect path DELETED the account it had made
   * seconds earlier and told the person what they entered did not work, and the re-check path
   * wrote the named-probe-beside-`verified: false` pair, which the settings page draws as "your
   * key was checked and rejected".
   *
   * NOTHING IN THE ENVELOPE SUPPORTS EITHER CLAIM. What arrives is Composio's
   * `{ data, error, successful }` — no HTTP status, no error code, nothing structured about the
   * credential — so a rate limit, a scope the key legitimately lacks for this one action, and a
   * 404 for a resource the read action happens to name are all indistinguishable here from a key
   * the vendor rejected. A person pasting a VALID key into an app that is rate-limiting had their
   * brand-new working connection revoked with a message blaming them, and that is not recoverable
   * by pressing anything: the key has to be fetched and typed again.
   *
   * SO THE TWO DESTRUCTIVE READINGS ARE GONE AND THE NAME NO LONGER INVITES THEM. The account
   * stands, the row records the check as failed with the action it was spent on, and the sentence
   * the person is shown is the app's own words rather than a verdict about their credential. If
   * Composio ever publishes a status or an error code on this envelope, telling the two apart is
   * a fifth outcome and the roster below is what will make somebody decide it everywhere.
   */
  | { outcome: "complained"; probe: string; sentence: string }
  /**
   * The vendor was not reached, or answered something nothing here can read, so NOTHING WAS
   * LEARNED — about the key, and about whether the action ran at all. `attempted` is what would
   * have been spent, which is a fact about this deployment's intent rather than about the account.
   */
  | {
      outcome: "unreachable";
      probe: null;
      attempted: string;
      sentence: string;
    };

/**
 * The four outcomes as a ROSTER, which is what anything enumerating them is checked against.
 *
 * A union is a thing a fifth member can be added to in one line with nothing anywhere failing:
 * every reader of this vocabulary asks `probed.outcome === "complained"` or `=== "unreachable"`, and a
 * chain of equality tests has no opinion about the answer it was not written for. `unreachable` is
 * itself the proof — it was added in round two and the screen that draws these outcomes went on
 * rendering it with the sentence written for a different case. See {@link Decides}.
 *
 * PINNED TO THE UNION IN BOTH DIRECTIONS. `satisfies` holds this list inside the union, so a name
 * misspelled here fails; {@link _ProbeRosterNamesTheWholeUnion} holds the union inside this list, so
 * a member added to the union and not to this roster fails. Neither direction is worth having on its
 * own: the pair is what makes the roster a restatement that cannot drift.
 *
 * SO A FIFTH OUTCOME COSTS TWO STEPS AND CANNOT SKIP EITHER. Adding it to the union fails `tsc`
 * here and at every consumer's `Decides<…>` roster; adding it here to satisfy that then fails the
 * table in `tests/composio-connection-kinds.test.ts`, which reads its rows off this list and has no
 * cell for the new name. The compiler settles what must decide and the table settles what it does.
 */
export const BROKERED_PROBE_OUTCOMES = [
  "nothing",
  "answered",
  "complained",
  "unreachable",
] as const satisfies readonly BrokeredProbe["outcome"][];

/** The other direction of {@link BROKERED_PROBE_OUTCOMES}' pin. Type-only; erased entirely. */
type _ProbeRosterNamesTheWholeUnion = Decides<
  BrokeredProbe["outcome"],
  Record<(typeof BROKERED_PROBE_OUTCOMES)[number], string>
>;

/**
 * THE FOUR STATES A CONNECTION ROW MAY BE LEFT IN, named so the pair can be enumerated.
 *
 * `verified` and `probe_action` are one fact recorded in two columns, and
 * {@link composioConnections.probeAction} enumerates the four readings of that pair in prose. Prose
 * is what the client then modelled as three — the outage and the never-checked case share the
 * mildest pair, and the screen drew one of them with the other's sentence. This is the same four
 * with names, so a consumer that has to decide on them can be held to naming all four.
 *
 * NOT A COLUMN, NEVER WRITTEN ANYWHERE, AND NOT EXPORTED. The row carries the pair; this is the
 * reading of it, and its one job is to be the value type {@link _ProbeOutcomeLeaves} is checked
 * against.
 *
 *   `unchecked` — null probe, not verified. Nothing was tried, so nothing is known about the key.
 *   `consented` — null probe, verified. A consent connection; the vendor's own yes is the evidence.
 *   `checked`   — a named probe, verified. It ran in this account and the vendor took the key.
 *   `failed`    — a named probe, not verified. It ran and the app answered with a failure, and the
 *                 account still stands. The one state an operator has to act on.
 *
 * `failed` RATHER THAN `refuted`, AND THE RENAME IS THE FIX RATHER THAN A TIDY-UP. It was
 * `refuted` — "the vendor refused the key", described in this file as "the accusation" — and
 * nothing that writes this pair can establish that. See {@link BrokeredProbe}'s `complained`
 * member: the envelope the verdict is read out of carries no status and no error code, so the
 * pair says a check was spent and did not come back clean, and it stops there. Everything that
 * renders it says the same, in the app's own words.
 */
type RecordedCheck = "unchecked" | "consented" | "checked" | "failed";

/**
 * WHICH OF THE FOUR A PROBE OUTCOME MAY EVER LEAVE BEHIND, the seam the two vocabularies meet at.
 *
 * Type-only and erased. It is a statement about {@link BrokeredProbe} rather than about any one
 * writer, and it is here because `failed` is the state the whole shape of that type exists to
 * withhold: an outcome carrying no probe name has no name to record, so it cannot reach that pair
 * even by mistake. A fifth outcome has to say which of the four it may leave behind before anything
 * compiles, which is precisely the question that went unasked when `unreachable` was added.
 *
 * THE ANSWERS ARE NARROWED TO {@link RecordedCheck} rather than left as free text, which is what
 * makes this a contract and not a comment: a state invented here that the schema's four do not
 * include fails, and so does one of the four renamed on one side of the seam only.
 */
type _ProbeOutcomeLeaves = Decides<
  BrokeredProbe["outcome"],
  {
    nothing: "untouched";
    answered: "checked";
    complained: "failed";
    unreachable: "untouched";
  },
  RecordedCheck | "untouched"
>;

export class PluginRefusedError extends Error {
  constructor(
    message: string,
    readonly rule: string | null,
  ) {
    super(message);
    this.name = "PluginRefusedError";
  }
}

export class CatalogueEntryUnknownError extends Error {
  constructor(key: string) {
    super(`${key} is not a server this deployment will connect to.`);
    this.name = "CatalogueEntryUnknownError";
  }
}

/**
 * The deployment's stored OAuth client could not be read: the vault read or the decryption failed.
 *
 * Distinct from "there is none" (missing, revoked, or not a client), because only that may be
 * answered by registering a new one. The client is one row every replica shares, so a replica that
 * cannot decrypt it and registers around it replaces the client for every replica that still can.
 *
 * Carries nothing of the fault it stands for, never its message or cause: a vault or parser message
 * can quote the stored client.
 */
export class OAuthClientReadError extends Error {
  constructor() {
    super("The stored OAuth client could not be read.");
    this.name = "OAuthClientReadError";
  }
}

/** A URL an administrator offered that this deployment will not point itself at. */
export class CustomServerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomServerRefusedError";
  }
}

/**
 * {@link CustomServerRefusedError} for the one refusal that is about WHO asked rather than what was
 * sent: the caller is not an administrator holding the capability. Its own class so a route can
 * answer it 403 by asking the class, not by reading a message (review M-2). Still a
 * {@link CustomServerRefusedError}, so every reader of that class reads it as before.
 */
export class ServerWriteRefusedError extends CustomServerRefusedError {
  constructor(message: string) {
    super(message);
    this.name = "ServerWriteRefusedError";
  }
}

/**
 * 应用加到哪里：`preset` 是站点预置（团队行，只有带能力的管理员写），`own` 是调用人自己的（本人印记的行）。
 * 不说时，管理员和个人版是 `preset`，其他人是 `own`。
 */
export type ServerTarget = "own" | "preset";

/**
 * 目录条目已经是站点预置，调用人又要加一份自己的（规格 §5.2）。授予按目录键记，两份并存时，员工的授予会
 * 悄悄从预置转到本人那份，所以拒绝，让人直接把预置装给员工。
 */
export class PresetExistsError extends CustomServerRefusedError {
  constructor() {
    super("站点已经提供了这个应用，直接装给员工就行。");
    this.name = "PresetExistsError";
  }
}

/**
 * 调用人读不到这个应用：不存在，或者是别人的。两种一律这一句（规格 §5.3），不让人借写接口试出别人有哪些应用。
 */
export class ServerNotFoundError extends Error {
  constructor() {
    super("找不到这个应用。");
    this.name = "ServerNotFoundError";
  }
}

/**
 * A state this deployment's own code says cannot exist, found existing.
 *
 * CRITERION. Nothing here is a vendor's doing, a credential's doing or anything a person asking can
 * act on, so no path may record one of these as though a vendor had misbehaved.
 *
 * REASON. `refreshTools` wrapped the listing, the replace and both audit writes in one `catch` that
 * copied every message into `lastError` and answered `{ tools: 0 }`. A plain `Error` is what the
 * narrowing throws in {@link createPluginStore}'s `connectionTokenFor` raise, so a row that resolved
 * to a brokered credential with no app in its url — or to a per-person credential with no
 * `user-oauth` entry — came out on the Plugins page as a sentence about the vendor, next to a
 * refresh that looked like it had merely failed. An operator reading that is sent to somebody else's
 * status page over a contradiction in our own tables.
 *
 * A class rather than a message, because telling these apart by prose is telling them apart by a
 * substring that a reword would silently change. Distinct from {@link PluginRefusedError}, which is
 * a refusal somebody CAN act on and which does belong in `lastError` — an administrator who has not
 * connected their account is the honest reason a listing did not happen.
 */
export class PluginInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginInvariantError";
  }
}

/**
 * A schema this deployment cannot turn into a row, whatever the column would have said.
 *
 * Its own class so the one place that raises it and the one place that contains it are joined by
 * something other than a substring: {@link storableSchema} is the only thrower, and the `try`
 * around the call that turns a listing into rows is the only catcher. Nothing branches on the class
 * — it is recorded the way anything else a vendor's answer could not be made into would be — but
 * naming it keeps a later reader from mistaking it for a fault of this deployment's own.
 */
export class SchemaUnstorableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaUnstorableError";
  }
}

/**
 * 当前这一版对 vendor 清单的读法，每次存下应用工具的刷新都写到这台应用的行上
 * （`mcpServers.listingRevision`）。同一份清单记下的东西变了就加一，下次启动时，配置了 Composio
 * 的部署会把每个 broker 应用重新列一次。
 *
 * 1：Composio 什么标签都没给的动作记为 `unclassified`，不再是普通写操作（迁移 0146）。
 */
export const LISTING_REVISION = 1;

/**
 * 升级后重新列 broker 应用时，退避到最长一档之后，同一个应用、同一个版本最多再连续失败几次就放弃
 * （本进程内）。
 */
export const RELIST_ATTEMPTS = 3;

/**
 * The vendor's `error` code, when a token endpoint refuses an exchange.
 *
 * {@link INVALID_CLIENT} is the one code this module ACTS on rather than reports, so it has to
 * survive as a value. It used to travel inside the sentence, which meant the recovery in
 * {@link createPluginStore}'s `refuseAndReplaceEvictedClient` hung on a substring of prose written for a
 * person to read: rewording the sentence — translating it, dropping the parenthesis — would have
 * turned self-registration off with every test still green. A field cannot be reworded by accident.
 */
/** 成员连接时遇到 vendor 逐出 OAuth client（`invalid_client`），写进 `lastError` 的那句说明。 */
export const EVICTED_CLIENT_NOTE =
  "应用的 OAuth 客户端已失效，需要管理员在应用页面点击「刷新工具」或重新连接。";

export class TokenRefusedError extends McpServerError {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message, false, true);
    this.name = "TokenRefusedError";
  }
}

/**
 * The vendor saying the CLIENT is the problem, rather than the grant. RFC 6749 §5.2.
 *
 * Told apart from every other refusal because it is the only one a deployment can do anything about
 * on its own: a client it issued to itself, it can issue again.
 */
export const INVALID_CLIENT = "invalid_client";

/**
 * 厂商说「授权本身没了」的那几个码：过期或被撤销，再试多少次都一样，只有这个人重新同意一次能补。
 *
 * `invalid_grant` 是 RFC 6749 §5.2 的说法；百度网盘答的是 `expired_token`。其余的码不在里面：
 * `invalid_client` 是客户端的事（见上），`temporarily_unavailable`、5xx 是厂商一时答不上来，都没有说授权
 * 怎么了，为一次故障让人重新授权是错的。
 */
export const GRANT_GONE: ReadonlySet<string> = new Set([
  "invalid_grant",
  "expired_token",
]);

/**
 * 续期被厂商以 {@link GRANT_GONE} 拒绝、连接已经在这里结束之后，给提问人的那句带「重新连接」卡片的话。
 *
 * 单独一个类，是因为 `callTool` 要认出它：队友经 Team Bot 用的是主人的账号时，卡片上的「重新连接」会把
 * 队友带去连他自己的账号，那里要换成请主人重新连接的话。别的调用方照普通的拒绝处理。
 */
export class GrantEndedError extends PluginRefusedError {
  constructor(
    message: string,
    readonly title: string,
  ) {
    super(message, null);
    this.name = "GrantEndedError";
  }
}

/**
 * A transaction, as the writes in this module hand one to each other.
 *
 * Named because two writes here are one decision — a secret in the vault, and the pointer that says
 * what it is for — and the only way to say that is to run both on the same executor. `select`,
 * `insert` and `update` alone would do for {@link CredentialExecutor}; this needs `execute` too, for
 * the advisory lock that serialises the client path.
 */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 一条申请访问（迁移 0153），连同收件箱和卡片要显示的名字。 */
export type AppAccessRequestRecord = {
  id: string;
  /** 申请人的租户：管理员处理时就在这个帧里改它。 */
  tenantId: string;
  /**
   * `mcp_servers.id`，应用行本身。申请的是一个还没有行的应用时（X2，迁移 0187，列为 NULL）这里是空串：
   * 字段的类型是 既有测试钉住的 `string`；是哪个应用看 `appKey`。
   */
  serverId: string;
  /** 应用的标识：目录键，没有目录键时是行自己的 id。上架和授予的 ref 都按它写。 */
  appKey: string;
  appTitle: string;
  botId: string;
  botName: string | null;
  requesterUserId: string;
  requesterName: string | null;
  requesterEmail: string | null;
  kind: AppAccessRequestKind;
  status: AppAccessRequestStatus;
  note: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  /*
   * `AppAccessRequestRecord` 的字段名（X2）：同一条申请，前端按这些名字读。`agentId` 即 `botId`，
   * `requestedBy` 即 `requesterUserId`，`resolvedAt` / `resolvedBy` 即 `decidedAt` / `decidedBy`（这里记的是
   * 处理人的邮箱，不是用户 id；收件箱照旧显示邮箱）。
   */
  agentId: string;
  requestedBy: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  /**
   * 批准作用在哪（X3，X2 评审 M3）：`team_bot` 是已发布的 Team Bot——授予写在员工身上，批准后每一个能用
   * 这位员工的人都拿到它，不只是申请人；`bot` 是其余的员工。行为不变，只是说清楚。
   */
  appliesTo: "team_bot" | "bot";
  /**
   * 申请人和这位员工的关系：员工的主人（`owner`）、Team Bot 的队友（`teammate`，不是主人、用的是别人发布
   * 的员工），或其余（`other`，例如没有主人的公开员工）。读不到员工资料时按 `other`。
   */
  requesterRole: "owner" | "teammate" | "other";
  /** 给管理员看的中文提示；`appliesTo` 为 `team_bot` 时说明批准对整个 Team Bot 生效，其余为 null。 */
  scopeNote: string | null;
};

/**
 * The two things an actor field says when the actor is not a person, and they are not the same
 * thing.
 *
 * CRITERION. A field whose purpose is to name who did something must never be written as the empty
 * string. An absent field reads as absent; `""` reads as a value, so a reader grouping the trail by
 * actor gets a person called nothing, and every count of "acts by X" is quietly wrong about them.
 *
 * `deployment` is a positive answer: nobody was asking because the deployment itself acted — a
 * shared credential, a public endpoint, a refresh it ran on its own behalf immediately after an app
 * was added. `unattributed` is the opposite, and the distinction is the whole point of having two:
 * something happened that SHOULD have had a person behind it and this deployment could not say who.
 * `identifyActor` answers `{ id: "" }` for exactly that, and the run is then refused — which is
 * precisely the moment the trail is worth reading, so it must not be the moment it goes blank.
 *
 * Neither is an address, so neither can collide with a user id: every actor written here otherwise
 * is `users.id` or the email a session resolved to.
 *
 * NOT THE SAME AXIS AS `initiator_kind`, and a row carrying both is not contradicting itself.
 * `initiator_kind` answers what set a run in motion; this field answers whose account it reached
 * and who can be named for it. So `initiator_kind: "person"` beside `actor: "unattributed"` reads
 * correctly as a person-initiated request whose person this deployment could not identify. That is
 * the honest reading, and it is the reason this is NOT recorded as `deployment`: that would assert
 * the call went out on the deployment's own credential, and it did not go out at all.
 *
 * `DEPLOYMENT_INITIATOR`'s own doc claims the case of "refusing a caller it could not identify",
 * which overlaps this one and would answer it the other way. Nothing sends it there — the tool path
 * defaults its initiator to person and `identifyActor` returns an empty id rather than a deployment
 * — so the overlap is in the prose, not in the behaviour. It is left alone deliberately rather than
 * resolved by widening either vocabulary unilaterally; whoever owns that constant should narrow its
 * sentence, or a third initiator kind should exist, and neither is this branch's call to make.
 */
export const DEPLOYMENT_ACTOR = "deployment";
export const UNATTRIBUTED_ACTOR = "unattributed";

/*
 * How an app's tool call is put to the boundary, live and in replay.
 *
 * M5: 没有单独的 `plugin-store/call-policy.ts`，所以放在这里。
 *
 * One place for both because they must agree. `callTool` builds this context to decide a call; the
 * boundaries backtest (`computer/policy-dry-run.ts`) rebuilds it from the call's audit row to say what
 * a candidate rule would have decided instead. A field built one way here and another way there makes
 * the backtest report a rule as reaching calls it would not reach, or as harmless when it is not, and
 * a person reading the preview has no way to tell.
 */

/** The facts about one call that the boundary judges, and that the call's audit row keeps. */
export type AppCallFacts = {
  /** `<server>/<tool>`, as the Bot named it. */
  ref: string;
  botId: string;
  /** Whose authority the call runs on. Empty when nobody could be attributed. */
  actorId: string;
  effect: "read" | "write";
  initiator?: AuditInitiator;
};

/** The rows `callTool` writes once the boundary has decided a call. */
export const APP_CALL_EVENT_TYPES = [
  "mcp.call_succeeded",
  "mcp.call_failed",
  "mcp.call_rejected",
] as const;

/** One call as its audit row records it: the facts it was judged on, and what the boundary decided. */
export type RecordedAppCall = AppCallFacts & {
  /** The boundary's own verdict, which is not always what happened: see `callTool`. */
  allowed: boolean;
  /** Shared by every row one call writes. Absent on rows written before it was. */
  attempt?: string;
  /**
   * Whether this is the row the decision is recorded on, rather than a later row about the same call.
   *
   * A call the boundary refuses in trial mode writes two rows: the refusal, and then whatever became
   * of the call it let through. Both carry the refused decision. Only the refusal is the decision.
   */
  decisionRow: boolean;
};

/**
 * The deployment's OAuth client for one vendor, as it is held in the vault.
 *
 * Both halves live in the encrypted value rather than the id sitting in `metadata` and the secret
 * here. One read gets a usable client, which keeps {@link CredentialSecretReader} the only vault
 * interface this module needs. The id is also copied into `metadata` for the credentials page to
 * show — a deliberate duplication of something that is not a secret, so that a screen listing what
 * the deployment holds does not have to decrypt anything to name it.
 */
export type OAuthClient = { clientId: string; clientSecret: string };

/**
 * The client and when the vault row holding it was written.
 *
 * The date is not about the client: it is how long ago this deployment last introduced itself, which
 * is the one thing that distinguishes a client the vendor has evicted from one a re-registration
 * minted moments ago. Null only for a row that has since disappeared, which the read refuses first.
 */
export type StoredClient = { client: OAuthClient; registeredAt: Date | null };

/**
 * How long a freshly stored OAuth client is left alone after `invalid_client`.
 *
 * Re-registering once per refusal is right for one call and wrong for a deployment: a vendor that is
 * simply down answers every exchange `invalid_client`, and every tool call anywhere then mints a
 * client of its own, because each of them is the first refusal IT has seen. A client younger than
 * this was already the product of a re-registration, so registering again inside the window is
 * amplification rather than recovery — the honest answer is the vendor's refusal, unedited.
 */
export const CLIENT_REREGISTRATION_BACKOFF_MS = 5 * 60_000;

/**
 * The names that read as "tell me who this key belongs to".
 *
 * A PREFERENCE AND NOT THE RULE. What makes an action safe to probe with is decided by
 * {@link createPluginStore}'s `probeActionFor` on the vendor's own labels; this is only which of the
 * safe ones to reach for first. An identity call is the cheapest request an app has and the one
 * whose failure most clearly means "this key is wrong" rather than "that record does not exist" —
 * but sampling fifteen key-based apps in the live catalogue, only four publish one, so a chooser
 * that INSISTED on this shape would refuse to probe most of the apps this deployment offers.
 *
 * Anchored at the end, because these are suffixes of a prefixed action name — `STRIPE_GET_ME`,
 * `LINEAR_GET_ME` — and an unanchored match would take `SLACK_PROFILE_SET` for an identity read.
 *
 * 商店类应用的身份就是商店本身（`SHOPIFY_GET_SHOP_DETAILS`）：探测它不需要额外权限范围。否则按字母
 * 顺序会挑到 `SHOPIFY_COUNT_BLOGS`，它要 `read_content`，只授了订单和商品范围的商店会被误判为密钥无效。
 */
export const IDENTITY_ACTION =
  /(_GET_ME|_PROFILE|_CURRENT_USER|_USER_INFO|_WHOAMI|_GET_SHOP_DETAILS)$/;

/**
 * The server half of every ref XiongBao's own memory tools carry (`memory/recall_personal_memory`,
 * see `memory/tools.ts`). No server may be added under it: see `addCustomServer`.
 */
export const MEMORY_TOOLS_SERVER = "memory";

/** What a vendor's token endpoint gave back for a refresh token. */
export type AccessToken = {
  accessToken: string;
  expiresInSeconds?: number;
  /**
   * The refresh token to present next time, from a vendor that rotates.
   *
   * Absent from Google's replies and present in every one of Notion's. When it is here it is the
   * only one that still works — the token just spent is dead at the vendor — so it has to be
   * persisted before the access token beside it is used for anything.
   */
  refreshToken?: string;
};

/**
 * `refreshTools` 的内部选项，只有 store 自己传，路由不传。
 *
 * - `exactRow`：`serverId` 就是准确的行 id，不经过「id 或 catalogue_key、team 行优先」的查找
 *   （批量刷新用，见 `serverRowById`）。
 * - `reRegister: false`：遇到 vendor 逐出 client 也不重新注册（见 `connectionTokenFor`）。
 * - `writeAs`：列完清单之后的读写（工具行、服务器行、审计）放在哪个帧里跑；不给就是调用方的帧。
 *   给了它，写权限检查也在那个帧里做，列清单仍在调用方的帧里。
 */
export type RefreshOptions = {
  exactRow?: boolean;
  reRegister?: boolean;
  writeAs?: <T>(work: () => Promise<T>) => Promise<T>;
  /**
   * 本人经平台加的应用（`own-` 的 broker 行）这次列动作要不要扣本人一次浏览次数（规格 §5.5）。刷新接口说要；
   * 添加时已经扣过，不再扣；其余内部的刷新（连接回调等）不扣。
   */
  countsAsBrowse?: boolean;
};

export type PluginStoreOptions = {
  approvalGate?: ApprovalGate;
  /**
   * The owner's permission before a connector call sends content to other people.
   * See plugins/share-target.ts and proactive/private-share.ts. Absent asks nothing.
   */
  privateShareCheck?: CheckPrivateShare;
  database: Database;
  auditStore: AuditStore;
  /**
   * The vault, read and write.
   *
   * Writing is here rather than left to the browser posting `/api/admin/credentials` first. An OAuth
   * client belongs to the server registration and a refresh token belongs to a connection, so both
   * are written by the code that owns those acts — otherwise the first of two calls can succeed and
   * the second fail, leaving a secret in the vault that nothing points at and nobody knows to revoke.
   *
   * `revoke` is part of it because a key holds at most one live credential now. `removeServer`
   * retires the server's token, and the two write paths here replace rather than add, so re-adding a
   * server or re-authorizing a connection does not meet its own leftover on
   * `credentials_active_key_idx`.
   */
  credentials: CredentialSecretReader & CredentialStore;
  encryptionKey: string;
  /** Read at call time, never captured, so a policy changed a moment ago applies to this call. */
  policy: () => ActionPolicy;
  /**
   * Speaking MCP to the vendor. Defaults to the real client.
   *
   * Injected so a test can assert what a call was about to go out with. Whose credential is chosen
   * is the security property of this module, and asserting it otherwise needs a vendor to be
   * reachable, which means the property most worth testing would be the one thing never tested.
   */
  callVendor?: (
    connection: {
      url: string;
      token?: string;
      actorId?: string;
      botId?: string;
      outbound?: OutboundPolicy;
      placement?: CredentialPlacement;
      accountId?: string;
    },
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{
    text: string;
    isError: boolean;
    /** 做没做不知道（见 `McpCallResult.outcomeUnknown`）。 */
    outcomeUnknown?: true;
    /** 厂商以「需要授权」拒绝了这个动作（见 `McpCallResult.actionNotAllowed`）。 */
    actionNotAllowed?: true;
  }>;
  /**
   * The resolver the outbound guard asks where a custom server's or a member's own row's name
   * points. Defaults to the system resolver. Injected by tests whose vendor hosts are reserved
   * names that never resolve, so the guarded path reaches their stubbed `fetch` instead of stopping
   * at `unresolved`.
   */
  outboundLookup?: OutboundLookup;
  /**
   * Let custom MCP servers and members' own rows live on a private or loopback address and plain
   * http (a local mock in tests, a developer's own server). Off unless set. `index.ts` passes the
   * server's `modelEndpointsAllowPrivateHosts`, which configuration refuses to turn on in production.
   */
  customServerPrivateHosts?: boolean;
  /**
   * Trading a refresh token for a short-lived access token. Defaults to a real HTTP exchange.
   * `outbound` is present for a row of one person's own: the exchange then goes through the guard.
   */
  exchangeRefreshToken?: (input: {
    tokenUrl: string;
    client: OAuthClient;
    refreshToken: string;
    outbound?: OutboundPolicy;
  }) => Promise<AccessToken>;
  /**
   * RFC 7591 self-registration, for entries whose clientRegistration is dynamic. `outbound` as for
   * {@link exchangeRefreshToken}.
   */
  registerClient?: (input: {
    registrationUrl: string;
    redirectUri: string;
    outbound?: OutboundPolicy;
  }) => Promise<OAuthClient | null>;
  /**
   * Composio the broker, absent on a deployment that has not configured one.
   *
   * OPTIONAL BECAUSE ITS ABSENCE IS A STATE RATHER THAN A MISCONFIGURATION. An unset
   * `COMPOSIO_API_KEY` is the documented default: where it is unset there is nothing to connect,
   * nothing to grant and no brokered tool for a Bot to call, and what is left on screen is one row
   * that goes nowhere under More apps on the admin Plugins page. So the store is constructible
   * without one and every path that needs one says so by raising {@link BrokerUnconfiguredError}.
   * A required field would make every caller that never enables an app — the routes, the tests
   * above — invent a broker to get a store.
   */
  broker?: ComposioBroker;
  /**
   * 活动的连接应用提供商（X5）。不给时是 Composio，与以前完全一样。决定 broker 应用的 id 前缀、url scheme、
   * provenance，以及个人连接行记在哪个提供商名下。
   */
  brokerProvider?: BrokerProvider;
  /**
   * 一个人的账号在厂商那边记在哪个名字下。不给时就是本人的用户 id，与以前完全一样。
   * 单用户安装把它那一个人换成这台安装自己的名字（`./single-user-identity`）：每一次厂商调用以那个名字
   * 发出，本地的行、授予和审计仍在本人的用户 id 下。
   */
  personVendorId?: VendorNameOf;
  /** Where the vendor sends people back; needed to (re)register a dynamic client. */
  redirectUri?: string;
  /**
   * Tokens Entra issues for a person on their behalf, for a server an admin marked as reached as
   * the signed-in person (`auth/entra.ts`). Absent on a deployment with no Microsoft
   * sign-in, where such a server cannot be added and a call to one already stored is refused.
   * Carries the resources the deployment registered for it (`MICROSOFT_OAUTH_OBO_RESOURCES`) and
   * XiongBao's own API, which no scope may name; see `plugins/entra-access.ts`.
   */
  entra?: EntraOnBehalf;
  /**
   * The asker's consent before a call goes out on their own Microsoft sign-in through a Team Bot
   * someone else published (`teamBots.ownSignInConsent`, X6). Asked here, against the row the token
   * is sent for, so a server marked after the Team Bot rule looked at it is still asked about.
   * Throws the consent card; absent, nothing is asked beyond the rule below that a marked server is
   * never reached as anybody but the asker.
   */
  entraConsent?: (input: {
    actorId: string;
    botId: string;
    serverId: string;
  }) => Promise<void>;
  /**
   * 一个职责的触发来源（`manual`、`schedule`、渠道……），给共享账号闸门判断这次运行是否由外部输入驱动
   * （`./shared-use`）。没给时，由职责开始的运行一律按外部输入处理，团队账号不接受——闭合的方向。
   */
  responsibilitySources?: (responsibilityId: string) => Promise<string[]>;
  /**
   * 共享使用闸门（X3，`./shared-use-store`）：员工对这个 Shared 应用的批准是否放这次运行进团队账号。没给时
   * 团队账号对每一次调用都拒绝（X1 评审 C1），闭合的方向。
   */
  sharedUse?: SharedUseGate;
  /**
   * 同一个闸门的只读问法（`SharedAudience.admitsPerson`）：应用卡片与工具说一个 Shared 应用对这个人是否
   * 可用时问它。没给时读作没批准。
   */
  sharedAdmits?: SharedAudienceCheck;
};

/**
 * The refusal for a server write from a frame that may not write the deployment's servers.
 *
 * A server, its tools and its secret are `team` rows (G01-E P10), which row security lets only an
 * administrator holding the capability write; `platform` (an operator path, the deployment's own
 * background work) may too. Asked before anything is written, so nothing is half done: an OAuth
 * client registered at the vendor and then refused by the vault would be a client nobody holds.
 */
export const SERVER_WRITE_REFUSAL =
  "Changing this deployment's apps takes an administrator, from the administrator's own screens.";

/** A team Bot's grant written by somebody who is neither its owner nor a capable administrator. */
export const TEAM_GRANT_REFUSAL =
  "Only this Bot's owner, or an administrator, changes what a shared Bot is granted.";

/**
 * A grant the platform made (stamped `system`: the brand package's, on its catalogue Bots), changed
 * from anywhere but `platform`. Every frame may read it and none but `platform` may write it.
 */
export const PLATFORM_GRANT_REFUSAL =
  "This Bot was given that by the deployment itself, and it is changed only there.";

export type { CatalogueEntry };
