import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import {
  type EnterpriseControls,
  installEnterpriseControls,
} from "../src/admin/controls";
import { createEnterpriseGate } from "../src/admin/gate";
import { readAgentPresence } from "../src/agents/presence";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  type AgentReadiness,
  createReadinessRoutes,
} from "../src/agents/readiness";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createCredentialStore, encryptSecret } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  credentials,
  modelRegistry,
  modelUsage,
  subscriptions,
  users,
} from "../src/db/schema";
import { modelNotConnected } from "../src/models/run-credential";
import { createNamedAgentModelResolver } from "../src/models/runtime-resolver";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Task 17 (server exception 1): `GET /api/agents/:agentId/readiness` says whether a coworker can be
 * given work right now, by the same judgment the run gate makes (`judgeRunModel` in admin/gate.ts),
 * and writes nothing. Real PostgreSQL as the application role, the real enterprise controls, the real
 * gate in front of a stub runtime, so "not allowed" here and a 403 there are asked side by side.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const suite = randomUUID().slice(0, 8);
const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const credentialStore = createCredentialStore(database);
const profiles = createAgentProfileStore(database, undefined);
const DEPLOYMENT_MODEL = "openai/gpt-readiness";

/** On Pro: may bring models of their own. */
const member = {
  id: `rdy-member-${suite}`,
  email: `rdy-member-${suite}@acme.test`,
};
/** On Free (no subscription): may not. */
const other = {
  id: `rdy-other-${suite}`,
  email: `rdy-other-${suite}@acme.test`,
};
const people = [member, other];

let controls: EnterpriseControls;
let reachable = true;

const asPlatform = <T>(work: () => T): T => runAsTenant("platform", work);

/** One connected model in this person's library, keyed with a live vault row. */
async function connectModel(
  tenant: string,
  provider: string,
  modelName: string,
): Promise<{ id: string; credentialId: string }> {
  return runAsTenant(tenant, async () => {
    const credential = await credentialStore.create({
      kind: "model",
      provider,
      keyId: `${tenant}-${modelName}-${suite}`,
      encryptedValue: await encryptSecret(encryptionKey, "sk-live"),
      metadata: {},
    });
    const [row] = await database
      .insert(modelRegistry)
      .values({ provider, modelName, credentialId: credential.id })
      .returning({ id: modelRegistry.id });
    return { id: row.id, credentialId: credential.id };
  });
}

/** What Task 16's test route writes after a connection test. */
async function lastTested(
  tenant: string,
  modelId: string,
  result: { ok: boolean; status: number | null; reason: string | null },
) {
  await runAsTenant(tenant, () =>
    database
      .update(modelRegistry)
      .set({
        lastTestAt: new Date(),
        lastTestOk: result.ok,
        lastTestStatus: result.status,
        lastTestReason: result.reason,
      })
      .where(eq(modelRegistry.id, modelId)),
  );
}

/** 员工设置里选的部署模型，目录现在还提供的那些。 */
const settingModels = new Map<string, string>();

let coworkers = 0;
/** One coworker of `owner`'s, private, bound to `modelRef` or not. */
async function newCoworker(
  owner: { id: string },
  options: {
    modelRef?: string | null;
    deploymentModel?: string;
    type?: "built_in" | "remote_ag_ui" | "device_acp";
  } = {},
): Promise<string> {
  coworkers += 1;
  const id = `rdy-bot-${suite}-${coworkers}`;
  const type = options.type ?? "built_in";
  await runAsTenant(owner.id, async () => {
    await database.insert(agents).values({
      id,
      tenantId: owner.id,
      name: id,
      type,
      configuration:
        type === "built_in"
          ? {
              systemPrompt: "test",
              ...(options.deploymentModel
                ? { deploymentModel: options.deploymentModel }
                : {}),
            }
          : type === "device_acp"
            ? {
                deviceId: `rdy-device-${suite}`,
                harness: "codex",
                workdirRef: "fld_aaaaaaaaaaaaaaaaaaaaaa",
              }
            : { endpoint: "https://elsewhere.example.test/ag-ui" },
    });
    await database.insert(agentProfiles).values({
      agentId: id,
      tenantId: owner.id,
      ownerUserId: owner.id,
      title: id,
      roleDescription: "测试员工",
      avatarSeed: suite,
      visibility: "private",
      modelRef: options.modelRef ?? null,
    });
  });
  return id;
}

