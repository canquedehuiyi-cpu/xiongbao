import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { setRole } from "../src/auth/roles";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agents,
  auditEvents,
  revokedAccess,
  routines,
  sessions,
  signupInvitations,
  userRoles,
  users,
} from "../src/db/schema";
import { createClosureStore } from "../src/people/closure";
import { SELF_CLOSURE } from "../src/people/self-closure";
import { createPeopleStore } from "../src/people/store";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/** Closing an account against a real database: what stops, and that nothing the person made is gone. */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const mine = `%-${suite}@closure.test`;
const people = createPeopleStore(database, []);
const store = createClosureStore(
  database,
  people,
  async ({ hash, password }) => hash === `hash of ${password}`,
);
const made: string[] = [];
let releaseRoleWriter: (() => Promise<void>) | undefined;
/** Administrators another suite left in this database, away while the last-administrator rule is asked. */
let otherAdmins: string[] = [];

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  await asPlatform(async () => {
    otherAdmins = (
      await database
        .select({ email: users.email })
        .from(users)
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .leftJoin(revokedAccess, eq(revokedAccess.email, users.email))
        .where(eq(userRoles.role, "admin"))
    ).map((row) => row.email.toLowerCase());
    if (otherAdmins.length > 0)
      await database
        .insert(revokedAccess)
        .values(
          otherAdmins.map((email) => ({ email, revokedBy: `test ${suite}` })),
        )
        .onConflictDoNothing();
  });
});

afterAll(async () => {
  for (const id of made)
    await runAsTenant(id, async () => {
      await database.delete(routines).where(eq(routines.tenantId, id));
      await database.delete(agents).where(eq(agents.tenantId, id));
    });
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.revokedBy, `test ${suite}`));
    await database.delete(revokedAccess).where(like(revokedAccess.email, mine));
    if (made.length > 0) {
      await database.delete(accounts).where(inArray(accounts.userId, made));
      await database.delete(sessions).where(inArray(sessions.userId, made));
      await database.delete(users).where(inArray(users.id, made));
    }
    // Withdrawn, not deleted: the application's role may not delete one.
    await database
      .update(signupInvitations)
      .set({ revokedAt: new Date() })
      .where(like(signupInvitations.email, mine));
  });
  await releaseRoleWriter?.();
  await database.$client.close();
});

async function account(
  name: string,
  {
    password,
    admin = false,
    verified = false,
  }: { password?: string; admin?: boolean; verified?: boolean } = {},
) {
  const id = `closure-${name}-${suite}`;
  const email = `${name}-${suite}@closure.test`;
  made.push(id);
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id, name, email, emailVerified: verified });
    if (password)
      await database.insert(accounts).values({
        id: `account-${id}`,
        accountId: id,
        providerId: "credential",
        userId: id,
        password: `hash of ${password}`,
      });
    await database.insert(sessions).values(
      ["laptop", "phone"].map((device) => ({
        id: `${device}-${id}`,
        token: `${device}-${id}`,
        userId: id,
        expiresAt: new Date(Date.now() + 86_400_000),
      })),
    );
    if (admin) await setRole(database, id, "admin");
  });
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: `agent-${id}`,
      name: "员工",
      type: "built_in",
      configuration: {},
    });
    await database.insert(routines).values({
      id: `routine-${id}`,
      ownerUserId: id,
      agentId: `agent-${id}`,
      channelId: "channel",
      instruction: "每天早上汇总",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 3_600_000),
    });
  });
  return { id, email };
}

const sessionsOf = (id: string) =>
  asPlatform(() =>
    database.select().from(sessions).where(eq(sessions.userId, id)),
  );
const routinesOf = (id: string) =>
  runAsTenant(id, () =>
    database.select().from(routines).where(eq(routines.tenantId, id)),
  );
const close = (id: string) => runAsTenant(id, () => store.close(id));
const status = (id: string) => runAsTenant(id, () => store.status(id));

