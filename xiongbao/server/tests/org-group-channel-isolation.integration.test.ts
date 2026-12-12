import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import postgres from "postgres";
import { createEnterpriseStore } from "../src/admin/settings-store";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  CHANNEL_ACTIVITY_TOPIC,
  type ChannelActivityEvent,
} from "../src/channels/events";
import {
  ChannelNotFoundError,
  createChannelStore,
} from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channelAgents,
  channelMemberships,
  channels,
  generatedMedia,
  intelligenceChannelMappings,
  modelTokenCalls,
  revokedAccess,
  routines,
  threads,
  users,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { createMediaStore } from "../src/media/store";
import { sha256Hex } from "../src/models/token-metering";
import { createRoutineStore } from "../src/routines/store";
import { runAsTenant } from "../src/tenant/context";
import { createConversationSidebar } from "../src/threads/sidebar";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 路线图 T-17 真实 PostgreSQL 集成测试（以非特权 NOBYPASSRLS `xiongbao_app` 角色执行）：
 * 1. 两部门（`finance` 与 `engineering`）频道按 `channels.allowed_groups` 与 `users.groups` 强制隔离：
 *    财务成员只看到财务频道与全员频道，研发成员只看到研发频道与全员频道，管理员全部可见；
 * 2. 频道实时事件广播（`recordActivity` -> `CHANNEL_ACTIVITY_TOPIC`）、侧栏、生成媒体及定时任务元数据均按
 *    `allowed_groups` 隔离，不会向被排除的研发成员泄漏财务频道标题或消息预览；
 * 3. `activeUserCount()` 排除 `revoked_access` 中已停用/封禁的成员，避免离职替换误触发席位超限；
 * 4. `groupCostSummary` 在严格属主 RLS 下按大小写不敏感合并同名部门并保留未知用量 `null` 与完备性语义。
 */

const databaseUrl = testDatabaseUrl();
const database = createDatabase(databaseUrl, TEST_POOL);
const enterpriseStore = createEnterpriseStore(database);
const profileStore = createAgentProfileStore(database, undefined);
const channelStore = createChannelStore(database, profileStore, {
  mint: () => `t17-thread-${randomUUID()}`,
  owns: () => true,
});
const mediaStore = createMediaStore(database);
const routineStore = createRoutineStore(database);

