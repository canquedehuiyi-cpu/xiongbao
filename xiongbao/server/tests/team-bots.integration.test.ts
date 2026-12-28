import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { computerAccessCheck } from "../src/agents/computer-access";
import { runsIsolated } from "../src/agents/isolation";
import {
  AgentAssignedError,
  createAgentProfileStore,
} from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { setRole } from "../src/auth/roles";
import { createChannelStore } from "../src/channels/routes";
import { createThreadIdentity } from "../src/channels/thread-identity";
import {
  botOwnership,
  createComputerSeatResolver,
} from "../src/computer/computer-key";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  channels,
  intelligenceChannelMappings,
  users,
} from "../src/db/schema";
import {
  teamBotAssignments,
  teamBotAudience,
  teamBotPublications,
} from "../src/db/schema/team-bots";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { PluginRefusedError } from "../src/plugins/store";
import { teamBotAccess } from "../src/team-bots/access";
import {
  createTeamBotRoutes,
  EXPECTED_USER_HEADER,
  SESSION_ACCOUNT_CHANGED_CODE,
} from "../src/team-bots/routes";
import {
  createTeamBots,
  TEAM_BOT_CONSENT_MARKER,
  TeamBotForbiddenError,
  TeamBotNotFoundError,
  TeamBotRefusedError,
  type TeamBots,
} from "../src/team-bots/team-bots";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/**
 * Team Bots in PostgreSQL, every person acting in their own frame (G01-E P9).
 *
 * A published Bot lives in `team`, moved there by its owner when they publish it, and its
 * publication, audience and assignment rows are stamped `team`: row security shows them to exactly
 * the people the publication names. An administrator reaches Team Bots that are not theirs only
 * through the routes' admin doors (the capability `adminCapability` grants after re-reading
 * `user_roles`): assignments and the full list as `platform`, another person's unpublish in that
 * owner's frame. Only fixtures, cleanup and the stamp checks use `platform` directly.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const channelStore = createChannelStore(
  database,
  profiles,
  createThreadIdentity("test-deployment"),
);
const prefix = `team-bots-${randomUUID()}`;
const createdUsers: string[] = [];
const createdAgents: string[] = [];
const createdChannels: string[] = [];
/** Which servers each person has their own account on, for the consent rule. */
const connected = new Map<string, Set<string>>();
const teamBots = createTeamBots({
  database,
  connectedServers: async (userId) => connected.get(userId) ?? new Set(),
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});
let releaseRoleWriter: (() => Promise<void>) | undefined;

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
});

/** As a signed-in request runs: inside the person's own tenant. */
function as<T>(actor: AgentActor, work: () => T): T {
  return runAsTenant(actor.id, work);
}

