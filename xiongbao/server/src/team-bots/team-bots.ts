/**
 * Team Bots: one Bot, published by its owner, used by teammates in chats of their own.
 *
 * WHO SEES IT. `teamBotAccess` is the one rule, added to the same SQL gate that already admits public
 * Bots and a person's own (`profile-store.ts` `accessFilter`, `runtime-agents.ts`), so the roster, the
 * runtime, handoffs and groups all see a Team Bot exactly where its publication says. No publication
 * row, no access: unpublishing is one delete.
 *
 * PRIVATE CHATS. A teammate's conversation is an ordinary channel of their own, and channels are
 * membership-scoped, so the owner cannot read it and it cannot read theirs. Nothing here changes that.
 *
 * WHO PUBLISHES (规格 §5.2a，用户选甲). Only an administrator: a published Bot is the site's own Bot
 * for everybody, like a site preset. Publishing takes off every grant of the owner's own apps (`own-`
 * rows), and a published Bot carries site presets only (the plugin store resolves its apps that way).
 * Members' Bots published before this rule are returned to their owners once, at start
 * (`./return-members-bots`). An administrator who is later demoted keeps what they published; they
 * just cannot publish again.
 *
 * WHOSE ACCOUNTS. A Team Bot reaches a connected app as the person ASKING, never as its owner
 * (规格 §5.2a): among strangers, publishing must not hand the publisher's mailbox to everybody. The
 * asker's own account is used only with their consent: Allow once, Always allow for this Bot, or
 * Skip. Everything about the call (grant, policy, approvals, audit) is decided as the asker.
 *
 * PUBLIC BOTS (用户 2026-12-04 定：公开员工按发布员工处理). Another person's public Bot is treated
 * like a published one whenever somebody other than its owner uses it: site presets only, the
 * asker's own account, the same consent card. Its owner using it is still "their own Bot". Both
 * questions are answered in one place, `./shared-bot`, which the plugin store asks too.
 *
 * WHERE THE ROWS LIVE (G01-E P9). A published Bot lives in the shared `team` tenant, moved there by
 * its owner (`moveToTeam`), and its publication, audience and assignment rows are stamped `team` too:
 * row security shows them to a teammate only where `xiongbao_team_bot_visible` admits the Bot. The
 * owner writes the publication and audience in their own frame; an administrator assigns with the
 * capability, and unpublishes another person's Bot in that OWNER's frame (`adminActAsOwner`, opened
 * by the route), so the Bot goes back to its owner exactly as if the owner had unpublished it.
 * Migration 0126 refuses a roster row stamped anything but `team` outside `platform`: the three
 * tables are keyed by agent id, and a row a stranger stamped with their own tenant would otherwise
 * hold the key and block the owner's publish.
 */
import { connectorName } from "@xiongbao/shared/tool-name";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { capabilityRefusal } from "../admin/capabilities";
import { enterpriseControls } from "../admin/controls";
import { EXTERNAL_HIRER_ONLY } from "../agents/acp/external";
import {
  moveToOwner,
  moveToTeam,
  OwnerlessBotPrivateError,
} from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import {
  createAuditStore,
  DEPLOYMENT_INITIATOR,
  recordAuditEvent,
} from "../audit";
import type { Database } from "../db/client";
import { agents, users } from "../db/schema/core";
import { agentProfiles } from "../db/schema/coworker";
import { mcpServers, pluginGrants } from "../db/schema/plugins";
import {
  teamBotAssignments,
  teamBotAudience,
  teamBotConsentDefaults,
  teamBotConsents,
  teamBotPublications,
} from "../db/schema/team-bots";
import { PLATFORM_TENANT, TEAM_TENANT } from "../db/schema/tenant";
import { ownerIsAdmin } from "../plugins/owner-is-admin";
import { PluginRefusedError } from "../plugins/store";
import { capabilityFor, currentTenant } from "../tenant/context";
import {
  assignedCondition,
  describedForTeam,
  PLACEHOLDER_BOT_NAMES,
  teamBotAccess,
} from "./access";
import { asksConsent, sharedBot } from "./shared-bot";

export { teamBotAccess } from "./access";

/** Prefix a consent refusal carries, so a chat can draw the card instead of the sentence. */
export const TEAM_BOT_CONSENT_MARKER = "[team-bot-consent]";

export class TeamBotRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamBotRefusedError";
  }
}
/** The person may not publish Team Bots at all: not an administrator, or an administrator turned the switch off. */
export class TeamBotForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamBotForbiddenError";
  }
}

/** 普通用户发布时的那句话（规格 §5.2a）。 */
const PUBLISH_ADMIN_ONLY = "只有管理员能把员工发布给大家。";

