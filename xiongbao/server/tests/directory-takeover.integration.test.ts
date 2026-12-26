import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createDirectoryTakeover } from "../src/auth/directory-takeover";
import { accounts, revokedAccess, ssoProviders, users } from "../src/db/schema";
import {
  accountsOf,
  acme,
  claimsOf,
  database,
  deployment,
  entra,
  eventsAt,
  github,
  globex,
  okta,
  person,
  refusalsAt,
  sessionsOf,
  TENANT,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { ways } from "./support/directory-ways";
import { test } from "./support/platform-frame";

/*
 * Somebody who had an account before the directory was connected, or left and came back. The directory
 * takes them over when their company sign-in shows they are its person, and then its word on them
 * counts: that is how they are stopped when they leave. By the address alone it takes over nobody.
 */
useDirectoryDeployments();

type Who = { email: string; id: string };
type App = ReturnType<typeof deployment>;

const signUp = async (app: App, email: string) => {
  const response = await app.auth.handler(
    new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        name: "Regular",
        email,
        password: "a-passphrase-long-enough",
      }),
    }),
  );
  return ((await response.json()) as { user: { id: string } }).user.id;
};

/** Refused, and nobody's account became the directory's to stop. */
async function expectNotTakenOver(
  app: App,
  who: Who,
  userId: string,
  externalId: string = who.id,
) {
  expect(await app.directoryTries({ email: who.email, externalId })).toEqual({
    status: 409,
    detail: "A Better Auth User already uses this email",
    scimId: "",
    userId: "",
  });
  expect((await usersAt(who.email)).map((row) => row.id)).toEqual([userId]);
}

