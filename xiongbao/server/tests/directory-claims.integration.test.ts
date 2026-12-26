import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { installEnterpriseControls } from "../src/admin/controls";
import { type AuditEventType, createAuditStore } from "../src/audit";
import { createDirectoryClaims } from "../src/auth/directory-claims";
import { createDirectorySignIn } from "../src/auth/directory-sign-in";
import { setRole } from "../src/auth/roles";
import {
  accounts,
  auditEvents,
  directoryClaims,
  directoryStops,
  enterpriseSettings,
  revokedAccess,
  scimUsers,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { ACCOUNT_REVOKER } from "../src/platform/store";
import { runAsTenant, withCapability } from "../src/tenant/context";
import { ACCOUNT_ONLY_SETTING } from "../src/xiongbao-account/only";
import {
  accountsOf,
  acme,
  claimsOf,
  connected,
  database,
  deployment,
  eventsAt,
  github,
  givenByOlder,
  globex,
  okta,
  person,
  refusalsAt,
  sessionsOf,
  somebodyWaits,
  useDirectoryDeployments,
  usersAt,
  whileWritesFail,
  whileWritesWait,
} from "./support/directory-deployment";
import {
  aWhileLater,
  CHECKED,
  colleague,
  office,
  renumbers,
} from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { beforeEach, test } from "./support/platform-frame";

/*
 * The people the directory sends whom nothing here recognises. An administrator looks at both sides and
 * says whether they are one person; only that lets the directory take the account over, and it is all
 * that it does.
 */
useDirectoryDeployments();

type Who = ReturnType<typeof person>;

const DAY = 24 * 3_600_000;
let admin: string;
let desk: ReturnType<typeof office>;
beforeEach(async () => {
  admin = await colleague("admin");
  desk = office();
});

const refused = {
  status: 409,
  detail: "A Better Auth User already uses this email",
  scimId: "",
  userId: "",
};
const sent = (who: Who) => ({ email: who.email, externalId: who.id });

/** The claim, which has to be there. */
async function claimOf(who: Pick<Who, "id">, by = admin) {
  const claim = await desk.find(by, who);
  if (!claim) throw new Error("the directory's person is not on the list");
  return claim;
}

async function settle(
  who: Pick<Who, "id">,
  decision: "same" | "different" = "same",
) {
  const { status, body } = await desk.decide(
    admin,
    await claimOf(who),
    decision,
  );
  expect(status, body.error).toBe(200);
  await aWhileLater();
}

async function takeBack(who: Pick<Who, "id">) {
  const { status, body } = await desk.takeBack(admin, await claimOf(who));
  expect(status, body.error).toBe(200);
}

/** What the trail has about this directory person, by their id there. */
const trailOf = async (who: Pick<Who, "id">, eventType: AuditEventType) =>
  database
    .select({
      actor: auditEvents.actorUserId,
      target: auditEvents.targetId,
      tenant: auditEvents.tenantId,
      payload: auditEvents.payload,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.eventType, eventType),
        sql`${auditEvents.payload}->>'externalId' = ${who.id}`,
      ),
    );

const ban = (email: string, revokedBy: string) =>
  database.insert(revokedAccess).values({ email, revokedBy });
const bannedBy = async (email: string) =>
  (
    await database
      .select({ by: revokedAccess.revokedBy })
      .from(revokedAccess)
      .where(eq(revokedAccess.email, email))
  )[0]?.by;

describe("somebody who only had a password", () => {
  for (const [way, open] of Object.entries(ways))
    test(`is taken over once an administrator confirms them, signs in through the company, and is stopped when they leave, ${way}`, async () => {
      const { app, arrive } = await open();
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      expect(await app.directoryTries(sent(who))).toMatchObject(refused);
      // The company's sign-in at the same address is not proof of it either.
      expect((await arrive(who)).userId).toBeNull();

      await settle(who);
      const made = await app.directoryCreates(sent(who));
      expect(made.userId).toBe(userId);
      expect(await usersAt(who.email)).toHaveLength(1);
      expect(await arrive(who)).toEqual({ userId, error: null });
      expect((await app.withPassword(who.email)).userId).toBe(userId);
      expect(await desk.find(admin, who)).toBeUndefined();

      await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(userId)).toEqual([]);
      expect((await arrive(who)).userId).toBeNull();
      expect((await app.withPassword(who.email)).userId).toBeNull();
    });

  test("is not joined by somebody else's company sign-in after that", async () => {
    const { app, arrive } = await ways.acme();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    await app.directoryCreates(sent(who));
    expect(
      (await arrive({ email: who.email, id: randomUUID() })).userId,
    ).toBeNull();
    expect(
      (await app.social("github", github, claimsOf(who))).userId,
    ).toBeNull();
    expect((await accountsOf(userId)).map((row) => row.providerId)).toEqual([
      "credential",
    ]);
  });
});

test("what opens a password account is the answer, for that account and that id, once the directory acted on it", async () => {
  const { app } = await ways.okta();
  const who = person("typed");
  const userId = await app.signsUp(who.email);
  const claims = createDirectoryClaims(database, "directory");
  const { adapter } = await app.auth.$context;
  const confirmed = (user: string, id: string) =>
    claims.confirmed(user, id, adapter);
  await app.directoryTries(sent(who));
  await settle(who);
  expect(await confirmed(userId, who.id)).toBe(false);
  await app.directoryCreates(sent(who));
  expect(await confirmed(userId, who.id)).toBe(true);
  expect(await confirmed(userId, randomUUID())).toBe(false);
  expect(await confirmed(admin, who.id)).toBe(false);
  // As long as the directory has that account under that id.
  const theirEntry = eq(scimUsers.externalId, who.id);
  for (const other of [{ externalId: randomUUID() }, { userId: admin }]) {
    const undo = { externalId: who.id, userId };
    const [moved] = await database
      .update(scimUsers)
      .set(other)
      .where(theirEntry)
      .returning({ id: scimUsers.id });
    expect(await confirmed(userId, who.id)).toBe(false);
    await database
      .update(scimUsers)
      .set(undo)
      .where(eq(scimUsers.id, moved?.id ?? ""));
    expect(await confirmed(userId, who.id)).toBe(true);
  }
  // And for no sign-in but the directory's own, whatever id another company gives its people.
  const signIn = createDirectorySignIn({
    connectionId: "directory",
    signInProvider: "okta",
    companyProviders: ["okta"],
    claims,
    onRefused: async () => {},
  });
  const account = { accountId: who.id, userId };
  expect(
    await signIn.confirmed({ ...account, providerId: "okta" }, adapter),
  ).toBe(true);
  expect(
    await signIn.confirmed({ ...account, providerId: "globex" }, adapter),
  ).toBe(false);
  for (const decision of ["different", null] as const) {
    await database
      .update(directoryClaims)
      .set(
        decision
          ? { decision }
          : {
              decision,
              decidedBy: null,
              decidedAt: null,
              decidedAbout: null,
              basis: null,
              note: null,
            },
      )
      .where(eq(directoryClaims.externalId, who.id));
    expect(await confirmed(userId, who.id)).toBe(false);
  }
});

