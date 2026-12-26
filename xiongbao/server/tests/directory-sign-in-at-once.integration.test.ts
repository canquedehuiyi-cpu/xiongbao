import { expect } from "bun:test";
import {
  acme,
  claimsOf,
  deployment,
  okta,
  person,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * A morning's worth of people at once, on the pool a deployment runs with. A sign-in that takes a
 * second connection while its transaction holds one leaves everybody waiting for everybody else.
 */
useDirectoryDeployments({});

const ARRIVING = 30;
const everybody = Array.from({ length: ARRIVING }, () => person());

for (const way of ["registered", "okta"] as const)
  for (const known of [true, false])
    test(`${ARRIVING} people at once, ${way}, ${known ? "made by the directory" : "unknown to it"}`, async () => {
      const here = deployment({
        okta: way === "okta",
        signInProvider: way === "okta" ? "okta" : "acme",
      });
      if (way === "registered") await here.registers(acme, "acme");
      const people = everybody.map((who) => ({
        id: `${way}-${known}-${who.id}`,
        email: `${way}-${known}-${who.email}`,
      }));
      const made = new Map<string, string>();
      if (known)
        for (const who of people)
          made.set(
            who.email,
            (
              await here.directoryCreates({
                email: who.email,
                externalId: who.id,
              })
            ).userId,
          );
      const answers = await Promise.all(
        people.map((who) =>
          way === "registered"
            ? here.sso("acme", acme, claimsOf(who))
            : here.social("okta", okta, claimsOf(who)),
        ),
      );
      expect(answers.filter((answer) => answer.error !== null)).toEqual([]);
      for (const [index, who] of people.entries()) {
        const holders = await usersAt(who.email);
        expect(holders.map((holder) => holder.id)).toEqual([
          answers[index]?.userId ?? "",
        ]);
        if (known)
          expect(answers[index]?.userId).toBe(made.get(who.email) ?? "");
      }
    }, 20_000);
