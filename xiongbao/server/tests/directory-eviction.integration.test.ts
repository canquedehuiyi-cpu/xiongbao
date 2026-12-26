import { describe, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, like, type SQL, sql } from "drizzle-orm";
import { takeBackUndone } from "../src/approvals/reopen";
import type { DirectoryClaim } from "../src/auth/directory-claims";
import { asDeployment } from "../src/auth/directory-eviction";
import { createInvitationStore } from "../src/auth/invitations";
import { setRole } from "../src/auth/roles";
import {
  CHANNEL_ACTIVITY_TOPIC,
  type ChannelActivityEvent,
} from "../src/channels/events";
import { createCredentialStore } from "../src/credentials";
import {
  accounts,
  agents,
  auditEvents,
  channels,
  chatConnections,
  chatIdentities,
  chatLinkCodes,
  credentials,
  deliveryBindings,
  deliveryChallenges,
  devicePairCodes,
  groupTaskRuns,
  identityLinkChallenges,
  identityLinks,
  mcpServers,
  pendingAuthorizations,
  pushDevices,
  registeredDevices,
  routines,
  signupInvitations,
  users,
  verifications,
  wakerGroups,
  wechatAccounts,
  wechatBindAttempts,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createWechatBind } from "../src/delivery/wechat/bind";
import { createWechatStore } from "../src/delivery/wechat/store";
import {
  authenticateDeviceToken,
  createDeviceStore,
} from "../src/devices/store";
import { createIdentityStore } from "../src/identity/store";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { createUnboundCut } from "../src/xiongbao-account/unbound";
import {
  accountsOf,
  acme,
  BASE,
  claimsOf,
  connected,
  database,
  deployment,
  github,
  person,
  sessionsOf,
  somebodyWaits,
  useDirectoryDeployments,
  whileWritesWait,
} from "./support/directory-deployment";
import { aWhileLater, colleague, office } from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { beforeEach, test } from "./support/platform-frame";

/*
 * An administrator finds that the directory's person is somebody else than the one with the account, and
 * that person's company sign-in had been joined to it. They are out: not by that sign-in alone, but by
 * whatever they may have set up while they were in.
 */
useDirectoryDeployments({ max: 8 });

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
  await aWhileLater();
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
    outside: await count(
      database
        .select({ id: identityLinks.id })
        .from(identityLinks)
        .where(eq(identityLinks.userId, userId)),
    ),
  };
}

const ALL_WORKING = {
  account: "熊宝账号",
  computer: true,
  computersListed: 1,
  chats: 1,
  channels: 1,
  wechat: { status: "bound", token: "token" },
  outside: 1,
} as const;

/** Everything that is still to be finished, begun on an account just now. The code that pairs a computer. */
async function begin(
  userId: string,
  made: { connectionId: string; agentId: string; channelId: string },
) {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + HOUR);
  const { code } = await createDeviceStore(database).mintPairCode(
    userId,
    userId,
  );
  await database.insert(verifications).values(
    ["electron", "something-else"].map((kind) => ({
      id: `${kind}:${id}`,
      identifier: `${kind}:${id}`,
      value: JSON.stringify({ userId, state: "desktop" }),
      expiresAt,
    })),
  );
  const serverId = `gmail-${id}`;
  await database.insert(mcpServers).values({
    id: serverId,
    tenantId: "team",
    title: "Gmail",
    vendor: "Arcade",
    url: "arcade://gmail",
    provenance: "arcade",
    authScheme: "OAUTH2",
    accountMode: "personal",
  });
  await runAsTenant(userId, async () => {
    await database.insert(chatLinkCodes).values({
      code: id,
      connectionId: made.connectionId,
      userId,
      expiresAt,
    });
    await database.insert(deliveryChallenges).values({
      id,
      ownerUserId: userId,
      channelId: made.channelId,
      agentId: made.agentId,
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
    await database
      .insert(wechatBindAttempts)
      .values({ id, userId, qrcode: id, expiresAt });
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
      serverId,
      holder: "person",
      vendorUserId: userId,
    });
  });
  return code;
}

