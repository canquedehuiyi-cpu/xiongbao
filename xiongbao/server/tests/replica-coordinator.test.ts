import { describe, expect, test } from "bun:test";
import { createAgentModelProxy } from "../src/agents/model-proxy/proxy";
import { createAgentModelTokens } from "../src/agents/model-proxy/token";
import {
  encodeProxyRevokePayload,
  encodeRunStopPayload,
  parseProxyRevokePayload,
  parseRunStopPayload,
} from "../src/ha/replica-coordinator";
import type { AgentUpstream } from "../src/models/runtime-resolver";
import { sha256Hex } from "../src/models/token-metering";

/**
 * 路线图 T-15 多副本高可用协调器与模型代理跨副本同步单测（无 PostgreSQL 依赖）：
 * - 验证 `xiongbao_run_stop` / `xiongbao_proxy_revoke` 协议编解码、字段校验与 7500B 上限；
 * - 验证 `AgentModelTokens.revoke` 广播与 `applyRemoteRevoke` 单调截止时间语义（不回环广播）；
 * - 验证 `AgentModelProxy.sharedRateLimit` 429 拦截且不污染本地滑动窗。
 */

const KEY = "ha-test-encryption-key-0123456789abcdef";
const TENANT = "user-ha-a";
const AGENT = "agent-ha-1";
const THREAD = "thread-ha-1";

const fakeUpstream: AgentUpstream = {
  provider: "deepseek",
  baseUrl: null,
  modelName: "deepseek-chat",
  apiKey: "sk-upstream-test",
  metering: {
    tenantId: TENANT,
    agentId: AGENT,
    modelRef: "11111111-1111-4111-8111-111111111111",
    provider: "deepseek",
    modelName: "deepseek-chat",
    credentialId: "22222222-2222-4222-8222-222222222222",
    credentialDigest: sha256Hex("cred"),
    originalModelFingerprint: sha256Hex("fp"),
    originalText: "deepseek/deepseek-chat",
  },
};

describe("replica-coordinator NOTIFY payload codec", () => {
  test("run-stop payload round-trips and rejects malformed or oversized payloads", () => {
    const encoded = encodeRunStopPayload("rep-a", {
      tenantId: " tenant-1 ",
      threadId: " thread-9 ",
    });
    expect(encoded).toBeTruthy();
    expect(parseRunStopPayload(encoded as string)).toEqual({
      origin: "rep-a",
      tenantId: "tenant-1",
      threadId: "thread-9",
    });

    expect(
      encodeRunStopPayload("", { tenantId: "t", threadId: "th" }),
    ).toBeNull();
    expect(
      encodeRunStopPayload("rep-a", { tenantId: " ", threadId: "th" }),
    ).toBeNull();
    expect(
      encodeRunStopPayload("rep-a", {
        tenantId: "t",
        threadId: "x".repeat(8_000),
      }),
    ).toBeNull();

    expect(parseRunStopPayload("not-json")).toBeNull();
    expect(
      parseRunStopPayload(
        JSON.stringify({ v: 2, origin: "a", tenantId: "t", threadId: "th" }),
      ),
    ).toBeNull();
    expect(
      parseRunStopPayload(
        JSON.stringify({ v: 1, origin: "a", tenantId: "", threadId: "th" }),
      ),
    ).toBeNull();
  });

  test("proxy-revoke payload round-trips and enforces valid positive cutoffMs", () => {
    const encoded = encodeProxyRevokePayload("rep-a", {
      tenantId: "tenant-1",
      agentId: "agent-1",
      cutoffMs: 1_800_000_000_123.9,
    });
    expect(encoded).toBeTruthy();
    expect(parseProxyRevokePayload(encoded as string)).toEqual({
      origin: "rep-a",
      tenantId: "tenant-1",
      agentId: "agent-1",
      cutoffMs: 1_800_000_000_123,
    });

    expect(
      encodeProxyRevokePayload("rep-a", {
        tenantId: "t",
        agentId: "a",
        cutoffMs: 0,
      }),
    ).toBeNull();
    expect(
      encodeProxyRevokePayload("rep-a", {
        tenantId: "t",
        agentId: "a",
        cutoffMs: Number.NaN,
      }),
    ).toBeNull();
    expect(
      parseProxyRevokePayload(
        JSON.stringify({
          v: 1,
          origin: "a",
          tenantId: "t",
          agentId: "ag",
          cutoffMs: -10,
        }),
      ),
    ).toBeNull();
  });
});

