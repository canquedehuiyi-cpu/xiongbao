import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  type CredentialSecretReader,
  createCredentialStore,
  openCredential,
} from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  credentials,
  modelRegistry,
  modelUsage,
  providerTemplates,
  tasks,
  users,
} from "../src/db/schema";
import { createModelCatalogue } from "../src/model-catalogue";
import { createModelRoutes } from "../src/models/routes";
import { createAgentModelResolver } from "../src/models/runtime-resolver";
import type { TaskProjector } from "../src/tasks/projector";
import { createTaskRoutes } from "../src/tasks/routes";
import { currentTenant, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Ticket 013 acceptance: what the "能力与资源" screen asks of the server.
 *
 * The routes are the real ones, mounted the way `index.ts` mounts them, behind a guard that stands
 * in for a signed-in person and a database that enforces row-level security — so a zone that would
 * show the wrong thing on screen fails here rather than on a screen.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const encryptionKey = Buffer.alloc(32, 11).toString("base64");
const credentialStore = createCredentialStore(database);
const suite = randomUUID().slice(0, 8);
const tenant = `lib-${suite}`;
/** A second tenant, connecting the same model as the first (audit #9). */
const otherTenant = `lib2-${suite}`;

const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  // The person is the tenant whose scope the request runs in (D12: one person, one tenant).
  context.set("actor", {
    id: currentTenant(),
    email: `${currentTenant()}@example.test`,
    role: "user" as const,
  });
  await next();
};

const catalogueWindows = new Map([["gpt-6", 400_000]]);
/** The administrator's allowlist: null while it is off. */
let allowlist: string[] | null = null;
const routes = createModelRoutes(
  database,
  requireUser,
  credentialStore,
  encryptionKey,
  undefined,
  {
    contextWindowFor: async (_provider, modelName) =>
      catalogueWindows.get(modelName),
    allows: (name) => allowlist?.includes(name) ?? true,
  },
);

const projector = {
  reviewed: async () => true,
  archived: async () => true,
} as unknown as TaskProjector;
const taskRoutes = createTaskRoutes(database, requireUser, projector);

