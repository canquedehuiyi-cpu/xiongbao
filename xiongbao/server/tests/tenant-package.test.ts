import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { installEnterpriseControls } from "../src/admin/controls";
import { createEnterpriseGate } from "../src/admin/gate";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { createAgentRoutes } from "../src/agents/routes";
import { createRuntimeAgentLoader } from "../src/agents/runtime-agents";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  channelAgents,
  channelMemberships,
  channels,
  composioConnections,
  deploymentPackages,
  pluginGrants,
  skills as skillsTable,
  skillTools,
  users,
} from "../src/db/schema";
import { setEdition } from "../src/edition";
import { runAsTenant } from "../src/tenant/context";
import {
  createApplicationConfiguration,
  deploymentNameOf,
  expandEnvironment,
  type LoadedTenantPackage,
  loadTenantPackage,
  synchronizeTenantPackage,
  validateTenantPackage,
  validateThemeCss,
} from "../src/tenant-package";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const createdAgentIds: string[] = [];
const createdChannelIds: string[] = [];
const createdPackageIds: string[] = [];
const createdTenantIds: string[] = [];
const createdUserIds: string[] = [];

/**
 * The package catalogue -- canonical agents, their ownerless profiles, deployment packages, and the
 * skills and grants a package ships -- lives in the `system` partition: `synchronizeTenantPackage`
 * writes it there in its own scope. The fixtures that stand in for rows the sync has to find, and the
 * reads that check what it wrote, run in that same partition, so they see exactly what the sync sees.
 */
const inCatalogue = <T>(work: () => Promise<T>) => runAsTenant("system", work);

afterEach(async () => {
  // Cleanup reaches every partition a fixture may have landed in, and several people's rows.
  await runAsTenant("platform", async () => {
    for (const channelId of createdChannelIds.splice(0)) {
      await database.delete(channels).where(eq(channels.id, channelId));
    }
    for (const agentId of createdAgentIds.splice(0)) {
      await database.delete(agents).where(eq(agents.id, agentId));
    }
    for (const packageId of createdPackageIds.splice(0)) {
      await database
        .delete(deploymentPackages)
        .where(eq(deploymentPackages.id, packageId));
    }
    for (const tenantId of createdTenantIds.splice(0)) {
      await database
        .delete(deploymentPackages)
        .where(eq(deploymentPackages.tenantId, tenantId));
    }
    for (const userId of createdUserIds.splice(0)) {
      await database.delete(users).where(eq(users.id, userId));
    }
  });
});

afterAll(async () => {
  await database.$client.close();
});

function packageAgent(
  overrides: Partial<LoadedTenantPackage["agents"][number]> = {},
): LoadedTenantPackage["agents"][number] {
  return {
    id: randomUUID(),
    name: "Package Assistant",
    title: "Everyday Work",
    roleDescription: "Help with everyday work.",
    type: "built_in",
    configuration: { systemPrompt: "Be helpful." },
    skills: [],
    ...overrides,
  };
}

function loadedPackage(
  agent: LoadedTenantPackage["agents"][number] = packageAgent(),
): LoadedTenantPackage {
  const tenantId = randomUUID();
  createdTenantIds.push(tenantId);
  return {
    tenantId,
    formerTenantIds: [],
    productName: "Package Test",
    stylesheet: null,
    agents: [agent],
    omittedAgentIds: [],
    channels: [],
    model: {
      provider: "openai",
      credentialSecretRef: "openai-key",
      defaultModel: "gpt-5.6-terra",
    },
    knowledgeSources: [],
    skills: [],
    themeCss: "",
    sourcePath: `/test/${randomUUID()}`,
    checksum: randomUUID(),
  };
}

async function createUser() {
  const userId = randomUUID();
  await runAsTenant(userId, () =>
    database.insert(users).values({
      id: userId,
      email: `${userId}@example.test`,
    }),
  );
  createdUserIds.push(userId);
  return userId;
}

async function createPackage(tenantId: string) {
  const [deploymentPackage] = await inCatalogue(async () =>
    database
      .insert(deploymentPackages)
      .values({
        tenantId,
        sourcePath: `/old/${randomUUID()}`,
        checksum: randomUUID(),
      })
      .returning(),
  );
  if (!deploymentPackage) throw new Error("Expected deployment package.");
  createdPackageIds.push(deploymentPackage.id);
  return deploymentPackage;
}

describe("tenant theme validation", () => {
  test("accepts approved variables in root and dark blocks", () => {
    expect(() =>
      validateThemeCss(`
        :root { --primary: oklch(0.32 0.09 250); }
        .dark { --primary: oklch(0.87 0.03 250); }
      `),
    ).not.toThrow();
  });

  test("rejects imports, selectors, and unsupported variables", () => {
    expect(() =>
      validateThemeCss('@import "https://example.com/theme.css";'),
    ).toThrow("must not contain imports or URLs");
    expect(() => validateThemeCss("body { color: red; }")).toThrow(
      "only define :root and .dark blocks",
    );
    expect(() => validateThemeCss(":root { --made-up: red; }")).toThrow(
      "is not an approved theme variable",
    );
  });

  /*
   * A comment is not something a theme defines.
   *
   * The rule this enforces, as `docs/configuration.md` states it, is about what a theme may define:
   * two blocks, approved variables, no imports and no URLs. A comment defines nothing, and a
   * stylesheet written by hand has one at the top saying whose brand it is.
   */
  test("accepts a comment above the blocks", () => {
    expect(() =>
      validateThemeCss(`
        /* Acme brand colours. Regenerate from the design tokens, do not hand-edit. */
        :root { --primary: oklch(0.32 0.09 250); }
      `),
    ).not.toThrow();
  });

  test("accepts a comment inside a block", () => {
    expect(() =>
      validateThemeCss(`
        :root {
          /* The one colour everything else is derived from. */
          --primary: oklch(0.32 0.09 250);
          --border: oklch(0.9 0 0); /* deliberately flat */
        }
      `),
    ).not.toThrow();
  });

  test("accepts a comment between the blocks", () => {
    expect(() =>
      validateThemeCss(`
        :root { --primary: oklch(0.32 0.09 250); }
        /* and the same again for dark mode */
        .dark { --primary: oklch(0.87 0.03 250); }
      `),
    ).not.toThrow();
  });

  /*
   * The guard against over-correcting. A comment must not become a way to smuggle in the two things
   * this refuses, and a comment that is never closed is not a comment.
   */
  test("still refuses what a comment is wrapped around", () => {
    expect(() =>
      validateThemeCss(
        ':root { --primary: url("https://example.com/x.png"); }',
      ),
    ).toThrow("must not contain imports or URLs");
    expect(() => validateThemeCss("/* theme */ body { color: red; }")).toThrow(
      "only define :root and .dark blocks",
    );
    expect(() => validateThemeCss(":root { /* --primary: red; }")).toThrow();
  });
});