describe("whoever the directory gives the entry of somebody it had stopped", () => {
  /** Okta finds the entry by its user name, never deletes one, and sends the new person as that one. */
  const replaced = async (
    open: (typeof ways)[keyof typeof ways] = ways.okta,
  ) => {
    const { app, arrive } = await open();
    const old = person("former");
    const { scimId, userId } = await app.directoryCreates(sent(old));
    expect((await arrive(old)).userId).toBe(userId);
    await app.directorySetsActive(scimId, false);
    const who = { ...old, id: randomUUID() };
    const resend = (active = true) =>
      app.directoryResends(scimId, { ...sent(who), active });
    return { app, arrive, old, who, userId, scimId, resend };
  };
  /** The question is put down after the directory has its answer. */
  const asked = async (who: Pick<Who, "id">) => {
    for (let i = 0; i < 100; i += 1) {
      const claim = await desk.find(admin, who);
      if (claim) return claim;
      await Bun.sleep(20);
    }
    throw new Error("never asked about");
  };

  for (const [way, open] of Object.entries(ways))
    test(`has the account once an administrator confirms that it is the same person, ${way}`, async () => {
      const { arrive, old, who, userId, resend } = await replaced(open);
      expect((await resend()).status).toBe(409);
      expect(await bannedBy(who.email)).toBe("scim:directory");
      expect((await arrive(who)).userId).toBeNull();
      expect(await asked(who)).toMatchObject({
        account: { userId, revokedBy: "directory", formerIds: [old.id] },
        held: null,
        decision: null,
      });
      expect(
        (await eventsAt(who.email, "person.provision_refused"))[0],
      ).toMatch(/was stopped while the directory had them under another id/);

      await settle(who);
      expect(await bannedBy(who.email)).toBe("scim:directory");
      expect((await resend()).status).toBe(200);
      expect(await bannedBy(who.email)).toBeUndefined();
      // Written once the directory's own change has been kept, which may be after its answer.
      const written = () =>
        database
          .select({ payload: auditEvents.payload })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.eventType, "person.reprovisioned"),
              eq(auditEvents.targetId, userId),
            ),
          );
      while ((await written()).length === 0) await Bun.sleep(5);
      expect((await written())[0]?.payload).toMatchObject({
        confirmedBy: admin,
      });
      expect(await arrive(who)).toEqual({ userId, error: null });
      expect(await desk.find(admin, who)).toBeUndefined();
    });

  test("does not have it when it is somebody else", async () => {
    const { arrive, who, resend } = await replaced();
    await resend();
    await asked(who);
    await settle(who, "different");
    expect((await resend()).status).toBe(409);
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect((await arrive(who)).userId).toBeNull();
  });

  test("does not have it once the directory says something else of them than when they were confirmed", async () => {
    const { app, arrive, who, userId, scimId, resend } = await replaced();
    await resend();
    await asked(who);
    await settle(who);
    const renamed = () =>
      app.directoryResends(scimId, {
        ...sent(who),
        displayName: "Somebody Else",
        title: "Night porter",
        active: true,
      });
    expect((await renamed()).status).toBe(409);
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect((await arrive(who)).userId).toBeNull();
    let claim = await asked(who);
    for (let i = 0; i < 100 && !claim.directory.displayName; i += 1) {
      await Bun.sleep(20);
      claim = await asked(who);
    }
    expect(claim).toMatchObject({
      directory: {
        displayName: "Somebody Else",
        details: { title: "Night porter" },
      },
      decision: { lapsed: "changed" },
    });
    expect(
      (await eventsAt(who.email, "person.provision_refused")).join(),
    ).toMatch(/confirmed .* and that no longer counts/);
    await settle(who);
    expect((await renamed()).status).toBe(200);
    expect(await arrive(who)).toEqual({ userId, error: null });
  });

  test("does not have it when the directory only ever sent the one before as stopped", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("never-here");
    const { scimId, userId } = await app.directoryCreates({
      ...sent(old),
      active: false,
    });
    const who = { ...old, id: randomUUID() };
    const passedOn = await app.directoryResends(scimId, {
      ...sent(who),
      active: true,
    });
    expect(passedOn.status).toBe(409);
    for (const one of [old, who]) expect((await arrive(one)).userId).toBeNull();
    expect((await asked(who)).account).toMatchObject({
      userId,
      formerIds: [old.id],
    });
  });

  test("does not have it on an answer about another account", async () => {
    const { app, who, resend } = await replaced();
    await resend();
    await asked(who);
    await settle(who);
    const another = person("another");
    const { scimId } = await app.directoryCreates(sent(another));
    await app.directorySetsActive(scimId, false);
    expect(
      (
        await app.directoryResends(scimId, {
          email: another.email,
          externalId: who.id,
          active: true,
        })
      ).status,
    ).toBe(409);
    expect(await bannedBy(another.email)).toBe("scim:directory");
  });

  test("nor when all the rest that it says is what they were confirmed with", async () => {
    const { userId, who, resend } = await replaced();
    await resend();
    const { directory } = await asked(who);
    await settle(who);
    const claims = createDirectoryClaims(database, "directory");
    expect(await claims.returns(directory, admin, database)).toBe("unknown");
    expect(await claims.returns(directory, userId, database)).toEqual({
      by: admin,
    });
  });

  test("is asked about as well when it is given the id first, and only then said to be active", async () => {
    const { app, arrive, old, scimId, userId, who, resend } = await replaced();
    expect((await resend(false)).status).toBe(200);
    await expect(app.directorySetsActive(scimId, true)).rejects.toThrow();
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect(await asked(who)).toMatchObject({
      account: { userId, formerIds: [old.id] },
      inherits: true,
    });
    await settle(who);
    await app.directorySetsActive(scimId, true);
    expect(await arrive(who)).toEqual({ userId, error: null });
    // Stopped as themselves from then on, which is nothing to ask anybody about.
    await app.directorySetsActive(scimId, false);
    expect(await desk.find(admin, who)).toBeUndefined();
    await app.directorySetsActive(scimId, true);
    expect(await bannedBy(who.email)).toBeUndefined();
  });

  test("is asked about when an administrator had removed them before, and stays removed after", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("former");
    const { scimId, userId } = await app.directoryCreates(sent(old));
    await ban(old.email, admin);
    await app.directorySetsActive(scimId, false);
    const who = { ...old, id: randomUUID() };
    const resend = () =>
      app.directoryResends(scimId, { ...sent(who), active: true });
    expect((await resend()).status).toBe(409);
    expect((await asked(who)).account).toMatchObject({
      userId,
      revokedBy: "administrator",
      formerIds: [old.id],
    });
    await settle(who);
    expect((await resend()).status).toBe(200);
    expect(await bannedBy(who.email)).toBe(admin);
    expect((await arrive(who)).userId).toBeNull();
  });

  test("is not let in without an id either, and there is nobody to ask about then", async () => {
    const { app, scimId, who } = await replaced();
    const { email } = who;
    expect(
      (await app.directoryResends(scimId, { email, active: true })).status,
    ).toBe(409);
    expect(await bannedBy(email)).toBe("scim:directory");
  });

  for (const [way, open] of Object.entries(ways))
    test(`has it without being asked about when their company sign-in on it shows that it is theirs, ${way}`, async () => {
      const { app, arrive } = await open();
      const who = person("remapped");
      const { userId } = await arrive(who);
      const { scimId } = await app.directoryCreates(sent(who));
      await renumbers(app, scimId, sent({ ...who, id: randomUUID() }));
      await app.directorySetsActive(scimId, false);
      await app.directorySends(scimId, { ...sent(who), active: true });
      expect(await arrive(who)).toEqual({ userId, error: null });
      expect(await desk.find(admin, who)).toBeUndefined();
    });

  test("nor when that sign-in shows that they have an account of their own", async () => {
    const { app, arrive, old, scimId } = await replaced();
    const next = person("next");
    const own = await arrive(next);
    const resent = { email: old.email, externalId: next.id, active: true };
    expect((await app.directoryResends(scimId, resent)).status).toBe(409);
    expect(await bannedBy(old.email)).toBe("scim:directory");
    expect(await arrive(next)).toEqual({ userId: own.userId, error: null });
  });

  test("and whoever it stopped comes back by themselves under the id they had", async () => {
    const { app, arrive, old, scimId, userId } = await replaced();
    await app.directorySetsActive(scimId, true);
    expect(await arrive(old)).toEqual({ userId, error: null });
  });

  test("an entry whose account nobody has used may be given another id, unless an administrator found two people", async () => {
    const { app } = await ways.okta();
    const who = person("remapped");
    const { scimId, userId } = await app.directoryCreates(sent(who));
    const mapped = { ...who, id: randomUUID() };
    await app.directorySends(scimId, { ...sent(mapped), active: true });

    const other = { ...who, id: randomUUID() };
    await createDirectoryClaims(database, "directory").ask(
      {
        ...sent(other),
        userName: other.email,
        displayName: "Other",
        active: true,
        details: {},
      },
      userId,
      scimId,
    );
    await settle(other, "different");
    expect(
      (await app.directoryResends(scimId, { ...sent(other), active: true }))
        .status,
    ).toBe(409);
  });
});

