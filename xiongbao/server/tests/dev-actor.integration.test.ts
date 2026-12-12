import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  DEV_ACTOR,
  initializeDevActorUser,
  provisionDevActorTenant,
} from "../src/auth/dev-actor";
import { createDatabase } from "../src/db/client";
import { agentProfiles, agents, subscriptions, users } from "../src/db/schema";
import { createProfileStore } from "../src/people/profile";
import { createQuotaService } from "../src/quota/limits";
import { isTenantFramed, runAsTenant } from "../src/tenant/context";
import { avatarAgentId, provisionTenant } from "../src/tenant/provisioning";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const databaseUrl = testDatabaseUrl();
const database = createDatabase(databaseUrl, TEST_POOL);

afterAll(async () => {
  await database.$client.close();
});

describe("development actor persistence", () => {
  test("does not access the database when disabled", async () => {
    const inaccessibleDatabase = {
      get insert(): never {
        throw new Error("disabled initialization accessed the database");
      },
    };

    expect(await initializeDevActorUser(inaccessibleDatabase, false)).toBe(
      false,
    );
  });

  test("writes only when enabled and restores the canonical user identity", async () => {
    const rollback = new Error("rollback development actor test");

    // The development actor's own row, so its own frame.
    await expect(
      runAsTenant(DEV_ACTOR.id, () =>
        database.transaction(async (transaction) => {
          await transaction.delete(users).where(eq(users.id, DEV_ACTOR.id));

          expect(await initializeDevActorUser(transaction, false)).toBe(false);
          expect(
            await transaction
              .select()
              .from(users)
              .where(eq(users.id, DEV_ACTOR.id)),
          ).toEqual([]);

          expect(await initializeDevActorUser(transaction, true)).toBe(true);
          const firstRows = await transaction
            .select()
            .from(users)
            .where(eq(users.id, DEV_ACTOR.id));
          expect(firstRows).toHaveLength(1);
          expect(firstRows[0]).toMatchObject({
            id: DEV_ACTOR.id,
            email: DEV_ACTOR.email,
            name: DEV_ACTOR.name ?? DEV_ACTOR.email,
            emailVerified: false,
            groups: [],
            createdAt: expect.any(Date),
            updatedAt: expect.any(Date),
          });

          await transaction
            .update(users)
            .set({
              email: `changed-${randomUUID()}@example.test`,
              name: "Changed",
            })
            .where(eq(users.id, DEV_ACTOR.id));
          expect(await initializeDevActorUser(transaction, true)).toBe(true);

          const restoredRows = await transaction
            .select()
            .from(users)
            .where(eq(users.id, DEV_ACTOR.id));
          expect(restoredRows).toHaveLength(1);
          expect(restoredRows[0]).toMatchObject({
            id: DEV_ACTOR.id,
            email: DEV_ACTOR.email,
            name: "Changed",
          });

          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  test("profile edits survive startup without changing identity or onboarding", async () => {
    const rollback = new Error("rollback profile test");
    await expect(
      // The development actor's own row, so its own frame.
      runAsTenant(DEV_ACTOR.id, () =>
        database.transaction(async (transaction) => {
          await initializeDevActorUser(transaction, true);
          const profile = createProfileStore(transaction);
          expect((await profile.read(DEV_ACTOR.id)).needsName).toBe(true);
          await transaction
            .update(users)
            .set({
              preferences: { selfHostBannerDismissed: true },
              onboardingCompletedAt: new Date("2026-01-01"),
            })
            .where(eq(users.id, DEV_ACTOR.id));
          await profile.save(DEV_ACTOR.id, "Sam");
          await initializeDevActorUser(transaction, true);
          expect(await profile.read(DEV_ACTOR.id)).toEqual({
            name: "Sam",
            needsName: false,
          });
          const [user] = await transaction
            .select()
            .from(users)
            .where(eq(users.id, DEV_ACTOR.id));
          expect(user).toMatchObject({
            id: DEV_ACTOR.id,
            email: DEV_ACTOR.email,
            preferences: {
              selfHostBannerDismissed: true,
              profileNameSet: true,
            },
            onboardingCompletedAt: new Date("2026-01-01"),
          });
          // Even deliberately choosing the old placeholder counts as completing the prompt.
          await profile.save(DEV_ACTOR.id, DEV_ACTOR.email);
          await initializeDevActorUser(transaction, true);
          expect((await profile.read(DEV_ACTOR.id)).needsName).toBe(false);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  test("fails loudly when another user owns the development email", async () => {
    const conflictingUserId = `dev-actor-conflict-${randomUUID()}`;

    await expect(
      runAsTenant(DEV_ACTOR.id, () =>
        database.transaction(async (transaction) => {
          await transaction.delete(users).where(eq(users.id, DEV_ACTOR.id));
          await transaction.insert(users).values({
            id: conflictingUserId,
            email: DEV_ACTOR.email,
            name: "Conflicting User",
          });

          await initializeDevActorUser(transaction, true);
        }),
      ),
    ).rejects.toThrow();

    expect(
      await runAsTenant(DEV_ACTOR.id, () =>
        database.select().from(users).where(eq(users.id, conflictingUserId)),
      ),
    ).toEqual([]);
  });

  test("the single-user actor gets one Pro subscription row, however often it starts", async () => {
    const inaccessibleDatabase = {
      get select(): never {
        throw new Error("disabled provisioning accessed the database");
      },
      get insert(): never {
        throw new Error("disabled provisioning accessed the database");
      },
    } as unknown as Parameters<typeof provisionDevActorTenant>[0];
    expect(await provisionDevActorTenant(inaccessibleDatabase, false)).toBe(
      false,
    );

    const owned = () =>
      runAsTenant(DEV_ACTOR.id, async () => ({
        subscriptions: await database
          .select({ id: subscriptions.id, planId: subscriptions.planId })
          .from(subscriptions)
          .where(eq(subscriptions.tenantId, DEV_ACTOR.id)),
        avatar: await database
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, avatarAgentId(DEV_ACTOR.id))),
      }));
    // Other suites share the actor's tenant; only what this test created is removed afterwards.
    const before = await owned();
    // As src/index.ts calls it at boot: no frame around it. Every access needs a frame, so an
    // unframed statement would reject: this proves the upsert opens its own `platform` frame
    // (G01-E P3).
    expect(isTenantFramed()).toBe(false);
    expect(await initializeDevActorUser(database, true)).toBe(true);
    expect(
      await runAsTenant(DEV_ACTOR.id, () =>
        database
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(eq(users.id, DEV_ACTOR.id)),
      ),
    ).toEqual([{ id: DEV_ACTOR.id, email: DEV_ACTOR.email }]);
    try {
      expect(await provisionDevActorTenant(database, true)).toBe(true);
      expect(await provisionDevActorTenant(database, true)).toBe(true);
      const after = await owned();
      expect(after.subscriptions).toHaveLength(
        Math.max(1, before.subscriptions.length),
      );
      if (before.subscriptions.length === 0)
        expect(after.subscriptions[0]?.planId).toBe("pro");
      expect(after.avatar).toHaveLength(1);
      if (before.subscriptions.length === 0) {
        // F03 / P0-1：自托管的唯一一个人不被 Free 锁住自带模型。
        const plan = await createQuotaService(database).planFor(DEV_ACTOR.id);
        expect(plan.id).toBe("pro");
        expect(plan.limits.customModels).toBeTrue();
      }
    } finally {
      await runAsTenant(DEV_ACTOR.id, async () => {
        if (before.avatar.length === 0) {
          await database
            .delete(agentProfiles)
            .where(eq(agentProfiles.agentId, avatarAgentId(DEV_ACTOR.id)));
          await database
            .delete(agents)
            .where(eq(agents.id, avatarAgentId(DEV_ACTOR.id)));
        }
        if (before.subscriptions.length === 0)
          await database
            .delete(subscriptions)
            .where(eq(subscriptions.tenantId, DEV_ACTOR.id));
      });
    }
  });

  test("升级：已有单用户实例开通时写下、从没切过的 Free 行，启动时改成 Pro；管理员切过的保留", async () => {
    const rollback = new Error("rollback single-user plan upgrade test");
    const planOf = async (transaction: typeof database) =>
      (
        await transaction
          .select({ planId: subscriptions.planId })
          .from(subscriptions)
          .where(eq(subscriptions.tenantId, DEV_ACTOR.id))
      ).map((row) => row.planId);
    await expect(
      runAsTenant(DEV_ACTOR.id, () =>
        database.transaction(async (transaction) => {
          const tx = transaction as unknown as typeof database;
          await initializeDevActorUser(transaction, true);
          // 旧版本开通时写下的那一行：Free，从没被改过（updated_at = created_at）。
          await transaction
            .delete(subscriptions)
            .where(eq(subscriptions.tenantId, DEV_ACTOR.id));
          await transaction
            .insert(subscriptions)
            .values({ tenantId: DEV_ACTOR.id, planId: "free" });
          expect(await provisionDevActorTenant(tx, true)).toBe(true);
          expect(await planOf(tx)).toEqual(["pro"]);

          // 管理员在 /settings/plans 主动切回 Free（`POST /api/quota/plan` 会动 updated_at）：下次启动不改回去。
          await transaction
            .update(subscriptions)
            .set({ planId: "free", updatedAt: new Date(Date.now() + 60_000) })
            .where(eq(subscriptions.tenantId, DEV_ACTOR.id));
          expect(await provisionDevActorTenant(tx, true)).toBe(true);
          expect(await planOf(tx)).toEqual(["free"]);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  test("多租户不变：普通租户开通仍是 Free，不能自带模型", async () => {
    const id = `plain-tenant-${randomUUID()}`;
    const email = `${id}@example.test`;
    await runAsTenant(id, () =>
      database.insert(users).values({ id, email, name: id }),
    );
    try {
      await provisionTenant(database, { id, email, name: id });
      const rows = await runAsTenant(id, () =>
        database
          .select({ planId: subscriptions.planId })
          .from(subscriptions)
          .where(eq(subscriptions.tenantId, id)),
      );
      expect(rows).toEqual([{ planId: "free" }]);
      const plan = await createQuotaService(database).planFor(id);
      expect(plan.id).toBe("free");
      expect(plan.limits.customModels).toBeFalse();
      expect(plan.limits.tasksPerMonth).toBe(50);
    } finally {
      await runAsTenant(id, async () => {
        await database
          .delete(agentProfiles)
          .where(eq(agentProfiles.agentId, avatarAgentId(id)));
        await database.delete(agents).where(eq(agents.tenantId, id));
        await database
          .delete(subscriptions)
          .where(eq(subscriptions.tenantId, id));
        await database.delete(users).where(eq(users.id, id));
      });
    }
  });
});
