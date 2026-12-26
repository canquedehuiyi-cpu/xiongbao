import { afterEach, describe, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { createRequireUser, createRoleRepository } from "../src/auth/guards";
import { SIGN_UP_CLOSED_CODE } from "../src/auth/sign-up-closed";
import { legalAcceptances, signupInvitations } from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { CONSENT_DUE_CODE, configureConsentGate } from "../src/legal/gate";
import { runAsTenant } from "../src/tenant/context";
import {
  accountsOf,
  acme,
  claimsOf,
  database,
  deployment,
  entra,
  expectNobodyJoined,
  github,
  okta,
  person,
  TENANT,
  useDirectoryDeployments,
  usersAt,
} from "./support/directory-deployment";
import { test } from "./support/platform-frame";

/*
 * Closed sign-up and the published terms, met by somebody the company's directory created. The
 * directory is the one who let them in, so they need no invitation; agreeing to the terms is still
 * theirs to do, and no sign-in does it for them.
 */
useDirectoryDeployments();

afterEach(() => configureConsentGate(undefined));

const acceptancesOf = (userId: string) =>
  runAsTenant(userId, () =>
    database
      .select()
      .from(legalAcceptances)
      .where(eq(legalAcceptances.tenantId, userId)),
  );

describe("with public sign-up closed", () => {
  const ways = {
    "a registered OIDC provider": async () => {
      await deployment().registers(acme, "acme");
      const invite = deployment({ signUp: "invite", signInProvider: "acme" });
      return {
        invite,
        arrive: (who: ReturnType<typeof person>) =>
          invite.sso("acme", acme, claimsOf(who)),
      };
    },
    "a registered SAML provider": async () => {
      await deployment().registersSaml("acme-saml");
      const invite = deployment({
        signUp: "invite",
        signInProvider: "acme-saml",
      });
      return {
        invite,
        arrive: (who: ReturnType<typeof person>) =>
          invite.samlSignIn("acme-saml", { nameId: who.id, email: who.email }),
      };
    },
    "Okta in the environment": async () => {
      const invite = deployment({
        signUp: "invite",
        okta: true,
        signInProvider: "okta",
      });
      return {
        invite,
        arrive: (who: ReturnType<typeof person>) =>
          invite.social("okta", okta, claimsOf(who)),
      };
    },
    "Microsoft in the environment": async () => {
      const invite = deployment({
        signUp: "invite",
        microsoft: TENANT,
        signInProvider: "microsoft",
      });
      return {
        invite,
        arrive: (who: ReturnType<typeof person>) =>
          invite.social("microsoft", entra, {
            sub: `pairwise-${who.id}`,
            oid: who.id,
            tid: TENANT,
            email: who.email,
            name: "Newcomer",
          }),
      };
    },
  };

  for (const [way, open] of Object.entries(ways))
    test(`the directory's newcomer comes in by ${way} without an invitation`, async () => {
      const { invite, arrive } = await open();
      const who = person();
      const { userId } = await invite.directoryCreates({
        email: who.email,
        externalId: who.id,
      });
      expect(await arrive(who)).toEqual({ userId, error: null });
      expect(await usersAt(who.email)).toHaveLength(1);
      expect(
        await database
          .select()
          .from(signupInvitations)
          .where(eq(signupInvitations.email, who.email)),
      ).toEqual([]);
    });

  test("a stranger from GitHub is still turned away, directory or not", async () => {
    const invite = deployment({
      signUp: "invite",
      okta: true,
      signInProvider: "okta",
    });
    const stranger = person("stranger");
    expect(await invite.social("github", github, claimsOf(stranger))).toEqual({
      userId: null,
      error: SIGN_UP_CLOSED_CODE,
    });
    expect(await usersAt(stranger.email)).toEqual([]);
  });

  test("GitHub does not get in on the directory's newcomer's address", async () => {
    const invite = deployment({
      signUp: "invite",
      okta: true,
      signInProvider: "okta",
    });
    const who = person();
    const { userId } = await invite.directoryCreates({
      email: who.email,
      externalId: who.id,
    });
    const answer = await invite.social("github", github, {
      ...claimsOf(who),
      sub: "4242",
    });
    expect(answer.userId).toBeNull();
    expect(answer.error).not.toBeNull();
    await expectNobodyJoined(userId, who.email);
  });
});

test("a first company sign-in agrees to nothing on the newcomer's behalf", async () => {
  const consent = createLegalConsent(database, {
    version: "2026-12-26",
    contentDigest: "0".repeat(64),
  });
  configureConsentGate(consent);
  const invite = deployment({
    signUp: "invite",
    okta: true,
    signInProvider: "okta",
    auth: { legal: consent } as never,
  });
  const who = person();
  const { userId } = await invite.directoryCreates({
    email: who.email,
    externalId: who.id,
  });
  expect(await invite.social("okta", okta, claimsOf(who))).toEqual({
    userId,
    error: null,
  });
  expect(await accountsOf(userId)).toHaveLength(1);
  expect(await acceptancesOf(userId)).toEqual([]);

  const app = new Hono();
  app.use(
    "*",
    createRequireUser(
      {
        handler: () => new Response(),
        api: {
          getSession: async () => ({ user: { id: userId, email: who.email } }),
        },
      },
      createRoleRepository(database),
    ) as never,
  );
  app.all("*", (context) => context.json({ ok: true }));
  const start = () => app.request("/api/tasks", { method: "POST" });

  expect((await app.request("/api/tasks")).status).toBe(200);
  const refused = await start();
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { code: string }).code).toBe(
    CONSENT_DUE_CODE,
  );
  await consent.accept(userId);
  expect((await start()).status).toBe(200);
});
