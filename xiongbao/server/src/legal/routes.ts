import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { LegalConsent } from "./consent";
import { type PublishedLegal, revisionOf } from "./materials";

/**
 * The published texts, for anybody: they have to be readable before there is an account.
 *
 * Until every material is complete the answer is `published: false` and nothing else, never the reasons.
 * What is missing is on the administrator's setup page and in the release check.
 */
export function createLegalRoutes(published: PublishedLegal | null) {
  const routes = new Hono();
  routes.get("/", (context) =>
    context.json(
      published
        ? {
            published: true,
            version: published.version,
            // What a page sends back when somebody agrees to what it showed.
            revision: revisionOf(published),
            effectiveDate: published.effectiveDate,
            operator: {
              name: published.operator.name,
              address: published.operator.address,
              contactEmail: published.operator.contactEmail,
              contactPhone: published.operator.contactPhone,
            },
            icpNumber: published.icpNumber,
            policeNumber: published.policeNumber,
          }
        : { published: false },
    ),
  );
  for (const document of ["privacy", "terms"] as const)
    routes.get(`/${document}`, (context) =>
      published
        ? context.json({
            version: published.version,
            effectiveDate: published.effectiveDate,
            text: published[document],
          })
        : context.json({ error: "这份文本还没有公布。" }, 404),
    );
  return routes;
}

/** A signed-in person agreeing to what they were shown, and what they agreed to before. */
export function createConsentRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  consent: LegalConsent | undefined,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  /**
   * Their own records only: which version, when, where, and what the phone's server reported about it. With
   * why the last one no longer counts, when they are asked again.
   */
  routes.get("/", requireUser, async (context) => {
    context.header("cache-control", "no-store");
    if (!consent) return context.json({ published: false });
    const records = await consent.history(context.var.actor.id);
    const due = await consent.due(context.var.actor.id);
    return context.json({
      published: true,
      version: consent.version,
      due,
      because: due ? consent.againBecause(records) : null,
      records,
    });
  });
  routes.post("/", requireUser, async (context) => {
    if (!consent) return context.json({ error: "这份文本还没有公布。" }, 404);
    const body = (await context.req.json().catch(() => null)) as {
      version?: unknown;
      via?: unknown;
    } | null;
    const refusal = consent.refusalOf(body?.version);
    if (refusal) return context.json({ error: refusal }, 409);
    await consent.accept(context.var.actor.id, {
      via: body?.via === "app" ? "app" : "web",
    });
    return context.json({ ok: true });
  });
  return routes;
}