describe("somebody who was here before the directory", () => {
  for (const [way, open] of Object.entries(ways))
    test(`is taken over by the id their company sign-in carries, and stopped when they leave, ${way}`, async () => {
      const { app, arrive } = await open();
      const who = person("regular");
      const before = await arrive(who);
      expect(before.error).toBeNull();

      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect(made.userId).toBe(before.userId ?? "");
      expect(await usersAt(who.email)).toHaveLength(1);
      expect(await accountsOf(made.userId)).toHaveLength(1);
      expect(await eventsAt(who.email, "person.provisioned")).toHaveLength(1);
      expect(await arrive(who)).toEqual(before);

      await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(made.userId)).toEqual([]);
      expect((await arrive(who)).userId).toBeNull();
    });

  test("keeps their address when the directory has another for them", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("regular");
    const before = await arrive(who);
    const theirs = `alias-${who.email}`;
    const made = await app.directoryCreates({
      email: theirs,
      externalId: who.id,
    });
    expect(made.userId).toBe(before.userId ?? "");
    expect(await usersAt(theirs)).toEqual([]);
    expect(await usersAt(who.email)).toHaveLength(1);
    await app.directorySetsActive(made.scimId, false);
    expect((await arrive(who)).userId).toBeNull();
  });

  test("keeps their address verified when the directory spells it another way", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("regular");
    const before = await arrive(who);
    const made = await app.directoryCreates({
      email: who.email.toUpperCase(),
      externalId: who.id,
    });
    expect(made.userId).toBe(before.userId ?? "");
    const [row] = await database
      .select({ email: users.email, verified: users.emailVerified })
      .from(users)
      .where(eq(users.id, made.userId));
    expect(row).toEqual({ email: who.email, verified: true });
    await app.directorySetsActive(made.scimId, false);
    expect((await arrive(who)).userId).toBeNull();
  });

  test("is not taken over by the address, whichever way they sign in", async () => {
    const { app } = await ways.acme();
    const typed = person("typed");
    await expectNotTakenOver(app, typed, await signUp(app, typed.email));
    const vouched = person("vouched");
    const { userId } = await app.social("github", github, claimsOf(vouched));
    await expectNotTakenOver(app, vouched, userId ?? "");
    // Said on the trail, and not again for every time the directory asks.
    await app.directoryTries({ email: typed.email, externalId: typed.id });
    expect(
      await eventsAt(typed.email, "person.provision_refused"),
    ).toHaveLength(1);
  });

  test("is taken over once they have signed in through the company, whatever they used before", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("vouched");
    const { userId } = await app.social("github", github, claimsOf(who));
    await expectNotTakenOver(app, who, userId ?? "");
    expect(await arrive(who)).toEqual({ userId, error: null });
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(made.userId).toBe(userId ?? "");
    await app.directorySetsActive(made.scimId, false);
    expect((await arrive(who)).userId).toBeNull();
    expect(
      (await app.social("github", github, claimsOf(who))).userId,
    ).toBeNull();
  });

  test("is on the trail as taken over only once the directory has them, and else as refused", async () => {
    const who = person("moved");
    const trail = async () => ({
      taken: (await eventsAt(who.email, "person.provisioned")).length,
      refused: await eventsAt(who.email, "person.provision_refused"),
    });
    const connected = (connectionId: string) =>
      deployment({ okta: true, signInProvider: "okta", connectionId });
    const first = connected("first");
    await first.social("okta", okta, claimsOf(who));
    await first.directoryCreates({ email: who.email, externalId: who.id });
    expect(await trail()).toEqual({ taken: 1, refused: [] });
    // Another connection cannot have them as well, however often it asks.
    const second = connected("second");
    for (let round = 0; round < 3; round++)
      expect(
        (
          await second.directoryTries({
            email: who.email,
            externalId: who.id,
          })
        ).status,
      ).toBe(409);
    const { taken, refused } = await trail();
    expect(taken).toBe(1);
    expect(refused).toEqual([
      expect.stringContaining("Another SCIM source already manages this User"),
    ]);
  });

  test("is on the trail once when the directory sends them several times at once", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("hurried");
    await arrive(who);
    const answers = await Promise.all(
      Array.from({ length: 3 }, () =>
        app.directoryTries({ email: who.email, externalId: who.id }),
      ),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect(await eventsAt(who.email, "person.provisioned")).toHaveLength(1);
    expect(await eventsAt(who.email, "person.provision_refused")).toEqual([]);
  });

  test("is not taken over with another id, or none, or an address for one", async () => {
    const { app, arrive } = await ways.acme();
    const who = person("regular");
    const { userId } = await arrive(who);
    await expectNotTakenOver(app, who, userId ?? "", randomUUID());
    expect((await app.directoryTries({ email: who.email })).status).toBe(409);
    const byAddress = person("by-address");
    const there = await arrive({ email: byAddress.email, id: byAddress.email });
    await expectNotTakenOver(
      app,
      byAddress,
      there.userId ?? "",
      byAddress.email,
    );
  });

  test("an Entra account is told apart by the token kept with it, not by its address", async () => {
    const { app, arrive } = await ways.entra();
    const who = person("regular");
    const { userId } = await arrive(who);
    await expectNotTakenOver(app, who, userId ?? "", randomUUID());
    // Its subject is the application's own name for them, which no directory sends.
    await expectNotTakenOver(app, who, userId ?? "", `pairwise-${who.id}`);
    await database
      .update(accounts)
      .set({ idToken: null })
      .where(eq(accounts.userId, userId ?? ""));
    await expectNotTakenOver(app, who, userId ?? "");
  });
});