/** What of all that can still be finished, and what became of the consent. */
async function begun(userId: string) {
  const count = async (
    table:
      | typeof chatLinkCodes
      | typeof deliveryChallenges
      | typeof devicePairCodes
      | typeof identityLinkChallenges
      | typeof pushDevices
      | typeof verifications
      | typeof wechatBindAttempts,
    which: SQL | undefined,
  ) => (await database.select({ one: sql`1` }).from(table).where(which)).length;
  const verification = (kind: string) =>
    count(
      verifications,
      and(
        like(verifications.identifier, `${kind}:%`),
        like(verifications.value, `%${userId}%`),
      ),
    );
  return {
    desktop: await verification("electron"),
    otherwise: await verification("something-else"),
    computer: await count(
      devicePairCodes,
      eq(devicePairCodes.tenantId, userId),
    ),
    chat: await count(chatLinkCodes, eq(chatLinkCodes.userId, userId)),
    channel: await count(
      deliveryChallenges,
      eq(deliveryChallenges.ownerUserId, userId),
    ),
    outside: await count(
      identityLinkChallenges,
      eq(identityLinkChallenges.userId, userId),
    ),
    wechat: await count(
      wechatBindAttempts,
      eq(wechatBindAttempts.userId, userId),
    ),
    phones: await count(
      pushDevices,
      and(eq(pushDevices.ownerUserId, userId), eq(pushDevices.enabled, true)),
    ),
    app: (
      await database
        .select({ outcome: pendingAuthorizations.outcome })
        .from(pendingAuthorizations)
        .where(eq(pendingAuthorizations.actorId, userId))
    )[0]?.outcome,
  };
}

