import { afterAll, expect, test } from "bun:test";
import { generateText } from "ai";
import { eq } from "drizzle-orm";
import { libraryPick } from "../../shared/model-pick";
import {
  createAgentProfileStore,
  ModelBindingConflictError,
  ModelBindingNotApplicableError,
  ModelNotInLibraryError,
} from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createCredentialStore, encryptSecret } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  credentials,
  modelRegistry,
  users,
} from "../src/db/schema";
import { createModelPicks } from "../src/models/model-picks";
import {
  boundModelName,
  createAgentModelResolver,
  languageModelFor,
} from "../src/models/runtime-resolver";
import type { OutboundPolicy } from "../src/net/outbound-guard";
import {
  asPlatform,
  runAsTenant,
  TenantContextError,
} from "../src/tenant/context";
import { createFlowModelResolver } from "../src/wakerflows/model";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Ticket 012 acceptance (spec test decision #5): the model a run speaks with is the model the
 * coworker was bound to, per coworker and inside one tenant — 开发 on GPT-6 and 审核 on GLM-5.3 at the
 * same time — and every reason a binding might not hold (none, switched off, withdrawn key, another
 * tenant's row) falls back to the deployment's model instead of failing the turn.
 */
const url = testDatabaseUrl();
const db = createDatabase(url, TEST_POOL);
// Thirty-two bytes of key material, base64, which is what `aesKey` above the vault requires.
const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const credentialStore = createCredentialStore(db);
const resolveModel = createAgentModelResolver(
  db,
  credentialStore,
  encryptionKey,
);

const marker = `model-bind-${Date.now()}`;
const tenantA = `${marker}-a`;
const tenantB = `${marker}-b`;

/** One connected model in one tenant's library, keyed with a live vault row. */
async function connectModel(
  tenant: string,
  provider: string,
  modelName: string,
  apiKey = "sk-live",
  baseUrl: string | null = null,
): Promise<string> {
  return runAsTenant(tenant, async () => {
    const credential = await credentialStore.create({
      kind: "model",
      provider,
      // The live-key index is not tenant-scoped, so two tenants connecting the same model name must
      // not collide on it — the same fact a person hits when they name a key after its model.
      keyId: `${tenant}-${modelName}-${marker}`,
      encryptedValue: await encryptSecret(encryptionKey, apiKey),
      metadata: {},
    });
    const [row] = await db
      .insert(modelRegistry)
      .values({ provider, modelName, baseUrl, credentialId: credential.id })
      .returning({ id: modelRegistry.id });
    return row.id;
  });
}

/**
 * One coworker, bound or not.
 *
 * `owner` is the person it belongs to, and is only passed where the test needs somebody to be able
 * to edit it: the column is a real foreign key into `users`, so an owner that was never created
 * fails the insert rather than reading back as null.
 */
async function newCoworker(
  tenant: string,
  id: string,
  modelRef: string | null,
  runs: "built_in" | "remote_ag_ui" = "built_in",
  owner?: string,
): Promise<string> {
  return runAsTenant(tenant, async () => {
    const [agent] = await db
      .insert(agents)
      .values({
        id,
        name: id,
        type: runs,
        configuration:
          runs === "built_in"
            ? { systemPrompt: "test" }
            : { endpoint: "https://elsewhere.example.test/ag-ui" },
      })
      .returning({ id: agents.id });
    await db.insert(agentProfiles).values({
      agentId: agent.id,
      ownerUserId: owner ?? null,
      title: id,
      roleDescription: "测试员工",
      avatarSeed: marker,
      visibility: "private",
      modelRef,
    });
    return agent.id;
  });
}

function modelId(model: Awaited<ReturnType<typeof resolveModel>>): string {
  const value = model as unknown as { modelId?: string } | null;
  return value?.modelId ?? "";
}

test("two coworkers in one tenant answer on their own two models", async () => {
  const developer = await connectModel(tenantA, "openai", "gpt-6");
  const reviewer = await connectModel(tenantA, "zhipu", "glm-5.3");
  const developerId = await newCoworker(tenantA, `${marker}-dev`, developer);
  const reviewerId = await newCoworker(tenantA, `${marker}-reviewer`, reviewer);

  const devModel = await runAsTenant(tenantA, () => resolveModel(developerId));
  const reviewModel = await runAsTenant(tenantA, () =>
    resolveModel(reviewerId),
  );

  expect(modelId(devModel)).toBe("gpt-6");
  expect(modelId(reviewModel)).toBe("glm-5.3");
  // The name the usage row and the allowlist get, per coworker and not per deployment.
  expect(
    await runAsTenant(tenantA, () => boundModelName(db, developerId)),
  ).toBe("openai/gpt-6");
  expect(await runAsTenant(tenantA, () => boundModelName(db, reviewerId))).toBe(
    "zhipu/glm-5.3",
  );

  await cleanup();
});

test("an unbound coworker gets no model, so the deployment's answers", async () => {
  await connectModel(tenantA, "openai", "gpt-6");
  const unbound = await newCoworker(tenantA, `${marker}-plain`, null);

  expect(await runAsTenant(tenantA, () => resolveModel(unbound))).toBeNull();
  expect(
    await runAsTenant(tenantA, () => boundModelName(db, unbound)),
  ).toBeNull();

  await cleanup();
});

test("another tenant's model is not a binding", async () => {
  const foreign = await connectModel(tenantB, "openai", "gpt-6");
  // The foreign key is not stopped by row-level security, so a dangling-across-tenants id can be
  // written; what must refuse it is the read that turns the id into a model.
  const thief = await newCoworker(tenantA, `${marker}-thief`, foreign);

  expect(await runAsTenant(tenantA, () => resolveModel(thief))).toBeNull();
  expect(await runAsTenant(tenantB, () => resolveModel(thief))).toBeNull();
  expect(
    await runAsTenant(tenantA, () => boundModelName(db, thief)),
  ).toBeNull();

  await cleanup();
});

test("a switched-off model or a withdrawn key costs the binding, not the turn", async () => {
  const off = await connectModel(tenantA, "openai", "gpt-6");
  const withdrawn = await connectModel(tenantA, "zhipu", "glm-5.3");
  const switchedOff = await newCoworker(tenantA, `${marker}-off`, off);
  const keyGone = await newCoworker(tenantA, `${marker}-keygone`, withdrawn);

  await runAsTenant(tenantA, () =>
    db
      .update(modelRegistry)
      .set({ enabled: false })
      .where(eq(modelRegistry.id, off)),
  );
  await runAsTenant(tenantA, () =>
    db
      .update(credentials)
      .set({ revokedAt: new Date() })
      .where(eq(credentials.keyId, `${tenantA}-glm-5.3-${marker}`)),
  );

  expect(
    await runAsTenant(tenantA, () => resolveModel(switchedOff)),
  ).toBeNull();
  expect(await runAsTenant(tenantA, () => resolveModel(keyGone))).toBeNull();

  await cleanup();
});

/**
 * Which frames read a binding (G01-E P4, decision-tests).
 *
 * A read with no frame at all is a bug, not "unbound": every access needs a frame, so it rejects
 * with `TenantContextError` instead of quietly falling back to the deployment's model. The catalogue
 * frame `system` and a stranger's frame hold none of this; the owner's frame does; and `platform`
 * (an admin's controls, background work) reads the owner's binding but still refuses a model row
 * that belongs to another tenant.
 */
test("a binding is read only in a frame that can see it", async () => {
  const bound = await connectModel(tenantA, "openai", "gpt-6");
  const coworker = await newCoworker(tenantA, `${marker}-scope`, bound);
  const foreign = await connectModel(tenantB, "openai", "gpt-6");
  const thief = await newCoworker(tenantA, `${marker}-scope-thief`, foreign);

  // (a) No frame: refused out loud.
  await expect(resolveModel(coworker)).rejects.toBeInstanceOf(
    TenantContextError,
  );
  // (b) The catalogue frame sees the platform's own partition, which holds none of this.
  expect(await runAsTenant("system", () => resolveModel(coworker))).toBeNull();
  // (c) A stranger's frame does not see tenantA's coworker.
  expect(await runAsTenant(tenantB, () => resolveModel(coworker))).toBeNull();
  // (d) Positive control: the owner's frame resolves the binding.
  expect(
    modelId(await runAsTenant(tenantA, () => resolveModel(coworker))),
  ).toBe("gpt-6");
  // (e) `platform` sees across tenants, so it resolves tenantA's binding, and the tenancy
  // comparison still refuses a pointer into tenantB's library.
  expect(modelId(await asPlatform(() => resolveModel(coworker)))).toBe("gpt-6");
  expect(await asPlatform(() => resolveModel(thief))).toBeNull();

  await cleanup();
});

test("the provider shape decides the endpoint the model is dialled at", () => {
  const openai = languageModelFor("openai", null, "gpt-6", "sk-1");
  const custom = languageModelFor(
    "custom",
    "https://llm.internal/v1",
    "local-1",
    "sk-2",
  );
  expect((openai as unknown as { modelId: string }).modelId).toBe("gpt-6");
  expect(
    (custom as unknown as { modelId: string; provider: string }).modelId,
  ).toBe("local-1");
});

/**
 * Audit defect #6 at the two runtime paths that dial a tenant's library row: a coworker's run (the
 * resolver the server wires) and WakerFlow planning. Both must hand the deployment's outbound policy
 * to the provider client, so a row whose base URL resolves inside the deployment is never sent the
 * tenant's key. The network and the resolver are stand-ins; nothing leaves the process. The public
 * row is the control: its one recorded request proves the policy's network is the one in use, so
 * "nothing was sent" for the inside row cannot pass by the request going somewhere else.
 */
function recordedNetwork(): { policy: OutboundPolicy; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    policy: {
      lookup: async (hostname: string) => [
        {
          address: hostname.includes("inside") ? "10.0.0.5" : "93.184.216.34",
          family: 4,
        },
      ],
      fetchImpl: (async (input: RequestInfo | URL) => {
        calls.push(String(input instanceof Request ? input.url : input));
        return new Response("{}", { status: 500 });
      }) as unknown as typeof fetch,
    },
  };
}

async function insideAndPublicRows(): Promise<{
  inside: string;
  outside: string;
}> {
  const inside = await connectModel(
    tenantA,
    "openai",
    "gpt-inside",
    "sk-inside-secret",
    "https://llm.inside.example.test/v1",
  );
  const outside = await connectModel(
    tenantA,
    "openai",
    "gpt-public",
    "sk-public-secret",
    "https://llm.example.test/v1",
  );
  return { inside, outside };
}

async function attempt(model: unknown): Promise<void> {
  await expect(
    generateText({
      model: model as Parameters<typeof generateText>[0]["model"],
      prompt: "ping",
      maxRetries: 0,
    }),
  ).rejects.toBeDefined();
}

test("a coworker bound to an endpoint inside the deployment never sends it the key", async () => {
  const network = recordedNetwork();
  const guarded = createAgentModelResolver(
    db,
    credentialStore,
    encryptionKey,
    async () => undefined,
    { outbound: network.policy },
  );
  const { inside, outside } = await insideAndPublicRows();
  const insideBot = await newCoworker(tenantA, `${marker}-inside`, inside);
  const publicBot = await newCoworker(tenantA, `${marker}-public`, outside);

  await attempt(await runAsTenant(tenantA, () => guarded(publicBot)));
  expect(network.calls).toEqual([
    "https://llm.example.test/v1/chat/completions",
  ]);
  await attempt(await runAsTenant(tenantA, () => guarded(insideBot)));
  expect(network.calls).toHaveLength(1);

  await cleanup();
});

test("a WakerFlow planned on a library row inside the deployment never sends it the key", async () => {
  const network = recordedNetwork();
  const flows = createFlowModelResolver({
    database: db,
    encryptionKey,
    outbound: network.policy,
  });
  const { inside, outside } = await insideAndPublicRows();

  await attempt((await flows.resolve(tenantA, outside)).model);
  expect(network.calls).toEqual([
    "https://llm.example.test/v1/chat/completions",
  ]);
  await attempt((await flows.resolve(tenantA, inside)).model);
  expect(network.calls).toHaveLength(1);

  await cleanup();
});

async function cleanup(): Promise<void> {
  for (const tenant of [tenantA, tenantB]) {
    await runAsTenant(tenant, async () => {
      await db.delete(agentProfiles);
      await db.delete(modelRegistry);
      await db.delete(credentials);
      await db.delete(agents);
      await db.delete(users);
    });
  }
}

/**
 * The person, who is also the tenant.
 *
 * The binding is written through the same store the coworker screen uses, so this is the whole path
 * from a pick on a form to a row a run reads — not just the read half.
 */
async function newPerson(tenant: string): Promise<AgentActor> {
  return runAsTenant(tenant, async () => {
    await db
      .insert(users)
      .values({ id: tenant, email: `${tenant}@example.test`, name: tenant })
      .onConflictDoNothing();
    return { id: tenant, role: "user" as const };
  });
}

const form = {
  name: "开发",
  title: "Developer",
  roleDescription: "Writes the code.",
  visibility: "private" as const,
};

test("a binding is written, left alone, and cleared through the profile store", async () => {
  const actor = await newPerson(tenantA);
  const store = createAgentProfileStore(db, undefined);
  const model = await connectModel(tenantA, "openai", "gpt-6");
  const coworker = await newCoworker(
    tenantA,
    `${marker}-write`,
    null,
    "built_in",
    actor.id,
  );

  const bound = await runAsTenant(tenantA, () =>
    store.update(actor, coworker, { ...form, modelRef: model }),
  );
  expect(bound.modelRef).toBe(model);
  // The write and the read agree: what the person picked is what the run speaks with.
  expect(
    modelId(await runAsTenant(tenantA, () => resolveModel(coworker))),
  ).toBe("gpt-6");

  const renamed = await runAsTenant(tenantA, () =>
    store.update(actor, coworker, { ...form, name: "开发者" }),
  );
  expect(renamed.modelRef).toBe(model);

  const cleared = await runAsTenant(tenantA, () =>
    store.update(actor, coworker, { ...form, modelRef: null }),
  );
  expect(cleared.modelRef).toBeNull();
  expect(await runAsTenant(tenantA, () => resolveModel(coworker))).toBeNull();

  await cleanup();
});

test("a model from another tenant's library is refused as a binding", async () => {
  const actor = await newPerson(tenantA);
  const store = createAgentProfileStore(db, undefined);
  const foreign = await connectModel(tenantB, "openai", "gpt-6");
  const coworker = await newCoworker(
    tenantA,
    `${marker}-refused`,
    null,
    "built_in",
    actor.id,
  );

  let refused: unknown;
  try {
    await runAsTenant(tenantA, () =>
      store.update(actor, coworker, { ...form, modelRef: foreign }),
    );
  } catch (error) {
    refused = error;
  }
  // The foreign key alone would have taken it: a foreign key is not stopped by row-level security.
  expect(refused).toBeInstanceOf(ModelNotInLibraryError);
  expect(
    await runAsTenant(tenantA, () =>
      db
        .select({ modelRef: agentProfiles.modelRef })
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, coworker)),
    ),
  ).toEqual([{ modelRef: null }]);

  await cleanup();
});