/** Every request the screen makes, under the person's own tenant scope. */
async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  scope: string = tenant,
): Promise<{ status: number; body: T }> {
  const response = await runAsTenant(scope, () =>
    routes.request(
      new Request(`http://xiongbao.test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
    ),
  );
  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as T,
  };
}

type Library = {
  models: {
    id: string;
    provider: string;
    modelName: string;
    enabled: boolean;
    coworkers: number;
    /** The window the person set, or null for the provider's own. */
    contextWindow: number | null;
    lastTest: {
      at: string;
      ok: boolean;
      status: number | null;
      reason: string | null;
    } | null;
  }[];
  templates: { id: string; allowsBaseUrl: boolean }[];
};

type Written = { model: { id: string; apiKey: string; credentialId: string } };

/** The seed: a provider template to connect through, and a person to connect it as. */
await runAsTenant("platform", async () => {
  await database
    .insert(providerTemplates)
    .values({ id: `tpl-${suite}`, label: "Test provider", allowsBaseUrl: true })
    .onConflictDoNothing();
});
for (const scope of [tenant, otherTenant]) {
  await runAsTenant(scope, async () => {
    await database
      .insert(users)
      .values({ id: scope, email: `${scope}@example.test`, name: scope });
  });
}

test("connecting a model masks the key and the row starts unused", async () => {
  const created = await call<Written>("POST", "/", {
    provider: `tpl-${suite}`,
    modelName: "gpt-6",
    apiKey: "sk-secret-abcdef34",
    baseUrl: "https://llm.internal/v1",
  });
  expect(created.status).toBe(201);
  expect(created.body.model.apiKey).toBe("****ef34");
  expect(
    JSON.stringify(created.body).includes("sk-secret-abcdef34"),
  ).toBeFalse();

  const library = await call<Library>("GET", "/");
  const row = library.body.models.find((entry) => entry.modelName === "gpt-6");
  expect(row?.coworkers).toBe(0);
  expect(row?.enabled).toBeTrue();
  expect(
    library.body.templates.some((entry) => entry.id === `tpl-${suite}`),
  ).toBeTrue();
});

test("two tenants connect the same model, and neither key is named after it", async () => {
  // Audit #9: the vault key used to be the model name, under a deployment-wide unique index, so the
  // second tenant to connect `gpt-shared` was refused — with an error that told it the first had.
  const written: { scope: string; id: string; credentialId: string }[] = [];
  for (const scope of [tenant, otherTenant]) {
    const created = await call<Written>(
      "POST",
      "/",
      {
        provider: `tpl-${suite}`,
        modelName: "gpt-shared",
        apiKey: `sk-${scope}-key`,
      },
      scope,
    );
    expect(created.status).toBe(201);
    written.push({
      scope,
      id: created.body.model.id,
      credentialId: created.body.model.credentialId,
    });
  }

  for (const { scope, id, credentialId } of written) {
    const [vault] = await runAsTenant(scope, () =>
      database
        .select({
          keyId: credentials.keyId,
          tenantId: credentials.tenantId,
          kind: credentials.kind,
          encryptedValue: credentials.encryptedValue,
        })
        .from(credentials)
        .where(eq(credentials.id, credentialId)),
    );
    // Named after the library row, never after text the tenant typed.
    expect(vault?.keyId).toBe(`model_registry:${id}`);
    expect(vault?.keyId.includes("gpt-shared")).toBeFalse();
    expect(vault?.tenantId).toBe(scope);
    // Sealed to its own row, and it opens there with the key that tenant gave.
    expect(JSON.parse(vault?.encryptedValue ?? "{}").version).toBe(2);
    await expect(
      openCredential(encryptionKey, {
        id: credentialId,
        tenantId: vault?.tenantId,
        kind: vault?.kind,
        encryptedValue: vault?.encryptedValue ?? "",
      }),
    ).resolves.toBe(`sk-${scope}-key`);
  }
  // Each tenant's key, opened in the other's row, does not open.
  const [first, second] = written;
  const [firstVault] = await runAsTenant(tenant, () =>
    database
      .select({ encryptedValue: credentials.encryptedValue })
      .from(credentials)
      .where(eq(credentials.id, first!.credentialId)),
  );
  await expect(
    openCredential(encryptionKey, {
      id: second!.credentialId,
      tenantId: otherTenant,
      kind: "model",
      encryptedValue: firstVault?.encryptedValue ?? "",
    }),
  ).rejects.toThrow();

  // Gone again, so the rest of the suite describes the library it set up.
  for (const { scope, id } of written) {
    expect((await call("DELETE", `/${id}`, undefined, scope)).status).toBe(200);
  }
});

test("the library says which models the administrator's allowlist holds back", async () => {
  const modelName = `held-${randomUUID()}`;
  const created = await call<{ model: { id: string } }>("POST", "/", {
    provider: `tpl-${suite}`,
    modelName,
    apiKey: "sk-secret-allow01",
    baseUrl: "https://llm.internal/v1",
  });
  expect(created.status).toBe(201);
  const allowed = async () =>
    (
      await call<{ models: { id: string; allowed: boolean }[] }>("GET", "/")
    ).body.models.find((row) => row.id === created.body.model.id)?.allowed;
  try {
    expect(await allowed()).toBe(true);
    allowlist = ["openai/gpt-6"];
    expect(await allowed()).toBe(false);
    allowlist = [`tpl-${suite}/${modelName}`];
    expect(await allowed()).toBe(true);
  } finally {
    allowlist = null;
  }
});

test("switching a model off is a write the library shows", async () => {
  const library = await call<Library>("GET", "/");
  const row = library.body.models.find((entry) => entry.modelName === "gpt-6");
  if (!row) throw new Error("The connected model disappeared.");

  const patched = await call<{ model: { enabled: boolean } }>(
    "PATCH",
    `/${row.id}`,
    { enabled: false },
  );
  expect(patched.status).toBe(200);
  expect(patched.body.model.enabled).toBeFalse();

  const again = await call<Library>("GET", "/");
  expect(
    again.body.models.find((entry) => entry.id === row.id)?.enabled,
  ).toBeFalse();

  const nothing = await call("PATCH", `/${row.id}`, {});
  expect(nothing.status).toBe(400);

  // Back on, so the rest of the suite describes a usable library.
  await call("PATCH", `/${row.id}`, { enabled: true });
});

test("a bound coworker is counted, named, and answered with the model it chose", async () => {
  const library = await call<Library>("GET", "/");
  const row = library.body.models.find((entry) => entry.modelName === "gpt-6");
  if (!row) throw new Error("The connected model disappeared.");

  const agentId = `${suite}-dev`;
  await runAsTenant(tenant, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "开发者",
      type: "built_in",
      configuration: { systemPrompt: "Write the code." },
    });
    await database.insert(agentProfiles).values({
      agentId,
      ownerUserId: tenant,
      title: "Developer",
      roleDescription: "Writes the code.",
      avatarSeed: suite,
      visibility: "private",
      modelRef: row.id,
    });
  });

  const listed = await call<Library>("GET", "/");
  expect(
    listed.body.models.find((entry) => entry.id === row.id)?.coworkers,
  ).toBe(1);

  const references = await call<{
    references: number;
    coworkers: { id: string; name: string }[];
  }>("GET", `/${row.id}/references`);
  expect(references.body.references).toBe(1);
  // Named, because "which ones" is the question a count cannot answer.
  expect(references.body.coworkers[0]?.name).toBe("开发者");

  // The run itself: the binding the screen shows is the binding the resolver hands over.
  const resolve = createAgentModelResolver(
    database,
    credentialStore as unknown as CredentialSecretReader,
    encryptionKey,
  );
  const model = await runAsTenant(tenant, () => resolve(agentId));
  expect((model as unknown as { modelId: string }).modelId).toBe("gpt-6");
});

test("a model still in use is refused with 409 and kept, then removed once unbound", async () => {
  const library = await call<Library>("GET", "/");
  const row = library.body.models.find((entry) => entry.modelName === "gpt-6");
  if (!row) throw new Error("The connected model disappeared.");
  const [entry] = await runAsTenant(tenant, () =>
    database
      .select({ credentialId: modelRegistry.credentialId })
      .from(modelRegistry)
      .where(eq(modelRegistry.id, row.id)),
  );

  // Audit #13: bypassing the screen must not silently unbind a coworker (`on delete set null`).
  const refused = await call<{
    error: string;
    code: string;
    references: number;
  }>("DELETE", `/${row.id}`);
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("model_in_use");
  expect(refused.body.references).toBe(1);
  expect(typeof refused.body.error).toBe("string");

  const [kept] = await runAsTenant(tenant, () =>
    database
      .select({ id: modelRegistry.id })
      .from(modelRegistry)
      .where(eq(modelRegistry.id, row.id)),
  );
  expect(kept?.id).toBe(row.id);
  const [stillBound] = await runAsTenant(tenant, () =>
    database
      .select({ modelRef: agentProfiles.modelRef })
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, `${suite}-dev`)),
  );
  expect(stillBound?.modelRef).toBe(row.id);
  const [vaultKept] = await runAsTenant(tenant, () =>
    database
      .select({ revokedAt: credentials.revokedAt })
      .from(credentials)
      .where(eq(credentials.id, entry!.credentialId!)),
  );
  expect(vaultKept?.revokedAt).toBeNull();

  // Unbound, the same delete goes through and the key goes with the model.
  await runAsTenant(tenant, () =>
    database
      .update(agentProfiles)
      .set({ modelRef: null })
      .where(eq(agentProfiles.agentId, `${suite}-dev`)),
  );
  const removed = await call("DELETE", `/${row.id}`);
  expect(removed.status).toBe(200);

  const [gone] = await runAsTenant(tenant, () =>
    database
      .select({ id: modelRegistry.id })
      .from(modelRegistry)
      .where(eq(modelRegistry.id, row.id)),
  );
  expect(gone).toBeUndefined();
  const [vault] = await runAsTenant(tenant, () =>
    database
      .select({ revokedAt: credentials.revokedAt })
      .from(credentials)
      .where(eq(credentials.id, entry!.credentialId!)),
  );
  expect(vault?.revokedAt).not.toBeNull();

  const missing = await call("DELETE", `/${row.id}`);
  expect(missing.status).toBe(404);
});

test("the board says which model answered each task", async () => {
  const runId = `${suite}-run`;
  await runAsTenant(tenant, async () => {
    const [task] = await database
      .insert(tasks)
      .values({
        title: "Write the parser",
        executorAgentId: `${suite}-dev`,
        source: "chat",
        runRef: runId,
      })
      .returning({ id: tasks.id });
    await database.insert(modelUsage).values({
      agentId: `${suite}-dev`,
      runId,
      model: "zhipu/glm-5.3",
      source: "bound",
      allowed: true,
    });
    return task.id;
  });

  const response = await runAsTenant(tenant, () =>
    taskRoutes.request(new Request("http://xiongbao.test/")),
  );
  const body = (await response.json()) as {
    tasks: { runRef: string; model: string | null }[];
  };
  const listed = body.tasks.find((entry) => entry.runRef === runId);
  expect(listed?.model).toBe("zhipu/glm-5.3");

  const [other] = await runAsTenant(tenant, () =>
    database
      .insert(tasks)
      .values({
        title: "Not run yet",
        executorAgentId: `${suite}-dev`,
        source: "chat",
      })
      .returning({ id: tasks.id }),
  );
  const second = await runAsTenant(tenant, () =>
    taskRoutes.request(new Request("http://xiongbao.test/")),
  );
  const secondBody = (await second.json()) as {
    tasks: { id: string; model: string | null }[];
  };
  expect(
    secondBody.tasks.find((entry) => entry.id === other.id)?.model,
  ).toBeNull();
});

/**
 * Audit defect #6: the probe POSTs the tenant's key to the tenant's base URL, so the address is
 * checked when it is stored and again, with DNS, before every probe — and a refused probe sends
 * nothing at all. The resolver and the network are stand-ins that record what they were asked.
 */
describe("a model endpoint inside the deployment is never sent the key", () => {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input instanceof Request ? input.url : input),
      init,
    });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const lookup = async (hostname: string) =>
    hostname === "rebind.example.test"
      ? [{ address: "127.0.0.1", family: 4 }]
      : [{ address: "93.184.216.34", family: 4 }];
  const guarded = createModelRoutes(
    database,
    requireUser,
    credentialStore,
    encryptionKey,
    undefined,
    { outbound: { lookup, fetchImpl } },
  );
  const callGuarded = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> => {
    const response = await runAsTenant(tenant, () =>
      guarded.request(
        new Request(`http://xiongbao.test${path}`, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
        }),
      ),
    );
    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as T,
    };
  };

  test("an internal or metadata base URL is refused before it is stored", async () => {
    for (const baseUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/v1",
      "https://[::ffff:127.0.0.1]/v1",
      "http://api.example.com/v1",
    ]) {
      const created = await callGuarded<{ error: string }>("POST", "/", {
        provider: `tpl-${suite}`,
        modelName: "ssrf-refused",
        apiKey: "sk-ssrf-refused-0001",
        baseUrl,
      });
      expect(created.status).toBe(400);
    }
    const library = await callGuarded<Library>("GET", "/");
    expect(
      library.body.models.some((entry) => entry.modelName === "ssrf-refused"),
    ).toBeFalse();
    expect(sent).toHaveLength(0);
  });

  test("a name that resolves to loopback is refused at probe time, with nothing sent", async () => {
    const created = await callGuarded<Written>("POST", "/", {
      provider: `tpl-${suite}`,
      modelName: "ssrf-rebind",
      apiKey: "sk-ssrf-rebind-0002",
      baseUrl: "https://rebind.example.test/v1",
    });
    expect(created.status).toBe(201);

    const probed = await callGuarded<{ ok: boolean; error?: string }>(
      "POST",
      `/${created.body.model.id}/test`,
    );
    expect(probed.status).toBe(400);
    expect(probed.body.ok).toBeFalse();
    expect(JSON.stringify(probed.body)).not.toContain("sk-ssrf-rebind-0002");
    expect(sent).toHaveLength(0);

    await callGuarded("DELETE", `/${created.body.model.id}`);
  });

  test("a stored metadata URL from before the check is refused at probe time", async () => {
    const created = await callGuarded<Written>("POST", "/", {
      provider: `tpl-${suite}`,
      modelName: "ssrf-legacy",
      apiKey: "sk-ssrf-legacy-0003",
      baseUrl: "https://legacy.example.test/v1",
    });
    expect(created.status).toBe(201);
    // As a row written before this check existed would hold it.
    await runAsTenant(tenant, () =>
      database
        .update(modelRegistry)
        .set({ baseUrl: "http://169.254.169.254/latest" })
        .where(eq(modelRegistry.id, created.body.model.id)),
    );

    const probed = await callGuarded<{ ok: boolean }>(
      "POST",
      `/${created.body.model.id}/test`,
    );
    expect(probed.status).toBe(400);
    expect(probed.body.ok).toBeFalse();
    expect(sent).toHaveLength(0);

    await callGuarded("DELETE", `/${created.body.model.id}`);
  });
});

