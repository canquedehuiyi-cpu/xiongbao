import { sql } from "drizzle-orm";
import type { Database } from "../db/client";

/** 接下来这笔事务里的语句换到谁的帧里跑。事务一结束就失效。 */
export const actAs = (transaction: Pick<Database, "execute">, tenant: string) =>
  transaction.execute(sql`select set_config('app.tenant_id', ${tenant}, true)`);
