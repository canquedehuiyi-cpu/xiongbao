import { afterAll, beforeAll, expect } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { createRoleRepository } from "../src/auth/guards";
import { revokedAccess } from "../src/db/schema";
import { lockAccess } from "../src/tenant/access-lock";
import { liftBan, recordBan } from "../src/tenant/bans";
import { asPlatform } from "../src/tenant/context";
import {
  acme,
  claimsOf,
  database,
  deployment,
  okta,
  person,
  sessionsOf,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * An administrator and the directory each keep somebody out on their own. Neither a first company
 * sign-in nor a later one gets past the one that still does.
 */
useDirectoryDeployments();

// The deny list asks whether there is a directory at all, as the running server would answer.
const before = process.env.SCIM_BEARER_TOKEN;
beforeAll(() => {
  process.env.SCIM_BEARER_TOKEN = "directory-token";
});
afterAll(() => {
  if (before === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = before;
});

const banOf = async (email: string) =>
  (
    await database
      .select({ by: revokedAccess.revokedBy })
      .from(revokedAccess)
      .where(sql`${revokedAccess.email} = ${email}`)
  )[0]?.by;

for (const way of ["registered", "okta"] as const) {
  const open = async () => {
    const here = deployment({
      okta: way === "okta",
      signInProvider: way === "okta" ? "okta" : "acme",
    });
    if (way === "registered") await here.registers(acme, "acme");
    const who = person();
    const made = await here.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrive = () =>
      way === "registered"
        ? here.sso("acme", acme, claimsOf(who))
        : here.social("okta", okta, claimsOf(who));
    return { here, who, ...made, arrive };
  };

  for (const first of [true, false])
    test(`${way}: an administrator cannot let in whom the directory has out, ${first ? "before" : "after"} their first sign-in`, async () => {
      const { here, who, userId, scimId, arrive } = await open();
      if (!first) expect((await arrive()).userId).toBe(userId);
      await here.directorySetsActive(scimId, false);
      expect(await sessionsOf(userId)).toEqual([]);
      // A session written at the very moment they were stopped opens nothing either.
      expect(
        await createRoleRepository(database).rolesForRequest?.(userId),
      ).toEqual([]);
      expect(await liftBan(database, userId, "here")).toMatchObject({
        heldBy: "directory",
      });
      const refused = await arrive();
      expect(refused.userId).toBeNull();
      expect(refused.error).not.toBeNull();
      expect(await sessionsOf(userId)).toEqual([]);
      await here.directorySetsActive(scimId, true);
      expect(await banOf(who.email)).toBeUndefined();
      expect(await arrive()).toEqual({ userId, error: null });
      expect(await usersAt(who.email)).toHaveLength(1);
    });

  test(`${way}: the directory cannot let in whom an administrator has out`, async () => {
    const { here, who, userId, scimId, arrive } = await open();
    await recordBan(database, who.email, "an-administrator");
    await here.directorySetsActive(scimId, false);
    await here.directorySetsActive(scimId, true);
    expect(await banOf(who.email)).toBe("an-administrator");
    expect((await arrive()).userId).toBeNull();
    expect(await sessionsOf(userId)).toEqual([]);
    await liftBan(database, userId, "here");
    expect(await arrive()).toEqual({ userId, error: null });
  });
}

/*
 * What a return does (`letBackIn`): the person's lock, then their entry on the deny list. The directory's
 * word on them takes the two in the same order, or one of them would end in a deadlock.
 */
for (const which of ["the one the directory has", "their other one"] as const)
  test(`an administrator lets somebody back in on ${which} just as the directory does`, async () => {
    const who = person("both");
    const early = deployment({ okta: true });
    const own = await early.social("okta", okta, claimsOf(who));
    const made = await early.directoryCreates({
      email: `alias-${who.email}`,
      userName: who.email,
      externalId: who.id,
    });
    const here = deployment({ okta: true, signInProvider: "okta" });
    await here.directorySetsActive(made.scimId, false);
    const [userId, email] =
      which === "their other one"
        ? [own.userId as string, who.email]
        : [made.userId, `alias-${who.email}`];
    expect(await banOf(email)).toStartWith("scim:directory");
    let word: Promise<void> | undefined;
    await asPlatform(() =>
      database.transaction(async (tx) => {
        await lockAccess(tx, userId);
        word = here.directorySetsActive(made.scimId, true);
        word.catch(() => {});
        for (let waits = 0; waits === 0; ) {
          await Bun.sleep(20);
          const [row] = (await tx.execute(
            sql`select count(*)::int as waits from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
          )) as unknown as { waits: number }[];
          waits = row?.waits ?? 0;
        }
        await tx.delete(revokedAccess).where(eq(revokedAccess.email, email));
      }),
    );
    await word;
    expect(await banOf(who.email)).toBeUndefined();
    expect(await banOf(`alias-${who.email}`)).toBeUndefined();
  }, 30_000);
