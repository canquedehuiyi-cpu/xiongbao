import {
  acme,
  claimsOf,
  deployment,
  entra,
  okta,
  TENANT,
} from "./directory-deployment";

type Who = { email: string; id: string };
type App = ReturnType<typeof deployment>;

/** Each company sign-in: a deployment whose directory uses it, and somebody signing in there. */
export const ways = {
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
