import { expect } from "bun:test";
import { createDirectoryClaims } from "../src/auth/directory-claims";
import { setRole } from "../src/auth/roles";
import { revokedAccess } from "../src/db/schema";
import {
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
 * Confirming who somebody is lifts no ban, and the directory giving them another address afterwards
 * does not either.
 */
useDirectoryDeployments();

test("an administrator's removal outlives being confirmed, taken over and given a new address", async () => {
  const here = deployment({ okta: true, signInProvider: "okta" });
  const who = person("typed");
  const userId = await here.signsUp(who.email);
  const by = await here.signsUp(person("admin").email);
  await setRole(database, by, "admin");
  await database
    .insert(revokedAccess)
    .values({ email: who.email, revokedBy: by });
  const claims = createDirectoryClaims(database, "directory");
  const sent = { email: who.email, externalId: who.id };
  expect((await here.directoryTries(sent)).status).toBe(409);
  const claim = (await claims.list()).claims.find(
    (one) => one.directory.externalId === who.id,
  );
  expect(claim?.account.revokedBy).toBe("administrator");
  expect(
    await claims.answer({
      id: claim?.id ?? "",
      version: claim?.version ?? "",
      decision: "same",
      basis: "in_person",
      note: "checked",
      by,
    }),
  ).toBe("answered");
  const made = await here.directoryCreates(sent);
  expect(made.userId).toBe(userId);
  const email = `new-${who.email}`;
  await here.directorySends(made.scimId, {
    email,
    externalId: who.id,
    active: true,
  });
  // The directory's own person, whichever address their sign-in still says.
  for (const as of [who.email, email])
    expect(
      (await here.social("okta", okta, { ...claimsOf(who), email: as })).userId,
    ).toBeNull();
  expect(
    (await here.social("github", github, { ...claimsOf(who), email })).userId,
  ).toBeNull();
  expect((await here.withPassword(email)).userId).toBeNull();
});