const suite = randomUUID().slice(0, 8);
const adminUser = `t17-admin-${suite}`;
const financeUser = `t17-fin-${suite}`;
const financeUpperUser = `t17-fin2-${suite}`;
const engUser = `t17-eng-${suite}`;
const unknownUsageUser = `t17-unk-${suite}`;
const unknownGroup = `legal-${suite}`;
const revokedUser = `t17-rev-${suite}`;
const revokedEmail = `${revokedUser}@example.test`;
const botId = `t17-bot-${suite}`;
const chFinance = `t17-ch-fin-${suite}`;
const chEng = `t17-ch-eng-${suite}`;
const chOpen = `t17-ch-open-${suite}`;
const threadFin = `t17-th-fin-${suite}`;
const threadFin2 = `t17-th-fin2-${suite}`;
const threadEng = `t17-th-eng-${suite}`;
const threadUnk = `t17-th-unk-${suite}`;
const allUsers = [
  adminUser,
  financeUser,
  financeUpperUser,
  engUser,
  unknownUsageUser,
  revokedUser,
];
const channelUsers = [adminUser, financeUser, engUser];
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
        id: financeUpperUser,
        email: `${financeUpperUser}@example.test`,
        // 故意使用不同大小写验证成本归集按大小写不敏感合并为同一部门桶
        groups: ["Finance"],
      },
      {
        id: engUser,
        email: `${engUser}@example.test`,
        groups: ["engineering"],
      },
      {
        id: unknownUsageUser,
        email: `${unknownUsageUser}@example.test`,
        groups: [unknownGroup],
      },
      {
        id: revokedUser,
        email: revokedEmail,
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

    // 三人都挂在三个频道成员表下，验证仅凭 `channels.allowed_groups` 即可完成跨部门读/写/事件隔离
    await database.insert(channelMemberships).values(
      allChannels.flatMap((channelId) =>
        channelUsers.map((userId) => ({
          channelId,
          userId,
          tenantId: TEAM_TENANT,
        })),
      ),
    );
  });

  // 为财务（两名大小写不同拼写成员）与研发成员各自写入模型 Token 调用记录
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
    outcome: "completed" as const,
    usageStatus: "reported" as const,
    receiptText: '{"usage":{"total_tokens":1}}',
    receiptDigest: sha256Hex('{"usage":{"total_tokens":1}}'),
    startedAt: now,
    observedAt: now,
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

  await runAsTenant(financeUpperUser, async () => {
    await database
      .insert(threads)
      .values({ id: threadFin2, tenantId: financeUpperUser, agentId: botId });
    await database.insert(modelTokenCalls).values({
      ...baseRow,
      tenantId: financeUpperUser,
      callId: randomUUID(),
      runId: `run-fin2-${suite}`,
      threadId: threadFin2,
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 200,
      totalTokens: 700,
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

  await runAsTenant(unknownUsageUser, async () => {
    await database
      .insert(threads)
      .values({ id: threadUnk, tenantId: unknownUsageUser, agentId: botId });
    await database.insert(modelTokenCalls).values({
      ...baseRow,
      tenantId: unknownUsageUser,
      callId: randomUUID(),
      runId: `run-unk-${suite}`,
      threadId: threadUnk,
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      totalTokens: null,
    });
  });
});

afterAll(async () => {
  try {
    for (const userId of allUsers) {
      await runAsTenant(userId, async () => {
        await database.delete(routines).where(eq(routines.ownerUserId, userId));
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
      await database
        .delete(generatedMedia)
        .where(inArray(generatedMedia.tenantId, allUsers));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, revokedEmail));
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

test("channels.allowed_groups 与 users.groups 在读/写/实时事件广播上严格隔离两个部门", async () => {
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

  // 2. 研发成员只能看见研发频道 + 全员频道，绝不能读取财务频道或向其写入动态
  const engPage = await runAsTenant(engUser, () => channelStore.list(engActor));
  const engIds = engPage.channels.map((c) => c.id);
  expect(engIds).toContain(chEng);
  expect(engIds).toContain(chOpen);
  expect(engIds).not.toContain(chFinance);
  expect(
    await runAsTenant(engUser, () => channelStore.get(engActor, chFinance)),
  ).toBeNull();
  await expect(
    runAsTenant(engUser, () =>
      channelStore.recordActivity(engActor, chFinance, {
        text: "越权探测消息",
        agentId: null,
        at: new Date(),
      }),
    ),
  ).rejects.toBeInstanceOf(ChannelNotFoundError);

  // 2b. 对话侧栏（GET /api/channels/:channelId/sidebar）同样强制部门隔离
  const sidebar = createConversationSidebar({
    database,
    runtime: "cloud",
    deploymentModelLabel: null,
    contextWindowFor: async () => undefined,
    meteringTenants: async () => new Map(),
  });
  expect(
    await runAsTenant(engUser, () => sidebar.forChannel(engActor, chFinance)),
  ).toBeNull();
  expect(
    await runAsTenant(financeUser, () =>
      sidebar.forChannel(finActor, chFinance),
    ),
  ).not.toBeNull();
  expect(
    await runAsTenant(adminUser, () => sidebar.forChannel(admActor, chFinance)),
  ).not.toBeNull();

  // 2c. 频道生成媒体（GET /api/media/:id）同样强制部门隔离
  const financeMediaId = await runAsTenant(financeUser, () =>
    mediaStore.save({
      agentId: botId,
      kind: "image",
      mimeType: "image/png",
      bytes: Buffer.from("png-bytes"),
      prompt: "机密财务图表",
      provider: "openai-compatible",
      model: "image-model-1",
      channelId: chFinance,
    }),
  );
  expect(
    await runAsTenant(financeUser, () => mediaStore.read(financeMediaId)),
  ).not.toBeNull();
  expect(
    await runAsTenant(engUser, () => mediaStore.read(financeMediaId)),
  ).toBeNull();
  expect(
    await runAsTenant("platform", () => mediaStore.read(financeMediaId)),
  ).not.toBeNull();

  // 3. 财务成员在财务频道发送消息 -> PG NOTIFY 仅投递给允许访问财务频道的成员，绝不投递给研发成员
  const listener = postgres(databaseUrl, { max: 1 });
  const received: ChannelActivityEvent[] = [];
  let resolveEvent!: () => void;
  const gotFinanceEvent = new Promise<void>((resolve) => {
    resolveEvent = resolve;
  });
  await listener.listen(CHANNEL_ACTIVITY_TOPIC, (raw) => {
    const ev = JSON.parse(raw) as ChannelActivityEvent;
    if (ev.channelId === chFinance && ev.lastMessage) {
      received.push(ev);
      resolveEvent();
    }
  });
  try {
    await runAsTenant(financeUser, () =>
      channelStore.recordActivity(finActor, chFinance, {
        text: "机密财务报表预览",
        agentId: null,
        at: new Date(),
      }),
    );
    await Promise.race([
      gotFinanceEvent,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("channel event timed out")), 5_000),
      ),
    ]);
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(received[0]?.memberIds).toContain(financeUser);
    expect(received[0]?.memberIds).not.toContain(engUser);
  } finally {
    await listener.end();
  }

  // 3b. 定时任务列表（GET /api/routines -> routineStore.listFor）保留任务行本身，但不向被排除成员泄漏受限频道标题/预览
  const engRoutineId = `t17-rtn-eng-${suite}`;
  const finRoutineId = `t17-rtn-fin-${suite}`;
  const nextRunAt = new Date(Date.now() + 3_600_000);
  await runAsTenant(engUser, () =>
    database.insert(routines).values({
      id: engRoutineId,
      tenantId: engUser,
      ownerUserId: engUser,
      agentId: botId,
      channelId: chFinance,
      instruction: "检查日报",
      cron: "0 9 * * *",
      nextRunAt,
    }),
  );
  await runAsTenant(financeUser, () =>
    database.insert(routines).values({
      id: finRoutineId,
      tenantId: financeUser,
      ownerUserId: financeUser,
      agentId: botId,
      channelId: chFinance,
      instruction: "检查财务日报",
      cron: "0 9 * * *",
      nextRunAt,
    }),
  );
  const engRoutines = await runAsTenant(engUser, () =>
    routineStore.listFor(engUser),
  );
  const engRoutine = engRoutines.find((r) => r.id === engRoutineId);
  expect(engRoutine).toBeDefined();
  expect(engRoutine?.channelName).toBeNull();
  expect(engRoutine?.channelTitle).toBeNull();

  const finRoutines = await runAsTenant(financeUser, () =>
    routineStore.listFor(financeUser),
  );
  const finRoutine = finRoutines.find((r) => r.id === finRoutineId);
  expect(finRoutine).toBeDefined();
  expect(finRoutine?.channelName).toBe("财务部频道");
  expect(finRoutine?.channelTitle).toBe("机密财务报表预览");

  // 4. 管理员始终能看见全部三个频道
  const admPage = await runAsTenant(adminUser, () =>
    channelStore.list(admActor),
  );
  const admIds = admPage.channels.map((c) => c.id);
  expect(admIds).toContain(chFinance);
  expect(admIds).toContain(chEng);
  expect(admIds).toContain(chOpen);

  // 5. 管理员通过 setMemberGroups 为财务成员追加 engineering 组 -> 立即解锁研发频道，撤回后立即失效
  const updatedMember = await runAsTenant("platform", () =>
    enterpriseStore.setMemberGroups(financeUser, ["finance", "engineering"]),
  );
  expect(updatedMember?.groups).toEqual(["engineering", "finance"]);
  expect(
    (await runAsTenant(financeUser, () => channelStore.get(finActor, chEng)))
      ?.id,
  ).toBe(chEng);

  await runAsTenant("platform", () =>
    enterpriseStore.setMemberGroups(financeUser, ["finance"]),
  );
  expect(
    await runAsTenant(financeUser, () => channelStore.get(finActor, chEng)),
  ).toBeNull();
});

test("activeUserCount 排除 revoked_access 停用成员，groupCostSummary 合并同名部门并保留未知用量语义", async () => {
  const beforeRevoke = await runAsTenant("platform", () =>
    enterpriseStore.activeUserCount(),
  );
  await runAsTenant("platform", () =>
    database.insert(revokedAccess).values({
      email: revokedEmail.toUpperCase(),
      revokedBy: "scim:directory",
    }),
  );
  const afterRevoke = await runAsTenant("platform", () =>
    enterpriseStore.activeUserCount(),
  );
  expect(afterRevoke).toBe(beforeRevoke - 1);

  const summary = await runAsTenant("platform", () =>
    enterpriseStore.groupCostSummary(7),
  );
  const financeBuckets = summary.groups.filter(
    (g) => g.group.toLowerCase() === "finance",
  );
  // "Finance" 与 "finance" 必须合并为单个部门桶（合计 2 名成员、2000 tokens）
  expect(financeBuckets).toHaveLength(1);
  expect(financeBuckets[0]?.members).toBeGreaterThanOrEqual(2);
  expect(financeBuckets[0]?.calls).toBeGreaterThanOrEqual(2);
  expect(financeBuckets[0]?.totalTokens ?? 0).toBeGreaterThanOrEqual(2_000);

  const engBucket = summary.groups.find(
    (g) => g.group.toLowerCase() === "engineering",
  );
  expect(engBucket).toBeDefined();
  expect(engBucket?.totalTokens ?? 0).toBeGreaterThanOrEqual(5_500);
  expect(summary.totals.totalTokens ?? 0).toBeGreaterThanOrEqual(7_500);

  // 全部调用都缺失 usage 回执的部门必须返回 null（而非伪造为 0），且标记 complete: false
  const unkBucket = summary.groups.find(
    (g) => g.group.toLowerCase() === unknownGroup.toLowerCase(),
  );
  expect(unkBucket).toBeDefined();
  expect(unkBucket?.calls).toBe(1);
  expect(unkBucket?.unknownUsageCalls).toBe(1);
  expect(unkBucket?.reportedCalls).toBe(0);
  expect(unkBucket?.inputTokens).toBeNull();
  expect(unkBucket?.outputTokens).toBeNull();
  expect(unkBucket?.totalTokens).toBeNull();
  expect(unkBucket?.complete).toBe(false);
  expect(summary.totals.unknownUsageCalls).toBeGreaterThanOrEqual(1);
  expect(summary.totals.complete).toBe(false);
});

/*
 * 交付前审计 F12（2026-12-12）：同一位管理员，按普通用户身份取财务会话取不到，按管理员身份取得到——
 * 定时任务执行器原来写死普通用户，所以管理员的定时任务被记成「会话不存在」。执行器现在按真实角色取。
 */
test("an administrator outside the finance group reaches its channel only when read with the real role", async () => {
  const asUser = await runAsTenant(adminUser, () =>
    channelStore.get({ id: adminUser, role: "user" }, chFinance),
  );
  const asAdmin = await runAsTenant(adminUser, () =>
    channelStore.get({ id: adminUser, role: "admin" }, chFinance),
  );
  expect(asUser).toBeNull();
  expect(asAdmin?.id).toBe(chFinance);
});
