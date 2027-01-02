import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { createCredentialStore, sealCredential } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import { agents, channels, users, verifications } from "../src/db/schema";
import { approvalRequests } from "../src/db/schema/approvals";
import {
  chatConnections,
  chatIdentities,
  chatLinkCodes,
} from "../src/db/schema/chat-apps";
import { deliveryBindings } from "../src/db/schema/delivery";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { serializeFeishuSecretPayload } from "../src/delivery/feishu/client";
import { createChatAppStore } from "../src/delivery/feishu/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { runAsTenant } from "../src/tenant/context";
import { createAdminRequest, seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 飞书通道 PostgreSQL 集成测试（迁移 0007，路线图 T-11）：
 * - 验证 `chat_connections`、`chat_identities`、`chat_link_codes` 三表 RLS 隔离；
 * - 验证 `chat_app` 加密凭据以 `team` 租户封存并通过 `readConnectionSecret` 正确解封；
 * - 验证一次性绑定码原子兑现、重复使用拒绝、同一飞书 `open_id` 不可被他人冒领且不消耗对方绑定码；
 * - 验证 `claimMessage` / `releaseMessage` 持久去重；
 * - 验证审批记录 `decided_via = 'feishu'` 通过数据库 CHECK 约束；
 * - 验证更换 App ID 时级联清理旧身份与旧 `delivery_bindings`。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createChatAppStore(database);
const credentials = createCredentialStore(database);
const approvalStore = createApprovalStore(database);
const approvalService = createApprovalService(approvalStore);
const asAdminRequest = createAdminRequest(database);

const suite = randomUUID().slice(0, 8);
const alice = `feishu-${suite}-alice`;
const bob = `feishu-${suite}-bob`;
const encryptionKey = Buffer.alloc(32, 9).toString("base64");

let createdConnId: string | null = null;
let createdCredId: string | null = null;
let createdApprovalId: string | null = null;
let cleanupAdmin: (() => Promise<void>) | null = null;

afterAll(async () => {
  try {
    await runAsTenant("platform", async () => {
      if (createdApprovalId) {
        await database
          .delete(approvalRequests)
          .where(eq(approvalRequests.id, createdApprovalId));
      }
      if (createdConnId) {
        await store.deleteConnection(createdConnId);
      }
      if (createdCredId) {
        await credentials.revoke(createdCredId, undefined, TEAM_TENANT);
      }
      await database
        .delete(verifications)
        .where(eq(verifications.id, `access-returned:${bob}`));
      await database.delete(users).where(eq(users.id, bob));
    });
    if (cleanupAdmin) {
      await cleanupAdmin();
    }
  } finally {
    await database.$client.close();
  }
});

describe("飞书通道 PostgreSQL 持久化、RLS 与审批来源集成", () => {
  test("chat_app 凭据加密、连接隔离、一次性绑定码防冒领、持久去重与 decided_via=feishu", async () => {
    cleanupAdmin = await seedAdministrator(database, alice);
    await runAsTenant("platform", async () => {
      await database
        .insert(users)
        .values({ id: bob, email: `${bob}@xiongbao.test`, name: "Bob" })
        .onConflictDoNothing();
      // 清理可能遗留的 feishu 连接行以便独享唯一平台索引
      const existing = await store.getConnection("feishu");
      if (existing) await store.deleteConnection(existing.id);
    });

    // 非管理员 Bob 试图写入 team chat_app 凭据必须被拒绝
    await expect(
      runAsTenant(bob, () =>
        credentials.create({
          kind: "chat_app",
          provider: "feishu",
          keyId: `feishu:forbid:${suite}`,
          target: TEAM_TENANT,
          metadata: { appId: `cli_${suite}` },
          seal: (binding) =>
            sealCredential(
              encryptionKey,
              binding,
              serializeFeishuSecretPayload({ appSecret: `sec_bad_${suite}` }),
            ),
        }),
      ),
    ).rejects.toThrow();

    // 真实管理员 Alice 通过生产同款 adminCapability 帧写入并轮换 team chat_app 凭据（验证迁移 0007 更新后的 credentials RLS）
    const cred = await asAdminRequest(alice, async () => {
      const created = await credentials.create({
        kind: "chat_app",
        provider: "feishu",
        keyId: `feishu:test:${suite}`,
        target: TEAM_TENANT,
        metadata: { appId: `cli_${suite}` },
        seal: (binding) =>
          sealCredential(
            encryptionKey,
            binding,
            serializeFeishuSecretPayload({
              appSecret: `sec_v1_${suite}`,
            }),
          ),
      });
      const live = await credentials.findLiveByKey({
        kind: "chat_app",
        provider: "feishu",
        keyId: `feishu:test:${suite}`,
        target: TEAM_TENANT,
      });
      if (!live) {
        throw new Error("expected live chat_app credential");
      }
      expect(live.id).toBe(created.id);
      return credentials.rotate({
        previousCredentialId: created.id,
        kind: "chat_app",
        provider: "feishu",
        keyId: `feishu:test:${suite}`,
        target: TEAM_TENANT,
        metadata: { appId: `cli_${suite}` },
        seal: (binding) =>
          sealCredential(
            encryptionKey,
            binding,
            serializeFeishuSecretPayload({
              appSecret: `sec_${suite}`,
              encryptKey: `enc_${suite}`,
            }),
          ),
      });
    });
    createdCredId = cred.id;
    const conn = await store.upsertConnection({
      platform: "feishu",
      appId: `cli_${suite}`,
      appName: "测试飞书",
      credentialId: cred.id,
      receiveMode: "ws",
    });
    createdConnId = conn.id;

    if (!createdConnId) {
      throw new Error("expected feishu connection id");
    }
    const connId = createdConnId;

    // 个人租户帧下直接查 chat_connections 必须看不到任何行（RLS 隔离）
    const leakedConnections = await runAsTenant(alice, () =>
      database.select().from(chatConnections),
    );
    expect(leakedConnections).toHaveLength(0);

    // 即使从个人租户帧调用 readConnectionSecret 也能经 store 安全解封 team chat_app 凭据
    const decrypted = await runAsTenant(alice, async () => {
      const conn = await store.getConnection("feishu");
      if (!conn) return null;
      return store.readConnectionSecret(conn, credentials, encryptionKey);
    });
    expect(decrypted).toEqual({
      appSecret: `sec_${suite}`,
      encryptKey: `enc_${suite}`,
    });

    // Alice 与 Bob 各自在本人帧签发绑定码，互相看不到对方的绑定码行
    const aliceCode = await runAsTenant(alice, () =>
      store.createLinkCode({ connectionId: connId, userId: alice }),
    );
    const bobCode = await runAsTenant(bob, () =>
      store.createLinkCode({ connectionId: connId, userId: bob }),
    );
    const bobSeesAliceCodes = await runAsTenant(bob, () =>
      database
        .select()
        .from(chatLinkCodes)
        .where(eq(chatLinkCodes.code, aliceCode.code)),
    );
    expect(bobSeesAliceCodes).toHaveLength(0);

    // Alice 用自己的码绑定 ou_alice
    const bindAlice = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: aliceCode.code,
      platformUserId: `ou_alice_${suite}`,
      displayName: "Alice飞书",
    });
    expect(bindAlice.ok).toBe(true);
    if (!bindAlice.ok) throw new Error("expected bindAlice ok");

    // 同一绑定码二次使用被拒
    const reuseCode = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: aliceCode.code,
      platformUserId: `ou_other_${suite}`,
    });
    expect(reuseCode).toEqual({ ok: false, reason: "invalid_or_expired" });

    // Bob 试图用自己的绑定码冒领 Alice 已经绑定的 open_id：必须返回 taken 且事务回滚保留 Bob 绑定码
    const hijack = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: bobCode.code,
      platformUserId: `ou_alice_${suite}`,
    });
    expect(hijack).toEqual({ ok: false, reason: "taken" });

    // Bob 改用自己的真实 open_id 仍能成功兑现同一个未被消费的绑定码
    const bindBob = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: bobCode.code,
      platformUserId: `ou_bob_${suite}`,
      displayName: "Bob飞书",
    });
    expect(bindBob.ok).toBe(true);

    // 停用前要来的绑定码，停用期间兑不了，恢复以后也兑不了：不然谁拿着这串码，恢复后谁的飞书就成了 Bob 的
    const [usedWhileOff, keptUntilBack] = await runAsTenant(bob, async () => [
      await store.createLinkCode({ connectionId: connId, userId: bob }),
      await store.createLinkCode({ connectionId: connId, userId: bob }),
    ]);
    const redeemAsSomebody = (code: string) =>
      store.redeemLinkCode({
        connectionId: connId,
        platform: "feishu",
        code,
        platformUserId: `ou_somebody_${suite}`,
      });
    const refused = { ok: false, reason: "invalid_or_expired" } as const;
    await suspendTenant(database, bob, { id: alice, email: "op@acme.test" });
    expect(await redeemAsSomebody(usedWhileOff?.code ?? "")).toEqual(refused);
    await restoreTenant(database, bob);
    expect(await redeemAsSomebody(usedWhileOff?.code ?? "")).toEqual(refused);
    expect(await redeemAsSomebody(keptUntilBack?.code ?? "")).toEqual(refused);

    // 发到群里的绑定码立即作废（入站不在谁的帧里）：之后谁私聊发来都兑不了，作废第二次也不算数
    const postedCode = await runAsTenant(alice, () =>
      store.createLinkCode({ connectionId: connId, userId: alice }),
    );
    expect(
      await store.revokeLinkCode({
        connectionId: connId,
        code: postedCode.code.toLowerCase(),
      }),
    ).toBe(true);
    expect(
      await store.revokeLinkCode({
        connectionId: connId,
        code: postedCode.code,
      }),
    ).toBe(false);
    const afterPosted = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: postedCode.code,
      platformUserId: `ou_colleague_${suite}`,
    });
    expect(afterPosted).toEqual({ ok: false, reason: "invalid_or_expired" });

    // RLS 隔离：Bob 看不到 Alice 的 chat_identities 行
    const bobSeesAliceIdentity = await runAsTenant(bob, () =>
      database
        .select()
        .from(chatIdentities)
        .where(eq(chatIdentities.userId, alice)),
    );
    expect(bobSeesAliceIdentity).toHaveLength(0);

    // 持久去重：claimMessage 首次 true、重复 false，releaseMessage 后恢复 true
    const firstClaim = await runAsTenant(alice, () =>
      store.claimMessage(bindAlice.identity.id, "om_dup_1"),
    );
    const secondClaim = await runAsTenant(alice, () =>
      store.claimMessage(bindAlice.identity.id, "om_dup_1"),
    );
    expect(firstClaim).toBe(true);
    expect(secondClaim).toBe(false);
    await runAsTenant(alice, () =>
      store.releaseMessage(bindAlice.identity.id, "om_dup_1"),
    );
    const afterRelease = await runAsTenant(alice, () =>
      store.claimMessage(bindAlice.identity.id, "om_dup_1"),
    );
    expect(afterRelease).toBe(true);

    // 审批服务记录 decided_via = "feishu" 通过 CHECK 约束
    const req = await runAsTenant(alice, () =>
      approvalStore.open(
        approvalAction({
          actorId: alice,
          botId: `bot-${suite}`,
          toolRef: "files/write",
          effect: "write",
          scope: "README.md",
          args: { path: "README.md" },
          continuation: {
            runId: `run-${suite}`,
            threadId: `thread-${suite}`,
            toolCallId: `tc-${suite}`,
            toolName: "files/write",
            args: { path: "README.md" },
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
        }),
      ),
    );
    createdApprovalId = req.id;
    await runAsTenant(alice, () =>
      approvalService.decide(alice, req.id, "allow_once", "feishu"),
    );
    const decided = await runAsTenant(alice, () =>
      approvalStore.get(alice, req.id),
    );
    expect(decided.status).toBe("approved");
    expect(decided.decidedVia).toBe("feishu");

    // 迁移 0008：验证 decided_via = "dingtalk" 与 "wecom" 通过 PostgreSQL CHECK 约束，
    // 且 chat_connections 支持三平台独立并存
    for (const via of ["dingtalk", "wecom"] as const) {
      const extraReq = await runAsTenant(alice, () =>
        approvalStore.open(
          approvalAction({
            actorId: alice,
            botId: `bot-${suite}`,
            toolRef: "files/write",
            effect: "write",
            scope: `${via}.md`,
            args: { path: `${via}.md` },
            continuation: {
              runId: `run-${via}-${suite}`,
              threadId: `thread-${via}-${suite}`,
              toolCallId: `tc-${via}-${suite}`,
              toolName: "files/write",
              args: { path: `${via}.md` },
              messages: [],
              state: {},
              context: [],
              forwardedProps: {},
            },
          }),
        ),
      );
      try {
        await runAsTenant(alice, () =>
          approvalService.decide(alice, extraReq.id, "allow_once", via),
        );
        const checked = await runAsTenant(alice, () =>
          approvalStore.get(alice, extraReq.id),
        );
        expect(checked.status).toBe("approved");
        expect(checked.decidedVia).toBe(via);
      } finally {
        await runAsTenant("platform", async () => {
          await database
            .delete(approvalRequests)
            .where(eq(approvalRequests.id, extraReq.id));
        });
      }

      const prevPlatformConn = await store.getConnection(via);
      if (prevPlatformConn) await store.deleteConnection(prevPlatformConn.id);
      const platformConn = await store.upsertConnection({
        platform: via,
        appId: `${via}_app_${suite}`,
        appName: `${via}应用`,
        credentialId: cred.id,
        receiveMode: via === "dingtalk" ? "ws" : "webhook",
      });
      try {
        const fetched = await store.getConnection(via);
        expect(fetched?.id).toBe(platformConn.id);
        expect(fetched?.platform).toBe(via);
      } finally {
        await store.deleteConnection(platformConn.id);
      }
    }

    // 写入旧账号关联的 delivery_bindings 行，先验证换绑新飞书账号时清空旧账号绑定
    const testAgentId = `feishu-agent-${suite}`;
    const testChannelId = `feishu-ch-${suite}`;
    await runAsTenant(alice, async () => {
      await database.insert(agents).values({
        id: testAgentId,
        tenantId: alice,
        name: "测试员工",
        type: "built_in",
        configuration: {},
      });
      await database.insert(channels).values({
        id: testChannelId,
        tenantId: alice,
        name: "测试单聊",
        description: "飞书绑定清理验证",
      });
      await database.insert(deliveryBindings).values({
        id: `bind-old-acct-${suite}`,
        tenantId: alice,
        ownerUserId: alice,
        channelId: testChannelId,
        agentId: testAgentId,
        threadId: `th-old-${suite}`,
        transport: "feishu",
        realm: connId,
        identity: `ou_alice_${suite}#${testAgentId}`,
        address: `ou_alice_${suite}`,
        enabled: true,
      });
    });

    // Alice 未解绑直接用新飞书账号兑现新绑定码：旧 open_id 下的 delivery_bindings 必须被清除
    const relinkCode = await runAsTenant(alice, () =>
      store.createLinkCode({ connectionId: connId, userId: alice }),
    );
    const relinked = await store.redeemLinkCode({
      connectionId: connId,
      platform: "feishu",
      code: relinkCode.code,
      platformUserId: `ou_alice_v2_${suite}`,
      displayName: "Alice新号",
    });
    expect(relinked.ok).toBe(true);
    const afterRelinkBindings = await runAsTenant(alice, () =>
      database
        .select()
        .from(deliveryBindings)
        .where(eq(deliveryBindings.realm, connId)),
    );
    expect(afterRelinkBindings).toHaveLength(0);

    // 用新飞书账号新建一条 delivery_bindings 行，再验证管理员更换 App ID 时全量清空
    await runAsTenant(alice, async () => {
      await database.insert(deliveryBindings).values({
        id: `bind-${suite}`,
        tenantId: alice,
        ownerUserId: alice,
        channelId: testChannelId,
        agentId: testAgentId,
        threadId: `th-${suite}`,
        transport: "feishu",
        realm: connId,
        identity: `ou_alice_v2_${suite}#${testAgentId}`,
        address: `ou_alice_v2_${suite}`,
        enabled: true,
      });
    });

    // 切换为新的飞书 App ID 时必须重建连接 ID 并级联清空旧应用的 open_id 绑定与 delivery_bindings
    const switched = await store.upsertConnection({
      platform: "feishu",
      appId: `cli_next_${suite}`,
      appName: "新飞书应用",
      credentialId: cred.id,
      receiveMode: "ws",
    });
    createdConnId = switched.id;
    expect(switched.id).not.toBe(connId);
    const oldIdentity = await store.identityByPlatformUser(
      connId,
      `ou_alice_v2_${suite}`,
    );
    expect(oldIdentity).toBeNull();
    const staleBindings = await runAsTenant(alice, () =>
      database
        .select()
        .from(deliveryBindings)
        .where(eq(deliveryBindings.realm, connId)),
    );
    expect(staleBindings).toHaveLength(0);

    // 清理本次新建的测试 channel 与 agent
    await runAsTenant(alice, async () => {
      await database.delete(channels).where(eq(channels.id, testChannelId));
      await database.delete(agents).where(eq(agents.id, testAgentId));
    });
  });
});
