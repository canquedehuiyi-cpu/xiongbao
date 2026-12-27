import { describe, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  DIRECTORY_INACTIVE_MESSAGE,
  DIRECTORY_UNMATCHED_MESSAGE,
} from "../src/auth/directory-sign-in";
import { accounts, revokedAccess, ssoProviders, users } from "../src/db/schema";
import {
  accountsOf,
  acme,
  BASE,
  claimsOf,
  database,
  deployment,
  entra,
  expectNobodyJoined,
  github,
  globex,
  OTHER_TENANT,
  okta,
  person,
  refusalsAt,
  SIGN_IN_PAGE,
  sessionsOf,
  TENANT,
  useDirectoryDeployments,
  usersAt,
  whileWritesFail,
} from "./support/directory-deployment";
import { renumbers } from "./support/directory-office";
import { test } from "./support/platform-frame";

/*
 * Somebody the company's directory created signs in for the first time, through the company's own
 * sign-in, and gets the account the directory made. Nobody else does, whatever address they bring.
 */
useDirectoryDeployments();

describe("a company sign-in an administrator registered", () => {
  test("lets somebody nobody has seen in, with and without a directory", async () => {
    for (const scim of [false, true]) {
      const app = deployment({ scim, signInProvider: "acme" });
      await app.registers(acme, "acme");
      const who = person("anybody");
      const first = await app.sso("acme", acme, claimsOf(who));
      expect(first.error).toBeNull();
      expect(first.userId).not.toBeNull();
      expect(await app.sso("acme", acme, claimsOf(who))).toEqual(first);
      await database.delete(ssoProviders);
    }
  });

  test("lets in by SAML", async () => {
    const app = deployment({ signInProvider: "acme-saml" });
    await app.registersSaml("acme-saml");
    const who = person("anybody");
    const first = await app.samlSignIn("acme-saml", {
      nameId: who.id,
      email: who.email,
    });
    expect(first.error).toBeNull();
    expect(first.userId).not.toBeNull();
  });
});

describe("somebody the directory created", () => {
  test("signs in as the person the directory made, with the groups it gave them", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryGroups(`finance-${who.id}`, [made.scimId]);

    const arrived = await app.sso("acme", acme, claimsOf(who));

    expect(arrived).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "acme", issuer: acme.issuer, accountId: who.id },
    ]);
    const [row, ...others] = await usersAt(who.email);
    expect(others).toEqual([]);
    expect(row?.groups).toEqual([`finance-${who.id}`]);
    // The directory's name for them stays: a sign-in is not a profile update.
    expect(row?.name).not.toBe("Newcomer");
    // And the next time, by the account now on file.
    expect(await app.sso("acme", acme, claimsOf(who))).toEqual(arrived);
  });

  test("signs in by SAML when the NameID is the directory's id", async () => {
    const app = deployment({ signInProvider: "acme-saml" });
    await app.registersSaml("acme-saml");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(
      await app.samlSignIn("acme-saml", { nameId: who.id, email: who.email }),
    ).toEqual({ userId: made.userId, error: null });
  });

  test("signs in with a registered Entra by its object id, which is not the token's subject", async () => {
    const app = deployment({ signInProvider: "entra" });
    await app.registers(entra, "entra");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const subject = `pairwise-${who.id}`;
    expect(
      await app.sso("entra", entra, {
        ...claimsOf(who),
        sub: subject,
        oid: who.id,
        tid: TENANT,
      }),
    ).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "entra", issuer: entra.issuer, accountId: subject },
    ]);
  });

  test("an `oid` from anybody but Entra is not the directory's id", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: randomUUID(),
      oid: who.id,
      tid: TENANT,
    });
    expect(arrived.userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });

  test("signs in with Okta set in the environment", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.social("okta", okta, claimsOf(who));
    expect(arrived).toEqual({ userId: made.userId, error: null });
    expect(await accountsOf(made.userId)).toEqual([
      { providerId: "okta", issuer: okta.issuer, accountId: who.id },
    ]);
    expect(await app.social("okta", okta, claimsOf(who))).toEqual(arrived);
  });

  test("signs in with an Okta whose ID token says no more than who they are", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(
      await app.social("okta", okta, claimsOf(who), { sub: who.id }),
    ).toEqual({ userId: made.userId, error: null });
  });

  test("signs in with Microsoft limited to the company's own tenant", async () => {
    const app = deployment({ microsoft: TENANT, signInProvider: "microsoft" });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const claims = {
      sub: `pairwise-${who.id}`,
      oid: who.id,
      tid: TENANT,
      name: "Newcomer",
      preferred_username: who.email,
    };
    expect(await app.social("microsoft", entra, claims)).toEqual({
      userId: made.userId,
      error: null,
    });
  });

  test("is not let in by Microsoft open to every tenant", async () => {
    const app = deployment({
      microsoft: "common",
      signInProvider: "microsoft",
    });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.social("microsoft", entra, {
      sub: `pairwise-${who.id}`,
      oid: who.id,
      tid: OTHER_TENANT,
      email: who.email,
      email_verified: true,
      name: "Newcomer",
    });
    expect(arrived).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    await expectNobodyJoined(made.userId, who.email);
  });
});

