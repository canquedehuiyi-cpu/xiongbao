import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  sessionsOf,
  TENANT,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * Somebody who had an account before the directory was connected, or left and came back. The directory
 * takes them over when their company sign-in shows they are its person, and then its word on them
 * counts: that is how they are stopped when they leave. By the address alone it takes over nobody.
 */
useDirectoryDeployments();

type Who = { email: string; id: string };
type App = ReturnType<typeof deployment>;

/** Each company sign-in: a deployment whose directory uses it, and somebody signing in there. */
const ways = {
  okta: async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    return {
      app,
      arrive: (who: Who) => app.social("okta", okta, claimsOf(who)),
    };
  },
  microsoft: async () => {
    const app = deployment({
      microsoft: TENANT,
      signInProvider: "microsoft",
    });
    return {
      app,
      arrive: (who: Who) =>
        app.social("microsoft", entra, {
          sub: `pairwise-${who.id}`,
          oid: who.id,
          tid: TENANT,
          email: who.email,
          name: "Regular",
        }),
    };
  },
  acme: async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    return { app, arrive: (who: Who) => app.sso("acme", acme, claimsOf(who)) };
  },
  entra: async () => {
    const app = deployment({ signInProvider: "entra" });
    await app.registers(entra, "entra");
    return {
      app,
      arrive: (who: Who) =>
        app.sso("entra", entra, {
          ...claimsOf(who),
          sub: `pairwise-${who.id}`,
          oid: who.id,
          tid: TENANT,
        }),
    };
  },
  saml: async () => {
    const app = deployment({ signInProvider: "acme-saml" });
    await app.registersSaml("acme-saml");
    return {
      app,
      arrive: (who: Who) =>
        app.samlSignIn("acme-saml", { nameId: who.id, email: who.email }),
    };
  },
} satisfies Record<
  string,
  () => Promise<{
    app: App;
    arrive: (
      who: Who,
    ) => Promise<{ userId: string | null; error: string | null }>;
  }>
>;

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