describe("a seeded Mastra Bot", () => {
  const withAgent = (agent: string) =>
    validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents: [${agent}]`,
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

  test("is seeded as its own kind, carrying the agent it names", () => {
    const [agent] = withAgent(
      "{ id: research, name: Research, title: Research, role_description: Look things up., type: remote-mastra, endpoint: http://mastra.internal, remote_agent_id: xiongbao }",
    ).agents;
    expect(agent?.type).toBe("remote_mastra");
    expect(agent?.configuration).toEqual({
      endpoint: "http://mastra.internal",
      remoteAgentId: "xiongbao",
    });
  });

  test("naming no agent is allowed, and means the only one there", () => {
    const [agent] = withAgent(
      "{ id: research, name: Research, title: Research, role_description: Look things up., type: remote-mastra, endpoint: http://mastra.internal }",
    ).agents;
    expect(agent?.configuration).toEqual({
      endpoint: "http://mastra.internal",
    });
  });

  test("an AG-UI Bot never picks up a remote agent id", () => {
    // The field is Mastra's alone. Carried onto an AG-UI Bot it would be stored, read back, and
    // mean nothing, which is the kind of dead configuration somebody later tries to honour.
    const [agent] = withAgent(
      "{ id: risk, name: Risk, title: Risk, role_description: Check things., type: remote-ag-ui, endpoint: http://risk.internal, remote_agent_id: ignored }",
    ).agents;
    expect(agent?.configuration).toEqual({ endpoint: "http://risk.internal" });
  });

  test("a kind nobody serves is refused by name", () => {
    expect(() =>
      withAgent(
        "{ id: x, name: X, title: X, role_description: Y., type: remote-whatever, endpoint: http://x.test }",
      ),
    ).toThrow("agent.type must be built-in, remote-ag-ui or remote-mastra");
  });
});

describe("tenant YAML validation", () => {
  test("accepts explicit blank agent titles and preserves trimmed text", () => {
    for (const title of ["", "   ", " Existing title "]) {
      const parsed = validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents: `agents: [{ id: knowledge, name: Knowledge, title: ${JSON.stringify(title)}, role_description: Answer company questions., type: built-in, system_prompt: Answer from knowledge. }]`,
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      });
      expect(parsed.agents[0]?.title).toBe(title.trim());
    }
  });
  test("rejects an agent without a title", () => {
    expect(() =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents:
          "agents: [{ id: knowledge, name: Knowledge, role_description: Answer company questions., type: built-in, system_prompt: Answer from knowledge. }]",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      }),
    ).toThrow("agent.title must be text of 120 characters or fewer");
  });

  test("rejects an agent without a role description", () => {
    expect(() =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents:
          "agents: [{ id: knowledge, name: Knowledge, title: Company Knowledge, type: built-in, system_prompt: Answer from knowledge. }]",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      }),
    ).toThrow("agent.role_description must be a non-empty string");
  });

  /*
   * A Bot named after a deployment route is refused before it can exist.
   *
   * `/:botId/*` under the computer router carries the guard that asks whether this person may act as
   * the Bot in the path, and it steps aside for the paths that are about the deployment rather than
   * about a Bot. Hono matches `/*` against zero segments, so those arrive as Bot ids and there is
   * nothing else to tell them apart by. A package free to name a Bot `policy` therefore hands that
   * Bot's computer surface to everybody who can sign in, with the guard never consulted at all.
   *
   * Refused here rather than guarded there, because a package id is the only way a Bot can have a
   * chosen id: everything created through the API is `agent_<uuid>`. Refusing at load is also the
   * answer an operator can act on, and it is where this package's other cross-file checks already
   * live.
   */
  for (const reserved of ["policy", "fleet"]) {
    test(`rejects an agent whose id is the deployment route "${reserved}"`, () => {
      expect(() =>
        validateTenantPackage({
          brand: "tenant: { id: fintech, product_name: Ledgerline }",
          agents: `agents: [{ id: ${reserved}, name: Knowledge, title: Company Knowledge, role_description: Answer company questions., type: built-in, system_prompt: Answer from knowledge. }]`,
          channels: "channels: []",
          model:
            "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
          knowledge: "sources: []",
          themeCss: "",
        }),
      ).toThrow(/reserved/i);
    });
  }

  test("an id that merely contains a reserved name is fine", () => {
    // The collision is exact: `/policy-desk/status` is a Bot path and reaches the guard normally.
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents:
        "agents: [{ id: policy-desk, name: Policy Desk, title: Policy, role_description: Answer policy questions., type: built-in, system_prompt: Answer from policy. }]",
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });
    expect(tenantPackage.agents.map((agent) => agent.id)).toEqual([
      "policy-desk",
    ]);
  });

  test("parses an explicit avatar seed and leaves an omitted seed undefined", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    avatar_seed: knowledge
    type: built-in
    system_prompt: Answer from knowledge.
  - id: risk
    name: Risk
    title: Risk & Compliance
    role_description: Investigate policies and controls.
    type: remote-ag-ui
    endpoint: http://risk.internal/ag-ui`,
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

    expect(tenantPackage.agents[0]?.avatarSeed).toBe("knowledge");
    expect(tenantPackage.agents[1]?.avatarSeed).toBeUndefined();
  });

  test("parses an agent's portrait preset and leaves an omitted one undefined", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    portrait: doctor
    type: built-in
    system_prompt: Answer from knowledge.
  - id: risk
    name: Risk
    title: Risk & Compliance
    role_description: Investigate policies and controls.
    type: remote-ag-ui
    endpoint: http://risk.internal/ag-ui`,
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

    expect(tenantPackage.agents[0]?.portrait).toBe("doctor");
    const risk = tenantPackage.agents[1];
    if (!risk) throw new Error("the second agent was not parsed");
    expect(risk.id).toBe("risk");
    expect(risk.portrait).toBeUndefined();
  });

  test("parses an agent's persona into three parts and leaves an omitted one undefined", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    persona:
      tone: Plain and warm.
      principles: Answer from knowledge only.
    type: built-in
    system_prompt: Answer from knowledge.
  - id: risk
    name: Risk
    title: Risk & Compliance
    role_description: Investigate policies and controls.
    type: remote-ag-ui
    endpoint: http://risk.internal/ag-ui`,
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

    expect(tenantPackage.agents[0]?.persona).toEqual({
      tone: "Plain and warm.",
      principles: "Answer from knowledge only.",
      habits: "",
    });
    const risk = tenantPackage.agents[1];
    if (!risk) throw new Error("the second agent was not parsed");
    expect(risk.id).toBe("risk");
    expect(risk.persona).toBeUndefined();
  });

  test("rejects a persona that is not three text parts or is too long, naming the agent", () => {
    const withPersona = (persona: string) => () =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    persona: ${persona}
    type: built-in
    system_prompt: Answer from knowledge.`,
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      });
    expect(withPersona("just a string")).toThrow(/knowledge.*persona/);
    expect(withPersona("{ tone: 3 }")).toThrow(/knowledge.*persona/);
    expect(withPersona("{ voice: hi }")).toThrow(/knowledge.*persona/);
    expect(withPersona(`{ habits: "${"x".repeat(2001)}" }`)).toThrow(
      /knowledge.*persona/,
    );
  });

  test("parses an agent's department and leaves an omitted one undefined", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    department: " 研发部 "
    type: built-in
    system_prompt: Answer from knowledge.
  - id: risk
    name: Risk
    title: Risk & Compliance
    role_description: Investigate policies and controls.
    type: remote-ag-ui
    endpoint: http://risk.internal/ag-ui`,
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

    expect(tenantPackage.agents[0]?.department).toBe("研发部");
    const risk = tenantPackage.agents[1];
    if (!risk) throw new Error("the second agent was not parsed");
    expect(risk.id).toBe("risk");
    expect(risk.department).toBeUndefined();
  });

  test("rejects a department that is not text or is over 32 characters, naming the agent", () => {
    const withDepartment = (department: string) => () =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    department: ${department}
    type: built-in
    system_prompt: Answer from knowledge.`,
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      });
    expect(withDepartment("3")).toThrow(/knowledge.*department/);
    expect(withDepartment("[研发部]")).toThrow(/knowledge.*department/);
    expect(withDepartment("{ name: 研发部 }")).toThrow(/knowledge.*department/);
    expect(withDepartment("部".repeat(33))).toThrow(/knowledge.*department/);
    // Exactly 32 is the limit, not over it.
    expect(withDepartment("部".repeat(32))).not.toThrow();
  });

  test("rejects a portrait that is not a preset, naming the agent", () => {
    expect(() =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents:
          "agents: [{ id: knowledge, name: Knowledge, title: Company Knowledge, role_description: Answer company questions., portrait: not-a-preset, type: built-in, system_prompt: Answer from knowledge. }]",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      }),
    ).toThrow(/knowledge.*portrait|portrait.*knowledge/);
  });

  test("rejects an empty optional avatar seed", () => {
    expect(() =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents:
          "agents: [{ id: knowledge, name: Knowledge, title: Company Knowledge, role_description: Answer company questions., avatar_seed: '', type: built-in, system_prompt: Answer from knowledge. }]",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      }),
    ).toThrow("agent.avatar_seed must be a non-empty string");
  });

  test("creates a browser-safe application configuration", () => {
    const configuration = createApplicationConfiguration(
      validateTenantPackage({
        brand:
          "tenant: { id: fintech, product_name: Ledgerline }\nskin: { stylesheet: theme.css }",
        agents: "agents: []",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: ":root { --primary: oklch(0.32 0.09 250); }",
      }),
    );

    // Brand only. Which providers are configured is answered at runtime by /api/capabilities,
    // because this is compiled into a build that knows nothing about the deployment running it.
    expect(configuration).toEqual({
      brand: {
        tenantId: "fintech",
        productName: "Ledgerline",
      },
    });
  });

  test("carries the product's English name to the browser when the package gives one", () => {
    const configuration = createApplicationConfiguration(
      validateTenantPackage({
        brand:
          "tenant: { id: xiongbao, product_name: 熊宝数字员工, english_name: xiongbao work }",
        agents: "agents: []",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      }),
    );
    expect(configuration).toEqual({
      brand: {
        tenantId: "xiongbao",
        productName: "熊宝数字员工",
        englishName: "xiongbao work",
      },
    });
  });

  test("carries the product's short name to the browser when the package gives one", () => {
    const tenantPackage = validateTenantPackage({
      brand:
        "tenant: { id: xiongbao, product_name: 熊宝数字员工, short_name: 熊宝 }",
      agents: "agents: []",
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });
    expect(tenantPackage.shortName).toBe("熊宝");
    expect(createApplicationConfiguration(tenantPackage)).toEqual({
      brand: {
        tenantId: "xiongbao",
        productName: "熊宝数字员工",
        shortName: "熊宝",
      },
    });
  });

  test("an empty or null short name is refused, not taken as no short name", () => {
    const withBrand = (brand: string) => () =>
      validateTenantPackage({
        brand,
        agents: "agents: []",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: "",
      });
    expect(
      withBrand(
        'tenant: { id: xiongbao, product_name: 熊宝数字员工, short_name: "" }',
      ),
    ).toThrow("tenant.short_name must be a non-empty string");
    expect(
      withBrand(
        "tenant:\n  id: xiongbao\n  product_name: 熊宝数字员工\n  short_name:\n",
      ),
    ).toThrow("tenant.short_name must be a non-empty string");
  });

  test("a package without a short name sends the browser none", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: xiongbao, product_name: 熊宝数字员工 }",
      agents: "agents: []",
      channels: "channels: []",
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });
    expect(tenantPackage.shortName).toBeUndefined();
    const configuration = createApplicationConfiguration(tenantPackage);
    expect("shortName" in configuration.brand).toBe(false);
    expect(configuration).toEqual({
      brand: { tenantId: "xiongbao", productName: "熊宝数字员工" },
    });
  });

  test("loads the mounted fintech package without a theme file", async () => {
    const tenantPackage = await loadTenantPackage(
      fileURLToPath(new URL("../../examples/fintech", import.meta.url)),
    );

    expect(tenantPackage.tenantId).toBe("xiongbao");
    expect(tenantPackage.stylesheet).toBeNull();
    expect(tenantPackage.themeCss).toBe("");
    expect(tenantPackage.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(tenantPackage.agents).toContainEqual({
      id: "general-assistant",
      name: "General Assistant",
      title: "Everyday Work",
      roleDescription:
        "Help with everyday work using clear, concise, and accurate answers.",
      avatarSeed: "general-assistant",
      type: "built_in",
      configuration: {
        systemPrompt: expect.stringContaining(
          "You are a general assistant for everyday work",
        ),
      },
      /*
       * One skill each, and both are gates rather than preferences. `bot-creator` is what makes the
       * app offer `list_bots`, `read_bot`, `list_bot_skills` and `save_bot`; `skill-creator` is what
       * makes it offer the four tools that turn an interview into a saved skill. Dropped from the
       * package, either feature stops working with nothing on any screen to say why, which is why the
       * pairing is asserted here rather than left to whoever edits the YAML next.
       */
      skills: ["bot-creator", "skill-creator"],
    });
    // The pairing the shipped package makes, which is the whole reason Knowledge narrows to document
    // tools rather than being offered everything its grants hold.
    expect(
      tenantPackage.agents.find((agent) => agent.id === "knowledge")?.skills,
    ).toEqual([
      "find-a-document",
      "check-a-claim",
      "whats-changed",
      "who-owns-this",
    ]);
    /*
     * The skill that writes skills, shipped with no declared tools on purpose. Its tools are the app's
     * own rather than a connector's, so they are not `serverId/toolName` refs; a declaration here would
     * name nothing, and selection only ever narrows MCP tools.
     */
    const creator = tenantPackage.skills.find(
      (skill) => skill.slug === "skill-creator",
    );
    expect(creator?.title).toBe("Write a skill");
    expect(creator?.tools).toEqual([]);
    // The instruction is the whole feature, so pin the two ends of the loop it prescribes.
    expect(creator?.instructions).toContain("Interview first");
    expect(creator?.instructions).toContain("save_skill");
    expect(tenantPackage.channels).toContainEqual({
      id: "general-assistant",
      name: "General Assistant",
      description: "Ask for help with everyday work.",
      permittedAgents: ["general-assistant"],
      allowedGroups: ["all"],
    });
  });

  test("starts a deployment with two coworkers, not the whole catalog", async () => {
    /*
     * The roster a fresh deployment opens on. The ten in `catalog/` used to load from `agents/`, so
     * every new deployment met a dozen Bots at once. Risk Analyst and the picked harness only register
     * with an endpoint, so they are switched off here to read the package as a bare install does.
     */
    const saved = {
      managed: process.env.MANAGED_AGENT_AG_UI_URL,
      picked: process.env.PICKED_HARNESS_URL,
    };
    delete process.env.MANAGED_AGENT_AG_UI_URL;
    delete process.env.PICKED_HARNESS_URL;
    try {
      const tenantPackage = await loadTenantPackage(
        fileURLToPath(new URL("../../examples/fintech", import.meta.url)),
      );
      expect(tenantPackage.agents.map((agent) => agent.id)).toEqual([
        "general-assistant",
        "knowledge",
      ]);
    } finally {
      if (saved.managed === undefined)
        delete process.env.MANAGED_AGENT_AG_UI_URL;
      else process.env.MANAGED_AGENT_AG_UI_URL = saved.managed;
      if (saved.picked === undefined) delete process.env.PICKED_HARNESS_URL;
      else process.env.PICKED_HARNESS_URL = saved.picked;
    }
  });

  test("accepts the complete fintech package and normalizes agent types", () => {
    const tenantPackage = validateTenantPackage({
      brand: `tenant:\n  id: fintech\n  product_name: Ledgerline\nskin:\n  stylesheet: theme.css`,
      agents: `agents:\n  - id: knowledge\n    name: Knowledge\n    title: Company Knowledge\n    role_description: Answer company questions.\n    type: built-in\n    system_prompt: Answer from knowledge.\n  - id: risk\n    name: Risk\n    title: Risk & Compliance\n    role_description: Investigate policies and controls.\n    type: remote-ag-ui\n    endpoint: http://risk.internal/ag-ui`,
      channels: `channels:\n  - id: company\n    name: Company\n    description: Knowledge channel\n    permitted_agents: [knowledge, risk]\n    allowed_groups: [all]`,
      model: `model:\n  provider: openai\n  credential_secret_ref: openai-key\n  default_model: gpt-5.6-terra`,
      knowledge: `sources:\n  - type: google-drive\n    roots: [Policies]`,
      themeCss: ":root { --primary: black; }",
    });

    expect(tenantPackage.agents[0]?.type).toBe("built_in");
    expect(tenantPackage.agents[1]?.type).toBe("remote_ag_ui");
  });

  test("rejects a channel that refers to an unknown agent", () => {
    expect(() =>
      validateTenantPackage({
        brand:
          "tenant: { id: fintech, product_name: Ledgerline }\nskin: { stylesheet: theme.css }",
        agents: "agents: []",
        channels:
          "channels: [{ id: company, name: Company, description: Test, permitted_agents: [missing], allowed_groups: [all] }]",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        themeCss: ":root { --primary: black; }",
      }),
    ).toThrow('references unknown agent "missing"');
  });

  test("omits a remote coworker whose endpoint expanded to nothing", () => {
    const tenantPackage = validateTenantPackage({
      brand: "tenant: { id: fintech, product_name: Ledgerline }",
      agents: `agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company questions.
    type: built-in
    system_prompt: Answer from knowledge.
  - id: risk-analyst
    name: Risk Analyst
    title: Risk
    role_description: Investigate policies.
    type: remote-ag-ui
    endpoint: ""`,
      channels: `channels:
  - id: risk-and-compliance
    name: Risk
    description: Investigate.
    permitted_agents: [knowledge, risk-analyst]
    allowed_groups: [all]`,
      model:
        "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
      knowledge: "sources: []",
      themeCss: "",
    });

    expect(tenantPackage.agents.map((agent) => agent.id)).toEqual([
      "knowledge",
    ]);
    expect(tenantPackage.channels[0]?.permittedAgents).toEqual(["knowledge"]);
  });
});

