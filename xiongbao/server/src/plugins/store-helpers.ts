import { createHash, randomUUID } from "node:crypto";
import { eq, inArray, or, sql } from "drizzle-orm";
import type { AuditEvent, AuditInitiator } from "../audit";
import { type PolicyContext, policyInitiator } from "../computer/policy";
import { isQueryFailure, withoutStatement } from "../db/query-failure";
import { mcpServers, type mcpTools, skills } from "../db/schema";
import { SYSTEM_TENANT, TEAM_TENANT } from "../db/schema/tenant";
import { createGuardedFetch, type OutboundPolicy } from "../net/outbound-guard";
import { currentTenant } from "../tenant/context";
import { type ServerAccess, ServerUnresolvableError } from "./access";
import type { BrokerConnection, RecordedScheme } from "./broker";
import { type CatalogueEntry, resolveServerUrl } from "./catalogue";
import { type ListedTool, McpServerError } from "./mcp";
import { appAddressRefusal } from "./outbound-refusal";
import {
  type AccessToken,
  APP_CALL_EVENT_TYPES,
  type AppCallFacts,
  DEPLOYMENT_ACTOR,
  type OAuthClient,
  PluginInvariantError,
  type PluginKind,
  type RecordedAppCall,
  SchemaUnstorableError,
  ServerWriteRefusedError,
  TokenRefusedError,
  UNATTRIBUTED_ACTOR,
} from "./store-types";
import type { TransportKind } from "./transport";

/**
 * What an audit row about a grant is a row ABOUT.
 *
 * A mapping rather than a ternary, because a ternary quietly labelled everything that was not an MCP
 * tool a skill. Adding a third kind made that wrong rather than merely terse: a grant letting one Bot
 * address another would have been filed in the trail as a skill, which is the sort of small lie an
 * investigation trips over months later.
 */
export function grantTargetType(kind: PluginKind): string {
  if (kind === "mcp") return "mcp_tool";
  if (kind === "bot") return "agent";
  return "skill";
}

/**
 * 本人行的编号。`mcp_servers.id` 是全局主键，所以随机，不从目录键或人推出来：编号会出现在错误信息、动作引用里，
 * 不能带用户编号或邮箱，也不能撞上 `team:<key>`、`composio-<slug>` 这些别的路径的命名空间。
 * 迁移 0003 的 `connector_stamp_insert` 只放行以 `own-` 开头的本人行。
 */
export function ownRowId(): string {
  return `own-${randomUUID()}`;
}

/**
 * The one character no PostgreSQL `text` or `jsonb` value can hold, whatever the vendor sent.
 *
 * Not a length limit and not an encoding preference: the server rejects the statement outright,
 * mid-transaction, and the rejection arrives as a query error rather than as anything about the
 * value.
 */
const NUL = "\u0000";

/**
 * The same JSON value with every U+0000 gone from it — out of the strings, and out of the keys
 * above them.
 *
 * CRITERION ONE. What is removed is the CHARACTER. A string that merely SPELLS the escape — a
 * backslash and then `u0000`, which is how a JSON Schema excludes control characters and is by far
 * the commonest place those six letters legitimately appear — is handed back untouched.
 *
 * CRITERION TWO. Everything else is rebuilt identical: the same keys, the same nesting, the same
 * scalars.
 *
 * WHAT THIS REPLACED, and why walking the DATA is not a stylistic preference. The strip used to run
 * over the SERIALISED schema — `JSON.stringify(schema).replaceAll("\\u0000", "")` — which is
 * escape-blind by construction. `JSON.stringify` writes a real backslash inside a string value as
 * two of them, so a pattern such as `"[^\u0000-\u001f]"` reached the strip with its backslash
 * doubled and had the TAIL of it eaten, leaving `\-`. That is not a JSON escape, so the
 * `JSON.parse` wrapped around it threw a `SyntaxError` — from a line that sat outside BOTH `try`
 * blocks in `refreshTools`. It left as a bodiless 500 with `lastError` still holding whatever it
 * held before, and on the add path, which refreshes before it answers, it aborted the add AFTER the
 * server row and its audit row had committed.
 *
 * Serialised text cannot tell the byte from the six letters that name it; parsed data can only ever
 * hold one of them. So walking the data is what makes CRITERION ONE expressible at all.
 *
 * A SELF-REFERENTIAL VALUE IS REFUSED rather than quietly truncated, and `ancestors` holds only the
 * chain currently being descended — so one object reached twice side by side is copied twice, which
 * is what a plain JSON document does anyway. Nothing off a wire can be cyclic; a value built inside
 * this process can, and it is a value `jsonb` would refuse in any case. Refused HERE it is a
 * sentence the caller can record; left to the driver it is a statement dump.
 */
function withoutNul(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === "string") return value.replaceAll(NUL, "");
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) {
    throw new SchemaUnstorableError(
      "The schema refers back to itself, so it is not a value JSON can hold.",
    );
  }

  ancestors.add(value);
  const stripped: unknown = Array.isArray(value)
    ? value.map((item) => withoutNul(item, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [
          key.replaceAll(NUL, ""),
          withoutNul(nested, ancestors),
        ]),
      );
  ancestors.delete(value);
  return stripped;
}

