import {
  acme,
  claimsOf,
  deployment,
  entra,
  okta,
  TENANT,
} from "./directory-deployment";

/** `verified`: Microsoft says the address was, which it leaves out as a rule. */
type Who = { email: string; id: string; verified?: boolean };
type App = ReturnType<typeof deployment>;

/**
 * Each company sign-in: a deployment whose directory uses it, and somebody signing in there. `named` is
 * whether SCIM_SIGN_IN_PROVIDER says so yet.
 */
export const ways = {
  okta: async (named = true) => {
    const app = deployment({
      okta: true,
      ...(named ? { signInProvider: "okta" } : {}),
    });
    return {
      app,
      arrive: (who: Who) => app.social("okta", okta, claimsOf(who)),
    };
  },
  microsoft: async (named = true) => {
    const app = deployment({
      microsoft: TENANT,
      ...(named ? { signInProvider: "microsoft" } : {}),
    });
    return {
      app,
      arrive: (who: Who) =>
        app.social("microsoft", entra, {
          sub: `pairwise-${who.id}`,
          oid: who.id,
          tid: TENANT,
          email: who.email,
          ...(who.verified ? { email_verified: true } : {}),
          name: "Regular",
        }),
    };
  },
  acme: async (named = true) => {
    const app = deployment(named ? { signInProvider: "acme" } : {});
    await app.registers(acme, "acme");
    return { app, arrive: (who: Who) => app.sso("acme", acme, claimsOf(who)) };
  },
  entra: async (named = true) => {
    const app = deployment(named ? { signInProvider: "entra" } : {});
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
  saml: async (named = true) => {
    const app = deployment(named ? { signInProvider: "acme-saml" } : {});
    await app.registersSaml("acme-saml");
    return {
      app,
      arrive: (who: Who) =>
        app.samlSignIn("acme-saml", { nameId: who.id, email: who.email }),
    };
  },
} satisfies Record<
  string,
  (named?: boolean) => Promise<{
    app: App;
    arrive: (
      who: Who,
    ) => Promise<{ userId: string | null; error: string | null }>;
  }>
>;