/** One request to the Team Bot routes, signed in as `actor`, with the admin doors mounted. */
function teamBotRequest(
  actor: AgentActor,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  store: TeamBots = teamBots,
  extraHeaders?: Record<string, string>,
) {
  const signedIn: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", { ...actor, email: `${actor.id}@example.test` });
    await runAsTenant(actor.id, () => next());
  };
  const app = new Hono<{ Variables: AppVariables }>();
  app.route("/", createTeamBotRoutes(store, signedIn, adminScope));
  const headers =
    body === undefined && !extraHeaders
      ? undefined
      : {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...extraHeaders,
        };
  return app.request(`http://test${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(headers ? { headers } : {}),
  });
}

/** The stamps on a Bot's rows and its publication, as `platform` sees them. */
async function stampsOf(botId: string) {
  return asPlatform(async () => {
    const [agent] = await database
      .select({ tenantId: agents.tenantId })
      .from(agents)
      .where(eq(agents.id, botId));
    const [profile] = await database
      .select({ tenantId: agentProfiles.tenantId })
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, botId));
    const publications = await database
      .select({ tenantId: teamBotPublications.tenantId })
      .from(teamBotPublications)
      .where(eq(teamBotPublications.agentId, botId));
    const audience = await database
      .select({ tenantId: teamBotAudience.tenantId })
      .from(teamBotAudience)
      .where(eq(teamBotAudience.agentId, botId));
    const assignments = await database
      .select({ tenantId: teamBotAssignments.tenantId })
      .from(teamBotAssignments)
      .where(eq(teamBotAssignments.agentId, botId));
    return {
      agent: agent?.tenantId,
      profile: profile?.tenantId,
      publications: publications.map((row) => row.tenantId),
      audience: audience.map((row) => row.tenantId),
      assignments: assignments.map((row) => row.tenantId),
    };
  });
}

/** Publish as the owner does: in the owner's own frame. */
function publish(
  owner: AgentActor,
  botId: string,
  input: { audience: "team" | "people"; emails: string[]; groups: string[] },
) {
  return as(owner, () => teamBots.publish(owner, botId, input));
}

afterEach(async () => {
  // Cleanup spans several people's rows, which only the platform reaches.
  await runAsTenant("platform", async () => {
    for (const id of createdChannels.splice(0)) {
      await database
        .delete(intelligenceChannelMappings)
        .where(eq(intelligenceChannelMappings.channelId, id));
      await database.delete(channels).where(eq(channels.id, id));
    }
    const ids = createdAgents.splice(0);
    if (ids.length) {
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, ids));
      await database.delete(agents).where(inArray(agents.id, ids));
    }
    for (const id of createdUsers.splice(0))
      await database.delete(users).where(eq(users.id, id));
  });
  connected.clear();
});
afterAll(async () => {
  await releaseRoleWriter?.();
  await database.$client.close();
});

async function person(
  role: AgentActor["role"] = "user",
  groups: string[] = [],
): Promise<AgentActor & { email: string }> {
  const id = `${prefix}-user-${randomUUID()}`;
  const email = `${id}@example.test`;
  await runAsTenant(id, () =>
    database.insert(users).values({ id, email, name: "Team Bot Test", groups }),
  );
  createdUsers.push(id);
  // `user_roles` is what the admin doors re-read; a session's role alone opens nothing.
  await asPlatform(() => setRole(database, id, role));
  return { id, role, email };
}
async function privateBot(owner: AgentActor, roleDescription = "Answers.") {
  const profile = await as(owner, () =>
    profileStore().create(owner, {
      name: "Release Helper",
      title: "Releases",
      roleDescription,
      visibility: "private",
    }),
  );
  createdAgents.push(profile.id);
  return profile.id;
}
const profileStore = () => profiles;

describe("Team Bots in PostgreSQL", () => {
  test("a teammate chats with a Team Bot but cannot watch or drive its owner's computer", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const admin = await person("admin");
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    // The teammate can see and use the Bot...
    expect(
      await as(teammate, () => profiles.get(teammate, bot)),
    ).not.toBeNull();
    // ...but the computer, which carries the owner's signed-in browser, stays with the owner.
    const mayUseComputer = computerAccessCheck(profiles);
    expect(await as(teammate, () => mayUseComputer(teammate, bot))).toBe(false);
    expect(await as(owner, () => mayUseComputer(owner, bot))).toBe(true);
    expect(await as(admin, () => mayUseComputer(admin, bot))).toBe(true);
    // The check the computer routes were given before: seeing the Bot was enough.
    const canUseBot = async (actor: AgentActor, botId: string) =>
      (await as(actor, () => profiles.get(actor, botId))) !== null;
    expect(await canUseBot(teammate, bot)).toBe(true);
  });

  test("the owner's Team Bot runs on the owner's own computer, carrying its old login", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    const seats = createComputerSeatResolver({
      runsIsolated: (botId) => runsIsolated(database, botId),
      bot: botOwnership(database),
      canIsolate: true,
    });
    // The owner, whose computer it is: their own, and the Bot's profile from before is theirs.
    // Each asked in the frame of the person whose run it is.
    expect(await as(owner, () => seats.seatFor(bot, owner.id))).toEqual({
      botId: bot,
      key: { kind: "person", personId: owner.id },
      inheritsProfile: true,
    });
    // Teammates still get no computer: the access check above refuses them before any seat is
    // asked for. Were one asked, it would be their own and never inherit the owner's login.
    expect(await as(teammate, () => seats.seatFor(bot, teammate.id))).toEqual({
      botId: bot,
      key: { kind: "person", personId: teammate.id },
    });
  });

  test("publishing reaches the team, named people or groups, and unpublishing takes it away", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const engineer = await person("user", ["eng"]);
    const bot = await privateBot(owner);
    const get = (actor: AgentActor) =>
      as(actor, () => profiles.get(actor, bot));
    expect(await get(teammate)).toBeNull();
    expect(await stampsOf(bot)).toMatchObject({
      agent: owner.id,
      profile: owner.id,
    });

    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    expect(await get(teammate)).not.toBeNull();
    expect(await get(engineer)).not.toBeNull();
    // Somebody else's to a teammate, so their accounts need consent; never to its owner.
    expect(
      await as(teammate, () => teamBots.publishedByAnother(teammate.id, bot)),
    ).toBe(true);
    expect(
      await as(owner, () => teamBots.publishedByAnother(owner.id, bot)),
    ).toBe(false);
    // Published, the Bot and its publication live in `team` (G01-E P9).
    expect(await stampsOf(bot)).toEqual({
      agent: TEAM_TENANT,
      profile: TEAM_TENANT,
      publications: [TEAM_TENANT],
      audience: [],
      assignments: [],
    });

    await publish(owner, bot, {
      audience: "people",
      emails: [teammate.email.toUpperCase()],
      groups: [],
    });
    expect(await get(teammate)).not.toBeNull();
    expect(await get(engineer)).toBeNull();
    expect((await stampsOf(bot)).audience).toEqual([TEAM_TENANT]);

    await publish(owner, bot, {
      audience: "people",
      emails: [],
      groups: ["eng"],
    });
    expect(await get(teammate)).toBeNull();
    expect(await get(engineer)).not.toBeNull();

    await as(owner, () => teamBots.unpublish(owner, bot));
    expect(await get(engineer)).toBeNull();
    expect(
      await as(teammate, () => teamBots.publishedByAnother(teammate.id, bot)),
    ).toBe(false);
    // Unpublished, a private Bot goes back to its owner, with nothing of the roster left behind.
    expect(await stampsOf(bot)).toEqual({
      agent: owner.id,
      profile: owner.id,
      publications: [],
      audience: [],
      assignments: [],
    });
    expect(await get(owner)).not.toBeNull();
    // Only the owner publishes, and an undescribed Bot is not published at all.
    await expect(
      as(teammate, () =>
        teamBots.publish(teammate, bot, {
          audience: "team",
          emails: [],
          groups: [],
        }),
      ),
    ).rejects.toThrow();
    const bare = await privateBot(owner, "  ");
    await expect(
      publish(owner, bare, {
        audience: "team",
        emails: [],
        groups: [],
      }),
    ).rejects.toThrow(TeamBotRefusedError);
    // Neither refusal moved anything.
    expect((await stampsOf(bot)).profile).toBe(owner.id);
    expect((await stampsOf(bare)).profile).toBe(owner.id);
  });

  test("a teammate in the audience reads the publication; one outside it cannot select the Bot at all", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const outsider = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "people",
      emails: [teammate.email],
      groups: [],
    });
    const seen = (actor: AgentActor) =>
      as(actor, async () => ({
        agents: (
          await database
            .select({ id: agents.id })
            .from(agents)
            .where(eq(agents.id, bot))
        ).length,
        profiles: (
          await database
            .select({ id: agentProfiles.agentId })
            .from(agentProfiles)
            .where(eq(agentProfiles.agentId, bot))
        ).length,
        publications: (
          await database
            .select({ id: teamBotPublications.agentId })
            .from(teamBotPublications)
            .where(eq(teamBotPublications.agentId, bot))
        ).length,
        access: (
          await database
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.id, bot), teamBotAccess(actor.id, agents.id)))
        ).length,
      }));
    expect(await seen(teammate)).toEqual({
      agents: 1,
      profiles: 1,
      publications: 1,
      access: 1,
    });
    expect(await seen(outsider)).toEqual({
      agents: 0,
      profiles: 0,
      publications: 0,
      access: 0,
    });
    // The owner manages it and sees the audience; a teammate sees neither the roster nor the switch.
    const mine = await as(owner, () => teamBots.list(owner));
    expect(mine.find((row) => row.id === bot)).toMatchObject({
      mine: true,
      people: [teammate.email],
    });
    const theirs = await as(teammate, () => teamBots.list(teammate));
    expect(theirs.find((row) => row.id === bot)).not.toHaveProperty("people");
    expect(
      (await as(outsider, () => teamBots.list(outsider))).find(
        (row) => row.id === bot,
      ),
    ).toBeUndefined();
  });

  test("a teammate's chat is private from the owner, and the Bot can join the teammate's group", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    const chat = await as(teammate, () => channelStore.create(teammate, [bot]));
    createdChannels.push(chat.id);
    expect(
      await as(teammate, () => channelStore.get(teammate, chat.id)),
    ).not.toBeNull();
    expect(await as(owner, () => channelStore.get(owner, chat.id))).toBeNull();

    const own = await privateBot(teammate);
    const group = await as(teammate, () =>
      channelStore.create(teammate, [bot, own]),
    );
    createdChannels.push(group.id);
    expect(group.agentIds.sort()).toEqual([bot, own].sort());
  });

  test("an administrator's assignment reaches a group's sidebars and cannot be hidden", async () => {
    const owner = await person("admin");
    const admin = await person("admin");
    const member = await person("user", ["support"]);
    const outsider = await person();
    const bot = await privateBot(owner);
    await expect(
      as(admin, () => teamBots.assign(admin, bot, "support")),
    ).rejects.toThrow(TeamBotRefusedError);
    // The same refusal through the admin page, before anything is published.
    expect(
      (
        await teamBotRequest(admin, "POST", `/${bot}/assignments`, {
          group: "support",
        })
      ).status,
    ).toBe(400);
    await publish(owner, bot, {
      audience: "people",
      emails: [],
      groups: ["nobody"],
    });
    await expect(
      as(member, () => teamBots.assign(member, bot, "support")),
    ).rejects.toThrow(TeamBotRefusedError);
    expect(
      (
        await teamBotRequest(member, "POST", `/${bot}/assignments`, {
          group: "support",
        })
      ).status,
    ).toBe(400);
    // The administrator is not in the audience: their own frame cannot see the publication...
    await expect(
      as(admin, () => teamBots.assign(admin, bot, "support")),
    ).rejects.toThrow(TeamBotRefusedError);
    // ...and a raw assignment from it is refused without the capability, whatever its stamp: an
    // own-tenant row would hold the (Bot, group) key and make the real assignment do nothing (0126).
    for (const tenantId of [TEAM_TENANT, admin.id])
      await expect(
        as(admin, async () => {
          await database.insert(teamBotAssignments).values({
            agentId: bot,
            groupName: "support",
            assignedBy: admin.id,
            tenantId,
          });
        }),
      ).rejects.toThrow();
    // The admin page assigns, holding the capability.
    expect(
      (
        await teamBotRequest(admin, "POST", `/${bot}/assignments`, {
          group: "support",
        })
      ).status,
    ).toBe(204);
    expect((await stampsOf(bot)).assignments).toEqual([TEAM_TENANT]);
    expect(await as(member, () => teamBots.isAssignedTo(member.id, bot))).toBe(
      true,
    );
    expect(
      await as(outsider, () => teamBots.isAssignedTo(outsider.id, bot)),
    ).toBe(false);
    expect(await as(member, () => profiles.get(member, bot))).not.toBeNull();
    expect(await as(outsider, () => profiles.get(outsider, bot))).toBeNull();
    await expect(
      as(member, () => profiles.setHidden(member, bot, true)),
    ).rejects.toThrow(AgentAssignedError);
    const listed = await as(member, () => teamBots.list(member));
    expect(listed.find((row) => row.id === bot)).toMatchObject({
      assigned: true,
    });
    expect(listed.find((row) => row.id === bot)).not.toHaveProperty("people");
    // The admin page lists it with its roster, though the administrator is in no audience.
    const page = (await (await teamBotRequest(admin, "GET", "/")).json()) as {
      teamBots: { id: string; assignments?: string[] }[];
    };
    expect(page.teamBots.find((row) => row.id === bot)).toMatchObject({
      assignments: ["support"],
    });

    // And takes it back.
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/assignments/support`))
        .status,
    ).toBe(204);
    expect(await as(member, () => teamBots.isAssignedTo(member.id, bot))).toBe(
      false,
    );
    expect(await as(member, () => profiles.get(member, bot))).toBeNull();
  });

  test("a stranger cannot squat an unpublished Bot's publication, audience or assignment key", async () => {
    /*
     * The roster tables are keyed by agent id. A row a stranger stamped with their own tenant used to
     * be accepted, grant nothing, and still hold the key: the owner's publish then failed on a row
     * the owner can neither see nor delete, and an administrator's assignment of the same group did
     * nothing at all (ON CONFLICT DO NOTHING). Since 0126 the stranger's rows are refused, so the
     * owner's publish and the administrator's assignment go through.
     */
    const owner = await person("admin");
    const stranger = await person();
    const admin = await person("admin");
    const member = await person("user", ["support"]);
    const bot = await privateBot(owner);
    const squats = [
      () =>
        database.insert(teamBotPublications).values({
          agentId: bot,
          publishedBy: stranger.id,
          audience: "team",
          tenantId: stranger.id,
        }),
      () =>
        database.insert(teamBotAudience).values({
          agentId: bot,
          kind: "user",
          value: member.id,
          tenantId: stranger.id,
        }),
      () =>
        database.insert(teamBotAssignments).values({
          agentId: bot,
          groupName: "support",
          assignedBy: stranger.id,
          tenantId: stranger.id,
        }),
    ];
    for (const squat of squats) {
      await expect(
        as(stranger, async () => {
          await squat();
        }),
      ).rejects.toThrow();
    }
    expect(await stampsOf(bot)).toEqual({
      agent: owner.id,
      profile: owner.id,
      publications: [],
      audience: [],
      assignments: [],
    });

    await publish(owner, bot, {
      audience: "people",
      emails: [member.email],
      groups: [],
    });
    expect(
      (
        await teamBotRequest(admin, "POST", `/${bot}/assignments`, {
          group: "support",
        })
      ).status,
    ).toBe(204);
    expect(await stampsOf(bot)).toEqual({
      agent: TEAM_TENANT,
      profile: TEAM_TENANT,
      publications: [TEAM_TENANT],
      audience: [TEAM_TENANT],
      assignments: [TEAM_TENANT],
    });
    expect(await as(member, () => profiles.get(member, bot))).not.toBeNull();
    expect(await as(member, () => teamBots.isAssignedTo(member.id, bot))).toBe(
      true,
    );
    // Once it is `team`, the stranger still writes nothing next to it.
    for (const squat of squats) {
      await expect(
        as(stranger, async () => {
          await squat();
        }),
      ).rejects.toThrow();
    }
    expect(await as(stranger, () => profiles.get(stranger, bot))).toBeNull();
  });

  test("an administrator unpublishes another person's Bot in the owner's frame, and the owner keeps it", async () => {
    const owner = await person("admin");
    const admin = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    expect(
      await as(teammate, () => profiles.get(teammate, bot)),
    ).not.toBeNull();

    // From the administrator's own frame the rows are not theirs to delete: refused, nothing changes.
    await expect(
      as(admin, () => teamBots.unpublish(admin, bot)),
    ).rejects.toThrow(TeamBotNotFoundError);
    expect((await stampsOf(bot)).publications).toEqual([TEAM_TENANT]);
    // A person who is not the owner is refused by the route as well.
    expect(
      (await teamBotRequest(teammate, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);
    expect((await stampsOf(bot)).publications).toEqual([TEAM_TENANT]);

    // The admin page: in the owner's frame, so the Bot goes back to its owner, private.
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/publication`)).status,
    ).toBe(204);
    expect(await stampsOf(bot)).toEqual({
      agent: owner.id,
      profile: owner.id,
      publications: [],
      audience: [],
      assignments: [],
    });
    expect(await as(teammate, () => profiles.get(teammate, bot))).toBeNull();
    expect(await as(owner, () => profiles.get(owner, bot))).toMatchObject({
      ownerUserId: owner.id,
      visibility: "private",
    });
    // The owner may publish it again.
    expect(
      (await as(owner, () => teamBots.publishable(owner))).map((row) => row.id),
    ).toContain(bot);
  });

  test("the Bot never reaches the owner's accounts, and a teammate's own only with consent", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "team",
      emails: [],
      groups: [],
    });
    connected.set(owner.id, new Set(["github"]));
    connected.set(teammate.id, new Set(["github", "gmail"]));
    const ask = teamBots.credentialActorFor(teammate.id, bot);
    // A teammate's call runs in the teammate's frame.
    const as_ = (ref: string) => as(teammate, () => ask(ref));
    // 规格 §5.2a：发布出去的员工不借发布者的账号。主人连了 GitHub 也一样，队友用的是自己的，要先同意。
    await expect(as_("github/search")).rejects.toThrow(TEAM_BOT_CONSENT_MARKER);
    expect(await as_("shared-docs/search")).toBe(teammate.id);
    expect(
      await as(owner, () =>
        teamBots.credentialActorFor(owner.id, bot)("gmail/send"),
      ),
    ).toBe(owner.id);

    const refusal = await as_("gmail/send").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PluginRefusedError);
    expect((refusal as Error).message).toStartWith(TEAM_BOT_CONSENT_MARKER);

    const consent = (decision: Parameters<typeof teamBots.consent>[3]) =>
      as(teammate, () => teamBots.consent(teammate, bot, "gmail", decision));
    await consent("allow_once");
    expect(await as_("gmail/send")).toBe(teammate.id);
    await expect(as_("gmail/send")).rejects.toThrow(PluginRefusedError);

    await consent("allow_always");
    expect(await as_("gmail/send")).toBe(teammate.id);
    expect(await as_("gmail/read")).toBe(teammate.id);
    // 「暂不」和再点一次「允许一次」都不会悄悄收走在别处给的「一直允许」；收回要在「审批与安全」里明说。
    for (const later of ["skip", "allow_once"] as const) {
      await consent(later);
      expect(await as_("gmail/send")).toBe(teammate.id);
      expect(await as_("gmail/read")).toBe(teammate.id);
    }
    await as(teammate, () =>
      teamBots.revokeConsent(teammate, { serverId: "gmail", botId: bot }),
    );
    await expect(as_("gmail/send")).rejects.toThrow(PluginRefusedError);
    // 什么都没给过时，「暂不」也什么都不给。
    await consent("skip");
    await expect(as_("gmail/send")).rejects.toThrow(PluginRefusedError);
    // 给过一次再给一直，就是一直。
    await consent("allow_once");
    await consent("allow_always");
    expect(await as_("gmail/send")).toBe(teammate.id);
    expect(await as_("gmail/send")).toBe(teammate.id);
    await as(teammate, () => teamBots.clearConsents(teammate));
    await expect(as_("gmail/send")).rejects.toThrow(PluginRefusedError);
  });
  test("the consents that still stand are listed to the person who gave them, and each can be taken back alone", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const other = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, { audience: "team", emails: [], groups: [] });
    for (const who of [teammate, other])
      connected.set(who.id, new Set(["github", "gmail"]));
    const listed = async (who: typeof teammate) => {
      const response = await teamBotRequest(who, "GET", "/consents");
      expect(response.status).toBe(200);
      return response.json();
    };
    const revoke = (who: typeof teammate, body: unknown) =>
      teamBotRequest(who, "POST", "/consents/revoke", body);
    const call = (who: typeof teammate, ref: string) =>
      as(who, () => teamBots.credentialActorFor(who.id, bot)(ref));

    expect(await listed(teammate)).toEqual({ consents: [], everyBot: [] });
    await as(teammate, () =>
      teamBots.consent(teammate, bot, "gmail", "allow_always"),
    );
    await as(teammate, () =>
      teamBots.consent(teammate, bot, "github", "allow_once"),
    );
    await as(other, () =>
      teamBots.consent(other, bot, "gmail", "allow_always"),
    );
    expect(await listed(teammate)).toEqual({
      consents: [
        { botId: bot, serverId: "github", decision: "once" },
        { botId: bot, serverId: "gmail", decision: "always" },
      ],
      everyBot: [],
    });

    // One is taken back; the other answer, and the other person's, still stand.
    expect(
      (await revoke(teammate, { serverId: "gmail", botId: bot })).status,
    ).toBe(204);
    await expect(call(teammate, "gmail/send")).rejects.toThrow(
      PluginRefusedError,
    );
    expect(await call(other, "gmail/send")).toBe(other.id);
    expect(await call(teammate, "github/search")).toBe(teammate.id);
    // The "once" is spent by that call, so it is no longer listed.
    expect(await listed(teammate)).toEqual({ consents: [], everyBot: [] });

    // The answer for every shared Bot is its own line, and is taken back without naming a Bot.
    await as(teammate, () =>
      teamBots.consent(teammate, bot, "gmail", "allow_all_team_bots"),
    );
    expect((await listed(teammate)).everyBot).toEqual(["gmail"]);
    expect((await revoke(teammate, { serverId: "gmail" })).status).toBe(204);
    expect((await listed(teammate)).everyBot).toEqual([]);

    // Anything else in the body is refused rather than ignored.
    expect(
      (await revoke(teammate, { serverId: "gmail", userId: other.id })).status,
    ).toBe(400);
    expect(await call(other, "gmail/send")).toBe(other.id);
  });

  /** A teammate, two shared Bots, and another teammate whose own answers must never move. */
  async function twoSharedBots() {
    const owner = await person("admin");
    const [teammate, other] = [await person(), await person()];
    const [first, second] = [await privateBot(owner), await privateBot(owner)];
    for (const bot of [first, second])
      await publish(owner, bot, { audience: "team", emails: [], groups: [] });
    for (const who of [teammate, other])
      connected.set(who.id, new Set(["github", "gmail"]));
    const allow = (
      who: typeof teammate,
      bot: string,
      app: string,
      decision: Parameters<typeof teamBots.consent>[3],
    ) => as(who, () => teamBots.consent(who, bot, app, decision));
    const call = (who: typeof teammate, bot: string, ref = "gmail/send") =>
      as(who, () => teamBots.credentialActorFor(who.id, bot)(ref));
    const asks = (who: typeof teammate, bot: string, ref?: string) =>
      expect(call(who, bot, ref)).rejects.toThrow(TEAM_BOT_CONSENT_MARKER);
    const revoke = async (body: unknown, rest = "") =>
      (await teamBotRequest(teammate, "POST", `/consents/revoke${rest}`, body))
        .status;
    return { teammate, other, first, second, allow, call, asks, revoke };
  }

  test("two answers for one app: whichever is taken back first, the other still lets the Bot through, and only without both is the person asked", async () => {
    const { teammate, first, second, allow, call, asks, revoke } =
      await twoSharedBots();
    const everyBot = { serverId: "gmail" };
    const thisBot = { serverId: "gmail", botId: first };
    for (const order of [
      [thisBot, everyBot],
      [everyBot, thisBot],
    ]) {
      await allow(teammate, first, "gmail", "allow_always");
      await allow(teammate, second, "gmail", "allow_all_team_bots");
      expect(await revoke(order[0])).toBe(204);
      expect(await call(teammate, first)).toBe(teammate.id);
      // The answer for every Bot reaches the one nobody answered for; the answer for one does not.
      if (order[0] === everyBot) await asks(teammate, second);
      else expect(await call(teammate, second)).toBe(teammate.id);
      expect(await revoke(order[1])).toBe(204);
      await asks(teammate, first);
      await asks(teammate, second);
    }
  });

  test("one app is taken back whole: every Bot's answer, each Bot's own and an unused once, and no other app's or person's", async () => {
    const { teammate, other, first, second, allow, call, asks, revoke } =
      await twoSharedBots();
    await allow(teammate, first, "gmail", "allow_always");
    await allow(teammate, second, "gmail", "allow_once");
    await allow(teammate, first, "gmail", "allow_all_team_bots");
    await allow(teammate, first, "github", "allow_always");
    await allow(other, first, "gmail", "allow_always");
    await allow(other, second, "gmail", "allow_all_team_bots");
    // Under the answer for every Bot a once is not spent, so it outlives that answer.
    expect(await call(teammate, second)).toBe(teammate.id);
    const listed = async (who: typeof teammate) =>
      (await teamBotRequest(who, "GET", "/consents")).json();
    expect((await listed(teammate)).consents).toContainEqual({
      botId: second,
      serverId: "gmail",
      decision: "once",
    });
    const others = await listed(other);

    expect(await revoke({ serverIds: ["gmail"] }, "-app")).toBe(204);
    expect(await listed(teammate)).toEqual({
      consents: [{ botId: first, serverId: "github", decision: "always" }],
      everyBot: [],
    });
    await asks(teammate, first);
    await asks(teammate, second);
    expect(await call(teammate, first, "github/search")).toBe(teammate.id);
    expect(await listed(other)).toEqual(others);
    expect(await call(other, first)).toBe(other.id);
    // Again, with nothing left, is not an error; naming no app, or a person, is.
    expect(await revoke({ serverIds: ["gmail"] }, "-app")).toBe(204);
    expect(await revoke({ serverIds: [] }, "-app")).toBe(400);
    expect(
      await revoke({ serverIds: ["gmail"], userId: other.id }, "-app"),
    ).toBe(400);
  });

  test("expected account header guards consent revoke, revoke-app, and clear without breaking legacy callers", async () => {
    const { teammate, other, first, allow, call } = await twoSharedBots();
    await allow(teammate, first, "gmail", "allow_always");
    await allow(teammate, first, "github", "allow_always");
    await allow(teammate, first, "gmail", "allow_all_team_bots");
    await allow(other, first, "gmail", "allow_always");
    const listed = async (who: typeof teammate) =>
      (await teamBotRequest(who, "GET", "/consents")).json();
    const teammateBefore = await listed(teammate);
    const otherBefore = await listed(other);

    // Mismatched expected account: refused with 409 on all 3 endpoints, zero DB writes.
    for (const [method, path, body] of [
      ["POST", "/consents/revoke", { serverId: "gmail", botId: first }],
      ["POST", "/consents/revoke-app", { serverIds: ["gmail"] }],
      ["DELETE", "/consents", undefined],
    ] as const) {
      const refused = await teamBotRequest(
        other,
        method,
        path,
        body,
        teamBots,
        { [EXPECTED_USER_HEADER]: teammate.id },
      );
      expect(refused.status).toBe(409);
      expect((await refused.json()) as { code?: string }).toMatchObject({
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });
      expect(await listed(teammate)).toEqual(teammateBefore);
      expect(await listed(other)).toEqual(otherBefore);
    }

    // Blank / oversized header: refused with 400, zero DB writes.
    for (const bad of ["", "   ", "a".repeat(201)]) {
      const refused = await teamBotRequest(
        teammate,
        "DELETE",
        "/consents",
        undefined,
        teamBots,
        { [EXPECTED_USER_HEADER]: bad },
      );
      expect(refused.status).toBe(400);
      expect(await listed(teammate)).toEqual(teammateBefore);
    }

    // Matching expected account: proceeds normally and touches only the session actor.
    const matched = await teamBotRequest(
      teammate,
      "POST",
      "/consents/revoke",
      { serverId: "gmail", botId: first },
      teamBots,
      { [EXPECTED_USER_HEADER]: teammate.id },
    );
    expect(matched.status).toBe(204);
    expect(await call(other, first)).toBe(other.id);
    expect((await listed(teammate)).everyBot).toEqual(["gmail"]);

    // Legacy callers omitting the header remain compatible and act only on the session actor.
    expect(
      (
        await teamBotRequest(teammate, "POST", "/consents/revoke-app", {
          serverIds: ["gmail"],
        })
      ).status,
    ).toBe(204);
    expect((await listed(teammate)).everyBot).toEqual([]);
    expect(await listed(other)).toEqual(otherBefore);
    expect((await teamBotRequest(teammate, "DELETE", "/consents")).status).toBe(
      204,
    );
    expect(await listed(teammate)).toEqual({ consents: [], everyBot: [] });
    expect(await listed(other)).toEqual(otherBefore);
  });

  test("taking an app back whole, or everything, that fails half way takes back nothing and says it failed", async () => {
    const { teammate, first, allow } = await twoSharedBots();
    await allow(teammate, first, "gmail", "allow_always");
    await allow(teammate, first, "gmail", "allow_all_team_bots");
    // The first delete goes through inside the transaction; the second one does not.
    const halfway = createTeamBots({
      database: new Proxy(database, {
        get(target, key) {
          if (key !== "transaction") return Reflect.get(target, key, target);
          return (work: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) => {
              let deletes = 0;
              return work(
                new Proxy(tx, {
                  get(inner, name) {
                    if (name === "delete" && ++deletes > 1)
                      throw new Error("the database went away");
                    const value = Reflect.get(inner, name, inner);
                    return typeof value === "function"
                      ? value.bind(inner)
                      : value;
                  },
                }),
              );
            });
        },
      }),
      connectedServers: async (userId) => connected.get(userId) ?? new Set(),
    });
    const before = await (
      await teamBotRequest(teammate, "GET", "/consents")
    ).json();
    expect(before.consents).toHaveLength(1);
    expect(before.everyBot).toEqual(["gmail"]);
    for (const [method, path, body] of [
      ["POST", "/consents/revoke-app", { serverIds: ["gmail"] }],
      ["DELETE", "/consents", undefined],
    ] as const) {
      const failed = await teamBotRequest(
        teammate,
        method,
        path,
        body,
        halfway,
      );
      expect(failed.status).toBe(500);
      expect(
        await (await teamBotRequest(teammate, "GET", "/consents")).json(),
      ).toEqual(before);
    }
  });

  test("always allow for all Team Bots, and a Bot nobody described stays hidden", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const first = await privateBot(owner);
    const second = await privateBot(owner);
    for (const bot of [first, second])
      await publish(owner, bot, {
        audience: "team",
        emails: [],
        groups: [],
      });
    connected.set(teammate.id, new Set(["gmail"]));
    const ask = (bot: string) =>
      as(teammate, () =>
        teamBots.credentialActorFor(teammate.id, bot)("gmail/send"),
      );
    await expect(ask(second)).rejects.toThrow(PluginRefusedError);
    await as(teammate, () =>
      teamBots.consent(teammate, first, "gmail", "allow_all_team_bots"),
    );
    expect(await ask(second)).toBe(teammate.id);
    await as(teammate, () => teamBots.clearConsents(teammate));
    await expect(ask(second)).rejects.toThrow(PluginRefusedError);

    // A published Bot whose description was later emptied, or that still has a placeholder name,
    // is invisible to teammates and says so to its owner. The owner edits their own `team` rows.
    expect(
      await as(teammate, () => profiles.get(teammate, first)),
    ).not.toBeNull();
    await as(owner, () =>
      database
        .update(agentProfiles)
        .set({ roleDescription: "" })
        .where(eq(agentProfiles.agentId, first)),
    );
    expect(await as(teammate, () => profiles.get(teammate, first))).toBeNull();
    await as(owner, () =>
      database
        .update(agents)
        .set({ name: "New Bot" })
        .where(eq(agents.id, second)),
    );
    expect(await as(teammate, () => profiles.get(teammate, second))).toBeNull();
    const own = await as(owner, () => teamBots.list(owner));
    expect(own.find((row) => row.id === first)?.visibleToTeam).toBe(false);
    const placeholder = await privateBot(owner);
    await as(owner, () =>
      database
        .update(agents)
        .set({ name: "Untitled" })
        .where(eq(agents.id, placeholder)),
    );
    await expect(
      publish(owner, placeholder, {
        audience: "team",
        emails: [],
        groups: [],
      }),
    ).rejects.toThrow(TeamBotRefusedError);
  });

  test("an administrator whose role was taken away cannot assign or unassign, and is told so", async () => {
    /*
     * The session still says admin; `user_roles` no longer does, so the route's admin door
     * (`adminCapability`, which re-reads the role from the table) grants nothing and the call runs in
     * their own frame without the capability. Before, the assignment failed on row security with a
     * 500 that echoed the SQL, and the unassignment matched nothing and answered 204 (I9).
     */
    const owner = await person("admin");
    const admin = await person("admin");
    const demoted = { ...(await person("user")), role: "admin" as const };
    const member = await person("user", ["support"]);
    const bot = await privateBot(owner);
    await publish(owner, bot, { audience: "team", emails: [], groups: [] });

    const refusedAssign = await teamBotRequest(
      demoted,
      "POST",
      `/${bot}/assignments`,
      { group: "support" },
    );
    expect(refusedAssign.status).toBe(403);
    const assignBody = await refusedAssign.text();
    expect(assignBody).toContain("could not be confirmed");
    expect(assignBody).not.toContain("team_bot_assignments");
    expect((await stampsOf(bot)).assignments).toEqual([]);
    await expect(
      as(demoted, () => teamBots.assign(demoted, bot, "support")),
    ).rejects.toThrow(TeamBotForbiddenError);
    expect((await stampsOf(bot)).assignments).toEqual([]);

    // The administrator who holds the role assigns; the demoted one cannot take it back.
    expect(
      (
        await teamBotRequest(admin, "POST", `/${bot}/assignments`, {
          group: "support",
        })
      ).status,
    ).toBe(204);
    expect(
      (await teamBotRequest(demoted, "DELETE", `/${bot}/assignments/support`))
        .status,
    ).toBe(403);
    await expect(
      as(demoted, () => teamBots.unassign(demoted, bot, "support")),
    ).rejects.toThrow(TeamBotForbiddenError);
    expect((await stampsOf(bot)).assignments).toEqual([TEAM_TENANT]);
    expect(await as(member, () => teamBots.isAssignedTo(member.id, bot))).toBe(
      true,
    );

    // An unassignment that removes nothing says so, even for the administrator with the role.
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/assignments/nobody`))
        .status,
    ).toBe(404);
    expect((await stampsOf(bot)).assignments).toEqual([TEAM_TENANT]);
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/assignments/support`))
        .status,
    ).toBe(204);
    expect((await stampsOf(bot)).assignments).toEqual([]);
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/assignments/support`))
        .status,
    ).toBe(404);
  });

  test("a failure that is not the Team Bots' own answer is logged, not sent to the browser", async () => {
    const someone = await person();
    const failing: TeamBots = {
      ...teamBots,
      list: async () => {
        throw new Error(
          'Failed query: select * from "team_bot_publications" params: secret-param',
        );
      },
    };
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      const response = await teamBotRequest(
        someone,
        "GET",
        "/",
        undefined,
        failing,
      );
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toContain("Failed query");
      expect(body).not.toContain("secret-param");
      expect(JSON.parse(body)).toEqual({
        error: "Team Bots are unavailable right now. Try again.",
      });
    } finally {
      console.error = original;
    }
    expect(JSON.stringify(logged)).toContain("secret-param");
  });

  test("unpublishing a Bot that is not published answers not found, for its owner and the admin page", async () => {
    const owner = await person("admin");
    const admin = await person("admin");
    const bot = await privateBot(owner);
    expect(
      (await teamBotRequest(owner, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);
    await expect(
      as(owner, () => teamBots.unpublish(owner, bot)),
    ).rejects.toThrow(TeamBotNotFoundError);
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);
    expect(await stampsOf(bot)).toEqual({
      agent: owner.id,
      profile: owner.id,
      publications: [],
      audience: [],
      assignments: [],
    });
    // Published and unpublished once, a second unpublish finds nothing either.
    await publish(owner, bot, { audience: "team", emails: [], groups: [] });
    expect(
      (await teamBotRequest(owner, "DELETE", `/${bot}/publication`)).status,
    ).toBe(204);
    expect(
      (await teamBotRequest(owner, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);
    expect((await stampsOf(bot)).profile).toBe(owner.id);
  });

  test("a Bot still stamped system is not offered for publishing, and publishing it is refused", async () => {
    /*
     * A Bot written before G01-E by code with no frame carries the `system` stamp though a person
     * owns it. The owner's frame reads it (a `system` catalogue row) but cannot move it to `team`,
     * so publishing used to fail inside the move with a 500. It is left off the publish list, and
     * publishing it says why and what to do.
     */
    const owner = await person("admin");
    const legacy = `${prefix}-legacy-${randomUUID()}`;
    await asPlatform(async () => {
      await database.insert(agents).values({
        id: legacy,
        name: "Legacy Helper",
        type: "built_in",
        configuration: {},
        tenantId: "system",
      });
      await database.insert(agentProfiles).values({
        agentId: legacy,
        ownerUserId: owner.id,
        title: "Legacy",
        roleDescription: "Answers legacy questions.",
        avatarSeed: "legacy",
        visibility: "private",
        tenantId: "system",
      });
    });
    createdAgents.push(legacy);
    const ordinary = await privateBot(owner);

    const listed = (await as(owner, () => teamBots.publishable(owner))).map(
      (row) => row.id,
    );
    expect(listed).toContain(ordinary);
    expect(listed).not.toContain(legacy);

    const refused = await teamBotRequest(
      owner,
      "PUT",
      `/${legacy}/publication`,
      { audience: "team" },
    );
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "This Bot is stored with the deployment's own Bots, not under your account, so it cannot be published. Duplicate it and publish the copy.",
    );
    await expect(
      publish(owner, legacy, { audience: "team", emails: [], groups: [] }),
    ).rejects.toThrow(TeamBotRefusedError);
    expect(await stampsOf(legacy)).toEqual({
      agent: "system",
      profile: "system",
      publications: [],
      audience: [],
      assignments: [],
    });

    // What the sentence says works: the copy is the owner's, offered, and publishes.
    const copy = await as(owner, () => profiles.duplicate(owner, legacy));
    createdAgents.push(copy.id);
    expect(
      (await as(owner, () => teamBots.publishable(owner))).map((row) => row.id),
    ).toContain(copy.id);
    await publish(owner, copy.id, {
      audience: "team",
      emails: [],
      groups: [],
    });
    expect((await stampsOf(copy.id)).publications).toEqual([TEAM_TENANT]);
  });
});