test("one of the deployment's own models by name: written, exclusive with a library model, and cleared", async () => {
  const actor = await newPerson(tenantA);
  const store = createAgentProfileStore(db, undefined);
  const model = await connectModel(tenantA, "openai", "gpt-6");
  const coworker = await newCoworker(
    tenantA,
    `${marker}-named`,
    model,
    "built_in",
    actor.id,
  );
  let offered = ["deepseek-flash"];
  const picks = createModelPicks({
    database: db,
    allowed: async () => offered,
  });
  const update = (input: Record<string, unknown>) =>
    runAsTenant(tenantA, () =>
      store.update(actor, coworker, { ...form, ...input }),
    );
  const speaks = () =>
    runAsTenant(tenantA, () => picks.employeeModel(coworker));

  const named = await update({ deploymentModel: "deepseek-flash" });
  expect(named).toMatchObject({
    deploymentModel: "deepseek-flash",
    modelRef: null,
    platformModelRef: null,
  });
  expect(await speaks()).toBe("deepseek-flash");
  // Its library model no longer answers for it.
  expect(await runAsTenant(tenantA, () => resolveModel(coworker))).toBeNull();
  // A save that says nothing about the model leaves it.
  expect((await update({ name: "开发者" })).deploymentModel).toBe(
    "deepseek-flash",
  );
  // Withdrawn from the catalogue: the run takes the default, and the setting stays for its return.
  offered = [];
  expect(await speaks()).toBeUndefined();
  offered = ["deepseek-flash"];

  const bound = await update({ modelRef: model });
  expect(bound).toMatchObject({ modelRef: model, deploymentModel: null });
  expect(await speaks()).toBeUndefined();
  // Clearing the library model does not bring the older name back.
  expect((await update({ modelRef: null })).deploymentModel).toBeNull();

  await update({ deploymentModel: "deepseek-flash" });
  expect((await update({ deploymentModel: null })).deploymentModel).toBeNull();
  expect(await speaks()).toBeUndefined();
  await expect(
    update({ modelRef: model, deploymentModel: "deepseek-flash" }),
  ).rejects.toBeInstanceOf(ModelBindingConflictError);

  const remote = await newCoworker(
    tenantA,
    `${marker}-named-remote`,
    null,
    "remote_ag_ui",
    actor.id,
  );
  await expect(
    runAsTenant(tenantA, () =>
      store.update(actor, remote, {
        ...form,
        deploymentModel: "deepseek-flash",
      }),
    ),
  ).rejects.toBeInstanceOf(ModelBindingNotApplicableError);

  await cleanup();
});