describe("模型最近一次测试结果", () => {
  let nextStatus = 401;
  const fetchImpl = (async () =>
    new Response("sk-secret-body", {
      status: nextStatus,
    })) as unknown as typeof fetch;
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const withProbe = createModelRoutes(
    database,
    requireUser,
    credentialStore,
    encryptionKey,
    undefined,
    { outbound: { lookup, fetchImpl } },
  );
  const post = async <T>(method: string, path: string, body?: unknown) => {
    const response = await runAsTenant(tenant, () =>
      withProbe.request(
        new Request(`http://xiongbao.test${path}`, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
        }),
      ),
    );
    return (await response.json().catch(() => null)) as T;
  };
  const create = async (name: string) =>
    (
      await post<Written>("POST", "/", {
        provider: `tpl-${suite}`,
        modelName: name,
        apiKey: `sk-${name}-key-0001`,
        baseUrl: "https://probe.example.test/v1",
      })
    ).model.id;
  const find = async (id: string) =>
    (await post<Library>("GET", "/")).models.find((m) => m.id === id);

  test("测试一次后，模型库列出最近一次测试：时间、失败、401、一句话原因", async () => {
    const id = await create("last-401");
    nextStatus = 401;
    await post("POST", `/${id}/test`);
    const model = await find(id);
    expect(model?.lastTest).toMatchObject({
      ok: false,
      status: 401,
      reason: "HTTP 401",
    });
    expect(typeof model?.lastTest?.at).toBe("string");
    nextStatus = 200;
    await post("POST", `/${id}/test`);
    expect((await find(id))?.lastTest).toMatchObject({
      ok: true,
      status: 200,
      reason: null,
    });
  });

  test("没测过的模型 lastTest 为 null", async () => {
    const id = await create("never-tested");
    expect((await find(id))?.lastTest).toBeNull();
  });

  test("测试结果不含响应正文和密钥", async () => {
    const id = await create("last-503");
    nextStatus = 503;
    await post("POST", `/${id}/test`);
    const model = await find(id);
    expect(model?.lastTest?.status).toBe(503);
    expect(JSON.stringify(model)).not.toContain("sk-secret-body");
    expect(JSON.stringify(model)).not.toContain("sk-last-503-key-0001");
  });
});