async function setAllowlist(models: string[] | null) {
  await asPlatform(async () => {
    await controls.store.setSetting(
      "modelAllowlist",
      models ? { enabled: true, models } : { enabled: false, models: [] },
      "readiness-test",
    );
    await controls.refresh();
  });
}

const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  const who = people.find(
    (person) => person.id === context.req.header("x-test-user"),
  );
  if (!who) return context.json({ error: "Sign in first." }, 401);
  context.set("actor", { ...who, role: "user" });
  // As the real `requireUser` does: the request runs as the person it names, inside `next`.
  await runAsTenant(who.id, () => next());
};

const app = new Hono<{ Variables: AppVariables }>();
app.use("/api/*", createEnterpriseGate(requireUser));
app.route(
  "/api/agents",
  createReadinessRoutes(
    {
      agentProfileStore: profiles,
      database,
      presence: {
        read: (actor, agentIds) =>
          readAgentPresence(database, actor, agentIds, {
            deviceReachable: async () => reachable,
          }),
      },
    },
    requireUser,
  ),
);
// The agent runtime as app.ts mounts it: a sub-app under its base that takes every path.
app.route(
  "/",
  new Hono()
    .basePath("/api/runtime")
    .all("*", (context) => context.json({ ran: true })),
);

/*
 * F03：同一套路由，再给它部署默认模型的凭据来源（index.ts 给的是 `resolveRuntimeModelApiKey` 和
 * `runtimeModel.plan`），按测试切换「有密钥 / 没密钥 / 套餐通道」。
 */