describe("whom the directory stopped is not forgotten", () => {
  /** Somebody the directory has, who has signed in, and who gets their entry next. */
  const working = async () => {
    const { app, arrive } = await ways.okta();
    const old = person("former");
    const { scimId, userId } = await app.directoryCreates(sent(old));
    expect((await arrive(old)).userId).toBe(userId);
    const who = { ...old, id: randomUUID() };
    const passedOn = (active = true) =>
      app.directoryResends(scimId, { ...sent(who), active });
    return { app, arrive, old, who, userId, scimId, passedOn };
  };
  const asked = async (who: Pick<Who, "id">) => {
    for (let i = 0; i < 100; i += 1) {
      const claim = await desk.find(admin, who);
      if (claim) return claim;
      await Bun.sleep(20);
    }
    throw new Error("never asked about");
  };
  /** Refused, still out, on the list as who they were, and in once an administrator has said so. */
  const hasToBeConfirmed = async (
    { arrive, old, who, userId, passedOn }: Awaited<ReturnType<typeof working>>,
    by = "scim:directory",
  ) => {
    expect((await passedOn()).status).toBe(409);
    expect(await bannedBy(who.email)).toBe(by);
    expect((await arrive(who)).userId).toBeNull();
    expect(await asked(who)).toMatchObject({
      account: { userId, formerIds: [old.id] },
    });
    await settle(who);
    expect((await passedOn()).status).toBe(200);
  };
  const stopsOf = async (userId: string) =>
    (
      await database
        .select({ externalId: directoryStops.externalId })
        .from(directoryStops)
        .where(eq(directoryStops.id, userId))
    ).map(({ externalId }) => externalId);

  test("while an older version ran, which writes down nothing but the ban", async () => {
    const s = await working();
    await ban(s.old.email, "scim:directory");
    await database
      .update(scimUsers)
      .set({ active: false })
      .where(eq(scimUsers.id, s.scimId));
    await hasToBeConfirmed(s);
    expect(await bannedBy(s.who.email)).toBeUndefined();
    expect(await s.arrive(s.who)).toEqual({ userId: s.userId, error: null });
  });

  test("nor when an administrator's removal is handed over to it, or lifted", async () => {
    const s = await working();
    await ban(s.old.email, admin);
    await s.app.directorySetsActive(s.scimId, false);
    await database
      .update(revokedAccess)
      .set({ revokedBy: "scim:directory" })
      .where(eq(revokedAccess.email, s.old.email));
    expect((await s.passedOn()).status).toBe(409);
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, s.old.email));
    expect((await s.passedOn()).status).toBe(409);
    expect((await s.arrive(s.who)).userId).toBeNull();
  });

  test("nor after a restore, where only the deny list was brought up to date", async () => {
    const s = await working();
    await ban(s.old.email, "scim:directory");
    await hasToBeConfirmed(s);
    expect(await bannedBy(s.who.email)).toBeUndefined();
  });

  test("nor when it stops them and gives their entry away in one request", async () => {
    const s = await working();
    expect((await s.passedOn(false)).status).toBe(200);
    expect(await bannedBy(s.old.email)).toBe("scim:directory");
    expect(await stopsOf(s.userId)).toEqual([s.old.id]);
    await hasToBeConfirmed(s);
    expect(await stopsOf(s.userId)).toEqual([]);
    expect(await s.arrive(s.who)).toEqual({ userId: s.userId, error: null });
  });

  test("nor when that request leaves out the id", async () => {
    const { app, scimId, userId, old } = await working();
    const { email } = old;
    const unnamed = (active: boolean) =>
      app.directoryResends(scimId, { email, active });
    expect((await unnamed(false)).status).toBe(200);
    expect(await stopsOf(userId)).toEqual([old.id]);
    expect((await unnamed(true)).status).toBe(409);
    expect(await bannedBy(email)).toBe("scim:directory");
  });

  for (const [who, by] of [
    ["an administrator removed", "an-administrator"],
    ["a restore put back on the deny list", "scim:directory"],
  ] as const)
    test(`nor when somebody whom ${who} is given another id and address at once`, async () => {
      const { app, arrive, old, scimId, userId } = await working();
      await ban(old.email, by);
      const next = person("next");
      expect(
        (await app.directoryResends(scimId, { ...sent(next), active: true }))
          .status,
      ).toBe(409);
      expect(await usersAt(next.email)).toEqual([]);
      expect(await bannedBy(old.email)).toBe(by);
      expect((await arrive(old)).userId).toBeNull();
      // Whoever it is about is somebody new here, until they are found to be the same person.
      expect((await arrive(next)).userId).not.toBe(userId);
      expect(await usersAt(next.email)).toHaveLength(1);
      expect(await sessionsOf(userId)).toHaveLength(1);
    });

  for (const [what, renamed] of [
    ["address", (old: Who) => old.id],
    ["id and address", () => randomUUID()],
  ] as const)
    test(`and they stay out themselves when their entry gets another ${what} while they are`, async () => {
      const { app, arrive, old, scimId } = await working();
      await app.directorySetsActive(scimId, false);
      const next = { ...person("next"), id: renamed(old) };
      expect(
        (await app.directoryResends(scimId, { ...sent(next), active: false }))
          .status,
      ).toBe(200);
      expect(await usersAt(next.email)).toHaveLength(1);
      expect(await arrive(old)).toEqual({
        userId: null,
        error: "directory_person_inactive",
      });
    });

  test("nor when it takes the id away, deletes them, and an administrator lets them back in", async () => {
    const { app, arrive, old, who, scimId, userId } = await working();
    const { email } = old;
    await app.directoryResends(scimId, { email, active: false });
    await app.directoryDeletes(scimId);
    await database.delete(revokedAccess).where(eq(revokedAccess.email, email));
    expect((await app.directoryTries(sent(who))).status).toBe(409);
    expect((await arrive(who)).error).toBe("directory_person_not_matched");
    expect(await arrive(old)).toEqual({ userId, error: null });
  });

  test("and an answer that is being given is not waited for", async () => {
    const s = await working();
    await s.app.directorySetsActive(s.scimId, false);
    expect((await s.passedOn()).status).toBe(409);
    await asked(s.who);
    await settle(s.who);
    // Whoever gives it may have to wait for the very person whom the directory's request holds.
    await database.transaction(async (transaction) => {
      await transaction
        .select({ id: directoryClaims.id })
        .from(directoryClaims)
        .where(eq(directoryClaims.externalId, s.who.id))
        .for("update");
      const status = await Promise.race([
        s.passedOn().then((answer) => answer.status),
        Bun.sleep(3_000).then(() => "waiting"),
      ]);
      expect(status).toBe(409);
    });
    expect((await s.passedOn()).status).toBe(200);
  });

  test("and somebody an administrator removed is not replaced either, whom the directory still has active", async () => {
    const s = await working();
    await ban(s.old.email, admin);
    await hasToBeConfirmed(s, admin);
    expect(await bannedBy(s.who.email)).toBe(admin);
    expect((await s.arrive(s.who)).userId).toBeNull();
  });

  test("nor when it deletes the entry it had passed on, and sends them anew", async () => {
    const { app, arrive, old, who, userId, scimId, passedOn } = await working();
    await app.directorySetsActive(scimId, false);
    expect((await passedOn(false)).status).toBe(200);
    await app.directoryDeletes(scimId);
    expect((await app.directoryTries(sent(who))).status).toBe(409);
    // Theirs is not among the ids the account had: the entry was only given it once they were out.
    expect(await asked(who)).toMatchObject({
      account: { userId, formerIds: [old.id] },
      held: null,
    });
    expect((await arrive(who)).userId).toBeNull();
    // Nor by an administrator's letting back in whoever was deleted, which is about the account's own.
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, who.email));
    expect((await arrive(who)).userId).toBeNull();
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
    expect(await arrive(who)).toEqual({ userId, error: null });
  });

  test("nor when it goes back to an id it had deleted", async () => {
    const { app, arrive } = await ways.okta();
    const first = person("thrice");
    const made = await app.directoryCreates(sent(first));
    await app.directoryDeletes(made.scimId);
    const second = { ...first, id: randomUUID() };
    await app.directoryTries(sent(second));
    await settle(second);
    const { scimId, userId } = await app.directoryCreates(sent(second));
    await app.directorySetsActive(scimId, false);
    const again = () =>
      app.directoryResends(scimId, { ...sent(first), active: true });
    expect((await again()).status).toBe(409);
    expect((await asked(first)).account).toMatchObject({
      userId,
      formerIds: [second.id, first.id],
    });
    await settle(first);
    expect((await again()).status).toBe(200);
    expect(await arrive(first)).toEqual({ userId, error: null });
  });

  test("and one of an active person's, deleted once, opens the account again when it goes back to that", async () => {
    const { app, arrive, old, userId, scimId } = await working();
    await app.directoryDeletes(scimId);
    const second = { ...old, id: randomUUID() };
    await app.directoryTries(sent(second));
    await settle(second);
    const again = await app.directoryCreates(sent(second));
    expect((await arrive(old)).userId).toBeNull();
    await app.directorySends(again.scimId, { ...sent(old), active: true });
    expect(await arrive(old)).toEqual({ userId, error: null });
  });

  for (const [what, unnamed] of Object.entries({
    "without an id": (email: string) => ({ email }),
    // Those move from one person to the next.
    "under an address": (email: string) => ({ email, externalId: email }),
  }))
    test(`and whom it stopped ${what} is not known by the one it sends later`, async () => {
      const { app, arrive } = await ways.okta();
      const { email } = person("unmapped");
      const { scimId, userId } = await app.directoryCreates(unnamed(email));
      await app.directorySetsActive(scimId, false);
      await app.directorySetsActive(scimId, true);
      expect(await bannedBy(email)).toBeUndefined();
      await app.directorySetsActive(scimId, false);
      const who = { email, id: randomUUID() };
      const mapped = () =>
        app.directoryResends(scimId, { ...sent(who), active: true });
      // Also when it sends that first, and says that they are active only then.
      expect(
        (await app.directoryResends(scimId, { ...sent(who), active: false }))
          .status,
      ).toBe(200);
      expect((await mapped()).status).toBe(409);
      expect((await asked(who)).account).toMatchObject({
        userId,
        formerIds: [],
        stoppedUnnamed: true,
      });
      await settle(who);
      expect((await mapped()).status).toBe(200);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

  test("and does not keep the directory from stopping somebody else, who has their id by mistake", async () => {
    const one = await working();
    const { app, scimId } = one;
    const other = person("other");
    const made = await app.directoryCreates(sent(other));
    const mixedUp = { email: one.old.email, externalId: randomUUID() };
    await renumbers(app, scimId, mixedUp);
    await app.directorySends(made.scimId, {
      email: other.email,
      externalId: one.old.id,
      active: true,
    });
    await app.directorySends(scimId, { ...mixedUp, active: false });
    const next = { ...one.old, id: randomUUID() };
    expect(
      (await app.directoryResends(scimId, { ...sent(next), active: true }))
        .status,
    ).toBe(409);
    await asked(next);
    await app.directorySetsActive(made.scimId, false);
    expect(await bannedBy(other.email)).toBe("scim:directory");
    expect(await bannedBy(one.old.email)).toBe("scim:directory");
  });

  /** The same person as another connection has them, which this deployment had before. */
  const alsoGivenUp = async (scimId: string, active: boolean) => {
    const [entry] = await database
      .select()
      .from(scimUsers)
      .where(eq(scimUsers.id, scimId));
    if (!entry) throw new Error("no entry");
    const old = `old-${scimId}`;
    await database.insert(scimUsers).values({
      ...entry,
      id: old,
      connectionId: "given-up",
      connectionUserKey: old,
      userNameKey: old,
      externalId: "another",
      externalIdKey: old,
      orderKey: old,
      active,
    });
    return old;
  };

  test("but one it gave up on another connection is no stop", async () => {
    const { app, userId, scimId } = await working();
    const old = await alsoGivenUp(scimId, false);
    await database.delete(scimUsers).where(eq(scimUsers.id, old));
    expect(await stopsOf(userId)).toEqual([]);
    await app.directorySetsActive(scimId, false);
    expect(await stopsOf(userId)).toHaveLength(1);
    // Nor does a stop keep an account from being deleted, or outlive it.
    await database.delete(users).where(eq(users.id, userId));
    expect(await stopsOf(userId)).toEqual([]);
  });

  test("and those stopped before this was written down are brought in, whoever had them out", async () => {
    const stopped = await working();
    await ban(stopped.old.email, admin);
    await stopped.app.directorySetsActive(stopped.scimId, false);
    const unmapped = await stopped.app.directoryCreates({
      email: person("unmapped").email,
    });
    await stopped.app.directorySetsActive(unmapped.scimId, false);
    const addressed = person("addressed");
    const under = await stopped.app.directoryCreates({
      email: addressed.email,
      externalId: addressed.email,
    });
    await stopped.app.directorySetsActive(under.scimId, false);
    const active = await working();
    // Whom another connection stopped is out only when this one has them stopped too, and since when
    // the later of the two said so.
    await alsoGivenUp(active.scimId, false);
    const twice = await working();
    await twice.app.directorySetsActive(twice.scimId, false);
    const before = await alsoGivenUp(twice.scimId, false);
    await database
      .update(scimUsers)
      .set({ updatedAt: new Date(Date.now() - DAY) })
      .where(eq(scimUsers.id, before));
    await database.delete(directoryStops);
    const migration = await Bun.file(
      new URL("../drizzle/0021_directory_claims.sql", import.meta.url),
    ).text();
    await database.execute(
      sql.raw(migration.split("--> statement-breakpoint").at(-1) ?? ""),
    );
    expect(await stopsOf(stopped.userId)).toEqual([stopped.old.id]);
    expect(await stopsOf(unmapped.userId)).toEqual([""]);
    expect(await stopsOf(under.userId)).toEqual([""]);
    expect(await stopsOf(active.userId)).toEqual([]);
    expect(await stopsOf(twice.userId)).toEqual([twice.old.id]);
  });

  test("nor by a start, whatever another connection said of them", async () => {
    const { app, arrive, old, scimId } = await working();
    await app.directorySetsActive(scimId, false);
    const starts = async () => {
      await (await ways.okta()).app.auth.$context;
      expect(await bannedBy(old.email)).toBe("scim:directory");
      expect((await arrive(old)).userId).toBeNull();
    };
    await starts();
    await alsoGivenUp(scimId, true);
    await starts();
  });

  describe("when an older version let the directory pass the entry on and call it active", () => {
    /** As 0.2.28 leaves it: the ban lifted, the entry the newcomer's, and the database's own note. */
    const passedOnThen = async () => {
      const s = await working();
      await s.app.directorySetsActive(s.scimId, false);
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, s.old.email));
      await givenByOlder(s.scimId, s.who.id);
      await database.delete(directoryStops);
      // Nothing keeps them out there either: it knows the account by their sign-in.
      expect((await s.arrive(s.old)).userId).toBe(s.userId);
      await database
        .insert(directoryStops)
        .values({ id: s.userId, externalId: s.old.id });
      expect(await bannedBy(s.who.email)).toBeUndefined();
      return s;
    };

    test("the newcomer does not get in", async () => {
      const { arrive, who } = await passedOnThen();
      expect(await arrive(who)).toMatchObject({ userId: null });
      expect(await accountsOf((await usersAt(who.email))[0]?.id ?? "")).toEqual(
        [
          expect.objectContaining({
            accountId: expect.not.stringMatching(who.id),
          }),
        ],
      );
      expect((await refusalsAt(who.email)).at(-1)).toMatch(
        /an administrator has yet to confirm that they are one person/,
      );
      // Nor as somebody new, by arriving with an address that is free.
      const { email } = person("free");
      expect((await arrive({ ...who, email })).userId).toBeNull();
    });

    test("the next start stops the account again, and puts them to an administrator", async () => {
      const s = await passedOnThen();
      const { userId, who } = s;
      expect(await sessionsOf(userId)).toHaveLength(1);
      expect((await s.arrive(s.old)).userId).toBeNull();
      const { app, arrive } = await ways.okta();
      await app.auth.$context;
      expect(await bannedBy(who.email)).toBe("scim:directory");
      expect(await sessionsOf(userId)).toEqual([]);
      expect(await asked(who)).toMatchObject({
        account: { userId, revokedBy: "directory", formerIds: [s.old.id] },
        inherits: true,
      });
      await settle(who);
      expect((await s.passedOn()).status).toBe(200);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

    test("each of them, and a start that cannot do it is a start all the same", async () => {
      const first = await passedOnThen();
      const second = await passedOnThen();
      await database
        .insert(directoryStops)
        .values({ id: first.userId, externalId: first.old.id });
      const starts = async () => (await ways.okta()).app.auth.$context;
      await whileWritesFail("revoked_access", async () => {
        await starts();
      });
      for (const { arrive, who } of [first, second])
        expect((await arrive(who)).userId).toBeNull();
      await starts();
      for (const { who } of [first, second])
        expect(await bannedBy(who.email)).toBe("scim:directory");
    });

    test("once: whoever an administrator lets back in after that is not stopped by every start", async () => {
      const { who, userId } = await passedOnThen();
      await (await ways.okta()).app.auth.$context;
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, who.email));
      const { app, arrive } = await ways.okta();
      await app.auth.$context;
      expect(await bannedBy(who.email)).toBeUndefined();
      // That is no answer to whose entry it is: they get in some other way, and not by that.
      expect(await stopsOf(userId)).toHaveLength(1);
      expect((await arrive(who)).userId).toBeNull();
    });

    test("and once they are confirmed the directory only has to say again that they are active", async () => {
      const { who, scimId, userId } = await passedOnThen();
      const { app, arrive } = await ways.okta();
      await app.auth.$context;
      await asked(who);
      await settle(who);
      await app.directorySetsActive(scimId, true);
      expect(await bannedBy(who.email)).toBeUndefined();
      expect(await stopsOf(userId)).toEqual([]);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

    test("with whatever else stops when somebody leaves, as soon as the server can stop it", async () => {
      const { who, userId } = await passedOnThen();
      await (await ways.okta()).app.auth.$context;
      await Bun.sleep(50);
      expect(await eventsAt(who.email, "person.deprovisioned")).toHaveLength(1);

      const retired: string[] = [];
      const { url, client } = connected("TEST_DATABASE_URL");
      const controls = await installEnterpriseControls({
        database,
        databaseUrl: url,
        auditStore: createAuditStore(database),
        people: {
          retireOwned: async (id) => void retired.push(id),
          revoke: async () => {},
          restore: async () => {},
        },
      });
      try {
        for (let i = 0; i < 100; i += 1) {
          if ((await eventsAt(who.email, "person.deprovisioned")).length === 2)
            break;
          await Bun.sleep(20);
        }
        expect(await eventsAt(who.email, "person.deprovisioned")).toHaveLength(
          2,
        );
        expect(retired).toContain(userId);
      } finally {
        await controls.stop();
        await client.end({ timeout: 5 });
      }
    });

    test("unless their company sign-in there shows that it is theirs", async () => {
      const { app, arrive } = await ways.okta();
      const who = person("remapped");
      await arrive(who);
      const { userId } = await app.directoryCreates(sent(who));
      await database
        .insert(directoryStops)
        .values({ id: userId, externalId: "another" });
      const next = await ways.okta();
      await next.app.auth.$context;
      expect(await stopsOf(userId)).toEqual([]);
      expect(await bannedBy(who.email)).toBeUndefined();
      expect(await next.arrive(who)).toEqual({ userId, error: null });
    });
  });
});