afterAll(async () => {
  for (const scope of [tenant, otherTenant, "platform"]) {
    await runAsTenant(scope, async () => {
      if (scope !== "platform") {
        await database.delete(agentProfiles);
        await database.delete(tasks);
        await database.delete(modelUsage);
        await database.delete(agents);
        await database.delete(modelRegistry);
        await database.delete(credentials);
        await database.delete(users);
      }
      await database
        .delete(providerTemplates)
        .where(eq(providerTemplates.id, `tpl-${suite}`));
    });
  }
  await runAsTenant("platform", () =>
    database
      .delete(modelRegistry)
      .where(inArray(modelRegistry.tenantId, [tenant, otherTenant])),
  );
  await database.$client.close();
});

test("adding a model pre-fills context_window from the catalogue", async () => {
  const known = await call<{ model: { contextWindow: number | null } }>(
    "POST",
    "/",
    {
      provider: `tpl-${suite}`,
      modelName: "gpt-6",
      apiKey: "sk-secret-window01",
      baseUrl: "https://llm.internal/v1",
    },
  );
  expect(known.status).toBe(201);
  expect(known.body.model.contextWindow).toBe(400_000);
  const unknown = await call<{ model: { contextWindow: number | null } }>(
    "POST",
    "/",
    {
      provider: `tpl-${suite}`,
      modelName: "home-made-1",
      apiKey: "sk-secret-window02",
      baseUrl: "https://llm.internal/v1",
    },
  );
  expect(unknown.status).toBe(201);
  expect(unknown.body.model.contextWindow).toBeNull();
});