const namedResolver = createNamedAgentModelResolver(
  database,
  credentialStore,
  encryptionKey,
  async () => {},
);
let deploymentKey: string | null = null;
let deploymentPlan = false;
/** Stands in for the binding read, for a test that needs it to fail. */
let boundRead: ((agentId: string) => Promise<boolean>) | undefined;
const keyed = new Hono<{ Variables: AppVariables }>();
keyed.route(
  "/api/agents",
  createReadinessRoutes(
    {
      agentProfileStore: profiles,
      database,
      modelCredential: {
        plan: () => deploymentPlan,
        apiKey: async () => deploymentKey,
        // As index.ts gives it: the run's own resolver, which opens the key (审查后修复), read strictly.
        bound: async (agentId) =>
          boundRead
            ? boundRead(agentId)
            : (await namedResolver(agentId, { strict: true })) !== null,
      },
    },
    requireUser,
  ),
);
async function keyedReadiness(
  agentId: string,
  as: string = member.id,
): Promise<AgentReadiness> {
  const response = await keyed.request(`/api/agents/${agentId}/readiness`, {
    headers: { "x-test-user": as },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as AgentReadiness;
}

const readinessResponse = (agentId: string, as: string | null = member.id) =>
  app.request(`/api/agents/${agentId}/readiness`, {
    headers: as ? { "x-test-user": as } : {},
  });

async function readiness(
  agentId: string,
  as: string = member.id,
): Promise<AgentReadiness> {
  const response = await readinessResponse(agentId, as);
  expect(response.status).toBe(200);
  return (await response.json()) as AgentReadiness;
}

const runViaGate = (agentId: string, as: string = member.id) =>
  app.request(`/api/runtime/agent/${agentId}/run`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": as },
    body: JSON.stringify({
      threadId: `rdy-thread-${suite}`,
      runId: `rdy-run-${randomUUID()}`,
    }),
  });

async function clean() {
  await asPlatform(async () => {
    // Audit rows are append-only; the gate's refusals in this file stay in the trail.
    await database
      .delete(modelUsage)
      .where(like(modelUsage.agentId, `rdy-bot-${suite}%`));
  });
}

beforeAll(async () => {
  await asPlatform(() =>
    database.insert(users).values(
      people.map((person) => ({
        ...person,
        name: person.id,
      })),
    ),
  );
  await runAsTenant(member.id, () =>
    database.insert(subscriptions).values({ planId: "pro" }),
  );
  controls = await installEnterpriseControls({
    database,
    databaseUrl: testDatabaseUrl(),
    auditStore,
    builtInModel: DEPLOYMENT_MODEL,
    // As index.ts gives it: the Bot's own setting first, while the catalogue still offers it.
    pickedModel: async (_actorId, _threadId, agentId) =>
      settingModels.get(agentId),
    env: {},
    clock: {
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      cancelInterval: () => {},
    },
  });
  await setAllowlist(null);
});

afterAll(async () => {
  try {
    try {
      await setAllowlist(null);
    } finally {
      // Stop even when the reset fails: installed controls are process-wide, and a later file
      // in the shard would otherwise be handed this file's instance.
      await controls?.stop();
    }
    await clean();
    for (const person of people) {
      await runAsTenant(person.id, async () => {
        await database
          .delete(agents)
          .where(like(agents.id, `rdy-bot-${suite}%`));
        await database.delete(modelRegistry);
        await database
          .delete(credentials)
          .where(like(credentials.keyId, `%-${suite}`));
        await database.delete(subscriptions);
      });
    }
    await asPlatform(() =>
      database.delete(users).where(
        inArray(
          users.id,
          people.map((person) => person.id),
        ),
      ),
    );
  } finally {
    await database.$client.end({ timeout: 5 });
  }
});

describe("GET /api/agents/:agentId/readiness", () => {
  test("绑定的模型库条目最近一次测试 401：blocked / key_rejected", async () => {
    const model = await connectModel(member.id, "openai", "gpt-401");
    const agent = await newCoworker(member, { modelRef: model.id });
    await lastTested(member.id, model.id, {
      ok: false,
      status: 401,
      reason: "提供方拒绝了这把密钥",
    });
    const state = await readiness(agent);
    expect(state).toMatchObject({
      agentId: agent,
      kind: "built_in",
      model: "openai/gpt-401",
      source: "model_library",
      deploymentDefault: DEPLOYMENT_MODEL,
      verdict: "blocked",
      reason: "key_rejected",
      lastTest: { ok: false, status: 401, reason: "提供方拒绝了这把密钥" },
    });
  });

  test("最近一次 503：blocked / provider_unavailable", async () => {
    const model = await connectModel(member.id, "openai", "gpt-503");
    const agent = await newCoworker(member, { modelRef: model.id });
    await lastTested(member.id, model.id, {
      ok: false,
      status: 503,
      reason: "提供方暂时没有回应",
    });
    expect(await readiness(agent)).toMatchObject({
      source: "model_library",
      verdict: "blocked",
      reason: "provider_unavailable",
    });
    // 429 和没有回应（null）也是暂时不可用。
    await lastTested(member.id, model.id, {
      ok: false,
      status: null,
      reason: "连不上",
    });
    expect((await readiness(agent)).reason).toBe("provider_unavailable");
  });

  test("白名单开着且模型不在名单：blocked / not_allowed，与真实运行的 403 同一判定", async () => {
    const model = await connectModel(member.id, "openai", "gpt-off-list");
    const agent = await newCoworker(member, { modelRef: model.id });
    await lastTested(member.id, model.id, {
      ok: true,
      status: 200,
      reason: null,
    });
    await setAllowlist([DEPLOYMENT_MODEL]);
    try {
      expect((await readiness(agent)).reason).toBe("not_allowed");
      expect((await runViaGate(agent)).status).toBe(403);
      // 名单里加上它：两边一起放行。
      await setAllowlist([DEPLOYMENT_MODEL, "openai/gpt-off-list"]);
      expect(await readiness(agent)).toMatchObject({
        verdict: "ready",
        reason: null,
      });
      expect((await runViaGate(agent)).status).toBe(200);
      // 抽出 judgeRunModel 后，运行入口照旧记下：拒绝一行、放行一行，都按绑定的模型；拒绝留一条审计。
      const [usage, refusals] = await asPlatform(() =>
        Promise.all([
          database
            .select({
              model: modelUsage.model,
              source: modelUsage.source,
              allowed: modelUsage.allowed,
            })
            .from(modelUsage)
            .where(eq(modelUsage.agentId, agent)),
          database
            .select({ payload: auditEvents.payload })
            .from(auditEvents)
            .where(eq(auditEvents.targetId, agent)),
        ]),
      );
      expect(
        usage.sort((a, b) => Number(a.allowed) - Number(b.allowed)),
      ).toEqual([
        { model: "openai/gpt-off-list", source: "bound", allowed: false },
        { model: "openai/gpt-off-list", source: "bound", allowed: true },
      ]);
      expect(refusals).toEqual([
        { payload: { model: "openai/gpt-off-list", source: "bound" } },
      ]);
    } finally {
      await setAllowlist(null);
    }
  });

  test("套餐不支持自带模型：运行入口照样用模型库的模型，readiness 不报 plan_locked，两边一致", async () => {
    // `other` 没有订阅，按 Free 算（customModels 为假）；运行时的绑定并不看套餐。
    const model = await connectModel(other.id, "openai", "gpt-free");
    const agent = await newCoworker(other, { modelRef: model.id });
    await lastTested(other.id, model.id, {
      ok: true,
      status: 200,
      reason: null,
    });
    expect(await readiness(agent, other.id)).toMatchObject({
      source: "model_library",
      model: "openai/gpt-free",
      verdict: "ready",
      reason: null,
    });
    expect((await runViaGate(agent, other.id)).status).toBe(200);
    const usage = await asPlatform(() =>
      database
        .select({ model: modelUsage.model, source: modelUsage.source })
        .from(modelUsage)
        .where(eq(modelUsage.agentId, agent)),
    );
    expect(usage).toEqual([{ model: "openai/gpt-free", source: "bound" }]);
  });

  test("没测过但其余条件都满足：untested", async () => {
    const model = await connectModel(member.id, "openai", "gpt-untested");
    const agent = await newCoworker(member, { modelRef: model.id });
    expect(await readiness(agent)).toMatchObject({
      source: "model_library",
      lastTest: null,
      verdict: "untested",
      reason: null,
    });
    await lastTested(member.id, model.id, {
      ok: true,
      status: 200,
      reason: null,
    });
    expect(await readiness(agent)).toMatchObject({
      verdict: "ready",
      lastTest: { ok: true, status: 200 },
    });
  });

  test("内置员工没绑定：来源 conversation，按部署默认判白名单", async () => {
    const agent = await newCoworker(member);
    expect(await readiness(agent)).toMatchObject({
      kind: "built_in",
      model: DEPLOYMENT_MODEL,
      source: "conversation",
      deploymentDefault: DEPLOYMENT_MODEL,
      lastTest: null,
      verdict: "ready",
      reason: null,
    });
    await setAllowlist(["anthropic/claude-only"]);
    try {
      expect((await readiness(agent)).reason).toBe("not_allowed");
      expect((await runViaGate(agent)).status).toBe(403);
    } finally {
      await setAllowlist(null);
    }
  });

  test("员工设置里选了部署的某个模型：报那个模型，来源 deployment_model，白名单按它判", async () => {
    const provider = DEPLOYMENT_MODEL.split("/")[0];
    const agent = await newCoworker(member, { deploymentModel: "flash" });
    settingModels.set(agent, "flash");
    expect(await readiness(agent)).toMatchObject({
      model: `${provider}/flash`,
      source: "deployment_model",
      verdict: "ready",
      reason: null,
    });
    await setAllowlist([DEPLOYMENT_MODEL]);
    try {
      expect((await readiness(agent)).reason).toBe("not_allowed");
      expect((await runViaGate(agent)).status).toBe(403);
    } finally {
      await setAllowlist(null);
    }
    // 目录不再提供它：运行用部署默认的，这里也这么说。
    settingModels.delete(agent);
    expect(await readiness(agent)).toMatchObject({
      model: DEPLOYMENT_MODEL,
      source: "deployment_default",
    });
  });

  test("绑定的模型被停用或密钥被吊销：报回落后的部署默认模型，来源 deployment_default", async () => {
    const disabled = await connectModel(member.id, "openai", "gpt-disabled");
    const onDisabled = await newCoworker(member, { modelRef: disabled.id });
    await lastTested(member.id, disabled.id, {
      ok: false,
      status: 401,
      reason: "旧结果",
    });
    await runAsTenant(member.id, () =>
      database
        .update(modelRegistry)
        .set({ enabled: false })
        .where(eq(modelRegistry.id, disabled.id)),
    );
    const revoked = await connectModel(member.id, "openai", "gpt-revoked");
    const onRevoked = await newCoworker(member, { modelRef: revoked.id });
    await runAsTenant(member.id, () =>
      database
        .update(credentials)
        .set({ revokedAt: new Date() })
        .where(eq(credentials.id, revoked.credentialId)),
    );
    for (const agent of [onDisabled, onRevoked]) {
      expect(await readiness(agent)).toMatchObject({
        model: DEPLOYMENT_MODEL,
        source: "deployment_default",
        // 回落后不再是模型库条目：旧的测试结果不算数。
        lastTest: null,
        verdict: "ready",
        reason: null,
      });
      // 运行入口用的也是部署默认模型。
      expect((await runViaGate(agent)).status).toBe(200);
      const usage = await asPlatform(() =>
        database
          .select({
            model: modelUsage.model,
            source: modelUsage.source,
            allowed: modelUsage.allowed,
          })
          .from(modelUsage)
          .where(eq(modelUsage.agentId, agent)),
      );
      expect(usage).toEqual([
        { model: DEPLOYMENT_MODEL, source: "configured", allowed: true },
      ]);
    }
  });

  test("远程员工：verdict remote，不报模型；外部员工电脑离线：remote_offline", async () => {
    const remote = await newCoworker(member, { type: "remote_ag_ui" });
    expect(await readiness(remote)).toMatchObject({
      kind: "remote",
      model: null,
      source: "remote",
      lastTest: null,
      verdict: "remote",
      reason: null,
    });
    const external = await newCoworker(member, { type: "device_acp" });
    reachable = true;
    expect(await readiness(external)).toMatchObject({
      kind: "remote",
      model: null,
      verdict: "remote",
      reason: null,
    });
    reachable = false;
    try {
      expect(await readiness(external)).toMatchObject({
        kind: "remote",
        model: null,
        source: "remote",
        verdict: "blocked",
        reason: "remote_offline",
      });
    } finally {
      reachable = true;
    }
  });

  test("「使用员工」能力关着：blocked / capability_off，与真实运行的 403 同一判定", async () => {
    const agent = await newCoworker(member);
    const off = { scopeKind: "organization" as const, scopeId: "" };
    await asPlatform(async () => {
      await controls.store.setCapability(
        { ...off, capability: "useBots", allowed: false },
        "readiness-test",
      );
      await controls.refresh();
    });
    try {
      expect(await readiness(agent)).toMatchObject({
        verdict: "blocked",
        reason: "capability_off",
      });
      expect((await runViaGate(agent)).status).toBe(403);
    } finally {
      await asPlatform(async () => {
        await controls.store.setCapability(
          { ...off, capability: "useBots", allowed: null },
          "readiness-test",
        );
        await controls.refresh();
      });
    }
  });

  test("别人的私有员工 404；未登录 401", async () => {
    const theirs = await newCoworker(other);
    expect((await readinessResponse(theirs, member.id)).status).toBe(404);
    expect((await readinessResponse(`rdy-bot-${suite}-nobody`)).status).toBe(
      404,
    );
    expect((await readinessResponse(theirs, null)).status).toBe(401);
    // 本人读得到。
    expect((await readinessResponse(theirs, other.id)).status).toBe(200);
  });

  test("读 readiness 不写 model_usage、不写审计", async () => {
    const model = await connectModel(member.id, "openai", "gpt-quiet");
    const bound = await newCoworker(member, { modelRef: model.id });
    const unbound = await newCoworker(member);
    const remote = await newCoworker(member, { type: "remote_ag_ui" });
    await setAllowlist(["anthropic/claude-only"]);
    try {
      for (const agent of [bound, unbound, remote])
        expect((await readinessResponse(agent)).status).toBe(200);
    } finally {
      await setAllowlist(null);
    }
    const [usage, audit, tests] = await asPlatform(() =>
      Promise.all([
        database
          .select()
          .from(modelUsage)
          .where(inArray(modelUsage.agentId, [bound, unbound, remote])),
        database
          .select()
          .from(auditEvents)
          .where(inArray(auditEvents.targetId, [bound, unbound, remote])),
        database
          .select({ lastTestAt: modelRegistry.lastTestAt })
          .from(modelRegistry)
          .where(eq(modelRegistry.id, model.id)),
      ]),
    );
    expect(usage).toEqual([]);
    expect(audit).toEqual([]);
    // 不探测服务商：没有测试结果被写下。
    expect(tests).toEqual([{ lastTestAt: null }]);
  });
});

describe("F03：没有可用的模型凭据时不报可以派活", () => {
  test("没绑定、部署没有密钥也没有套餐：blocked / no_credential，不是 ready", async () => {
    deploymentKey = null;
    deploymentPlan = false;
    const agent = await newCoworker(member);
    expect(await keyedReadiness(agent)).toMatchObject({
      kind: "built_in",
      model: DEPLOYMENT_MODEL,
      source: "conversation",
      deploymentDefault: DEPLOYMENT_MODEL,
      verdict: "blocked",
      reason: "no_credential",
    });
  });

  test("部署默认模型有密钥（环境变量或保管库）：ready", async () => {
    deploymentKey = "sk-from-environment";
    deploymentPlan = false;
    try {
      const agent = await newCoworker(member);
      expect(await keyedReadiness(agent)).toMatchObject({
        source: "conversation",
        verdict: "ready",
        reason: null,
      });
    } finally {
      deploymentKey = null;
    }
  });

  test("部署走订阅套餐通道（不要密钥）：ready", async () => {
    deploymentKey = null;
    deploymentPlan = true;
    try {
      const agent = await newCoworker(member);
      expect((await keyedReadiness(agent)).verdict).toBe("ready");
    } finally {
      deploymentPlan = false;
    }
  });

  test("绑了模型库里带密钥的模型：部署没有密钥也照常 ready / untested", async () => {
    deploymentKey = null;
    const model = await connectModel(member.id, "openai", "gpt-own-key");
    const agent = await newCoworker(member, { modelRef: model.id });
    expect(await keyedReadiness(agent)).toMatchObject({
      source: "model_library",
      verdict: "untested",
      reason: null,
    });
    await lastTested(member.id, model.id, {
      ok: true,
      status: 200,
      reason: null,
    });
    expect((await keyedReadiness(agent)).verdict).toBe("ready");
  });

  test("绑定的密钥被吊销、回落到部署默认，而部署没有密钥：no_credential", async () => {
    deploymentKey = null;
    const model = await connectModel(member.id, "openai", "gpt-revoked-nokey");
    const agent = await newCoworker(member, { modelRef: model.id });
    await runAsTenant(member.id, () =>
      database
        .update(credentials)
        .set({ revokedAt: new Date() })
        .where(eq(credentials.id, model.credentialId)),
    );
    expect(await keyedReadiness(agent)).toMatchObject({
      source: "deployment_default",
      verdict: "blocked",
      reason: "no_credential",
    });
  });

  test("绑定的密钥解不开（运行会回落到部署默认），而部署没有密钥：no_credential", async () => {
    deploymentKey = null;
    const model = await runAsTenant(member.id, async () => {
      const credential = await credentialStore.create({
        kind: "model",
        provider: "openai",
        keyId: `${member.id}-gpt-undecryptable-${suite}`,
        // 用另一把主密钥封的：保管库里有这一行、没吊销，但这台服务器解不开。
        encryptedValue: await encryptSecret(
          Buffer.alloc(32, 9).toString("base64"),
          "sk-live",
        ),
        metadata: {},
      });
      const [row] = await database
        .insert(modelRegistry)
        .values({
          provider: "openai",
          modelName: "gpt-undecryptable",
          credentialId: credential.id,
        })
        .returning({ id: modelRegistry.id });
      return row;
    });
    const agent = await newCoworker(member, { modelRef: model.id });
    expect(await keyedReadiness(agent)).toMatchObject({
      verdict: "blocked",
      reason: "no_credential",
    });
  });

  test("读保管库一时出错：预检放行，不把员工判成没接模型（F03 复核）", async () => {
    deploymentKey = null;
    const model = await connectModel(member.id, "openai", "gpt-flaky-vault");
    const agent = await newCoworker(member, { modelRef: model.id });
    const flaky = createNamedAgentModelResolver(
      database,
      {
        readSecret: async () => {
          throw new Error("connection reset");
        },
      } as never,
      encryptionKey,
      async () => {},
    );
    const refusal = await runAsTenant(member.id, () =>
      modelNotConnected(database, agent, {
        plan: () => false,
        apiKey: async () => null,
        // As index.ts gives it: the run's resolver, strict, so a read that failed is not "unbound".
        bound: async (id) => (await flaky(id, { strict: true })) !== null,
      }),
    );
    expect(refusal).toBeNull();
    // A key that will not decrypt is still no model at all, strict or not.
    const sealedElsewhere = await runAsTenant(member.id, async () => {
      const credential = await credentialStore.create({
        kind: "model",
        provider: "openai",
        keyId: `${member.id}-gpt-sealed-elsewhere-${suite}`,
        encryptedValue: await encryptSecret(
          Buffer.alloc(32, 9).toString("base64"),
          "sk-live",
        ),
        metadata: {},
      });
      const [row] = await database
        .insert(modelRegistry)
        .values({
          provider: "openai",
          modelName: "gpt-sealed-elsewhere",
          credentialId: credential.id,
        })
        .returning({ id: modelRegistry.id });
      return row;
    });
    const sealedAgent = await newCoworker(member, {
      modelRef: sealedElsewhere.id,
    });
    const refused = await runAsTenant(member.id, () =>
      modelNotConnected(database, sealedAgent, {
        plan: () => false,
        apiKey: async () => null,
        bound: async (id) =>
          (await namedResolver(id, { strict: true })) !== null,
      }),
    );
    expect(refused?.name).toBe("ModelNotConnectedError");
  });

  test("读绑定一时出错：部署有密钥时照常判（运行会回落到部署默认），没有密钥时说查不了（F03 复核）", async () => {
    const model = await connectModel(member.id, "openai", "gpt-read-fails");
    const agent = await newCoworker(member, { modelRef: model.id });
    boundRead = async () => {
      throw new Error("connection reset");
    };
    try {
      deploymentKey = "sk-deployment";
      const withKey = await keyed.request(`/api/agents/${agent}/readiness`, {
        headers: { "x-test-user": member.id },
      });
      expect(withKey.status).toBe(200);
      const fellBack = (await withKey.json()) as AgentReadiness;
      expect(fellBack.reason).not.toBe("no_credential");
      // It describes what the run uses this moment: the deployment's model, not the library's.
      expect(fellBack.source).toBe("deployment_default");
      expect(fellBack.model).toBe(fellBack.deploymentDefault);
      expect(fellBack.lastTest).toBeNull();
      expect(fellBack.verdict).toBe("ready");
      deploymentKey = null;
      const withoutKey = await keyed.request(`/api/agents/${agent}/readiness`, {
        headers: { "x-test-user": member.id },
      });
      expect(withoutKey.status).toBe(503);
    } finally {
      boundRead = undefined;
      deploymentKey = null;
    }
  });

  test("远程员工不看部署的密钥", async () => {
    deploymentKey = null;
    const remote = await newCoworker(member, { type: "remote_ag_ui" });
    expect((await keyedReadiness(remote)).verdict).toBe("remote");
  });

  test("管理员关了使用员工时先报 capability_off", async () => {
    deploymentKey = null;
    const agent = await newCoworker(member);
    const off = { scopeKind: "organization" as const, scopeId: "" };
    await asPlatform(async () => {
      await controls.store.setCapability(
        { ...off, capability: "useBots", allowed: false },
        "readiness-test",
      );
      await controls.refresh();
    });
    try {
      expect((await keyedReadiness(agent)).reason).toBe("capability_off");
    } finally {
      await asPlatform(async () => {
        await controls.store.setCapability(
          { ...off, capability: "useBots", allowed: null },
          "readiness-test",
        );
        await controls.refresh();
      });
    }
  });
});
