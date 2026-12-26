/** 最多做几次。 */
const TRIES = 3;

/** 两笔事务互相等住了，数据库掐掉了这一笔。Bun 把 SQLSTATE 放在 `errno`，drizzle 再包一层 `cause`。 */
export function isDeadlock(error: unknown): boolean {
  type Driver = { errno?: unknown } | null | undefined;
  return [error as Driver, (error as { cause?: Driver } | null)?.cause].some(
    (driver) => driver?.errno === "40P01",
  );
}

/**
 * 做一笔事务，被掐掉就重做。被掐的那笔什么都没写进去，所以重做没有副作用；`work` 在事务以外不能留下东西。只给
 * 不能等下一次再做的用：平时该靠大家照同一个先后锁，不该撞上。
 */
export async function againIfDeadlocked<T>(work: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried += 1)
    try {
      return await work();
    } catch (error) {
      if (tried >= TRIES || !isDeadlock(error)) throw error;
    }
}