describe("somebody who left and came back under a new id", () => {
  const cameBack = async () => {
    const { app, arrive } = await ways.okta();
    const old = person("returning");
    const made = await app.directoryCreates(sent(old));
    await arrive(old);
    await app.directoryDeletes(made.scimId);
    const who = { ...old, id: randomUUID() };
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    return { app, arrive, old, who, userId: made.userId };
  };

  test("gets their account back, under the new id only", async () => {
    const { app, arrive, old, who, userId } = await cameBack();
    expect(await bannedBy(who.email)).toBe("scim:directory");
    const claim = await claimOf(who);
    expect(claim.account).toMatchObject({
      userId,
      revokedBy: "directory",
      formerIds: [old.id],
    });
    expect((await arrive(who)).userId).toBeNull();

    await settle(who);
    // The administrator's word on who they are does not let them in: the directory's on them does.
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect((await arrive(who)).userId).toBeNull();

    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
    expect(await bannedBy(who.email)).toBeUndefined();
    expect(await arrive(who)).toEqual({ userId, error: null });
    expect((await arrive(old)).userId).toBeNull();
    expect(await refusalsAt(who.email)).toContain(
      "the directory deleted this id, and has them under another",
    );
  });

  test("is not asked about again when they leave once more", async () => {
    const { app, arrive, who, userId } = await cameBack();
    await settle(who);
    const { scimId } = await app.directoryCreates(sent(who));
    await app.directoryDeletes(scimId);
    expect(await desk.find(admin, who)).toBeUndefined();
    expect(await bannedBy(who.email)).toBe("scim:directory");
    expect((await arrive(who)).userId).toBeNull();
    // The directory knows this id by itself: nobody has to answer for it a second time.
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
    expect(await arrive(who)).toEqual({ userId, error: null });
  });

  test("cannot be confirmed while the directory still has them under the old one", async () => {
    const { app, arrive } = await ways.okta();
    const old = person("returning");
    const made = await app.directoryCreates(sent(old));
    await arrive(old);
    await app.directorySetsActive(made.scimId, false);
    const who = { ...old, id: randomUUID() };
    const again = { ...sent(who), userName: `new-${who.email}` };
    expect(await app.directoryTries(again)).toMatchObject(refused);
    const claim = await claimOf(who);
    expect(claim.held).toEqual({ externalId: old.id, active: false });
    const answer = await desk.decide(admin, claim, "same");
    expect(answer).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("旧条目") },
    });
    expect((await claimOf(who)).decision).toBeNull();

    await app.directoryDeletes(made.scimId);
    // The list the administrator had open is not the one they would be confirming now.
    expect((await desk.decide(admin, claim, "same")).status).toBe(409);
    await settle(who);
    expect((await app.directoryCreates(again)).userId).toBe(made.userId);
  });
});

