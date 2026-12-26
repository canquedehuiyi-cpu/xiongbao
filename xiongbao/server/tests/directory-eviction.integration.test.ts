import { describe, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import type { DirectoryClaim } from "../src/auth/directory-claims";
import { asDeployment } from "../src/auth/directory-eviction";
import {
  CHANNEL_ACTIVITY_TOPIC,
  type ChannelActivityEvent,
} from "../src/channels/events";
import {
  accounts,
  agents,
  auditEvents,
  channels,
  chatConnections,
  chatIdentities,
  chatLinkCodes,
  deliveryBindings,
  deliveryChallenges,
  identityLinkChallenges,
  identityLinks,
  mcpServers,
  pendingAuthorizations,
  pushDevices,
  registeredDevices,
  users,
  verifications,
  wechatAccounts,
  wechatBindAttempts,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  authenticateDeviceToken,
  createDeviceStore,
} from "../src/devices/store";
import { runAsTenant } from "../src/tenant/context";
import {
  accountsOf,
  claimsOf,
  database,
  deployment,
  github,
  person,
  sessionsOf,
  useDirectoryDeployments,
} from "./support/directory-deployment";
import { colleague, office } from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { beforeEach, test } from "./support/platform-frame";

/*
 * An administrator finds that the directory's person is somebody else than the one with the account, and
 * that person's company sign-in had been joined to it. They are out: not by that sign-in alone, but by
 * whatever they may have set up while they were in.
 */
useDirectoryDeployments();

type Who = ReturnType<typeof person>;
const HOUR = 3_600_000;

let admin: string;
let desk: ReturnType<typeof office>;
beforeEach(async () => {
  admin = await colleague("admin");
  desk = office();
});

const claimOf = async (who: Who): Promise<DirectoryClaim> => {
  const claim = await desk.find(admin, who);
  if (!claim) throw new Error("the directory's person is not on the list");
  return claim;
};

async function settle(who: Who, decision: "same" | "different") {
  const { status, body } = await desk.decide(
    admin,
    await claimOf(who),
    decision,
  );
  expect(status, body.error).toBe(200);
}

/** The directory asks about them, without a sign-in named as its own that would answer by itself. */
const asks = (who: Who) =>
  deployment({}).directoryTries({ email: who.email, externalId: who.id });

/** An account its owner opened with GitHub, which somebody with the same address came into later. */
async function shared() {
  const { app, arrive } = await ways.okta();
  const who = person("namesake");
  const { userId } = await app.social("github", github, claimsOf(who));
  if (!userId) throw new Error("the owner has no account");
  expect((await arrive(who)).userId).toBe(userId);
  await asks(who);
  const [joined] = await database
    .select({ at: accounts.createdAt })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "okta")));
  if (!joined) throw new Error("their sign-in is not on the account");
  return { app, arrive, who, userId, joined: joined.at };
}

const disconnectedFor = async (userId: string) => {
  const [row] = await database
    .select({ payload: auditEvents.payload })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.targetId, userId),
        eq(auditEvents.eventType, "person.directory_declined"),
      ),
    );
  return (row?.payload as { disconnected?: string[] } | undefined)
    ?.disconnected;
};

const linkOf = async (userId: string): Promise<string | null> =>
  (
    await database
      .select({ name: xiongbaoAccountLinks.userName })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, userId))
  )[0]?.name ?? null;

