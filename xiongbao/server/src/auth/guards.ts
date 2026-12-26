import { and, eq, type SQL } from "drizzle-orm";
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
  /** The roles somebody holds, whether or not their account is off. */
  rolesForUser: (userId: string) => Promise<XiongBaoRole[]>;
  /**
   * What a request signed in as this person may do: nothing while their account is off. A ban deletes
   * the sign-ins there are, but not one written at that very moment, and this is what that one runs
   * into. Only for requests: work that runs by itself asks about the ban on its own, to end as skipped
   * and not as failed. Absent where nobody can be banned, and `rolesForUser` answers.
   */
  rolesForRequest?: (userId: string) => Promise<XiongBaoRole[]>;
};

/** {@link RoleRepository.rolesForRequest}, or its stand-in. */
export const rolesForRequest = (repository: RoleRepository, userId: string) =>
  (repository.rolesForRequest ?? repository.rolesForUser)(userId);

export type AppVariables = {
  actor: AuthenticatedActor;
};

export function createRoleRepository(database: Database): RoleRepository {
  const roles = async (userId: string, condition?: SQL) => {
    const records = await database
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(and(eq(userRoles.userId, userId), condition));

    return records.map((record) => record.role);
  };
  return {
    rolesForUser: (userId) => roles(userId),
    rolesForRequest: (userId) =>
      roles(userId, accessNotRevoked(userRoles.userId)),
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
          rolesForRequest(roleRepository, session.user.id),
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
