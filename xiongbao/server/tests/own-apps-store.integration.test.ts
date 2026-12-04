import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  credentials,
  mcpServers,
  pluginGrants,
} from "../src/db/schema";
import {
  CustomServerRefusedError,
  createPluginStore,
  PresetExistsError,
  ServerNotFoundError,
  ServerWriteRefusedError,
} from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { createAdminRequest, seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 每人自己配自己的应用（团队版）的存储层：成员写的是本人印记的行，别人的行读不到就是不存在。
 *
 * - 成员从目录添加、按地址添加，落在本人租户，编号是 `own-<随机 UUID>`，不含任何人的编号；
 *   两个人加同一个目录条目各得一行，互相看不见。
 * - 管理员不说就加成站点预置（团队行），说 `own` 才加给自己；目录条目已有预置时，谁都不能再加自己的一份。
 * - 令牌、登录方式、刷新、删除：本人的行只有主人能动，团队行只有带能力的管理员能动，
 *   别人的行一律「找不到这个应用」，库里什么都不变。
 * - 删本人的行只撤本人员工的授予，预置和别人的东西不动。
 *
 * 厂商一个都不连：`fetch` 换成答 500 的替身，添加时的那次刷新失败只记在 `lastError` 里。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const suite = `oas-${randomUUID().slice(0, 8)}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
const admin = `${suite}-admin`;
const people = [personA, personB];
const botA = `${suite}-bot-a`;
const botB = `${suite}-bot-b`;
/** 管理员按地址加的团队行（站点预置），成员试着去写它。 */
const teamCustom = `${suite}-team`;

/** 一个不需要凭据的目录条目：两位成员都加成自己的。 */
const freeEntry = "deepwiki";
/** 用部署令牌的目录条目：主人存令牌。 */
const tokenEntry = "parallel-authenticated";
/** 按个人授权、要登录方式的目录条目：主人存登录方式。 */
const oauthEntry = "notion";
/** 管理员加成站点预置的目录条目。 */
const presetEntry = "aws-knowledge";
/** 管理员加给自己的目录条目。 */
const adminOwnEntry = "cloudflare-docs";
/** 这一组可能写下的团队行；加给自己的那条要是错写成了预置，也一并清掉。 */
const teamRows = [`team:${presetEntry}`, `team:${adminOwnEntry}`, teamCustom];

const auditStore = createAuditStore(database);
const vault = createCredentialStore(database);
const store = createPluginStore({
  database,
  auditStore,
  credentials: vault,
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async () => ({ text: "[vendor not reached]", isError: false }),
  // 自定义地址的刷新过外发检查：每个名字都答一个公网地址，让检查留在路上。
  outboundLookup: async () => [{ address: "93.184.216.34", family: 4 }],
});

const adminRequest = createAdminRequest(database);
const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);
const as = <T>(person: string, work: () => Promise<T>) =>
  runAsTenant(person, work);
const realFetch = globalThis.fetch;
let releaseAdmin: (() => Promise<void>) | undefined;

/** 一行服务器在库里的样子，按平台身份读，谁都不挡。 */
const serverRow = (id: string) =>
  asPlatform(async () => {
    const [row] = await database
      .select({
        id: mcpServers.id,
        tenantId: mcpServers.tenantId,
        catalogueKey: mcpServers.catalogueKey,
        credentialId: mcpServers.credentialId,
        url: mcpServers.url,
        lastError: mcpServers.lastError,
        toolsRefreshedAt: mcpServers.toolsRefreshedAt,
      })
      .from(mcpServers)
      .where(eq(mcpServers.id, id));
    return row ?? null;
  });

/** 一个人名下某个目录条目的行。 */
const ownRowsOf = (tenant: string, key: string) =>
  asPlatform(() =>
    database
      .select({ id: mcpServers.id, tenantId: mcpServers.tenantId })
      .from(mcpServers)
      .where(
        and(eq(mcpServers.tenantId, tenant), eq(mcpServers.catalogueKey, key)),
      ),
  );

/** 一条凭据在库里的样子。 */
const credentialRow = (id: string) =>
  asPlatform(async () => {
    const [row] = await database
      .select({
        id: credentials.id,
        tenantId: credentials.tenantId,
        kind: credentials.kind,
        revokedAt: credentials.revokedAt,
      })
      .from(credentials)
      .where(eq(credentials.id, id));
    return row ?? null;
  });

const grantsOn = (agentId: string) =>
  asPlatform(() =>
    database
      .select({ ref: pluginGrants.ref, tenantId: pluginGrants.tenantId })
      .from(pluginGrants)
      .where(eq(pluginGrants.agentId, agentId)),
  );

/** 一个写操作被拒时抛的是什么（没被拒答 null）。 */
async function thrown(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return null;
}

/** 四个写操作，对一个编号，以 `who` 的身份各试一次，答各自抛的错误。 */
async function everyWrite(who: string, serverId: string) {
  const by = `${who}@example.test`;
  return {
    token: await thrown(() =>
      as(who, () =>
        store.replaceServerToken({ serverId, token: `sk-${suite}-x`, by }),
      ),
    ),
    oauthClient: await thrown(() =>
      as(who, () =>
        store.registerOAuthClient({
          serverId,
          client: { clientId: `${suite}-client`, clientSecret: "secret" },
          by,
        }),
      ),
    ),
    refresh: await thrown(() =>
      as(who, () => store.refreshTools(serverId, who)),
    ),
    remove: await thrown(() => as(who, () => store.removeServer(serverId, by))),
  };
}

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmin = await seedAdministrator(database, admin);
  await asPlatform(async () => {
    await seedPeople(database, people);
    await database.insert(agents).values(
      [
        [botA, personA],
        [botB, personB],
      ].map(([id, owner]) => ({
        id: id as string,
        tenantId: owner as string,
        name: "Desk",
        type: "built_in" as const,
        configuration: {},
      })),
    );
    await database.insert(agentProfiles).values(
      [
        [botA, personA],
        [botB, personB],
      ].map(([agentId, owner]) => ({
        agentId: agentId as string,
        tenantId: owner as string,
        ownerUserId: owner as string,
        title: "Desk",
        roleDescription: "Answers questions.",
        avatarSeed: "seed",
        visibility: "private" as const,
      })),
    );
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  try {
    await asPlatform(async () => {
      await database.delete(agents).where(inArray(agents.id, [botA, botB]));
      await database
        .delete(mcpServers)
        .where(
          or(
            inArray(mcpServers.tenantId, [...people, admin]),
            inArray(mcpServers.id, teamRows),
          ),
        );
      await database
        .delete(credentials)
        .where(
          or(
            inArray(credentials.tenantId, [...people, admin]),
            and(
              eq(credentials.tenantId, "team"),
              inArray(credentials.provider, [presetEntry, teamCustom]),
            ),
          ),
        );
      await removePeople(database, people);
    });
    await releaseAdmin?.();
  } finally {
    await database.$client.close();
  }
});

describe("own apps: a member's rows are their own", () => {
  test("a member adds a catalogue entry as their own row", async () => {
    const added = await as(personA, () =>
      store.addServer({ key: freeEntry, by: `${personA}@example.test` }),
    );
    expect(added.id.startsWith("own-")).toBeTrue();
    expect(added.id).not.toContain(personA);
    expect(added.catalogueKey).toBe(freeEntry);
    expect((await serverRow(added.id))?.tenantId).toBe(personA);

    // A 自己看得到，B 看不到。
    const mine = await as(personA, () => store.listServers());
    expect(mine.map((server) => server.id)).toContain(added.id);
    const theirs = await as(personB, () => store.listServers());
    expect(theirs.map((server) => server.id)).not.toContain(added.id);

    // 是 A 的，不是 B 的。
    expect(await as(personA, () => store.ownsServer(added.id))).toBeTrue();
    expect(await as(personB, () => store.ownsServer(added.id))).toBeFalse();
  });

  test("two members add the same catalogue entry", async () => {
    const [first] = await ownRowsOf(personA, freeEntry);
    const fromB = await as(personB, () =>
      store.addServer({ key: freeEntry, by: `${personB}@example.test` }),
    );
    expect(fromB.id.startsWith("own-")).toBeTrue();
    expect(fromB.id).not.toBe(first?.id);
    expect((await serverRow(fromB.id))?.tenantId).toBe(personB);

    // 再加一次是同一行：一个人一个目录条目只有一份。
    const again = await as(personA, () =>
      store.addServer({ key: freeEntry, by: `${personA}@example.test` }),
    );
    expect(again.id).toBe(first?.id ?? "");
    expect(await ownRowsOf(personA, freeEntry)).toHaveLength(1);
    expect(await ownRowsOf(personB, freeEntry)).toHaveLength(1);
  });

  test("a member adds a custom server as their own row", async () => {
    const added = await as(personA, () =>
      store.addCustomServer({
        id: `${suite}-ledger`,
        title: "Ledger",
        url: "https://ledger.vendor.example/mcp",
        by: `${personA}@example.test`,
      }),
    );
    expect(added.id.startsWith("own-")).toBeTrue();
    expect(added.id).not.toContain(personA);
    expect((await serverRow(added.id))?.tenantId).toBe(personA);
    const theirs = await as(personB, () => store.listServers());
    expect(theirs.map((server) => server.id)).not.toContain(added.id);
  });

  test("an admin adds a preset by default and an own row with target own", async () => {
    const preset = await adminRequest(admin, () =>
      store.addServer({ key: presetEntry, by: `${admin}@example.test` }),
    );
    expect(preset.id).toBe(`team:${presetEntry}`);
    expect((await serverRow(preset.id))?.tenantId).toBe("team");

    const own = await adminRequest(admin, () =>
      store.addServer({
        key: adminOwnEntry,
        by: `${admin}@example.test`,
        target: "own",
      }),
    );
    expect(own.id.startsWith("own-")).toBeTrue();
    expect(own.id).not.toContain(admin);
    expect((await serverRow(own.id))?.tenantId).toBe(admin);
    expect(await adminRequest(admin, () => store.ownsServer(own.id))).toBe(
      true,
    );
    // 预置是团队的，不是管理员本人的。
    expect(await adminRequest(admin, () => store.ownsServer(preset.id))).toBe(
      false,
    );

    // 按地址添加也一样：不说就是预置。
    const custom = await adminRequest(admin, () =>
      store.addCustomServer({
        id: teamCustom,
        title: "Ledger API",
        url: "https://ledger.vendor.example/mcp",
        by: `${admin}@example.test`,
      }),
    );
    expect(custom.id).toBe(teamCustom);
    expect((await serverRow(teamCustom))?.tenantId).toBe("team");
  });

  test("a preset added by address cannot take a name beginning own-", async () => {
    // `own-` 只留给每个人自己添加的行：外发检查、只认站点预置的读法、删应用时找谁还在用，都按它认本人行。
    const id = `own-${suite}`;
    const refused = await thrown(() =>
      adminRequest(admin, () =>
        store.addCustomServer({
          id,
          title: "Not mine",
          url: "https://not-mine.vendor.example/mcp",
          by: `${admin}@example.test`,
          target: "preset",
        }),
      ),
    );
    expect(refused).toBeInstanceOf(CustomServerRefusedError);
    expect((refused as Error).message).toBe(
      `以 own- 开头的名字留给每个人自己添加的应用，${id} 不能用作站点预置的名字。请换一个。`,
    );
    expect(await serverRow(id)).toBeNull();
  });

  test("a member cannot add a preset", async () => {
    for (const work of [
      () =>
        store.addServer({
          key: "microsoft-learn",
          by: `${personA}@example.test`,
          target: "preset",
        }),
      () =>
        store.addCustomServer({
          id: `${suite}-member-preset`,
          title: "Mine",
          url: "https://mine.vendor.example/mcp",
          by: `${personA}@example.test`,
          target: "preset",
        }),
    ]) {
      expect(await thrown(() => as(personA, work))).toBeInstanceOf(
        ServerWriteRefusedError,
      );
    }
    expect(await serverRow("team:microsoft-learn")).toBeNull();
    expect(await serverRow(`${suite}-member-preset`)).toBeNull();
  });

  test("adding own when a preset exists is refused", async () => {
    const refused = await thrown(() =>
      as(personA, () =>
        store.addServer({ key: presetEntry, by: `${personA}@example.test` }),
      ),
    );
    expect(refused).toBeInstanceOf(PresetExistsError);
    expect((refused as Error).message).toBe(
      "站点已经提供了这个应用，直接装给员工就行。",
    );
    expect(await ownRowsOf(personA, presetEntry)).toEqual([]);
    // 管理员说 own 也一样。
    expect(
      await thrown(() =>
        adminRequest(admin, () =>
          store.addServer({
            key: presetEntry,
            by: `${admin}@example.test`,
            target: "own",
          }),
        ),
      ),
    ).toBeInstanceOf(PresetExistsError);
    expect(await ownRowsOf(admin, presetEntry)).toEqual([]);
  });
});

describe("own apps: only the owner writes an own row, and nobody else can tell it is there", () => {
  test("the owner stores a token and a login on their own row, sealed to themselves", async () => {
    const withToken = await as(personA, () =>
      store.addServer({ key: tokenEntry, by: `${personA}@example.test` }),
    );
    const replaced = await as(personA, () =>
      store.replaceServerToken({
        serverId: withToken.id,
        token: `sk-${suite}-a`,
        by: `${personA}@example.test`,
      }),
    );
    expect(replaced.id).toBe(withToken.id);
    expect(replaced.hasCredential).toBeTrue();
    const tokenId = (await serverRow(withToken.id))?.credentialId ?? "";
    expect(await credentialRow(tokenId)).toMatchObject({
      tenantId: personA,
      kind: "mcp",
      revokedAt: null,
    });

    const withLogin = await as(personA, () =>
      store.addServer({ key: oauthEntry, by: `${personA}@example.test` }),
    );
    await as(personA, () =>
      store.registerOAuthClient({
        serverId: withLogin.id,
        client: { clientId: `${suite}-client-a`, clientSecret: "secret" },
        by: `${personA}@example.test`,
      }),
    );
    const clientId = (await serverRow(withLogin.id))?.credentialId ?? "";
    expect(await credentialRow(clientId)).toMatchObject({
      tenantId: personA,
      kind: "mcp_oauth_client",
      revokedAt: null,
    });
  });

  test("a member cannot touch another member's row", async () => {
    const [withToken] = await ownRowsOf(personA, tokenEntry);
    const [withLogin] = await ownRowsOf(personA, oauthEntry);
    for (const id of [withToken?.id ?? "", withLogin?.id ?? ""]) {
      const before = await serverRow(id);
      expect(before).not.toBeNull();
      const refused = await everyWrite(personB, id);
      for (const error of Object.values(refused)) {
        expect(error).toBeInstanceOf(ServerNotFoundError);
        expect((error as Error).message).toBe("找不到这个应用。");
      }
      // 行、令牌、登录方式都原样。
      expect(await serverRow(id)).toEqual(before);
      expect(await credentialRow(before?.credentialId ?? "")).toMatchObject({
        tenantId: personA,
        revokedAt: null,
      });
    }
    // B 名下也没多出什么。
    expect(
      await asPlatform(() =>
        database
          .select({ id: credentials.id })
          .from(credentials)
          .where(
            and(
              eq(credentials.tenantId, personB),
              sql`${credentials.kind}::text in ('mcp', 'mcp_oauth_client')`,
            ),
          ),
      ),
    ).toEqual([]);
  });

  test("a member cannot write a team row", async () => {
    // 管理员先给团队行存一个令牌，看成员动不动得了它。
    await adminRequest(admin, () =>
      store.replaceServerToken({
        serverId: teamCustom,
        token: `sk-${suite}-team`,
        by: `${admin}@example.test`,
      }),
    );
    const before = await serverRow(teamCustom);
    expect(before?.credentialId).toBeTruthy();
    const refused = await everyWrite(personA, teamCustom);
    for (const error of Object.values(refused)) {
      expect(error).toBeInstanceOf(ServerWriteRefusedError);
    }
    expect(await serverRow(teamCustom)).toEqual(before);
    expect(await credentialRow(before?.credentialId ?? "")).toMatchObject({
      tenantId: "team",
      revokedAt: null,
    });
    // 成员也不是团队行的主人。
    expect(await as(personA, () => store.ownsServer(teamCustom))).toBeFalse();
  });

  test("removing an own row leaves presets and other people untouched", async () => {
    const [rowA] = await ownRowsOf(personA, freeEntry);
    const [rowB] = await ownRowsOf(personB, freeEntry);
    const ref = `${freeEntry}/search`;
    await asPlatform(() =>
      database.insert(pluginGrants).values([
        { tenantId: personA, kind: "mcp", ref, agentId: botA },
        { tenantId: personB, kind: "mcp", ref, agentId: botB },
      ]),
    );

    await as(personA, () =>
      store.removeServer(rowA?.id ?? "", `${personA}@example.test`),
    );

    // A 的行和 A 员工的授予没了。
    expect(await serverRow(rowA?.id ?? "")).toBeNull();
    expect(await grantsOn(botA)).toEqual([]);
    // B 的行、B 员工的授予、站点预置都还在。
    expect((await serverRow(rowB?.id ?? ""))?.tenantId).toBe(personB);
    expect(await grantsOn(botB)).toEqual([{ ref, tenantId: personB }]);
    expect((await serverRow(`team:${presetEntry}`))?.tenantId).toBe("team");
    expect((await serverRow(teamCustom))?.tenantId).toBe("team");
  });

  test("the owner's token goes with their own row", async () => {
    const [withToken] = await ownRowsOf(personA, tokenEntry);
    const tokenId = (await serverRow(withToken?.id ?? ""))?.credentialId ?? "";
    await as(personA, () =>
      store.removeServer(withToken?.id ?? "", `${personA}@example.test`),
    );
    expect(await serverRow(withToken?.id ?? "")).toBeNull();
    expect((await credentialRow(tokenId))?.revokedAt).not.toBeNull();
  });
});