/** Everything that lets somebody in, or speaks for them, set up on an account at this moment. */
async function setUp(userId: string, at: Date) {
  const id = randomUUID();
  const [agentId, channelId] = [`bot-${id}`, `channel-${id}`];
  await runAsTenant(userId, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(channels)
      .values({ id: channelId, name: "对话", description: "" } as never);
    await database.insert(xiongbaoAccountLinks).values({
      userId,
      accountId: randomUUID(),
      userName: "熊宝账号",
      createdAt: at,
    });
    await database.insert(deliveryBindings).values({
      id,
      ownerUserId: userId,
      channelId,
      agentId,
      threadId: id,
      transport: "telegram",
      identity: id,
      realm: "test",
      address: id,
      createdAt: at,
    } as never);
    await database.insert(wechatAccounts).values({
      id,
      userId,
      ilinkBotId: id,
      ilinkUserId: id,
      baseUrl: "https://wechat.test",
      contextToken: "token",
      // Listed since long ago, and bound again at that moment.
      createdAt: new Date(at.getTime() - 48 * HOUR),
      boundAt: at,
    });
    await database.insert(identityLinks).values({
      id,
      provider: "github",
      realm: "github.com",
      subject: id,
      userId,
      verifiedBy: "oauth",
      createdAt: at,
      updatedAt: at,
    });
  });
  const [connection] = await database
    .insert(chatConnections)
    .values({ id: "feishu", platform: "feishu", appId: "app" })
    .onConflictDoUpdate({
      target: chatConnections.platform,
      set: { appId: "app" },
    })
    .returning({ id: chatConnections.id });
  await runAsTenant(userId, () =>
    database.insert(chatIdentities).values({
      id,
      connectionId: connection?.id ?? "",
      userId,
      platform: "feishu",
      platformUserId: id,
      boundAt: at,
    }),
  );
  const devices = createDeviceStore(database);
  const { code } = await devices.mintPairCode(userId, userId);
  const paired = await devices.redeemPairCode({
    code,
    deviceId: id,
    name: "电脑",
    platform: null,
  });
  await database
    .update(registeredDevices)
    .set({ createdAt: at })
    .where(eq(registeredDevices.tenantId, userId));
  const token = (paired as { token?: string } | null)?.token ?? "";
  expect(token).not.toBe("");
  return { token, connectionId: connection?.id ?? "", agentId, channelId };
}

/** What of all that still works. */
async function working(userId: string, token: string) {
  const count = async (rows: Promise<unknown[]>) => (await rows).length;
  return {
    account: await linkOf(userId),
    computer: (await authenticateDeviceToken(database, token)) !== null,
    computersListed: await count(
      database
        .select({ id: registeredDevices.id })
        .from(registeredDevices)
        .where(eq(registeredDevices.tenantId, userId)),
    ),
    chats: await count(
      database
        .select({ id: chatIdentities.id })
        .from(chatIdentities)
        .where(eq(chatIdentities.userId, userId)),
    ),
    channels: await count(
      database
        .select({ id: deliveryBindings.id })
        .from(deliveryBindings)
        .where(eq(deliveryBindings.ownerUserId, userId)),
    ),
    wechat: (
      await database
        .select({
          status: wechatAccounts.status,
          token: wechatAccounts.contextToken,
        })
        .from(wechatAccounts)
        .where(eq(wechatAccounts.userId, userId))
    )[0],
    outside: (
      await database
        .select({ status: identityLinks.status })
        .from(identityLinks)
        .where(eq(identityLinks.userId, userId))
    )[0]?.status,
  };
}

const ALL_WORKING = {
  account: "熊宝账号",
  computer: true,
  computersListed: 1,
  chats: 1,
  channels: 1,
  wechat: { status: "bound", token: "token" },
  outside: "active",
} as const;