describe("Team Bot publications in the audit trail", () => {
  /** What the trail says about publishing this Bot, oldest first, as `platform` reads it. */
  const trailOf = (botId: string) =>
    asPlatform(() =>
      database
        .select({
          eventType: auditEvents.eventType,
          actorUserId: auditEvents.actorUserId,
          tenantId: auditEvents.tenantId,
          payload: auditEvents.payload,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetType, "agent"),
            eq(auditEvents.targetId, botId),
            like(auditEvents.eventType, "team_bot.%"),
          ),
        )
        .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id)),
    );

  test("each publish leaves a row saying who it reaches, filed with the owner", async () => {
    const owner = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, { audience: "team", emails: [], groups: [] });
    expect(
      (
        await teamBotRequest(owner, "PUT", `/${bot}/publication`, {
          audience: "people",
          emails: [teammate.email.toUpperCase()],
          groups: ["eng", "eng "],
        })
      ).status,
    ).toBe(204);

    expect(await trailOf(bot)).toEqual([
      {
        eventType: "team_bot.published",
        actorUserId: owner.id,
        tenantId: owner.id,
        payload: {
          change: "published",
          name: "Release Helper",
          audience: "team",
          people: [],
          groups: [],
        },
      },
      {
        eventType: "team_bot.published",
        actorUserId: owner.id,
        tenantId: owner.id,
        payload: {
          change: "audience_changed",
          name: "Release Helper",
          audience: "people",
          // Who, by account rather than by the address typed: an address can change hands.
          people: [teammate.id],
          groups: ["eng"],
        },
      },
    ]);
  });

  test("a refused publish leaves no row", async () => {
    const owner = await person("admin");
    const member = await person();
    const undescribed = await privateBot(owner, "  ");
    await expect(
      publish(owner, undescribed, { audience: "team", emails: [], groups: [] }),
    ).rejects.toThrow(TeamBotRefusedError);
    const bot = await privateBot(owner);
    await expect(
      publish(owner, bot, {
        audience: "people",
        emails: ["nobody-signed-in@example.test"],
        groups: [],
      }),
    ).rejects.toThrow(TeamBotRefusedError);
    // Not an administrator: only an administrator publishes.
    const theirs = await privateBot(member);
    await expect(
      publish(member, theirs, { audience: "team", emails: [], groups: [] }),
    ).rejects.toThrow(TeamBotForbiddenError);
    expect(await trailOf(undescribed)).toEqual([]);
    expect(await trailOf(bot)).toEqual([]);
    expect(await trailOf(theirs)).toEqual([]);
  });

  test("the owner's unpublish is a row of their own", async () => {
    const owner = await person("admin");
    const bot = await privateBot(owner);
    await publish(owner, bot, { audience: "team", emails: [], groups: [] });
    expect(
      (await teamBotRequest(owner, "DELETE", `/${bot}/publication`)).status,
    ).toBe(204);
    // Nothing left to take back: no second row.
    expect(
      (await teamBotRequest(owner, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);

    expect((await trailOf(bot)).slice(1)).toEqual([
      {
        eventType: "team_bot.unpublished",
        actorUserId: owner.id,
        tenantId: owner.id,
        payload: {
          name: "Release Helper",
          audience: "team",
          owner: owner.id,
          // A public Bot stays reachable unpublished; a private one goes back to its owner.
          visibility: "private",
        },
      },
    ]);
  });

  test("an administrator's unpublish of another person's Bot names the administrator, filed with the owner", async () => {
    const owner = await person("admin");
    const admin = await person("admin");
    const teammate = await person();
    const bot = await privateBot(owner);
    await publish(owner, bot, {
      audience: "people",
      emails: [teammate.email],
      groups: [],
    });
    // Refused from a frame that is not theirs: no row.
    expect(
      (await teamBotRequest(teammate, "DELETE", `/${bot}/publication`)).status,
    ).toBe(404);
    expect(
      (await teamBotRequest(admin, "DELETE", `/${bot}/publication`)).status,
    ).toBe(204);

    expect((await trailOf(bot)).slice(1)).toEqual([
      {
        eventType: "team_bot.unpublished",
        actorUserId: admin.id,
        tenantId: owner.id,
        payload: {
          name: "Release Helper",
          audience: "people",
          owner: owner.id,
          visibility: "private",
        },
      },
    ]);
  });
});
