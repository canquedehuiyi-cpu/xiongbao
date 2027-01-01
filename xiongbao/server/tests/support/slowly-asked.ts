import type { Database } from "../../src/db/client";
import { users } from "../../src/db/schema";

/**
 * 说完的那一刻问的「它的人一直能用没有」，答得比停用还晚：给对话运行器这个 `database`，`ask()` 起，它问人的那几句等到
 * `answer()` 才去查，查到的是停用以后的样子；`drop()` 是断了线，那几句没问成。
 */
export function slowlyAsked(database: Database) {
  let held: Promise<void> | undefined;
  let answer = (_error?: Error) => {};
  const slow = new Proxy(database, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "select") return value.bind(target);
      return (...fields: Parameters<Database["select"]>) => {
        const query = target.select(...fields);
        const from = query.from.bind(query) as (table: unknown) => never;
        query.from = ((table: unknown) => {
          const asked = from(table) as Promise<unknown>;
          const until = held;
          if (table !== users || !until) return asked;
          const run = asked.then.bind(asked);
          // biome-ignore lint/suspicious/noThenProperty: a query is run by its `then`
          asked.then = ((ok, no) =>
            until.then(() => run(ok, no), no)) as typeof run;
          return asked;
        }) as never;
        return query;
      };
    },
  });
  return {
    database: slow,
    ask: () => {
      const waiting = Promise.withResolvers<void>();
      held = waiting.promise;
      answer = (error) => {
        held = undefined;
        if (error) waiting.reject(error);
        else waiting.resolve();
      };
    },
    answer: () => answer(),
    drop: () => answer(new Error("connection terminated")),
  };
}