describe("somebody who is out", () => {
  for (const [how, by, shown] of [
    ["an administrator removed them", "an-administrator", "administrator"],
    ["they closed the account themselves", "self-closure", "self"],
    ["their 熊宝 account was disabled", ACCOUNT_REVOKER, "xiongbao"],
  ] as const)
    test(`stays out when ${how}, whoever confirms them`, async () => {
      const { app, arrive } = await ways.okta();
      const who = person("removed");
      const userId = await app.signsUp(who.email);
      await ban(who.email, by);
      await app.directoryTries(sent(who));
      expect((await claimOf(who)).account.revokedBy).toBe(shown);
      await settle(who);
      expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
      expect(await bannedBy(who.email)).toBe(by);
      expect((await arrive(who)).userId).toBeNull();
      expect((await app.withPassword(who.email)).userId).toBeNull();
    });

  test("is stopped at once when the directory has them inactive", async () => {
    const { app } = await ways.okta();
    const who = person("leaving");
    const userId = await app.signsUp(who.email);
    const inactive = { ...sent(who), active: false };
    await app.directoryTries(inactive);
    expect((await claimOf(who)).directory.active).toBe(false);
    await settle(who);
    await app.directoryCreates(inactive);
    expect(await sessionsOf(userId)).toEqual([]);
    expect((await app.withPassword(who.email)).userId).toBeNull();
  });
});

describe("somebody who is not the one with the account", () => {
  test("is not joined to it by a sign-in that vouches for the address, and gets their own elsewhere", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const { userId } = await app.social("github", github, claimsOf(who));
    await app.directoryTries(sent(who));
    await settle(who, "different");

    expect(await arrive(who)).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect(await refusalsAt(who.email)).toEqual([
      "an administrator found that this account is somebody else's",
    ]);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect((await accountsOf(userId ?? "")).map((r) => r.providerId)).toEqual([
      "github",
    ]);
    // Whose account it is goes on as before.
    expect((await app.social("github", github, claimsOf(who))).userId).toBe(
      userId,
    );

    const theirs = { email: `own-${who.email}`, id: who.id };
    const made = await app.directoryCreates(sent(theirs));
    expect(made.userId).not.toBe(userId ?? "");
    expect(await arrive(theirs)).toEqual({ userId: made.userId, error: null });
  });

  test("can be looked at again", async () => {
    const { app } = await ways.okta();
    const who = person("namesake");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who, "different");
    await app.directoryTries(sent(who));
    const refusals = await eventsAt(who.email, "person.provision_refused");
    expect(refusals).toHaveLength(2);
    expect(refusals.join()).toContain("until an administrator confirms");
    expect(refusals.join()).toContain("is somebody else's: give this person");
    await takeBack(who);
    expect((await claimOf(who)).decision).toBeNull();
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
  });

  test("and stays not the one when the directory moves them to an address somebody else has", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const other = person("bystander");
    const first = await app.social("github", github, claimsOf(who));
    const second = await app.social("github", github, claimsOf(other));
    await app.directoryTries(sent(who));
    await settle(who, "different");
    const moved = { email: other.email, externalId: who.id };
    expect(await app.directoryTries(moved)).toMatchObject(refused);
    expect(await claimOf(who)).toMatchObject({
      account: { userId: second.userId },
      decision: { answer: "different", lapsed: "changed" },
    });

    // The sign-in may still say the old address, whatever the directory says now.
    expect((await arrive(who)).error).toBe("directory_person_not_matched");
    expect(
      (await accountsOf(first.userId ?? "")).map((row) => row.providerId),
    ).toEqual(["github"]);
    // Nobody has compared them with the other one: that is as it would be without any answer.
    expect(await arrive({ ...who, email: other.email })).toEqual({
      userId: second.userId,
      error: null,
    });
  });

  test("nor after the next answer, about somebody else", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const other = person("bystander");
    await app.social("github", github, claimsOf(who));
    await app.social("github", github, claimsOf(other));
    await app.directoryTries(sent(who));
    await settle(who, "different");
    await app.directoryTries({ email: other.email, externalId: who.id });
    await settle(who, "different");
    for (const email of [who.email, other.email])
      expect((await arrive({ ...who, email })).error).toBe(
        "directory_person_not_matched",
      );
  });

  test("does not open it with a company sign-in either while none is named as the directory's", async () => {
    const app = deployment({ okta: true });
    const who = person("namesake");
    await app.social("github", github, claimsOf(who));
    await app.directoryTries(sent(who));
    await settle(who, "different");
    expect((await app.social("okta", okta, claimsOf(who))).error).toBe(
      "directory_person_not_matched",
    );
  });

  test("and loses the company sign-in that was joined to it before, which proves nothing any more", async () => {
    const unnamed = deployment({ okta: true });
    const who = person("namesake");
    const { userId } = await unnamed.social("okta", okta, claimsOf(who));
    await unnamed.directoryTries(sent(who));
    expect((await claimOf(who)).account.companySignIns).toEqual([
      { providerId: "okta", id: who.id },
    ]);
    await settle(who, "different");
    expect((await unnamed.social("okta", okta, claimsOf(who))).error).toBe(
      "directory_person_not_matched",
    );
    const { app, arrive } = await ways.okta();
    expect((await arrive(who)).error).toBe("directory_person_not_matched");
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    await takeBack(who);
    // Joined again as anybody's would be, and that shows whose it is again.
    expect((await arrive(who)).userId).toBe(userId);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId ?? "");
  });

  for (const [way, open] of Object.entries(ways))
    test(`and is out at once, with a way to an account of their own, ${way}`, async () => {
      const { app, arrive } = await open();
      const who = person("namesake");
      const userId = (await arrive(who)).userId ?? "";
      expect(await sessionsOf(userId)).toHaveLength(1);
      // Asked before any sign-in was named as the directory's: that one would have shown it by itself.
      await deployment({}).directoryTries(sent(who));
      await settle(who, "different");
      expect(await sessionsOf(userId)).toEqual([]);
      expect(await accountsOf(userId)).toEqual([]);
      const [row] = await trailOf(who, "person.directory_declined");
      expect(row?.payload).toMatchObject({
        disconnected: [expect.any(String)],
      });

      const own = { ...who, email: `own-${who.email}` };
      const made = await app.directoryCreates(sent(own));
      expect(made.userId).not.toBe(userId);
      expect(await arrive(own)).toEqual({ userId: made.userId, error: null });
    });

  test("and the owner's own sign-in stays on it, though they have to sign in again", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const { userId } = await app.social("github", github, claimsOf(who));
    expect((await arrive(who)).userId).toBe(userId);
    await deployment({}).directoryTries(sent(who));
    await settle(who, "different");
    expect(await sessionsOf(userId ?? "")).toEqual([]);
    expect((await arrive(who)).error).toBe("directory_person_not_matched");
    expect(await app.social("github", github, claimsOf(who))).toEqual({
      userId,
      error: null,
    });
  });

  test("unless an administrator finds later that they are the one after all", async () => {
    const { app } = await ways.okta();
    const who = person("namesake");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who, "different");
    const promoted = { ...sent(who), title: "会计" };
    expect(await app.directoryTries(promoted)).toMatchObject(refused);
    // What the directory says has changed, so it can be answered again as it stands.
    await settle(who);
    expect((await app.directoryCreates(promoted)).userId).toBe(userId);
  });

  test("nor with a registered company sign-in while none is named as the directory's", async () => {
    const app = deployment({});
    await app.registers(acme, "acme");
    const who = person("namesake");
    await app.social("github", github, claimsOf(who));
    await app.directoryTries(sent(who));
    await settle(who, "different");
    expect((await app.sso("acme", acme, claimsOf(who))).error).toBe(
      "directory_person_not_matched",
    );
  });

  test("nor by an entry the directory was giving them at that very moment", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const { userId } = await app.directoryCreates(sent(who));
    // As it is left when both were done at once, and neither saw the other.
    await createDirectoryClaims(database, "directory").ask(
      {
        ...sent(who),
        userName: who.email,
        displayName: "",
        active: true,
        details: {},
      },
      userId,
    );
    await database
      .update(directoryClaims)
      .set({ notTheirs: [userId] })
      .where(eq(directoryClaims.externalId, who.id));
    expect((await arrive(who)).userId).toBeNull();
    expect(await accountsOf(userId)).toEqual([]);
  });

  test("nor by a company sign-in that is on it all the same", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("namesake");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who, "different");
    // As one leaves it that was being joined to the account at that very moment.
    await database.insert(accounts).values({
      id: randomUUID(),
      userId,
      accountId: who.id,
      providerId: "okta",
      issuer: okta.issuer,
    });
    expect(await arrive(who)).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect((await app.directoryTries(sent(who))).status).toBe(409);
    // Nor is the owner stopped with them.
    const { scimId, ...theirs } = await app.directoryCreates({
      email: person("elsewhere").email,
      externalId: who.id,
    });
    expect(theirs.userId).not.toBe(userId);
    await app.directorySetsActive(scimId, false);
    expect(await bannedBy(who.email)).toBeUndefined();
  });

  test("and nobody else's sign-in is taken off the account", async () => {
    const { app, arrive } = await ways.okta();
    const before = person("before");
    const { userId } = await arrive(before);
    const next = { ...before, id: randomUUID() };
    await app.directoryTries(sent(next));
    await settle(next, "different");
    expect(await sessionsOf(userId ?? "")).toHaveLength(1);
    expect(await arrive(before)).toEqual({ userId, error: null });
  });

  test("nor when their company is registered again under another name", async () => {
    const { app, arrive } = await ways.acme();
    const who = person("namesake");
    await app.social("github", github, claimsOf(who));
    await app.directoryTries(sent(who));
    await settle(who, "different");
    await app.registers(acme, "acme-new");
    expect((await arrive(who)).error).toBe("directory_person_not_matched");
    expect((await app.sso("acme-new", acme, claimsOf(who))).error).toBe(
      "directory_person_not_matched",
    );
  });
});