/**
 * {@link withoutNul} over a schema, answering in the type the column and the row builder use.
 *
 * The walk rebuilds an object as an object and a list as a list, so what comes back is the shape
 * that went in — which is the same promise the `JSON.parse(JSON.stringify(...))` round trip this
 * replaced made about everything except the escape it could not see. The narrowing says out loud
 * what the parameter type already claims.
 */
function storableSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return withoutNul(schema, new Set()) as Record<string, unknown>;
}

/**
 * What a vendor listed, as rows this database will actually take.
 *
 * CRITERION ONE. No two rows carry the same name, whatever the vendor listed.
 *
 * CRITERION TWO. No string reaching the insert contains U+0000, in a column or inside a schema —
 * and nothing else about what the vendor wrote is altered to achieve it, which is a criterion of
 * its own because the first attempt at this one failed it. See {@link storableSchema}.
 *
 * CRITERION THREE. Whatever this raises, its caller catches — see the `try` around the one call
 * site. Everything here runs OUTSIDE the vendor `try` and before the transaction's own, so a throw
 * from here left `refreshTools` unhandled: a bodiless 500, a `lastError` still holding whatever it
 * held before, and an add aborted after its server row and its audit row had already committed.
 *
 * REASON. Both of these used to abort the replace from INSIDE the transaction and OUTSIDE the
 * vendor `try` above it, so they came out of `refreshTools` as a raw `DrizzleQueryError` — whose
 * message is `Failed query: <the whole statement>` followed by `params:` and every value bound to
 * it. That reached an operator's page and the logs as a SQL dump, which is the same disclosure
 * shape as a leaked credential one layer out, and it left `lastError` holding whatever was there
 * before: stale, or null, on a refresh that had in fact failed.
 *
 * FIXED BY NOT REACHING THE DATABASE WITH IT, rather than by catching it better. A vendor that
 * names one action twice is answering about one action — `mcp_tools`' `(server_id, name)` primary
 * key says so, and the first listing is as good an answer as the second, so the duplicate is
 * dropped rather than made into an error somebody has to act on. A control character in a
 * description is not content anybody wants to keep either. What is left after this is a
 * transaction that fails for reasons that are genuinely not the vendor's, which is what the
 * comment on the replace has always claimed.
 *
 * FIRST OCCURRENCE WINS, and the order is the vendor's own. Anything else needs a rule for which
 * of two identical names is the real one, and there is no such rule.
 */
/** 模型 API 接受的工具名字符（X5）。 */
const OFFERABLE_TOOL_NAME = /^[A-Za-z0-9_-]+$/;

export function storableTools(
  serverId: string,
  listed: ListedTool[],
  /**
   * The server row's stamp, which its tools carry (G01-E P10: migration 0127 refuses a tool stamped
   * other than its server, so a `team` server's tools are `team` and a catalogue server's `system`).
   */
  serverTenant?: string,
  /**
   * 这台服务器的 catalogue 条目，没有就是 null（管理员按 URL 添加的服务器、Composio 应用）。
   * 条目的名单覆盖的工具由名单决定读写，vendor 的沉默不再记为 unclassified。
   */
  entry: CatalogueEntry | null = null,
) {
  return storableListing(serverId, listed, serverTenant, entry).rows;
}

/**
 * {@link storableTools} 的那些行，加上因为名字不能交给模型而略过的动作（`storableTools` 的
 * `{ rows, skipped }`）。刷新用这一个，好把略过的名字说出来；只要行的调用方照旧用上面那个。
 *
 * 准则：没有一行的名字是模型用不了的；因此略过的每个名字都在 `skipped` 里，各一次，照厂商列出的拼法——
 * 调用方能说出哪些动作没有记下，而不是留给人自己发现少了什么。
 */
