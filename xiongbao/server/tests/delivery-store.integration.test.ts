import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { agents, channels, users } from "../src/db/schema/core";
import {
  deliveryBindings,
  deliveryChallenges,
  deliveryInbox,
  deliveryOutbox,
  pushDevices,
} from "../src/db/schema/delivery";
import { workItems } from "../src/db/schema/work";
import { createDeliveryRouter } from "../src/delivery/router";
import { createDeliveryStore } from "../src/delivery/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { accessLost } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const db = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createDeliveryStore(db);
const prefix = `delivery-${randomUUID()}`;
const owner = `${prefix}-owner`;
const stranger = `${prefix}-stranger`;
const bot = `${prefix}-bot`;
const channel = `${prefix}-channel`;
const scope = {
  ownerUserId: owner,
  agentId: bot,
  channelId: channel,
  threadId: `${prefix}-thread`,
};
const workKeys: string[] = [];
/*
 * The frames production runs these in: a person's own request (link, unlink, challenge, device)
 * and the work done for them (inbox, outbox) run as that person; a webhook's lookup of which binding
 * a provider identity names, and an opt-out keyed by provider identity alone, run as the platform.
 */
const asOwner = <T>(work: () => T): T => runAsTenant(owner, work);
const asStranger = <T>(work: () => T): T => runAsTenant(stranger, work);
const asPlatform = <T>(work: () => T): T => runAsTenant("platform", work);
beforeAll(async () => {
  await asOwner(() =>
    db.insert(users).values({ id: owner, email: `${owner}@example.test` }),
  );
  await asStranger(() =>
    db
      .insert(users)
      .values({ id: stranger, email: `${stranger}@example.test` }),
  );
  // The bot and the channel the deliveries are scoped to are the owner's.
  await asOwner(async () => {
    await db.insert(agents).values({
      id: bot,
      name: "Delivery test Bot",
      type: "built_in",
      configuration: {},
    });
    await db
      .insert(channels)
      .values({ id: channel, name: "Delivery test", description: "" });
  });
});
afterAll(async () => {
  // Cleanup spans both people's rows, which only the platform reaches.
  await asPlatform(async () => {
    if (workKeys.length)
      await db
        .delete(workItems)
        .where(
          and(
            inArray(workItems.kind, ["delivery.inbound", "delivery.outbound"]),
            inArray(workItems.key, workKeys),
          ),
        );
    await db.delete(users).where(inArray(users.id, [owner, stranger]));
    await db.delete(channels).where(eq(channels.id, channel));
    await db.delete(agents).where(eq(agents.id, bot));
  });
  await db.$client.end({ timeout: 5 });
});
test("verified provider identity cannot transfer between actors and disabled source stops matching", async () => {
  const input = {
    ...scope,
    transport: "slack" as const,
    identity: "U",
    realm: prefix,
    address: "D",
  };
  const binding = await asOwner(() => store.bind(input));
  await expect(
    asStranger(() => store.bind({ ...input, ownerUserId: stranger })),
  ).rejects.toThrow("another person");
  expect(
    (await asPlatform(() => store.findBinding("slack", prefix, "U", "D")))
      ?.ownerUserId,
  ).toBe(owner);
  await expect(
    asStranger(() => store.removeBinding(stranger, binding.id)),
  ).rejects.toThrow("not found");
  await asOwner(() => store.removeBinding(owner, binding.id));
  expect(
    await asPlatform(() => store.findBinding("slack", prefix, "U", "D")),
  ).toBeNull();
});
test("a refused stranger leaves the bound row untouched, and the owner can relink it", async () => {
  const otherChannel = `${prefix}-channel-2`;
  await asOwner(() =>
    db
      .insert(channels)
      .values({ id: otherChannel, name: "Delivery test 2", description: "" }),
  );
  const input = {
    ...scope,
    transport: "slack" as const,
    identity: "U-relink",
    realm: prefix,
    address: "D-original",
  };
  const read = () =>
    asPlatform(() =>
      db
        .select()
        .from(deliveryBindings)
        .where(
          and(
            eq(deliveryBindings.transport, "slack"),
            eq(deliveryBindings.realm, prefix),
            eq(deliveryBindings.identity, "U-relink"),
          ),
        ),
    );
  try {
    const first = await asOwner(() => store.bind(input));
    await expect(
      asStranger(() =>
        store.bind({
          ...input,
          ownerUserId: stranger,
          channelId: otherChannel,
          address: "D-stranger",
        }),
      ),
    ).rejects.toThrow("another person");
    const afterRefusal = await read();
    expect(afterRefusal).toHaveLength(1);
    expect(afterRefusal[0]).toMatchObject({
      id: first.id,
      tenantId: owner,
      ownerUserId: owner,
      channelId: channel,
      address: "D-original",
    });

    const relinked = await asOwner(() =>
      store.bind({ ...input, channelId: otherChannel, address: "D-new" }),
    );
    expect(relinked.id).toBe(first.id);
    const afterRelink = await read();
    expect(afterRelink).toHaveLength(1);
    expect(afterRelink[0]).toMatchObject({
      id: first.id,
      tenantId: owner,
      ownerUserId: owner,
      channelId: otherChannel,
      address: "D-new",
      enabled: true,
    });
  } finally {
    await asPlatform(async () => {
      await db
        .delete(deliveryBindings)
        .where(eq(deliveryBindings.identity, "U-relink"));
      await db.delete(channels).where(eq(channels.id, otherChannel));
    });
  }
});
test("one-use challenges compare expiry against database clock and refuse a different owner", async () => {
  const id = await asOwner(() => store.challenge(scope, "sms", "+15551234567"));
  expect(await asStranger(() => store.readChallenge(id, stranger))).toBeNull();
  await asOwner(async () => {
    const consumed = await Promise.all([
      store.consumeChallenge(id, owner),
      store.consumeChallenge(id, owner),
    ]);
    expect(consumed.filter(Boolean)).toHaveLength(1);
    expect(await store.readChallenge(id, owner)).toBeNull();
    const expired = await store.challenge(scope, "slack", null);
    await db
      .update(deliveryChallenges)
      .set({ expiresAt: new Date(0) })
      .where(eq(deliveryChallenges.id, expired));
    expect(await store.consumeChallenge(expired, owner)).toBe(false);
  });
});
test("duplicate inbound webhook inserts exactly one durable turn even under concurrency", async () => {
  await asOwner(async () => {
    const input = {
      ...scope,
      bindingId: null,
      source: "slack" as const,
      realm: prefix,
      externalId: "event-1",
      text: "Hi",
    };
    const results = await Promise.all([
      store.offerInbox(input),
      store.offerInbox(input),
    ]);
    expect(results.filter((result) => result.queued)).toHaveLength(1);
    const rows = await db
      .select()
      .from(deliveryInbox)
      .where(eq(deliveryInbox.ownerUserId, owner));
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Expected inbox row");
    workKeys.push(row.id);
    expect(
      await db
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "delivery.inbound"),
            eq(workItems.key, row.id),
          ),
        ),
    ).toHaveLength(1);
  });
});
test("outbound dedupe and atomic send transition preserve provider id, errors and status", async () => {
  await asOwner(async () => {
    const input = {
      ...scope,
      dedupeKey: `${prefix}:reply`,
      bindingId: null,
      deviceId: null,
      transport: "slack" as const,
      text: "Reply",
      kind: "reply" as const,
      requestId: null,
    };
    const offered = await Promise.all([
      store.offerOutbox(input),
      store.offerOutbox(input),
    ]);
    const row = offered.find((value) => value !== null);
    if (!row) throw new Error("Expected outbox row");
    workKeys.push(row.id);
    expect(offered.filter(Boolean)).toHaveLength(1);
    const started = await Promise.all([
      store.startOutbox(row.id),
      store.startOutbox(row.id),
    ]);
    expect(started.filter(Boolean)).toHaveLength(1);
    await store.setOutbox(
      row.id,
      "failed",
      "Provider unavailable",
      "provider-id",
    );
    expect(await store.outbox(row.id)).toMatchObject({
      state: "failed",
      error: "Provider unavailable",
      providerId: "provider-id",
    });
    expect(await store.startOutbox(row.id)).toBeNull();
    expect(
      await db
        .select()
        .from(deliveryOutbox)
        .where(eq(deliveryOutbox.ownerUserId, owner)),
    ).toHaveLength(1);
  });
});
/*
 * The Twilio status callback carries only a MessageSid (G01-C). Which outbox row that names is asked
 * as `platform`, and each row is updated in the tenant stamped on it, confirmed by its owner: a row
 * that names nobody, or names somebody other than its owner, is left exactly as it was. Called with
 * no frame, as the public webhook calls it, and inside a stranger's frame to show that the caller's
 * frame redirects nothing.
 */