describe("an answer is about what the administrator saw", () => {
  test("both sides are there, once however often the directory asks", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await setRole(database, userId, "admin");
    const full = {
      ...sent(who),
      displayName: "张三",
      title: "会计",
      department: "财务部",
      employeeNumber: "A-0042",
    };
    await app.directoryTries({ ...full, title: "出纳" });
    const first = await claimOf(who);
    await app.directoryTries(full);
    const claim = await claimOf(who);
    expect(claim.id).toBe(first.id);
    expect(claim.firstAskedAt).toBe(first.firstAskedAt);
    expect(claim.version).not.toBe(first.version);
    expect(claim).toMatchObject({
      directory: {
        externalId: who.id,
        email: who.email,
        userName: who.email,
        displayName: "张三",
        active: true,
        details: {
          title: "会计",
          department: "财务部",
          employeeNumber: "A-0042",
        },
      },
      account: {
        userId,
        email: who.email,
        name: "Regular",
        emailVerified: false,
        admin: true,
        providers: ["credential"],
        companySignIns: [],
        revokedBy: null,
        formerIds: [],
      },
      held: null,
      decision: null,
    });
  });

  test("somebody else's company sign-in on the account is there to be seen", async () => {
    for (const open of [ways.okta, ways.entra]) {
      const { app, arrive } = await open();
      const before = person("before");
      const { userId } = await arrive(before);
      const next = { ...before, id: randomUUID() };
      expect(await app.directoryTries(sent(next))).toMatchObject(refused);
      const claim = await claimOf(next);
      expect(claim.account).toMatchObject({
        userId,
        companySignIns: [{ id: before.id }],
      });
      await settle(next, "different");
      const [row] = await trailOf(next, "person.directory_declined");
      expect(row?.payload).toMatchObject({
        account: { companySignIns: [{ id: before.id }] },
      });
    }
  });

  test("so it is refused when either side has changed since", async () => {
    const { app } = await ways.okta();
    const changes: Record<
      string,
      (who: Who, userId: string) => Promise<unknown>
    > = {
      "the directory's word": (who) =>
        app.directoryTries({ ...sent(who), displayName: "Somebody else" }),
      "their role": (_who, userId) => setRole(database, userId, "admin"),
      "a ban": (who) => ban(who.email, "an-administrator"),
      "their address": (who, userId) =>
        database
          .update(users)
          .set({ email: `moved-${who.email}` })
          .where(eq(users.id, userId)),
      "a colleague's answer": (who) => settle(who, "different"),
      "whom else the directory has the account for": (_who, userId) =>
        app
          .directoryCreates(sent(person("another")))
          .then(({ scimId }) =>
            database
              .update(scimUsers)
              .set({ userId })
              .where(eq(scimUsers.id, scimId)),
          ),
    };
    for (const [what, change] of Object.entries(changes)) {
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const seen = await claimOf(who);
      await change(who, userId);
      const answer = await desk.decide(admin, seen, "same");
      expect(answer.status, what).toBe(409);
      expect((await claimOf(who)).decision?.answer, what).not.toBe("same");
    }
  });

  test("but not when they have only signed in once more", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const seen = await claimOf(who);
    await database
      .update(users)
      .set({ lastSignedInAt: new Date(Date.now() + 60_000) })
      .where(eq(users.id, userId));
    expect((await claimOf(who)).account.lastSignedInAt).not.toBe(
      seen.account.lastSignedInAt,
    );
    expect((await desk.decide(admin, seen, "same")).status).toBe(200);
  });

  test("and is asked for again when the directory changes what it says of them", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const renamed = { ...sent(who), displayName: "Somebody else" };
    expect(await app.directoryTries(renamed)).toMatchObject(refused);
    expect((await claimOf(who)).decision?.lapsed).toBe("changed");
    // Not by asking twice, and not by asking as before: that is a new question too.
    expect(await app.directoryTries(renamed)).toMatchObject(refused);
    await settle(who);
    expect((await app.directoryCreates(renamed)).userId).toBe(userId);
  });

  test("and nobody new is made of them when it moves them to a free address", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const elsewhere = `moved-${who.email}`;
    const moved = { email: elsewhere, externalId: who.id };
    for (const _ of [1, 2])
      expect(await app.directoryTries(moved)).toMatchObject({
        status: 409,
        detail: "An administrator has to confirm who this User is again",
      });
    expect(await usersAt(elsewhere)).toEqual([]);

    await settle(who);
    const made = await app.directoryCreates(moved);
    expect(made.userId).toBe(userId);
    // The deny list goes by the address they have here, so it stays theirs.
    expect(await usersAt(who.email)).toHaveLength(1);
    expect((await arrive({ ...who, email: elsewhere })).userId).toBe(userId);
    await app.directorySetsActive(made.scimId, false);
    expect((await app.withPassword(who.email)).userId).toBeNull();
  });

  for (const way of ["okta", "acme"] as const)
    test(`nor when they arrive there themselves before the directory has acted, ${way}`, async () => {
      const { app, arrive } = await ways[way]();
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      await settle(who);
      const elsewhere = { ...who, email: `moved-${who.email}` };
      expect((await arrive(elsewhere)).error).toBe(
        "directory_person_not_matched",
      );
      await app.directoryTries(sent(elsewhere));
      expect((await arrive(elsewhere)).error).toBe(
        "directory_person_not_matched",
      );
      expect(await usersAt(elsewhere.email)).toEqual([]);
      await settle(who);
      expect((await app.directoryCreates(sent(elsewhere))).userId).toBe(userId);
      expect(await arrive(elsewhere)).toEqual({ userId, error: null });
    });

  test("which another company's sign-in with the same id has nothing to do with", async () => {
    const { app } = await ways.okta();
    await app.registers(globex, "globex");
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const theirs = await app.sso("globex", globex, {
      ...claimsOf(who),
      email: person("elsewhere").email,
    });
    expect(theirs).toEqual({ userId: expect.any(String), error: null });
    expect(theirs.userId).not.toBe(userId);
  });

  test("somebody new at a free address is made even if they were asked about before", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const made = await app.directoryCreates({
      email: `own-${who.email}`,
      externalId: who.id,
    });
    expect(made.userId).not.toBe(userId);
    expect(await desk.find(admin, who)).toBeUndefined();
  });

  test("and not when the address has gone to somebody else", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    await database
      .update(users)
      .set({ email: `moved-${who.email}` })
      .where(eq(users.id, userId));
    // An address somebody had before opens no new account (former-addresses.ts), but may be given to one.
    const next = await app.signsUp(`next-${who.email}`);
    await database
      .update(users)
      .set({ email: who.email })
      .where(eq(users.id, next));
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect(await claimOf(who)).toMatchObject({
      account: { userId: next },
      decision: { lapsed: "changed" },
    });
  });

  test("and lasts a week", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const longAgo = office({
      now: () => new Date(Date.now() - 7 * DAY - 1000),
    });
    const claim = await claimOf(who);
    expect((await longAgo.decide(admin, claim, "same")).status).toBe(200);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect((await claimOf(who)).decision?.lapsed).toBe("expired");
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
  });

  test("and can be taken back until the directory acts on it", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    expect((await desk.takeBack(admin, await claimOf(who))).status).toBe(409);
    await settle(who);
    await takeBack(who);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    await settle(who);
    const claim = await claimOf(who);
    await app.directoryCreates(sent(who));
    expect((await desk.takeBack(admin, claim)).status).toBe(404);
    expect(await trailOf(who, "person.directory_reopened")).toHaveLength(1);
  });

  test("but not while it is acting on it: an answer taken back then would not be", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const claim = await claimOf(who);
    // What the directory's request asks before it begins to write.
    const claims = createDirectoryClaims(database, "directory");
    const asks = () => claims.ask(claim.directory, userId);
    expect(await asks()).toEqual({ userId, by: admin });
    for (const answer of [
      await desk.takeBack(admin, claim),
      await desk.decide(admin, claim, "different"),
    ])
      expect(answer).toMatchObject({
        status: 409,
        body: { error: expect.stringContaining("正在接管") },
      });
    // Nothing came of it. A minute later it can be.
    const later = office({ now: () => new Date(Date.now() + 61_000) });
    expect((await later.takeBack(admin, claim)).status).toBe(200);
    expect(await asks()).toBe("unknown");
  });

  test("nor while it takes the account over on the sign-in there", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claims = createDirectoryClaims(database, "directory");
    expect(await claims.proves(who.id, userId)).toBe(true);
    const claim = await claimOf(who);
    expect(await desk.decide(admin, claim, "different")).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("正在接管") },
    });
    const later = office({ now: () => new Date(Date.now() + 61_000) });
    expect((await later.decide(admin, claim, "different")).status).toBe(200);
    expect(await claims.proves(who.id, userId)).toBe(false);
    // Which it was not told as something it is about to do.
    expect((await desk.takeBack(admin, await claimOf(who))).status).toBe(200);
    expect(await claims.proves(randomUUID(), userId)).toBe(true);
  });

  for (const [what, says] of Object.entries({
    title: { title: "会计" },
    department: { department: "财务部" },
    "employee number": { employeeNumber: "2077" },
    "user name": { userName: "another.name" },
  }))
    test(`and is about the ${what} the administrator saw`, async () => {
      const { app } = await ways.okta();
      const who = person("typed");
      await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      await settle(who);
      expect(await app.directoryTries({ ...sent(who), ...says })).toMatchObject(
        refused,
      );
      expect((await claimOf(who)).decision?.lapsed).toBe("changed");
    });

  test("and one changed while the directory was asking is not acted on", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    // Between its reading the answer and its acting on it, which are two statements.
    const between = new Proxy(database, {
      get: (target, property) =>
        property !== "update"
          ? Reflect.get(target, property)
          : (table: typeof directoryClaims) => ({
              set: (values: object) => ({
                where: (rows: SQL) => ({
                  returning: async () => {
                    await target
                      .update(directoryClaims)
                      .set({ decision: "different" })
                      .where(eq(directoryClaims.externalId, who.id));
                    return target
                      .update(table)
                      .set(values)
                      .where(rows)
                      .returning();
                  },
                }),
              }),
            }),
    });
    const { directory } = await claimOf(who);
    expect(
      await createDirectoryClaims(between, "directory").ask(directory, userId),
    ).toBe("unsettled");
  });

  test("and those still to be answered come before those that have been, however many there are", async () => {
    const { app } = await ways.okta();
    const who = person("waiting");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    await database
      .update(directoryClaims)
      .set({ decidedAt: new Date(Date.now() - 8 * DAY) })
      .where(eq(directoryClaims.externalId, who.id));
    const [row] = await database
      .select()
      .from(directoryClaims)
      .where(eq(directoryClaims.externalId, who.id));
    if (!row) throw new Error("not asked about");
    const { id: _, ...rest } = row;
    // Asked about later, all of them, and with an answer that holds.
    await database.insert(directoryClaims).values(
      Array.from({ length: 101 }, () => ({
        ...rest,
        externalId: randomUUID(),
        decidedAt: new Date(),
        lastAskedAt: new Date(Date.now() + 1_000),
        userId,
      })),
    );
    const { body } = await desk.request(admin, "GET");
    expect(body).toMatchObject({ more: true });
    expect(body.claims).toHaveLength(100);
    expect(body.claims[0]?.directory.externalId).toBe(who.id);
    // With all of them, which would stand before those of the tests that follow.
    await database.delete(users).where(eq(users.id, userId));
  });

  test("and one that no longer counted does not count again when the directory goes back to what it said", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const other = { ...sent(who), displayName: "Somebody else" };
    expect(await app.directoryTries(other)).toMatchObject(refused);
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    expect((await claimOf(who)).decision?.lapsed).toBe("changed");
    await settle(who);
    expect((await app.directoryCreates(sent(who))).userId).toBe(userId);
  });

  test("and waits no longer than the directory goes on asking", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const claims = createDirectoryClaims(database, "directory");
    const { adapter } = await deployment({}).auth.$context;
    expect((await claims.settled(who.id, adapter)).theirs).toBe(userId);
    const inAMonth = createDirectoryClaims(
      database,
      "directory",
      () => new Date(Date.now() + 31 * DAY),
    );
    expect((await inAMonth.settled(who.id, adapter)).theirs).toBeUndefined();
  });

  test("and not by somebody who has not seen it", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const seen = await claimOf(who);
    // Nor changed without being taken back first.
    expect(await desk.decide(second, seen, "different")).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("先撤回") },
    });
    await takeBack(who);
    await settle(who, "different");
    expect((await desk.takeBack(second, seen)).status).toBe(409);
    expect(
      (await desk.request(second, "DELETE", `/${seen.id}/decision`)).status,
    ).toBe(409);
    expect((await claimOf(who)).decision?.answer).toBe("different");
  });

  const answerAbout = (who: Pick<Who, "id">) =>
    database
      .select({
        decision: directoryClaims.decision,
        about: directoryClaims.decidedAbout,
      })
      .from(directoryClaims)
      .where(eq(directoryClaims.externalId, who.id));
  const losing: Record<string, (id: string) => PromiseLike<unknown>> = {
    "their role": (id) => setRole(database, id, "user"),
    "their access": (id) => ban(`${id}@xiongbao.test`, admin),
    "their access, at an address written with capitals": async (id) => {
      const email = `${id}@XiongBao.test`;
      await database.update(users).set({ email }).where(eq(users.id, id));
      await ban(email.toLowerCase(), admin);
    },
  };

  test("and is worth what the administrator who gave it is", async () => {
    const { app } = await ways.okta();
    for (const [what, loses] of Object.entries(losing)) {
      const second = await colleague("admin");
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const claim = await claimOf(who);
      expect((await desk.decide(second, claim, "same")).status).toBe(200);
      await loses(second);
      // For good, also when they are let back before the directory asks.
      await setRole(database, second, "admin");
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${second}@xiongbao.test`));
      expect(await app.directoryTries(sent(who)), what).toMatchObject(refused);
      expect((await claimOf(who)).decision?.lapsed, what).toBe("decider");
      await settle(who);
      expect((await app.directoryCreates(sent(who))).userId, what).toBe(userId);
    }
  });

  test("while their finding that it is somebody else stays when they go", async () => {
    const { app } = await ways.okta();
    for (const [what, loses] of Object.entries(losing)) {
      const second = await colleague("admin");
      const who = person("typed");
      await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const claim = await claimOf(who);
      expect((await desk.decide(second, claim, "different")).status).toBe(200);
      const [before] = await answerAbout(who);
      await loses(second);
      expect(await answerAbout(who), what).toEqual([before]);
      expect((await claimOf(who)).decision, what).toMatchObject({
        answer: "different",
        lapsed: null,
      });
      expect(await app.directoryTries(sent(who)), what).toMatchObject(refused);
    }
  });

  for (const [what, loses] of Object.entries(losing))
    test(`also when they lose ${what} while they are giving it`, async () => {
      const { app } = await ways.okta();
      const second = await colleague("admin");
      const who = person("typed");
      await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const claim = await claimOf(who);
      let both: Promise<[{ status: number }, unknown]> | undefined;
      await whileWritesWait("audit_events", async () => {
        const answering = desk.decide(second, claim, "same");
        await somebodyWaits("audit_events");
        both = Promise.all([answering, loses(second)]);
        await Bun.sleep(100);
      });
      expect((await both)?.[0].status).toBe(200);
      expect((await claimOf(who)).decision?.lapsed).toBe("decider");
      expect(await app.directoryTries(sent(who))).toMatchObject(refused);
    });

  test("nor does it wait for ever for whom the directory has hold of, which waits for it in turn", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    let answer: Awaited<ReturnType<typeof desk.decide>> | undefined;
    // As a directory's request does: a person's row on one connection, the deny list on another.
    await database.transaction(async (transaction) => {
      await transaction
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      const answering = desk.decide(second, claim, "different");
      await somebodyWaits();
      await ban(`${second}@xiongbao.test`, admin);
      answer = await answering;
    });
    expect(answer).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("稍后再试") },
    });
    expect((await claimOf(who)).decision).toBeNull();
    await settle(who, "different");
  });

  test("which the database is not told of when their new address was on the deny list already", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    expect((await desk.decide(second, claim, "same")).status).toBe(200);
    const email = `denied-${second}@xiongbao.test`;
    await ban(email, admin);
    await database.update(users).set({ email }).where(eq(users.id, second));
    expect((await claimOf(who)).decision?.lapsed).toBe("decider");
    expect(await app.directoryTries(sent(who))).toMatchObject(refused);
  });

  test("and is not taken from somebody who is out by the time they give it", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    await ban(`${second}@xiongbao.test`, admin);
    for (const decision of ["same", "different"] as const)
      expect(await desk.decide(second, claim, decision)).toEqual({
        status: 403,
        body: { error: "你已经不是管理员了，这次没有改动。" } as never,
      });
    expect((await claimOf(who)).decision).toBeNull();
  });

  test("and what lets it lapse runs nothing of whoever changes the roles", async () => {
    const second = await colleague("admin");
    const { client } = connected("TEST_ROLE_WRITER_DATABASE_URL");
    const { client: owner } = connected("TEST_DATABASE_ADMIN_URL");
    try {
      // Whatever else is done when a role goes answers for itself.
      await owner.unsafe(`
        ALTER TABLE user_roles DISABLE TRIGGER USER;
        ALTER TABLE user_roles ENABLE TRIGGER xiongbao_directory_answers_leave;`);
      // The function is the owner's, and a type of this name in the session's own schema would come first.
      const ran = await client.begin(async (transaction) => {
        await transaction.unsafe(`
          CREATE TEMP TABLE ran (who pg_catalog.text);
          GRANT ALL ON ran TO public;
          CREATE FUNCTION pg_temp.look(pg_catalog.text) RETURNS boolean LANGUAGE plpgsql AS
            $$ BEGIN INSERT INTO pg_temp.ran SELECT current_user; RETURN true; END $$;
          CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK (pg_temp.look(VALUE));`);
        await transaction`delete from public.user_roles where user_id = ${second}`;
        return [...(await transaction`select who from pg_temp.ran`)];
      });
      expect(ran).toEqual([]);
    } finally {
      await owner.unsafe("ALTER TABLE user_roles ENABLE TRIGGER USER");
      await owner.end({ timeout: 5 });
      await client.end({ timeout: 5 });
    }
  });

  test("also where only a 熊宝 account lets them in, and theirs is disabled", async () => {
    const { app } = await ways.okta();
    const answered = async () => {
      const second = await colleague("admin");
      await runAsTenant(second, () =>
        database.insert(xiongbaoAccountLinks).values({
          userId: second,
          accountId: randomUUID(),
          userName: "同事",
        }),
      );
      const who = person("typed");
      const userId = await app.signsUp(who.email);
      await app.directoryTries(sent(who));
      const claim = await claimOf(who);
      expect((await desk.decide(second, claim, "same")).status).toBe(200);
      // And enabled again before the directory asks.
      for (const disabled of [true, false])
        await database
          .update(xiongbaoAccountLinks)
          .set({ disabled })
          .where(eq(xiongbaoAccountLinks.userId, second));
      return { who, userId };
    };
    // One way in among others: they are still the administrator they were.
    const usual = await answered();
    expect((await app.directoryCreates(sent(usual.who))).userId).toBe(
      usual.userId,
    );

    await database
      .insert(enterpriseSettings)
      .values({ key: ACCOUNT_ONLY_SETTING, value: {} });
    try {
      const { who } = await answered();
      expect(await app.directoryTries(sent(who))).toMatchObject(refused);
      expect((await claimOf(who)).decision?.lapsed).toBe("decider");
    } finally {
      await database
        .delete(enterpriseSettings)
        .where(eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING));
    }
  });

  test("and nobody is asked about for ever", async () => {
    const { app } = await ways.okta();
    const forgotten = person("forgotten");
    const declined = person("declined");
    const inAMonth = office({ now: () => new Date(Date.now() + 31 * DAY) });
    for (const who of [forgotten, declined]) {
      await app.signsUp(who.email);
      await app.directoryTries(sent(who));
    }
    await settle(declined, "different");
    expect(await inAMonth.find(admin, forgotten)).toBeUndefined();
    // There as long as it holds, to be taken back.
    expect((await inAMonth.find(admin, declined))?.decision?.lapsed).toBeNull();
    expect(await desk.find(admin, forgotten)).toBeDefined();
  });

  test("two administrators at once do not both answer", async () => {
    const { app } = await ways.okta();
    const second = await colleague("admin");
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    const answers = await Promise.all([
      desk.decide(admin, claim, "same"),
      desk.decide(second, claim, "different"),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect([
      ...(await trailOf(who, "person.directory_confirmed")),
      ...(await trailOf(who, "person.directory_declined")),
    ]).toHaveLength(1);
  });
});

describe("whom the directory names in no way that can be kept", () => {
  test("are not on the list, and the trail says what to change", async () => {
    const { app } = await ways.okta();
    for (const externalId of [undefined, "an@address.test"]) {
      const who = person("nameless");
      await app.signsUp(who.email);
      const { status } = await app.directoryTries({
        email: who.email,
        ...(externalId ? { externalId } : {}),
      });
      expect(status).toBe(409);
      const { body } = await desk.request(admin, "GET");
      expect(
        body.claims.filter((claim) => claim.directory.email === who.email),
      ).toEqual([]);
      expect(
        (await eventsAt(who.email, "person.provision_refused"))[0],
      ).toContain("map externalId");
    }
  });
});

describe("who may answer", () => {
  test("only an administrator, as of now, sees or answers anything", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    const member = await colleague("user");
    for (const actor of [`${member} user`, `${member} admin`, ""]) {
      const expected = actor ? 403 : 401;
      expect((await desk.request(actor, "GET")).status).toBe(expected);
      expect((await desk.decide(actor, claim, "same")).status).toBe(expected);
      expect((await desk.takeBack(actor, claim)).status).toBe(expected);
    }
    expect((await claimOf(who)).decision).toBeNull();
  });

  test("the database shows the rows to nobody else, and takes no answer from them", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const { id } = await claimOf(who);
    const member = await colleague("user");
    // An administrator's own background work holds no capability, and is nobody here either. Nor is
    // whoever still holds it from when they were one: the database looks at the role as well.
    const frames = [
      ...[member, userId, admin].map(
        (tenant) => (work: () => Promise<void>) => runAsTenant(tenant, work),
      ),
      (work: () => Promise<void>) =>
        runAsTenant(member, () => withCapability(member, work)),
    ];
    for (const framed of frames)
      await framed(async () => {
        expect(await database.select().from(directoryClaims)).toEqual([]);
        expect(
          await database
            .update(directoryClaims)
            .set({ displayName: "changed" })
            .where(eq(directoryClaims.id, id))
            .returning(),
        ).toEqual([]);
        const written = database.insert(directoryClaims).values({
          connectionId: "directory",
          externalId: randomUUID(),
          userId,
          email: who.email,
          userName: who.email,
          displayName: "made up",
          active: true,
        });
        const refusal = await written.execute().then(
          () => "written",
          (error: Error) => String(error.cause),
        );
        expect(refusal).toContain("row-level security");
      });
    expect((await claimOf(who)).directory.displayName).toBe(who.email);
  });

  test("an answer says how it was checked", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    for (const rest of [
      {},
      { note: CHECKED.note },
      { basis: "same_address", note: CHECKED.note },
      { basis: CHECKED.basis, note: "  " },
      { basis: CHECKED.basis, note: "长".repeat(501) },
    ])
      expect((await desk.decide(admin, claim, "same", rest)).status).toBe(400);
    expect(
      (await desk.decide(admin, claim, "maybe" as "same", CHECKED)).status,
    ).toBe(400);
    for (const id of ["not-an-id", randomUUID()])
      expect(
        (await desk.decide(admin, { id, version: claim.version }, "same"))
          .status,
      ).toBe(404);
    expect((await claimOf(who)).decision).toBeNull();
  });

  test("nothing is there where there is no directory", async () => {
    const without = office({ configured: false });
    expect(await without.request(admin, "GET")).toEqual({
      status: 200,
      body: { claims: [], more: false } as never,
    });
    const claim = { id: randomUUID(), version: "" };
    expect((await without.decide(admin, claim, "same")).status).toBe(409);
  });
});

describe("the trail", () => {
  test("says who settled it, how, and what they compared, and who the takeover rests on", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    const userId = await app.signsUp(who.email);
    await app.directoryTries({ ...sent(who), title: "会计" });
    await settle(who, "different");
    await takeBack(who);
    await settle(who);
    await app.directoryCreates({ ...sent(who), title: "会计" });

    for (const type of [
      "person.directory_declined",
      "person.directory_confirmed",
    ] as const) {
      const rows = await trailOf(who, type);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor: admin,
        target: userId,
        tenant: admin,
        payload: {
          email: who.email,
          externalId: who.id,
          ...CHECKED,
          directory: { email: who.email, details: { title: "会计" } },
          account: { userId, providers: ["credential"], emailVerified: false },
        },
      });
      expect(rows[0]?.payload).not.toHaveProperty("own");
    }
    const [taken] = await database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "person.provisioned"),
          eq(auditEvents.targetId, userId),
        ),
      );
    expect(taken?.payload).toMatchObject({ via: "SCIM", confirmedBy: admin });
  });

  test("says it was whoever is signed in, not whom the request names", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const by = await colleague("admin");
    const answer = { ...CHECKED, by, actor: { id: by } };
    await desk.decide(admin, await claimOf(who), "same", answer);
    expect(await trailOf(who, "person.directory_confirmed")).toMatchObject([
      { actor: admin, tenant: admin },
    ]);
  });

  test("says when an administrator settled their own account", async () => {
    const { app } = await ways.okta();
    const who = person("own");
    const userId = await app.signsUp(who.email);
    await setRole(database, userId, "admin");
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    expect((await desk.decide(userId, claim, "same")).status).toBe(200);
    const [row] = await trailOf(who, "person.directory_confirmed");
    expect(row).toMatchObject({ actor: userId, payload: { own: true } });
  });

  test("and that nobody says of their own account that it is somebody else's", async () => {
    const { arrive } = await ways.okta();
    const who = person("own");
    const { userId } = await arrive(who);
    if (!userId) throw new Error("no account");
    await setRole(database, userId, "admin");
    await deployment({}).directoryTries(sent(who));
    const claim = await claimOf(who);
    // It would sign them out and leave them no way back in.
    expect(await desk.decide(userId, claim, "different")).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("另一位管理员") },
    });
    expect(await claimOf(who)).toEqual(claim);
    expect(await accountsOf(userId)).toHaveLength(1);
    expect(await sessionsOf(userId)).toHaveLength(1);
    expect(await trailOf(who, "person.directory_declined")).toEqual([]);
    expect((await desk.decide(admin, claim, "different")).status).toBe(200);
  });

  test("and an answer that cannot be written there is not given", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    const claim = await claimOf(who);
    await whileWritesFail("audit_events", async () => {
      expect((await desk.decide(admin, claim, "same")).status).toBe(500);
    });
    expect((await claimOf(who)).decision).toBeNull();
  });
});

describe("another directory connection", () => {
  test("has a list of its own", async () => {
    const { app } = await ways.okta();
    const who = person("typed");
    await app.signsUp(who.email);
    await app.directoryTries(sent(who));
    await settle(who);
    const other = createDirectoryClaims(database, "another");
    expect((await other.list()).claims).toEqual([]);
    const theirs = {
      externalId: who.id,
      email: who.email,
      userName: who.email,
      displayName: who.email,
      active: true,
      details: {},
    };
    expect(await other.ask(theirs, undefined)).toBe("unknown");
    const { adapter } = await app.auth.$context;
    expect(await other.settled(who.id, adapter)).toStrictEqual({
      notTheirs: [],
      theirs: undefined,
    });
  });
});