describe("the same address is not the same person", () => {
  test("another id at the company's sign-in is refused, and says why on the trail", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: randomUUID(),
    });
    expect(arrived).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    await expectNobodyJoined(made.userId, who.email);
    expect(await refusalsAt(who.email)).toHaveLength(1);
  });

  test("an address is not an id, even where the directory and the sign-in both send it as one", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.email,
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      sub: who.email,
    });
    expect(arrived.error).toBe("directory_person_not_matched");
    await expectNobodyJoined(made.userId, who.email);
  });

  test("the directory's user name is theirs too, so no second person is made of it", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const userName = `upn-${who.id}@acme.test`;
    await app.directoryCreates({
      email: who.email,
      userName,
      externalId: "a-nickname",
    });
    const arrived = await app.sso("acme", acme, {
      ...claimsOf(who),
      email: userName.toUpperCase(),
    });
    expect(arrived.error).toBe("directory_person_not_matched");
    expect(await usersAt(userName)).toEqual([]);
  });

  test("GitHub vouching for the address does not let anybody in as them, before or after", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect(
      (await app.social("github", github, claimsOf(who))).userId,
    ).toBeNull();
    await expectNobodyJoined(made.userId, who.email);

    // Okta says the address is verified, and from then on the row says so too.
    expect((await app.social("okta", okta, claimsOf(who))).userId).toBe(
      made.userId,
    );
    expect((await usersAt(who.email))[0]?.emailVerified).toBe(true);
    const arrived = await app.social("github", github, claimsOf(who));
    expect(arrived).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect(await accountsOf(made.userId)).toHaveLength(1);
  });

  test("another Okta account given the same address later is not them", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.social("okta", okta, claimsOf(who));
    const arrived = await app.social("okta", okta, {
      ...claimsOf(who),
      sub: randomUUID(),
    });
    expect(arrived.userId).toBeNull();
    expect(await accountsOf(made.userId)).toHaveLength(1);
  });

  test("somebody else's Okta access token does not open their account, new here or not", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const newcomer = person();
    const made = await app.directoryCreates({
      email: newcomer.email,
      externalId: newcomer.id,
    });
    const regular = person("regular");
    const theirs = await app.social("okta", okta, claimsOf(regular));
    for (const victim of [newcomer, regular]) {
      const arrived = await app.withTokens("okta", {
        token: await okta.idToken({ sub: randomUUID() }, "client"),
        accessToken: okta.accessToken(claimsOf(victim)),
      });
      expect(arrived).toEqual({ userId: null, error: "http 401" });
    }
    await expectNobodyJoined(made.userId, newcomer.email);
    expect(await sessionsOf(theirs.userId ?? "")).toHaveLength(1);
  });

  test("a registered provider is believed by its signed token, not by what it says beside it", async () => {
    const app = deployment({ signInProvider: "entra" });
    await app.registers(entra, "entra");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const said = { ...claimsOf(who), sub: "pairwise", oid: who.id };
    const arrived = await app.sso("entra", entra, said, {
      ...said,
      oid: randomUUID(),
    });
    expect(arrived.error).toBe("directory_person_not_matched");
    await expectNobodyJoined(made.userId, who.email);
  });

  test("somebody who registered the address with a password first keeps their account, and only theirs", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const squatter = (await (
      await app.auth.handler(
        new Request(`${BASE}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: BASE },
          body: JSON.stringify({
            name: "Squatter",
            email: who.email,
            password: "a-passphrase-long-enough",
          }),
        }),
      )
    ).json()) as { user: { id: string } };
    const arrived = await app.sso("acme", acme, claimsOf(who));
    expect(arrived.userId).toBeNull();
    expect(
      (await accountsOf(squatter.user.id)).map((row) => row.providerId),
    ).toEqual(["credential"]);
  });
});

describe("which sign-in is the directory's", () => {
  test("the only sign-in here is not taken for the directory's until it is named", async () => {
    // Another company's: the first to be registered, or the one left when the directory's is removed.
    const app = deployment();
    await app.registers(globex, "globex");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const elsewhere = person("elsewhere").email;
    for (const email of [who.email, elsewhere])
      expect(
        await app.sso("globex", globex, { ...claimsOf(who), email }),
      ).toEqual({ userId: null, error: "directory_person_not_matched" });
    await expectNobodyJoined(made.userId, who.email);
    expect((await refusalsAt(elsewhere)).join()).toContain(
      "SCIM_SIGN_IN_PROVIDER",
    );
  });

  test("with two companies' sign-ins and none named, nobody new is joined", async () => {
    const app = deployment();
    await app.registers(acme, "acme");
    await app.registers(globex, "globex");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    for (const [providerId, idp] of [
      ["acme", acme],
      ["globex", globex],
    ] as const) {
      const arrived = await app.sso(providerId, idp, claimsOf(who));
      expect(arrived).toEqual({
        userId: null,
        error: "directory_person_not_matched",
      });
    }
    await expectNobodyJoined(made.userId, who.email);
    expect((await refusalsAt(who.email)).join()).toContain(
      "SCIM_SIGN_IN_PROVIDER",
    );
  });

  test("the other company's sign-in cannot say it is somebody in this directory", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    await app.registers(globex, "globex");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });

    // The same id and the same address, signed by a provider whose word is not this directory's.
    expect(await app.sso("globex", globex, claimsOf(who))).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    await expectNobodyJoined(made.userId, who.email);
    // With an address of its own it is somebody else, and gets an account of their own.
    const elsewhere = person("elsewhere");
    const other = await app.sso("globex", globex, {
      ...claimsOf(elsewhere),
      sub: who.id,
    });
    expect(other.error).toBeNull();
    expect(other.userId).not.toBe(made.userId);

    expect(await app.sso("acme", acme, claimsOf(who))).toEqual({
      userId: made.userId,
      error: null,
    });
  });

  test("naming one settles it between Okta in the environment and a registered provider", async () => {
    for (const named of ["acme", "okta"] as const) {
      const app = deployment({ okta: true, signInProvider: named });
      await app.registers(acme, "acme");
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      const arrive = {
        acme: () => app.sso("acme", acme, claimsOf(who)),
        okta: () => app.social("okta", okta, claimsOf(who)),
      };
      const other = named === "acme" ? "okta" : "acme";
      expect((await arrive[other]()).userId).toBeNull();
      await expectNobodyJoined(made.userId, who.email);
      expect(await arrive[named]()).toEqual({
        userId: made.userId,
        error: null,
      });
      await database.delete(ssoProviders);
    }
  });

  test("a name that is no company sign-in here joins nobody", async () => {
    const app = deployment({ signInProvider: "misspelt" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });

  test("two people the directory made each get their own account and groups", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const one = person("one");
    const two = person("two");
    const madeOne = await app.directoryCreates({
      email: one.email,
      externalId: one.id,
    });
    const madeTwo = await app.directoryCreates({
      email: two.email,
      externalId: two.id,
    });
    await app.directoryGroups(`only-one-${one.id}`, [madeOne.scimId]);
    expect((await app.sso("acme", acme, claimsOf(two))).userId).toBe(
      madeTwo.userId,
    );
    expect((await app.sso("acme", acme, claimsOf(one))).userId).toBe(
      madeOne.userId,
    );
    expect((await usersAt(two.email))[0]?.groups ?? []).toEqual([]);
  });

  test("somebody who already signs in keeps doing so after the provider is registered again", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person("regular");
    const first = await app.sso("acme", acme, claimsOf(who));
    await database.delete(ssoProviders);
    await app.registers(acme, "acme-again");
    expect(await app.sso("acme-again", acme, claimsOf(who))).toEqual(first);
    expect(await accountsOf(first.userId ?? "")).toEqual([
      { providerId: "acme-again", issuer: acme.issuer, accountId: who.id },
    ]);
  });
});

/*
 * With the company's sign-in set in the environment. Better Auth turns away anybody whose address has an
 * account that is not theirs before it asks anything here, and its reason sends them to a sign-in they
 * never had.
 */
describe("why a first sign-in was refused", () => {
  const microsoftClaims = (who: { email: string; id: string }) => ({
    sub: `pairwise-${who.id}`,
    oid: who.id,
    tid: TENANT,
    email: who.email,
    name: "Newcomer",
  });

  for (const via of ["okta", "microsoft"] as const)
    test(`is the directory's own, ${via}`, async () => {
      const app = deployment({
        ...(via === "okta" ? { okta: true } : { microsoft: TENANT }),
        signInProvider: via,
      });
      const arrive = (who: { email: string; id: string }) =>
        via === "okta"
          ? app.social("okta", okta, claimsOf(who))
          : app.social("microsoft", entra, microsoftClaims(who));
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect((await arrive({ ...who, id: randomUUID() })).userId).toBeNull();
      expect(app.told()).toEqual({
        page: SIGN_IN_PAGE,
        code: "directory_person_not_matched",
        message: DIRECTORY_UNMATCHED_MESSAGE,
      });
      for (const stop of ["directorySetsActive", "directoryDeletes"] as const) {
        await app[stop](made.scimId, false);
        expect((await arrive(who)).userId).toBeNull();
        expect(app.told()).toEqual({
          page: SIGN_IN_PAGE,
          code: "directory_person_inactive",
          message: DIRECTORY_INACTIVE_MESSAGE,
        });
      }
      await expectNobodyJoined(made.userId, who.email);
    });

  test("reaches an app that brings its own tokens", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const who = person();
    await app.directoryCreates({
      email: who.email,
      externalId: who.id,
      active: false,
    });
    const arrived = await app.withTokens("okta", {
      token: await okta.idToken(claimsOf(who), "client"),
      accessToken: okta.accessToken(claimsOf(who)),
    });
    expect(arrived).toEqual({ userId: null, error: "http 401" });
    expect(app.told()).toEqual({
      page: "",
      code: "directory_person_inactive",
      message: DIRECTORY_INACTIVE_MESSAGE,
    });
  });

  test("stays Better Auth's where the directory has no say", async () => {
    const app = deployment({ okta: true, signInProvider: "okta" });
    const typed = person("typed");
    await app.auth.api.signUpEmail({
      body: {
        name: "Typed",
        email: typed.email,
        password: "a-passphrase-long-enough",
      },
    });
    expect((await app.social("okta", okta, claimsOf(typed))).error).toBe(
      "account_not_linked",
    );
  });
});