export function storableListing(
  serverId: string,
  listed: ListedTool[],
  serverTenant?: string,
  entry: CatalogueEntry | null = null,
) {
  const stamp = serverTenant ? { tenantId: serverTenant } : {};
  const skipped = new Set<string>();
  const byName = new Map<
    string,
    {
      tenantId?: string;
      serverId: string;
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      effect: "read" | "write" | null;
      destructive: boolean;
      unclassified: boolean;
      version: string | null;
      vendorName?: string;
    }
  >();

  for (const tool of listed) {
    const name = tool.name.replaceAll(NUL, "");
    /*
     * 记下的名字必须是模型工具名能用的字符，在每一种传输层的清单进库之前的这一处把关。
     *
     * 模型的工具名只能是 `^[a-zA-Z0-9_-]+$`，而 `name` 会被 {@link toolNameFor} 拼进去。带点的名字存下来，
     * 拒绝要到很久以后、在完全不相干的地方才出现：模型请求返回 400，说的是 `tools[47]`，不提是哪个应用、
     * 哪个动作、哪一次刷新记下的，读到它的人无从下手。MCP 规范允许工具名里有点，所以按 URL 添加的服务器
     * 也会遇到，不只是厂商名与本部署名字不同的 Arcade。
     *
     * 略过并说出来，不整份拒绝，也不猜着修：一个名字只花掉它自己这一个动作，其余照常记录；名字回到
     * 调用方手里，由它说在应用自己的页面上。
     */
    if (!OFFERABLE_TOOL_NAME.test(name)) {
      skipped.add(name);
      continue;
    }
    if (byName.has(name)) continue;
    const vendorName = tool.vendorName?.replaceAll(NUL, "");
    /*
     * vendor 只字未提的工具，只在 catalogue 名单没有覆盖它时记为 unclassified。MCP 的沉默不记
     * effect，条目在就由名单整体决定（名单外按读），所以条目在就算覆盖；broker 的沉默记成了
     * write，名单只覆盖它点名的写操作。没有覆盖时，它是不算 destructive 的写操作。
     */
    const covered =
      entry !== null &&
      (tool.effect === undefined || entry.writeTools.includes(name));
    const unclassified = tool.unclassified === true && !covered;
    byName.set(name, {
      ...stamp,
      serverId,
      name,
      /*
       * Defaulted where the COLUMN has a default, because that is what the previous mapping leaned
       * on: it passed these two straight through, so a transport handing back undefined got the
       * `""` and `{}` the schema declares. Reading a method off the value instead would turn the
       * same absence into a TypeError thrown from outside the vendor `try`. Both fields are
       * required by `McpTool` and supplied by every transport here; this keeps the tolerance the
       * insert already had rather than adding a new answer.
       */
      description: (tool.description ?? "").replaceAll(NUL, ""),
      /*
       * By walking the parsed schema rather than its serialised text, because only one of those two
       * can tell the character from the six letters that name it. See {@link storableSchema}: this
       * used to strip the escape out of `JSON.stringify`'s output, which ate the tail of every
       * legitimately-escaped backslash and left a string `JSON.parse` refused.
       */
      inputSchema: storableSchema(tool.inputSchema ?? {}),
      /*
       * What the vendor said, when the vendor said anything.
       *
       * Only Composio publishes an effect and a version, and an MCP server publishes a
       * destructive hint — see `mcp.ts`. All three stay null or false for a transport that says
       * nothing, and `classifyTool` reads null as silence rather than as a value, which is what
       * leaves Notion and Drive classified by their reviewed write list exactly as they were.
       */
      effect: tool.effect ?? (unclassified ? "write" : null),
      destructive: tool.destructive ?? false,
      // vendor 只字未提、又没有名单覆盖；见 `mcpTools.unclassified`。
      unclassified,
      version: tool.version?.replaceAll(NUL, "") ?? null,
      ...(vendorName !== undefined && vendorName !== name
        ? { vendorName }
        : {}),
    });
  }

  return { rows: [...byName.values()], skipped: [...skipped] };
}

export function isDeploymentFault(error: unknown): error is Error {
  return (
    error instanceof ServerUnresolvableError ||
    error instanceof PluginInvariantError ||
    /*
     * A query this database refused is on the shelf for the reason the other two are: it is not a
     * vendor's doing, it is not the asker's to act on, and its message is the one thing here that
     * must not travel. The replace in `refreshTools` was fixed at its own site; every other query
     * on the call path — the advertised-tool read, the connection gate, the vault read, the locked
     * credential swap — throws the same shape into a `catch` that copies `error.message` onward,
     * so answering it here is what makes the four audiences agree without four more branches.
     *
     * Callers that SHOW the sentence to an operator must still ask {@link withoutStatement} for
     * it rather than reading `.message`; this predicate settles who may be told, not what.
     */
    isQueryFailure(error)
  );
}

/** The operator-facing sentence for a fault on that shelf, with no statement in it. */
export function deploymentFaultSentence(error: Error): string {
  return withoutStatement(error);
}

/**
 * A tool name the model can actually call.
 *
 * `<server>/<tool>` is how a grant is stored, because a slash reads correctly to a person and cannot
 * appear in either half. Model tool names may not contain one, so the offered name uses `__`.
 * Converting in one place, both ways, keeps the two spellings from drifting.
 */
export function toolNameFor(ref: string): string {
  const full = `mcp__${ref.replace("/", "__")}`;
  if (full.length <= MODEL_TOOL_NAME_MAX) return full;
  /*
   * 超了上限（多数模型接口是 64 个字符，超了整轮请求被拒）：应用那一半原样留着，动作那一半截短，带上原名的
   * 短摘要（{@link ALIAS_SUFFIX}）。同一个动作永远是同一个名字，开头相同的两个动作名字不同。应用留着，所以按
   * 名字认应用的地方（引导里按系统分组、找工具、分身的来源）照旧认得；换回真正动作的只有一处：`callTool`
   * 一进门（`canonicalToolRef`）。本人行的应用键是 `own-<36 位编号>`，光前缀就 47 个字符，平台的动作名又常常
   * 很长，所以这一处不能省。不超的名字一个字都不改。
   */
  const slash = ref.indexOf("/");
  const server = ref.slice(0, slash);
  const tool = ref.slice(slash + 1);
  const suffix = `_${createHash("sha256").update(tool).digest("hex").slice(0, 8)}`;
  const room = MODEL_TOOL_NAME_MAX - `mcp__${server}__`.length - suffix.length;
  return `mcp__${server}__${tool.slice(0, Math.max(0, room))}${suffix}`;
}

/** 给模型的工具名最多几个字符。 */
export const MODEL_TOOL_NAME_MAX = 64;
/** {@link toolNameFor} 截短时动作名后面带的那一段：下划线和原名摘要的 8 位十六进制。 */
export const ALIAS_SUFFIX = /_[0-9a-f]{8}$/;

export function refFromToolName(toolName: string): string | null {
  if (!toolName.startsWith("mcp__")) return null;
  const rest = toolName.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return null;
  return `${rest.slice(0, separator)}/${rest.slice(separator + 2)}`;
}

