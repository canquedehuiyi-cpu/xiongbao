import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { createDirectoryClaims } from "../src/auth/directory-claims";
import { setRole } from "../src/auth/roles";
import { directoryClaims } from "../src/db/schema";
import {
  acme,
  claimsOf,
  database,
  deployment,
  okta,
  person,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * What an administrator settled is read while a sign-in's transaction is open. On the pool a deployment
 * runs with, a morning's worth of confirmed people at once must not wait for each other for ever, nor
 * the directory asking about others meanwhile.
 */
useDirectoryDeployments({});

const ARRIVING = 30;

for (const way of ["registered", "okta"] as const)
  test(`${ARRIVING} confirmed people sign in at once while the directory asks about ${ARRIVING} more, ${way}`, async () => {
    const here = deployment({
      okta: way === "okta",
      signInProvider: way === "okta" ? "okta" : "acme",
    });
    if (way === "registered") await here.registers(acme, "acme");
    const claims = createDirectoryClaims(database, "directory");
    const ids = new Map<string, string>();
    const by = await here.signsUp(person("admin").email);
    await setRole(database, by, "admin");
    const some = () => Array.from({ length: ARRIVING }, () => person("many"));
    const people = some();
    const more = some();
    for (const who of [...people, ...more])
      ids.set(who.id, await here.signsUp(who.email));
    for (const who of people) {
      await here.directoryTries({ email: who.email, externalId: who.id });
      const claim = (await claims.list()).claims.find(
        (one) => one.directory.externalId === who.id,
      );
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
      await here.directoryCreates({ email: who.email, externalId: who.id });
    }
    const [answers, asked] = await Promise.all([
      Promise.all(
        people.map((who) =>
          way === "registered"
            ? here.sso("acme", acme, claimsOf(who))
            : here.social("okta", okta, claimsOf(who)),
        ),
      ),
      Promise.all(
        more.map((who) =>
          here.directoryTries({ email: who.email, externalId: who.id }),
        ),
      ),
    ]);
    expect(answers).toEqual(
      people.map((who) => ({ userId: ids.get(who.id) ?? "", error: null })),
    );
    expect(asked.map((one) => one.status)).toEqual(more.map(() => 409));
    for (const who of more)
      expect(
        await database
          .select({ userId: directoryClaims.userId })
          .from(directoryClaims)
          .where(eq(directoryClaims.externalId, who.id)),
      ).toEqual([{ userId: ids.get(who.id) ?? "" }]);
    for (const who of people) expect(await usersAt(who.email)).toHaveLength(1);
  }, 60_000);

test(`${ARRIVING} entries given to somebody else at once are all refused and asked about`, async () => {
  const here = deployment({ okta: true, signInProvider: "okta" });
  const claims = createDirectoryClaims(database, "directory");
  const stopped: Array<{ scimId: string; next: ReturnType<typeof person> }> =
    [];
  for (let i = 0; i < ARRIVING; i += 1) {
    const who = person("former");
    const made = await here.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    await here.directorySetsActive(made.scimId, false);
    stopped.push({ ...made, next: person("next") });
  }
  const answers = await Promise.all(
    stopped.map(({ scimId, next }) =>
      here.directoryResends(scimId, {
        // With another address, which holds the person's row until it is over.
        email: next.email,
        externalId: next.id,
        active: true,
      }),
    ),
  );
  expect(answers.map(({ status }) => status)).toEqual(stopped.map(() => 409));
  const listed = async () =>
    (await claims.list()).claims.filter(
      (claim) =>
        claim.inherits &&
        stopped.some(({ next }) => next.id === claim.directory.externalId),
    ).length;
  for (let i = 0; i < 100 && (await listed()) < ARRIVING; i += 1)
    await Bun.sleep(50);
  expect(await listed()).toBe(ARRIVING);
}, 60_000);
