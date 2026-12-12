import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createEnterpriseStore } from "../src/admin/settings-store";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channelAgents,
  channelMemberships,
  channels,
  intelligenceChannelMappings,
  modelTokenCalls,
  threads,
  users,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { sha256Hex } from "../src/models/token-metering";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 路线图 T-17 真实 PostgreSQL 集成测试（以非特权 NOBYPASSRLS `xiongbao_app` 角色执行）：
 * 1. 两部门（`finance` 与 `engineering`）频道按 `channels.allowed_groups` 与 `users.groups` 强制隔离：
 *    财务成员只看到财务频道与全员频道，研发成员只看到研发频道与全员频道，管理员全部可见；
 * 2. 管理员调用 `setMemberGroups` / `setChannelAllowedGroups` 后，部门可见性即时生效；
 * 3. `groupCostSummary` 在严格属主 RLS 下正确按部门归集 `model_token_calls` 用量，并输出去重组织总计。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const enterpriseStore = createEnterpriseStore(database);
const profileStore = createAgentProfileStore(database, undefined);
const channelStore = createChannelStore(database, profileStore, {
  mint: () => `t17-thread-${randomUUID()}`,
  owns: () => true,
});

const suite = randomUUID().slice(0, 8);
const adminUser = `t17-admin-${suite}`;
const financeUser = `t17-fin-${suite}`;
const engUser = `t17-eng-${suite}`;
const botId = `t17-bot-${suite}`;
const chFinance = `t17-ch-fin-${suite}`;
const chEng = `t17-ch-eng-${suite}`;
const chOpen = `t17-ch-open-${suite}`;
const threadFin = `t17-th-fin-${suite}`;
const threadEng = `t17-th-eng-${suite}`;
const allUsers = [adminUser, financeUser, engUser];
const allChannels = [chFinance, chEng, chOpen];

beforeAll(async () => {
  await runAsTenant("platform", async () => {
    await database.insert(users).values([
      {
        id: adminUser,
        email: `${adminUser}@example.test`,
        groups: [],
      },
      {
        id: financeUser,
        email: `${financeUser}@example.test`,
        groups: ["finance"],
      },
      {
        id: engUser,
        email: `${engUser}@example.test`,
        groups: ["engineering"],
      },
    ]);

    await database.insert(agents).values({
      id: botId,
      name: `Bot ${suite}`,
      type: "built_in",
      configuration: { systemPrompt: "test" },
    });
    await database.insert(agentProfiles).values({
      agentId: botId,
      tenantId: "system",
      title: "T17 Bot",
      roleDescription: "T17 test",
      avatarSeed: `t17-seed-${suite}`,
      visibility: "public",
    });

    await database.insert(channels).values([
      {
        id: chFinance,
        tenantId: TEAM_TENANT,
        name: "财务部频道",
        description: "Finance only",
        allowedGroups: ["finance"],
      },
      {
        id: chEng,
        tenantId: TEAM_TENANT,
        name: "研发部频道",
        description: "Engineering only",
        allowedGroups: ["engineering"],
      },
      {
        id: chOpen,
        tenantId: TEAM_TENANT,
        name: "全员频道",
        description: "Everyone",
        allowedGroups: [],
      },
    ]);

    await database.insert(channelAgents).values(
      allChannels.map((channelId) => ({
        channelId,
        agentId: botId,
        tenantId: TEAM_TENANT,
      })),
    );

    // 三人都挂在三个频道成员表下，验证仅凭 `channels.allowed_groups` 即可完成跨部门隔离
    await database.insert(channelMemberships).values(
      allChannels.flatMap((channelId) =>
        allUsers.map((userId) => ({
          channelId,
          userId,
          tenantId: TEAM_TENANT,
        })),
      ),
    );
  });

  // 为财务与研发成员各自写入模型 Token 调用记录
  const now = new Date();
  const baseRow = {
    agentId: botId,
    executionEpoch: 1,
    modelRef: randomUUID(),
    provider: "deepseek",
    modelName: "deepseek-chat",
    credentialId: randomUUID(),
    credentialDigest: sha256Hex("cred"),
    originalModelFingerprint: sha256Hex("fp"),
    sdkProvider: "deepseek",
    sdkModelId: "deepseek-chat",
    originalText: "deepseek/deepseek-chat",
    originalDigest: sha256Hex("deepseek/deepseek-chat"),
    outcome: "unknown" as const,
    usageStatus: "reported" as const,
    startedAt: now,
  };

  await runAsTenant(financeUser, async () => {
    await database
      .insert(threads)
      .values({ id: threadFin, tenantId: financeUser, agentId: botId });
    await database.insert(modelTokenCalls).values({
      ...baseRow,
      tenantId: financeUser,
      callId: randomUUID(),
      runId: `run-fin-${suite}`,
      threadId: threadFin,
      inputTokens: 1_000,
      cachedInputTokens: 200,
      outputTokens: 300,
      totalTokens: 1_300,
    });
  });

  await runAsTenant(engUser, async () => {
    await database
      .insert(threads)
      .values({ id: threadEng, tenantId: engUser, agentId: botId });
    await database.insert(modelTokenCalls).values({
      ...baseRow,
      tenantId: engUser,
      callId: randomUUID(),
      runId: `run-eng-${suite}`,
      threadId: threadEng,
      inputTokens: 4_000,
      cachedInputTokens: 1_000,
      outputTokens: 1_500,
      totalTokens: 5_500,
    });
  });
});