/**
 * Advertised tool names this deployment's write list does not name, where that list is the whole
 * barrier.
 *
 * WHY THIS IS WORTH A ROW. {@link classifyTool} reads an advertised name absent from `writeTools` as
 * a READ. So under-inclusion is the failure mode of that list, and it is silent: a write the vendor
 * offers and the entry forgot is offered to a model as a read, and nothing anywhere says so. Notion's
 * entry says reconciling its list against the live tool list "is required, not cosmetic" — this is
 * the mechanical half of that, so the reconciliation is somebody reading a trail rather than somebody
 * remembering.
 *
 * Only where the list stands alone. A vendor that expresses SCOPES has something behind the list: a
 * tool missing from Drive's `writeTools` still cannot write, because `drive.readonly` refuses it at
 * the vendor. Naming those would be noise in front of the one case that has no second barrier at all
 * — Notion, whose access is per-page on a consent screen and whose `scopes` are therefore empty.
 *
 * A server with no catalogue entry is not reconciled either, and the two shapes that reach here do
 * so for different reasons. A brokered app's actions are classified from the vendor's own
 * per-action label rather than from a list here, so there is no hand-written under-inclusion to
 * find. A server an administrator added by URL has neither a label nor a list, so every tool it
 * offers is already a write and there is no wrongly-permitted read to reconcile.
 *
 * Sorted, so two readings of the same listing produce the same row.
 */
export function unlistedAdvertisedTools(
  entry: CatalogueEntry | null,
  advertised: readonly string[],
): string[] {
  if (!entry || entry.writeTools.length === 0) return [];
  if (entry.auth.kind !== "user-oauth" || entry.auth.scopes.length > 0) {
    return [];
  }
  const writes = new Set(entry.writeTools);
  return advertised.filter((name) => !writes.has(name)).sort();
}

