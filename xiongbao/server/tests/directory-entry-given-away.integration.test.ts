import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  accounts,
  auditEvents,
  directoryStops,
  revokedAccess,
  scimUsers,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  accountsOf,
  database,
  givenByOlder,
  person,
  refusalsAt,
  sessionsOf,
  somebodyWaits,
  useDirectoryDeployments,
  usersAt,
  whileWritesWait,
} from "./support/directory-deployment";
import {
  aWhileLater,
  CHECKED,
  colleague,
  office,
} from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { beforeEach, test } from "./support/platform-frame";

/*
 * The directory gives an entry another id while it counts as active. Okta does so for a newcomer whose
 * user name somebody had before them, and may have it active again under the old id first. Whoever the
 * new id is would get into that account by their own company sign-in, so an administrator says first
 * whether it is the same person.
 */
useDirectoryDeployments();

type Who = ReturnType<typeof person>;

let admin: string;
let desk: ReturnType<typeof office>;
beforeEach(async () => {
  admin = await colleague("admin");
  desk = office();
});

const sent = (who: Who) => ({ email: who.email, externalId: who.id });
const newcomerAt = (old: Who): Who => ({ ...old, id: randomUUID() });

async function settle(who: Who, decision: "same" | "different" = "same") {
  const { status, body } = await desk.decide(
    admin,
    await desk.asked(admin, who),
    decision,
    CHECKED,
  );
  expect(status, body.error).toBe(200);
  await aWhileLater();
}
const stopsOf = (userId: string) =>
  database.select().from(directoryStops).where(eq(directoryStops.id, userId));
const idOnFile = async (scimId: string) =>
  (
    await database
      .select({ externalId: scimUsers.externalId, active: scimUsers.active })
      .from(scimUsers)
      .where(eq(scimUsers.id, scimId))
  )[0];
const isBanned = async (email: string) =>
  (
    await database
      .select()
      .from(revokedAccess)
      .where(eq(revokedAccess.email, email))
  ).length > 0;

/** Somebody the directory has who has signed in, and the newcomer who gets their entry next. */
async function working(open: (typeof ways)[keyof typeof ways] = ways.okta) {
  const { app, arrive } = await open();
  const old = person("former");
  const { scimId, userId } = await app.directoryCreates(sent(old));
  expect((await arrive(old)).userId).toBe(userId);
  const who = newcomerAt(old);
  const givenAway = (active = true) =>
    app.directoryResends(scimId, { ...sent(who), active });
  return { app, arrive, old, who, userId, scimId, givenAway };
}