test("admin can edit context_window", async () => {
  const created = await call<{ model: { id: string } }>("POST", "/", {
    provider: `tpl-${suite}`,
    modelName: "edit-window-1",
    apiKey: "sk-secret-window03",
    baseUrl: "https://llm.internal/v1",
  });
  const id = created.body.model.id;
  const set = await call<{ model: { contextWindow: number | null } }>(
    "PATCH",
    `/${id}`,
    { contextWindow: 128_000 },
  );
  expect(set.status).toBe(200);
  expect(set.body.model.contextWindow).toBe(128_000);
  for (const bad of [0, -1, 1.5, "big"]) {
    const refused = await call("PATCH", `/${id}`, { contextWindow: bad });
    expect(refused.status).toBe(400);
  }
  const cleared = await call<{ model: { contextWindow: number | null } }>(
    "PATCH",
    `/${id}`,
    { contextWindow: null },
  );
  expect(cleared.status).toBe(200);
  expect(cleared.body.model.contextWindow).toBeNull();
  const library = await call<Library>("GET", "/");
  expect(
    library.body.models.find((m) => m.id === id)?.contextWindow,
  ).toBeNull();
});

test("another tenant cannot edit context_window through the route", async () => {
  const created = await call<{ model: { id: string } }>("POST", "/", {
    provider: `tpl-${suite}`,
    modelName: "private-window-1",
    apiKey: "sk-secret-window04",
    baseUrl: "https://llm.internal/v1",
  });
  const id = created.body.model.id;
  await call("PATCH", `/${id}`, { contextWindow: 64_000 });
  const stolen = await call(
    "PATCH",
    `/${id}`,
    { contextWindow: 1 },
    otherTenant,
  );
  expect(stolen.status).toBe(404);
  const library = await call<{
    models: { id: string; contextWindow: number | null }[];
  }>("GET", "/");
  expect(library.body.models.find((m) => m.id === id)?.contextWindow).toBe(
    64_000,
  );
});