test("a library model picked for one run: whose choice it is decides whose library it comes from", async () => {
  const own = await connectModel(tenantA, "openai", "gpt-6");
  const picked = await connectModel(tenantA, "zhipu", "glm-5.3");
  const foreign = await connectModel(tenantB, "openai", "gpt-foreign");
  const coworker = await newCoworker(tenantA, `${marker}-picked`, own);
  const speak = (tenant: string, modelRef: string, by: "employee" | "person") =>
    runAsTenant(tenant, () =>
      resolveModel(coworker, undefined, {
        pick: { kind: "library", modelRef, by },
      }),
    );

  // In place of its own binding, which is gpt-6.
  expect(modelId(await speak(tenantA, picked, "employee"))).toBe("glm-5.3");
  expect(modelId(await speak(tenantA, picked, "person"))).toBe("glm-5.3");
  // Somebody else's row is no model, whichever way it is named.
  expect(await speak(tenantA, foreign, "employee")).toBeNull();
  expect(await speak(tenantA, foreign, "person")).toBeNull();
  // The person asking brings their own library, whoever the coworker belongs to.
  expect(modelId(await speak(tenantB, foreign, "person"))).toBe("gpt-foreign");
  expect(await speak(tenantB, picked, "person")).toBeNull();

  let allowlist = { enabled: false, models: [] as string[] };
  const picks = createModelPicks({
    database: db,
    allowed: async () => [],
    allowlist: () => allowlist,
  });
  const says = () =>
    runAsTenant(tenantA, () => picks.binding(libraryPick(picked), "person"));
  expect(await says()).toMatchObject({
    name: "zhipu/glm-5.3",
    label: "glm-5.3",
  });
  // The administrator's list is not got around by picking from another shelf.
  allowlist = { enabled: true, models: ["openai/gpt-6"] };
  expect(await says()).toBeNull();
  allowlist = { enabled: true, models: ["zhipu/glm-5.3"] };
  expect(await says()).not.toBeNull();
  // On a subscription plan a run speaks only the plan's own models, so nothing else is offered.
  expect(
    await runAsTenant(tenantA, () =>
      createModelPicks({
        database: db,
        allowed: async () => [],
        plan: true,
      }).binding(libraryPick(picked), "person"),
    ),
  ).toBeNull();
  // Switched off, then its key withdrawn: neither is offered.
  await runAsTenant(tenantA, () =>
    db
      .update(modelRegistry)
      .set({ enabled: false })
      .where(eq(modelRegistry.id, picked)),
  );
  expect(await says()).toBeNull();
  expect(await speak(tenantA, picked, "person")).toBeNull();
  await runAsTenant(tenantA, () =>
    db
      .update(modelRegistry)
      .set({ enabled: true })
      .where(eq(modelRegistry.id, picked)),
  );
  await runAsTenant(tenantA, () =>
    db.update(credentials).set({ revokedAt: new Date() }),
  );
  expect(await says()).toBeNull();
  // A deployment model's name is the catalogue's to judge, not this one's.
  expect(
    await runAsTenant(tenantA, () => picks.binding("deepseek-flash", "person")),
  ).toBeNull();

  await cleanup();
});

test("a coworker that runs on another server is not offered a model", async () => {
  const actor = await newPerson(tenantA);
  const store = createAgentProfileStore(db, undefined);
  const model = await connectModel(tenantA, "openai", "gpt-6");
  const remote = await newCoworker(
    tenantA,
    `${marker}-remote`,
    null,
    "remote_ag_ui",
    actor.id,
  );

  let refused: unknown;
  try {
    await runAsTenant(tenantA, () =>
      store.update(actor, remote, { ...form, modelRef: model }),
    );
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(ModelBindingNotApplicableError);

  await cleanup();
});

afterAll(async () => {
  await db.$client.close();
});