export const iso = (value: Date | string | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : value;

/** {@link AppAccessRequestRecord.scopeNote} 的句子。 */
export function appAccessScopeNote(
  appliesTo: "team_bot" | "bot",
  requesterRole: "owner" | "teammate" | "other",
): string | null {
  if (appliesTo !== "team_bot") return null;
  const who =
    requesterRole === "owner"
      ? "申请人是这位员工的主人。"
      : requesterRole === "teammate"
        ? "申请人是使用这位员工的队友，不是它的主人。"
        : "";
  return `批准将对整个 Team Bot 生效：授予写在员工身上，每一个能用这位员工的人都会拿到它，不只是申请人。${who}`;
}

/** 路由和工具传进来的申请 id 是任意文字；不是 uuid 的在查询之前就答"没有"，不让 Postgres 报类型错误。 */
export const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/**
 * The same policy the computer actions are judged by, asked about a tool call.
 *
 * Every field is present, including the ones a tool call has no use for, and that is load bearing
 * rather than tidy. This engine treats an expression it cannot evaluate as a match, which is correct
 * for a browser action on an element the server could not resolve. Applied to a tool call it is a
 * disaster: the boundary this product ships in `.env.example` denies
 * `contains(element.name, "submit") || key == "Enter"`, and with `element` and `key` absent that rule
 * is unevaluable, so it would match, so every deployment using the shipped preset would refuse every
 * MCP call for a reason mentioning a submit button.
 *
 * Neutral values instead. Empty strings match no substring, no key and no extension, so a rule written
 * about the browser evaluates to false against a tool call, which is the honest answer: a tool call
 * did not click anything. A rule meant to catch tool calls says so, with `mcp` or with `intent`.
 */
export function appCallPolicyContext(call: AppCallFacts): PolicyContext {
  const [server = "", ...rest] = call.ref.split("/");
  return {
    tool: { name: toolNameFor(call.ref) },
    bot: { id: call.botId },
    actor: { id: call.actorId },
    page: { url: "", host: "" },
    element: { ref: "", role: "", name: "", type: "" },
    key: "",
    file: { path: "", name: "", extension: "" },
    // Empty, like the browser fields above: an MCP call runs no shell command, but a
    // `deny: contains(command, "rm -rf")` names `command`, and an unbound identifier throws and
    // fails closed, which would refuse every MCP call once a deployment wrote a rule about its
    // shell. An empty command matches no such rule.
    command: "",
    intent: call.effect === "write" ? "write_tool" : "read_tool",
    mcp: { server, tool: rest.join("/"), effect: call.effect },
    /*
     * The real one, and this is the path where it is not neutral. A routine's turn reaches its tools
     * through here, carrying the initiator its run assertion was signed with, so this is where
     * `initiator.kind == "routine"` becomes a rule a deployment can actually write. A chat turn
     * arrives with none and reads as a person.
     */
    initiator: policyInitiator(call.initiator),
  };
}

/**
 * The initiator a row was written with, read back from its columns.
 *
 * The columns are what `recordAuditEvent` writes the initiator into, for a computer action and an app
 * call alike, so they are where a replay has to read it. A kind this version does not know, or a kind
 * that needs an id and has none, reads as absent, and `policyInitiator` turns that into a person.
 */
export function initiatorFromColumns(
  event: Pick<AuditEvent, "initiatorKind" | "initiatorId">,
): AuditInitiator | undefined {
  const kind = event.initiatorKind;
  if (kind === "person" || kind === "deployment") return { kind };
  if (
    kind !== "routine" &&
    kind !== "responsibility" &&
    kind !== "memory" &&
    kind !== "handoff"
  )
    return undefined;
  return event.initiatorId ? { kind, id: event.initiatorId } : undefined;
}

/**
 * The call an `mcp.call_*` row records, or null when it records no decision by the boundary.
 *
 * A call refused before the boundary was asked (a tool this Bot was never given, a check-in reaching
 * for a write, an account that is not the person's) leaves a row with no `decision` and no `effect`,
 * and is not the boundary's to replay.
 */
export function appCallFromAuditRow(event: AuditEvent): RecordedAppCall | null {
  if (!(APP_CALL_EVENT_TYPES as readonly string[]).includes(event.eventType))
    return null;
  const payload = event.payload ?? {};
  const decision = payload.decision as { allowed?: unknown } | undefined;
  const effect = payload.effect;
  if (typeof decision?.allowed !== "boolean") return null;
  if (effect !== "read" && effect !== "write") return null;
  if (typeof payload.bot !== "string") return null;

  const ref =
    event.targetId?.includes("/") === true
      ? event.targetId
      : typeof payload.server === "string" && typeof payload.tool === "string"
        ? `${payload.server}/${payload.tool}`
        : null;
  if (!ref) return null;

  const actor = typeof payload.actor === "string" ? payload.actor : "";
  const initiator = initiatorFromColumns(event);
  return {
    ref,
    botId: payload.bot,
    // The row says `unattributed` where the call was decided on an empty actor; see `callTool`.
    actorId: actor === UNATTRIBUTED_ACTOR ? "" : actor,
    effect,
    ...(initiator ? { initiator } : {}),
    allowed: decision.allowed,
    ...(typeof payload.attempt === "string"
      ? { attempt: payload.attempt }
      : {}),
    decisionRow:
      decision.allowed ||
      (event.eventType === "mcp.call_rejected" &&
        payload.refusal === undefined),
  };
}

/**
 * Whose account this call went out as, for the trail.
 *
 * Reads the resolved descriptor rather than re-deriving from the entry's auth kind. That derivation
 * had no answer for a Composio app — the entry is null, so it fell through to `deployment` for a call
 * that ran in one person's own mailbox, which is the trail being wrong about the one thing a
 * per-person connector exists for.
 *
 * A person-reached server with no actor is `unattributed` and never `deployment`: the call did not
 * go out on a shared credential, it did not go out at all, and naming the deployment would assert
 * an attribution that never happened. See {@link DEPLOYMENT_ACTOR}.
 */
export const reachedAsFor = (access: ServerAccess, actorId: string): string =>
  access.reachedAs === "person"
    ? actorId || UNATTRIBUTED_ACTOR
    : DEPLOYMENT_ACTOR;

/**
 * The outbound guard, for an MCP server whose address somebody other than this build chose.
 *
 * `customUrlRefusal` judged the string when it was stored; this has every request judged by where
 * the name resolves, and refuses redirects so the token is never carried across one.
 *
 * WHICH ROWS. A custom server (no entry) always, as before. And every row of one person's own,
 * catalogue entry or not (规格 §5.4): members of a team deployment are strangers to each other, so
 * whatever a member's own row dials — an address they typed, an instance host they filled in, a
 * pinned host whose name answers somewhere it should not — is a door into this deployment's network
 * unless it is checked. A team row from the catalogue keeps dialling as before.
 *
 * `policy` is the store's one guard policy ({@link PluginStoreOptions.outboundLookup} and
 * {@link PluginStoreOptions.customServerPrivateHosts}), never a fixed literal.
 */
export function tenantChosenOutbound(
  row: { id: string },
  entry: CatalogueEntry | null,
  transport: TransportKind,
  policy: OutboundPolicy,
): { outbound?: OutboundPolicy } {
  if (transport !== "mcp") return {};
  if (entry !== null && !isOwnRowId(row.id)) return {};
  return { outbound: policy };
}

/**
 * 是不是某个人自己添加的行（`own-` 开头，规格 §5.1），和 {@link notOwnRow} 同一条规则。外发检查按它判，
 * 不按印记判：团队印记出现之前管理员加的目录行印的是他本人的租户（个人版上也一样），它们不是谁的本人行，
 * 照旧直连目录写死的主机（个人版不变）。`own-` 前缀只留给本人行，按地址加站点预置时不许用。
 */
export function isOwnRowId(id: string): boolean {
  return id.startsWith("own-");
}

/**
 * `work`, with a refusal of the outbound guard rethrown as `refusal(说应用的那句话)`. Any other
 * failure passes through untouched.
 */
export function inAppWords<Input, Output>(
  work: (input: Input) => Promise<Output>,
  refusal: (sentence: string) => Error,
): (input: Input) => Promise<Output> {
  return async (input) => {
    try {
      return await work(input);
    } catch (error) {
      const sentence = appAddressRefusal(error);
      throw sentence ? refusal(sentence) : error;
    }
  };
}

/**
 * Where this server actually is, when the stored row and the catalogue disagree.
 *
 * `mcp_servers.url` is written once, when a server is added, by copying what the catalogue said at
 * the time. That makes it a cache of a reviewed decision — and a cache nothing invalidates. Moving
 * Google Drive from its preview MCP host to its GA REST host changed the catalogue and left every
 * deployment that had already added Drive calling the old address, with no way to tell from any
 * screen: the row looks exactly as intentional as it did the day it was written.
 *
 * So for an entry with a PINNED host, the catalogue wins. It is the reviewed source contract, and a
 * host it no longer names is a host this deployment has decided not to talk to. Editing the
 * catalogue is the act of changing where a first-party server is, and it should take effect.
 *
 * The stored value still wins for the two cases where it is the only truth: a custom server an
 * administrator added by URL, which has no entry at all, and a per-instance vendor whose `host` is
 * null because the customer's own hostname is the answer.
 */
export function effectiveUrl(
  row: { id: string; url: string },
  entry: CatalogueEntry | null,
): string {
  if (!entry || entry.host === null) return row.url;
  return resolveServerUrl(row.id)?.url ?? row.url;
}

/**
 * Trade a refresh token for a short-lived access token, at the vendor's own token endpoint.
 *
 * `tokenUrl` comes from the catalogue entry and never from a caller, for the same reason the MCP
 * host does not: this request carries the deployment's client secret and somebody's refresh token,
 * so where it goes is a reviewed decision rather than a runtime one.
 *
 * The vendor's error body is deliberately not passed through — it is written for whoever registered
 * the client, not for the person who asked a Bot a question, and it can name the client id. Its
 * `error` CODE is, though, and only that: `invalid_client` is what tells a client the vendor has
 * forgotten apart from a grant somebody withdrew, and those two have entirely different answers.
 * It goes out as a field on {@link TokenRefusedError} as well as in the sentence, because the field
 * is the copy the recovery reads.
 *
 * Exported for its own tests rather than for a caller. Every path through the store reaches it as
 * the default `exchangeRefreshToken`, and the store's own suites inject a stub in its place — which
 * leaves what this function does with a REAL vendor reply, honest or garbled, untested unless it can
 * be called directly.
 */
export async function exchangeRefreshTokenOverHttp(input: {
  tokenUrl: string;
  client: OAuthClient;
  refreshToken: string;
  /** Present for a row of one person's own: the request goes through the outbound guard. */
  outbound?: OutboundPolicy;
}): Promise<AccessToken> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.client.clientId,
  });
  // A public (DCR) client proves itself without one, and some vendors refuse an unexpected empty
  // field outright. The same guard the authorization-code redemption in `oauth.ts` uses.
  if (input.client.clientSecret) {
    params.set("client_secret", input.client.clientSecret);
  }

  const send = input.outbound ? createGuardedFetch(input.outbound) : fetch;
  const response = await send(input.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      // GitHub answers form-encoded unless asked for JSON — see `redeemAuthorizationCode`.
      accept: "application/json",
    },
    body: params,
    /*
     * A redirect is a refusal, not a detour to be followed.
     *
     * `tokenUrl` is pinned in the catalogue because this request carries the deployment's client
     * secret and somebody's refresh token, and following a 302 would hand both to whatever address
     * the answer named. Manual leaves the 3xx as the response, which is not `ok`, so it falls into
     * the refusal below. The same guard the authorization-code redemption in `oauth.ts` uses.
     */
    redirect: "manual",
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });

  if (!response.ok) {
    /*
     * The code, when the refusal is JSON and carries one. Read defensively: a token endpoint that
     * is refusing may be refusing with an HTML error page, and a parse failure here would replace
     * the vendor's status — the one fact we do have — with a syntax error.
     */
    const refusal = (await response.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    /*
     * Capped where it is read, because everything downstream of here shows it to somebody: the
     * person who asked, the model, the connector's `lastError` on the admin page, and an audit
     * payload. It is a short token in the protocol and vendor-controlled in fact, and nothing on
     * those paths is a promise about length.
     */
    const code =
      typeof refusal?.error === "string" ? refusal.error.slice(0, 64) : null;
    throw new TokenRefusedError(
      `The vendor would not renew this access (${response.status}).${code ? ` (${code})` : ""}`,
      code,
    );
  }

  /*
   * A 200 is not a promise of JSON, and this branch used to read it as one.
   *
   * The refusal above already parses defensively; the success branch did not, so a CDN interstitial
   * or a maintenance page answering 200 with HTML threw a SyntaxError from here — out through
   * `callTool`, which records the failure with the thrower's message, and the parser's message
   * quotes the body it choked on. So a vendor's HTML reached an audit payload and the person who
   * asked, as a crash rather than as the refusal every other unusable reply produces.
   */
  const body = (await response.json().catch(() => null)) as {
    access_token?: unknown;
    expires_in?: unknown;
    refresh_token?: unknown;
  } | null;
  if (!body) {
    throw new McpServerError(
      "The vendor answered this renewal with something other than a token.",
    );
  }
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new McpServerError("The vendor renewed this access with no token.");
  }
  return {
    accessToken: body.access_token,
    expiresInSeconds:
      typeof body.expires_in === "number" ? body.expires_in : undefined,
    /*
     * Only when the vendor sent one, and only a non-empty one.
     *
     * A rotating vendor replies with a new refresh token and invalidates the one it was shown; a
     * vendor that does not rotate sends none. Reading an absent or empty field as a rotation would
     * repoint a working connection at nothing.
     */
    refreshToken:
      typeof body.refresh_token === "string" && body.refresh_token
        ? body.refresh_token
        : undefined,
  };
}

