import { initializeRoleWriter, stopRoleWriter } from "../../src/auth/roles";
import { createDatabase, type Database } from "../../src/db/client";
import { runAsTenant } from "../../src/tenant/context";

/**
 * Bind the real restricted role writer to a test pool, the way `src/index.ts` does in production.
 *
 * `setRole` (and through it Better Auth's `user.create.after` hook) refuses to write without one, and
 * the binding is per `Database` instance, so each suite that reaches it binds its own. The writer is
 * `xiongbao_role_writer` on the same database as `TEST_DATABASE_URL`; `initializeRoleWriter` checks
 * both roles against its restricted-authority contract, so no fake facts are involved. Returns the
 * release, which joins the admitted writes and closes the writer's connection.
 *
 * `databaseName` is for a pool on a one-time database (`createDisposableTestDatabase`): the same role,
 * on that one.
 */
export async function bindTestRoleWriter(
  application: Database,
  databaseName?: string,
): Promise<() => Promise<void>> {
  const raw = process.env.TEST_ROLE_WRITER_DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "TEST_ROLE_WRITER_DATABASE_URL must connect to the TEST_DATABASE_URL database as xiongbao_role_writer.",
    );
  }
  const url = new URL(raw);
  if (databaseName) url.pathname = `/${databaseName}`;
  const writer = createDatabase(url.toString(), { max: 1 });
  try {
    // Role and catalogue facts belong to no tenant: asked as `platform`, never by the fallback (G01-D).
    await runAsTenant("platform", () =>
      initializeRoleWriter(application, writer),
    );
  } catch (error) {
    await writer.$client.close();
    throw error;
  }
  return async () => {
    try {
      await stopRoleWriter(application);
    } finally {
      await writer.$client.close();
    }
  };
}