test("a DeepSeek model added through the deepseek template gets its context window from the catalogue", async () => {
  await runAsTenant("platform", async () => {
    await database
      .insert(providerTemplates)
      .values({ id: "deepseek", label: "DeepSeek", allowsBaseUrl: false })
      .onConflictDoNothing();
  });
  const catalogue = createModelCatalogue({
    model: { provider: "openai", defaultModel: "gpt-5.5" },
    apiKey: async () => "sk-x",
    environment: {},
    fetch: (async (url: string | URL | Request) =>
      String(url).includes("capabilities.test")
        ? new Response(
            JSON.stringify({
              openai: { models: { "gpt-5.5": {} } },
              deepseek: {
                models: { "deepseek-v9": { limit: { context: 777_000 } } },
              },
            }),
          )
        : new Response(JSON.stringify({ data: [] }))) as typeof fetch,
    capabilitiesUrl: "https://capabilities.test/api.json",
  });
  await catalogue.refresh();
  const deepseekRoutes = createModelRoutes(
    database,
    requireUser,
    credentialStore,
    encryptionKey,
    undefined,
    {
      contextWindowFor: (provider, name, baseUrl) =>
        catalogue.contextWindowFor(provider, name, baseUrl),
    },
  );
  const response = await runAsTenant(tenant, () =>
    deepseekRoutes.request(
      new Request("http://xiongbao.test/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          modelName: "deepseek-v9",
          apiKey: "sk-secret-deepseek1",
        }),
      }),
    ),
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as {
    model: { contextWindow: number | null };
  };
  expect(body.model.contextWindow).toBe(777_000);
});