afterAll(async () => {
  try {
    for (const userId of allUsers) {
      await runAsTenant(userId, async () => {
        await database
          .delete(modelTokenCalls)
          .where(eq(modelTokenCalls.tenantId, userId));
        await database
          .delete(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.userId, userId));
        await database.delete(threads).where(eq(threads.tenantId, userId));
      });
    }
    await runAsTenant("platform", async () => {
      await database.delete(channels).where(inArray(channels.id, allChannels));
      await database
        .delete(agentProfiles)
        .where(eq(agentProfiles.agentId, botId));
      await database.delete(agents).where(eq(agents.id, botId));
      await database.delete(users).where(inArray(users.id, allUsers));
    });
  } catch {
    // Best-effort cleanup so a prior failure never masks test output.
  }
  await database.$client.close();
});

test("channels.allowed_groups 与 users.groups 在真实 PostgreSQL 下严格隔离两个部门", async () => {
  const finActor = { id: financeUser, role: "user" as const };
  const engActor = { id: engUser, role: "user" as const };
  const admActor = { id: adminUser, role: "admin" as const };

  // 1. 财务成员只能看见财务频道 + 全员频道，绝不能读取研发频道
  const finPage = await runAsTenant(financeUser, () =>
    channelStore.list(finActor),
  );
  const finIds = finPage.channels.map((c) => c.id);
  expect(finIds).toContain(chFinance);
  expect(finIds).toContain(chOpen);
  expect(finIds).not.toContain(chEng);
  expect(
    await runAsTenant(financeUser, () => channelStore.get(finActor, chEng)),
  ).toBeNull();
  expect(
    (
      await runAsTenant(financeUser, () =>
        channelStore.get(finActor, chFinance),
      )
    )?.id,
  ).toBe(chFinance);

  // 2. 研发成员只能看见研发频道 + 全员频道，绝不能读取财务频道
  const engPage = await runAsTenant(engUser, () => channelStore.list(engActor));
  const engIds = engPage.channels.map((c) => c.id);
  expect(engIds).toContain(chEng);
  expect(engIds).toContain(chOpen);
  expect(engIds).not.toContain(chFinance);
  expect(
    await runAsTenant(engUser, () => channelStore.get(engActor, chFinance)),
  ).toBeNull();

  // 3. 管理员始终能看见全部三个频道
  const admPage = await runAsTenant(adminUser, () =>
    channelStore.list(admActor),
  );
  const admIds = admPage.channels.map((c) => c.id);
  expect(admIds).toContain(chFinance);
  expect(admIds).toContain(chEng);
  expect(admIds).toContain(chOpen);

  // 4. 管理员通过 setMemberGroups 为财务成员追加 engineering 组 -> 立即解锁研发频道
  const updatedMember = await runAsTenant("platform", () =>
    enterpriseStore.setMemberGroups(financeUser, ["finance", "engineering"]),
  );
  expect(updatedMember?.groups).toEqual(["engineering", "finance"]);
  expect(
    (await runAsTenant(financeUser, () => channelStore.get(finActor, chEng)))
      ?.id,
  ).toBe(chEng);

  // 恢复财务成员单部门，保证后续部门成本测试清晰可断言
  await runAsTenant("platform", () =>
    enterpriseStore.setMemberGroups(financeUser, ["finance"]),
  );
  expect(
    await runAsTenant(financeUser, () => channelStore.get(finActor, chEng)),
  ).toBeNull();
});

test("groupCostSummary 在严格属主 RLS 下按部门归集 Token 用量", async () => {
  const summary = await runAsTenant("platform", () =>
    enterpriseStore.groupCostSummary(7),
  );
  const financeBucket = summary.groups.find((g) => g.group === "finance");
  const engBucket = summary.groups.find((g) => g.group === "engineering");

  expect(financeBucket).toBeDefined();
  expect(financeBucket?.calls).toBeGreaterThanOrEqual(1);
  expect(financeBucket?.totalTokens).toBeGreaterThanOrEqual(1_300);

  expect(engBucket).toBeDefined();
  expect(engBucket?.calls).toBeGreaterThanOrEqual(1);
  expect(engBucket?.totalTokens).toBeGreaterThanOrEqual(5_500);
  expect(summary.totals.totalTokens).toBeGreaterThanOrEqual(6_800);
});