/** How long a vendor's token endpoint gets. Shorter than a call: it is one round trip, or nothing. */
const TOKEN_TIMEOUT_MS = 10_000;

/**
 * Whether a value read back out of the vault is a client this deployment can actually present.
 *
 * Guarding the parse is only half of the question. `JSON.parse` answers for SYNTAX, and the
 * `as OAuthClient` cast behind it answers for nothing at all — so a row holding
 * `{"client_id":"","client_secret":""}`, which is what a hand-repair or a half-written row leaves,
 * parses cleanly and yields a client whose `clientId` is `undefined`.
 *
 * SHAPE AND SYNTAX ARE ONE CONCERN, which is why all three readers ask this beside their parse
 * rather than only around it: either way the deployment holds a client it cannot use, and the
 * operator's signal has to survive both. `unusableClient` is that signal, and it is deliberately
 * distinct from `noClient`'s holding none.
 *
 * The shape half earns the check by ending WORSE than the syntax half beside it. An `undefined`
 * client id is sent to the vendor, the vendor answers `invalid_client`, and
 * {@link refuseAndReplaceEvictedClient} reads that as the vendor having disowned our registration —
 * so a corrupt LOCAL row replaces the deployment-wide client every existing consent was granted
 * against, and reports it as the vendor's doing rather than naming the credential that broke.
 *
 * The id has to be there; the secret only has to be a string. A public client registered
 * dynamically proves itself with PKCE and is stored with an empty secret ON PURPOSE —
 * `registerDynamicClient` checks the id exactly this way and defaults the secret to `""` — so
 * demanding a non-empty secret here would refuse every self-registering entry in the catalogue.
 */
