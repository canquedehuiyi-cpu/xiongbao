import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { englishName } from "../brand";
import type { Database } from "../db/client";
import { agents } from "../db/schema/core";
import { agentProfiles } from "../db/schema/coworker";
import {
  type DeliveryChallenge,
  deliveryBindings,
  deliveryChallenges,
  deliveryInbox,
  deliveryOutbox,
  pushDevices,
} from "../db/schema/delivery";
import {
  proactiveSettings,
  proactiveSuggestions,
} from "../db/schema/proactive";
import { workItems } from "../db/schema/work";
import { runAsClaimedTenant, runAsTenant } from "../tenant/context";
import {
  type BindingTransport,
  type DeliveryBinding,
  type DeliveryKind,
  DeliveryNotFoundError,
  DeliveryRefusedError,
  type DeliveryScope,
  type DeliveryState,
  type PushDevice,
} from "./types";
export function createDeliveryStore(database: Database) {
  async function enqueue(
    db: Pick<Database, "insert" | "execute">,
    kind: string,
    key: string,
    runAt?: Date,
    payload: Record<string, unknown> = {},
  ) {
    await db
      .insert(workItems)
      .values({ kind, key, payload, ...(runAt ? { runAt } : {}) })
      .onConflictDoNothing();
    await db.execute(sql`select pg_notify('xiongbao_work_offered', ${kind})`);
  }
  return {
    async listBindings(owner: string) {
      return database
        .select()
        .from(deliveryBindings)
        .where(eq(deliveryBindings.ownerUserId, owner));
    },
    async binding(id: string) {
      return (
        (
          await database
            .select()
            .from(deliveryBindings)
            .where(eq(deliveryBindings.id, id))
        )[0] ?? null
      );
    },
    async findBinding(
      transport: BindingTransport,
      realm: string,
      identity: string,
      address?: string,
    ) {
      return (
        (
          await database
            .select()
            .from(deliveryBindings)
            .where(
              and(
                eq(deliveryBindings.transport, transport),
                eq(deliveryBindings.realm, realm),
                eq(deliveryBindings.identity, identity),
                eq(deliveryBindings.enabled, true),
                ...(address ? [eq(deliveryBindings.address, address)] : []),
              ),
            )
        )[0] ?? null
      );
    },
    async bindingsFor(scope: DeliveryScope) {
      return database
        .select()
        .from(deliveryBindings)
        .where(
          and(
            eq(deliveryBindings.ownerUserId, scope.ownerUserId),
            eq(deliveryBindings.channelId, scope.channelId),
            eq(deliveryBindings.agentId, scope.agentId),
            eq(deliveryBindings.threadId, scope.threadId),
            eq(deliveryBindings.enabled, true),
          ),
        );
    },
    /**
     * The person's connected chat and SMS accounts, most recently used first: by the last message
     * they sent through one, or when it was connected if they never have. A ping goes into the first
     * one on each platform, the conversation they are most likely looking at.
     */
    async bindingsByUse(owner: string): Promise<DeliveryBinding[]> {
      const usedAt = sql`greatest(${deliveryBindings.createdAt}, (select max(${deliveryInbox.createdAt}) from ${deliveryInbox} where ${deliveryInbox.ownerUserId} = ${deliveryBindings.ownerUserId} and ${deliveryInbox.bindingId} = ${deliveryBindings.id}))`;
      return database
        .select()
        .from(deliveryBindings)
        .where(
          and(
            eq(deliveryBindings.ownerUserId, owner),
            eq(deliveryBindings.enabled, true),
          ),
        )
        .orderBy(desc(usedAt), asc(deliveryBindings.id));
    },
    /**
     * Where the items a ping carries were found: each one's check-in conversation with its Bot,
     * newest item first. A ping's push is filed under the first of these the person can still reach.
     */
    async checkInConversations(
      owner: string,
      suggestionIds: string[],
    ): Promise<{ agentId: string; channelId: string }[]> {
      if (suggestionIds.length === 0) return [];
      return database
        .select({
          agentId: proactiveSuggestions.agentId,
          channelId: proactiveSettings.channelId,
        })
        .from(proactiveSuggestions)
        .innerJoin(
          proactiveSettings,
          eq(proactiveSettings.id, proactiveSuggestions.settingId),
        )
        .where(
          and(
            eq(proactiveSuggestions.ownerUserId, owner),
            inArray(proactiveSuggestions.id, suggestionIds),
          ),
        )
        .orderBy(
          desc(proactiveSuggestions.createdAt),
          desc(proactiveSuggestions.id),
        );
    },
    async bind(input: Omit<DeliveryBinding, "id" | "enabled">) {
      /*
       * An identity already held by another person cannot be seen from the caller's frame: the
       * holder's row is stamped with the holder's tenant, so the transaction below would upsert
       * onto that invisible conflict row and die as a bare 42501 from row-level security before
       * the refusal could answer. Who holds the identity is therefore read in the platform frame
       * -- the only frame that sees every stamped row -- and a holder who is not the caller is
       * refused here, with the sentence the transaction's `!bound` fallback gives. Nothing about
       * the holder's row is written or returned here: the unique constraint and the `setWhere`
       * guard below stay as the backstop behind this read. (The same shape as `registerDevice`'s
       * holder lookup above.)
       */
      const [held] = await runAsTenant("platform", () =>
        database
          .select({ ownerUserId: deliveryBindings.ownerUserId })
          .from(deliveryBindings)
          .where(
            and(
              eq(deliveryBindings.transport, input.transport),
              eq(deliveryBindings.realm, input.realm),
              eq(deliveryBindings.identity, input.identity),
            ),
          )
          .limit(1),
      );
      if (held && held.ownerUserId !== input.ownerUserId)
        throw new DeliveryRefusedError(
          "That identity is already connected to another person.",
        );
      return database.transaction(async (tx) => {
        const existing = (
          await tx
            .select()
            .from(deliveryBindings)
            .where(
              and(
                eq(deliveryBindings.transport, input.transport),
                eq(deliveryBindings.realm, input.realm),
                eq(deliveryBindings.identity, input.identity),
              ),
            )
            .for("update")
        )[0];
        if (existing && existing.ownerUserId !== input.ownerUserId)
          throw new DeliveryRefusedError(
            "That identity is already connected to another person.",
          );
        const row = {
          ...input,
          id: existing?.id ?? randomUUID(),
          enabled: true,
        };
        /*
         * Two steps instead of `ON CONFLICT DO UPDATE ... WHERE`. PostgreSQL 17.12 (CVE-2026-120154)
         * checks the conflicting row against the UPDATE row-security policy before it evaluates that
         * WHERE, so a row stamped for another tenant raised 42501 instead of returning no row. A plain
         * UPDATE just filters such a row out, and the refusal below is the same on every version.
         */
        const [inserted] = await tx
          .insert(deliveryBindings)
          .values(row)
          .onConflictDoNothing({
            target: [
              deliveryBindings.transport,
              deliveryBindings.realm,
              deliveryBindings.identity,
            ],
          })
          .returning();
        const bound =
          inserted ??
          (
            await tx
              .update(deliveryBindings)
              .set({
                channelId: row.channelId,
                agentId: row.agentId,
                threadId: row.threadId,
                address: row.address,
                mentionId: row.mentionId ?? null,
                enabled: true,
                /*
                 * Relinking restamps the row as the tenant this runs as: the owner's own frame on
                 * every link path (G01). A binding linked before the OpenTag route was framed carries
                 * `system`, which delivery now refuses; linking it again is how it recovers.
                 */
                tenantId: sql`current_setting('app.tenant_id', true)`,
              })
              .where(
                and(
                  eq(deliveryBindings.transport, input.transport),
                  eq(deliveryBindings.realm, input.realm),
                  eq(deliveryBindings.identity, input.identity),
                  eq(deliveryBindings.ownerUserId, input.ownerUserId),
                ),
              )
              .returning()
          )[0];
        if (!bound)
          throw new DeliveryRefusedError(
            "That identity is already connected to another person.",
          );
        return bound;
      });
    },
    async removeBinding(owner: string, id: string) {
      const rows = await database
        .update(deliveryBindings)
        .set({ enabled: false })
        .where(
          and(
            eq(deliveryBindings.ownerUserId, owner),
            eq(deliveryBindings.id, id),
          ),
        )
        .returning();
      if (!rows.length)
        throw new DeliveryNotFoundError("Connection not found.");
    },
    async challenge(
      scope: DeliveryScope,
      transport: BindingTransport,
      address: string | null,
    ) {
      const id = randomUUID();
      await database.insert(deliveryChallenges).values({
        id,
        ...scope,
        transport,
        address,
        expiresAt: sql`now() + interval '10 minutes'`,
      });
      return id;
    },
    async readChallenge(
      id: string,
      owner?: string,
    ): Promise<(DeliveryChallenge & { tenantId: string }) | null> {
      return (
        (
          await database
            .select()
            .from(deliveryChallenges)
            .where(
              and(
                eq(deliveryChallenges.id, id),
                isNull(deliveryChallenges.consumedAt),
                sql`${deliveryChallenges.expiresAt} > now()`,
                ...(owner ? [eq(deliveryChallenges.ownerUserId, owner)] : []),
              ),
            )
        )[0] ?? null
      );
    },
    async consumeChallenge(id: string, owner: string) {
      const rows = await database
        .update(deliveryChallenges)
        .set({ consumedAt: sql`now()` })
        .where(
          and(
            eq(deliveryChallenges.id, id),
            eq(deliveryChallenges.ownerUserId, owner),
            isNull(deliveryChallenges.consumedAt),
            sql`${deliveryChallenges.expiresAt} > now()`,
          ),
        )
        .returning();
      return rows.length === 1;
    },
    async registerDevice(input: Omit<PushDevice, "enabled">) {
      // A token already held by someone else moves only once its owner has signed out on that phone
      // (which disables the row). Otherwise anyone who learned a token could take over its
      // notifications, approval and sign-in links included.
      //
      // The holder's row is stamped with the holder's tenant, so the caller's own frame can neither
      // see it nor take it over (the upsert below would hit row-level security). Who holds the token
      // is therefore read in the platform frame, and only a disabled row of somebody else's is
      // retired there; nothing about it is returned to the caller beyond the refusal it already got.
      // The new row is then written in the caller's own frame, stamped with their tenant.
      const [held] = await runAsTenant("platform", () =>
        database
          .select({
            ownerUserId: pushDevices.ownerUserId,
            enabled: pushDevices.enabled,
          })
          .from(pushDevices)
          .where(eq(pushDevices.token, input.token))
          .limit(1),
      );
      if (held && held.ownerUserId !== input.ownerUserId) {
        if (held.enabled)
          throw new DeliveryRefusedError(
            `This device is already registered to another account. Sign out of ${englishName()} on it first.`,
          );
        await runAsTenant("platform", () =>
          database
            .delete(pushDevices)
            .where(
              and(
                eq(pushDevices.token, input.token),
                eq(pushDevices.ownerUserId, held.ownerUserId),
                eq(pushDevices.enabled, false),
              ),
            ),
        );
      }
      const [device] = await database
        .insert(pushDevices)
        .values({ ...input, enabled: true })
        .onConflictDoUpdate({
          target: pushDevices.token,
          set: {
            id: input.id,
            ownerUserId: input.ownerUserId,
            projectId: input.projectId,
            platform: input.platform,
            enabled: true,
          },
          setWhere: or(
            eq(pushDevices.ownerUserId, input.ownerUserId),
            eq(pushDevices.enabled, false),
          ),
        })
        .returning();
      if (!device)
        throw new DeliveryRefusedError(
          `This device is already registered to another account. Sign out of ${englishName()} on it first.`,
        );
      return device;
    },
    async devices(owner: string) {
      return database
        .select()
        .from(pushDevices)
        .where(
          and(
            eq(pushDevices.ownerUserId, owner),
            eq(pushDevices.enabled, true),
          ),
        );
    },
    async device(id: string) {
      return (
        (
          await database
            .select()
            .from(pushDevices)
            .where(eq(pushDevices.id, id))
        )[0] ?? null
      );
    },
    async removeDevice(owner: string, id: string) {
      await database
        .update(pushDevices)
        .set({ enabled: false })
        .where(and(eq(pushDevices.id, id), eq(pushDevices.ownerUserId, owner)));
    },
    /**
     * A turn a paired chat surface is running right now, recorded for dedupe and visibility only.
     * Deliberately not enqueued: the caller runs it inline and streams the answer back, so a queued
     * copy would run the same message twice. Returns null when this provider message was seen before.
     */
    async recordInbox(
      input: DeliveryScope & {
        bindingId: string;
        source: BindingTransport;
        realm: string;
        externalId: string;
        text: string;
      },
    ) {
      const [row] = await database
        .insert(deliveryInbox)
        .values({ ...input, id: randomUUID(), state: "running" })
        .onConflictDoNothing()
        .returning();
      return row ?? null;
    },
    /**
     * Twilio Advanced Opt-Out. The binding stays connected (START clears it); outbound sends see the
     * mark and record `opted_out`. A person who disconnects in XiongBao still disables it outright.
     */
    async setSmsOptOut(realm: string, identity: string, optedOut: boolean) {
      return database
        .update(deliveryBindings)
        .set({ optedOutAt: optedOut ? sql`now()` : null })
        .where(
          and(
            eq(deliveryBindings.transport, "sms"),
            eq(deliveryBindings.realm, realm),
            eq(deliveryBindings.identity, identity),
            eq(deliveryBindings.enabled, true),
          ),
        )
        .returning({
          id: deliveryBindings.id,
          // Whose binding it is, so each audit row is written as that person (G01).
          tenantId: deliveryBindings.tenantId,
          ownerUserId: deliveryBindings.ownerUserId,
          channelId: deliveryBindings.channelId,
        });
    },
    /** The Bot's display name and avatar seed, so a chat surface can post under its identity. */
    async botIdentity(agentId: string) {
      const [row] = await database
        .select({ name: agents.name, avatarSeed: agentProfiles.avatarSeed })
        .from(agents)
        .leftJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .where(eq(agents.id, agentId))
        .limit(1);
      return row
        ? {
            agentId,
            name: row.name,
            ...(row.avatarSeed ? { avatarSeed: row.avatarSeed } : {}),
          }
        : null;
    },
    async inbox(id: string) {
      return (
        (
          await database
            .select()
            .from(deliveryInbox)
            .where(eq(deliveryInbox.id, id))
        )[0] ?? null
      );
    },
    /**
     * The newest message that came in through this binding, or null. 微信的回复只发给「入站来源为微信、
     * 还停在等人处理」的那一轮，路由用它判断（router.ts `notify`）。
     */
    async latestInbox(bindingId: string) {
      return (
        (
          await database
            .select()
            .from(deliveryInbox)
            .where(eq(deliveryInbox.bindingId, bindingId))
            .orderBy(desc(deliveryInbox.createdAt), desc(deliveryInbox.id))
            .limit(1)
        )[0] ?? null
      );
    },
    async offerInbox(
      input: DeliveryScope & {
        bindingId: string | null;
        source: BindingTransport | "native";
        realm: string;
        externalId: string;
        text: string;
      },
    ) {
      return database.transaction(async (tx) => {
        const [row] = await tx
          .insert(deliveryInbox)
          .values({ ...input, id: randomUUID() })
          .onConflictDoNothing()
          .returning();
        if (!row) return { queued: false };
        // The conversation's messages are done in the order they came (`router.ts` `sweep`).
        await enqueue(tx, "delivery.inbound", row.id, undefined, {
          threadId: row.threadId,
        });
        return { queued: true, id: row.id };
      });
    },
    /**
     * 一条在本进程里等着开工的消息，在工作队列里留个底：和排着队的一样，只是由 `owner` 领着，续着租就没有人来动它。进程
     * 没了，租约到期，就从队列里接着做（`router.ts` `deliver`）。`payload`：到时候除了这一行还要知道的。又有话并进来时
     * 再调一次。
     */
    async parkInbox(
      id: string,
      {
        owner,
        leaseMs,
        payload,
      }: { owner: string; leaseMs: number; payload: Record<string, unknown> },
    ) {
      await database.transaction(async (tx) => {
        await tx
          .update(deliveryInbox)
          .set({ state: "queued", error: null })
          .where(
            and(eq(deliveryInbox.id, id), eq(deliveryInbox.state, "running")),
          );
        const held = {
          claimedBy: owner,
          leaseUntil: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
          finishedAt: null,
          updatedAt: sql`now()`,
        };
        await tx
          .insert(workItems)
          .values({ kind: "delivery.inbound", key: id, payload, ...held })
          .onConflictDoUpdate({
            target: [workItems.kind, workItems.key],
            set: {
              ...held,
              // Added to, not replaced: a mark left on it meanwhile (`accountCut`) stays.
              payload: sql`${workItems.payload} || ${JSON.stringify(payload)}::text::jsonb`,
            },
            setWhere: or(
              isNotNull(workItems.finishedAt),
              eq(workItems.claimedBy, owner),
            ),
          });
      });
    },
    /** 轮到它了：从队列里拿回来，由本进程开工。答 false 是它已经不归 `owner` 了，别处在做，或者已经作废。 */
    async takeInbox(id: string, owner: string) {
      return database.transaction(async (tx) => {
        const [mine] = await tx
          .update(workItems)
          .set({
            finishedAt: sql`now()`,
            claimedBy: null,
            leaseUntil: null,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(workItems.kind, "delivery.inbound"),
              eq(workItems.key, id),
              eq(workItems.claimedBy, owner),
              isNull(workItems.finishedAt),
            ),
          )
          .returning({ key: workItems.key });
        if (!mine) return false;
        const waiting = await tx
          .update(deliveryInbox)
          .set({ state: "running" })
          .where(
            and(eq(deliveryInbox.id, id), eq(deliveryInbox.state, "queued")),
          )
          .returning({ id: deliveryInbox.id });
        return waiting.length > 0;
      });
    },
    async setInbox(
      id: string,
      state: DeliveryState,
      error: string | null = null,
    ) {
      await database
        .update(deliveryInbox)
        .set({ state, error })
        .where(eq(deliveryInbox.id, id));
    },
    /**
     * 这个绑定上停着等人处理（`accepted`）的入站行一起置终态：回复交出去了，或者交不出去。连发合并的一轮带着
     * 好几行，一条语句一起改；正在跑的行（`running`）不碰。
     */
    async closeWaitingInbox(
      bindingId: string,
      state: DeliveryState,
      error: string | null = null,
    ) {
      await database
        .update(deliveryInbox)
        .set({ state, error })
        .where(
          and(
            eq(deliveryInbox.bindingId, bindingId),
            eq(deliveryInbox.state, "accepted"),
          ),
        );
    },
    async outbox(id: string) {
      return (
        (
          await database
            .select()
            .from(deliveryOutbox)
            .where(eq(deliveryOutbox.id, id))
        )[0] ?? null
      );
    },
    /** The outbox row a dedupe key names, as far as the caller's frame sees one. */
    async outboxByKey(dedupeKey: string) {
      return (
        (
          await database
            .select()
            .from(deliveryOutbox)
            .where(eq(deliveryOutbox.dedupeKey, dedupeKey))
        )[0] ?? null
      );
    },
    async offerOutbox(
      input: DeliveryScope & {
        dedupeKey: string;
        bindingId: string | null;
        deviceId: string | null;
        transport: BindingTransport | "push";
        text: string;
        kind: DeliveryKind;
        requestId: string | null;
        /** Held until then (the person's quiet hours): the send is not claimable before this moment. */
        runAt?: Date;
      },
    ) {
      const { runAt, ...columns } = input;
      return database.transaction(async (tx) => {
        const [row] = await tx
          .insert(deliveryOutbox)
          .values({ ...columns, id: randomUUID() })
          .onConflictDoNothing()
          .returning();
        if (row) await enqueue(tx, "delivery.outbound", row.id, runAt);
        return row ?? null;
      });
    },
    async startOutbox(id: string) {
      return (
        (
          await database
            .update(deliveryOutbox)
            .set({ state: "running" })
            .where(
              and(
                eq(deliveryOutbox.id, id),
                eq(deliveryOutbox.state, "queued"),
              ),
            )
            .returning()
        )[0] ?? null
      );
    },
    async setOutbox(
      id: string,
      state: DeliveryState,
      error: string | null = null,
      providerId?: string,
    ) {
      await database
        .update(deliveryOutbox)
        .set({ state, error, ...(providerId ? { providerId } : {}) })
        .where(eq(deliveryOutbox.id, id));
    },
    async offerReceipt(id: string) {
      await enqueue(
        database,
        "delivery.push-receipt",
        id,
        new Date(Date.now() + 15 * 60_000),
      );
    },
    /**
     * A provider's status callback for one sent SMS (G01).
     *
     * The callback carries no person, only Twilio's message id, so which outbox row it names is a
     * question across tenants and is asked as `platform`. Each row is then updated in the tenant the
     * database stamped on it, confirmed by its owner; a row that names nobody is left as it is and
     * logged. Nothing the provider sends chooses the tenant.
     */
    async updateSmsStatus(
      providerId: string,
      state: "delivered" | "failed" | "sent",
      error: string | null,
    ) {
      // The whole callback is the platform's: it hands each row to its own tenant, and the frame the
      // caller arrived in decides nothing.
      await runAsTenant("platform", async () => {
        const rows = await database
          .select({
            id: deliveryOutbox.id,
            tenantId: deliveryOutbox.tenantId,
            ownerUserId: deliveryOutbox.ownerUserId,
          })
          .from(deliveryOutbox)
          .where(
            and(
              eq(deliveryOutbox.transport, "sms"),
              eq(deliveryOutbox.providerId, providerId),
            ),
          );
        for (const row of rows) {
          const updated = await runAsClaimedTenant(
            row,
            row.ownerUserId,
            async () => {
              await database
                .update(deliveryOutbox)
                .set({ state, error })
                .where(eq(deliveryOutbox.id, row.id));
            },
          );
          if (!updated.ran)
            console.warn(
              JSON.stringify({
                type: "sms-status-untrusted-tenant",
                outboxId: row.id,
                reason: updated.reason,
              }),
            );
        }
      });
    },
    async history(owner: string) {
      return database
        .select()
        .from(deliveryOutbox)
        .where(eq(deliveryOutbox.ownerUserId, owner))
        .orderBy(desc(deliveryOutbox.createdAt))
        .limit(100);
    },
  };
}
export type DeliveryStore = ReturnType<typeof createDeliveryStore>;