describe("whoever an administrator found to be somebody else", () => {
  test("keeps none of the ways in that were set up since they came", async () => {
    const { who, userId, joined } = await shared();
    const { token } = await setUp(userId, new Date(joined.getTime() + 1));
    expect(await working(userId, token)).toEqual(ALL_WORKING);

    await settle(who, "different");
    expect(await working(userId, token)).toEqual({
      account: null,
      computer: false,
      // Still listed, to be paired again.
      computersListed: 1,
      chats: 0,
      channels: 0,
      wechat: { status: "unbound", token: null },
      outside: "needs_reconnect",
    });
    expect(await disconnectedFor(userId)).toEqual([
      "okta",
      "xiongbao-account",
      "computers",
      "chat accounts",
      "linked accounts",
    ]);
  });

  test("and what the owner had before they came stays", async () => {
    const { who, userId, joined } = await shared();
    const { token } = await setUp(userId, new Date(joined.getTime() - 1));
    await settle(who, "different");
    expect(await working(userId, token)).toEqual(ALL_WORKING);
    expect(await disconnectedFor(userId)).toEqual(["okta"]);
  });

  test("nor a code that was never used", async () => {
    const { who, userId, joined } = await shared();
    const { connectionId, agentId, channelId } = await setUp(
      userId,
      new Date(joined.getTime() - 1),
    );
    const devices = createDeviceStore(database);
    const pairing = await devices.mintPairCode(userId, userId);
    const expiresAt = new Date(Date.now() + HOUR);
    const id = randomUUID();
    const mine = `electron:${id}`;
    const others = `electron:${randomUUID()}`;
    await database.insert(verifications).values(
      [
        [mine, userId],
        [others, admin],
      ].map(([identifier = "", of = ""]) => ({
        id: identifier,
        identifier,
        value: JSON.stringify({ userId: of, state: "desktop" }),
        expiresAt,
      })),
    );
    const server = `gmail-${id}`;
    await database.insert(mcpServers).values({
      id: server,
      tenantId: "team",
      title: "Gmail",
      vendor: "Arcade",
      url: "arcade://gmail",
      provenance: "arcade",
      authScheme: "OAUTH2",
      accountMode: "personal",
    });
    await runAsTenant(userId, async () => {
      await database
        .insert(chatLinkCodes)
        .values({ code: id, connectionId, userId, expiresAt });
      await database.insert(deliveryChallenges).values({
        id,
        ownerUserId: userId,
        channelId,
        agentId,
        threadId: id,
        transport: "telegram",
        expiresAt,
      } as never);
      await database.insert(identityLinkChallenges).values({
        tokenHash: createHash("sha256").update(id).digest("hex"),
        provider: "github",
        userId,
        expiresAt,
      });
      await database.insert(wechatBindAttempts).values({
        id,
        userId,
        qrcode: id,
        expiresAt,
      });
      await database.insert(pushDevices).values({
        id,
        ownerUserId: userId,
        token: id,
        projectId: "app",
        platform: "android",
      });
      await database.insert(pendingAuthorizations).values({
        actorId: userId,
        userId,
        serverId: server,
        holder: "person",
        vendorUserId: userId,
      });
    });

    await settle(who, "different");
    expect(
      await devices.redeemPairCode({
        code: pairing.code,
        deviceId: randomUUID(),
        name: "他的电脑",
        platform: null,
      }),
    ).toBeNull();
    const left = await database
      .select({ identifier: verifications.identifier })
      .from(verifications)
      .where(sql`${verifications.identifier} in (${mine}, ${others})`);
    expect(left).toEqual([{ identifier: others }]);
    for (const [table, column] of [
      [chatLinkCodes, chatLinkCodes.userId],
      [deliveryChallenges, deliveryChallenges.ownerUserId],
      [identityLinkChallenges, identityLinkChallenges.userId],
      [wechatBindAttempts, wechatBindAttempts.userId],
    ] as const)
      expect(
        await database
          .select({ one: sql`1` })
          .from(table)
          .where(eq(column, userId)),
      ).toEqual([]);
    expect(
      await database
        .select({ enabled: pushDevices.enabled })
        .from(pushDevices)
        .where(eq(pushDevices.ownerUserId, userId)),
    ).toEqual([{ enabled: false }]);
    expect(
      await database
        .select({ outcome: pendingAuthorizations.outcome })
        .from(pendingAuthorizations)
        .where(eq(pendingAuthorizations.actorId, userId)),
    ).toEqual([{ outcome: "withdrawn" }]);
  });

  test("nor a page that is still open", async () => {
    const { who, userId } = await shared();
    const claim = await claimOf(who);
    const told: ChannelActivityEvent[] = [];
    const [here] = await database.execute<{ name: string }>(
      sql`select current_database() as name`,
    );
    const url = new URL(process.env.TEST_DATABASE_URL ?? "");
    url.pathname = `/${here?.name}`;
    const listener = postgres(url.href, { max: 1 });
    try {
      await listener.listen(CHANNEL_ACTIVITY_TOPIC, (event) => {
        told.push(JSON.parse(event));
      });
      expect((await desk.decide(admin, claim, "same")).status).toBe(200);
      expect((await desk.takeBack(admin, await claimOf(who))).status).toBe(200);
      await settle(who, "different");
      await listener`select 1`;
      expect(told).toMatchObject([{ memberIds: [userId], sessionEnded: true }]);
    } finally {
      await listener.end({ timeout: 5 });
    }
  });

  test("nor another sign-in joined to it since", async () => {
    const { app, who, userId, joined } = await shared();
    await database.insert(accounts).values({
      id: randomUUID(),
      accountId: randomUUID(),
      providerId: "google",
      userId,
      createdAt: new Date(joined.getTime() + 1),
      updatedAt: new Date(),
    });
    await settle(who, "different");
    expect((await accountsOf(userId)).map((row) => row.providerId)).toEqual([
      "github",
    ]);
    expect(await disconnectedFor(userId)).toEqual(["okta", "google"]);
    // The owner's own way in is the one there was before.
    expect((await app.social("github", github, claimsOf(who))).userId).toBe(
      userId,
    );
  });

  test("but the owner is left one that came later when nothing is older", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const userId = (await arrive(who)).userId ?? "";
    expect((await app.social("github", github, claimsOf(who))).userId).toBe(
      userId,
    );
    await asks(who);
    await settle(who, "different");
    expect((await accountsOf(userId)).map((row) => row.providerId)).toEqual([
      "github",
    ]);
    expect(await sessionsOf(userId)).toEqual([]);
    expect(await disconnectedFor(userId)).toEqual(["okta"]);
  });

  test("and it does not look as if the owner had signed in while they did", async () => {
    const { arrive, who, userId, joined } = await shared();
    await arrive(who);
    const lastSignedIn = async () =>
      (
        await database
          .select({ at: users.lastSignedInAt })
          .from(users)
          .where(eq(users.id, userId))
      )[0]?.at;
    const later = new Date(joined.getTime() + HOUR);
    await database
      .update(users)
      .set({ lastSignedInAt: later })
      .where(eq(users.id, userId));
    await settle(who, "different");
    expect(await lastSignedIn()).toEqual(joined);
  });

  test("while an account they never came into is left as it is", async () => {
    const { app } = await ways.okta();
    const who = person("namesake");
    const { userId } = await app.social("github", github, claimsOf(who));
    if (!userId) throw new Error("the owner has no account");
    const { token } = await setUp(userId, new Date());
    await asks(who);
    await settle(who, "different");
    expect(await working(userId, token)).toEqual(ALL_WORKING);
    expect(await sessionsOf(userId)).toHaveLength(1);
    expect(await disconnectedFor(userId)).toBeUndefined();
  });

  test("and somebody who is the one after all loses nothing", async () => {
    const { who, userId, joined } = await shared();
    const { token } = await setUp(userId, new Date(joined.getTime() + 1));
    await settle(who, "same");
    expect(await working(userId, token)).toEqual(ALL_WORKING);
    expect(await sessionsOf(userId)).toHaveLength(2);
  });
});

test("an administrator is shown the 熊宝 account that opens it, and answers about that one", async () => {
  const { who, userId, joined } = await shared();
  const before = await claimOf(who);
  expect(before.account.xiongbao).toBeNull();
  await setUp(userId, joined);
  expect((await desk.decide(admin, before, "different")).status).toBe(409);
  expect(await linkOf(userId)).toBe("熊宝账号");
  expect((await claimOf(who)).account.xiongbao).toEqual({
    name: "熊宝账号",
    since: joined.toISOString(),
  });
});

test("and none of that is done for a request without the admin capability", async () => {
  const { userId } = await shared();
  const work = async () => "done";
  const as = (tenant: string) =>
    runAsTenant(tenant, () =>
      database.transaction((transaction) => asDeployment(transaction, work)),
    );
  for (const somebody of [userId, admin])
    await expect(as(somebody)).rejects.toThrow("admin capability");
});