describe("tenant package agent profile synchronization", () => {
  test("creates a public ownerless profile for a canonical package agent", () =>
    inCatalogue(async () => {
      const agent = packageAgent();
      const tenantPackage = loadedPackage(agent);

      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);

      const [canonical] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      const [profile] = await database
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agent.id));

      expect(canonical).toMatchObject({
        id: agent.id,
        name: agent.name,
        packageId: deploymentPackage.id,
      });
      expect(profile).toMatchObject({
        agentId: agent.id,
        ownerUserId: null,
        title: agent.title,
        roleDescription: agent.roleDescription,
        avatarSeed: agent.id,
        visibility: "public",
        deletedAt: null,
      });
    }));

  /*
   * The row a corrected package leaves behind.
   *
   * Refusing the id in the YAML closes the way a Bot gets that name, not a Bot that already has it:
   * nothing here deletes a canonical agent when a package stops declaring it, so a deployment that
   * once shipped `policy` keeps the row after the operator renames it, and the computer router goes
   * on stepping aside for that path. So the table is checked as well as the file, and a deployment
   * holding one refuses to start rather than serving it to everybody who can sign in.
   */
  test("refuses to synchronize while a Bot named after a deployment route exists", () =>
    inCatalogue(async () => {
      await database.insert(agents).values({
        id: "policy",
        name: "Left behind by an older package",
        type: "built_in",
        configuration: {},
      });
      createdAgentIds.push("policy");

      const agent = packageAgent();
      await expect(
        synchronizeTenantPackage(database, loadedPackage(agent)),
      ).rejects.toThrow(/reserved for a deployment route/i);

      // The refusal is the whole answer: nothing of the package is half-applied behind it.
      const [applied] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      expect(applied).toBeUndefined();
    }));

  test("synchronizes normally when no such Bot exists", () =>
    inCatalogue(async () => {
      // The permissive half, so the check above is proved to be about the reserved id and not about
      // any pre-existing row.
      await database.insert(agents).values({
        id: `policy-desk-${randomUUID()}`,
        name: "An ordinary Bot",
        type: "built_in",
        configuration: {},
      });
      const agent = packageAgent();
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        loadedPackage(agent),
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const [applied] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      expect(applied).toBeDefined();
    }));

  test("writes the package portrait to the profile, and clears it when the package drops it", () =>
    inCatalogue(async () => {
      const agent = packageAgent({ portrait: "doctor" });
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const read = async () =>
        (
          await database
            .select()
            .from(agentProfiles)
            .where(eq(agentProfiles.agentId, agent.id))
        )[0];
      expect((await read())?.presetPortrait).toBe("doctor");

      const { portrait: _dropped, ...withoutPortrait } = agent;
      await synchronizeTenantPackage(database, {
        ...tenantPackage,
        agents: [withoutPortrait],
        checksum: randomUUID(),
      });
      expect((await read())?.presetPortrait).toBeNull();
    }));

  test("writes the package department to the profile, and clears it when the package drops it", () =>
    inCatalogue(async () => {
      const agent = packageAgent({ department: "研发部" });
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const read = async () =>
        (
          await database
            .select({ department: agentProfiles.department })
            .from(agentProfiles)
            .where(eq(agentProfiles.agentId, agent.id))
        )[0];
      expect(await read()).toEqual({ department: "研发部" });

      const { department: _dropped, ...withoutDepartment } = agent;
      await synchronizeTenantPackage(database, {
        ...tenantPackage,
        agents: [withoutDepartment],
        checksum: randomUUID(),
      });
      expect(await read()).toEqual({ department: null });
    }));

  test("writes the package persona to the profile, and clears it when the package drops it", () =>
    inCatalogue(async () => {
      const persona = {
        tone: "Plain and warm.",
        principles: "Answer from knowledge only.",
        habits: "Never guesses.",
      };
      const agent = packageAgent({ persona });
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const read = async () =>
        (
          await database
            .select()
            .from(agentProfiles)
            .where(eq(agentProfiles.agentId, agent.id))
        )[0];
      expect((await read())?.persona).toEqual(persona);

      const { persona: _dropped, ...withoutPersona } = agent;
      await synchronizeTenantPackage(database, {
        ...tenantPackage,
        agents: [withoutPersona],
        checksum: randomUUID(),
      });
      expect((await read())?.persona).toBeNull();
    }));

  test("resynchronizes and undeletes an existing package profile", () =>
    inCatalogue(async () => {
      const agent = packageAgent({ avatarSeed: "old-avatar" });
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const oldUpdatedAt = new Date("2000-01-01T00:00:00.000Z");
      await database
        .update(agentProfiles)
        .set({
          visibility: "private",
          deletedAt: new Date("2001-01-01T00:00:00.000Z"),
          updatedAt: oldUpdatedAt,
        })
        .where(eq(agentProfiles.agentId, agent.id));

      const updatedAgent = {
        ...agent,
        name: "Updated Package Assistant",
        title: "Updated Work",
        roleDescription: "Handle updated package work.",
        avatarSeed: "updated-avatar",
      };
      await synchronizeTenantPackage(database, {
        ...tenantPackage,
        agents: [updatedAgent],
        checksum: randomUUID(),
      });

      const [canonical] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      const [profile] = await database
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agent.id));
      expect(canonical?.name).toBe(updatedAgent.name);
      expect(profile).toMatchObject({
        ownerUserId: null,
        title: updatedAgent.title,
        roleDescription: updatedAgent.roleDescription,
        avatarSeed: updatedAgent.avatarSeed,
        visibility: "public",
        deletedAt: null,
      });
      expect(profile?.updatedAt.getTime()).toBeGreaterThan(
        oldUpdatedAt.getTime(),
      );
    }));

  test("a second sync updates the existing package agent and profile and moves updatedAt forward", () =>
    inCatalogue(async () => {
      const agent = packageAgent({ avatarSeed: "first-avatar" });
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await synchronizeTenantPackage(
        database,
        tenantPackage,
      );
      createdAgentIds.push(agent.id);
      createdPackageIds.push(deploymentPackage.id);
      const [firstAgent] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      const [firstProfile] = await database
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agent.id));
      expect(firstAgent).toBeDefined();
      expect(firstProfile).toBeDefined();

      // `updatedAt` is stamped by the application clock, so let it tick before the second write.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const changed = {
        ...agent,
        name: "Second Sync Assistant",
        title: "Second Sync Work",
        roleDescription: "Handle the second sync.",
        avatarSeed: "second-avatar",
      };
      await synchronizeTenantPackage(database, {
        ...tenantPackage,
        agents: [changed],
        checksum: randomUUID(),
      });

      const [secondAgent] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      const [secondProfile] = await database
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agent.id));
      expect(secondAgent).toMatchObject({
        id: agent.id,
        name: changed.name,
        packageId: deploymentPackage.id,
      });
      expect(secondProfile).toMatchObject({
        ownerUserId: null,
        title: changed.title,
        roleDescription: changed.roleDescription,
        avatarSeed: changed.avatarSeed,
        deletedAt: null,
      });
      expect(secondAgent?.updatedAt.getTime()).toBeGreaterThan(
        firstAgent?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
      );
      expect(secondProfile?.updatedAt.getTime()).toBeGreaterThan(
        firstProfile?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
      );
    }));

  test("rejects a user-created canonical and profile collision without changing them", () =>
    inCatalogue(async () => {
      const ownerUserId = await createUser();
      const agent = packageAgent();
      const tenantPackage = loadedPackage(agent);
      // A person's coworker is two rows in that person's own partition, which is where they write it.
      await runAsTenant(ownerUserId, async () => {
        await database.insert(agents).values({
          id: agent.id,
          name: "User Agent",
          type: "built_in",
          configuration: { systemPrompt: "User-owned prompt." },
        });
        await database.insert(agentProfiles).values({
          agentId: agent.id,
          ownerUserId,
          title: "User Title",
          roleDescription: "User role.",
          avatarSeed: "user-avatar",
          visibility: "private",
        });
      });
      createdAgentIds.push(agent.id);

      await expect(
        synchronizeTenantPackage(database, tenantPackage),
      ).rejects.toThrow("user-created agent");

      const [canonical] = await runAsTenant(ownerUserId, () =>
        database.select().from(agents).where(eq(agents.id, agent.id)),
      );
      const [profile] = await runAsTenant(ownerUserId, () =>
        database
          .select()
          .from(agentProfiles)
          .where(eq(agentProfiles.agentId, agent.id)),
      );
      expect(canonical).toMatchObject({
        name: "User Agent",
        packageId: null,
        configuration: { systemPrompt: "User-owned prompt." },
      });
      expect(profile).toMatchObject({
        ownerUserId,
        title: "User Title",
        roleDescription: "User role.",
        avatarSeed: "user-avatar",
        visibility: "private",
      });
      const synchronizedPackages = await database
        .select()
        .from(deploymentPackages)
        .where(eq(deploymentPackages.tenantId, tenantPackage.tenantId));
      expect(synchronizedPackages).toHaveLength(0);
    }));

  test("rejects a user-owned profile collision and rolls back canonical changes", () =>
    inCatalogue(async () => {
      const ownerUserId = await createUser();
      const agent = packageAgent();
      const tenantPackage = loadedPackage(agent);
      const deploymentPackage = await createPackage(tenantPackage.tenantId);
      await database.insert(agents).values({
        id: agent.id,
        name: "Original Package Agent",
        type: "built_in",
        configuration: { systemPrompt: "Original package prompt." },
        packageId: deploymentPackage.id,
      });
      createdAgentIds.push(agent.id);
      // The person's profile on that coworker is the person's row, written in their partition.
      await runAsTenant(ownerUserId, () =>
        database.insert(agentProfiles).values({
          agentId: agent.id,
          ownerUserId,
          title: "User Title",
          roleDescription: "User role.",
          avatarSeed: "user-avatar",
          visibility: "private",
        }),
      );

      await expect(
        synchronizeTenantPackage(database, tenantPackage),
      ).rejects.toThrow("user-owned profile");

      const [canonical] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id));
      const [profile] = await runAsTenant(ownerUserId, () =>
        database
          .select()
          .from(agentProfiles)
          .where(eq(agentProfiles.agentId, agent.id)),
      );
      const [unchangedPackage] = await database
        .select()
        .from(deploymentPackages)
        .where(eq(deploymentPackages.id, deploymentPackage.id));
      expect(canonical).toMatchObject({
        name: "Original Package Agent",
        configuration: { systemPrompt: "Original package prompt." },
        packageId: deploymentPackage.id,
      });
      expect(profile).toMatchObject({
        ownerUserId,
        title: "User Title",
        roleDescription: "User role.",
        avatarSeed: "user-avatar",
        visibility: "private",
      });
      expect(unchangedPackage).toMatchObject({
        sourcePath: deploymentPackage.sourcePath,
        checksum: deploymentPackage.checksum,
      });
    }));

  test("a package cannot take over a channel another package or user owns", () =>
    inCatalogue(async () => {
      const channelId = `tenant-channel-${randomUUID().slice(0, 8)}`;
      const packageAAgent = packageAgent({ name: "Package A Agent" });
      const packageBAgent = packageAgent({ name: "Package B Agent" });
      const packageA = {
        ...loadedPackage(packageAAgent),
        channels: [
          {
            id: channelId,
            name: "Package A Channel",
            description: "Owned by package A.",
            permittedAgents: [packageAAgent.id],
            allowedGroups: ["all"],
          },
        ],
      };
      const packageB = {
        ...loadedPackage(packageBAgent),
        channels: [
          {
            id: channelId,
            name: "Package B Channel",
            description: "Owned by package B.",
            permittedAgents: [packageBAgent.id],
            allowedGroups: ["all"],
          },
        ],
      };

      createdAgentIds.push(packageAAgent.id, packageBAgent.id);
      createdChannelIds.push(channelId);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, packageA)).id,
      );

      const snapshot = async () => ({
        channel: (
          await database
            .select({
              id: channels.id,
              name: channels.name,
              description: channels.description,
              packageId: channels.packageId,
            })
            .from(channels)
            .where(eq(channels.id, channelId))
        )[0],
        agents: (
          await database
            .select({ agentId: channelAgents.agentId })
            .from(channelAgents)
            .where(eq(channelAgents.channelId, channelId))
        ).map((row) => row.agentId),
      });

      const beforePackageB = await snapshot();
      await expect(
        synchronizeTenantPackage(database, packageB),
      ).rejects.toThrow(
        `Tenant package channel "${channelId}" collides with a channel this package does not own`,
      );
      expect(await snapshot()).toEqual(beforePackageB);

      await database
        .delete(channelAgents)
        .where(eq(channelAgents.channelId, channelId));
      await database.delete(channels).where(eq(channels.id, channelId));
      await database.insert(channels).values({
        id: channelId,
        name: "User Channel",
        description: "Owned by a user.",
        allowedGroups: [],
        packageId: null,
      });
      await database.insert(channelAgents).values({
        channelId,
        agentId: packageAAgent.id,
      });

      const beforeUserChannel = await snapshot();
      await expect(
        synchronizeTenantPackage(database, packageB),
      ).rejects.toThrow(
        `Tenant package channel "${channelId}" collides with a channel this package does not own`,
      );
      expect(await snapshot()).toEqual(beforeUserChannel);
    }));

  test("a redeploy updates and removes agents only for the package's own channel", () =>
    inCatalogue(async () => {
      const channelId = `tenant-channel-${randomUUID().slice(0, 8)}`;
      const firstAgent = packageAgent({ name: "First Agent" });
      const secondAgent = packageAgent({ name: "Second Agent" });
      const firstPackage = {
        ...loadedPackage(firstAgent),
        agents: [firstAgent, secondAgent],
        channels: [
          {
            id: channelId,
            name: "First Name",
            description: "Before redeploy.",
            permittedAgents: [firstAgent.id],
            allowedGroups: ["all"],
          },
        ],
      };
      const secondPackage = {
        ...firstPackage,
        checksum: randomUUID(),
        channels: [
          {
            id: channelId,
            name: "Second Name",
            description: "After redeploy.",
            permittedAgents: [secondAgent.id],
            allowedGroups: ["all", "support"],
          },
        ],
      };

      createdAgentIds.push(firstAgent.id, secondAgent.id);
      createdChannelIds.push(channelId);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, firstPackage)).id,
      );
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, secondPackage)).id,
      );

      const [channel] = await database
        .select()
        .from(channels)
        .where(eq(channels.id, channelId));
      const permittedAgents = (
        await database
          .select({ agentId: channelAgents.agentId })
          .from(channelAgents)
          .where(eq(channelAgents.channelId, channelId))
      ).map((row) => row.agentId);

      expect(channel).toMatchObject({
        name: "Second Name",
        description: "After redeploy.",
        allowedGroups: ["all", "support"],
      });
      expect(permittedAgents).toEqual([secondAgent.id]);
    }));

  test("rejects a cross-package agent collision and rolls back both packages", () =>
    inCatalogue(async () => {
      const packageAAgent = packageAgent({
        name: "Package A Agent",
        title: "Package A Title",
        roleDescription: "Package A role.",
        avatarSeed: "package-a-avatar",
      });
      const packageA = loadedPackage(packageAAgent);
      const packageARow = await synchronizeTenantPackage(database, packageA);
      createdAgentIds.push(packageAAgent.id);
      createdPackageIds.push(packageARow.id);

      const packageB = loadedPackage({
        ...packageAAgent,
        name: "Package B Agent",
        title: "Package B Title",
        roleDescription: "Package B role.",
        avatarSeed: "package-b-avatar",
        configuration: { systemPrompt: "Package B prompt." },
      });
      const packageBRow = await createPackage(packageB.tenantId);

      const snapshot = async () => {
        const [canonical] = await database
          .select()
          .from(agents)
          .where(eq(agents.id, packageAAgent.id));
        const [profile] = await database
          .select()
          .from(agentProfiles)
          .where(eq(agentProfiles.agentId, packageAAgent.id));
        const [persistedPackageA] = await database
          .select()
          .from(deploymentPackages)
          .where(eq(deploymentPackages.id, packageARow.id));
        const [persistedPackageB] = await database
          .select()
          .from(deploymentPackages)
          .where(eq(deploymentPackages.id, packageBRow.id));
        return {
          canonical,
          profile,
          packageA: persistedPackageA,
          packageB: persistedPackageB,
        };
      };
      const before = await snapshot();

      const outcome = await synchronizeTenantPackage(database, packageB).then(
        () => ({ status: "fulfilled" as const }),
        (error: unknown) => ({
          status: "rejected" as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      const after = await snapshot();

      expect(outcome).toEqual({
        status: "rejected",
        message: `Tenant package agent "${packageAAgent.id}" collides with a user-created agent`,
      });
      expect(after).toEqual(before);
    }));
});

/**
 * `${NAME}` in a package file.
 *
 * The addresses of the services a package points at belong to the environment rather than to the
 * package, so the same package has to work against a local stack and a deployed one. A name with no
 * value and no default is an error: substituting nothing would point a Bot at an address nobody
 * meant.
 */
describe("expanding a package file against the environment", () => {
  const file = "agents.yaml";

  test("takes the value from the environment", () => {
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
      expandEnvironment("endpoint: ${AG_UI_URL}", file, {
        AG_UI_URL: "https://bots.example.test/ag-ui",
      }),
    ).toBe("endpoint: https://bots.example.test/ag-ui");
  });

  test("falls back to the default when the name is not set", () => {
    expect(
      expandEnvironment(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
        "endpoint: ${AG_UI_URL:-http://localhost:4200}",
        file,
        {},
      ),
    ).toBe("endpoint: http://localhost:4200");
  });

  test("prefers the environment over the default", () => {
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
      expandEnvironment("endpoint: ${AG_UI_URL:-http://localhost:4200}", file, {
        AG_UI_URL: "https://bots.example.test",
      }),
    ).toBe("endpoint: https://bots.example.test");
  });

  test("treats an empty value as unset", () => {
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
      expandEnvironment("endpoint: ${AG_UI_URL:-http://localhost:4200}", file, {
        AG_UI_URL: "",
      }),
    ).toBe("endpoint: http://localhost:4200");
  });

  test("an empty default is allowed and is not an error", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
    expect(expandEnvironment("suffix: ${NOTHING:-}", file, {})).toBe(
      "suffix: ",
    );
  });

  test("refuses a name with neither a value nor a default", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${...}` is the fixture — this asserts on unexpanded placeholder text, so a real template would break the test.
    expect(() => expandEnvironment("endpoint: ${AG_UI_URL}", file, {})).toThrow(
      /agents\.yaml refers to \$\{AG_UI_URL\}/,
    );
  });
});

/**
 * The skills a package ships, and why it ships them at all.
 *
 * Selection narrows a Bot's tools to the ones its matching skills declare, and a deployment starts
 * with no skills. Left to a screen, that means the narrowing is off on every clone until somebody
 * maps tools to skills by hand — so the declaration ships with the package that declares it, and the
 * cases below are the ones that decide whether that is safe to seed.
 */
describe("skills a package ships", () => {
  test("editing only skills.yaml changes the loaded package checksum", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "xiongbao-skills-checksum-"),
    );
    try {
      await cp(
        fileURLToPath(new URL("../../examples/fintech", import.meta.url)),
        directory,
        { recursive: true },
      );
      const skillsPath = join(directory, "skills.yaml");
      const original = await readFile(skillsPath, "utf8");
      const before = await loadTenantPackage(directory);
      expect((await loadTenantPackage(directory)).checksum).toBe(
        before.checksum,
      );

      await writeFile(
        skillsPath,
        `${original}\n  - slug: checksum-fixture\n    title: Checksum fixture\n    summary: Added instruction.\n    instructions: Read the revised policy.\n`,
        "utf8",
      );
      const after = await loadTenantPackage(directory);
      expect(after.skills).toHaveLength(before.skills.length + 1);
      expect(after.skills.at(-1)?.instructions).toBe(
        "Read the revised policy.",
      );
      expect(after.checksum).not.toBe(before.checksum);

      await writeFile(skillsPath, original, "utf8");
      expect((await loadTenantPackage(directory)).checksum).toBe(
        before.checksum,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const base = {
    brand: "tenant: { id: fintech, product_name: Ledgerline }",
    agents:
      "agents: [{ id: knowledge, name: Knowledge, title: Company Knowledge, role_description: Answer company questions., type: built-in, system_prompt: Answer from knowledge. }]",
    channels: "channels: []",
    model:
      "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
    knowledge: "sources: []",
    themeCss: "",
  };

  test("a package with no skills file still loads, and ships none", () => {
    // Every package written before this existed has no `skills.yaml`, and all of them keep working.
    expect(validateTenantPackage(base).skills).toEqual([]);
  });

  test("an empty skills file ships none", () => {
    expect(validateTenantPackage({ ...base, skills: "   " }).skills).toEqual(
      [],
    );
    expect(
      validateTenantPackage({ ...base, skills: "skills: []" }).skills,
    ).toEqual([]);
  });

  test("a skill carries its declared tools through unaltered", () => {
    const { skills } = validateTenantPackage({
      ...base,
      skills: `skills:
  - slug: find-a-document
    title: Find a document
    summary: Search the sources and read what comes back.
    instructions: Search first, then read the file you found.
    tools:
      - google-drive/search_files
      - google-drive/read_file_content`,
    });
    expect(skills).toHaveLength(1);
    expect(skills[0]?.slug).toBe("find-a-document");
    expect(skills[0]?.tools).toEqual([
      "google-drive/search_files",
      "google-drive/read_file_content",
    ]);
  });

  test("a skill may declare tools for a connector nobody has added", () => {
    /*
     * The whole point of shipping the declaration. A package is written before anybody connects
     * anything, so refusing an unknown ref would mean a template could only ship skills for
     * connectors it could guarantee, which is none of them. The ref sits inert until its connector
     * exists, because the run-time offer is intersected with the grants.
     */
    const { skills } = validateTenantPackage({
      ...base,
      skills: `skills:
  - slug: triage
    title: Triage
    summary: Triage incoming issues.
    instructions: Read the issue and classify it.
    tools: [jira/search_issues, some-server-nobody-added/do_a_thing]`,
    });
    expect(skills[0]?.tools).toEqual([
      "jira/search_issues",
      "some-server-nobody-added/do_a_thing",
    ]);
  });

  test("a skill needs no tools at all", () => {
    // A skill is an instruction first. One that declares nothing is still worth shipping; it simply
    // takes no part in narrowing.
    const { skills } = validateTenantPackage({
      ...base,
      skills: `skills:
  - slug: be-brief
    title: Be brief
    summary: Answer in as few words as the question allows.
    instructions: Answer in one sentence unless asked for more.`,
    });
    expect(skills[0]?.tools).toEqual([]);
  });

  test("a slug nobody could type after a slash is refused", () => {
    expect(() =>
      validateTenantPackage({
        ...base,
        skills: `skills:
  - slug: Find A Document
    title: Find a document
    summary: Search.
    instructions: Search.`,
      }),
    ).toThrow('skill.slug "Find A Document" must be lowercase');
  });

  test("a ref that is not serverId/toolName is refused", () => {
    // It could never match a grant, so it would sit in the table doing nothing. Better to refuse the
    // package than to ship a skill that quietly loads no tools.
    expect(() =>
      validateTenantPackage({
        ...base,
        skills: `skills:
  - slug: triage
    title: Triage
    summary: Triage.
    instructions: Triage.
    tools: [search_issues]`,
      }),
    ).toThrow(
      'skill.tools entry "search_issues" must be in the form serverId/toolName',
    );
  });

  test("a skill without instructions is refused", () => {
    expect(() =>
      validateTenantPackage({
        ...base,
        skills: `skills:
  - slug: triage
    title: Triage
    summary: Triage.`,
      }),
    ).toThrow("skill.instructions must be a non-empty string");
  });
});

/**
 * Seeding those skills into a deployment.
 *
 * The parser above decides what a package may say. These decide what happens when it is applied to a
 * database that may already have skills in it, which is where the two ways this could go wrong live:
 * a package quietly replacing something a person wrote, and a person being able to stop the
 * deployment booting by taking a name.
 */
describe("seeding the skills a package ships", () => {
  const createdSkillIds: string[] = [];

  afterEach(async () => {
    await runAsTenant("platform", async () => {
      for (const id of createdSkillIds.splice(0)) {
        await database.delete(skillTools).where(eq(skillTools.skillId, id));
        await database.delete(skillsTable).where(eq(skillsTable.id, id));
      }
    });
  });

  function withSkills(skills: LoadedTenantPackage["skills"]) {
    const loaded = loadedPackage();
    for (const skill of skills) createdSkillIds.push(skill.slug);
    return { ...loaded, skills };
  }

  /*
   * `runnable` is required on the loaded skill even though the manifest may omit it: the loader
   * defaults an absent grade to `full` (`tenant-package.ts:1211`), so by the time a skill reaches this
   * shape it always has one. Destructured with a default rather than spread over, because
   * `...overrides` would re-widen it to `Partial`'s `| undefined`.
   */
  const skill = ({
    runnable = "full",
    ...overrides
  }: Partial<
    LoadedTenantPackage["skills"][number]
  > = {}): LoadedTenantPackage["skills"][number] => ({
    slug: `pkg-${randomUUID().slice(0, 8)}`,
    title: "Find a document",
    summary: "Search the sources and read what comes back.",
    instructions: "Search first, then read the file you found.",
    tools: ["google-drive/search_files", "google-drive/read_file_content"],
    runnable,
    ...overrides,
  });

  test("lands as a deployment skill with its declarations", () =>
    inCatalogue(async () => {
      const shipped = skill();
      const loaded = withSkills([shipped]);
      createdAgentIds.push(loaded.agents[0]?.id as string);
      const created = await synchronizeTenantPackage(database, loaded);
      createdPackageIds.push(created.id);

      const [row] = await database
        .select()
        .from(skillsTable)
        .where(eq(skillsTable.slug, shipped.slug));
      expect(row?.origin).toBe("catalogue");
      // Null owner is what makes it everybody's, the same as one an administrator wrote.
      expect(row?.ownerUserId).toBeNull();
      expect(row?.instructions).toBe(shipped.instructions);

      const declared = await database
        .select()
        .from(skillTools)
        .where(eq(skillTools.skillId, shipped.slug));
      expect(declared.map((entry) => entry.ref).sort()).toEqual([
        "google-drive/read_file_content",
        "google-drive/search_files",
      ]);
    }));

  test("a ref for a connector nobody has added is stored anyway", () =>
    inCatalogue(async () => {
      /*
       * The property that makes shipping the declaration possible at all. The API path refuses a tool
       * this deployment has never seen; a package cannot be held to that, because it is written before
       * anybody connects anything. The ref does nothing until its connector exists.
       */
      const shipped = skill({ tools: ["not-added-yet/do_a_thing"] });
      const loaded = withSkills([shipped]);
      createdAgentIds.push(loaded.agents[0]?.id as string);
      const created = await synchronizeTenantPackage(database, loaded);
      createdPackageIds.push(created.id);

      const declared = await database
        .select()
        .from(skillTools)
        .where(eq(skillTools.skillId, shipped.slug));
      expect(declared.map((entry) => entry.ref)).toEqual([
        "not-added-yet/do_a_thing",
      ]);
    }));

  test("re-seeding replaces the declared set rather than adding to it", () =>
    inCatalogue(async () => {
      const shipped = skill();
      const first = withSkills([shipped]);
      createdAgentIds.push(first.agents[0]?.id as string);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, first)).id,
      );

      const narrowed = { ...shipped, tools: ["google-drive/search_files"] };
      const second = { ...first, skills: [narrowed] };
      await synchronizeTenantPackage(database, second);

      const declared = await database
        .select()
        .from(skillTools)
        .where(eq(skillTools.skillId, shipped.slug));
      // A tool the package stopped declaring stops being declared, rather than lingering.
      expect(declared.map((entry) => entry.ref)).toEqual([
        "google-drive/search_files",
      ]);
    }));

  test("a skill somebody here wrote keeps its name, and the deployment still boots", () =>
    inCatalogue(async () => {
      /*
       * The `/` namespace is shared and first to take a name keeps it. Anybody signed in may write a
       * skill, so a collision cannot be fatal: throwing here would let one person stop the deployment
       * starting by choosing a name the package also uses.
       */
      const owner = `user_${randomUUID().slice(0, 8)}`;
      createdUserIds.push(owner);
      await runAsTenant(owner, () =>
        database
          .insert(users)
          .values({ id: owner, email: `${owner}@example.test`, name: owner }),
      );

      const shipped = skill();
      // A skill a person wrote is that person's row, in their own partition.
      await runAsTenant(owner, () =>
        database.insert(skillsTable).values({
          id: `mine-${shipped.slug}`,
          ownerUserId: owner,
          slug: shipped.slug,
          title: "Mine",
          summary: "Written here.",
          instructions: "Do it my way.",
          origin: "yours",
        }),
      );
      createdSkillIds.push(`mine-${shipped.slug}`);

      const loaded = withSkills([shipped]);
      createdAgentIds.push(loaded.agents[0]?.id as string);
      // Resolves rather than throwing: that is the assertion.
      const created = await synchronizeTenantPackage(database, loaded);
      createdPackageIds.push(created.id);

      /*
       * Slugs are per tenant (migration 0113): the person's row shadows the platform's for that
       * person and is left exactly as they wrote it. The package's own row, if it seeded one, is a
       * separate `system` row and never this person's.
       */
      const [row] = await runAsTenant(owner, () =>
        database
          .select()
          .from(skillsTable)
          .where(
            and(
              eq(skillsTable.slug, shipped.slug),
              eq(skillsTable.tenantId, owner),
            ),
          ),
      );
      expect(row?.id).toBe(`mine-${shipped.slug}`);
      expect(row?.instructions).toBe("Do it my way.");
      expect(row?.origin).toBe("yours");
      expect(row?.ownerUserId).toBe(owner);
    }));
});

/**
 * Pairing a package's coworkers with the skills it ships.
 *
 * A deployment that seeds skills attached to nobody has switched off the narrowing they exist for,
 * so the package states the pairing. The cases below are the ones that decide whether seeding a
 * grant is safe: it never confers a capability, it never reaches somebody else's skill, and a
 * redeploy can take back its own without touching an administrator's.
 */
describe("pairing a package's coworkers with its skills", () => {
  const createdSkillIds: string[] = [];

  afterEach(async () => {
    await runAsTenant("platform", async () => {
      for (const id of createdSkillIds.splice(0)) {
        await database.delete(pluginGrants).where(eq(pluginGrants.ref, id));
        await database.delete(skillTools).where(eq(skillTools.skillId, id));
        await database.delete(skillsTable).where(eq(skillsTable.id, id));
      }
    });
  });

  function packageGiving(slugs: string[]) {
    const agent = packageAgent({ skills: slugs });
    const loaded = loadedPackage(agent);
    const skills: LoadedTenantPackage["skills"] = slugs.map((slug) => ({
      slug,
      title: "Find a document",
      summary: "Search the sources and read what comes back.",
      instructions: "Search first, then read the file you found.",
      tools: ["google-drive/search_files"],
      runnable: "full",
    }));
    for (const slug of slugs) createdSkillIds.push(slug);
    createdAgentIds.push(agent.id);
    return { ...loaded, skills };
  }

  const grantsFor = (agentId: string) =>
    database
      .select()
      .from(pluginGrants)
      .where(
        and(eq(pluginGrants.kind, "skill"), eq(pluginGrants.agentId, agentId)),
      );

  test("a coworker is granted the skills its package named", () =>
    inCatalogue(async () => {
      const slug = `pkg-${randomUUID().slice(0, 8)}`;
      const loaded = packageGiving([slug]);
      const created = await synchronizeTenantPackage(database, loaded);
      createdPackageIds.push(created.id);

      const granted = await grantsFor(loaded.agents[0]?.id as string);
      expect(granted.map((row) => row.ref)).toEqual([slug]);
      // The mark is what lets a later deploy take back its own and nobody else's.
      expect(granted[0]?.grantedBy).toBe("tenant-package");
    }));

  test("a skill the package stopped naming is taken back", () =>
    inCatalogue(async () => {
      const slug = `pkg-${randomUUID().slice(0, 8)}`;
      const loaded = packageGiving([slug]);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, loaded)).id,
      );

      const agentId = loaded.agents[0]?.id as string;
      expect(await grantsFor(agentId)).toHaveLength(1);

      // Same package, same skill still shipped, but the coworker no longer asks for it.
      const withoutIt = {
        ...loaded,
        // The element type, not `never`: spreading `never` is what the error was about, and the row
        // being spread is a loaded agent with the skill list emptied.
        agents: [
          {
            ...(loaded.agents[0] as LoadedTenantPackage["agents"][number]),
            skills: [],
          },
        ],
      } as typeof loaded;
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, withoutIt)).id,
      );

      expect(await grantsFor(agentId)).toHaveLength(0);
    }));

  test("a redeploy takes back only grants from the package being synchronized", () =>
    inCatalogue(async () => {
      const slugA = `pkg-a-${randomUUID().slice(0, 8)}`;
      const slugB = `pkg-b-${randomUUID().slice(0, 8)}`;
      const userGrant = `user-grant-${randomUUID().slice(0, 8)}`;
      const packageA = packageGiving([slugA]);
      const packageB = packageGiving([slugB]);
      createdSkillIds.push(userGrant);

      createdPackageIds.push(
        (await synchronizeTenantPackage(database, packageA)).id,
      );
      const [packageAAgent] = packageA.agents;
      if (!packageAAgent)
        throw new Error("Expected package A to declare an agent.");
      const agentA = packageAAgent.id;
      expect((await grantsFor(agentA)).map((row) => row.ref)).toEqual([slugA]);

      await database.insert(pluginGrants).values({
        kind: "skill",
        ref: userGrant,
        agentId: agentA,
        grantedBy: "an-administrator",
      });

      createdPackageIds.push(
        (await synchronizeTenantPackage(database, packageB)).id,
      );
      const [packageBAgent] = packageB.agents;
      if (!packageBAgent)
        throw new Error("Expected package B to declare an agent.");
      const agentB = packageBAgent.id;

      expect((await grantsFor(agentA)).map((row) => row.ref).sort()).toEqual(
        [slugA, userGrant].sort(),
      );
      expect((await grantsFor(agentB)).map((row) => row.ref)).toEqual([slugB]);

      const packageAWithoutSkill = {
        ...packageA,
        agents: [{ ...packageAAgent, skills: [] }],
      };
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, packageAWithoutSkill)).id,
      );

      expect((await grantsFor(agentA)).map((row) => row.ref)).toEqual([
        userGrant,
      ]);
      expect((await grantsFor(agentB)).map((row) => row.ref)).toEqual([slugB]);
    }));

  test("a grant an administrator made by hand survives a redeploy", () =>
    inCatalogue(async () => {
      const slug = `pkg-${randomUUID().slice(0, 8)}`;
      const loaded = packageGiving([slug]);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, loaded)).id,
      );

      const agentId = loaded.agents[0]?.id as string;
      // Somebody decides this Bot should keep it, through the Skills page.
      await database
        .update(pluginGrants)
        .set({ grantedBy: "an-administrator" })
        .where(
          and(
            eq(pluginGrants.kind, "skill"),
            eq(pluginGrants.agentId, agentId),
          ),
        );

      const withoutIt = {
        ...loaded,
        // The element type, not `never`: spreading `never` is what the error was about, and the row
        // being spread is a loaded agent with the skill list emptied.
        agents: [
          {
            ...(loaded.agents[0] as LoadedTenantPackage["agents"][number]),
            skills: [],
          },
        ],
      } as typeof loaded;
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, withoutIt)).id,
      );

      /*
       * Kept. The package retracts what it gave, not what somebody decided: a redeploy quietly undoing
       * a deliberate grant is the kind of thing nobody connects to the deploy that caused it.
       */
      const granted = await grantsFor(agentId);
      expect(granted.map((row) => row.ref)).toEqual([slug]);
      expect(granted[0]?.grantedBy).toBe("an-administrator");
    }));

  test("a slug a person already owns is never granted to the package's Bot", () =>
    inCatalogue(async () => {
      /*
       * The case that decides whether this is safe at all. The seed skips a slug somebody already
       * took, so granting anyway would hand this Bot an instruction a stranger wrote, under a name the
       * package believed was its own.
       */
      const slug = `pkg-${randomUUID().slice(0, 8)}`;
      const owner = await createUser();
      // A skill a person wrote is that person's row, in their own partition. As the store does, a
      // tenant's row takes a fresh id: only a `system` row keeps `id = slug` (migration 0113).
      const mine = randomUUID();
      await runAsTenant(owner, () =>
        database.insert(skillsTable).values({
          id: mine,
          ownerUserId: owner,
          slug,
          title: "Mine",
          summary: "Mine.",
          instructions: "Do it my way.",
          origin: "yours",
        }),
      );

      const loaded = packageGiving([slug]);
      createdPackageIds.push(
        (await synchronizeTenantPackage(database, loaded)).id,
      );

      /*
       * Whatever the Bot was granted under this name resolves to the package's own `system` row,
       * never to the instruction the person wrote, which stays theirs and unchanged.
       */
      const granted = await grantsFor(loaded.agents[0]?.id as string);
      for (const grant of granted) {
        const resolved = await runAsTenant("system", () =>
          database
            .select({
              id: skillsTable.id,
              instructions: skillsTable.instructions,
            })
            .from(skillsTable)
            .where(eq(skillsTable.slug, grant.ref)),
        );
        expect(resolved.map((skill) => skill.id)).not.toContain(mine);
        expect(resolved.map((skill) => skill.instructions)).not.toContain(
          "Do it my way.",
        );
      }
      const [theirs] = await runAsTenant(owner, () =>
        database.select().from(skillsTable).where(eq(skillsTable.id, mine)),
      );
      expect(theirs?.instructions).toBe("Do it my way.");
      expect(theirs?.tenantId).toBe(owner);
    }));

  test("a coworker naming a skill the package does not ship is refused at load", () => {
    // A typo here attaches nothing and looks exactly like working, so it is refused rather than
    // dropped, the same as a channel naming an agent that is not there.
    expect(() =>
      validateTenantPackage({
        brand: "tenant: { id: fintech, product_name: Ledgerline }",
        agents:
          "agents: [{ id: knowledge, name: Knowledge, title: Company Knowledge, role_description: Answer., type: built-in, system_prompt: Answer., skills: [no-such-skill] }]",
        channels: "channels: []",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []",
        skills: `skills:
  - slug: find-a-document
    title: Find a document
    summary: Search.
    instructions: Search.`,
        themeCss: "",
      }),
    ).toThrow(
      'agent "knowledge" names skill "no-such-skill", which this package does not ship',
    );
  });
});

/**
 * The starter and upgrade suites, run whole in the catalogue partition the way the
 * blank-endpoint test below is: the package they synchronize lands there, and so do the fixtures
 * standing in for what a deployment already held.
 */
/** One row's arguments as `bun:test`'s `each` hands them over: an array row is spread, anything else is one. */
type CatalogueRow<T> = [T] extends [readonly unknown[]] ? [...T] : [T];
const catalogueTest = Object.assign(
  (name: string, body: () => unknown, timeout?: number) =>
    test(
      name,
      async () => {
        await runAsTenant("system", body);
      },
      timeout,
    ),
  {
    each:
      <const T>(rows: readonly T[]) =>
      (
        name: string,
        body: (...row: CatalogueRow<T>) => unknown,
        timeout?: number,
      ) =>
        test.each(rows as unknown[])(
          name,
          async (...row: unknown[]) => {
            await runAsTenant("system", () =>
              body(...(row as CatalogueRow<T>)),
            );
          },
          timeout,
        ),
  },
);

describe("bundled personal starter", () => {
  const personal = fileURLToPath(
    new URL("../../examples/personal", import.meta.url),
  );
  const claude = "http://agent-harness:4212";
  const langchain = "http://agent-harness:4206";
  const actor = { id: "personal-starter-reader", role: "admin" as const };
  const runtime = createRuntimeAgentLoader(database);
  const profiles = createAgentProfileStore(database, undefined);

  function starterTestTenant() {
    const tenantId = randomUUID();
    createdTenantIds.push(tenantId);
    createdAgentIds.push(
      "personal-assistant",
      "picked-harness",
      "general-assistant",
    );
    createdChannelIds.push("personal-assistant");
    return tenantId;
  }

  async function loadStarter(
    tenantId: string,
    endpoint: string,
    name?: string,
  ) {
    // The name XiongBao Desktop sends is the catalogue's, from shared/harnesses.json.
    const env = {
      PICKED_HARNESS_URL: endpoint,
      PICKED_HARNESS_NAME:
        name ?? (endpoint === claude ? "Claude Agent SDK" : "LangChain"),
      PICKED_HARNESS_KIND: "remote-ag-ui",
    };
    const previous = Object.fromEntries(
      Object.keys(env).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, env);
    try {
      return { ...(await loadTenantPackage(personal)), tenantId };
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  async function ownedIds(packageId: string) {
    return (
      await database
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.packageId, packageId))
    )
      .map(({ id }) => id)
      .sort();
  }

  async function attachedSkills(agentId: string) {
    return (
      await database
        .select({ ref: pluginGrants.ref })
        .from(pluginGrants)
        .where(
          and(
            eq(pluginGrants.agentId, agentId),
            eq(pluginGrants.kind, "skill"),
          ),
        )
    )
      .map(({ ref }) => ref)
      .sort();
  }

  async function channelBots() {
    return (
      await database
        .select({ id: channelAgents.agentId })
        .from(channelAgents)
        .where(eq(channelAgents.channelId, "personal-assistant"))
    )
      .map(({ id }) => id)
      .sort();
  }

  catalogueTest.each([claude, langchain])(
    "seeds one runnable Personal Assistant at %s",
    async (endpoint) => {
      const loaded = await loadStarter(starterTestTenant(), endpoint);
      const pkg = await synchronizeTenantPackage(database, loaded);
      expect(await ownedIds(pkg.id)).toEqual(["picked-harness"]);
      const declared = loaded.agents.find(
        ({ id }) => id === "personal-assistant",
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        name: "Personal Assistant",
        title: `Everyday life. Powered by ${endpoint === claude ? "Claude Agent SDK" : "LangChain"}.`,
        roleDescription: declared?.roleDescription,
        instructions: declared?.configuration.systemPrompt,
      });
      expect(await attachedSkills("picked-harness")).toEqual([
        "bot-creator",
        "skill-creator",
      ]);
      expect(await channelBots()).toEqual(["picked-harness"]);
      const starter = (await runtime(actor)).find(
        (agent) => agent.id === "picked-harness",
      );
      expect(starter).toMatchObject({ type: "remote_ag_ui", endpoint });
      if (starter?.type !== "remote_ag_ui")
        throw new Error("Missing remote starter");
      const fallback = loaded.agents.find(
        (agent) => agent.id === "personal-assistant",
      );
      expect(starter.standingMessage.content).toContain(
        String(fallback?.configuration.systemPrompt),
      );
    },
  );

  catalogueTest.each(["", claude])(
    "the personal edition permits starter edits through the HTTP capability gate: %s",
    async (endpoint) => {
      setEdition("personal");
      const userId = await createUser();
      const signedIn = {
        id: userId,
        email: `${userId}@example.test`,
        role: "admin" as const,
      };
      const controls = await installEnterpriseControls({
        database,
        databaseUrl: testDatabaseUrl(),
        auditStore: createAuditStore(database),
        env: {},
      });
      try {
        await synchronizeTenantPackage(
          database,
          await loadStarter(starterTestTenant(), endpoint),
        );
        const id = endpoint ? "picked-harness" : "personal-assistant";
        const starter = await profiles.get(signedIn, id);
        if (!starter) throw new Error("Missing starter");
        const requireUser: MiddlewareHandler<{
          Variables: AppVariables;
        }> = async (context, next) => {
          context.set("actor", signedIn);
          await next();
        };
        const app = new Hono<{ Variables: AppVariables }>();
        app.use("/api/*", createEnterpriseGate(requireUser));
        app.route("/api/agents", createAgentRoutes(profiles, requireUser));
        const input = {
          name: starter.name,
          title: "Everyday life.",
          roleDescription: starter.roleDescription,
          visibility: starter.visibility,
        };
        const response = await app.request(`/api/agents/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        expect(response.status).toBe(200);
        expect((await response.json()).agent.title).toBe("Everyday life.");
        const publish = await app.request(`/api/agents/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, visibility: "public" }),
        });
        expect(publish.status).toBe(403);
      } finally {
        await controls.stop();
        setEdition("team");
      }
    },
  );

  catalogueTest(
    "restart and provider switch keep one starter and refresh its connection",
    async () => {
      const tenantId = starterTestTenant();
      const loaded = await loadStarter(tenantId, claude);
      const pkg = await synchronizeTenantPackage(database, loaded);
      await synchronizeTenantPackage(database, loaded);
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await ownedIds(pkg.id)).toEqual(["picked-harness"]);
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        name: "Personal Assistant",
        title: "Everyday life. Powered by LangChain.",
        endpoint: langchain,
      });
      await synchronizeTenantPackage(database, await loadStarter(tenantId, ""));
      expect(await ownedIds(pkg.id)).toEqual(["picked-harness"]);
      expect(
        (await runtime(actor)).find((agent) => agent.id === "picked-harness"),
      ).toMatchObject({ type: "remote_ag_ui", endpoint: langchain });
      expect(await attachedSkills("picked-harness")).toEqual([
        "bot-creator",
        "skill-creator",
      ]);
      expect(await channelBots()).toEqual(["picked-harness"]);
    },
  );

  catalogueTest(
    "starter attribution can be removed and stays edited after restart and harness switch",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const starter = await profiles.get(actor, "picked-harness");
      expect(starter?.systemOwned).toBe(false);
      await profiles.update(actor, "picked-harness", {
        name: "Personal Assistant",
        title: "My everyday helper",
        roleDescription: "Only research public sources.",
        visibility: "public",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        title: "My everyday helper",
        endpoint: langchain,
      });
    },
  );

  /*
   * What a conversation's header shows under the starter's name is its title and what it does, so
   * what it does has to be the sentence the package wrote for the person. Seeded with the
   * package's `system_prompt` instead, the header read "You are a personal assistant for one
   * person..." to the person.
   */
  catalogueTest.each(["", claude])(
    "a fresh starter says what it does in the package's words for the person, not its instructions: %s",
    async (endpoint) => {
      const loaded = await loadStarter(starterTestTenant(), endpoint);
      await synchronizeTenantPackage(database, loaded);
      const declared = loaded.agents.find(
        ({ id }) => id === "personal-assistant",
      );
      const id = endpoint ? "picked-harness" : "personal-assistant";
      const starter = await profiles.get(actor, id);
      expect(starter?.roleDescription).toBe(
        "Help with email, your calendar, research, planning and everyday errands.",
      );
      expect(starter?.roleDescription).toBe(declared?.roleDescription);
      expect(starter?.roleDescription).not.toContain("You are");
      expect(starter?.instructions).toBe(
        String(declared?.configuration.systemPrompt),
      );
      // And the Bot still runs on the instructions.
      const running = (await runtime(actor)).find((agent) => agent.id === id);
      if (running?.type === "built_in")
        expect(running.systemPrompt).toBe(
          String(declared?.configuration.systemPrompt),
        );
      else if (running?.type === "remote_ag_ui")
        expect(running.standingMessage.content).toContain(
          String(declared?.configuration.systemPrompt),
        );
      else throw new Error("Expected a runnable starter");
    },
  );

  catalogueTest.each(["", claude])(
    "starter instructions are edited apart from what it does: %s",
    async (endpoint) => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, endpoint),
      );
      const id = endpoint ? "picked-harness" : "personal-assistant";
      const key = endpoint ? "standingInstructions" : "systemPrompt";
      const starter = await profiles.get(actor, id);
      if (!starter?.instructions) throw new Error("Missing starter");
      expect(starter.instructions).toContain("Never type a password");
      const stored = async () => {
        const [row] = await database
          .select({ configuration: agents.configuration })
          .from(agents)
          .where(eq(agents.id, id));
        return row?.configuration as Record<string, unknown>;
      };

      // A new description leaves the instructions as they were.
      await profiles.update(actor, id, {
        name: starter.name,
        title: "Everyday life.",
        roleDescription: "Plans my week.",
        visibility: "public",
      });
      expect(await profiles.get(actor, id)).toMatchObject({
        roleDescription: "Plans my week.",
        instructions: starter.instructions,
      });
      expect((await stored())[key]).toBe(starter.instructions);

      // New instructions leave the description as it was, and the Bot runs on them.
      await profiles.update(actor, id, {
        name: starter.name,
        title: "Everyday life.",
        roleDescription: "Plans my week.",
        visibility: "public",
        instructions: `${starter.instructions} I live in Berlin.`,
      });
      expect(await profiles.get(actor, id)).toMatchObject({
        roleDescription: "Plans my week.",
        instructions: `${starter.instructions} I live in Berlin.`,
      });
      expect((await stored())[key]).toBe(
        `${starter.instructions} I live in Berlin.`,
      );
      const running = (await runtime(actor)).find((agent) => agent.id === id);
      if (running?.type === "built_in")
        expect(running.systemPrompt).toContain("I live in Berlin.");
      else if (running?.type === "remote_ag_ui") {
        expect(running.standingMessage.content).toContain("Plans my week.");
        expect(running.standingMessage.content).toContain("I live in Berlin.");
      } else throw new Error("Expected a runnable starter");
    },
  );

  /*
   * A desktop set up on 0.3.2 holds its starter in the shape that seed wrote: the package's
   * `system_prompt` as what it does, and for a harness nothing else, so the header showed the
   * instructions. The next start keeps what the Bot runs on and gives the header the package's
   * sentence, whether or not the person had added to the text.
   */
  catalogueTest.each([
    ["Claude Agent SDK, as seeded", claude, ""],
    ["Claude Agent SDK, added to", claude, " I live in Berlin."],
    ["XiongBao, as seeded", "", ""],
    ["XiongBao, added to", "", " I live in Berlin."],
  ])(
    "a starter seeded with its instructions as what it does is repaired on the next start: %s",
    async (_case, endpoint, added) => {
      const tenantId = starterTestTenant();
      const loaded = await loadStarter(tenantId, endpoint);
      await synchronizeTenantPackage(database, loaded);
      const declared = loaded.agents.find(
        ({ id }) => id === "personal-assistant",
      );
      const prompt = String(declared?.configuration.systemPrompt);
      const id = endpoint ? "picked-harness" : "personal-assistant";
      const old = `${prompt}${added}`;
      // The rows as 0.3.2 left them.
      const [seeded] = await database
        .select({ configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, id));
      if (!seeded) throw new Error("Missing starter");
      const { standingInstructions: _dropped, ...configuration } =
        seeded.configuration as Record<string, unknown>;
      await database
        .update(agents)
        .set({
          configuration: endpoint
            ? configuration
            : { ...configuration, systemPrompt: old },
        })
        .where(eq(agents.id, id));
      await database
        .update(agentProfiles)
        .set({ roleDescription: old })
        .where(eq(agentProfiles.agentId, id));

      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, endpoint),
      );
      expect(await profiles.get(actor, id)).toMatchObject({
        roleDescription: declared?.roleDescription,
        instructions: old,
      });
      const running = (await runtime(actor)).find((agent) => agent.id === id);
      if (running?.type === "built_in") expect(running.systemPrompt).toBe(old);
      else if (running?.type === "remote_ag_ui")
        expect(running.standingMessage.content).toContain(old);
      else throw new Error("Expected a runnable starter");

      // Once apart, a description the person writes stays theirs across starts.
      const starter = await profiles.get(actor, id);
      if (!starter) throw new Error("Missing starter");
      await profiles.update(actor, id, {
        name: starter.name,
        title: starter.title,
        roleDescription: "Plans my week.",
        visibility: starter.visibility,
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, endpoint),
      );
      expect(await profiles.get(actor, id)).toMatchObject({
        roleDescription: "Plans my week.",
        instructions: old,
      });
    },
  );

  /*
   * A desktop installed before the starter's instructions were rewritten holds the text that told
   * it to ask whenever something was ambiguous and to ask the person to sign in and wait. A
   * starter's instructions are seeded once, so the package's new text reaches that desktop only
   * through this repair. Text the person changed, by so much as a sentence, stays theirs.
   */
  const shippedUntilNow =
    "You are a personal assistant for one person. Help with their email, calendar, research, planning and everyday errands. Be clear and brief, and ask when something is ambiguous rather than guessing. Before you send, buy, delete or post anything, say exactly what you are about to do. Never type a password yourself: ask the person to sign in, and wait for them.";
  catalogueTest.each([
    ["XiongBao", ""],
    ["Claude Agent SDK", claude],
  ])(
    "a starter still on the instructions an earlier XiongBao shipped moves to the current ones: %s",
    async (_case, endpoint) => {
      const tenantId = starterTestTenant();
      const loaded = await loadStarter(tenantId, endpoint);
      await synchronizeTenantPackage(database, loaded);
      const current = String(
        loaded.agents.find(({ id }) => id === "personal-assistant")
          ?.configuration.systemPrompt,
      );
      expect(current).not.toBe(shippedUntilNow);
      const id = endpoint ? "picked-harness" : "personal-assistant";
      const key = endpoint ? "standingInstructions" : "systemPrompt";
      const holdInstructions = async (text: string) => {
        const [row] = await database
          .select({ configuration: agents.configuration })
          .from(agents)
          .where(eq(agents.id, id));
        if (!row) throw new Error("Missing starter");
        await database
          .update(agents)
          .set({
            configuration: {
              ...(row.configuration as Record<string, unknown>),
              [key]: text,
            },
          })
          .where(eq(agents.id, id));
      };

      await holdInstructions(shippedUntilNow);
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, endpoint),
      );
      expect((await profiles.get(actor, id))?.instructions).toBe(current);

      const edited = `${shippedUntilNow} I live in Berlin.`;
      await holdInstructions(edited);
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, endpoint),
      );
      expect((await profiles.get(actor, id))?.instructions).toBe(edited);
    },
  );

  catalogueTest(
    "the starter's Setup page saves its instructions over HTTP",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const userId = await createUser();
      const signedIn = {
        id: userId,
        email: `${userId}@example.test`,
        role: "admin" as const,
      };
      const starter = await profiles.get(signedIn, "picked-harness");
      if (!starter) throw new Error("Missing starter");
      const requireUser: MiddlewareHandler<{
        Variables: AppVariables;
      }> = async (context, next) => {
        context.set("actor", signedIn);
        await next();
      };
      const app = new Hono<{ Variables: AppVariables }>();
      app.route("/api/agents", createAgentRoutes(profiles, requireUser, true));
      const body = {
        name: starter.name,
        title: starter.title,
        roleDescription: starter.roleDescription,
        visibility: starter.visibility,
        endpoint: starter.endpoint,
      };
      const read = await app.request("/api/agents/picked-harness");
      expect((await read.json()).agent).toMatchObject({
        roleDescription: starter.roleDescription,
        instructions: starter.instructions,
      });
      const saved = await app.request("/api/agents/picked-harness", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, instructions: "Answer in French." }),
      });
      expect(saved.status).toBe(200);
      expect((await saved.json()).agent).toMatchObject({
        roleDescription: starter.roleDescription,
        instructions: "Answer in French.",
      });
      const blank = await app.request("/api/agents/picked-harness", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, instructions: "  " }),
      });
      expect(blank.status).toBe(400);
    },
  );

  catalogueTest(
    "fresh external starters have no guessed attribution",
    async () => {
      await synchronizeTenantPackage(
        database,
        await loadStarter(
          starterTestTenant(),
          "https://agents.example/run",
          "An agent you already run",
        ),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        title: "Everyday life.",
      });
    },
  );

  catalogueTest(
    "a personally edited connection survives restart and installer harness switches",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const starter = await profiles.get(actor, "picked-harness");
      if (!starter) throw new Error("Missing starter");
      await profiles.update(actor, starter.id, {
        name: starter.name,
        title: starter.title,
        roleDescription: starter.roleDescription,
        visibility: "public",
        endpoint: "https://agents.example/run",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(actor, starter.id)).toMatchObject({
        endpoint: "https://agents.example/run",
      });
    },
  );

  catalogueTest(
    "renaming the starter on its Setup page keeps it on the installer's harness",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const userId = await createUser();
      const signedIn = {
        id: userId,
        email: `${userId}@example.test`,
        role: "admin" as const,
      };
      const starter = await profiles.get(signedIn, "picked-harness");
      if (!starter) throw new Error("Missing starter");
      const requireUser: MiddlewareHandler<{
        Variables: AppVariables;
      }> = async (context, next) => {
        context.set("actor", signedIn);
        await next();
      };
      const app = new Hono<{ Variables: AppVariables }>();
      // A laptop's deployment, as XiongBao Desktop runs one.
      app.route("/api/agents", createAgentRoutes(profiles, requireUser, true));
      // What the Setup page sends for a new name and title: everything else as it showed it.
      const response = await app.request("/api/agents/picked-harness", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Personal Assistant F5",
          title: "Errands and research. Powered by Claude Agent SDK.",
          roleDescription: starter.roleDescription,
          visibility: starter.visibility,
          endpoint: starter.endpoint,
        }),
      });
      expect(response.status).toBe(200);
      const [edited] = await database
        .select({ configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, "picked-harness"));
      expect(edited?.configuration).toMatchObject({ endpoint: claude });
      expect(edited?.configuration).not.toHaveProperty("personalConnection");

      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(signedIn, "picked-harness")).toMatchObject({
        name: "Personal Assistant F5",
        endpoint: langchain,
      });
    },
  );

  catalogueTest.each([
    ["follows the installer again", false, langchain],
    ["with a key of its own stays where it is", true, `${claude}/`],
  ])(
    "a starter renamed before this release %s",
    async (_case, keyed, endpoint) => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const [seeded] = await database
        .select({ configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, "picked-harness"));
      // What a rename on the Setup page stored until this release.
      await database
        .update(agents)
        .set({
          configuration: {
            ...(seeded?.configuration as Record<string, unknown>),
            endpoint: `${claude}/`,
            personalConnection: true,
            ...(keyed
              ? { auth: { header: "Authorization", credentialId: "key-1" } }
              : {}),
          },
        })
        .where(eq(agents.id, "picked-harness"));

      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      const [after] = await database
        .select({ configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, "picked-harness"));
      expect(after?.configuration).toMatchObject({ endpoint });
      if (keyed)
        expect(after?.configuration).toMatchObject({
          personalConnection: true,
        });
      else
        expect(after?.configuration).not.toHaveProperty("personalConnection");
    },
  );

  catalogueTest(
    "the starter's subtitle names the harness it runs on after a switch, around the person's own words",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const starter = await profiles.get(actor, "picked-harness");
      if (!starter) throw new Error("Missing starter");
      await profiles.update(actor, starter.id, {
        name: "Personal Assistant F5",
        title:
          "Errands and research, edited on F5. Powered by Claude Agent SDK.",
        roleDescription: starter.roleDescription,
        visibility: starter.visibility,
      });

      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(actor, starter.id)).toMatchObject({
        name: "Personal Assistant F5",
        title: "Errands and research, edited on F5. Powered by LangChain.",
        endpoint: langchain,
      });

      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      expect(await profiles.get(actor, starter.id)).toMatchObject({
        title:
          "Errands and research, edited on F5. Powered by Claude Agent SDK.",
        endpoint: claude,
      });

      // An agent the person already runs is not a framework the installer can name.
      await synchronizeTenantPackage(
        database,
        await loadStarter(
          tenantId,
          "https://agents.example/run",
          "An agent you already run",
        ),
      );
      expect(await profiles.get(actor, starter.id)).toMatchObject({
        title: "Errands and research, edited on F5.",
        endpoint: "https://agents.example/run",
      });
    },
  );

  catalogueTest(
    "a connection the person set keeps its subtitle through a harness switch",
    async () => {
      const tenantId = starterTestTenant();
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      const starter = await profiles.get(actor, "picked-harness");
      if (!starter) throw new Error("Missing starter");
      await profiles.update(actor, starter.id, {
        name: starter.name,
        title: starter.title,
        roleDescription: starter.roleDescription,
        visibility: starter.visibility,
        endpoint: "https://agents.example/run",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(actor, starter.id)).toMatchObject({
        title: "Everyday life. Powered by Claude Agent SDK.",
        endpoint: "https://agents.example/run",
      });
    },
  );

  // Seeded by an earlier desktop, under a name the catalogue gave LangChain then.
  catalogueTest.each(["LangGraph", "LangChain (LangGraph)"])(
    "legacy catalogue name %s follows harness changes without renaming custom Bots",
    async (earlier) => {
      const tenantId = starterTestTenant();
      const legacy = await loadStarter(tenantId, langchain, earlier);
      await synchronizeTenantPackage(database, {
        ...legacy,
        sourcePath: "/tmp/legacy-personal-package",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        name: "LangChain",
        title: "Powered by LangChain",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        name: "Claude Agent SDK",
        title: "Powered by Claude Agent SDK",
        endpoint: claude,
        systemOwned: true,
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(
          tenantId,
          "https://agents.example/run",
          "An agent you already run",
        ),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        endpoint: "https://agents.example/run",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        endpoint: claude,
        systemOwned: true,
      });
    },
  );

  catalogueTest(
    "source installs keep the built-in fallback if a harness later appears",
    async () => {
      const tenantId = starterTestTenant();
      const pkg = await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, ""),
      );
      // It runs here, so it says it runs on XiongBao itself.
      expect(await profiles.get(actor, "personal-assistant")).toMatchObject({
        title: "Everyday life. Powered by XiongBao Work.",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await ownedIds(pkg.id)).toEqual(["personal-assistant"]);
      expect(
        (await runtime(actor)).find(
          (agent) => agent.id === "personal-assistant",
        ),
      ).toMatchObject({ name: "Personal Assistant", type: "built_in" });
      expect(await channelBots()).toEqual(["personal-assistant"]);
    },
  );

  catalogueTest("concurrent initializers choose one starter", async () => {
    const tenantId = starterTestTenant();
    const installed = await loadStarter(tenantId, claude);
    const fallback = await loadStarter(tenantId, "");
    const [pkg] = await Promise.all([
      synchronizeTenantPackage(database, installed),
      synchronizeTenantPackage(database, fallback),
    ]);
    const ids = await ownedIds(pkg.id);
    expect(ids).toHaveLength(1);
    expect(await channelBots()).toEqual(ids);
  });

  catalogueTest.each(["personal-assistant", "general-assistant"])(
    "an existing installation keeps its customized %s, picked Bot and conversations",
    async (otherId) => {
      const tenantId = starterTestTenant();
      const pkg = await createPackage(tenantId);
      await database.insert(agents).values([
        {
          id: otherId,
          name: "My own Assistant",
          type: "built_in",
          configuration: { systemPrompt: "My custom instructions." },
          packageId: pkg.id,
        },
        {
          id: "picked-harness",
          name: "My other Bot",
          type: "remote_ag_ui",
          configuration: { endpoint: claude, custom: "preserve" },
          packageId: pkg.id,
        },
      ]);
      await database.insert(agentProfiles).values(
        [otherId, "picked-harness"].map((agentId) => ({
          agentId,
          avatarSeed: "custom-orb",
          title: "My title",
          roleDescription: "My custom role.",
          visibility: "public" as const,
        })),
      );
      await database.insert(pluginGrants).values([
        {
          kind: "skill",
          ref: "bot-creator",
          agentId: otherId,
          grantedBy: "tenant-package",
        },
        {
          kind: "skill",
          ref: "skill-creator",
          agentId: "picked-harness",
          grantedBy: "admin",
        },
      ]);
      await database.insert(channels).values({
        id: "personal-assistant",
        name: "My conversation",
        description: "Existing",
        allowedGroups: [],
        packageId: pkg.id,
      });
      await database.insert(channelAgents).values(
        [otherId, "picked-harness"].map((agentId) => ({
          channelId: "personal-assistant",
          agentId,
        })),
      );
      await synchronizeTenantPackage(database, await loadStarter(tenantId, ""));
      expect(
        (await runtime(actor)).find((agent) => agent.id === "picked-harness"),
      ).toMatchObject({
        name: "My other Bot",
        type: "remote_ag_ui",
        endpoint: claude,
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await ownedIds(pkg.id)).toEqual([otherId, "picked-harness"]);
      expect(await profiles.get(actor, "picked-harness")).toMatchObject({
        name: "My other Bot",
        title: "My title",
        roleDescription: "My custom role.",
        avatarSeed: "custom-orb",
        endpoint: langchain,
      });
      expect(
        (await runtime(actor)).find((agent) => agent.id === otherId),
      ).toMatchObject({
        name: "My own Assistant",
        type: "built_in",
        systemPrompt: "My custom instructions.",
      });
      expect(await attachedSkills(otherId)).toEqual(["bot-creator"]);
      expect(await attachedSkills("picked-harness")).toEqual(["skill-creator"]);
      expect(await channelBots()).toEqual([otherId, "picked-harness"]);
      const [picked] = await database
        .select()
        .from(agents)
        .where(eq(agents.id, "picked-harness"));
      expect(picked?.configuration).toMatchObject({
        endpoint: langchain,
        custom: "preserve",
      });
    },
  );

  catalogueTest(
    "restarting does not restore a deleted picked Bot",
    async () => {
      const tenantId = starterTestTenant();
      const pkg = await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, claude),
      );
      await database
        .update(agentProfiles)
        .set({ deletedAt: new Date() })
        .where(eq(agentProfiles.agentId, "picked-harness"));
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await ownedIds(pkg.id)).toEqual(["picked-harness"]);
      expect(await profiles.get(actor, "picked-harness")).toBeNull();
      expect((await runtime(actor)).map(({ id }) => id)).not.toContain(
        "picked-harness",
      );
    },
  );

  catalogueTest(
    "upgrading the former personal package carries its starter without reseeding",
    async () => {
      const formerTenantId = "personal";
      createdTenantIds.push(formerTenantId);
      const legacy = await synchronizeTenantPackage(database, {
        ...(await loadStarter(formerTenantId, "")),
        formerTenantIds: [],
      });
      await database
        .update(agents)
        .set({ name: "My original Assistant" })
        .where(eq(agents.id, "personal-assistant"));
      const upgraded = await loadStarter(starterTestTenant(), langchain);
      expect((await deploymentNameOf(database, upgraded)).name).toBe(
        formerTenantId,
      );
      const current = await synchronizeTenantPackage(database, upgraded);
      await synchronizeTenantPackage(database, upgraded);
      expect(await ownedIds(legacy.id)).toEqual([]);
      expect(await ownedIds(current.id)).toEqual(["personal-assistant"]);
      expect(await profiles.get(actor, "personal-assistant")).toMatchObject({
        name: "My original Assistant",
      });
      expect(await attachedSkills("personal-assistant")).toEqual([
        "bot-creator",
        "skill-creator",
      ]);
      const [channel] = await database
        .select({ packageId: channels.packageId })
        .from(channels)
        .where(eq(channels.id, "personal-assistant"));
      expect(channel?.packageId).toBe(current.id);
      expect(await channelBots()).toEqual(["personal-assistant"]);
    },
  );

  catalogueTest(
    "switching from a copied package preserves its remote Bot across restarts",
    async () => {
      const tenantId = starterTestTenant();
      const customEndpoint = "https://example.test/custom-bot";
      const custom = await loadStarter(tenantId, customEndpoint);
      const pkg = await synchronizeTenantPackage(database, {
        ...custom,
        sourcePath: "/customer/personal",
      });
      const bundled = await loadStarter(tenantId, langchain);
      await synchronizeTenantPackage(database, bundled);
      await synchronizeTenantPackage(database, bundled);
      expect(await ownedIds(pkg.id)).toEqual([
        "personal-assistant",
        "picked-harness",
      ]);
      expect(
        (await runtime(actor)).find((agent) => agent.id === "picked-harness"),
      ).toMatchObject({ type: "remote_ag_ui", endpoint: customEndpoint });
    },
  );

  catalogueTest(
    "an existing user-owned picked-harness ID is left alone",
    async () => {
      const tenantId = starterTestTenant();
      const pkg = await createPackage(tenantId);
      const owner = await createUser();
      await database.insert(agents).values({
        id: "picked-harness",
        name: "Someone's Bot",
        type: "remote_ag_ui",
        configuration: { endpoint: "https://example.test/agent" },
      });
      await database.insert(agentProfiles).values({
        agentId: "picked-harness",
        ownerUserId: owner,
        title: "Custom",
        roleDescription: "My own role.",
        avatarSeed: "mine",
        visibility: "private",
      });
      await synchronizeTenantPackage(
        database,
        await loadStarter(tenantId, langchain),
      );
      expect(await ownedIds(pkg.id)).toEqual([]);
      expect(
        await profiles.get({ id: owner, role: "user" }, "picked-harness"),
      ).toMatchObject({
        name: "Someone's Bot",
        endpoint: "https://example.test/agent",
        ownerUserId: owner,
      });
    },
  );
});

test("blank package endpoint disables only its owned agent and restores it when configured again", () =>
  inCatalogue(async () => {
    const suffix = randomUUID();
    const actor = { id: `reader-${suffix}`, role: "user" as const };
    const asActor = <T>(work: () => T) => runAsTenant(actor.id, work);
    const original = process.env.MANAGED_AGENT_AG_UI_URL;
    const originalPicked = process.env.PICKED_HARNESS_URL;
    let packageId: string | undefined;
    let otherPackageId: string | undefined;
    const ownedIds: string[] = [];
    const historyId = `history-${suffix}`;
    try {
      process.env.MANAGED_AGENT_AG_UI_URL = "http://127.0.0.1:4201/ag-ui";
      process.env.PICKED_HARNESS_URL = "http://127.0.0.1:4206/ag-ui";
      // `fileURLToPath`, not `.pathname`: `pathname` stays percent-encoded, so a checkout under a
      // path with non-ASCII characters — this repository lives under one — hands
      // `loadTenantPackage` a directory name that does not exist, and the case dies of ENOENT
      // instead of testing the behaviour it is here for. The other three package loads in this file
      // already do this; this was the one that did not.
      const source = fileURLToPath(
        new URL("../../examples/fintech", import.meta.url),
      );
      const configured = await loadTenantPackage(source);
      const rename = (id: string) => `${id}-${suffix}`;
      const isolate = (loaded: LoadedTenantPackage): LoadedTenantPackage => ({
        ...loaded,
        tenantId: suffix,
        skills: [],
        channels: [],
        agents: loaded.agents.map((agent) => ({
          ...agent,
          id: rename(agent.id),
          skills: [],
        })),
        omittedAgentIds: (loaded.omittedAgentIds ?? []).map(rename),
      });
      const enabled = isolate(configured);
      ownedIds.push(...enabled.agents.map((agent) => agent.id));
      packageId = (await synchronizeTenantPackage(database, enabled)).id;
      await asActor(() =>
        database
          .insert(users)
          .values({ id: actor.id, email: `${suffix}@example.test` }),
      );
      const target = rename("risk-analyst");
      const picked = rename("picked-harness");
      await database.insert(channels).values({
        id: historyId,
        name: "Historical conversation",
        description: "Preserved",
        allowedGroups: [],
      });
      await database
        .insert(channelAgents)
        .values({ channelId: historyId, agentId: target });
      await database
        .insert(channelMemberships)
        .values({ channelId: historyId, userId: actor.id });
      // What the person sees is read the way the person reads it: in their own frame.
      const profileStore = createAgentProfileStore(database, undefined);
      const loadRuntime = createRuntimeAgentLoader(database);
      const profiles = {
        get: (...args: Parameters<typeof profileStore.get>) =>
          asActor(() => profileStore.get(...args)),
        list: (...args: Parameters<typeof profileStore.list>) =>
          asActor(() => profileStore.list(...args)),
      };
      const runtime = (...args: Parameters<typeof loadRuntime>) =>
        asActor(() => loadRuntime(...args));
      expect((await profiles.get(actor, target))?.deletedAt).toBeNull();
      expect(
        (await runtime(actor)).find((agent) => agent.id === target)?.type,
      ).toBe("remote_ag_ui");

      const [otherPackage] = await database
        .insert(deploymentPackages)
        .values({
          tenantId: `other-${suffix}`,
          sourcePath: "/synthetic/other",
          checksum: suffix,
        })
        .returning();
      if (!otherPackage) throw new Error("missing synthetic package");
      otherPackageId = otherPackage.id;
      const controls = [
        { id: `user-${suffix}`, packageId: null, ownerUserId: actor.id },
        { id: `other-${suffix}`, packageId: otherPackageId, ownerUserId: null },
        { id: `owned-profile-${suffix}`, packageId, ownerUserId: actor.id },
        { id: `removed-yaml-${suffix}`, packageId, ownerUserId: null },
      ];
      for (const control of controls) {
        ownedIds.push(control.id);
        await database.insert(agents).values({
          id: control.id,
          name: control.id,
          type: "remote_ag_ui",
          configuration: { endpoint: "https://example.test/agent" },
          packageId: control.packageId,
        });
        await database.insert(agentProfiles).values({
          agentId: control.id,
          title: "Control",
          roleDescription: "Preserve ownership",
          avatarSeed: control.id,
          visibility: "public",
          ownerUserId: control.ownerUserId,
        });
      }
      process.env.MANAGED_AGENT_AG_UI_URL = "";
      const omitted = isolate(await loadTenantPackage(source));
      expect(omitted.agents.some((agent) => agent.id === target)).toBe(false);
      // Explicitly omitted foreign/user-owned IDs must not acquire package ownership.
      omitted.omittedAgentIds.push(
        ...controls.slice(0, 3).map((control) => control.id),
      );
      await synchronizeTenantPackage(database, omitted);
      expect(await profiles.get(actor, target)).toBeNull();
      expect(
        (await profiles.list(actor)).some((agent) => agent.id === target),
      ).toBe(false);
      expect(
        (await runtime(actor)).find((agent) => agent.id === target)?.type,
      ).toBe("unavailable");
      expect(
        (
          await database
            .select()
            .from(channelAgents)
            .where(eq(channelAgents.channelId, historyId))
        ).length,
      ).toBe(1);
      expect(
        (await database.select().from(agents).where(eq(agents.id, target)))
          .length,
      ).toBe(1);
      expect((await profiles.get(actor, picked))?.deletedAt).toBeNull();
      /*
       * What the omit must NOT do is take package ownership of rows that are not its own — that is what
       * these four controls are here for, and each of the four is a different way that could happen
       * (person-owned with no package, owned by another package, person-owned AND package-tagged, and
       * package-owned with no person). Ownership is what is asserted, for all four.
       *
       * `removed-yaml` then splits from the others, and it always should have: it is a coworker the yaml no
       * longer declares at all, which is exactly the ghost ticket 029 defined the reclaim to catch — a
       * package row nobody owns, left on the roster with a seat in the quota and an entry in every picker.
       * This file stayed red from that change onward because the loop below asserted it survived untouched,
       * which is the one outcome the set-difference rule exists to refuse. Retired is right; what must
       * still hold is that it was retired as the platform's own row and not re-tagged.
       */
      for (const control of controls) {
        const [row] = await database
          .select({
            ownerUserId: agentProfiles.ownerUserId,
            packageId: agents.packageId,
          })
          .from(agentProfiles)
          .innerJoin(agents, eq(agents.id, agentProfiles.agentId))
          .where(eq(agentProfiles.agentId, control.id))
          .limit(1);
        expect(row?.ownerUserId, control.id).toBe(control.ownerUserId);
        expect(
          row?.packageId,
          `${control.id} must keep the package it was written under`,
        ).toBe(control.packageId ?? null);
      }
      for (const control of controls.slice(0, 3))
        expect(
          (await profiles.get(actor, control.id))?.deletedAt,
          control.id,
        ).toBeNull();
      expect(
        (
          await database
            .select({ deletedAt: agentProfiles.deletedAt })
            .from(agentProfiles)
            .where(eq(agentProfiles.agentId, controls[3]?.id ?? ""))
            .limit(1)
        )[0]?.deletedAt,
        "a coworker the yaml dropped is retired, not left as a ghost",
      ).toBeInstanceOf(Date);
      await synchronizeTenantPackage(database, enabled);
      expect((await profiles.get(actor, target))?.deletedAt).toBeNull();
      expect(
        (await runtime(actor)).find((agent) => agent.id === target)?.type,
      ).toBe("remote_ag_ui");
    } finally {
      if (original === undefined) delete process.env.MANAGED_AGENT_AG_UI_URL;
      else process.env.MANAGED_AGENT_AG_UI_URL = original;
      if (originalPicked === undefined) delete process.env.PICKED_HARNESS_URL;
      else process.env.PICKED_HARNESS_URL = originalPicked;
      // Cleanup reaches every partition a fixture may have landed in, the person's row included.
      await runAsTenant("platform", async () => {
        await database.delete(channels).where(eq(channels.id, historyId));
        for (const id of ownedIds)
          await database.delete(agents).where(eq(agents.id, id));
        if (packageId)
          await database
            .delete(deploymentPackages)
            .where(eq(deploymentPackages.id, packageId));
        if (otherPackageId)
          await database
            .delete(deploymentPackages)
            .where(eq(deploymentPackages.id, otherPackageId));
        await database.delete(users).where(eq(users.id, actor.id));
      });
    }
  }));

/**
 * A personal edition set up under v0.3.1, whose package was then called `personal`, upgraded to the
 * package whose id is now `xiongbao`.
 *
 * Before `tenant.former_ids`, the upgraded server refused its own Personal Assistant as another
 * package's Bot ("collides with a user-created agent") and stopped at boot, and with DEPLOYMENT_ID
 * unset it started minting thread ids under a different deployment name.
 *
 * The real `examples/personal` package, with its ids suffixed so the suite never touches a row a
 * real deployment or another test could hold.
 */
describe("upgrading a deployment set up under a package's former id", () => {
  catalogueTest(
    "the shipped personal package names `personal` as its former id",
    async () => {
      const shipped = await loadTenantPackage(
        fileURLToPath(new URL("../../examples/personal", import.meta.url)),
      );
      expect(shipped.tenantId).toBe("xiongbao");
      expect(shipped.formerTenantIds).toEqual(["personal"]);
    },
  );

  catalogueTest("a package may not name its own id as a former one", () => {
    expect(() =>
      validateTenantPackage({
        brand:
          "tenant:\n  id: xiongbao\n  former_ids: [xiongbao]\n  product_name: XiongBao\n",
        agents: "agents: []\n",
        channels: "channels: []\n",
        model:
          "model: { provider: openai, credential_secret_ref: openai-key, default_model: gpt-5.6-terra }",
        knowledge: "sources: []\n",
        themeCss: "",
      }),
    ).toThrow('tenant.former_ids names "xiongbao"');
  });

  catalogueTest(
    "boots with its Bots, conversations and connections intact, under the name it had",
    async () => {
      const suffix = randomUUID().slice(0, 8);
      const rename = (id: string) => `${id}-${suffix}`;
      const shipped = await loadTenantPackage(
        fileURLToPath(new URL("../../examples/personal", import.meta.url)),
      );
      const formerId = rename(shipped.formerTenantIds[0] ?? "personal");
      const currentId = rename(shipped.tenantId);
      createdTenantIds.push(formerId, currentId);
      const isolate = (
        tenantId: string,
        formerTenantIds: string[],
      ): LoadedTenantPackage => ({
        ...shipped,
        tenantId,
        formerTenantIds,
        skills: [],
        agents: shipped.agents.map((agent) => ({
          ...agent,
          id: rename(agent.id),
          skills: [],
        })),
        channels: shipped.channels.map((channel) => ({
          ...channel,
          id: rename(channel.id),
          permittedAgents: channel.permittedAgents.map(rename),
        })),
      });
      // v0.3.1: the same package, under the id it had then.
      const v031 = isolate(formerId, []);
      // This release: the current id, listing the one it had then.
      const upgraded = isolate(currentId, [formerId]);
      const assistant = rename("personal-assistant");
      const packageChannel = rename("personal-assistant");
      createdAgentIds.push(assistant);
      createdChannelIds.push(packageChannel);

      await synchronizeTenantPackage(database, v031);
      const userId = await createUser();
      const actor = { id: userId, role: "user" as const };

      // A Bot the person made, and a conversation with each Bot.
      const ownBot = `agent_${suffix}`;
      createdAgentIds.push(ownBot);
      await database.insert(agents).values({
        id: ownBot,
        name: "Trip Planner",
        type: "built_in",
        configuration: { systemPrompt: "Plan my trips." },
        packageId: null,
      });
      await database.insert(agentProfiles).values({
        agentId: ownBot,
        title: "Travel",
        roleDescription: "Plan my trips.",
        avatarSeed: ownBot,
        visibility: "private",
        ownerUserId: userId,
      });
      const conversations = [
        { id: `channel_${suffix}-assistant`, agentId: assistant },
        { id: `channel_${suffix}-own`, agentId: ownBot },
      ];
      for (const conversation of conversations) {
        createdChannelIds.push(conversation.id);
        await database.insert(channels).values({
          id: conversation.id,
          name: conversation.agentId,
          description: "A conversation.",
          allowedGroups: [],
        });
        await database.insert(channelAgents).values({
          channelId: conversation.id,
          agentId: conversation.agentId,
        });
        await database
          .insert(channelMemberships)
          .values({ channelId: conversation.id, userId });
      }
      // An app the person connected. (This tree's connections are Composio's alone:
      // no `brokered_connections` and no other brokers.)
      await database.insert(composioConnections).values({
        toolkit: `gmail-${suffix}`,
        userId,
        verified: true,
      });

      const snapshot = async () => ({
        bots: (await createAgentProfileStore(database, undefined).list(actor))
          .filter((bot) => bot.id === assistant || bot.id === ownBot)
          .map((bot) => ({ id: bot.id, deletedAt: bot.deletedAt }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        conversations: (
          await database
            .select({
              channelId: channelMemberships.channelId,
              agentId: channelAgents.agentId,
            })
            .from(channelMemberships)
            .innerJoin(
              channelAgents,
              eq(channelAgents.channelId, channelMemberships.channelId),
            )
            .where(eq(channelMemberships.userId, userId))
        ).sort((a, b) => a.channelId.localeCompare(b.channelId)),
        connections: (
          await database
            .select({
              app: composioConnections.toolkit,
              verified: composioConnections.verified,
            })
            .from(composioConnections)
            .where(eq(composioConnections.userId, userId))
        ).sort((a, b) => a.app.localeCompare(b.app)),
      });
      const before = await snapshot();
      expect(before.bots.map((bot) => bot.id).sort()).toEqual(
        [assistant, ownBot].sort(),
      );
      expect(before.conversations).toHaveLength(2);
      expect(before.connections).toHaveLength(1);

      // The upgraded server names itself before it synchronises.
      expect((await deploymentNameOf(database, upgraded)).name).toBe(formerId);

      const row = await synchronizeTenantPackage(database, upgraded);
      expect(row.tenantId).toBe(currentId);
      expect(await snapshot()).toEqual(before);

      // The package's Bot and channel are now the current package's; the person's Bot is still theirs.
      const owners = await database
        .select({ id: agents.id, packageId: agents.packageId })
        .from(agents)
        .where(inArray(agents.id, [assistant, ownBot]));
      expect(
        Object.fromEntries(owners.map((a) => [a.id, a.packageId])),
      ).toEqual({
        [assistant]: row.id,
        [ownBot]: null,
      });
      const [channel] = await database
        .select({ packageId: channels.packageId })
        .from(channels)
        .where(eq(channels.id, packageChannel));
      expect(channel?.packageId).toBe(row.id);

      // And on every boot after: the same name, the same rows.
      expect((await deploymentNameOf(database, upgraded)).name).toBe(formerId);
      await synchronizeTenantPackage(database, upgraded);
      expect(await snapshot()).toEqual(before);

      await database
        .delete(composioConnections)
        .where(eq(composioConnections.userId, userId));
    },
  );

  catalogueTest(
    "a deployment that never had a former id is named by the package's id",
    async () => {
      const tenantId = `fresh-${randomUUID().slice(0, 8)}`;
      expect(
        (
          await deploymentNameOf(database, {
            tenantId,
            formerTenantIds: [`never-${randomUUID().slice(0, 8)}`],
          })
        ).name,
      ).toBe(tenantId);
    },
  );
});