export function isUsableClient(value: unknown): value is OAuthClient {
  if (typeof value !== "object" || value === null) return false;
  const { clientId, clientSecret } = value as Partial<OAuthClient>;
  return (
    typeof clientId === "string" &&
    clientId !== "" &&
    typeof clientSecret === "string"
  );
}

/**
 * The literal recorded on the row, which is the scheme a later call must keep using.
 *
 * TYPED AS {@link RecordedScheme} RATHER THAN `string`, so that what this writes and what
 * {@link schemeKind} recognises are held to one set by the compiler. A literal spelled here that
 * the reader does not know would be read as `unreadable` — a key app that connects nobody, or a
 * consent app no confirm can verify — and nothing but this annotation would say so.
 */
export function schemeFor(connection: BrokerConnection): RecordedScheme | null {
  switch (connection.kind) {
    case "consent":
      return "OAUTH2";
    case "self-registering":
      return "DCR_OAUTH";
    case "fields":
      return connection.authScheme;
    case "no-auth":
      return "NO_AUTH";
    case "unsupported":
      return null;
  }
}

/**
 * The two names one server row can be addressed by, as one predicate.
 *
 * A server row has had two names since ticket 028 split them: `id`, which is the row, and
 * `catalogue_key`, which is the entry it instantiates. Every address that reached this store before the
 * split is a catalogue key — they are in the browser's links, in `plugin_grants.ref`'s prefix, in
 * whatever a person bookmarked — and every address written after it is a row id. Matching both is what
 * keeps the failure ADR-0002 warns about ("the connector is in the list, and the call says there is
 * none") from appearing in the weeks between the two.
 *
 * Exported because the fixtures that clean up after an add have to find the same row the store wrote;
 * a second copy of this rule in a `beforeAll` is a rule that quietly stops matching anything.
 */
export function atServerAddress(address: string) {
  return or(eq(mcpServers.id, address), eq(mcpServers.catalogueKey, address));
}

/**
 * The app a tool row belongs to, as a grant ref names it.
 *
 * `mcp_tools.server_id` is a foreign key to a ROW, while `plugin_grants.ref` and `skill_tools.ref` name
 * the APP: the catalogue key, or the row's own name when the row is not an instance of a curated entry
 * (a URL an administrator typed, a brokered app). Before ticket 028 the two were the same string, so a
 * ref could be matched against a tool row without asking anything else. After it, the match has to read
 * the row's server, and this is the one expression that answers "which app is this tool row" for both
 * shapes — the curated row by its key, the row that is its own thing by its own name.
 */
export const serverKeyOfToolRow = sql<string>`coalesce(${mcpServers.catalogueKey}, ${mcpServers.id})`;

/**
 * The row identity a catalogue entry takes on when an administrator opens it.
 *
 * Derived rather than minted, because the write has to be an upsert: a random id would make every press
 * of "add" a new row, and one connection would arrive with two tool lists, two grant sets and two
 * consent histories. Since G01-E P10 the deployment's servers are `team` rows, one per entry, which is
 * the constraint `UNIQUE (tenant_id, catalogue_key)` states; the prefix says whose row it is. A row
 * written before keeps the id it was given (its administrator's tenant), because tool rows, grants and
 * people's connections point at it.
 */
export function catalogueRowId(key: string) {
  return `${TEAM_TENANT}:${key}`;
}

/** 不是任何人的本人行（`own-` 行，规格 §5.1）。 */
export const notOwnRow = sql`${mcpServers.id} not like 'own-%'`;

