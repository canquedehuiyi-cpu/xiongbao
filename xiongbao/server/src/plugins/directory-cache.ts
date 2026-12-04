/**
 * 平台应用目录的进程内缓存（规格 §5.5 的另一半）。
 *
 * 目录是用站点那一把平台密钥问来的整份清单。浏览（`GET /composio/apps`）每人每天有次数，可添加
 * （`POST /composio/apps`）也要先读整份目录核对名字，市场和员工页问没有行的应用时也读它；不缓存的话，任何人
 * 循环按「添加」就能不花自己的额度、一直替站点去问平台。所以一分钟里只问一次，几处读的是同一份。
 *
 * - 失败不记：下一次照样去问，平台恢复了就能用。
 * - 同时来的几次共用同一次问。
 * - 只缓存目录；别的方法原样转给平台。浏览的人照旧每次扣自己的浏览次数，缓存只省平台那边的问。
 */
import type { BrokerApp, ComposioBroker } from "./broker";

/** 一份目录用多久：一分钟。平台新上的应用最多晚一分钟出现。 */
export const DIRECTORY_CACHE_MS = 60_000;

export function withDirectoryCache<Broker extends ComposioBroker>(
  broker: Broker,
  options: { now?: () => number; ttlMs?: number } = {},
): Broker {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DIRECTORY_CACHE_MS;
  let kept: { at: number; apps: BrokerApp[] } | null = null;
  let asking: Promise<BrokerApp[]> | null = null;

  const listApps = async (): Promise<BrokerApp[]> => {
    if (kept && now() - kept.at < ttlMs) return kept.apps;
    if (asking) return asking;
    const startedAt = now();
    asking = broker
      .listApps()
      .then((apps) => {
        kept = { at: startedAt, apps };
        return apps;
      })
      .finally(() => {
        asking = null;
      });
    return asking;
  };

  return { ...broker, listApps };
}
