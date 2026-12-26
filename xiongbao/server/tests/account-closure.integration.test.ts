import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { setRole } from "../src/auth/roles";
import { SCIM_REVOKED_BY_PREFIX } from "../src/auth/scim";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agents,
  auditEvents,
  revokedAccess,
  routines,
  sessions,
  signupInvitations,
  ssoProviders,
  userRoles,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createDeviceQueue } from "../src/devices/queue";
import { createClosureStore } from "../src/people/closure";
import { SELF_CLOSURE } from "../src/people/self-closure";
import { createPeopleStore } from "../src/people/store";
import {
  ACCOUNT_REVOKER,
  restoreTenant,
  suspendTenant,
} from "../src/platform/store";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { ACCOUNT_METHOD, accountEmail } from "../src/xiongbao-account/identity";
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

  test("what waited for their computer is not carried out once an administrator lets them back in", async () => {
    const back = await account("computer");
    const target = { tenantId: back.id, deviceId: `laptop-${suite}` };
    const queue = createDeviceQueue(database);
    await runAsTenant(back.id, () =>
      queue.enqueue(target, {
        key: `write-${suite}`,
        action: "write_file",
        payload: { path: "报价.txt", content: "旧的" },
        origin: {
          botId: `agent-${back.id}`,
          actorId: back.id,
          threadId: `thread-${suite}`,
        },
      }),
    );
    await close(back.id);
    await asPlatform(() => people.restore(back.id));

    const sent: string[] = [];
    await runAsTenant(back.id, () =>
      queue.drain(target, "test", async ({ key }) => {
        sent.push(key);
        return {};
      }),
    );
    expect(sent).toEqual([]);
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

  test("stands when the 熊宝 account or the directory that had them out as well lets them back in", async () => {
    const by = async (email: string) =>
      (
        await asPlatform(() =>
          database
            .select({ by: revokedAccess.revokedBy })
            .from(revokedAccess)
            .where(eq(revokedAccess.email, email)),
        )
      )[0]?.by;
    for (const side of [
      ACCOUNT_REVOKER,
      `${SCIM_REVOKED_BY_PREFIX}directory`,
    ]) {
      const who = await account(
        side === ACCOUNT_REVOKER ? "out-there" : "out-in-directory",
      );
      await asPlatform(() =>
        database
          .insert(revokedAccess)
          .values({ email: who.email, revokedBy: side }),
      );
      await close(who.id);
      expect(await by(who.email)).toBe(SELF_CLOSURE);
      // And the other way round: closed first, disabled there after, and enabled there again.
      if (side === ACCOUNT_REVOKER) {
        await suspendTenant(database, who.id, { id: side });
        await restoreTenant(database, who.id, side);
        expect(await by(who.email)).toBe(SELF_CLOSURE);
      }
    }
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

  test("counts an administrator who signs in with a 熊宝 account, and only one who still can", async () => {
    const mail = await account("mail-admin", { admin: true, password: "p" });
    const bear = await account("bear-admin", { admin: true });
    const accountId = randomUUID();
    await runAsTenant(bear.id, async () => {
      await database
        .insert(xiongbaoAccountLinks)
        .values({ userId: bear.id, accountId, userName: "熊宝" });
    });
    const refusal = async (who: string, using = store) =>
      (await runAsTenant(who, () => using.status(who))).refusal;
    expect(await refusal(mail.id)).toBeNull();
    // Where only 熊宝 accounts sign in, a password is no way in, and an address the configuration names is.
    const only = (except: string[]) =>
      createClosureStore(database, people, async () => true, {
        accountOnly: true,
        initialAdminEmails: except,
      });
    expect(await refusal(bear.id, only([]))).toBe("last_admin");
    expect(await refusal(bear.id, only([mail.email]))).toBeNull();

    await runAsTenant(bear.id, async () => {
      await database
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, bear.id));
    });
    expect(await refusal(mail.id)).toBe("last_admin");
    expect(await close(mail.id)).toBe("last_admin");
    // Out of the way of the next test, which counts administrators too.
    await asPlatform(() =>
      database.insert(revokedAccess).values(
        [mail, bear].map(({ email }) => ({
          email,
          revokedBy: `test ${suite}`,
        })),
      ),
    );
  });

  test("counts only the company's own sign-in while it is required", async () => {
    const company = await account("company-admin", { admin: true });
    const typed = await account("typed-admin", { admin: true, password: "p" });
    const providerId = `company-${suite}`;
    await asPlatform(async () => {
      await database.insert(ssoProviders).values({
        id: providerId,
        providerId,
        issuer: "https://idp.closure.test",
        domain: "closure.test",
      });
      await database.insert(accounts).values({
        id: `sso-${company.id}`,
        accountId: company.id,
        providerId,
        userId: company.id,
      });
    });
    let required = true;
    const sso = (initialAdminEmails: string[] = []) =>
      createClosureStore(database, people, async () => true, {
        initialAdminEmails,
        ssoRequired: async () => required,
      });
    const refusal = async (who: string, using = sso()) =>
      (await runAsTenant(who, () => using.status(who))).refusal;

    // Nobody would be left who can sign in: the other administrator has only a password.
    expect(await refusal(company.id)).toBe("last_admin");
    expect(await runAsTenant(company.id, () => sso().close(company.id))).toBe(
      "last_admin",
    );
    expect(await refusal(typed.id)).toBeNull();
    // The configuration lets that one in whatever is required, and so does switching it off.
    expect(await refusal(company.id, sso([typed.email]))).toBeNull();
    required = false;
    expect(await refusal(company.id)).toBeNull();

    await asPlatform(async () => {
      await database
        .delete(ssoProviders)
        .where(eq(ssoProviders.providerId, providerId));
      await database.insert(revokedAccess).values(
        [company, typed].map(({ email }) => ({
          email,
          revokedBy: `test ${suite}`,
        })),
      );
    });
  });

  test("does not count an administrator whose address or way in is no longer let in", async () => {
    const stays = await account("domain-stays", { admin: true, password: "p" });
    const outside = await account("outside", { admin: true, password: "p" });
    const provider = await account("by-github", { admin: true });
    const bear = await account("bear-only", { admin: true });
    const bearAt = { email: accountEmail(randomUUID()) };
    const moved = { email: `outside-${suite}@elsewhere.test` };
    await asPlatform(async () => {
      await database
        .update(users)
        .set({ email: moved.email })
        .where(eq(users.id, outside.id));
      await database
        .update(users)
        .set({ email: bearAt.email })
        .where(eq(users.id, bear.id));
      await database.insert(accounts).values({
        id: `github-${provider.id}`,
        accountId: provider.id,
        providerId: "github",
        userId: provider.id,
      });
    });
    await runAsTenant(bear.id, () =>
      database.insert(xiongbaoAccountLinks).values({
        userId: bear.id,
        accountId: randomUUID(),
        userName: "熊宝",
      }),
    );
    const refusal = async (
      ways: Parameters<typeof createClosureStore>[3],
      away: { email: string }[],
    ) => {
      const emails = away.map(({ email }) => email);
      await asPlatform(() =>
        database
          .insert(revokedAccess)
          .values(
            emails.map((email) => ({ email, revokedBy: `test ${suite}` })),
          ),
      );
      try {
        return (
          await runAsTenant(stays.id, () =>
            createClosureStore(database, people, async () => true, ways).status(
              stays.id,
            ),
          )
        ).refusal;
      } finally {
        await asPlatform(() =>
          database
            .delete(revokedAccess)
            .where(inArray(revokedAccess.email, emails)),
        );
      }
    };

    // Only the one at another domain is left beside them.
    const others = [provider, bearAt];
    expect(await refusal({}, others)).toBeNull();
    expect(
      await refusal({ allowedEmailDomains: ["closure.test"] }, others),
    ).toBe("last_admin");
    // Named in the configuration or not: a domain that is not let in is not.
    expect(
      await refusal(
        {
          allowedEmailDomains: ["closure.test"],
          initialAdminEmails: [moved.email],
        },
        others,
      ),
    ).toBe("last_admin");

    // Only somebody who signed in with a provider this deployment has since given up.
    expect(
      await refusal({ providers: ["github"] }, [moved, bearAt]),
    ).toBeNull();
    expect(await refusal({ providers: [] }, [moved, bearAt])).toBe(
      "last_admin",
    );

    // Only a 熊宝 account, whose dedicated address is of no company's domain; and where those accounts
    // are no longer connected.
    expect(
      await refusal(
        {
          allowedEmailDomains: ["closure.test"],
          providers: [ACCOUNT_METHOD],
        },
        [moved, provider],
      ),
    ).toBeNull();
    expect(await refusal({ providers: ["github"] }, [moved, provider])).toBe(
      "last_admin",
    );
    // The company's own sign-in being required does not close a 熊宝 account that is its own person.
    expect(
      await refusal(
        { providers: [ACCOUNT_METHOD], ssoRequired: async () => true },
        [moved, provider],
      ),
    ).toBeNull();

    // Out of the way of the next test, which counts administrators too.
    await asPlatform(() =>
      database.insert(revokedAccess).values(
        [stays, moved, provider, bearAt].map(({ email }) => ({
          email,
          revokedBy: `test ${suite}`,
        })),
      ),
    );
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

  test("takes a 熊宝 account's number: promotes whom it signs in, invites anybody else", async () => {
    const accounts = { XIONGBAO_ACCOUNT_URL: "https://aigc.example" };
    const bound = await account("bound");
    const boundId = randomUUID();
    await runAsTenant(bound.id, async () => {
      await database
        .insert(xiongbaoAccountLinks)
        .values({ userId: bound.id, accountId: boundId, userName: "熊宝" });
    });
    expect(await run(boundId, accounts)).toEqual({
      code: 0,
      said: { type: "admin-granted", userId: bound.id },
    });

    const fresh = randomUUID();
    const invited = await run(fresh, {
      ...accounts,
      XIONGBAO_ACCOUNT_ONLY: "true",
    });
    expect(invited.said).toMatchObject({
      type: "admin-invited",
      link: "https://employees.test/sign",
    });
    const [row] = await asPlatform(() =>
      database
        .select({ role: signupInvitations.role })
        .from(signupInvitations)
        .where(
          eq(signupInvitations.email, `xb-${fresh}@account.xiongbao.invalid`),
        ),
    );
    expect(row?.role).toBe("admin");
    expect(await run(randomUUID())).toEqual({ code: 2, said: null });
  });

  test("does not make an administrator of whoever took a number's address with a password", async () => {
    const number = randomUUID();
    const taken = await account("squatter", { password: "p" });
    await asPlatform(() =>
      database
        .update(users)
        .set({ email: `xb-${number}@account.xiongbao.invalid` })
        .where(eq(users.id, taken.id)),
    );
    expect(
      await run(number, { XIONGBAO_ACCOUNT_URL: "https://aigc.example" }),
    ).toEqual({ code: 1, said: null });
    const roles = await asPlatform(() =>
      database.select().from(userRoles).where(eq(userRoles.userId, taken.id)),
    );
    expect(roles).toEqual([]);
  });

  test("prints no password link nobody could use, except for an address the configuration names", async () => {
    const only = {
      XIONGBAO_ACCOUNT_URL: "https://aigc.example",
      XIONGBAO_ACCOUNT_ONLY: "true",
    };
    const email = `password-${suite}@closure.test`;
    expect(await run(email, only)).toEqual({ code: 2, said: null });
    const named = await run(email, { ...only, INITIAL_ADMIN_EMAILS: email });
    expect(named.said.type).toBe("admin-invited");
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