const ALL_BEGUN = {
  desktop: 1,
  otherwise: 1,
  // The one that `setUp` used stays on file.
  computer: 2,
  chat: 1,
  channel: 1,
  outside: 1,
  wechat: 1,
  phones: 1,
  app: null,
};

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
      outside: 0,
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

  test("nor an invitation they sent for an account of their own", async () => {
    const { who, userId, joined } = await shared();
    const other = await colleague("admin");
    const store = createInvitationStore(database);
    /** One that is open still, and whose it is. */
    const sent = async (invitedBy: string, at: number) => {
      const email = person("invited").email;
      const made = await store.create({ email, role: "user", invitedBy });
      if (!made.ok) throw new Error(made.reason);
      await database
        .update(signupInvitations)
        .set({ createdAt: new Date(at) })
        .where(eq(signupInvitations.email, email));
      return email;
    };
    await setRole(database, userId, "admin");
    const after = joined.getTime() + 1;
    const theirs = await sent(userId, after);
    const owners = await sent(userId, joined.getTime() - 1);
    const others = await sent(other, after);
    const opens = async (email: string) =>
      (await store.forVerifiedAddress(email)) !== undefined;
    expect(await opens(theirs)).toBe(true);

    await settle(who, "different");
    expect(await opens(theirs)).toBe(false);
    expect(await opens(owners)).toBe(true);
    expect(await opens(others)).toBe(true);
    expect(await disconnectedFor(userId)).toEqual(["okta", "invitations"]);
  });

  test("nor a code that was never used", async () => {
    const { who, userId, joined } = await shared();
    const before = new Date(joined.getTime() - 1);
    const code = await begin(userId, await setUp(userId, before));
    await settle(who, "different");
    expect(await begun(userId)).toEqual({
      ...ALL_BEGUN,
      desktop: 0,
      computer: 1,
      chat: 0,
      channel: 0,
      outside: 0,
      wechat: 0,
      phones: 0,
      app: "withdrawn",
    });
    expect(
      await createDeviceStore(database).redeemPairCode({
        code,
        deviceId: randomUUID(),
        name: "他的电脑",
        platform: null,
      }),
    ).toBeNull();
  });

  test("while nobody else loses any of that", async () => {
    const { who, joined } = await shared();
    const other = await colleague("user");
    const theirs = await setUp(other, new Date(joined.getTime() + 1));
    await begin(other, theirs);
    await settle(who, "different");
    expect(await working(other, theirs.token)).toEqual(ALL_WORKING);
    expect(await begun(other)).toEqual(ALL_BEGUN);
  });

  test("nor a sign-in of their own that vouches for the address, wherever the directory has them", async () => {
    const { app, who, userId } = await shared();
    const own = { ...claimsOf(who), sub: randomUUID() };
    expect((await app.social("github", github, own)).userId).toBe(userId);
    await settle(who, "different");
    const again = () => app.social("github", github, own);
    expect((await again()).error).toBe("directory_person_not_matched");
    await app.directoryTries({
      email: `moved-${who.email}`,
      externalId: who.id,
    });
    expect((await again()).error).toBe("directory_person_not_matched");
    // Nor by another company's, whose id for them is not the directory's.
    await app.registers(acme, "acme");
    expect((await app.sso("acme", acme, own)).error).toBe(
      "directory_person_not_matched",
    );
    expect(await sessionsOf(userId)).toEqual([]);
    expect(await app.social("github", github, claimsOf(who))).toEqual({
      userId,
      error: null,
    });
  });

  test("nor a sign-in that was let through just before", async () => {
    const { app, arrive, who, userId } = await shared();
    const claim = await claimOf(who);
    let arriving: ReturnType<typeof arrive> | undefined;
    await whileWritesWait("sessions", async () => {
      arriving = arrive(who);
      await somebodyWaits("sessions");
      // The answer is given while it waits, and has to get past it.
      void desk.decide(admin, claim, "different");
      await somebodyWaits("sessions", 2);
    });
    expect((await arriving)?.userId).toBeNull();
    expect(await sessionsOf(userId)).toEqual([]);
    // For a few seconds that is so for whoever arrives, since nothing tells one from the other.
    const owner = () => app.social("github", github, claimsOf(who));
    expect((await owner()).userId).toBeNull();
    expect(await sessionsOf(userId)).toEqual([]);
    await aWhileLater();
    expect(await owner()).toEqual({ userId, error: null });
  });

  test("nor by taking their sign-in off the account first, or joining another to it", async () => {
    const { app } = await shared();
    for (const path of ["/unlink-account", "/link-social"]) {
      const response = await app.auth.handler(
        new Request(`${BASE}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: BASE },
          body: JSON.stringify({ providerId: "okta", provider: "github" }),
        }),
      );
      expect(response.status, path).toBe(404);
    }
  });

  test("nor a computer that is being paired while they are put out", async () => {
    const { who, userId } = await shared();
    const devices = createDeviceStore(database);
    const { code } = await devices.mintPairCode(userId, userId);
    const claim = await claimOf(who);
    let both: Promise<[{ status: number }, unknown]> | undefined;
    await whileWritesWait("wechat_accounts", async () => {
      const answering = desk.decide(admin, claim, "different");
      await somebodyWaits("wechat_accounts");
      both = Promise.all([
        answering,
        devices.redeemPairCode({
          code,
          deviceId: randomUUID(),
          name: "他的电脑",
          platform: null,
        }),
      ]);
      await Bun.sleep(100);
    });
    expect((await both)?.[0].status).toBe(200);
    expect((await both)?.[1]).toBeNull();
  });

  test("nor a WeChat that scans the code while they are put out", async () => {
    const { who, userId } = await shared();
    const scanned = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const bind = createWechatBind({
      database,
      store: createWechatStore(database),
      credentials: createCredentialStore(database),
      encryptionKey: Buffer.alloc(32, 7).toString("base64"),
      ilink: {
        getBotQrcode: async () => ({ qrcode: "qr", imageContent: "image" }),
        getQrcodeStatus: async () => {
          asked.resolve();
          await scanned.promise;
          return {
            status: "confirmed",
            session: {
              baseUrl: "https://ilinkai.weixin.qq.com",
              botToken: "token",
              botId: "bot",
              userId: "their-wechat",
            },
          };
        },
      } as never,
    });
    const { attemptId } = await runAsTenant(userId, () => bind.start(userId));
    const checking = runAsTenant(userId, () => bind.check(userId, attemptId));
    await asked.promise;
    await settle(who, "different");
    scanned.resolve();
    expect(await checking).toMatchObject({ status: "expired" });
    expect(
      await database
        .select({ id: wechatAccounts.id })
        .from(wechatAccounts)
        .where(eq(wechatAccounts.userId, userId)),
    ).toEqual([]);
  });

  test("and an account elsewhere that they linked can be linked to their own", async () => {
    const { who, userId } = await shared();
    const secret = await runAsTenant(userId, () =>
      createCredentialStore(database).create({
        kind: "connector",
        provider: "github-user-token",
        keyId: "test",
        metadata: {},
        encryptedValue: "theirs",
      }),
    );
    const elsewhere = {
      provider: "github",
      realm: "github.com",
      subject: randomUUID(),
    } as const;
    const identities = createIdentityStore(database, {
      revoke: async () => {},
    } as never);
    const linked = { method: "oauth", credentialId: secret.id } as const;
    await identities.linkVerified(elsewhere, userId, linked);
    await settle(who, "different");
    const [kept] = await database
      .select({ revokedAt: credentials.revokedAt })
      .from(credentials)
      .where(eq(credentials.id, secret.id));
    expect(kept?.revokedAt).toBeInstanceOf(Date);
    const own = await colleague("user");
    expect(
      await identities.linkVerified(elsewhere, own, { method: "oauth" }),
    ).toMatchObject({ userId: own });
  });

  test("while the phone the owner had before goes on being told", async () => {
    const { who, userId, joined } = await shared();
    const phone = (id: string, createdAt: Date) => ({
      id,
      ownerUserId: userId,
      token: id,
      projectId: "app",
      platform: "android" as const,
      createdAt,
    });
    const [before, since] = [randomUUID(), randomUUID()];
    await runAsTenant(userId, () =>
      database
        .insert(pushDevices)
        .values([
          phone(before, new Date(joined.getTime() - 1)),
          phone(since, new Date(joined.getTime() + 1)),
        ]),
    );
    await settle(who, "different");
    expect(
      await database
        .select({ id: pushDevices.id })
        .from(pushDevices)
        .where(
          and(
            eq(pushDevices.ownerUserId, userId),
            eq(pushDevices.enabled, true),
          ),
        ),
    ).toEqual([{ id: before }]);
  });

  test("nor a page that is still open", async () => {
    const { who, userId } = await shared();
    const claim = await claimOf(who);
    const told: ChannelActivityEvent[] = [];
    const { client: listener } = connected("TEST_DATABASE_URL");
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
    // Also when a later one is theirs as well: they had been there since the first.
    await database.insert(accounts).values({
      id: randomUUID(),
      accountId: who.id,
      providerId: "acme",
      userId,
      createdAt: new Date(joined.getTime() + 2),
      updatedAt: new Date(),
    });
    await settle(who, "different");
    expect((await accountsOf(userId)).map((row) => row.providerId)).toEqual([
      "github",
    ]);
    expect((await disconnectedFor(userId))?.sort()).toEqual([
      "acme",
      "google",
      "okta",
    ]);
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
    await database
      .update(users)
      .set({ lastSignedInAt: new Date(joined.getTime() + HOUR) })
      .where(eq(users.id, userId));
    await settle(who, "different");
    expect(await lastSignedIn()).toEqual(joined);
  });

  test("nor later than they did, when that was before", async () => {
    const { who, userId, joined } = await shared();
    const earlier = new Date(joined.getTime() - HOUR);
    await database
      .update(users)
      .set({ lastSignedInAt: earlier })
      .where(eq(users.id, userId));
    await settle(who, "different");
    const [row] = await database
      .select({ at: users.lastSignedInAt })
      .from(users)
      .where(eq(users.id, userId));
    expect(row?.at).toEqual(earlier);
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

describe("what the 熊宝 account they linked had arranged", () => {
  /** An account with something arranged by each sign-in, and something queued; and what was stopped. */
  async function arranged(linkedAt: (joined: Date) => Date) {
    const stopped: string[] = [];
    let queued = "";
    let failing = false;
    desk = office({
      onUnbound: createUnboundCut({
        takeBackUndone,
        abortRun: async ({ tenantId }) => {
          stopped.push(`flow ${await linkOf(tenantId)}`);
        },
        stopRunning: async (userId) => {
          // By now the answer has been committed, so another connection sees it.
          stopped.push(`${userId} ${await linkOf(userId)}`);
          if (failing) throw new Error("the runner is gone");
        },
      }),
    });
    const { who, userId, joined } = await shared();
    const { agentId, channelId } = await setUp(userId, linkedAt(joined));
    await runAsTenant(userId, async () => {
      for (const signedInWith of ["own", "xiongbao"])
        await database.insert(routines).values({
          id: `${signedInWith}-${agentId}`,
          ownerUserId: userId,
          agentId,
          channelId,
          nextRunAt: new Date(Date.now() + HOUR),
          cron: "0 9 * * *",
          instruction: signedInWith,
          signedInWith,
        });
      const [group] = await database
        .insert(wakerGroups)
        .values({ name: agentId, ownerUserId: userId } as never)
        .returning({ id: wakerGroups.id });
      await database.insert(groupTaskRuns).values({
        groupId: group?.id as string,
        steps: [],
        signedInWith: "xiongbao",
      });
      queued = `handoff-${agentId}`;
      await createWorkQueue(database).offer({
        kind: "agent.handoff",
        key: queued,
        payload: {},
      });
    });
    const left = async () => ({
      routines: Object.fromEntries(
        (
          await database
            .select({ by: routines.signedInWith, on: routines.enabled })
            .from(routines)
            .where(eq(routines.ownerUserId, userId))
        ).map(({ by, on }) => [by, on]),
      ),
      queuedIsCut: (
        await database
          .select({ payload: workItems.payload })
          .from(workItems)
          .where(eq(workItems.key, queued))
      ).map(({ payload }) => (payload as { accountCut?: true }).accountCut)[0],
    });
    return {
      who,
      userId,
      stopped,
      left,
      fails: () => {
        failing = true;
      },
    };
  }
  const since = (joined: Date) => new Date(joined.getTime() + 1);
  const ALL_GOES_ON = {
    routines: { own: true, xiongbao: true },
    queuedIsCut: undefined,
  };
  const STOPPED = {
    routines: { own: true, xiongbao: false },
    queuedIsCut: true as const,
  };

  test("stops with it, and what the owner arranged goes on", async () => {
    const { who, userId, stopped, left } = await arranged(since);
    expect(await left()).toEqual(ALL_GOES_ON);
    await settle(who, "different");
    expect(await left()).toEqual(STOPPED);
    expect(stopped).toEqual(["flow null", `${userId} null`]);
  });

  test("goes on when the account is the owner's own", async () => {
    const { who, stopped, left } = await arranged(
      (joined) => new Date(joined.getTime() - 1),
    );
    await settle(who, "different");
    expect(await left()).toEqual(ALL_GOES_ON);
    expect(stopped).toEqual([]);
  });

  test("goes on when the answer was not taken", async () => {
    const { who, stopped, left } = await arranged(since);
    const claim = await claimOf(who);
    const { status } = await desk.decide(
      admin,
      { ...claim, version: "another" },
      "different",
    );
    expect(status).toBe(409);
    expect(await left()).toEqual(ALL_GOES_ON);
    expect(stopped).toEqual([]);
  });

  test("and the answer stands when something running could not be told", async () => {
    const { who, fails, left } = await arranged(since);
    fails();
    await settle(who, "different");
    expect(await left()).toEqual(STOPPED);
    expect((await claimOf(who)).decision?.answer).toBe("different");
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
