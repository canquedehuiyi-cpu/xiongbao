import { expect } from "bun:test";
import { revokedAccess } from "../src/db/schema";
import {
  acme,
  claimsOf,
  database,
  deployment,
  github,
  okta,
  person,
  useDirectoryDeployments,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * The deny list is by address. Whoever an administrator removed, or the directory stopped, stays out
 * when the directory gives them another one, by whichever sign-in they come.
 */
useDirectoryDeployments();

for (const way of ["acme", "okta"] as const) {
  const open = async () => {
    const here = deployment({ okta: way === "okta", signInProvider: way });
    if (way === "acme") await here.registers(acme, "acme");
    const who = person();
    const made = await here.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const arrive = (email = who.email) =>
      way === "acme"
        ? here.sso("acme", acme, { ...claimsOf(who), email })
        : here.social("okta", okta, { ...claimsOf(who), email });
    return { here, who, made, arrive };
  };

  for (const first of [true, false])
    test(`${way}: an administrator's removal outlives a new address, ${first ? "before" : "after"} their first sign-in`, async () => {
      const { here, who, made, arrive } = await open();
      if (!first) expect((await arrive()).userId).toBe(made.userId);
      await database
        .insert(revokedAccess)
        .values({ email: who.email, revokedBy: "an-administrator" });
      expect((await arrive()).userId).toBeNull();
      const email = `new-${who.email}`;
      await here.directorySends(made.scimId, {
        email,
        externalId: who.id,
        active: true,
      });
      for (const as of [who.email, email])
        expect((await arrive(as)).userId).toBeNull();
      expect(
        (await here.social("github", github, { ...claimsOf(who), email }))
          .userId,
      ).toBeNull();
    });
}