/**
 * 撤掉一位员工身上指向 `ownerId` 自己的应用（`own-` 行）的每一条授予。在主人的帧里、发布的事务里
 * 调用：主人的帧读得到他自己的行，也删得掉员工身上的授予（员工还在他名下，或已在 `team` 而他是主人）。
 *
 * 每撤一条写一行轨迹，和别处撤授予（store 的 `revokeAppGrantsOn`）同一个样子（`plugin_revoked`），多说一句
 * 是因为发布（`reason: published`）。轨迹在同一个事务里写：发布没成，授予和轨迹一起不算。
 */
async function revokeOwnAppGrants(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  botId: string,
  ownerId: string,
): Promise<void> {
  const ownApps = await tx
    .select({ id: mcpServers.id, key: mcpServers.catalogueKey })
    .from(mcpServers)
    .where(
      and(eq(mcpServers.tenantId, ownerId), sql`${mcpServers.id} like 'own-%'`),
    );
  const keys = [
    ...new Set(
      ownApps.flatMap((row) => (row.key ? [row.key, row.id] : [row.id])),
    ),
  ];
  if (!keys.length) return;
  const removed = await tx
    .delete(pluginGrants)
    .where(
      and(
        eq(pluginGrants.agentId, botId),
        eq(pluginGrants.kind, "mcp"),
        inArray(sql`split_part(${pluginGrants.ref}, '/', 1)`, keys),
      ),
    )
    .returning({ ref: pluginGrants.ref, grantedAs: pluginGrants.grantedAs });
  const trail = createAuditStore(tx as unknown as Database);
  for (const { ref, grantedAs } of removed.sort((a, b) =>
    a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0,
  ))
    await recordAuditEvent(trail, {
      eventType: "configuration.changed",
      targetType: "mcp_tool",
      targetId: ref,
      payload: {
        actor: ownerId,
        change: "plugin_revoked",
        kind: "mcp",
        ref,
        bot: botId,
        ...(grantedAs === "owner" ? { grantedAs: "owner" } : {}),
        reason: "published",
      },
    });
}

export class TeamBotNotFoundError extends Error {
  constructor() {
    super("That Team Bot was not found.");
    this.name = "TeamBotNotFoundError";
  }
}

export type TeamBotSummary = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  ownerUserId: string | null;
  audience: "team" | "people";
  publishedAt: string;
  assigned: boolean;
};

export type TeamBotConsentDecision =
  | "allow_once"
  | "allow_always"
  | "allow_all_team_bots"
  | "skip";

/** One consent card a run raised: which Team Bot, which of the person's own accounts, and why. */
export type TeamBotConsentAsk = {
  botId: string;
  serverId: string;
  message: string;
};

/** Which servers a person has connected an account on, as the plugin store records it. */
export type ConnectionReader = (userId: string) => Promise<Set<string>>;