describe("somebody the directory has stopped", () => {
  /** An administrator restores them on the People page. */
  const letBackIn = (email: string) =>
    database.delete(revokedAccess).where(eq(revokedAccess.email, email));

  test("is refused while inactive, by any address, and gets in once active", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
      active: false,
    });
    const elsewhere = person("elsewhere").email;
    for (const email of [who.email, elsewhere]) {
      expect(await app.sso("acme", acme, { ...claimsOf(who), email })).toEqual({
        userId: null,
        error: "directory_person_inactive",
      });
    }
    await expectNobodyJoined(made.userId, who.email);
    expect(await usersAt(elsewhere)).toEqual([]);

    await app.directorySetsActive(made.scimId, true);
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBe(
      made.userId,
    );
  });

  test("is refused after being deleted there, and is not made anew at another address", async () => {
    for (const via of ["acme", "okta"] as const) {
      const app = deployment({ okta: via === "okta", signInProvider: via });
      if (via === "acme") await app.registers(acme, "acme");
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      await app.directoryDeletes(made.scimId);
      const elsewhere = person("elsewhere").email;
      for (const email of [who.email, elsewhere]) {
        const claims = { ...claimsOf(who), email };
        const arrived =
          via === "acme"
            ? await app.sso("acme", acme, claims)
            : await app.social("okta", okta, claims);
        expect(arrived.userId).toBeNull();
      }
      await expectNobodyJoined(made.userId, who.email);
      expect(await usersAt(elsewhere)).toEqual([]);
      await database.delete(ssoProviders);
    }
  });

  test("stays out once they have signed in and the directory deactivates them", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBe(
      made.userId,
    );
    await app.directorySetsActive(made.scimId, false);
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    expect(await sessionsOf(made.userId)).toEqual([]);
  });

  test("gets in for the first time once an administrator has let them back in", async () => {
    for (const via of ways) {
      const { app, arrive } = await open(via);
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      await app.directoryDeletes(made.scimId);
      expect(await arrive(claimsOf(who))).toEqual(refused);
      await letBackIn(who.email);
      // Still by the id alone, from the directory's own sign-in.
      expect(
        (await arrive({ ...claimsOf(who), sub: randomUUID() })).error,
      ).toBe("directory_person_not_matched");
      expect(
        (await app.social("github", github, claimsOf(who))).userId,
      ).toBeNull();
      await expectNobodyJoined(made.userId, who.email);
      expect(await arrive(claimsOf(who))).toEqual({
        userId: made.userId,
        error: null,
      });
      await database.delete(ssoProviders);
    }
  });

  test("is refused after being deleted there, however their address is spelled here", async () => {
    // Better Auth writes addresses in lower case, and rows from before it may not be.
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryDeletes(made.scimId);
    await database
      .update(users)
      .set({ email: who.email.toUpperCase() })
      .where(eq(users.id, made.userId));
    expect(await arrive(claimsOf(who))).toEqual(refused);
    expect(await accountsOf(made.userId)).toEqual([]);
  });

  test("does not hang the server when somebody deleted arrives many times at once", async () => {
    // More than there are connections: none may ask for a second one while it holds the first.
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryDeletes(made.scimId);
    const arrivals = await Promise.race([
      Promise.all(Array.from({ length: 12 }, () => arrive(claimsOf(who)))),
      Bun.sleep(8_000).then(() => "hung"),
    ]);
    expect(arrivals).toEqual(Array(12).fill(refused));
  });

  for (const [how, password] of [
    ["let in", false],
    ["refused for a password nobody has verified", true],
  ] as const)
    test(`nor when more people than there are connections arrive at once and are ${how}`, async () => {
      const { app, arrive } = await open("okta");
      const people: { who: ReturnType<typeof person>; userId: string }[] = [];
      for (let i = 0; i < 12; i += 1) {
        const who = person();
        const { userId } = await app.directoryCreates({
          email: who.email,
          externalId: who.id,
        });
        people.push({ who, userId });
      }
      if (password)
        for (const { userId } of people) {
          await database
            .update(users)
            .set({ emailVerified: false })
            .where(eq(users.id, userId));
          await database.insert(accounts).values({
            id: randomUUID(),
            userId,
            providerId: "credential",
            issuer: "local:credential",
            accountId: userId,
          });
        }
      const arrivals = await Promise.race([
        Promise.all(people.map(({ who }) => arrive(claimsOf(who)))),
        Bun.sleep(8_000).then(() => "hung" as const),
      ]);
      if (arrivals === "hung") throw new Error("the server hangs");
      expect(arrivals.map(({ userId }) => userId)).toEqual(
        people.map(({ userId }) => (password ? null : userId)),
      );
      if (password)
        for (const { who } of people)
          expect((await refusalsAt(who.email)).join()).toContain(
            "an unverified password account already holds this address",
          );
    });

  test("arrives twice at once after being restored, and neither is on the trail as refused", async () => {
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryDeletes(made.scimId);
    await letBackIn(who.email);
    const arrivals = await Promise.all([
      arrive(claimsOf(who)),
      arrive(claimsOf(who)),
    ]);
    const { userId } = made;
    const arrived = { userId, error: null };
    expect(arrivals).toEqual([arrived, arrived]);
    expect(await accountsOf(userId)).toHaveLength(1);
    expect(await refusalsAt(who.email)).toEqual([]);
  });

  test("is told that the directory has stopped them, also once deleted after signing in", async () => {
    for (const via of ways) {
      const { app, arrive } = await open(via);
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect((await arrive(claimsOf(who))).userId).toBe(made.userId);
      await app.directoryDeletes(made.scimId);
      expect(await arrive(claimsOf(who))).toEqual(refused);
      expect((await refusalsAt(who.email)).at(-1)).toContain(
        "the directory deleted this person",
      );
      await letBackIn(who.email);
      expect((await arrive(claimsOf(who))).userId).toBe(made.userId);
      await database.delete(ssoProviders);
    }
  });

  test("does not get in by an id the directory deleted when it has them under another", async () => {
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    // They have been under a second id, signed in with it, and are deleted under the first.
    const second = { email: who.email, id: randomUUID() };
    await app.directorySends(made.scimId, {
      email: who.email,
      externalId: second.id,
      active: true,
    });
    expect((await arrive(claimsOf(second))).userId).toBe(made.userId);
    await renumbers(app, made.scimId, {
      email: who.email,
      externalId: who.id,
    });
    await app.directoryDeletes(made.scimId);
    const again = await app.directoryCreates({
      email: who.email,
      externalId: second.id,
    });
    expect(again.userId).toBe(made.userId);
    expect(await arrive(claimsOf(who))).toEqual(refused);
    expect(await accountsOf(made.userId)).toHaveLength(1);
    expect((await arrive(claimsOf(second))).userId).toBe(made.userId);
  });

  test("does not get in by an id the directory deleted and has given to somebody else", async () => {
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await app.directoryDeletes(made.scimId);
    await letBackIn(who.email);
    const other = person("other");
    const entry = await app.directoryCreates({
      email: other.email,
      externalId: other.id,
    });
    await app.directorySends(entry.scimId, {
      email: other.email,
      externalId: who.id,
      active: true,
    });
    expect((await arrive(claimsOf(who))).userId).not.toBe(made.userId);
    await expectNobodyJoined(made.userId, who.email);
  });

  const ways = ["acme", "okta"] as const;
  const open = async (via: (typeof ways)[number], named = true) => {
    const app = deployment({
      okta: via === "okta",
      ...(named ? { signInProvider: via } : {}),
    });
    if (via === "acme") await app.registers(acme, "acme");
    const arrive = (claims: ReturnType<typeof claimsOf>) =>
      via === "acme"
        ? app.sso("acme", acme, claims)
        : app.social("okta", okta, claims);
    return { app, arrive };
  };
  const refused = { userId: null, error: "directory_person_inactive" };

  for (const via of ways)
    test(`stays out when the directory changes their address as well, ${via}`, async () => {
      const { app, arrive } = await open(via);
      for (const atOnce of [true, false]) {
        const who = person();
        const made = await app.directoryCreates({
          email: who.email,
          externalId: who.id,
        });
        expect((await arrive(claimsOf(who))).userId).toBe(made.userId);
        if (!atOnce) await app.directorySetsActive(made.scimId, false);
        const email = `left-${who.email}`;
        await app.directorySends(made.scimId, {
          email,
          externalId: who.id,
          active: false,
        });
        for (const claims of [claimsOf(who), { ...claimsOf(who), email }])
          expect(await arrive(claims)).toEqual(refused);
        expect(await sessionsOf(made.userId)).toEqual([]);
      }
    });

  for (const via of ways)
    test(`stays out of the account they had before the directory came, ${via}`, async () => {
      const { app, arrive } = await open(via);
      const who = person();
      const before = await arrive(claimsOf(who));
      expect(before.error).toBeNull();
      const made = await app.directoryCreates({
        email: `alias-${who.email}`,
        externalId: who.id,
      });
      // Theirs all the same, while the directory has them active.
      expect(await arrive(claimsOf(who))).toEqual(before);
      await app.directorySetsActive(made.scimId, false);
      expect(await arrive(claimsOf(who))).toEqual(refused);
      await app.directorySetsActive(made.scimId, true);
      expect(await arrive(claimsOf(who))).toEqual(before);
    });

  for (const via of ways)
    test(`is not made anew where no sign-in is named, ${via}`, async () => {
      const { app, arrive } = await open(via, false);
      for (const stop of ["directorySetsActive", "directoryDeletes"] as const) {
        const who = person();
        const made = await app.directoryCreates({
          email: who.email,
          externalId: who.id,
        });
        await app[stop](made.scimId, false);
        const email = person("elsewhere").email;
        expect((await arrive({ ...claimsOf(who), email })).userId).toBeNull();
        expect(await usersAt(email)).toEqual([]);
      }
    });

  test("is not made anew when their id is an address, stopped or not", async () => {
    const { app, arrive } = await open("acme");
    for (const active of [true, false]) {
      const who = person();
      const id = `login-${who.email}`;
      await app.directoryCreates({ email: who.email, externalId: id, active });
      const email = person("elsewhere").email;
      expect((await arrive({ ...claimsOf(who), sub: id, email })).error).toBe(
        active ? "directory_person_not_matched" : refused.error,
      );
      expect(await usersAt(email)).toEqual([]);
    }
  });

  test("GitHub is not added to the account of somebody deleted there", async () => {
    const { app, arrive } = await open("okta");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    expect((await arrive(claimsOf(who))).userId).toBe(made.userId);
    await app.directoryDeletes(made.scimId);
    expect(await app.social("github", github, claimsOf(who))).toEqual({
      userId: null,
      error: "directory_person_not_matched",
    });
    expect(await accountsOf(made.userId)).toHaveLength(1);
  });

  for (const via of ways)
    test(`a match that breaks half-way makes nobody new, ${via}`, async () => {
      const { app, arrive } = await open(via);
      const who = person();
      const made = await app.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      const elsewhere = person("elsewhere").email;
      const claims = { ...claimsOf(who), email: elsewhere };
      await whileWritesFail("scim_subjects", async () => {
        expect((await arrive(claims)).userId).toBeNull();
      });
      expect(await usersAt(elsewhere)).toEqual([]);
      expect(await arrive(claims)).toEqual({
        userId: made.userId,
        error: null,
      });
    });

  test("an administrator's removal holds against a first sign-in", async () => {
    const app = deployment({ signInProvider: "acme" });
    await app.registers(acme, "acme");
    const who = person();
    const made = await app.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await database
      .insert(revokedAccess)
      .values({ email: who.email, revokedBy: "an-administrator" });
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    // The directory stopping them as well does not make it the directory's to lift.
    await app.directorySetsActive(made.scimId, false);
    await app.directorySetsActive(made.scimId, true);
    expect((await app.sso("acme", acme, claimsOf(who))).userId).toBeNull();
    await expectNobodyJoined(made.userId, who.email);
  });
});