describe("AgentModelTokens cross-replica revocation", () => {
  test("revoke broadcasts once; peer applyRemoteRevoke cuts older tokens monotonically without re-broadcasting", () => {
    let clock = 1_800_000_000_000;
    const broadcastsA: Array<{
      tenantId: string;
      agentId: string;
      cutoffMs: number;
    }> = [];
    const broadcastsB: Array<{
      tenantId: string;
      agentId: string;
      cutoffMs: number;
    }> = [];

    const tokensA = createAgentModelTokens({
      encryptionKey: KEY,
      now: () => clock,
      onRevoke: (ev) => broadcastsA.push(ev),
    });
    const tokensB = createAgentModelTokens({
      encryptionKey: KEY,
      now: () => clock,
      onRevoke: (ev) => broadcastsB.push(ev),
    });

    const older = tokensA.issue({
      tenantId: TENANT,
      agentId: AGENT,
      threadId: THREAD,
    });
    expect(tokensB.verify(older.token)).not.toBeNull();

    clock += 1_000;
    tokensA.revoke({ tenantId: TENANT, agentId: AGENT });
    expect(broadcastsA).toEqual([
      { tenantId: TENANT, agentId: AGENT, cutoffMs: clock },
    ]);

    // 同步给副本 B：旧令牌立即失效，且 B 不触发二次广播
    tokensB.applyRemoteRevoke(broadcastsA[0]!);
    expect(broadcastsB).toEqual([]);
    expect(tokensB.verify(older.token)).toBeNull();

    // 乱序到达的更早截止时间不会回退已有更晚吊销时间
    const midTime = clock - 500;
    tokensB.applyRemoteRevoke({
      tenantId: TENANT,
      agentId: AGENT,
      cutoffMs: midTime,
    });
    expect(tokensB.verify(older.token)).toBeNull();

    // 吊销后新签发的令牌照常有效
    clock += 1_000;
    const newer = tokensA.issue({
      tenantId: TENANT,
      agentId: AGENT,
      threadId: THREAD,
    });
    expect(tokensB.verify(newer.token)?.agentId).toBe(AGENT);
  });
});

describe("AgentModelProxy sharedRateLimit", () => {
  test("共享限流返回等待秒数时拒绝 429 且不占用本副本本地窗口", async () => {
    const clock = 1_800_000_000_000;
    const tokens = createAgentModelTokens({
      encryptionKey: KEY,
      now: () => clock,
    });
    const issued = tokens.issue({
      tenantId: TENANT,
      agentId: AGENT,
      threadId: THREAD,
    });

    let blockSeconds = 17;
    const proxy = createAgentModelProxy({
      tokens,
      perMinute: 1,
      now: () => clock,
      employeeActive: async () => true,
      resolveUpstream: async () => fakeUpstream,
      sink: async () => {},
      outbound: {
        fetchImpl: (async () =>
          Response.json({
            id: "resp-1",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          })) as unknown as typeof fetch,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        viaProxy: () => false,
      },
      sharedRateLimit: async () => blockSeconds,
    });

    const req = () =>
      new Request("http://localhost/api/agent-model/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "deepseek-chat", input: "hi" }),
      });

    // 跨副本共享限流命中：返回 429 且附带 Retry-After
    const denied = await proxy.forward(req(), "responses");
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("17");

    // 共享限流放行后，首次被拒未消耗本地 perMinute=1 额度，因此本次请求立即放行
    blockSeconds = 0;
    const allowed = await proxy.forward(req(), "responses");
    expect(allowed.status).toBe(200);

    // 同一分钟内本副本第二次请求命中本地滑动窗 429
    const localDenied = await proxy.forward(req(), "responses");
    expect(localDenied.status).toBe(429);
  });
});