export function createTeamBots(options: {
  database: Database;
  /** Every server this person has their own account connected on (OAuth or brokered). */
  connectedServers: ConnectionReader;
}) {
  const { database, connectedServers } = options;
  /**
   * Cards raised while a server-run turn was listening for them, keyed by person and Bot. A browser
   * chat draws the card from the tool result itself; a group turn has no browser, so it collects
   * them here and puts the card in the shared transcript.
   */
  const listening = new Map<string, TeamBotConsentAsk[]>();

  /**
   * Whether a server is reached on the ASKER'S OWN Microsoft sign-in (`entra_scope`, X6).
   *
   * Such a server has no connection row for anybody, so `connectedServers` never names it — and the
   * rule below read that as "nobody's own account", sending a teammate's call out as the teammate
   * with no card. It is the opposite: every call lands in the asker's own account at that system,
   * exactly what the consent card exists for (review I-1). Nor is it ever the owner's to lend: an
   * owner never connected it, they merely signed in, so a Team Bot does not reach a teammate's
   * data as its owner either.
   */
  async function reachedOnOwnSignIn(serverId: string): Promise<boolean> {
    if (!serverId) return false;
    const [row] = await database
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(
        and(
          eq(mcpServers.id, serverId),
          eq(mcpServers.provenance, "custom"),
          sql`${mcpServers.entraScope} IS NOT NULL`,
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /**
   * The asker's consent to a Team Bot reaching their own account on `serverId`, or the card.
   *
   * Always allow, for this Bot or every Team Bot, lets it through. A one-time consent lets it
   * through too; with `spend` it is used up by exactly this call (whichever call deletes it is the
   * one that may go), without it it is only looked at. Anything else raises the consent card.
   */
  async function consentOrCard(
    actorId: string,
    botId: string,
    serverId: string,
    { spend }: { spend: boolean },
  ): Promise<void> {
    const [consent] = await database
      .select({ decision: teamBotConsents.decision })
      .from(teamBotConsents)
      .where(
        and(
          eq(teamBotConsents.userId, actorId),
          eq(teamBotConsents.agentId, botId),
          eq(teamBotConsents.serverId, serverId),
        ),
      )
      .limit(1);
    if (consent?.decision === "always") return;
    const [everyBot] = await database
      .select({ serverId: teamBotConsentDefaults.serverId })
      .from(teamBotConsentDefaults)
      .where(
        and(
          eq(teamBotConsentDefaults.userId, actorId),
          eq(teamBotConsentDefaults.serverId, serverId),
        ),
      )
      .limit(1);
    if (everyBot) return;
    if (consent?.decision === "once") {
      if (!spend) return;
      // Spent by exactly one call: whichever call deletes it is the one that may go.
      const spent = await database
        .delete(teamBotConsents)
        .where(
          and(
            eq(teamBotConsents.userId, actorId),
            eq(teamBotConsents.agentId, botId),
            eq(teamBotConsents.serverId, serverId),
            eq(teamBotConsents.decision, "once"),
          ),
        )
        .returning({ serverId: teamBotConsents.serverId });
      if (spent.length) return;
    }
    const [server] = await database
      .select({ title: mcpServers.title })
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId))
      .limit(1);
    // The card reads the marker up to its first brace, so a name may not hold one.
    const title =
      server?.title.replace(/[{}]/g, "").trim() || connectorName(serverId);
    const message = `这位共享员工想用你自己的 ${title} 账号做这一步。请在卡片上选「允许一次」「对这位员工一直允许」或「暂不」。`;
    listening.get(`${actorId}\n${botId}`)?.push({ botId, serverId, message });
    throw new PluginRefusedError(
      `${TEAM_BOT_CONSENT_MARKER}${JSON.stringify({ botId, serverId, title })} ${message}`,
      null,
    );
  }

  async function publication(botId: string) {
    const [row] = await database
      .select({
        agentId: teamBotPublications.agentId,
        audience: teamBotPublications.audience,
        ownerUserId: agentProfiles.ownerUserId,
      })
      .from(teamBotPublications)
      .innerJoin(
        agentProfiles,
        eq(agentProfiles.agentId, teamBotPublications.agentId),
      )
      .where(
        and(
          eq(teamBotPublications.agentId, botId),
          eq(teamBotPublications.tenantId, TEAM_TENANT),
          isNull(agentProfiles.deletedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * The Bot as its owner, for owner-only acts; administrators may unpublish and assign.
   *
   * Read in the frame the caller runs in: the owner's own, or, for an administrator, the one the
   * route opened (`adminActAsOwner` for another person's Bot, `asAdminPlatform` for one nobody owns).
   */
  async function owned(actor: AgentActor, botId: string, allowAdmin: boolean) {
    const [row] = await database
      .select({
        id: agents.id,
        name: agents.name,
        roleDescription: agentProfiles.roleDescription,
        ownerUserId: agentProfiles.ownerUserId,
        stamp: agentProfiles.tenantId,
        visibility: agentProfiles.visibility,
        type: agents.type,
      })
      .from(agents)
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
      .where(and(eq(agents.id, botId), isNull(agentProfiles.deletedAt)))
      .limit(1);
    if (!row) throw new TeamBotNotFoundError();
    if (row.ownerUserId !== actor.id && !(allowAdmin && actor.role === "admin"))
      throw new TeamBotNotFoundError();
    return row;
  }

  /**
   * An administrator's assignment writes hold the capability (I10): as `platform`, opened by the
   * route's admin door after it re-read the role, or in their own frame holding it. A session that
   * still says admin after the role was taken away holds neither, and is told so instead of meeting
   * a raw row-security failure or a delete that silently matches nothing (I9).
   */
  function requireAssignCapability(actor: AgentActor) {
    const frame = currentTenant();
    if (frame === PLATFORM_TENANT) return;
    if (frame === actor.id && capabilityFor(actor.id) === "admin") return;
    throw new TeamBotForbiddenError(
      "Your administrator role could not be confirmed. Sign in again, or ask an administrator.",
    );
  }

  return {
    teamBotAccess,

    /**
     * Who owns this live Bot: their id, null when nobody does any more, undefined when this frame
     * finds no such Bot. The route asks it as `platform` to decide where an administrator's
     * unpublish runs.
     */
    async ownerOf(botId: string): Promise<string | null | undefined> {
      const [row] = await database
        .select({ ownerUserId: agentProfiles.ownerUserId })
        .from(agentProfiles)
        .where(
          and(
            eq(agentProfiles.agentId, botId),
            isNull(agentProfiles.deletedAt),
          ),
        )
        .limit(1);
      return row ? row.ownerUserId : undefined;
    },

    /**
     * Whose account a Team Bot's call to `ref` goes out on, for the person asking: always the asker
     * (规格 §5.2a). Never the owner's, whatever the owner connected and whoever made the grant: a
     * published Bot is the site's, used by strangers, and the publisher's own accounts stay theirs.
     *
     * On a Bot somebody else published, or somebody else's public Bot (`./shared-bot`), the asker's
     * own account is reached only with their consent:
     * a standing or one-time consent, or the call is refused with the card's marker and nothing is
     * sent. A server nobody connects a personal account on (a site credential reaches the same place
     * whoever asks) needs none.
     */
    credentialActorFor(actorId: string, botId: string) {
      return async (ref: string): Promise<string> => {
        if (!asksConsent(await sharedBot(database, botId), actorId))
          return actorId;
        const serverId = ref.split("/")[0] ?? "";
        /*
         * The asker's own sign-in, only with the asker's consent (I-1). Asked here without spending a
         * one-time consent: that is spent by {@link ownSignInConsent}, which the plugin store asks
         * against the very row it sends the token for, so a server marked between this read and that
         * one is still asked about (re-review N-1).
         */
        if (await reachedOnOwnSignIn(serverId)) {
          await consentOrCard(actorId, botId, serverId, { spend: false });
          return actorId;
        }
        if (!(await connectedServers(actorId)).has(serverId)) return actorId;
        await consentOrCard(actorId, botId, serverId, { spend: true });
        return actorId;
      };
    },

    /**
     * The asker's consent for a call that is about to go out on their own Microsoft sign-in, asked
     * by the plugin store against the same row it sends the token for (X6, re-review N-1).
     *
     * {@link credentialActorFor} reads the server once to decide whose account a call reaches; the
     * store reads it again to send. An admin marking the server between the two reads would have sent
     * a teammate's Entra identity out with no card. So for a marked server the consent is asked
     * here, at the send, and a one-time consent is spent here. Nothing for a Bot that is the asker's
     * own or nobody's Team Bot, where every call is the asker's anyway.
     */
    async ownSignInConsent(
      actorId: string,
      botId: string,
      serverId: string,
    ): Promise<void> {
      if (!asksConsent(await sharedBot(database, botId), actorId)) return;
      await consentOrCard(actorId, botId, serverId, { spend: true });
    },

    /**
     * For a check-in, which nobody is watching: which of this Bot's tools go out on the asker's OWN
     * account without asking them anything. Null when the Bot is theirs or nobody's Team Bot, where
     * every call already does.
     *
     * {@link credentialActorFor}'s answer, read without acting on it. That one spends a one-time
     * consent and raises a card, and both need a person present. So here a one-time consent is no (it
     * was for one call they made), no consent is no, and a standing consent, for this Bot or every
     * Bot, is yes.
     */
    async unaskedOwnAccount(
      actorId: string,
      botId: string,
    ): Promise<((ref: string) => Promise<boolean>) | null> {
      if (!asksConsent(await sharedBot(database, botId), actorId)) return null;
      return async (ref) => {
        const serverId = ref.split("/")[0] ?? "";
        const [consent] = await database
          .select({ decision: teamBotConsents.decision })
          .from(teamBotConsents)
          .where(
            and(
              eq(teamBotConsents.userId, actorId),
              eq(teamBotConsents.agentId, botId),
              eq(teamBotConsents.serverId, serverId),
            ),
          )
          .limit(1);
        if (consent?.decision === "always") return true;
        const [everyBot] = await database
          .select({ serverId: teamBotConsentDefaults.serverId })
          .from(teamBotConsentDefaults)
          .where(
            and(
              eq(teamBotConsentDefaults.userId, actorId),
              eq(teamBotConsentDefaults.serverId, serverId),
            ),
          )
          .limit(1);
        return everyBot !== undefined;
      };
    },

    /**
     * Listen for consent cards this person's turns with this Bot raise, until the returned function
     * is called; it returns them once each.
     */
    listenForConsent(
      actorId: string,
      botId: string,
    ): () => TeamBotConsentAsk[] {
      const key = `${actorId}\n${botId}`;
      const asks: TeamBotConsentAsk[] = [];
      listening.set(key, asks);
      return () => {
        if (listening.get(key) === asks) listening.delete(key);
        return asks.filter(
          (ask, index) =>
            asks.findIndex((other) => other.serverId === ask.serverId) ===
            index,
        );
      };
    },

    /**
     * Record a teammate's answer to a consent card. An answer only ever adds: "skip", which a page
     * from before 2026-12-26 still sends, gives nothing and takes nothing back, and "once" leaves a
     * standing "always" as it is. Both used to undo, unsaid, what the person had allowed on another
     * card; taking back is {@link revokeConsent}, where the page says what it does.
     */
    async consent(
      actor: AgentActor,
      botId: string,
      serverId: string,
      decision: TeamBotConsentDecision,
    ) {
      if (decision === "skip") return;
      if (!(await sharedBot(database, botId))) throw new TeamBotNotFoundError();
      if (decision === "allow_all_team_bots") {
        await database
          .insert(teamBotConsentDefaults)
          .values({ userId: actor.id, serverId })
          .onConflictDoNothing();
        return;
      }
      const value = decision === "allow_always" ? "always" : "once";
      await database
        .insert(teamBotConsents)
        .values({ userId: actor.id, agentId: botId, serverId, decision: value })
        .onConflictDoUpdate({
          target: [
            teamBotConsents.userId,
            teamBotConsents.agentId,
            teamBotConsents.serverId,
          ],
          set: { decision: value, updatedAt: new Date() },
          ...(value === "once"
            ? { setWhere: ne(teamBotConsents.decision, "always") }
            : {}),
        });
    },

    /**
     * Settings: what this person lets shared Bots use, one line per answer that still stands. An
     * unspent "once" is listed too: it would let the next call through.
     */
    async consents(actor: AgentActor): Promise<{
      consents: {
        botId: string;
        serverId: string;
        decision: "always" | "once";
      }[];
      everyBot: string[];
    }> {
      const [consents, defaults] = await Promise.all([
        database
          .select({
            botId: teamBotConsents.agentId,
            serverId: teamBotConsents.serverId,
            decision: teamBotConsents.decision,
          })
          .from(teamBotConsents)
          .where(eq(teamBotConsents.userId, actor.id))
          .orderBy(teamBotConsents.agentId, teamBotConsents.serverId),
        database
          .select({ serverId: teamBotConsentDefaults.serverId })
          .from(teamBotConsentDefaults)
          .where(eq(teamBotConsentDefaults.userId, actor.id))
          .orderBy(teamBotConsentDefaults.serverId),
      ]);
      return { consents, everyBot: defaults.map((row) => row.serverId) };
    },

    /**
     * Settings: take back one answer, for one shared Bot or, with no Bot named, the one given to
     * every shared Bot. Only this person's own rows, whatever is named.
     *
     * One answer and no more: where the other kind stands for the same app, the Bot still reaches the
     * account through it (`consentOrCard`), and the page says so. {@link revokeAppConsents} takes back
     * both.
     */
    async revokeConsent(
      actor: AgentActor,
      input: { serverId: string; botId?: string },
    ) {
      if (input.botId === undefined) {
        await database
          .delete(teamBotConsentDefaults)
          .where(
            and(
              eq(teamBotConsentDefaults.userId, actor.id),
              eq(teamBotConsentDefaults.serverId, input.serverId),
            ),
          );
        return;
      }
      await database
        .delete(teamBotConsents)
        .where(
          and(
            eq(teamBotConsents.userId, actor.id),
            eq(teamBotConsents.agentId, input.botId),
            eq(teamBotConsents.serverId, input.serverId),
          ),
        );
    },

    /**
     * Settings: no shared Bot may use this person's own account on these apps any more. The answer for
     * every shared Bot, each Bot's own, and a "once" nobody has used yet all go together, or, when any
     * of it fails, none does: half of it would leave the account open under a page saying otherwise.
     * Only this person's rows, and only these apps.
     */
    async revokeAppConsents(actor: AgentActor, serverIds: readonly string[]) {
      if (serverIds.length === 0) return;
      await database.transaction(async (tx) => {
        await tx
          .delete(teamBotConsentDefaults)
          .where(
            and(
              eq(teamBotConsentDefaults.userId, actor.id),
              inArray(teamBotConsentDefaults.serverId, [...serverIds]),
            ),
          );
        await tx
          .delete(teamBotConsents)
          .where(
            and(
              eq(teamBotConsents.userId, actor.id),
              inArray(teamBotConsents.serverId, [...serverIds]),
            ),
          );
      });
    },

    /** Settings: forget every consent this person has given any Team Bot, all of them or none. */
    async clearConsents(actor: AgentActor) {
      await database.transaction(async (tx) => {
        await tx
          .delete(teamBotConsentDefaults)
          .where(eq(teamBotConsentDefaults.userId, actor.id));
        await tx
          .delete(teamBotConsents)
          .where(eq(teamBotConsents.userId, actor.id));
      });
    },

    async publish(
      actor: AgentActor,
      botId: string,
      input: {
        audience: "team" | "people";
        emails: string[];
        groups: string[];
      },
    ) {
      // The "Team Bots" switch, here rather than only at the HTTP gate, so every caller meets it.
      // Fails closed when the controls cannot be read.
      const controls = enterpriseControls();
      if (controls) {
        const allowed = await controls
          .capabilityFor(actor.id, "teamBots")
          .catch(() => false);
        if (!allowed)
          throw new TeamBotForbiddenError(capabilityRefusal("teamBots"));
      }
      // 只有管理员能发布（规格 §5.2a）：按 `user_roles` 此刻的角色，不按会话里写的。
      if (!(await ownerIsAdmin(database, actor.id)))
        throw new TeamBotForbiddenError(PUBLISH_ADMIN_ONLY);
      const bot = await owned(actor, botId, false);
      // It works on its hirer's computer, which takes nobody else's work.
      if (bot.type === "device_acp")
        throw new TeamBotRefusedError(EXTERNAL_HIRER_ONLY);
      // Only a Bot kept under the owner's own account (or already in `team`) moves to `team`. One
      // still stamped `system` from before G01-E is the deployment's row, which the owner's frame
      // can read but never move.
      if (bot.stamp !== TEAM_TENANT && bot.stamp !== actor.id)
        throw new TeamBotRefusedError(
          "This Bot is stored with the deployment's own Bots, not under your account, so it cannot be published. Duplicate it and publish the copy.",
        );
      // A teammate cannot tell an undescribed Bot from any other, so it is not published.
      if (
        !bot.roleDescription.trim() ||
        (PLACEHOLDER_BOT_NAMES as readonly string[]).includes(
          bot.name.trim().toLowerCase(),
        )
      )
        throw new TeamBotRefusedError(
          "Give this Bot a name and a description before publishing it to your team.",
        );
      const emails = [
        ...new Set(input.emails.map((email) => email.trim().toLowerCase())),
      ].filter(Boolean);
      const people = emails.length
        ? await database
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(inArray(sql`lower(${users.email})`, emails))
        : [];
      const missing = emails.filter(
        (email) => !people.some((row) => row.email.toLowerCase() === email),
      );
      if (missing.length)
        throw new TeamBotRefusedError(
          `Nobody has signed in here as ${missing.join(", ")}.`,
        );
      const groups = [
        ...new Set(input.groups.map((group) => group.trim())),
      ].filter(Boolean);
      if (input.audience === "people" && !people.length && !groups.length)
        throw new TeamBotRefusedError(
          "Name at least one person or group, or publish to the whole team.",
        );
      await database.transaction(async (tx) => {
        /*
         * 发布出去的员工只带站点预置（规格 §5.2a）：先撤掉它身上指向主人自己的应用（`own-` 行）的授予，
         * 再搬进 `team`。授予按应用的键记（目录键，或没有目录键时行自己的编号），所以按这两样认。
         * 同一个目录键也有站点预置的，这一条一样撤掉：它原来用的是主人自己的那一行。
         */
        await revokeOwnAppGrants(tx, botId, actor.id);
        // The Bot itself first: its audience reads it through `team`, and the publication's own
        // write policy asks that the profile be the caller's `team` profile.
        if (bot.stamp !== TEAM_TENANT) await moveToTeam(tx, botId);
        const published = await tx
          .insert(teamBotPublications)
          .values({
            agentId: botId,
            publishedBy: actor.id,
            audience: input.audience,
            tenantId: TEAM_TENANT,
          })
          .onConflictDoUpdate({
            target: teamBotPublications.agentId,
            // `published_by` is a fixed link (0122 row guard); only the owner publishes anyway.
            set: { audience: input.audience },
          })
          .returning({
            agentId: teamBotPublications.agentId,
            // A row the upsert inserted has no deleting transaction yet; one it updated does.
            inserted: sql<boolean>`(xmax = 0)`,
          });
        if (published.length !== 1) throw new TeamBotNotFoundError();
        await tx
          .delete(teamBotAudience)
          .where(eq(teamBotAudience.agentId, botId));
        const rows = [
          ...people.map((person) => ({
            agentId: botId,
            kind: "user" as const,
            value: person.id,
            tenantId: TEAM_TENANT,
          })),
          ...groups.map((group) => ({
            agentId: botId,
            kind: "group" as const,
            value: group,
            tenantId: TEAM_TENANT,
          })),
        ];
        if (input.audience === "people" && rows.length)
          await tx.insert(teamBotAudience).values(rows);
        // In the same transaction: a publish that did not happen leaves no row.
        await recordAuditEvent(createAuditStore(tx as unknown as Database), {
          eventType: "team_bot.published",
          targetType: "agent",
          targetId: botId,
          actorUserId: actor.id,
          payload: {
            change: published[0]?.inserted ? "published" : "audience_changed",
            name: bot.name,
            audience: input.audience,
            // By account rather than by the address typed: an address can change hands.
            people:
              input.audience === "people"
                ? people.map((person) => person.id).sort()
                : [],
            groups: input.audience === "people" ? groups : [],
          },
        });
      });
    },

    /**
     * Teammates lose access until it is published again. Assignments wait, inert.
     *
     * Runs in the OWNER's frame (the owner, or an administrator through `adminActAsOwner`), which is
     * the only person frame the team policies let delete the rows; a private Bot then goes back to its
     * owner (`moveToOwner`), as if it had never been published. A Bot nobody owns is unpublished as
     * `platform` (`asAdminPlatform`), and only while it stays public: private and unpublished, nobody
     * could reach it again ({@link OwnerlessBotPrivateError}); deleting it is the administrator's way
     * to take it down.
     *
     * A Bot with no publication is answered as not found, from every frame and before the ownerless
     * refusal: there is nothing to take back (I9), and nothing to refuse.
     *
     * OPERATOR NOTE. No app path deletes a person's account, but an operator can, directly in the
     * database. That cascades their publications away (`published_by` ON DELETE CASCADE) and sets the
     * owner of their Bots null. A Bot they had published while it was private is left stamped `team`,
     * with no owner, private and unpublished: `xiongbao_team_bot_visible` admits nobody, it is on nobody's
     * Team Bots page, and unpublishing it answers 404 because no publication is left. It is not lost:
     * an administrator finds it on the admin agents pages (`platform`, with the capability) and
     * deletes it there, or makes it public. Better, unpublish or hand over a person's Bots before
     * deleting their account.
     */
    async unpublish(actor: AgentActor, botId: string, reason?: string) {
      const bot = await owned(actor, botId, true);
      const frame = currentTenant();
      // Anywhere else every delete below would match nothing and report success (I9).
      if (frame !== bot.ownerUserId && frame !== PLATFORM_TENANT)
        throw new TeamBotNotFoundError();
      const ownerUserId = bot.ownerUserId;
      await database.transaction(async (tx) => {
        const removed = await tx
          .delete(teamBotPublications)
          .where(eq(teamBotPublications.agentId, botId))
          .returning({
            agentId: teamBotPublications.agentId,
            audience: teamBotPublications.audience,
          });
        if (!removed.length) throw new TeamBotNotFoundError();
        // Thrown inside the transaction, so the delete above is rolled back.
        if (!ownerUserId && bot.visibility !== "public")
          throw new OwnerlessBotPrivateError(botId);
        const reached = await tx
          .delete(teamBotAudience)
          .where(eq(teamBotAudience.agentId, botId))
          .returning({
            kind: teamBotAudience.kind,
            value: teamBotAudience.value,
          });
        const named = (kind: "user" | "group") =>
          reached.filter((row) => row.kind === kind).map((row) => row.value);
        if (
          ownerUserId &&
          bot.stamp === TEAM_TENANT &&
          bot.visibility !== "public"
        )
          await moveToOwner(tx, botId, ownerUserId);
        // In this frame (the owner's, or `platform` for a Bot nobody owns), naming who did it.
        await recordAuditEvent(createAuditStore(tx as unknown as Database), {
          eventType: "team_bot.unpublished",
          targetType: "agent",
          targetId: botId,
          actorUserId: actor.id,
          // With a reason, this server's own doing and not the owner's.
          ...(reason ? { initiator: DEPLOYMENT_INITIATOR } : {}),
          payload: {
            name: bot.name,
            audience: removed[0]?.audience,
            // To whom, as `team_bot.published` has it, to publish it to them again.
            ...(reason
              ? { reason, people: named("user").sort(), groups: named("group") }
              : {}),
            owner: ownerUserId,
            // A public Bot stays reachable unpublished; a private one goes back to its owner.
            visibility: bot.visibility,
          },
        });
      });
    },

    async assign(actor: AgentActor, botId: string, groupName: string) {
      if (actor.role !== "admin")
        throw new TeamBotRefusedError("Only an admin can assign Team Bots.");
      if (!(await publication(botId)))
        throw new TeamBotRefusedError("Publish this Bot before assigning it.");
      // Asked after the publication, so a Bot this frame cannot see is still "publish it first".
      requireAssignCapability(actor);
      const group = groupName.trim();
      if (!group) throw new TeamBotRefusedError("Name a group, or * for all.");
      await database
        .insert(teamBotAssignments)
        .values({
          agentId: botId,
          groupName: group,
          assignedBy: actor.id,
          tenantId: TEAM_TENANT,
        })
        .onConflictDoNothing();
    },

    async unassign(actor: AgentActor, botId: string, groupName: string) {
      if (actor.role !== "admin")
        throw new TeamBotRefusedError(
          "Only an administrator can assign Team Bots.",
        );
      requireAssignCapability(actor);
      const removed = await database
        .delete(teamBotAssignments)
        .where(
          and(
            eq(teamBotAssignments.agentId, botId),
            eq(teamBotAssignments.groupName, groupName),
          ),
        )
        .returning({ agentId: teamBotAssignments.agentId });
      // No such assignment, or none this frame may remove: never a silent success (I9).
      if (!removed.length) throw new TeamBotNotFoundError();
    },

    /**
     * Whether this is a Team Bot somebody else published, or somebody else's public Bot (`./shared-bot`),
     * where this person's accounts need their consent.
     */
    async publishedByAnother(actorId: string, botId: string): Promise<boolean> {
      return asksConsent(await sharedBot(database, botId), actorId) !== null;
    },

    /** Whether this Bot is in this person's sidebar by assignment, which they cannot hide. */
    async isAssignedTo(actorId: string, botId: string): Promise<boolean> {
      const [row] = await database
        .select({ agentId: teamBotPublications.agentId })
        .from(teamBotPublications)
        .where(
          and(
            eq(teamBotPublications.agentId, botId),
            assignedCondition(actorId),
          ),
        )
        .limit(1);
      return Boolean(row);
    },

    /** The Team Bots this person may use, their own publications, and each one's settings. */
    async list(actor: AgentActor) {
      const rows = await database
        .select({
          id: agents.id,
          name: agents.name,
          title: agentProfiles.title,
          roleDescription: agentProfiles.roleDescription,
          ownerUserId: agentProfiles.ownerUserId,
          audience: teamBotPublications.audience,
          publishedAt: teamBotPublications.publishedAt,
          assigned: sql<boolean>`${assignedCondition(actor.id)}`,
          described: sql<boolean>`${describedForTeam}`,
        })
        .from(teamBotPublications)
        .innerJoin(agents, eq(agents.id, teamBotPublications.agentId))
        .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .where(
          and(
            isNull(agentProfiles.deletedAt),
            eq(teamBotPublications.tenantId, TEAM_TENANT),
            actor.role === "admin"
              ? undefined
              : or(
                  eq(agentProfiles.ownerUserId, actor.id),
                  teamBotAccess(actor.id, teamBotPublications.agentId),
                ),
          ),
        )
        .orderBy(agents.name);
      const ids = rows.map((row) => row.id);
      const [audience, assignments] = ids.length
        ? await Promise.all([
            database
              .select({
                agentId: teamBotAudience.agentId,
                kind: teamBotAudience.kind,
                value: teamBotAudience.value,
                email: users.email,
              })
              .from(teamBotAudience)
              .leftJoin(
                users,
                and(
                  eq(teamBotAudience.kind, "user"),
                  eq(users.id, teamBotAudience.value),
                ),
              )
              .where(inArray(teamBotAudience.agentId, ids)),
            database
              .select()
              .from(teamBotAssignments)
              .where(inArray(teamBotAssignments.agentId, ids)),
          ])
        : [[], []];
      return rows.map((row) => {
        const manages = row.ownerUserId === actor.id || actor.role === "admin";
        return {
          id: row.id,
          name: row.name,
          title: row.title,
          roleDescription: row.roleDescription,
          mine: row.ownerUserId === actor.id,
          audience: row.audience,
          publishedAt: row.publishedAt.toISOString(),
          assigned: Boolean(row.assigned),
          /** False while its name or description would leave teammates unable to tell it apart. */
          visibleToTeam: Boolean(row.described),
          // Who it reaches is the owner's and administrators' business, not every teammate's.
          ...(manages
            ? {
                people: audience
                  .filter((a) => a.agentId === row.id && a.kind === "user")
                  .map((a) => a.email ?? a.value),
                groups: audience
                  .filter((a) => a.agentId === row.id && a.kind === "group")
                  .map((a) => a.value),
                assignments: assignments
                  .filter((a) => a.agentId === row.id)
                  .map((a) => a.groupName),
              }
            : {}),
        };
      });
    },

    /**
     * The owner's own Bots that could be published, for the publish list: kept under their own
     * account or already in `team`, the only stamps `publish` moves or keeps. A Bot still stamped
     * `system` from before G01-E is left off, and so is an external employee; `publish` refuses both.
     */
    async publishable(actor: AgentActor) {
      // 只有管理员能发布（规格 §5.2a）：别人的发布列表是空的，页面上就没有发布的入口。
      if (!(await ownerIsAdmin(database, actor.id))) return [];
      return database
        .select({
          id: agents.id,
          name: agents.name,
          title: agentProfiles.title,
        })
        .from(agents)
        .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .leftJoin(
          teamBotPublications,
          eq(teamBotPublications.agentId, agents.id),
        )
        .where(
          and(
            eq(agentProfiles.ownerUserId, actor.id),
            inArray(agentProfiles.tenantId, [actor.id, TEAM_TENANT]),
            isNull(agentProfiles.deletedAt),
            isNull(teamBotPublications.agentId),
            ne(agents.type, "device_acp"),
          ),
        )
        .orderBy(agents.name);
    },
  };
}
export type TeamBots = ReturnType<typeof createTeamBots>;