/**
 * Which of the rows a key names is "the caller's": the frame's own app (an `own-` row), then the
 * team's, then an older row stamped with the frame, then the rest.
 *
 * Not a preference about tidiness. The SELECT policy admits `system` rows to every workspace, so the
 * team's `google-drive` and the deployment's own catalogue row carry the same key, and taking
 * whichever came first would hand a person somebody else's credential, tool list and grants. The
 * team's row is the one an administrator configured for everybody (G01-E P10); a row stamped with the
 * frame itself that is not an `own-` row (one written before the team tenant existed) comes after it,
 * and `system` last.
 *
 * 本人的应用（`own-` 行）排在最前（规格 §5.2）：授予按目录键记，不按行记。管理员可以在一些人已经有了自己那份
 * 之后，再把同一个目录条目加成站点预置（他看不到别人的行，所以不拒绝）。对已有自己那份的人，他自己的行照旧
 * 应答他员工的授予和调用，用的是他自己的令牌和账号，不会悄悄换成预置；别人读不到他的行，拿到的是预置。
 */
export function ownRowFirst() {
  return sql`case when ${mcpServers.tenantId} = ${currentTenant()} and ${mcpServers.id} like 'own-%' then 0 when ${mcpServers.tenantId} = ${TEAM_TENANT} then 1 when ${mcpServers.tenantId} = ${currentTenant()} then 2 else 3 end`;
}

/**
 * Whether a refusal is {@link SERVER_WRITE_REFUSAL}: the caller is not an administrator holding
 * the capability. A route answers it 403, not as a mistake in what was sent (review M-2).
 */
export function isServerWriteRefusal(error: unknown): boolean {
  return error instanceof ServerWriteRefusedError;
}

/**
 * The tenants a skill slug can name for the caller: their own, then the platform's (audit #9).
 *
 * Stated in every slug query rather than left to row security, because the platform frame's SELECT
 * policy admits EVERY tenant's row, and since `skills_tenant_slug_key` the same slug can be several
 * tenants' at once. Asked there, "the skill called standup" has no single answer, and taking whichever
 * row came back first would hand one tenant another's instructions. So the platform frame is refused
 * outright: nothing an operator does resolves a skill by name. The one caller that does know whose
 * slug it means there, `listForAgent`, names the Bot's own tenant instead of the frame.
 */
export function skillTenants(tenant = currentTenant()): [string, string] {
  if (tenant === "platform") {
    throw new PluginInvariantError(
      "A skill is named by slug within one workspace; the platform scope sees every workspace's skills and cannot resolve one by name.",
    );
  }
  return [tenant, SYSTEM_TENANT];
}

export const skillsVisibleHere = () => inArray(skills.tenantId, skillTenants());

/** The caller's own row before the platform's, for a read that takes one row per slug. */
export const ownSkillFirst = () => sql`(${skills.tenantId} = ${SYSTEM_TENANT})`;

/**
 * Drops each platform row the caller's own row shadows. A slug names at most two rows here (one per
 * tenant in {@link skillTenants}), so the rule is exactly "the tenant's own wins", and the input's
 * order — the database's, under its own collation — is kept.
 */
export function withoutShadowed<T extends { tenantId: string; slug: string }>(
  rows: T[],
): T[] {
  const own = new Set(
    rows.filter((row) => row.tenantId !== SYSTEM_TENANT).map((row) => row.slug),
  );
  return rows.filter(
    (row) => row.tenantId !== SYSTEM_TENANT || !own.has(row.slug),
  );
}

/**
 * Whether the database refused the statement for want of privilege: row security's "new row violates
 * row-level security policy" carries SQLSTATE 42501. The query builder wraps the driver's error, so it
 * may sit on the error or on its cause; Bun's driver puts the SQLSTATE in `errno`, others in `code`.
 */
export function refusedByRowSecurity(error: unknown): boolean {
  for (
    let current: unknown = error, depth = 0;
    current instanceof Error && depth < 4;
    current = (current as Error & { cause?: unknown }).cause, depth += 1
  ) {
    const { code, errno } = current as Error & {
      code?: unknown;
      errno?: unknown;
    };
    if (code === "42501" || errno === "42501") return true;
  }
  return false;
}

/**
 * Optional arguments the model filled in with an empty string, removed.
 *
 * A model handed a schema with many optional fields tends to fill them all, and where it has no
 * value it writes "". Vendors reject that: an empty string is not a channel id, not a timestamp and
 * not a cursor, so the call fails with a validation error that reads to the person as the tool being
 * broken.
 *
 * Only optional fields, and only empty strings. A required field left empty is the model getting it
 * wrong, and the vendor should say so rather than have us hide it. Anything other than "" is a value
 * the model meant, including false and 0.
 */
export function withoutEmptyOptionals(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const required = new Set(
    Array.isArray(schema?.required) ? (schema.required as string[]) : [],
  );
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => required.has(key) || value !== "",
    ),
  );
}

/**
 * 一个应用保存的工具，是不是它的清单现在会保存的样子：名字相同，每一个的描述、schema 和分类也相同。
 * schema 按排好序的键比较，因为 PostgreSQL 的 `jsonb` 按自己的顺序保存键，读回来也是那个顺序。
 */
export function sameListing(
  held: (typeof mcpTools.$inferSelect)[],
  wanted: ReturnType<typeof storableTools>,
): boolean {
  if (held.length !== wanted.length) return false;
  const saved = new Map(held.map((tool) => [tool.name, tool]));
  return wanted.every((tool) => {
    const was = saved.get(tool.name);
    return (
      was !== undefined &&
      was.description === tool.description &&
      sortedJson(was.inputSchema) === sortedJson(tool.inputSchema) &&
      was.effect === tool.effect &&
      was.destructive === tool.destructive &&
      was.unclassified === tool.unclassified &&
      was.version === tool.version
    );
  });
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : inner,
  );
}