describe("another company's people", () => {
  test("are not this directory's, whatever id their sign-in gave them", async () => {
    const { app } = await ways.acme();
    await app.registers(globex, "globex");
    const who = person("theirs");
    const { userId } = await app.sso("globex", globex, claimsOf(who));
    await expectNotTakenOver(app, who, userId ?? "");
    const made = await app.directoryCreates({
      email: person("ours").email,
      externalId: who.id,
    });
    expect(made.userId).not.toBe(userId ?? "");
  });

  test("do not stand in for this company's own when both use the same id", async () => {
    const { app, arrive } = await ways.acme();
    await app.registers(globex, "globex");
    const theirs = person("theirs");
    await app.sso("globex", globex, claimsOf(theirs));
    const ours = { ...person("ours"), id: theirs.id };
    const { userId } = await arrive(ours);
    const made = await app.directoryCreates({
      email: ours.email,
      externalId: ours.id,
    });
    expect(made.userId).toBe(userId ?? "");
  });

  test("stay theirs when the name of their sign-in is given to this company's", async () => {
    const before = deployment({ signInProvider: "company" });
    await before.registers(globex, "company");
    const who = person("theirs");
    const { userId } = await before.sso("company", globex, claimsOf(who));
    await database.delete(ssoProviders);
    await before.registers(acme, "company");
    await expectNotTakenOver(before, who, userId ?? "");
  });

  test("stay theirs when Okta or Microsoft was another company's before", async () => {
    for (const way of ["okta", "microsoft"] as const) {
      const { app, arrive } = await ways[way]();
      const who = person("theirs");
      const { userId } = await arrive(who);
      await database
        .update(accounts)
        .set({
          issuer:
            way === "okta"
              ? globex.issuer
              : entra.issuer.replace(TENANT, randomUUID()),
        })
        .where(eq(accounts.userId, userId ?? ""));
      await expectNotTakenOver(app, who, userId ?? "");
    }
  });

  test("stay theirs when their sign-in says it is this company's", async () => {
    const { app, arrive } = await ways.acme();
    const who = person("theirs");
    const { userId } = await arrive(who);
    await database
      .update(accounts)
      .set({ providerId: "globex" })
      .where(eq(accounts.userId, userId ?? ""));
    await expectNotTakenOver(app, who, userId ?? "");
  });

  test("and nobody is taken over while no sign-in is named as the directory's", async () => {
    const app = deployment({ okta: true });
    const who = person("regular");
    const { userId } = await app.social("okta", okta, claimsOf(who));
    await expectNotTakenOver(app, who, userId ?? "");
  });
});

describe("somebody who is out", () => {
  for (const elsewhere of [false, true])
    test(`stays out when an administrator removed them and the directory takes them over, ${elsewhere ? "under another address" : "under their address"}`, async () => {
      const { app, arrive } = await ways.okta();
      const who = person("removed");
      const { userId } = await arrive(who);
      await database
        .insert(revokedAccess)
        .values({ email: who.email, revokedBy: "an-administrator" });
      const made = await app.directoryCreates({
        email: elsewhere ? `alias-${who.email}` : who.email,
        externalId: who.id,
      });
      expect(made.userId).toBe(userId ?? "");
      expect((await arrive(who)).userId).toBeNull();
      expect(
        (
          await database
            .select({ by: revokedAccess.revokedBy })
            .from(revokedAccess)
            .where(eq(revokedAccess.email, who.email))
        )[0]?.by,
      ).toBe("an-administrator");
    });

  test("is stopped at once when the directory takes them over as inactive", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("leaving");
    const { userId } = await arrive(who);
    await app.directoryCreates({
      email: who.email,
      externalId: who.id,
      active: false,
    });
    expect(await sessionsOf(userId ?? "")).toEqual([]);
    expect((await arrive(who)).userId).toBeNull();
  });
});

describe("somebody who left and came back", () => {
  test("gets their account back under the id they had, or one their sign-in proves", async () => {
    const { app, arrive } = await ways.okta();
    for (const hereBefore of [false, true]) {
      const who = person("returning");
      const first = hereBefore ? await arrive(who) : null;
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      if (first) expect(made.userId).toBe(first.userId ?? "");
      expect((await arrive(who)).userId).toBe(made.userId);
      await app.directoryDeletes(made.scimId);
      expect((await arrive(who)).userId).toBeNull();
      const back = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect(back.userId).toBe(made.userId);
      expect(await arrive(who)).toEqual({ userId: made.userId, error: null });
    }
  });

  test("is not had twice when the directory gave them another id meanwhile", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("renumbered");
    const { userId } = await arrive(who);
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(made.userId).toBe(userId ?? "");
    await app.directorySends(made.scimId, {
      email: who.email,
      externalId: randomUUID(),
      active: true,
    });
    const elsewhere = `alias-${who.email}`;
    const again = await app.directoryTries({
      email: elsewhere,
      externalId: who.id,
    });
    expect(again.status).toBe(409);
    expect(await usersAt(elsewhere)).toEqual([]);
    expect(await eventsAt(elsewhere, "person.provision_refused")).toHaveLength(
      1,
    );
  });

  test("under a new id is not known to be the same person, and stays out", async () => {
    const { app, arrive } = await ways.okta();
    const who = person("returning");
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await arrive(who);
    await app.directoryDeletes(made.scimId);
    const again = { ...who, id: randomUUID() };
    await expectNotTakenOver(app, again, made.userId);
    expect((await arrive(again)).userId).toBeNull();
    expect(await sessionsOf(made.userId)).toEqual([]);
    const [row] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, made.userId));
    expect(row?.email).toBe(who.email);
  });
});