describe("closing an account", () => {
  test("ends every session, stops scheduled work and refuses the account, and deletes nothing it made", async () => {
    const leaver = await account("leaver", { password: "p" });
    const stays = await account("stays", { password: "p" });

    expect(await status(leaver.id)).toEqual({
      refusal: null,
      needsPassword: true,
    });
    expect(await close(leaver.id)).toBeNull();

    expect(await sessionsOf(leaver.id)).toHaveLength(0);
    expect(
      (await routinesOf(leaver.id)).map((routine) => routine.enabled),
    ).toEqual([false]);
    expect(await asPlatform(() => isAccessRevoked(database, leaver.id))).toBe(
      true,
    );
    // Everything is still there: the person, the password, the employee, the routine.
    const kept = await asPlatform(() => people.find(leaver.id));
    expect(kept).toMatchObject({ revoked: true, closedBySelf: true });
    expect(
      await runAsTenant(leaver.id, () =>
        database.select().from(agents).where(eq(agents.tenantId, leaver.id)),
      ),
    ).toHaveLength(1);

    expect(await sessionsOf(stays.id)).toHaveLength(2);
    expect((await routinesOf(stays.id))[0]?.enabled).toBe(true);
    expect(await asPlatform(() => isAccessRevoked(database, stays.id))).toBe(
      false,
    );
  });

  test("can be undone by an administrator, and is then no longer the person's own", async () => {
    const back = await account("back");
    await close(back.id);
    await asPlatform(() => people.restore(back.id));
    const person = await asPlatform(() => people.find(back.id));
    expect(person).toMatchObject({ revoked: false, closedBySelf: false });
    // Scheduled work stays off until its owner turns it on, so nothing missed is run at once.
    expect((await routinesOf(back.id))[0]?.enabled).toBe(false);
  });

  test("does not turn an administrator's suspension into the person's own closure", async () => {
    const suspended = await account("suspended");
    await asPlatform(() =>
      database
        .insert(revokedAccess)
        .values({ email: suspended.email, revokedBy: "an-administrator" }),
    );
    await close(suspended.id);
    const [row] = await asPlatform(() =>
      database
        .select({ by: revokedAccess.revokedBy })
        .from(revokedAccess)
        .where(eq(revokedAccess.email, suspended.email)),
    );
    expect(row?.by).toBe("an-administrator");
    expect(row?.by).not.toBe(SELF_CLOSURE);
  });

  test("asks for the password only where the account has one", async () => {
    const provider = await account("provider");
    expect((await status(provider.id)).needsPassword).toBe(false);
    const typed = await account("typed", { password: "right" });
    const matches = (password: string) =>
      runAsTenant(typed.id, () => store.passwordMatches(typed.id, password));
    expect(await matches("right")).toBe(true);
    expect(await matches("wrong")).toBe(false);
    expect(
      await runAsTenant(provider.id, () =>
        store.passwordMatches(provider.id, ""),
      ),
    ).toBe(false);
  });

  test("leaves at least one administrator, however many go at once", async () => {
    const first = await account("admin-a", { admin: true, password: "p" });
    const second = await account("admin-b", { admin: true, password: "p" });
    expect((await status(first.id)).refusal).toBeNull();

    const outcomes = await Promise.all([close(first.id), close(second.id)]);
    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "last_admin")).toHaveLength(
      1,
    );
    const stayed = outcomes[0] === null ? second : first;
    expect((await status(stayed.id)).refusal).toBe("last_admin");
    expect(await sessionsOf(stayed.id)).toHaveLength(2);
    // What a deployment that began on one machine still has: an administrator with no way to sign in.
    await account("leftover", { admin: true });
    expect((await status(stayed.id)).refusal).toBe("last_admin");
    expect(await close(stayed.id)).toBe("last_admin");
  });

  test("disconnects what the person had connected, under the closure's own mark", async () => {
    const connected = await account("connected");
    const retired: unknown[] = [];
    const store = createClosureStore(
      database,
      createPeopleStore(database, [], async (userId, by) => {
        retired.push([userId, by]);
        return { retired: 1 };
      }),
      async () => true,
    );
    await runAsTenant(connected.id, () => store.close(connected.id));
    await runAsTenant(connected.id, () => store.retire(connected.id));
    expect(retired).toEqual([[connected.id, SELF_CLOSURE]]);
  });

  test("is refused for somebody the configuration names as an administrator", async () => {
    const named = await account("named", {
      admin: true,
      verified: true,
    });
    const configured = createClosureStore(
      database,
      createPeopleStore(database, [named.email]),
      async () => true,
    );
    expect(await runAsTenant(named.id, () => configured.close(named.id))).toBe(
      "configured_admin",
    );
    expect(await sessionsOf(named.id)).toHaveLength(2);
  });
});

describe("scripts/grant-admin.ts", () => {
  const run = async (email: string, env: Record<string, string> = {}) => {
    const child = Bun.spawn(["bun", "scripts/grant-admin.ts", email], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: testDatabaseUrl(),
        ROLE_WRITER_DATABASE_URL:
          process.env.TEST_ROLE_WRITER_DATABASE_URL ?? "",
        XIONGBAO_PUBLIC_URL: "https://employees.test",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    const line = out.split("\n").find((each) => each.startsWith('{"type"'));
    return { code, said: line ? JSON.parse(line) : null };
  };

  test("promotes an account that exists, and prints a link for one that does not", async () => {
    const known = await account("known");
    const promoted = await run(known.email.toUpperCase());
    expect(promoted.code).toBe(0);
    expect(promoted.said).toEqual({ type: "admin-granted", userId: known.id });

    const email = `future-${suite}@closure.test`;
    const invited = await run(email);
    expect(invited.code).toBe(0);
    expect(invited.said.type).toBe("admin-invited");
    const link = new URL(invited.said.link);
    expect(link.origin + link.pathname).toBe("https://employees.test/sign");
    const code = link.hash.replace("#invitation=", "");
    expect(code.length).toBeGreaterThan(40);
    const rows = await asPlatform(() =>
      database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(eq(auditEvents.eventType, "person.invited")),
    );
    const written = JSON.stringify(rows);
    expect(written).toContain(email);
    expect(written).not.toContain(code);
  });

  test("does not print a link that leads nowhere", async () => {
    const refused = await run(`lost-${suite}@closure.test`, {
      XIONGBAO_PUBLIC_URL: "",
    });
    expect(refused).toEqual({ code: 2, said: null });
  });

  test("does not bring back somebody who was removed", async () => {
    const email = `removed-${suite}@closure.test`;
    await asPlatform(() =>
      database.insert(revokedAccess).values({ email, revokedBy: "admin" }),
    );
    expect(await run(email)).toEqual({ code: 1, said: null });
  });
});
