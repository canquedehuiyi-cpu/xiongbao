import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { mcpServers, mcpTools } from "../src/db/schema";
import { runAsTenant, withCapability } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 迁移 0003：团队版里每个人自己加的应用落在本人租户，平台额度按人计数，站点额度一行归团队。
 *
 * - `connector_stamp_insert` 放宽到「行印记等于当前本人」：本人能插入自己印记的服务器和工具行，
 *   服务器编号必须以 `own-` 开头；印记别人、印记 `team`（没有管理员能力）照旧被拒，别人读不到本人的行。
 * - `plugin_broker_usage` 按本人隔离：别人读不到、改不了、也印记不了。
 * - `plugin_broker_quota` 只有一行 `team`：成员都能读，只有带能力的管理员能写。
 *
 * 被拒的写按行断言而不是按错误：行安全对 UPDATE 答的是「没有这一行」，所以改别人的行成功返回、什么都没改。
 * INSERT 例外，WITH CHECK 直接拒绝，所以那几条用 `rejects`。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);

const suite = `oar-${randomUUID().slice(0, 8)}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
const admin = `${suite}-admin`;
/** 本人行的编号以 `own-` 开头（迁移 0003 的策略要求，存储层用 `own-<随机 UUID>`）。 */
const ownServer = `own-${randomUUID()}`;
const stampedB = `own-${randomUUID()}`;
/** 一行没有工具的本人服务器，用来试改名。 */
const renamed = `own-${randomUUID()}`;
const ownTool = "lookup";
/** Ids a member must not take: the shapes an administrator's, the catalogue's and a platform app's rows use. */
const squats = [
  `${suite}-custom-slug`,
  `team:${suite}`,
  `composio-${suite}`,
  `${suite}-own-later`,
];

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

/** 一个本人印记（或任意印记）的服务器行，字段只填必填的。 */
const serverRow = (id: string, tenantId: string) => ({
  id,
  tenantId,
  title: "Ledger",
  vendor: "Ledger Inc.",
  url: "https://ledger.example.test/mcp",
  provenance: "custom",
});

let releaseAdmin: () => Promise<void> = async () => {};

beforeAll(async () => {
  releaseAdmin = await seedAdministrator(database, admin);
  await asPlatform(() => seedPeople(database, [personA, personB]));
});

afterAll(async () => {
  try {
    await asPlatform(async () => {
      await database
        .delete(mcpServers)
        .where(
          or(
            inArray(mcpServers.id, [ownServer, stampedB, renamed, ...squats]),
            sql`${mcpServers.id} like ${`${suite}-%`}`,
          ),
        );
      await database.execute(
        sql`DELETE FROM plugin_broker_usage WHERE tenant_id IN (${personA}, ${personB})`,
      );
      await removePeople(database, [personA, personB]);
    });
    await releaseAdmin();
  } finally {
    await database.$client.close();
  }
});

describe("own apps: a person's server rows", () => {
  test("a person frame inserts a server row stamped with itself", async () => {
    await runAsTenant(personA, async () => {
      await database.insert(mcpServers).values(serverRow(ownServer, personA));
      await database
        .insert(mcpTools)
        .values({ serverId: ownServer, name: ownTool, tenantId: personA });
    });
    const rows = await runAsTenant(personA, async () =>
      database
        .select({ id: mcpServers.id, tenantId: mcpServers.tenantId })
        .from(mcpServers)
        .where(eq(mcpServers.id, ownServer)),
    );
    expect(rows).toEqual([{ id: ownServer, tenantId: personA }]);
  });

  test("a person frame cannot stamp another person", async () => {
    await expect(
      runAsTenant(personA, async () => {
        await database.insert(mcpServers).values(serverRow(stampedB, personB));
      }),
    ).rejects.toThrow();
    // 自己的服务器下也挂不了印记别人的工具。
    await expect(
      runAsTenant(personA, async () => {
        await database
          .insert(mcpTools)
          .values({ serverId: ownServer, name: "smuggled", tenantId: personB });
      }),
    ).rejects.toThrow();
    const left = await asPlatform(async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, stampedB)),
    );
    expect(left).toEqual([]);
  });

  test("a person's own server row takes an own- id and no other", async () => {
    // 不以 `own-` 开头的编号是管理员和平台的：成员先占下它，管理员以后就加不了。
    for (const id of squats) {
      await expect(
        runAsTenant(personA, async () => {
          await database.insert(mcpServers).values(serverRow(id, personA));
        }),
      ).rejects.toThrow();
    }
    const left = await asPlatform(async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(inArray(mcpServers.id, squats)),
    );
    expect(left).toEqual([]);
  });

  test("a person's own server row cannot be renamed onto another id", async () => {
    // 先插一行 own-，再把编号改成别人的：和直接插入一样是占位，编号一经写下就不变。
    // 一行还没有工具的服务器：有工具时，工具的外键本身就会挡住改名，测不到这一条。
    await runAsTenant(personA, async () => {
      await database.insert(mcpServers).values(serverRow(renamed, personA));
    });
    for (const id of squats) {
      await expect(
        runAsTenant(personA, async () => {
          await database
            .update(mcpServers)
            .set({ id })
            .where(eq(mcpServers.id, renamed));
        }),
      ).rejects.toThrow();
    }
    const rows = await asPlatform(async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(inArray(mcpServers.id, [renamed, ...squats])),
    );
    expect(rows).toEqual([{ id: renamed }]);
  });

  test("a person frame still cannot stamp team without the admin capability", async () => {
    const teamRow = `${suite}-team-row`;
    // 普通成员，和没带能力的管理员，都写不了团队行。
    for (const who of [personA, admin]) {
      await expect(
        runAsTenant(who, async () => {
          await database.insert(mcpServers).values(serverRow(teamRow, "team"));
        }),
      ).rejects.toThrow();
    }
    const left = await asPlatform(async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, teamRow)),
    );
    expect(left).toEqual([]);
  });

  test("another person cannot read the row", async () => {
    const servers = await runAsTenant(personB, async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, ownServer)),
    );
    expect(servers).toEqual([]);
    const tools = await runAsTenant(personB, async () =>
      database
        .select({ name: mcpTools.name })
        .from(mcpTools)
        .where(eq(mcpTools.serverId, ownServer)),
    );
    expect(tools).toEqual([]);
    // 管理员本人的身份也读不到：本人的行不是团队的。
    const asAdmin = await runAsTenant(admin, async () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, ownServer)),
    );
    expect(asAdmin).toEqual([]);
    // 而 A 自己读得到服务器和工具（第一条写下的）。
    const own = await runAsTenant(personA, async () =>
      database
        .select({ name: mcpTools.name })
        .from(mcpTools)
        .where(eq(mcpTools.serverId, ownServer)),
    );
    expect(own).toEqual([{ name: ownTool }]);
  });
});

/**
 * Run one raw statement in `frame` (holding the admin capability when `capable`) and return its rows.
 * Awaited inside the frame: Drizzle answers with a lazy builder, and `rejects` on one asserts nothing.
 */
const rowsAs = <T = unknown>(
  frame: string,
  query: SQL,
  capable = false,
): Promise<T[]> => {
  const work = async () =>
    Array.from((await database.execute(query)) as unknown as ArrayLike<T>);
  return runAsTenant(frame, () =>
    capable ? withCapability(frame, work) : work(),
  );
};

type UsageRow = { tenant_id: string; kind: string; count: number };

const usageOf = (frame: string, tenant: string) =>
  rowsAs<UsageRow>(
    frame,
    sql`SELECT tenant_id, kind, count FROM plugin_broker_usage WHERE tenant_id = ${tenant} ORDER BY kind`,
  );

describe("own apps: platform usage and the site quota", () => {
  test("usage rows are per person", async () => {
    await rowsAs(
      personA,
      sql`INSERT INTO plugin_broker_usage (day, kind, count) VALUES (current_date, 'call', 3)`,
    );
    expect(await usageOf(personA, personA)).toEqual([
      { tenant_id: personA, kind: "call", count: 3 },
    ]);
    expect(await usageOf(personB, personA)).toEqual([]);

    // B 改不了 A 的计数（行安全答「没有这一行」），也印记不了 A。
    expect(
      await rowsAs(
        personB,
        sql`UPDATE plugin_broker_usage SET count = 0 WHERE tenant_id = ${personA} RETURNING tenant_id`,
      ),
    ).toEqual([]);
    await expect(
      rowsAs(
        personB,
        sql`INSERT INTO plugin_broker_usage (tenant_id, day, kind, count) VALUES (${personA}, current_date, 'browse', 1)`,
      ),
    ).rejects.toThrow();
    expect(await usageOf(personA, personA)).toEqual([
      { tenant_id: personA, kind: "call", count: 3 },
    ]);

    // 计数只有两种。
    await expect(
      rowsAs(
        personA,
        sql`INSERT INTO plugin_broker_usage (day, kind, count) VALUES (current_date, 'other', 1)`,
      ),
    ).rejects.toThrow();
  });

  test("quota row is readable by members and writable only by an admin with the capability", async () => {
    type QuotaRow = {
      tenant_id: string;
      calls_per_day: number;
      browses_per_day: number;
    };
    const read = (frame: string) =>
      rowsAs<QuotaRow>(
        frame,
        sql`SELECT tenant_id, calls_per_day, browses_per_day FROM plugin_broker_quota`,
      );
    const setCalls = async (frame: string, calls: number, capable: boolean) =>
      (
        await rowsAs(
          frame,
          sql`UPDATE plugin_broker_quota SET calls_per_day = ${calls}, updated_by = ${frame}, updated_at = now() WHERE tenant_id = 'team' RETURNING tenant_id`,
          capable,
        )
      ).length;

    const defaults = [
      { tenant_id: "team", calls_per_day: 2000, browses_per_day: 200 },
    ];
    expect(await read(personA)).toEqual(defaults);
    expect(await read(personB)).toEqual(defaults);

    // 成员，和没带能力的管理员：改了零行。
    expect(await setCalls(personA, 1, false)).toBe(0);
    expect(await setCalls(admin, 1, false)).toBe(0);
    expect(await read(personA)).toEqual(defaults);

    // 成员也加不了第二行。
    await expect(
      rowsAs(
        personA,
        sql`INSERT INTO plugin_broker_quota (tenant_id, calls_per_day) VALUES (${personA}, 1)`,
      ),
    ).rejects.toThrow();

    try {
      expect(await setCalls(admin, 1999, true)).toBe(1);
      expect(await read(personA)).toEqual([
        { tenant_id: "team", calls_per_day: 1999, browses_per_day: 200 },
      ]);
    } finally {
      await rowsAs(
        admin,
        sql`UPDATE plugin_broker_quota SET calls_per_day = 2000, updated_by = NULL, updated_at = NULL WHERE tenant_id = 'team'`,
        true,
      );
    }
    expect(await read(personA)).toEqual(defaults);
  });
});