describe("the account of somebody who has signed in is not opened by another id", () => {
  for (const [way, open] of Object.entries(ways)) {
    test(`stopped, active again, and only then given away, ${way}`, async () => {
      const s = await working(open);
      await s.app.directorySetsActive(s.scimId, false);
      await s.app.directorySetsActive(s.scimId, true);
      expect(await isBanned(s.old.email)).toBe(false);
      expect((await s.givenAway()).status).toBe(409);
      expect(await idOnFile(s.scimId)).toEqual({
        externalId: s.old.id,
        active: true,
      });
      expect((await s.arrive(s.who)).userId).toBeNull();
      expect(await desk.asked(admin, s.who)).toMatchObject({
        account: { userId: s.userId, formerIds: [s.old.id], revokedBy: null },
        inherits: true,
        held: null,
      });
      // It is still whoever had it, for as long as nobody has said otherwise.
      expect(await s.arrive(s.old)).toEqual({ userId: s.userId, error: null });
      expect(await stopsOf(s.userId)).toEqual([]);

      await settle(s.who);
      expect((await s.givenAway()).status).toBe(200);
      expect(await s.arrive(s.who)).toEqual({ userId: s.userId, error: null });
      const [accepted] = await database
        .select({ payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, s.userId),
            sql`${auditEvents.payload}->>'confirmedBy' = ${admin}`,
          ),
        );
      expect(accepted?.payload).toMatchObject({
        note: expect.stringMatching(/gave their entry another id/),
      });
    });

    test(`never stopped at all, ${way}`, async () => {
      const s = await working(open);
      expect((await s.givenAway()).status).toBe(409);
      expect((await s.arrive(s.who)).userId).toBeNull();
      await settle(s.who, "different");
      expect((await s.givenAway()).status).toBe(409);
      expect((await s.arrive(s.who)).userId).toBeNull();
      expect(await s.arrive(s.old)).toEqual({ userId: s.userId, error: null });
    });
  }

  test("nor with whatever else that request changes", async () => {
    const s = await working();
    const { email } = person("renamed");
    const { status } = await s.app.directoryResends(s.scimId, {
      email,
      externalId: s.who.id,
      active: true,
    });
    expect(status).toBe(409);
    expect(await usersAt(email)).toEqual([]);
    expect((await usersAt(s.old.email))[0]?.id).toBe(s.userId);
    expect((await s.arrive({ ...s.who, email })).userId).not.toBe(s.userId);
  });

  test("nor by way of no id", async () => {
    const s = await working();
    const { email } = s.old;
    expect(
      (await s.app.directoryResends(s.scimId, { email, active: true })).status,
    ).toBe(200);
    expect((await s.givenAway()).status).toBe(409);
    expect((await s.arrive(s.who)).userId).toBeNull();
    // An administrator there who put the id back needs nobody's word for it.
    await s.app.directorySends(s.scimId, { ...sent(s.old), active: true });
    expect(await s.arrive(s.old)).toEqual({ userId: s.userId, error: null });
  });

  test("but a request that stops them goes through, whatever id it has", async () => {
    const s = await working();
    expect((await s.givenAway(false)).status).toBe(200);
    expect(await isBanned(s.old.email)).toBe(true);
    expect(await sessionsOf(s.userId)).toEqual([]);
    expect((await s.givenAway()).status).toBe(409);
  });

  test("whichever way they have been signing in", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("typed");
    const userId = await app.signsUp(old.email);
    await app.directoryTries(sent(old));
    await settle(old);
    const { scimId } = await app.directoryCreates(sent(old));
    const who = newcomerAt(old);
    expect(
      (await app.directoryResends(scimId, { ...sent(who), active: true }))
        .status,
    ).toBe(409);
    expect((await arrive(who)).userId).toBeNull();
    expect((await app.withPassword(old.email)).userId).toBe(userId);
    expect(await accountsOf(userId)).toHaveLength(1);
  });

  test("also when nothing but a 熊宝 account opens it", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("phone");
    const { scimId, userId } = await app.directoryCreates(sent(old));
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: userId,
      userId,
      accountId: randomUUID(),
      userName: "former",
    });
    const who = newcomerAt(old);
    expect(
      (await app.directoryResends(scimId, { ...sent(who), active: true }))
        .status,
    ).toBe(409);
    expect((await arrive(who)).userId).toBeNull();
  });

  test("also when every sign-in it had has been taken off, or none was put down as used", async () => {
    const [off, unseen] = [await working(), await working()];
    await database.delete(accounts).where(eq(accounts.userId, off.userId));
    await database
      .update(users)
      .set({ lastSignedInAt: null })
      .where(eq(users.id, unseen.userId));
    for (const s of [off, unseen]) {
      expect((await s.givenAway()).status).toBe(409);
      expect((await s.arrive(s.who)).userId).toBeNull();
    }
  });

  test("also when the directory once had them active under another connection", async () => {
    const s = await working();
    const [entry] = await database
      .select()
      .from(scimUsers)
      .where(eq(scimUsers.id, s.scimId));
    if (!entry) throw new Error("not in the directory");
    await database.insert(scimUsers).values({
      ...entry,
      ...Object.fromEntries(
        [
          "id",
          "connectionUserKey",
          "userNameKey",
          "externalIdKey",
          "orderKey",
        ].map((key) => [key, randomUUID()]),
      ),
      connectionId: "before",
    });
    // They stay active by that one, so this says nothing but whose entry it is.
    expect((await s.givenAway(false)).status).toBe(409);
    expect((await s.givenAway()).status).toBe(409);
    expect((await s.arrive(s.who)).userId).toBeNull();
    await settle(s.who);
    expect((await s.givenAway()).status).toBe(200);
    expect(await s.arrive(s.who)).toEqual({ userId: s.userId, error: null });
  });
});

describe("nor while whoever it was made for is signing in for the first time", () => {
  for (const [way, open] of Object.entries(ways))
    test(`one of the two gets in, ${way}`, async () => {
      const { app, arrive } = await open();
      const old = person("first");
      const who = newcomerAt(old);
      const { scimId, userId } = await app.directoryCreates(sent(old));
      let arriving: ReturnType<typeof arrive> | undefined;
      let giving: ReturnType<typeof app.directoryResends> | undefined;
      // Recognised, and their sign-in not on file yet: what the directory may do goes by that.
      await whileWritesWait("accounts", async () => {
        arriving = arrive(old);
        await somebodyWaits("accounts");
        giving = app.directoryResends(scimId, { ...sent(who), active: true });
        // Answered, held up in the database, or in line behind the sign-in in this very process.
        await Promise.race([giving, somebodyWaits(undefined, 2, 1_000)]);
      });
      expect((await giving)?.status).toBe(409);
      expect(await arriving).toEqual({ userId, error: null });
      expect((await arrive(who)).userId).toBeNull();
      expect(await arrive(old)).toEqual({ userId, error: null });
      expect(await accountsOf(userId)).toHaveLength(1);
    });
});

describe("the directory may correct an id by itself", () => {
  test("for somebody who has never signed in", async () => {
    const { app, arrive } = await ways.okta();
    const wrong = person("unmapped");
    const { scimId, userId } = await app.directoryCreates({
      ...sent(wrong),
      externalId: `employee-${wrong.id}`,
    });
    await app.directorySends(scimId, { ...sent(wrong), active: true });
    expect(await arrive(wrong)).toEqual({ userId, error: null });
    expect(await desk.find(admin, wrong)).toBeUndefined();
  });

  test("when their company sign-in there already carries the one it now sends", async () => {
    const s = await working();
    // As 0.2.28 left whoever it joined by their address: the sign-in's own id was never compared.
    await givenByOlder(s.scimId, `employee-${s.old.id}`);
    await database.delete(directoryStops);
    await s.app.directorySends(s.scimId, { ...sent(s.old), active: true });
    expect(await s.arrive(s.old)).toEqual({ userId: s.userId, error: null });
  });
});

