/**
 * 第三方平台的共用额度（规格 §5.5）：平台的密钥是站点一份，所以每人每天通过平台的调用次数、浏览平台应用
 * 目录的次数各有上限。
 *
 * - 计数存在本人租户（`plugin_broker_usage`，`tenant_id` 就是这个人），在本人的帧里写，别人读不到也改不了，
 *   不建跨租户的门。
 * - 上限是站点的一行（`plugin_broker_quota`，印记 `team`）：成员都读得到，只有带能力的管理员写得进。
 * - `take` 用一条 upsert 加 1，上限在同一条语句里判：并发的两次不会一起越过上限。超了就不加。
 * - 上限为 `0` 表示不限。
 * - 「一天」按 `timeZone` 算，不给就是 UTC：站点没有自己的时区设置（工作时间的时区是每个人自己的）。
 */
import { eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { pluginBrokerQuota, pluginBrokerUsage } from "../db/schema/plugins";
import { runAsTenant } from "../tenant/context";

export type BrokerQuotaKind = "call" | "browse";

export type BrokerQuotaSettings = {
  callsPerDay: number;
  browsesPerDay: number;
};

/** 超额时的原话，按用掉的是哪一种。 */
export const BROKER_QUOTA_REFUSAL: Record<BrokerQuotaKind, string> = {
  call: "你今天的第三方应用调用次数用完了，明天会恢复。",
  browse: "你今天浏览第三方应用目录的次数用完了，明天会恢复。",
};

/** 这个人今天这一类的次数用完了：接口答 429 和 {@link BROKER_QUOTA_REFUSAL} 的原话。 */
export class BrokerQuotaExhaustedError extends Error {
  constructor(readonly kind: BrokerQuotaKind) {
    super(BROKER_QUOTA_REFUSAL[kind]);
    this.name = "BrokerQuotaExhaustedError";
  }
}

/** 额度那一行写不进：调用的人没有管理员能力（行安全拦下，一行都没改）。 */
export class BrokerQuotaWriteRefusedError extends Error {
  constructor() {
    super("只有管理员可以改第三方应用的额度。");
    this.name = "BrokerQuotaWriteRefusedError";
  }
}

/** 迁移写下的默认。额度那一行读不到时（单元装配里没有迁移的库）用它，和迁移是同一组数。 */
const DEFAULTS: BrokerQuotaSettings = { callsPerDay: 2000, browsesPerDay: 200 };

export function createBrokerQuota(
  database: Database,
  options: { now?: () => Date; timeZone?: string } = {},
) {
  const now = options.now ?? (() => new Date());
  const timeZone = options.timeZone ?? "UTC";

  /** 现在是站点时区的哪一天，`YYYY-MM-DD`。 */
  const today = (): string =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now());

  /** 站点现在的上限，在调用人自己的帧里读（成员读得到团队行）。 */
  async function settings(): Promise<BrokerQuotaSettings> {
    const [row] = await database
      .select({
        callsPerDay: pluginBrokerQuota.callsPerDay,
        browsesPerDay: pluginBrokerQuota.browsesPerDay,
      })
      .from(pluginBrokerQuota)
      .where(eq(pluginBrokerQuota.tenantId, "team"))
      .limit(1);
    return row ?? DEFAULTS;
  }

  return {
    /**
     * 给 `userId` 今天这一类用掉一次。在本人的帧里写，所以落在本人名下。没超：加 1，`ok: true`；
     * 超了：不加，`ok: false` 带原话。
     */
    async take(
      userId: string,
      kind: BrokerQuotaKind,
    ): Promise<{ ok: true } | { ok: false; message: string }> {
      return runAsTenant(userId, async () => {
        const limits = await settings();
        const limit =
          kind === "call" ? limits.callsPerDay : limits.browsesPerDay;
        const taken = await database
          .insert(pluginBrokerUsage)
          .values({ tenantId: userId, day: today(), kind, count: 1 })
          .onConflictDoUpdate({
            target: [
              pluginBrokerUsage.tenantId,
              pluginBrokerUsage.day,
              pluginBrokerUsage.kind,
            ],
            set: { count: sql`${pluginBrokerUsage.count} + 1` },
            ...(limit > 0
              ? { setWhere: sql`${pluginBrokerUsage.count} < ${limit}` }
              : {}),
          })
          .returning({ count: pluginBrokerUsage.count });
        // 没有行返回：已经在上限上，upsert 的条件没让它加。
        return taken.length > 0
          ? { ok: true as const }
          : { ok: false as const, message: BROKER_QUOTA_REFUSAL[kind] };
      });
    },

    settings,

    /**
     * 改站点的上限，在管理员自己的帧里。行安全只放带能力的管理员写，别人一行都改不到，那时抛
     * {@link BrokerQuotaWriteRefusedError}。数要是非负整数，路由先验过，库里的 CHECK 兜底。
     */
    async update(input: BrokerQuotaSettings & { by?: string }): Promise<void> {
      const changed = await database
        .update(pluginBrokerQuota)
        .set({
          callsPerDay: input.callsPerDay,
          browsesPerDay: input.browsesPerDay,
          updatedBy: input.by ?? null,
          updatedAt: now(),
        })
        .where(eq(pluginBrokerQuota.tenantId, "team"))
        .returning({ tenantId: pluginBrokerQuota.tenantId });
      if (changed.length === 0) throw new BrokerQuotaWriteRefusedError();
    },
  };
}

export type BrokerQuota = ReturnType<typeof createBrokerQuota>;
