import { sql } from "drizzle-orm";
import type { Database } from "../../src/db/client";

/**
 * 等到真的有别的事务在等 `held` 占着的锁。在 `held` 自己的连接上看，不占用别的连接。
 */
export async function untilBlockedBy(
  held: Pick<Database, "execute">,
): Promise<void> {
  for (let n = 0; n < 250; n += 1) {
    const waiting = await held.execute(
      sql`select 1 from pg_stat_activity where datname = current_database() and pg_backend_pid() = any(pg_blocking_pids(pid))`,
    );
    if ([...waiting].length > 0) return;
    await Bun.sleep(20);
  }
  throw new Error("没有谁在等这笔事务");
}