describe("when an older version let the directory give it away", () => {
  /** As 0.2.28 leaves it: the entry the newcomer's, and the database's own note of whose it was. */
  const givenAwayThen = async () => {
    const s = await working();
    await givenByOlder(s.scimId, s.who.id);
    expect(await stopsOf(s.userId)).toEqual([
      { id: s.userId, externalId: s.old.id, stoppedAt: null },
    ]);
    return s;
  };
  const starts = async () => {
    const next = await ways.okta();
    await next.app.auth.$context;
    return next;
  };

  test("the newcomer does not get in, and an administrator is asked as this one starts", async () => {
    const s = await givenAwayThen();
    expect((await s.arrive(s.who)).userId).toBeNull();
    expect((await refusalsAt(s.who.email)).at(-1)).toMatch(
      /gave them the entry of somebody else, and an administrator has yet to confirm/,
    );
    const { email } = person("free");
    expect((await s.arrive({ ...s.who, email })).userId).toBeNull();

    const { arrive } = await starts();
    expect(await desk.asked(admin, s.who)).toMatchObject({
      account: {
        userId: s.userId,
        formerIds: [s.old.id],
        stoppedUnnamed: false,
        revokedBy: null,
      },
      inherits: true,
    });
    expect((await arrive(s.who)).userId).toBeNull();
    // Nobody had stopped them, so this does not either.
    expect(await isBanned(s.old.email)).toBe(false);
    expect(await sessionsOf(s.userId)).toHaveLength(1);
    expect(await arrive(s.old)).toEqual({ userId: s.userId, error: null });
  });

  test("who is told all that the directory called them before, and of no stop", async () => {
    const s = await working();
    await s.app.directoryDeletes(s.scimId);
    const second = newcomerAt(s.old);
    await s.app.directoryTries(sent(second));
    await settle(second);
    const again = await s.app.directoryCreates(sent(second));
    await givenByOlder(again.scimId, s.who.id);

    const unmapped = person("unmapped");
    const made = await s.app.directoryCreates({ email: unmapped.email });
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: made.userId,
      userId: made.userId,
      accountId: randomUUID(),
      userName: "unmapped",
    });
    // Whosever frame that is done in: the 熊宝 account is a row of theirs.
    await runAsTenant(admin, () => givenByOlder(made.scimId, unmapped.id));

    await starts();
    expect((await desk.asked(admin, s.who)).account).toMatchObject({
      formerIds: [second.id, s.old.id],
      stoppedUnnamed: false,
    });
    expect((await desk.asked(admin, unmapped)).account).toMatchObject({
      formerIds: [],
      stoppedUnnamed: false,
    });
  });

  test("the answer counts as soon as the directory sends the entry again, or this one starts again", async () => {
    const [first, second] = [await givenAwayThen(), await givenAwayThen()];
    const { app } = await starts();
    for (const { who } of [first, second]) await settle(who);
    await app.directorySends(first.scimId, {
      ...sent(first.who),
      active: true,
    });
    expect(await stopsOf(first.userId)).toEqual([]);
    expect(await stopsOf(second.userId)).toHaveLength(1);
    const { arrive } = await starts();
    expect(await stopsOf(second.userId)).toEqual([]);
    for (const { who, userId } of [first, second])
      expect(await arrive(who)).toEqual({ userId, error: null });
  });

  test("and it is nobody's again once the directory gives the old id back", async () => {
    const s = await givenAwayThen();
    await s.app.directorySends(s.scimId, { ...sent(s.old), active: true });
    expect(await stopsOf(s.userId)).toEqual([]);
    expect(await s.arrive(s.old)).toEqual({ userId: s.userId, error: null });
    expect((await s.arrive(s.who)).userId).toBeNull();
  });

  test("and whom it stopped after that are stopped as who they were", async () => {
    const s = await givenAwayThen();
    await s.app.directorySetsActive(s.scimId, false);
    expect(await stopsOf(s.userId)).toEqual([
      {
        id: s.userId,
        externalId: s.old.id,
        stoppedAt: expect.any(Date),
      },
    ]);
    expect((await s.givenAway()).status).toBe(409);
    expect(await isBanned(s.old.email)).toBe(true);
    expect((await s.arrive(s.old)).userId).toBeNull();
  });

  test("and nothing is written down where nobody has been in", async () => {
    const { app } = await ways.okta();
    const old = person("unused");
    const { scimId, userId } = await app.directoryCreates(sent(old));
    await givenByOlder(scimId, randomUUID());
    expect(await stopsOf(userId)).toEqual([]);
  });
});