test("an SMS status callback updates each outbox row in its own tenant and never as system", async () => {
  const sid = (label: string) => `${prefix}-sid-${label}`;
  const row = (label: string, tenantId: string) => ({
    tenantId,
    id: `${prefix}-sms-${label}`,
    ...scope,
    dedupeKey: `${prefix}:sms:${label}`,
    bindingId: null,
    deviceId: null,
    transport: "sms" as const,
    text: "Text",
    kind: "reply" as const,
    requestId: null,
    state: "sent" as const,
    providerId: sid(label),
  });
  const rows = [
    row("owned", owner),
    row("system", "system"),
    row("platform", "platform"),
    row("stranger", stranger),
  ];
  await runAsTenant("platform", () => db.insert(deliveryOutbox).values(rows));
  const read = (label: string) =>
    runAsTenant("platform", () =>
      db
        .select({
          tenantId: deliveryOutbox.tenantId,
          state: deliveryOutbox.state,
          error: deliveryOutbox.error,
        })
        .from(deliveryOutbox)
        .where(eq(deliveryOutbox.id, `${prefix}-sms-${label}`)),
    ).then(([found]) => found);
  try {
    await store.updateSmsStatus(sid("owned"), "delivered", null);
    expect(await read("owned")).toEqual({
      tenantId: owner,
      state: "delivered",
      error: null,
    });
    await runAsTenant(stranger, () =>
      store.updateSmsStatus(sid("owned"), "failed", "30003"),
    );
    expect(await read("owned")).toEqual({
      tenantId: owner,
      state: "failed",
      error: "30003",
    });
    for (const label of ["system", "platform", "stranger"]) {
      await store.updateSmsStatus(sid(label), "delivered", null);
      expect(await read(label)).toMatchObject({ state: "sent", error: null });
    }
  } finally {
    await runAsTenant("platform", () =>
      db.delete(deliveryOutbox).where(
        inArray(
          deliveryOutbox.id,
          rows.map((value) => value.id),
        ),
      ),
    );
  }
});