/*
 * The directory was connected before SCIM_SIGN_IN_PROVIDER was set. It recognised nobody then, and made a
 * second person of whoever had an account at another address.
 */
describe("somebody the directory has twice, from before its sign-in was named", () => {
  /**
   * Their own account, which their sign-in opens, and the directory's person with the same id. `sooner` is
   * what the directory says of them before its sign-in is named.
   */
  async function hadTwice(
    way: keyof typeof ways,
    who: Who,
    sooner?: (app: App, scimId: string) => Promise<unknown>,
  ) {
    const early = await ways[way](false);
    const own = await early.arrive(who);
    expect(own.error).toBeNull();
    const made = await early.app.directoryCreates({
      email: `alias-${who.email}`,
      userName: who.email,
      externalId: who.id,
    });
    expect(made.userId).not.toBe(own.userId ?? "");
    await sooner?.(early.app, made.scimId);
    await database.delete(ssoProviders);
    return { userId: own.userId ?? "", made, ...(await ways[way]()) };
  }
  const banAt = async (email: string) =>
    (
      await database
        .select({ by: revokedAccess.revokedBy })
        .from(revokedAccess)
        .where(eq(revokedAccess.email, email))
    )[0]?.by;

  /** An administrator restores the person at this address on the People page. */
  const restores = (email: string) =>
    database.delete(revokedAccess).where(eq(revokedAccess.email, email));
  /** And removes them there, this long from now by the database's clock. */
  const removes = (email: string, later = 0) =>
    database.insert(revokedAccess).values({
      email,
      revokedBy: "an-administrator",
      revokedAt: new Date(Date.now() + later),
    });
  /** What stopped them was said of the other one the directory has of them. */
  const withAnother = "scim:directory:with-another";
  const everyWay = ["okta", "microsoft", "acme", "entra", "saml"] as const;

  for (const way of everyWay)
    test(`is put out of their own account too when they leave, and gets back in, ${way}`, async () => {
      const who = person("twice");
      const { app, arrive, userId, made } = await hadTwice(way, who);
      expect(await sessionsOf(userId)).toHaveLength(1);

      await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(userId)).toEqual([]);
      expect(await banAt(who.email)).toBe(withAnother);
      expect((await arrive(who)).userId).toBeNull();

      await app.directorySetsActive(made.scimId, true);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

  for (const way of everyWay)
    test(`and when the directory deletes them without a word before, until both are restored, ${way}`, async () => {
      const who = person("twice");
      const { app, arrive, userId, made } = await hadTwice(way, who);
      const bystander = await arrive(person("bystander"));
      await app.directoryDeletes(made.scimId);
      expect(await sessionsOf(userId)).toEqual([]);
      expect(await sessionsOf(bystander.userId ?? "")).toHaveLength(1);
      expect(await banAt(who.email)).toBe(withAnother);
      expect((await arrive(who)).userId).toBeNull();

      // Restoring one of the two leaves them removed: the directory's word was about both.
      await restores(who.email);
      expect(await arrive(who)).toEqual({
        userId: null,
        error: "directory_person_inactive",
      });
      await restores(`alias-${who.email}`);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

  for (const way of everyWay)
    test(`does not get in when it deleted them before its sign-in was named, until they are restored, ${way}`, async () => {
      const who = person("twice");
      const { arrive, userId } = await hadTwice(way, who, (app, scimId) =>
        app.directoryDeletes(scimId),
      );
      // Its own word counts however far ahead the clock is that the database wrote it down by.
      await database
        .update(revokedAccess)
        .set({ revokedAt: new Date(Date.now() + 3_600_000) })
        .where(eq(revokedAccess.email, `alias-${who.email}`));
      expect(await arrive(who)).toEqual({
        userId: null,
        error: "directory_person_inactive",
      });
      expect(JSON.stringify(await refusalsAt(who.email))).toContain(
        `alias-${who.email}`,
      );
      await restores(`alias-${who.email}`);
      expect(await arrive(who)).toEqual({ userId, error: null });

      // The one nobody uses, removed here later on, is that one and no more.
      await removes(`alias-${who.email}`, 3_600_000);
      expect(await arrive(who)).toEqual({ userId, error: null });
    });

  test("nor when an administrator had removed the one the directory then deleted", async () => {
    const who = person("twice");
    const { arrive, userId } = await hadTwice(
      "okta",
      who,
      async (app, scimId) => {
        // The database's clock may be ahead of the server's, which the deletion is told by.
        await removes(`alias-${who.email}`, 2_000);
        await app.directoryDeletes(scimId);
      },
    );
    expect(await arrive(who)).toEqual({
      userId: null,
      error: "directory_person_inactive",
    });
    await restores(`alias-${who.email}`);
    expect(await arrive(who)).toEqual({ userId, error: null });
  });

  test("when it deletes them in a company with more people than are read at a time", async () => {
    const who = person("twice");
    const { app, userId, made } = await hadTwice("entra", who);
    // Read in the order of their ids: theirs is the first after all of these.
    await database
      .update(accounts)
      .set({ id: "000001" })
      .where(eq(accounts.userId, userId));
    const colleague = (n: number) => `000000-${String(n).padStart(4, "0")}`;
    const many = Array.from({ length: 500 }, (_, n) => colleague(n));
    await database
      .insert(users)
      .values(
        many.map((id) => ({ id, name: "Colleague", email: `${id}@acme.test` })),
      );
    await database.insert(accounts).values(
      many.map((id, n) => ({
        id,
        userId: id,
        accountId: id,
        providerId: "entra",
        issuer: entra.issuer,
        idToken: n === 0 ? "not a token" : null,
      })),
    );
    try {
      await app.directoryDeletes(made.scimId);
      expect(await banAt(who.email)).toBe(withAnother);
      expect(await sessionsOf(userId)).toEqual([]);

      // Also when somebody who was read already is gone by the time the next ones are.
      const { adapter } = await app.auth.$context;
      const { alsoTheirs } = createDirectoryTakeover({
        connectionId: "directory",
        signInProvider: "entra",
        environment: {},
        auditStore: undefined,
      });
      let pages = 0;
      const others = await alsoTheirs(
        { userId: made.userId, active: false },
        {
          ...adapter,
          findMany: async <T>(
            query: Parameters<typeof adapter.findMany>[0],
          ) => {
            const rows = await adapter.findMany<T>(query);
            if (rows.length === 500 && pages++ === 0)
              await database.delete(users).where(eq(users.id, colleague(0)));
            return rows;
          },
        },
      );
      expect(pages).toBe(1);
      expect(others).toEqual([userId]);
    } finally {
      await database.delete(users).where(inArray(users.id, [...many, userId]));
    }
  });

  for (const gone of ["deactivated", "deleted"] as const)
    test(`also when the company's Entra application was replaced, and opens the directory's one since, ${gone}`, async () => {
      const who = person("twice");
      const { app, userId, made } = await hadTwice("entra", who);
      // Entra names them otherwise in every application, so the new one finds no account of theirs.
      const since = await app.sso("entra", entra, {
        ...claimsOf(who),
        sub: `another-pairwise-${who.id}`,
        oid: who.id,
        tid: TENANT,
      });
      expect(since).toEqual({ userId: made.userId, error: null });
      // Whichever of the two is read first.
      await database
        .update(accounts)
        .set({ id: "0" })
        .where(eq(accounts.userId, made.userId));
      if (gone === "deleted") await app.directoryDeletes(made.scimId);
      else await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(userId)).toEqual([]);
      expect(await banAt(who.email)).toBe(withAnother);
      await database.delete(accounts).where(eq(accounts.id, "0"));
    });

  /**
   * They came back under a new id, and their one account is opened by both. The directory made a second
   * person of them for either id. `old` and `now` are who signs in, `left` and `here` its entries.
   */
  async function hadThrice(way: "okta" | "microsoft") {
    const old = { ...person("back"), verified: true };
    const now = { ...old, id: randomUUID() };
    const early = await ways[way](false);
    const { userId } = await early.arrive(old);
    expect(await early.arrive(now)).toEqual({ userId, error: null });
    const entry = (name: string, externalId: string) =>
      early.app.directoryCreates({ email: `${name}-${old.email}`, externalId });
    const left = await entry("left", old.id);
    const here = await entry("here", now.id);
    return {
      userId: userId ?? "",
      old,
      now,
      left,
      here,
      ...(await ways[way]()),
    };
  }

  for (const way of ["okta", "microsoft"] as const)
    for (const gone of ["deactivated", "deleted"] as const)
      test(`an id they no longer use stops only itself when it is ${gone}, ${way}`, async () => {
        const { app, arrive, userId, old, now, left, here } =
          await hadThrice(way);
        if (gone === "deleted") await app.directoryDeletes(left.scimId);
        else await app.directorySetsActive(left.scimId, false);
        expect(await sessionsOf(userId)).toHaveLength(2);
        expect(await banAt(old.email)).toBeUndefined();
        expect((await arrive(old)).error).toBe("directory_person_inactive");
        expect(await arrive(now)).toEqual({ userId, error: null });

        // The one they use does stop them, and lets them back in.
        await app.directorySetsActive(here.scimId, false);
        expect(await sessionsOf(userId)).toEqual([]);
        expect(await banAt(old.email)).toBe(withAnother);
        await app.directorySetsActive(here.scimId, true);
        expect(await arrive(now)).toEqual({ userId, error: null });
        expect((await arrive(old)).error).toBe("directory_person_inactive");
      });

  for (const already of [false, true])
    test(`an account the directory deleted is not let back in by another entry of theirs${already ? ", nor when that one had stopped it already" : ""}`, async () => {
      const { app, arrive, userId, old, now, left, here } =
        await hadThrice("okta");
      // Their own account becomes the directory's under a third id, and is deleted under that one.
      await app.directoryDeletes(left.scimId);
      const third = { ...old, id: randomUUID() };
      await database.insert(accounts).values({
        id: randomUUID(),
        userId,
        accountId: third.id,
        providerId: "okta",
        issuer: okta.issuer,
      });
      if (already) await app.directorySetsActive(here.scimId, false);
      const own = await app.directoryCreates({
        email: old.email,
        externalId: third.id,
        active: !already,
      });
      expect(own.userId).toBe(userId);
      await app.directoryDeletes(own.scimId);
      expect(await banAt(old.email)).toBe("scim:directory");

      await app.directorySends(here.scimId, {
        email: `renamed-${old.email}`,
        externalId: now.id,
        active: true,
      });
      expect(await banAt(old.email)).toBe("scim:directory");
      expect((await arrive(third)).userId).toBeNull();
      expect((await arrive(now)).userId).toBeNull();
      await restores(old.email);
      expect(await arrive(now)).toEqual({ userId, error: null });

      // Restored, it is stopped and let back in by the id they use like any other.
      await app.directorySetsActive(here.scimId, false);
      expect((await arrive(now)).userId).toBeNull();
      await app.directorySetsActive(here.scimId, true);
      expect(await arrive(now)).toEqual({ userId, error: null });
    });

  test("both their ids are told apart when the directory changes them at the same moment", async () => {
    const { app, arrive, userId, old, now, left, here } =
      await hadThrice("okta");
    for (let round = 0; round < 10; round++) {
      expect((await arrive(now)).userId).toBe(userId);
      await Promise.all([
        app.directorySetsActive(left.scimId, false),
        app.directorySetsActive(here.scimId, false),
      ]);
      expect(await banAt(old.email)).toBe(withAnother);
      expect(await sessionsOf(userId)).toEqual([]);

      await app.directorySetsActive(left.scimId, true);
      await Promise.all([
        app.directorySetsActive(left.scimId, false),
        app.directorySetsActive(here.scimId, true),
      ]);
      expect(await banAt(old.email)).toBeUndefined();
      await app.directorySetsActive(left.scimId, true);
    }
  });

  test("nor is their account let back in by one while the directory takes it over as inactive", async () => {
    for (let round = 0; round < 10; round++) {
      const { app, arrive, userId, old, now, left, here } =
        await hadThrice("okta");
      await app.directorySends(left.scimId, {
        email: `left-${old.email}`,
        externalId: randomUUID(),
        active: true,
      });
      await app.directorySetsActive(here.scimId, false);
      expect(await banAt(old.email)).toBe(withAnother);
      const [own] = await Promise.all([
        app.directoryCreates({
          email: old.email,
          externalId: old.id,
          active: false,
        }),
        Bun.sleep(round).then(() => app.directorySetsActive(here.scimId, true)),
      ]);
      expect(own.userId).toBe(userId);
      expect(await banAt(old.email)).toBeTruthy();
      expect((await arrive(now)).userId).toBeNull();
    }
  });

  test("two people whose ids the directory has mixed up are both stopped at the same moment", async () => {
    const app = deployment({ signInProvider: "okta", okta: true });
    const has = async (who: Who) => {
      const { userId } = await app.social("okta", okta, claimsOf(who));
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect(made.userId).toBe(userId ?? "");
      return { ...who, ...made };
    };
    const both = [await has(person("one")), await has(person("two"))] as const;
    const [one, two] = both;
    // By way of an id nobody has: no two entries may carry the same one.
    for (const [{ scimId, email }, externalId] of [
      [one, randomUUID()],
      [two, one.id],
      [one, two.id],
    ] as const)
      await app.directorySends(scimId, { email, externalId, active: true });
    for (let round = 0; round < 5; round++) {
      await Promise.all(
        both.map((one) => app.directorySetsActive(one.scimId, false)),
      );
      for (const one of both) {
        expect(await banAt(one.email)).toBe("scim:directory");
        expect(await sessionsOf(one.userId)).toEqual([]);
      }
      for (const one of both) await app.directorySetsActive(one.scimId, true);
    }
  });

  test("whom the directory means is stopped even when that sign-in is set up wrongly", async () => {
    const { app } = await ways.saml();
    const who = person("leaving");
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await database.update(ssoProviders).set({ samlConfig: "{" });
    await app.directorySetsActive(made.scimId, false);
    expect(await banAt(who.email)).toBe("scim:directory");
  });

  test("an administrator's removal of their own account is not lifted with it", async () => {
    const who = person("twice");
    const { app, arrive, made } = await hadTwice("okta", who);
    await database
      .insert(revokedAccess)
      .values({ email: who.email, revokedBy: "an-administrator" });
    await app.directorySetsActive(made.scimId, false);
    await app.directorySetsActive(made.scimId, true);
    expect(await banAt(who.email)).toBe("an-administrator");
    expect((await arrive(who)).userId).toBeNull();
  });

  test("nobody else is: not another company's person with that id, nor whom an address names, nor whom the directory has under another", async () => {
    const { app, arrive } = await ways.acme();
    await app.registers(globex, "globex");
    const id = randomUUID();
    const theirs = await app.sso(
      "globex",
      globex,
      claimsOf({ email: person("theirs").email, id }),
    );
    const byAddress = person("by-address");
    const named = await arrive({ ...byAddress, id: byAddress.email });
    // Signs in with one id, and the directory has moved them to another since.
    const moved = person("moved");
    const own = await arrive(moved);
    const entry = await app.directoryCreates({
      email: moved.email,
      externalId: moved.id,
    });
    expect(entry.userId).toBe(own.userId ?? "");
    await app.directorySends(entry.scimId, {
      email: moved.email,
      externalId: randomUUID(),
      active: true,
    });
    for (const [externalId, userId] of [
      [id, theirs.userId],
      [byAddress.email, named.userId],
      [moved.id, own.userId],
    ] as const) {
      const unnamed = deployment();
      const made = await unnamed.directoryCreates({
        email: person("ours").email,
        externalId,
      });
      await app.directorySetsActive(made.scimId, false);
      expect(await sessionsOf(userId ?? "")).toHaveLength(1);
    }
    expect(await banAt(moved.email)).toBeUndefined();
  });
});
