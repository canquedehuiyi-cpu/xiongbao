import { and, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Database } from "../db/client";
import { userRoles } from "../db/schema";
import { accessNotRevoked } from "../tenant/access";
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
      query?: { disableCookieCache: boolean };
    }) => Promise<{
      user: {
        id: string;
        email: string;
        name?: string | null;
        image?: string | null;
        /** Set only by a server-verified organization authority. */
        role?: XiongBaoRole;
      };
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
        /*
         * Nobody has a role while their account is off. A ban deletes the sign-ins there are; one
         * being written at that very moment is not among them, and this is what it runs into.
         */
        .where(
          and(eq(userRoles.userId, userId), accessNotRevoked(userRoles.userId)),
        );

      return records.map((record) => record.role);
    },
  };
}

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
