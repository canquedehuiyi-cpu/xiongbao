import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { createApp } from "../../src/app";
import { createAuditStore } from "../../src/audit";
import {
  createDirectoryClaims,
  type DirectoryClaim,
} from "../../src/auth/directory-claims";
import { createRoleRepository } from "../../src/auth/guards";
import { setRole } from "../../src/auth/roles";
import { loadConfig } from "../../src/config";
import { directoryClaims, users } from "../../src/db/schema";
import { database } from "./directory-deployment";
import { testEnvironment } from "./environment";

/** The administrators who look at the people the directory sends and nothing here recognises. */

/** How an administrator found out, for a test that is not about that. */
export const CHECKED = {
  basis: "in_person",
  note: "在前台看过工牌，工号对得上。",
} as const;

/** Somebody here with this role, who has nothing to do with the directory. */
export async function colleague(role: "admin" | "user") {
  const id = `${role}-${randomUUID()}`;
  await database
    .insert(users)
    .values({ id, email: `${id}@xiongbao.test`, name: "Colleague" });
  await setRole(database, id, role);
  return id;
}

/** Some time after somebody was put out. For the first few seconds nobody can sign in to the account. */
export const aWhileLater = () =>
  database
    .update(directoryClaims)
    .set({ decidedAt: sql`${directoryClaims.decidedAt} - interval '1 minute'` })
    .where(eq(directoryClaims.decision, "different"));

/** The people screen's requests, by whoever is signed in, over the server's own routes. */
export function office(
  options: {
    configured?: boolean;
    now?: () => Date;
    onUnbound?: Parameters<typeof createDirectoryClaims>[3];
  } = {},
) {
  const args = Array.from({ length: 40 }) as never[];
  args[0] = loadConfig(testEnvironment()) as never;
  args[1] = {
    handler: () => new Response(null, { status: 204 }),
    api: {
      // The session's word on the role, which is not what decides: DEMOTED still says admin.
      getSession: async ({ headers }: { headers: Headers }) => {
        const [id, role] = (headers.get("x-actor") ?? "").split(" ");
        return id
          ? {
              user: { id, email: `${id}@xiongbao.test`, role: role ?? "admin" },
            }
          : null;
      },
    },
  } as never;
  args[2] = createRoleRepository(database) as never;
  args[12] = createAuditStore(database) as never;
  if (options.configured !== false)
    args[33] = {
      directoryClaims: createDirectoryClaims(
        database,
        "directory",
        options.now,
        options.onUnbound,
      ),
    } as never;
  const app = (
    createApp as (...given: never[]) => ReturnType<typeof createApp>
  )(...args);
  const request = async (
    actor: string,
    method: string,
    path = "",
    body?: unknown,
  ) => {
    const response = await app.request(
      `http://xiongbao.test/api/admin/people/directory-claims${path}`,
      {
        method,
        headers: { "content-type": "application/json", "x-actor": actor },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as {
        claims: DirectoryClaim[];
        error?: string;
      },
    };
  };
  return {
    request,
    async find(actor: string, who: { id: string }) {
      const { status, body } = await request(actor, "GET");
      expect(status, body.error).toBe(200);
      return body.claims.find((claim) => claim.directory.externalId === who.id);
    },
    decide: (
      actor: string,
      claim: Pick<DirectoryClaim, "id" | "version">,
      decision: "same" | "different",
      rest: Record<string, unknown> = CHECKED,
    ) =>
      request(actor, "PUT", `/${claim.id}/decision`, {
        version: claim.version,
        decision,
        ...rest,
      }),
    takeBack: (actor: string, claim: Pick<DirectoryClaim, "id" | "version">) =>
      request(
        actor,
        "DELETE",
        `/${claim.id}/decision?version=${encodeURIComponent(claim.version)}`,
      ),
  };
}