test("a paired chat turn is recorded once, running, and never queued", async () => {
  await asOwner(async () => {
    const binding = await store.bind({
      ...scope,
      transport: "slack",
      realm: `${prefix}-T`,
      identity: "UPAIR",
      address: "UPAIR",
    });
    const input = {
      ...scope,
      bindingId: binding.id,
      source: "slack" as const,
      realm: `${prefix}-T`,
      externalId: "opentag-thread:m1",
      text: "Hi",
    };
    const [first, second] = await Promise.all([
      store.recordInbox(input),
      store.recordInbox(input),
    ]);
    const recorded = first ?? second;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(recorded?.state).toBe("running");
    expect(
      await db
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "delivery.inbound"),
            eq(workItems.key, recorded?.id ?? ""),
          ),
        ),
    ).toHaveLength(0);
    expect(await store.botIdentity(bot)).toEqual({
      agentId: bot,
      name: "Delivery test Bot",
    });
  });
});
test("closing a binding's waiting rounds closes every row still waiting, and nothing still running", async () => {
  await asOwner(async () => {
    const binding = await store.bind({
      ...scope,
      transport: "feishu",
      realm: `${prefix}-F`,
      identity: "UMERGE#bot",
      address: "UMERGE",
    });
    const row = async (externalId: string) => {
      const recorded = await store.recordInbox({
        ...scope,
        bindingId: binding.id,
        source: "feishu",
        realm: `${prefix}-F`,
        externalId,
        text: externalId,
      });
      if (!recorded) throw new Error("not recorded");
      return recorded.id;
    };
    // A merged round of three waiting on a decision, and a newer message still running.
    const waiting = [await row("w1"), await row("w2"), await row("w3")];
    for (const id of waiting)
      await store.setInbox(id, "accepted", "Waiting for a person's decision.");
    const running = await row("r1");

    await store.closeWaitingInbox(binding.id, "sent");

    const states = await db
      .select({ id: deliveryInbox.id, state: deliveryInbox.state })
      .from(deliveryInbox)
      .where(inArray(deliveryInbox.id, [...waiting, running]));
    expect(
      Object.fromEntries(states.map((entry) => [entry.id, entry.state])),
    ).toEqual({
      [waiting[0] ?? ""]: "sent",
      [waiting[1] ?? ""]: "sent",
      [waiting[2] ?? ""]: "sent",
      [running]: "running",
    });
  });
});
/** The queue, handing out this message and no other: the queue is every test's. */
const only = (key: string) => ({
  ...createWorkQueue(db),
  claim: async ({
    kind,
    owner: worker,
    leaseMs,
  }: {
    kind: string;
    owner: string;
    leaseMs: number;
  }) => {
    const [item] = await asPlatform(() =>
      db
        .update(workItems)
        .set({
          claimedBy: worker,
          leaseUntil: new Date(Date.now() + leaseMs),
          attempts: 1,
        })
        .where(and(eq(workItems.kind, kind), eq(workItems.key, key)))
        .returning(),
    );
    return item ? [{ ...item, payload: {} }] : [];
  },
});
test.each([
  ["let on afterwards", true],
  ["refused, asked while they were out", false],
])(
  "a message in hand when its person is out and back in keeps the reason it was voided for (%s)",
  async (_how, allowed) => {
    const { id } = await asOwner(() =>
      store.offerInbox({
        ...scope,
        bindingId: null,
        source: "native",
        realm: owner,
        externalId: randomUUID(),
        text: "Hi",
      }),
    );
    if (!id) throw new Error("not queued");
    workKeys.push(id);
    let ran = false;
    const router = createDeliveryRouter({
      store,
      queue: only(id),
      owner: `worker-${id}`,
      authoriseScope: async () => {
        await suspendTenant(db, owner, { id: "admin" });
        await restoreTenant(db, owner);
        return allowed;
      },
      scopeFor: async () => null,
      runTurn: async () => {
        ran = true;
        return { replyText: "Reply" };
      },
      providers: {},
    });
    await asPlatform(() => router.sweep("delivery.inbound"));
    expect(ran).toBe(false);
    expect(await asOwner(() => store.inbox(id))).toMatchObject({
      state: "failed",
      error: VOIDED_REASON,
    });
  },
);
test.each([
  ["refused while they were out", "out"],
  ["asked while they were out, written once they were back", "back"],
])(
  "a reply waiting to go out to somebody disabled says it was voided (%s)",
  async (_how, by) => {
    const row = await asOwner(() =>
      store.offerOutbox({
        ...scope,
        dedupeKey: `${prefix}:${randomUUID()}`,
        bindingId: null,
        deviceId: null,
        transport: "slack",
        text: "Reply",
        kind: "reply",
        requestId: null,
      }),
    );
    if (!row) throw new Error("not queued");
    workKeys.push(row.id);
    const router = createDeliveryRouter({
      store,
      queue: only(row.id),
      owner: `worker-${row.id}`,
      authoriseScope: async () => {
        await suspendTenant(db, owner, { id: "admin" });
        if (by === "back") await restoreTenant(db, owner);
        return false;
      },
      accessLost: (userId) => accessLost(db, userId),
      scopeFor: async () => null,
      runTurn: async () => ({ replyText: "" }),
      providers: {},
    });
    await asPlatform(() => router.sweep("delivery.outbound"));
    if (by === "out") await restoreTenant(db, owner);
    expect(await asOwner(() => store.outbox(row.id))).toMatchObject({
      state: "failed",
      error: VOIDED_REASON,
    });
  },
);
test("SMS STOP keeps the binding connected but marked; START clears it", async () => {
  await asOwner(() =>
    store.bind({
      ...scope,
      transport: "sms",
      realm: `${prefix}-AC`,
      identity: "+15557654321",
      address: "+15557654321",
    }),
  );
  // STOP and START arrive by provider identity alone, which the webhook resolves as the platform.
  await asPlatform(async () => {
    expect(
      await store.setSmsOptOut(`${prefix}-AC`, "+15557654321", true),
    ).toEqual([
      expect.objectContaining({ ownerUserId: owner, channelId: channel }),
    ]);
    const optedOut = await store.findBinding(
      "sms",
      `${prefix}-AC`,
      "+15557654321",
    );
    expect(optedOut?.optedOutAt).toBeInstanceOf(Date);
    expect(optedOut?.enabled).toBe(true);
    await store.setSmsOptOut(`${prefix}-AC`, "+15557654321", false);
    expect(
      (await store.findBinding("sms", `${prefix}-AC`, "+15557654321"))
        ?.optedOutAt,
    ).toBeNull();
  });
});
test("a push token registered by one person cannot be moved to another person's account", async () => {
  const token = `ExponentPushToken[${prefix.replace(/[^A-Za-z0-9]/g, "")}]`;
  const projectId = randomUUID();
  const ownersDevice = randomUUID();
  await asOwner(() =>
    store.registerDevice({
      id: ownersDevice,
      ownerUserId: owner,
      token,
      projectId,
      platform: "ios",
    }),
  );
  await expect(
    asStranger(() =>
      store.registerDevice({
        id: randomUUID(),
        ownerUserId: stranger,
        token,
        projectId,
        platform: "ios",
      }),
    ),
  ).rejects.toThrow("already registered to another account");
  expect(await asOwner(() => store.devices(owner))).toEqual([
    expect.objectContaining({ id: ownersDevice, token }),
  ]);
  expect(await asStranger(() => store.devices(stranger))).toEqual([]);
  // The same person registering the same phone again keeps it.
  await asOwner(() =>
    store.registerDevice({
      id: ownersDevice,
      ownerUserId: owner,
      token,
      projectId,
      platform: "ios",
    }),
  );
  expect(await asOwner(() => store.devices(owner))).toEqual([
    expect.objectContaining({ id: ownersDevice, token }),
  ]);
  // Signing out on the phone takes the device off the owner's list.
  await asOwner(() => store.removeDevice(owner, ownersDevice));
  expect(await asOwner(() => store.devices(owner))).toEqual([]);
});

