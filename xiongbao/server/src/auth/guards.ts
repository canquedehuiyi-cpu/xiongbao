import { eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Database } from "../db/client";
import { userRoles } from "../db/schema";
import {
  CONSENT_DUE_CODE,
  CONSENT_DUE_MESSAGE,
  consentDue,
} from "../legal/gate";
import { runAsTenant } from "../tenant/context";
import type { XiongBaoRole } from "./roles";

export type AuthenticatedActor = {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  role: XiongBaoRole;
};

export type AuthService = {
  handler: (request: Request) => Response | Promise<Response>;
  api: {
    getSession: (input: {
      headers: Headers;
      query?: { disableCookieCache: boolean; disableRefresh?: boolean };
    }) => Promise<{
      user: {
        id: string;
        email: string;
        name?: string | null;
        image?: string | null;
        /** Set only by a server-verified organization authority. */
        role?: XiongBaoRole;
      };
      /** 会话自己的行；不是会话登录（比如 Entra 的令牌）就没有。 */
      session?: { id: string; userId: string };
    } | null>;
  };
};

export type RoleRepository = {
  rolesForUser: (userId: string) => Promise<XiongBaoRole[]>;
};

export type AppVariables = {
  actor: AuthenticatedActor;
};

export function createRoleRepository(database: Database): RoleRepository {
  return {
    rolesForUser: async (userId) => {
      const records = await database
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.userId, userId));

      return records.map((record) => record.role);
    },
  };
}

/**
 * What somebody who has not agreed to the published terms may still change: agree, or close the
 * account. Signing out and in is `/api/auth/*`, which this guard is not in front of; the phone app takes
 * itself off the push list first. And to hold work back: 「停止」, 「暂不」, a pause, cancelling a task, taking a
 * computer off the list. Those start nothing, and refused here what they were about would be done by their
 * computer once they agree.
 */
const OPEN_BEFORE_CONSENT = new Set([
  "/api/me/legal-consent",
  "/api/me/closure",
]);
/** The phone app off the push list; a computer off the person's own list. */
const TAKING_OFF = /^\/api\/(?:delivery\/)?devices\/[^/]+$/;
const HOLDING_BACK =
  /^\/api\/(?:threads\/[^/]+\/stopped|devices\/cards|bots\/[^/]+\/pause|tasks\/[^/]+\/cancel)$/;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

const mayBeforeConsent = (method: string, path: string) =>
  READS.has(method) ||
  OPEN_BEFORE_CONSENT.has(path) ||
  (method === "DELETE" && TAKING_OFF.test(path)) ||
  (method === "POST" && HOLDING_BACK.test(path));

export function createRequireUser(
  auth: AuthService,
  roleRepository: RoleRepository,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    /*
     * Who is asking is answered before there is anybody to act as, from the identity tables, which
     * are the deployment's and carry no tenant. So as `platform` (G01), not in no frame at all; the
     * request itself then runs as the person the session names, below.
     */
    const session = await runAsTenant("platform", () =>
      auth.api.getSession({
        headers: context.req.raw.headers,
        query: { disableCookieCache: true },
      }),
    );

    if (!session) {
      return context.json({ error: "Authentication required." }, 401);
    }

    const roles = session.user.role
      ? [session.user.role]
      : await runAsTenant("platform", () =>
          roleRepository.rolesForUser(session.user.id),
        );
    const role = roles.includes("admin")
      ? "admin"
      : roles.includes("user")
        ? "user"
        : undefined;

    if (!role) {
      return context.json({ error: "Authorization required." }, 403);
    }

    context.set("actor", {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      image: session.user.image,
      role,
    });
    /*
     * Refused here, for every route, rather than by the routes that are known to cost something: a new
     * one is covered before anybody thinks about it. Reading stays open, so they can see what is theirs.
     */
    if (
      !mayBeforeConsent(context.req.method, context.req.path) &&
      (await consentDue(session.user.id))
    )
      return context.json(
        { error: CONSENT_DUE_MESSAGE, code: CONSENT_DUE_CODE },
        403,
      );
    // The whole request runs inside its tenant: the database client reads this at query time,
    // so no route handler has to remember to scope itself.
    await runAsTenant(session.user.id, () => next());
  };
}

export function requireAdmin(context: Context<{ Variables: AppVariables }>) {
  if (context.var.actor.role !== "admin") {
    return context.json({ error: "Only an admin can do this." }, 403);
  }

  return undefined;
}