/*
 * After the owner signs out on the phone, the next person to sign in there takes its push token.
 * Both people act in their own frames, as production does: the previous owner's row is stamped with
 * their tenant, so registerDevice retires that disabled row in the platform frame and writes the new
 * person's row in their own frame, stamped with their tenant.
 */
test("after the owner signs out on a phone, the next person to sign in there takes its push token", async () => {
  const token = `ExponentPushToken[${prefix.replace(/[^A-Za-z0-9]/g, "")}handover]`;
  const projectId = randomUUID();
  const ownersDevice = randomUUID();
  await asOwner(() =>
    store.registerDevice({
      id: ownersDevice,
      ownerUserId: owner,
      token,
      projectId,
      platform: "ios",
    }),
  );
  await asOwner(() => store.removeDevice(owner, ownersDevice));
  const next = randomUUID();
  await asStranger(() =>
    store.registerDevice({
      id: next,
      ownerUserId: stranger,
      token,
      projectId,
      platform: "ios",
    }),
  );
  expect(await asStranger(() => store.devices(stranger))).toEqual([
    expect.objectContaining({ id: next, token }),
  ]);
  expect(await asOwner(() => store.devices(owner))).toEqual([]);
  // The moved row is the new person's in the database too, not a row of the old tenant's.
  const rows = await asPlatform(() =>
    db
      .select({
        tenantId: pushDevices.tenantId,
        ownerUserId: pushDevices.ownerUserId,
      })
      .from(pushDevices)
      .where(eq(pushDevices.token, token)),
  );
  expect(rows).toEqual([{ tenantId: stranger, ownerUserId: stranger }]);
  // And while the new person is signed in, the previous owner cannot take it back.
  await expect(
    asOwner(() =>
      store.registerDevice({
        id: randomUUID(),
        ownerUserId: owner,
        token,
        projectId,
        platform: "ios",
      }),
    ),
  ).rejects.toThrow("already registered to another account");
});
