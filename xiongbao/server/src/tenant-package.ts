import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESSES, type Harness } from "@xiongbao/shared/harnesses";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { parse } from "yaml";
import { emptyPersona, type Persona } from "../../shared/persona";
import { englishName } from "./brand";
import { deploymentDigestOf } from "./channels/thread-identity";
import { DEPLOYMENT_ROUTES } from "./computer/deployment-routes";
import type { Database } from "./db/client";
import {
  agentProfiles,
  agents as agentTable,
  attachments as attachmentTable,
  channelAgents,
  channelMemberships,
  channels as channelTable,
  deploymentPackages,
  intelligenceChannelMappings,
  pluginGrants,
  skills as skillTable,
  skillTools,
  threads as threadTable,
  users,
} from "./db/schema";
import { SYSTEM_TENANT } from "./db/schema/tenant";
import { PORTRAIT_PRESETS, type PortraitPreset } from "./portraits/store";
import { runAsTenant } from "./tenant/context";
import { avatarAgentId, packageChannelId } from "./tenant/provisioning";
import {
  clearDanglingConnectorRefs,
  connectorConflicts,
  loadSkillAssetFiles,
  type PackageConnector,
  type PackageTeam,
  type PackageVault,
  parseConnectors,
  parseSkillAssetPaths,
  parseTeams,
  type SkillAssetFile,
  skillInstructions,
  synchronizePackageConnectors,
  synchronizeTeamGrants,
  teamChannels,
  teamLeadPrompts,
  validateTeamAgentRefs,
  writeSkillAssets,
} from "./tenant-package-capabilities";
import { resolveTenantPackageDirectory } from "./tenant-package-path";

const approvedThemeVariables = new Set([
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--border",
  "--input",
  "--ring",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--radius",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--sidebar-ring",
]);

export function validateThemeCss(rawCss: string) {
  /*
   * A comment is not something a theme defines, so it is taken out before anything below reads the
   * text as definitions.
   *
   * Every rule here is about what a theme may DEFINE — two blocks, approved variables, no imports
   * and no URLs — and a comment defines nothing. They were applied to the raw file anyway, so a
   * stylesheet carrying the line every hand-written stylesheet opens with, saying whose brand it is
   * and where the colours came from, was refused twice over. Above the blocks it survived the
   * removal of them and read as a second selector: "Tenant theme may only define :root and .dark
   * blocks". Inside one it was split on the semicolons around it and read as a variable name, so the
   * refusal quoted the comment back as the variable it was not. A tenant package is loaded at
   * start-up, so neither of those is a warning: the deployment does not come up, over a comment, and
   * says nothing about comments.
   *
   * Taking them out first is stricter than leaving them in, never weaker. A comment wedged into the
   * middle of the word `url` makes something a browser does not read as a URL token, and the test
   * below did not read it as one either; with the comment gone, both do, and it is refused. A
   * comment that is never closed does not match and is not removed, so it stays as the nonsense it
   * is and is still refused. What a comment cannot do here is hide anything: what is left once they
   * are gone is what a browser would act on.
   */
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, " ");

  if (/@import|url\s*\(/i.test(css)) {
    throw new Error("Tenant theme must not contain imports or URLs");
  }

  const blocks = [...css.matchAll(/(:root|\.dark)\s*\{([^{}]*)\}/g)];
  const remaining = css.replace(/(:root|\.dark)\s*\{[^{}]*\}/g, "").trim();
  if (!blocks.length || remaining) {
    throw new Error("Tenant theme may only define :root and .dark blocks");
  }

  for (const [, , body] of blocks) {
    for (const declaration of body.split(";")) {
      const trimmed = declaration.trim();
      if (!trimmed) {
        continue;
      }
      const separator = trimmed.indexOf(":");
      const variable = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();

      if (separator < 1 || !value || !approvedThemeVariables.has(variable)) {
        throw new Error(
          `Tenant theme variable ${variable || "(invalid)"} is not an approved theme variable`,
        );
      }
    }
  }
}

/**
 * One package file, as text or already parsed.
 *
 * Two shapes because there are two callers with different needs. `loadTenantPackage` reads a file,
 * parses it once and hands on the document, so the fields whose value belongs to the deployment can
 * be expanded where the structure is known (see {@link expandPackageDocument}) instead of by
 * rewriting the whole file's bytes. Tests, and anything assembling a package in memory, hand over
 * YAML text and let validation parse it — which is also why the type has to stay `string | object`
 * rather than narrowing to one.
 */
type PackageFile = string | Record<string, unknown>;

type PackageFiles = {
  brand: PackageFile;
  agents: PackageFile;
  channels: PackageFile;
  model: PackageFile;
  knowledge: PackageFile;
  /**
   * Optional, unlike the five above, because packages written before skills shipped do not have it
   * and must keep loading. Absent means a deployment with no skills of its own, which is what every
   * package had until now.
   */
  skills?: PackageFile;
  /**
   * Optional, like `skills.yaml`: `connectors.yaml`, the connectors the package declares. Absent is a
   * package that declares none, which is every package written before this contract shipped.
   */
  connectors?: PackageFile;
  /**
   * Optional, like `connectors.yaml`: `teams.yaml`, the expert teams the package declares. Absent is
   * a package that declares none.
   */
  teams?: PackageFile;
  /**
   * A coworker per file, from `agents/` beside `agents.yaml`, in the order they should be read.
   *
   * `agents.yaml` holds every coworker in one file, so adding one means editing a file somebody
   * else is also editing, and sending one means sending a fragment of it. A directory makes a
   * coworker a thing you can copy in, delete, or hand to somebody. Both are read, and a package
   * with only `agents.yaml` is unchanged.
   */
  agentFiles?: PackageAgentFile[];
  themeCss: string;
};

/** One file from `agents/`, kept with its name so a refusal can say which file it came from. */
export type PackageAgentFile = {
  filename: string;
  /** Text or a parsed document — see {@link PackageFile} for why both are accepted. */
  contents: PackageFile;
};

/**
 * A skill the package ships, and the tools it says it needs.
 *
 * WHY THE PACKAGE AND NOT A SCREEN. Selection narrows a Bot's tools to the ones the matching skills
 * declare, so with no skills there is nothing to match and the narrowing never switches on. Every
 * deployment starts with no skills, so left to a screen the feature is off on every clone until
 * somebody sits down and maps tools to skills by hand — in each deployment, again after each new
 * connector. That is curation work a product with a services team can absorb and a template cannot.
 *
 * So the declaration ships with the thing that declares it. A package skill names the tools it needs
 * the way it names its own instructions, and connecting the connector is the only step left.
 */
export type TenantSkill = {
  slug: string;
  title: string;
  summary: string;
  instructions: string;
  /**
   * `<serverId>/<toolName>` refs, and deliberately NOT checked against the tools this deployment has
   * seen.
   *
   * A package is written before anybody connects anything, so it names tools for connectors that may
   * not be added yet and may never be. An unknown ref has to sit there inert — the run-time
   * intersection drops it, which is why `skill_tools` carries no foreign key. Refusing to load the
   * package over one would mean a template could only ship skills for connectors it could guarantee,
   * which is none of them.
   */
  tools: string[];
  /**
   * How completely this skill ports: `full | degraded | blocked`（移植方案 R3 ——
   * 「manifest.runnable 必填 + UI 徽章」）。Absence is `full`, so a package written before the
   * grade shipped behaves exactly as it did; anything else refuses the whole package, because a
   * skill that lies about running is the one thing this grade exists to prevent.
   */
  runnable: "full" | "degraded" | "blocked";
  /**
   * Why the grade is not `full`, from the audit the package carries: `_porting.reason`（规则 id）
   * and `_porting.reason_ref`（给人读的一句话：规则理由 ← 最强命中引文）。Optional — a `full`
   * row carries neither, and a package written before this field shipped stays honest with a null:
   * the UI shows a badged-but-unexplained skill exactly as it saw before, and R18's reader-facing
   * promise attaches only to packages that ship the fields.
   */
  blockedReason?: string;
  blockedReasonRef?: string;
  /**
   * Files the skill ships beside its instructions (`assets:` in `skills.yaml`), as paths relative to
   * `skills/<slug>/` in the package. Optional, because every skill written before attachments shipped
   * declares none. Validated by {@link parseSkillAssetPaths}: a path that would escape the skill's own
   * directory refuses the whole package, with the slug in the sentence.
   */
  assets?: string[];
};

/**
 * The mark a grant this package made carries, in `plugin_grants.granted_by`.
 *
 * Every other value there is the id of the person who pressed the button, so this cannot collide
 * with one, and it is what lets a redeploy take back only what the package gave.
 */
const PACKAGE_GRANT = "tenant-package";

type TenantAgent = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  avatarSeed?: string;
  /** The preset face this coworker wears (`PORTRAIT_PRESETS`); unset means none. */
  portrait?: PortraitPreset;
  /** The persona this coworker is summoned with; unset means none. */
  persona?: Persona;
  /** Its department (`department:`, at most 32 characters), carried to a summoned copy; unset means none. */
  department?: string;
  type: "built_in" | "remote_ag_ui" | "remote_mastra" | "device_acp";
  configuration: Record<string, unknown>;
  /**
   * The package skills this coworker is given, by slug.
   *
   * SAFE TO SEED, unlike an MCP grant, and for a reason worth stating rather than assuming. A skill
   * is an instruction and confers nothing: what a Bot may call is its grants, and the run-time offer
   * is always the intersection of the two, so a skill naming a tool its Bot does not hold loads
   * nothing. Seeding an MCP grant would be the opposite, since those reach a person's own account.
   *
   * Without this a deployment boots with the skills its package ships attached to no Bot at all, and the
   * per-run narrowing that skills exist for is switched off until somebody opens the Skills page and
   * pairs them by hand. The pairing is the package's to state: it wrote both files.
   */
  skills: string[];
};

type TenantChannel = {
  id: string;
  name: string;
  description: string;
  permittedAgents: string[];
  /**
   * Whether each person's own 分身 (`avatar-<person>`, `tenant/provisioning.ts`) answers here too.
   *
   * Not an agent id in `permittedAgents`, because there is no one id to write: the 分身 is a
   * different, person-owned Bot in every workspace, and it is the only coworker that may run on that
   * person's paired machine (`devices/selection.ts` picks the Bot OWNER's device, and a catalogue Bot
   * has no owner). So it is resolved per person, where the per-person copy of the channel is written,
   * and a channel with no person to resolve it for -- the platform-partition copy -- has no 分身.
   * Present only when true, so a package that never says it reads exactly as it did before.
   */
  avatar?: true;
  allowedGroups: string[];
  /**
   * `team` when the row came from `teams.yaml` (`teamChannels`), absent for a plain
   * `channels.yaml` conversation. The sync writes the stamp onto the channel row so the 资源 page
   * can tell the two apart — `engineering` names three 员工 and is not a team.
   */
  kind?: "team";
};

export type TenantPackage = {
  tenantId: string;
  /**
   * Ids this package was published under before `tenantId` (`tenant.former_ids` in brand.yaml).
   *
   * A deployment set up under one of them holds its Bots and channels under that id, and a package
   * may not take over a Bot another package seeded (see the refusal in
   * {@link synchronizeTenantPackage}). So a package whose id changed would stop its own deployments booting.
   * Naming the old id here says those rows are this package's: the synchronise carries them over,
   * and {@link deploymentNameOf} keeps the deployment's name.
   */
  formerTenantIds: string[];
  productName: string;
  /** What a sentence calls the product once it is known (`tenant.short_name`). Optional; callers fall back to the product name. */
  shortName?: string;
  /** The product's name in English (`tenant.english_name`), drawn beside the Chinese one. Optional. */
  englishName?: string;
  /** The legal/copyright holder (`tenant.company_name`). Optional; callers fall back to the product name. */
  companyName?: string;
  /** Where people get help (`tenant.support_url`). Optional, and always an https address. */
  supportUrl?: string;
  stylesheet: string | null;
  agents: TenantAgent[];
  /** Remote agents explicitly disabled by a blank endpoint, not arbitrary removed YAML rows. */
  omittedAgentIds: string[];
  channels: TenantChannel[];
  /**
   * The package skills each person's own 分身 is given, by slug (`avatar:` in `agents.yaml`).
   *
   * The 分身 is not declared by the package -- provisioning makes it, one per person -- so these are
   * granted per person, in that person's scope, next to their copies of the channels. Optional only so
   * a package assembled in code without it reads as granting nothing.
   */
  avatarSkills?: string[];
  model: {
    provider: "openai" | "anthropic";
    credentialSecretRef: string;
    defaultModel: string;
  };
  /**
   * What `knowledge.yaml` says this deployment may connect to.
   *
   * Parsed and validated, and currently read by nothing. The connector that consumed it synced a
   * customer's Drive into a local index using a service account, so every person's answer came back
   * as the deployment rather than as themselves; it was removed rather than fixed. The file stays
   * part of the package contract because shipped packages carry it and validation should keep
   * refusing a malformed one, but a reader should not take the presence of this field as evidence
   * that anything acts on it.
   */
  knowledgeSources: {
    type: "google-drive" | "microsoft-onedrive";
    roots: string[];
  }[];
  /** What `skills.yaml` ships, or empty for a package that has none. */
  skills: TenantSkill[];
  /**
   * What `connectors.yaml` declares (4a-A1), or empty for a package that declares none. The sync
   * writes `mcp_servers` rows for these — never grants — and takes back only its own on a redeploy.
   */
  connectors?: PackageConnector[];
  /** What `teams.yaml` declares (4b-B1), or empty for a package that declares none. */
  teams?: PackageTeam[];
  /**
   * The files those skills ship, read off disk at load, keyed by slug (`assets:` in `skills.yaml`).
   *
   * Loaded here rather than re-read at sync so the checksum below covers the CONTENTS — an edited
   * attachment is a package change the deployment notices on the next boot, exactly like an edited
   * instruction. Absent on a package assembled in code with no attachments.
   */
  skillAssets?: Record<string, SkillAssetFile[]>;
  themeCss: string;
};

export type LoadedTenantPackage = TenantPackage & {
  sourcePath: string;
  checksum: string;
};

export type PackageStatusReader = {
  active: () => Promise<{
    tenantId: string;
    sourcePath: string;
    checksum: string;
    loadedAt: string;
  } | null>;
};

export type ApplicationConfiguration = {
  brand: {
    tenantId: string;
    productName: string;
    shortName?: string;
    englishName?: string;
    companyName?: string;
    supportUrl?: string;
  };
};

/**
 * What the browser is told about this deployment at build time.
 *
 * Brand only. Which identity providers are configured used to live here too, and could not: the
 * image is built once, without any deployment's environment, so a deployment that configured Entra
 * got a sign-in screen built on a machine that had never heard of it. That answer now comes from
 * `/api/capabilities` at runtime, where the process that knows can answer.
 */
export function createApplicationConfiguration(
  tenantPackage: TenantPackage,
): ApplicationConfiguration {
  return {
    brand: {
      tenantId: tenantPackage.tenantId,
      productName: tenantPackage.productName,
      ...(tenantPackage.shortName
        ? { shortName: tenantPackage.shortName }
        : {}),
      ...(tenantPackage.englishName
        ? { englishName: tenantPackage.englishName }
        : {}),
      ...(tenantPackage.companyName
        ? { companyName: tenantPackage.companyName }
        : {}),
      ...(tenantPackage.supportUrl
        ? { supportUrl: tenantPackage.supportUrl }
        : {}),
    },
  };
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * A string or nothing. Reasons are descriptive prose the reader sees verbatim; a package that
 * writes a number there is not answered by coercing it to text — the field simply counts as
 * absent, the same honesty a pre-R18 package gets.
 */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A list a package must supply, named in the error when it does not.
 *
 * Cast without checking, a missing `agents:` reaches `.map` on `undefined` and the reader gets a
 * TypeError naming neither the file nor the key. Editing YAML by hand is the first thing somebody
 * does here, so getting it wrong has to produce a sentence they can act on.
 */
function asList(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be a list`);
  }
  return value;
}

/** The longest a single persona part may be: the same bound the persona boxes enforce (agents/routes.ts). */
const PERSONA_PART_MAX_CHARACTERS = 2_000;

/**
 * An agent's `persona:` -- absent is fine; otherwise a mapping of `tone`, `principles` and `habits`
 * (each text, a missing one is empty), refused by agent id for anything else or a part over the
 * persona boxes' limit.
 */
function parseAgentPersona(
  value: unknown,
  agentId: string,
): Persona | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `agent "${agentId}": persona must be a mapping of tone, principles and habits`,
    );
  }
  const given = value as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (key !== "tone" && key !== "principles" && key !== "habits") {
      throw new Error(
        `agent "${agentId}": persona has an unknown part ${JSON.stringify(key)}; use tone, principles and habits`,
      );
    }
  }
  const persona = emptyPersona();
  for (const key of ["tone", "principles", "habits"] as const) {
    const entry = given[key];
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== "string") {
      throw new Error(`agent "${agentId}": persona.${key} must be text`);
    }
    const trimmed = entry.trim();
    if (trimmed.length > PERSONA_PART_MAX_CHARACTERS) {
      throw new Error(
        `agent "${agentId}": persona.${key} must be ${PERSONA_PART_MAX_CHARACTERS} characters or fewer`,
      );
    }
    persona[key] = trimmed;
  }
  return persona;
}

/** An agent's `portrait:` -- absent is fine, anything but a preset key is refused by agent id. */
function parsePortrait(
  value: unknown,
  agentId: string,
): PortraitPreset | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !(PORTRAIT_PRESETS as readonly string[]).includes(value)
  ) {
    throw new Error(
      `agent "${agentId}": portrait must be one of the preset portraits, got ${JSON.stringify(value)}`,
    );
  }
  return value as PortraitPreset;
}

/** The longest department a coworker may carry: the same bound the profile column enforces. */
const DEPARTMENT_MAX_CHARACTERS = 32;

/**
 * An agent's `department:` -- absent (or null) is fine; otherwise text of at most 32 characters,
 * refused by agent id for anything else. Blank reads as none.
 */
function parseDepartment(value: unknown, agentId: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(
      `agent "${agentId}": department must be text, got ${JSON.stringify(value)}`,
    );
  }
  const trimmed = value.trim();
  if ([...trimmed].length > DEPARTMENT_MAX_CHARACTERS) {
    throw new Error(
      `agent "${agentId}": department must be ${DEPARTMENT_MAX_CHARACTERS} characters or fewer`,
    );
  }
  return trimmed || undefined;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

// A support link is rendered as a clickable href, so anything but https (javascript:, http:) is refused.
function httpsUrl(value: unknown, name: string): string {
  const text = requiredString(value, name);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`${name} must be an https URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${name} must be an https URL`);
  }
  // The trimmed href, so surrounding whitespace never reaches a rendered link.
  return text.trim();
}

function agentTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim().length > 120) {
    throw new Error("agent.title must be text of 120 characters or fewer");
  }
  return value.trim();
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be an array of strings`);
  }
  return value;
}

function yaml(value: PackageFile, filename: string): Record<string, unknown> {
  try {
    return asRecord(typeof value === "string" ? parse(value) : value, filename);
  } catch (error) {
    throw new Error(
      `${filename} is invalid: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}

/** Whether an optional file was supplied at all, in either of its two shapes. */
function hasDocument(value: PackageFile | undefined): value is PackageFile {
  if (value === undefined) return false;
  return typeof value === "string" ? value.trim().length > 0 : true;
}

/**
 * `${NAME}` in one field, resolved from the environment.
 *
 * A package describes a deployment's Bots, and the addresses of the services behind them belong to
 * the environment rather than to the package: the same package has to be usable against a local
 * stack, a staging one and production. An unset name is an error rather than an empty string.
 *
 * This is the leaf. It is applied to the fields named in {@link expandPackageDocument}, never to a
 * package file's bytes — see the note there for why the difference matters.
 */
export function expandEnvironment(
  value: string,
  filename: string,
  environment: Record<string, string | undefined> = process.env,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_, name: string, fallback: string | undefined) => {
      const resolved = environment[name];
      if (resolved !== undefined && resolved !== "") return resolved;
      if (fallback !== undefined) return fallback;
      throw new Error(
        `${filename} refers to \${${name}}, which is not set in this environment.`,
      );
    },
  );
}

/**
 * The only fields a package file may take from the environment.
 *
 * WHAT BELONGS HERE: values that are facts about the machine the package runs on — the address of
 * the service behind a Bot, which agent on that server, whether it is a Mastra one. A package that
 * hard-codes these can only be deployed where they were written.
 *
 * WHAT DOES NOT: anything a person reads or a model is asked to follow. `instructions`,
 * `system_prompt`, `role_description`, brand copy and knowledge roots stay exactly as the file wrote
 * them. The two are not the same kind of text and cannot share one namespace, because `${...}` is
 * *also* how JavaScript and shell write a template: a skill explaining a script is not a template
 * waiting to be filled in.
 *
 * The scope used to be the whole file. That silently rewrote two shipped skill bodies —
 * `"$P/${lbl:-}_raw.txt"` became `"$P/_raw.txt"` (so the two runs in that example overwrite each
 * other) and a documented default of `20` became whichever value the reader's machine had set. See
 * `docs/expand-environment-scope.md`.
 */
const EXPANDABLE_AGENT_FIELDS = [
  "type",
  "name",
  "title",
  "endpoint",
  "remote_agent_id",
] as const;

/**
 * A connector's address, and the hostname restated from it.
 *
 * Both, because validation refuses a `host` that is not exactly the URL's hostname: expanding one
 * and not the other would ship a connector that cannot load.
 */
const EXPANDABLE_CONNECTOR_FIELDS = ["url", "host"] as const;

function expandFields(
  record: Record<string, unknown>,
  fields: readonly string[],
  filename: string,
  environment: Record<string, string | undefined>,
): void {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string") {
      record[field] = expandEnvironment(value, filename, environment);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether this file declares coworkers, in `agents.yaml` or beside it. */
function isAgentDocument(filename: string): boolean {
  return filename === "agents.yaml" || filename.startsWith("agents/");
}

/**
 * Expands the deployment-owned fields of one already-parsed package document, in place.
 *
 * WHY PARSE FIRST. A regex over the file's text cannot tell a deployment address from a line of
 * sample code, and every skill that teaches JavaScript or shell contains the latter. Parsing first
 * means the file's structure decides what a field *is*, so the answer is a property of the package
 * rather than of how closely a body happens to resemble a template. It also makes the guarantee
 * checkable: a body loads byte for byte as the file wrote it.
 *
 * Files that declare no deployment-owned field are returned untouched — `skills.yaml`,
 * `channels.yaml`, `model.yaml`, `knowledge.yaml` and `teams.yaml` today. Their text is what it is.
 */
export function expandPackageDocument(
  document: Record<string, unknown>,
  filename: string,
  environment: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  if (isAgentDocument(filename)) {
    // Two shapes are legal, and both are read (`collectAgents`): a list under `agents:`, or the one
    // coworker at the top level of a file dropped into `agents/`.
    if (Array.isArray(document.agents)) {
      for (const entry of document.agents) {
        // A malformed entry is `parseAgents`' refusal to make, with its own wording and its own file
        // name in it. Expanding it here would answer "not an object" first and blame this function.
        if (isRecord(entry)) {
          expandFields(entry, EXPANDABLE_AGENT_FIELDS, filename, environment);
        }
      }
      return document;
    }
    if (document.agents === undefined) {
      expandFields(document, EXPANDABLE_AGENT_FIELDS, filename, environment);
    }
    return document;
  }
  if (filename === "connectors.yaml" && Array.isArray(document.connectors)) {
    for (const entry of document.connectors) {
      if (isRecord(entry)) {
        expandFields(entry, EXPANDABLE_CONNECTOR_FIELDS, filename, environment);
      }
    }
    return document;
  }
  if (filename === "brand.yaml" && isRecord(document.tenant)) {
    // The one brand field that is a deployment fact rather than brand copy: where people are sent
    // for help. A deployment that has its own support desk states the address here, and every other
    // word in this file is the product's, not the machine's.
    expandFields(document.tenant, ["support_url"], filename, environment);
    return document;
  }
  return document;
}

/**
 * The coworkers one YAML document declares, in the order it declares them.
 *
 * `source` names the file in any refusal, because a package can now declare coworkers in more than
 * one place and "agent.id is required" is no use when there are eleven files it could be in.
 *
 * A remote coworker whose endpoint interpolates to nothing is dropped rather than refused, and its
 * id is collected so a channel naming it is dropped too. That is what lets a package carry a row
 * for a Bot somebody has not picked yet.
 */
function parseAgents(
  values: unknown[],
  source: string,
  omittedAgentIds: Set<string>,
): TenantAgent[] {
  return values.flatMap((value) => {
    const agent = asRecord(value, "agent");
    const type: TenantAgent["type"] | undefined =
      agent.type === "built-in"
        ? "built_in"
        : agent.type === "remote-ag-ui"
          ? "remote_ag_ui"
          : // A Mastra server, dialled through `@ag-ui/mastra` rather than an AG-UI route of its
            // own. Seedable like the others: it is an address, and the same one this deployment
            // would have been given by hand.
            agent.type === "remote-mastra"
            ? "remote_mastra"
            : undefined;
    if (!type) {
      throw new Error(
        `${source}: agent.type must be built-in, remote-ag-ui or remote-mastra`,
      );
    }
    const id = requiredString(agent.id, "agent.id");
    /*
     * A Bot may not be named after a deployment route.
     *
     * The computer router's bot-access guard steps aside for those names, and a request cannot
     * tell a Bot called `policy` from `/policy` itself, so such a Bot would be served to anybody
     * who can sign in without the guard ever being asked. A package id is the only way a Bot gets
     * a chosen id, everything created through the API being `agent_<uuid>`, so refusing it here
     * closes it rather than moving it.
     */
    if (DEPLOYMENT_ROUTES.has(id)) {
      throw new Error(
        `${source}: agent.id "${id}" is reserved for a deployment route and cannot name a Bot`,
      );
    }
    if (type === "remote_ag_ui" || type === "remote_mastra") {
      const endpoint =
        typeof agent.endpoint === "string" ? agent.endpoint.trim() : "";
      if (!endpoint) {
        omittedAgentIds.add(id);
        return [];
      }
    }
    return [
      {
        id,
        name: requiredString(agent.name, "agent.name"),
        title: agentTitle(agent.title),
        roleDescription: requiredString(
          agent.role_description,
          "agent.role_description",
        ),
        avatarSeed:
          agent.avatar_seed === undefined
            ? undefined
            : requiredString(agent.avatar_seed, "agent.avatar_seed"),
        portrait: parsePortrait(agent.portrait, id),
        persona: parseAgentPersona(agent.persona, id),
        department: parseDepartment(agent.department, id),
        type,
        configuration:
          type === "built_in"
            ? {
                systemPrompt: requiredString(
                  agent.system_prompt,
                  "agent.system_prompt",
                ),
              }
            : {
                endpoint: requiredString(agent.endpoint, "agent.endpoint"),
                /*
                 * Which agent on that server, when the server is a roster.
                 *
                 * Optional, and only meaningful for Mastra: a package naming one gets that one,
                 * and a package naming none gets the only agent there or a refusal. Carried here
                 * so a seeded Mastra Bot is as specific as one added by hand. See
                 * `pickFromRoster`.
                 */
                ...(type === "remote_mastra" &&
                typeof agent.remote_agent_id === "string" &&
                agent.remote_agent_id.trim().length > 0
                  ? { remoteAgentId: agent.remote_agent_id.trim() }
                  : {}),
              },
        skills:
          agent.skills === undefined || agent.skills === null
            ? []
            : stringArray(agent.skills, "agent.skills"),
      },
    ];
  });
}

/**
 * Every coworker the package declares: `agents.yaml` first, then one file at a time from `agents/`.
 *
 * A file under `agents/` may hold a list under `agents:`, the way `agents.yaml` does, or the one
 * coworker on its own. The second is the point of the directory — a coworker somebody sends you is
 * a file you drop in, not a fragment to paste into the middle of a file you already have.
 *
 * Two declarations of the same id are refused, and the refusal names both files. Preferring one
 * would make which coworker a deployment runs depend on the order a directory happened to be read
 * in, and a clone that copied a file in twice under different names would never find out.
 */
function collectAgents(
  agentsYaml: Record<string, unknown>,
  agentFiles: PackageAgentFile[],
  omittedAgentIds: Set<string>,
): TenantAgent[] {
  const agents = parseAgents(
    asList(agentsYaml.agents, "agents.yaml agents"),
    "agents.yaml",
    omittedAgentIds,
  );
  // The same refusal within `agents.yaml` as across files. Sync upserts one row per entry, so a
  // repeated id there was not refused but silently became whichever entry came last.
  const declaredIn = new Map<string, string>();
  for (const agent of agents) {
    if (declaredIn.has(agent.id)) {
      throw new Error(`agent "${agent.id}" is declared twice in agents.yaml`);
    }
    declaredIn.set(agent.id, "agents.yaml");
  }
  for (const file of agentFiles) {
    const source = `agents/${file.filename}`;
    const document = yaml(file.contents, source);
    const values =
      document.agents === undefined
        ? [document]
        : asList(document.agents, `${source} agents`);
    for (const agent of parseAgents(values, source, omittedAgentIds)) {
      const existing = declaredIn.get(agent.id);
      if (existing) {
        throw new Error(
          `agent "${agent.id}" is declared in both ${existing} and ${source}`,
        );
      }
      declaredIn.set(agent.id, source);
      agents.push(agent);
    }
  }
  return agents;
}

/**
 * `avatar:` in `agents.yaml`: what the package gives each person's own 分身.
 *
 * Only skills, and only this package's own, under the same refusals an agent's list gets: a slug the
 * package does not ship is a typo that would otherwise attach nothing, and a repeat would collide in
 * the grant INSERT. Nothing else about the 分身 is the package's to say -- its name, prompt and owner
 * are provisioning's, and it is the person's coworker, not the brand's.
 */
function parseAvatarSkills(value: unknown, skillSlugs: Set<string>): string[] {
  if (value === undefined || value === null) return [];
  const avatar = asRecord(value, "agents.yaml avatar");
  if (avatar.skills === undefined || avatar.skills === null) return [];
  const slugs = stringArray(avatar.skills, "avatar.skills");
  const named = new Set<string>();
  for (const slug of slugs) {
    if (named.has(slug)) {
      throw new Error(`avatar names skill "${slug}" twice`);
    }
    named.add(slug);
    if (!skillSlugs.has(slug)) {
      throw new Error(
        `avatar names skill "${slug}", which this package does not ship`,
      );
    }
  }
  return slugs;
}

export function validateTenantPackage(files: PackageFiles): TenantPackage {
  if (files.themeCss.trim()) {
    validateThemeCss(files.themeCss);
  }
  const brand = yaml(files.brand, "brand.yaml");
  const agentsYaml = yaml(files.agents, "agents.yaml");
  const channelsYaml = yaml(files.channels, "channels.yaml");
  const modelYaml = yaml(files.model, "model.yaml");
  const knowledgeYaml = yaml(files.knowledge, "knowledge.yaml");
  // Absent is a package with no skills, not a malformed one. A file that is present and wrong is
  // still refused, the way every other file here is.
  const skillsYaml = hasDocument(files.skills)
    ? yaml(files.skills, "skills.yaml")
    : {};
  // Absent is a package with no connectors of its own, not a malformed one (same rule as skills).
  const connectorsYaml = hasDocument(files.connectors)
    ? yaml(files.connectors, "connectors.yaml")
    : {};
  const teamsYaml = hasDocument(files.teams)
    ? yaml(files.teams, "teams.yaml")
    : {};
  const packageTeams = parseTeams(teamsYaml);
  const tenant = asRecord(brand.tenant, "brand.tenant");
  const skin =
    brand.skin === undefined ? undefined : asRecord(brand.skin, "brand.skin");
  const omittedAgentIds = new Set<string>();
  const agents = collectAgents(
    agentsYaml,
    files.agentFiles ?? [],
    omittedAgentIds,
  );
  const agentIds = new Set(agents.map((agent) => agent.id));
  /*
   * An id left blank in one place and declared properly in another is declared, not omitted.
   * Otherwise it was seeded and then filtered out of every channel that names it, and disabled and
   * re-enabled on each sync. A real declaration wins whichever file it is in, so the answer does not
   * depend on the order a directory is read in.
   */
  for (const id of agentIds) omittedAgentIds.delete(id);
  const packageSkills = parseTenantSkills(skillsYaml.skills);
  const skillSlugs = new Set(packageSkills.map((skill) => skill.slug));
  for (const agent of agents) {
    // Sync writes one grant row per entry in a single INSERT ... ON CONFLICT, which Postgres refuses
    // when two of its rows collide, so a repeated slug stopped the server at boot with a SQL error.
    const named = new Set<string>();
    for (const slug of agent.skills) {
      if (named.has(slug)) {
        throw new Error(`agent "${agent.id}" names skill "${slug}" twice`);
      }
      named.add(slug);
      /*
       * Checked against this package's own skills and nothing else, and refused rather than dropped.
       *
       * The two files ship together, so a slug matching none of them is a typo, and a typo that
       * silently attaches no skill is the kind nobody finds: the Bot simply never narrows and the
       * deployment looks like it is working. Deliberately not checked against skills already in the
       * deployment, because those include any a person wrote, and a package must not be able to
       * hand its Bots somebody else's instructions by naming their slug.
       */
      if (!skillSlugs.has(slug)) {
        throw new Error(
          `agent "${agent.id}" names skill "${slug}", which this package does not ship`,
        );
      }
    }
  }
  const avatarSkills = parseAvatarSkills(agentsYaml.avatar, skillSlugs);
  const channelIds = new Set<string>();
  const channels = asList(channelsYaml.channels, "channels.yaml channels").map(
    (value) => {
      const channel = asRecord(value, "channel");
      const id = requiredString(channel.id, "channel.id");
      // Sync upserts one channel per entry, so a repeated id silently became the last one.
      if (channelIds.has(id)) {
        throw new Error(`channel "${id}" is declared twice in channels.yaml`);
      }
      channelIds.add(id);
      const permittedAgents = stringArray(
        channel.permitted_agents,
        "channel.permitted_agents",
      ).filter((agentId) => !omittedAgentIds.has(agentId));
      // Each becomes a (channel, agent) row under a primary key, so a repeat stopped the server at
      // boot with a duplicate-key error instead of a sentence naming the channel.
      if (new Set(permittedAgents).size !== permittedAgents.length) {
        throw new Error(`channel "${id}" lists the same agent twice`);
      }
      for (const agentId of permittedAgents) {
        if (!agentIds.has(agentId)) {
          throw new Error(`channel references unknown agent "${agentId}"`);
        }
      }
      if (
        channel.avatar !== undefined &&
        channel.avatar !== null &&
        typeof channel.avatar !== "boolean"
      ) {
        throw new Error(
          `channel "${id}": channel.avatar must be true or false`,
        );
      }
      return {
        id,
        name: requiredString(channel.name, "channel.name"),
        description: requiredString(channel.description, "channel.description"),
        permittedAgents,
        ...(channel.avatar === true ? { avatar: true as const } : {}),
        allowedGroups: stringArray(
          channel.allowed_groups,
          "channel.allowed_groups",
        ),
      };
    },
  );
  /*
   * A team that also answers to a channels.yaml id is two declarations of one channel, and which one
   * a deployment would get would depend on which file the sync happened to read last — refused, the
   * way a repeated id inside either file is.
   */
  for (const team of packageTeams) {
    if (channelIds.has(team.id)) {
      throw new Error(
        `team "${team.id}" is declared in both teams.yaml and channels.yaml`,
      );
    }
  }
  validateTeamAgentRefs(packageTeams, agentIds);

  const model = asRecord(modelYaml.model, "model");
  if (model.provider !== "openai" && model.provider !== "anthropic") {
    throw new Error("model.provider must be openai or anthropic");
  }
  const sources = asList(knowledgeYaml.sources, "knowledge.yaml sources").map(
    (value) => {
      const source = asRecord(value, "knowledge source");
      if (
        source.type !== "google-drive" &&
        source.type !== "microsoft-onedrive"
      ) {
        throw new Error("knowledge source type is not supported");
      }
      return {
        type: source.type,
        roots: stringArray(source.roots, "source.roots"),
      } as { type: "google-drive" | "microsoft-onedrive"; roots: string[] };
    },
  );

  const tenantId = requiredString(tenant.id, "tenant.id");
  const formerTenantIds =
    tenant.former_ids === undefined
      ? []
      : stringArray(tenant.former_ids, "tenant.former_ids");
  for (const formerId of formerTenantIds) {
    requiredString(formerId, "tenant.former_ids[]");
    if (formerId === tenantId) {
      throw new Error(
        `tenant.former_ids names "${formerId}", which is this package's own tenant.id`,
      );
    }
  }

  return {
    tenantId,
    formerTenantIds,
    productName: requiredString(tenant.product_name, "tenant.product_name"),
    ...(tenant.short_name === undefined
      ? {}
      : { shortName: requiredString(tenant.short_name, "tenant.short_name") }),
    ...(tenant.english_name === undefined
      ? {}
      : {
          englishName: requiredString(
            tenant.english_name,
            "tenant.english_name",
          ),
        }),
    ...(tenant.company_name === undefined
      ? {}
      : {
          companyName: requiredString(
            tenant.company_name,
            "tenant.company_name",
          ),
        }),
    ...(tenant.support_url === undefined
      ? {}
      : { supportUrl: httpsUrl(tenant.support_url, "tenant.support_url") }),
    stylesheet: skin
      ? requiredString(skin.stylesheet, "skin.stylesheet")
      : null,
    // The leads' prompts carry their teams, so a seeded lead already knows who it leads.
    agents: teamLeadPrompts(agents, packageTeams),
    omittedAgentIds: [...omittedAgentIds],
    // A team IS a channel plus two grants (see teamChannels): it rides the ordinary channel paths.
    channels: [...channels, ...teamChannels(packageTeams)],
    teams: packageTeams,
    avatarSkills,
    model: {
      provider: model.provider,
      credentialSecretRef: requiredString(
        model.credential_secret_ref,
        "model.credential_secret_ref",
      ),
      defaultModel: requiredString(model.default_model, "model.default_model"),
    },
    knowledgeSources: sources,
    skills: packageSkills,
    connectors: parseConnectors(connectorsYaml),
    themeCss: files.themeCss,
  };
}

/**
 * The skills a package ships, as rows a deployment can be seeded with.
 *
 * A slug is what a person types after `/`, so the shape the API enforces is enforced here too: a
 * package shipping `Find A Document` would create a command nobody can type.
 */
function parseTenantSkills(value: unknown): TenantSkill[] {
  if (value === undefined || value === null) return [];
  // Sync upserts one skill per entry, so a repeated slug silently became the last one.
  const slugs = new Set<string>();
  return asList(value, "skills.yaml skills").map((entry) => {
    const skill = asRecord(entry, "skill");
    const slug = requiredString(skill.slug, "skill.slug");
    if (slugs.has(slug)) {
      throw new Error(`skill "${slug}" is declared twice in skills.yaml`);
    }
    slugs.add(slug);
    // The same pattern as the skills route, the store and the app's form. Looser, it seeded slugs
    // such as `a`, `a-` or sixty characters that none of those would accept or let anybody edit.
    if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(slug)) {
      throw new Error(
        `skill.slug "${slug}" must be lowercase letters, digits and hyphens, 2 to 40 characters, starting and ending with a letter or digit`,
      );
    }
    const tools =
      skill.tools === undefined || skill.tools === null
        ? []
        : stringArray(skill.tools, "skill.tools").map((ref) => {
            /*
             * `<serverId>/<toolName>` is the one shape a grant and a declaration share, so a ref in
             * any other shape can never match a grant and would sit in the table doing nothing.
             * Refused here rather than left to be discovered as a skill that quietly loads no tools.
             */
            if (!/^[^/\s]+\/[^/\s]+$/.test(ref)) {
              throw new Error(
                `skill.tools entry "${ref}" must be in the form serverId/toolName`,
              );
            }
            return ref;
          });
    /*
     * The grade, from the audit the package carries. The assembler writes it under `_porting`
     * (mirroring the manifest row, §6.4), so reading only a top-level `runnable` silently upgraded
     * every audited-blocked skill of a ported package to `full` — the one mistake R3 exists to
     * catch, invisible to fixtures that declare the field top-level and real only in the whole
     * chain the port-l0 test walks. An explicit top-level `runnable` still wins: it is an author's
     * word about THIS package, where `_porting` is the pipeline's.
     */
    const porting =
      skill._porting === undefined || skill._porting === null
        ? undefined
        : asRecord(skill._porting, "skill._porting");
    const declared = skill.runnable ?? porting?.runnable;
    let runnable: string;
    if (declared === undefined || declared === null) {
      runnable = "full";
    } else {
      runnable = requiredString(declared, "skill.runnable");
      if (
        runnable !== "full" &&
        runnable !== "degraded" &&
        runnable !== "blocked"
      ) {
        throw new Error(
          `skill.runnable must be one of full, degraded, blocked; got "${runnable}"`,
        );
      }
    }
    return {
      slug,
      title: requiredString(skill.title, "skill.title"),
      summary: requiredString(skill.summary, "skill.summary"),
      instructions: requiredString(skill.instructions, "skill.instructions"),
      tools,
      runnable: runnable as TenantSkill["runnable"],
      ...(runnable === "full"
        ? {}
        : {
            blockedReason: optionalString(
              skill.blockedReason ?? porting?.reason,
            ),
            blockedReasonRef: optionalString(
              skill.blockedReasonRef ?? porting?.reason_ref,
            ),
          }),
      assets: parseSkillAssetPaths(skill.assets, slug),
    };
  });
}

/**
 * The coworker files beside `agents.yaml`, read in a fixed order.
 *
 * No directory is a package that keeps every coworker in one file, which is every package written
 * before this and stays supported. `.yaml` and `.yml` only, so a README or an editor's leftovers
 * sitting in there is not something the deployment tries to parse.
 *
 * Sorted by filename rather than taken in the order the filesystem answers, because the order
 * decides which file a duplicate id is blamed on, and a refusal that names a different file on
 * another machine is not one anybody can act on.
 *
 * `${NAME}` is expanded in these files exactly as it is in `agents.yaml`, and in the same fields: a
 * coworker dropped in here is a coworker like any other, so it gets the deployment's address and
 * keeps its own prose.
 *
 * The file's text comes back alongside the document because the checksum covers the bytes a person
 * wrote, not the result of reading them: an environment variable changing must not look like a
 * package change, and a comment edited must.
 */
async function readAgentFiles(
  sourcePath: string,
): Promise<(PackageAgentFile & { text: string })[]> {
  const directory = join(sourcePath, "agents");
  const entries = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
      throw error;
    },
  );
  const filenames = entries
    .filter((entry) => entry.endsWith(".yaml") || entry.endsWith(".yml"))
    .sort();
  return await Promise.all(
    filenames.map(async (filename) => {
      const source = `agents/${filename}`;
      const text = await readFile(join(directory, filename), "utf8");
      return {
        filename,
        text,
        contents: expandPackageDocument(yaml(text, source), source),
      };
    }),
  );
}

/** One required package file, in both shapes: the text the checksum covers and the document validation reads. */
type ReadPackageFile = {
  text: string;
  document: Record<string, unknown>;
};

export async function loadTenantPackage(
  requestedPath: string,
): Promise<LoadedTenantPackage> {
  const sourcePath = resolveTenantPackageDirectory(requestedPath);
  const filenames = [
    "brand.yaml",
    "agents.yaml",
    "channels.yaml",
    "model.yaml",
    "knowledge.yaml",
  ] as const;
  const contents = await Promise.all(
    filenames.map(async (filename): Promise<ReadPackageFile> => {
      const text = await readFile(join(sourcePath, filename), "utf8");
      return {
        text,
        document: expandPackageDocument(yaml(text, filename), filename),
      };
    }),
  );
  const [brand, agents, channels, model, knowledge] = contents;
  const themeCss = await readFile(join(sourcePath, "theme.css"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  /*
   * Optional, like `theme.css` and unlike the five required files.
   *
   * Every package written before skills shipped has no `skills.yaml`, and those packages have to go
   * on loading. Missing is a deployment with no skills of its own; present and malformed is still
   * refused.
   *
   * These three declare no deployment-owned field today, so `expandPackageDocument` hands them back
   * untouched — a skill body is prose about tools, and `${...}` in one is usually a shell or
   * JavaScript template the skill is teaching. See `docs/expand-environment-scope.md`.
   */
  const optional = async (
    filename: string,
  ): Promise<ReadPackageFile | undefined> => {
    const text = await readFile(join(sourcePath, filename), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (text === undefined) return undefined;
    return {
      text,
      document: expandPackageDocument(yaml(text, filename), filename),
    };
  };
  const skills = await optional("skills.yaml");
  const connectors = await optional("connectors.yaml");
  const teams = await optional("teams.yaml");
  const agentFiles = await readAgentFiles(sourcePath);
  const tenantPackage = validateTenantPackage({
    brand: brand.document,
    agents: agents.document,
    channels: channels.document,
    model: model.document,
    knowledge: knowledge.document,
    skills: skills?.document,
    connectors: connectors?.document,
    teams: teams?.document,
    agentFiles,
    themeCss,
  });
  // The files the skills ship, after validation (which has already refused a path that would escape
  // its skill), so the contents are in the package and in its checksum.
  const skillAssets = await loadSkillAssetFiles(
    sourcePath,
    tenantPackage.skills,
  );

  return {
    ...tenantPackage,
    skillAssets,
    sourcePath,
    // `skills` is in the checksum, so editing it is a package change like any other and the
    // deployment notices on the next boot rather than reporting itself unchanged.
    // `agents/` is in the checksum for the reason `skills` is: a coworker added, edited or removed
    // there is a package change, and a deployment that did not notice would go on running the
    // roster it booted with while the repository said otherwise.
    // Skill attachments are in it for the same reason, by CONTENT: an attachment edited in place is
    // a package change even though `skills.yaml` did not move.
    // The checksum covers the files as written, not as read: an environment variable changing is
    // not a package change, and a comment edited is one.
    checksum: createHash("sha256")
      .update(
        [
          brand.text,
          agents.text,
          channels.text,
          model.text,
          knowledge.text,
          skills?.text ?? "",
          connectors?.text ?? "",
          teams?.text ?? "",
          ...agentFiles.map((file) => `${file.filename}\n${file.text}`),
          ...Object.entries(skillAssets).flatMap(([slug, files]) =>
            files.map((file) => `${slug}/${file.path}\n${file.content}`),
          ),
        ].join("\n"),
      )
      .digest("hex"),
  };
}

const PERSONAL_PACKAGE_PATH = fileURLToPath(
  new URL("../../examples/personal", import.meta.url),
);
const PERSONAL_ASSISTANT = "personal-assistant";
const PICKED_HARNESS = "picked-harness";

/**
 * Every `system_prompt` an earlier XiongBao shipped for the Personal Assistant, newest first, as YAML
 * folds it. A personal starter still holding one of these exactly moves to the package's current
 * text; see `synchronizeTenantPackage`.
 */
const EARLIER_STARTER_INSTRUCTIONS: readonly string[] = [
  "You are a personal assistant for one person. Help with their email, calendar, research, planning and everyday errands. Be clear and brief, and ask when something is ambiguous rather than guessing. Before you send, buy, delete or post anything, say exactly what you are about to do. Never type a password yourself: ask the person to sign in, and wait for them.",
];

/**
 * Names the catalogue gave a framework before its current one. A Bot an earlier version seeded under
 * one of these is still named after its framework, so it follows a change of harness like one under
 * the current name.
 */
const EARLIER_HARNESS_NAMES: Readonly<Record<string, readonly string[]>> = {
  langgraph: ["LangGraph", "LangChain (LangGraph)"],
};

function catalogueNamesOf(harness: Harness): string[] {
  return [harness.name, ...(EARLIER_HARNESS_NAMES[harness.id] ?? [])];
}

/**
 * "Powered by <framework>" for any framework the installer can run, longest name first so that
 * an earlier "LangChain (LangGraph)" is read whole rather than as "LangChain" followed by text.
 */
const POWERED_BY = new RegExp(
  `Powered by (?:${HARNESSES.filter(({ image }) => image !== null)
    .flatMap(catalogueNamesOf)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")})(?![\\w])`,
);

/**
 * A subtitle with its "Powered by" part following the harness the installer runs now.
 *
 * Only that part changes, so a subtitle the person wrote around it keeps their words. When what runs
 * the Bot now is not a framework the installer knows by name, the claim is dropped rather than kept
 * untrue, unless it is all the subtitle says.
 */
function attributionFollowing(title: string, harness: Harness | undefined) {
  if (!POWERED_BY.test(title)) return title;
  if (harness) return title.replace(POWERED_BY, `Powered by ${harness.name}`);
  const rest = title
    .replace(new RegExp(`\\s*${POWERED_BY.source}\\.?`), "")
    .trim();
  return rest || title;
}

/**
 * A Bot's stored configuration as an object. Earlier desktops stored some as a JSON string, which
 * the queries above read the same way.
 */
function storedConfiguration(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function personalStarterSeed(
  tenantPackage: LoadedTenantPackage,
  fresh: boolean,
) {
  const fallback = tenantPackage.agents.find(
    ({ id }) => id === PERSONAL_ASSISTANT,
  );
  const picked = tenantPackage.agents.find(({ id }) => id === PICKED_HARNESS);
  const agents = tenantPackage.agents.filter(
    ({ id }) => id !== PERSONAL_ASSISTANT && id !== PICKED_HARNESS,
  );
  if (fresh && fallback) {
    const harness =
      picked &&
      HARNESSES.find(
        ({ name, image }) => image !== null && name === picked.name,
      );
    // Starter copy is ordinary editable profile text, written only on the first seed.
    // A Bot that runs here is powered by XiongBao itself, as examples/personal/agents.yaml says.
    const harnessName = picked
      ? harness
        ? harness.name
        : null
      : englishName();
    const title = harnessName
      ? `Everyday life. Powered by ${harnessName}.`
      : "Everyday life.";
    /*
     * What it does is the package's `role_description`, the sentence written for the person, and
     * what a conversation's header shows. Its instructions are the package's `system_prompt`,
     * written for the model, and they stay where the Bot reads them: the prompt a Bot that runs here
     * runs on, or the instructions a harness is sent in its standing role.
     */
    agents.unshift(
      picked
        ? {
            ...fallback,
            title,
            id: picked.id,
            type: picked.type,
            configuration: {
              ...picked.configuration,
              standingInstructions: String(fallback.configuration.systemPrompt),
              personalStarter: true,
            },
          }
        : {
            ...fallback,
            title,
            configuration: { ...fallback.configuration, personalStarter: true },
          },
    );
  }
  const channels = tenantPackage.channels.flatMap((channel) => {
    if (channel.id === PERSONAL_ASSISTANT && !fresh) return [];
    if (!fresh || !picked || !fallback) return [channel];
    return [
      {
        ...channel,
        permittedAgents: [
          ...new Set(
            channel.permittedAgents.map((id) =>
              id === PERSONAL_ASSISTANT ? PICKED_HARNESS : id,
            ),
          ),
        ],
      },
    ];
  });
  return { agents, channels, picked };
}

/*
 * A package agent may not take a row somebody created — the same 4a-A1 rule as the connectors. A
 * user-created Bot or a person's own profile on a package coworker is stamped with its owner's
 * tenant, which the sync's `system` frame can neither see nor answer: the upserts below would hit
 * that invisible conflict row and die as a bare 42501 from row-level security before the `!row`
 * fallbacks could refuse. So who holds each declared id is asked once, in the platform frame —
 * the only frame that sees every stamped row — and the sync refuses before anything is written,
 * with the same sentence those fallbacks carry. The constraints and the `setWhere` guards below
 * stay as the backstop behind this read; nothing here writes or returns another frame's rows.
 *
 * Runs OUTSIDE the sync's transaction; its one caller wraps it in `runAsTenant("platform")`. Outside
 * is where the connector precheck already sits, and for one reason of this suite's own making it is
 * the only place that works: the transaction pins a pooled connection, and a platform-frame read
 * needs a second one (`withTenant` reserves it), so asked INSIDE the transaction two concurrent
 * initializers each pinned their own connection and each waited forever for a third — with the test
 * pool's two connections that is not a load-dependent hang but every concurrent boot timing out.
 * Before the transaction nothing has been written, so refusing here still refuses the whole
 * deployment: nothing to roll back is also nothing half-synchronised.
 */
async function agentConflicts(
  database: Database,
  /** The agents this sync will write, in declaration order. */
  agents: readonly { id: string }[],
  /**
   * The package rows whose agents are this sync's own to write: the row this brand synchronized
   * before (a fresh deployment has none and owns nothing), plus the former ids an upgrade adopts —
   * the transaction re-stamps those agents as this package's before the seeding, so they are not
   * conflicts either. Asked inside the transaction the read saw them already re-stamped; naming the
   * ids here answers the same question before anything has moved.
   */
  ownedPackageIds: readonly string[],
): Promise<{ agentIdConflicts: string[]; profileIdConflicts: string[] }> {
  const agentIds = agents.map(({ id }) => id);
  const unowned =
    ownedPackageIds.length > 0
      ? or(
          isNull(agentTable.packageId),
          notInArray(agentTable.packageId, [...ownedPackageIds]),
        )
      : undefined;
  const [canonical, owned] = await Promise.all([
    database
      .select({ id: agentTable.id })
      .from(agentTable)
      .where(
        and(
          inArray(agentTable.id, agentIds),
          // `package_id` is nullable on a row somebody created by hand: SQL `<>` answers UNKNOWN
          // against NULL, which would let the conflict row slip past this read and blow up as a
          // bare 42501 at the upsert below anyway. A row no package owns is every package's
          // collision, which is what the `setWhere` guard answers too.
          unowned,
        ),
      ),
    database
      .select({ agentId: agentProfiles.agentId })
      .from(agentProfiles)
      .where(
        and(
          inArray(agentProfiles.agentId, agentIds),
          isNotNull(agentProfiles.ownerUserId),
        ),
      ),
  ]);
  return {
    agentIdConflicts: canonical.map(({ id }) => id),
    profileIdConflicts: owned.map(({ agentId }) => agentId),
  };
}

export async function synchronizeTenantPackage(
  database: Database,
  tenantPackage: LoadedTenantPackage,
  /** Who to put inside every channel this package declares. See the note where it is written. */
  memberUserIds: readonly string[] = [],
  /** The vault, needed only when the package declares a connector whose credential is set. */
  vault?: PackageVault,
) {
  /*
   * A package connector may not fight a row somebody added by hand (4a-A1). Refused HERE, before the
   * transaction, in the platform frame — the only frame that can see an administrator's own stamped
   * rows — so the deployment refuses to load with the id and a way out in the sentence, rather than
   * coming up half-synchronised or silently skipping the connector. See `connectorConflicts`.
   */
  const conflicts = await runAsTenant("platform", () =>
    connectorConflicts(database, tenantPackage.connectors ?? []),
  );
  if (conflicts.length > 0) {
    const named = conflicts
      .map(({ id, addedBy }) => `"${id}" (added by ${addedBy ?? "unknown"})`)
      .join(", ");
    throw new Error(
      `Tenant package declares connector(s) ${named}, which already exist as servers this package did not add. Remove the connector from connectors.yaml, or delete the existing server on the Plugins page, before this deployment can start.`,
    );
  }
  // The bundled-personal shape decides what the sync writes (see `personalStarterSeed`), so both the
  // precheck below and the seeding inside the transaction read it; computed once, here.
  const bundledPersonal =
    resolve(tenantPackage.sourcePath) === PERSONAL_PACKAGE_PATH;
  /*
   * A package agent may not fight a row somebody created either (4a-A1). Refused HERE, before the
   * transaction, beside the connector precheck — the platform frame is the only one that sees rows
   * stamped with their owners' tenants, and the transaction below pins a pooled connection the read
   * cannot share (see `agentConflicts` for the deadlock asking inside it produced). Zero writes have
   * happened, so the refusal is still the whole deployment's.
   */
  const agentPrecheck = await runAsTenant("platform", async () => {
    const relatedPackages = await database
      .select({
        id: deploymentPackages.id,
        tenantId: deploymentPackages.tenantId,
      })
      .from(deploymentPackages)
      .where(
        tenantPackage.formerTenantIds.length > 0
          ? inArray(deploymentPackages.tenantId, [
              tenantPackage.tenantId,
              ...tenantPackage.formerTenantIds,
            ])
          : eq(deploymentPackages.tenantId, tenantPackage.tenantId),
      );
    /*
     * The agents the sync will write, on the seed a fresh boot would lay. Estimated from the rows
     * just read rather than decided inside the transaction, which the read cannot sit in: a
     * concurrent initializer can still slip a row in between, and this estimate errs toward the
     * superset — a fresh seed names the starter id an existing install's does not — so every id the
     * transaction ends up writing has been checked.
     */
    const ownRow = relatedPackages.some(
      ({ tenantId }) => tenantId === tenantPackage.tenantId,
    );
    const formerRow = relatedPackages.some(
      ({ tenantId }) => tenantId !== tenantPackage.tenantId,
    );
    const seeded = bundledPersonal
      ? personalStarterSeed(tenantPackage, !ownRow && !formerRow)
      : undefined;
    const declared = seeded?.agents ?? tenantPackage.agents;
    return {
      declared,
      ...(await agentConflicts(
        database,
        declared,
        relatedPackages.map(({ id }) => id),
      )),
    };
  });
  for (const agent of agentPrecheck.declared) {
    if (agentPrecheck.agentIdConflicts.includes(agent.id))
      throw new Error(
        `Tenant package agent "${agent.id}" collides with a user-created agent`,
      );
    if (agentPrecheck.profileIdConflicts.includes(agent.id))
      throw new Error(
        `Tenant package agent "${agent.id}" collides with a user-owned profile`,
      );
  }
  /*
   * THE CATALOGUE IS WRITTEN IN THE SYSTEM PARTITION, IN THIS FUNCTION'S OWN SCOPE.
   *
   * Not in whatever scope the caller arrived in. That was invisible while there was one caller and
   * expensive once there were several: a sync run under `platform` stamps every coworker, skill and
   * channel it writes as `platform`-owned, and the next sync — production's, or another suite's, under
   * any other tenant — is refused by the UPDATE check on the row it is trying to write
   * (`42501 … for table "skills"`). Which suite can finish at all then depends on which suite ran
   * first, and on a database whose tables are shared across shards that is not a hypothetical.
   *
   * `system` is the answer for three reasons at once: it is what the boot path writes today (it
   * arrives unscoped), the read policy admits `system` rows to every tenant, and it is the partition
   * that is not somebody's workspace. The per-person channel writes stay outside this scope, in each
   * member's own, because those rows are a person's conversations rather than the deployment's
   * catalogue -- and row-level security refuses to write them from here on purpose.
   */
  const synced = await runAsTenant(
    SYSTEM_TENANT,
    async () =>
      await database.transaction(async (transaction) => {
        /*
         * A Bot already holding one of those names, from a package that declared it before this was
         * refused. Validation covers the file, and nothing here removes a canonical agent when a package
         * stops declaring one, so correcting the YAML leaves the row and the router goes on stepping
         * aside for its path. Checked inside the transaction so a deployment in that state does not come
         * up half-synchronised, and refused rather than renamed because whose Bot that is, and what
         * points at it, is not this function's to decide.
         */
        const reserved = await transaction
          .select({ id: agentTable.id })
          .from(agentTable)
          .where(inArray(agentTable.id, [...DEPLOYMENT_ROUTES]));
        if (reserved.length > 0) {
          const names = reserved.map((agent) => `"${agent.id}"`).join(", ");
          throw new Error(
            `Bot ${names} is reserved for a deployment route and cannot exist; rename or remove it before this deployment can start`,
          );
        }

        const packageValues = {
          tenantId: tenantPackage.tenantId,
          sourcePath: tenantPackage.sourcePath,
          checksum: tenantPackage.checksum,
        };

        // The unique tenant row makes seeding atomic. A competing startup waits for this transaction
        // to commit or roll back before it can decide whether it owns the initial seed.
        const [initial] = bundledPersonal
          ? await transaction
              .insert(deploymentPackages)
              .values(packageValues)
              .onConflictDoNothing({ target: deploymentPackages.tenantId })
              .returning()
          : [];
        const [deploymentPackage] = initial
          ? [initial]
          : await transaction
              .insert(deploymentPackages)
              .values(packageValues)
              .onConflictDoUpdate({
                target: deploymentPackages.tenantId,
                set: {
                  sourcePath: tenantPackage.sourcePath,
                  checksum: tenantPackage.checksum,
                  loadedAt: new Date(),
                },
              })
              .returning();

        if (!deploymentPackage) {
          throw new Error("Tenant package could not be synchronized");
        }

        const formerPackages =
          tenantPackage.formerTenantIds.length > 0
            ? await transaction
                .select({ id: deploymentPackages.id })
                .from(deploymentPackages)
                .where(
                  inArray(
                    deploymentPackages.tenantId,
                    tenantPackage.formerTenantIds,
                  ),
                )
            : [];
        const formerPackageIds = formerPackages.map(({ id }) => id);

        /*
         * A deployment set up under one of this package's former ids. Its Bots and channels are this
         * package's, so they move to this package's row before the seeding below, which would otherwise
         * refuse them as another package's and stop the deployment booting. The former row itself stays,
         * owning nothing, because it is how `deploymentNameOf` knows this deployment's name.
         */
        if (formerPackageIds.length > 0) {
          await transaction
            .update(agentTable)
            .set({ packageId: deploymentPackage.id })
            .where(inArray(agentTable.packageId, formerPackageIds));
          await transaction
            .update(channelTable)
            .set({ packageId: deploymentPackage.id })
            .where(inArray(channelTable.packageId, formerPackageIds));
          // This product's catalogue skills carry their brand too (migration 0074), so they move with it;
          // a person's own copies of the channels move in that person's scope, after this transaction.
          await transaction
            .update(skillTable)
            .set({ packageId: deploymentPackage.id })
            .where(inArray(skillTable.packageId, formerPackageIds));
        }

        const freshPersonal = Boolean(initial && formerPackageIds.length === 0);
        const personal = bundledPersonal
          ? personalStarterSeed(tenantPackage, freshPersonal)
          : undefined;
        const agents = personal?.agents ?? tenantPackage.agents;
        const channels = personal?.channels ?? tenantPackage.channels;
        const omittedAgentIds = bundledPersonal
          ? tenantPackage.omittedAgentIds.filter((id) => id !== PICKED_HARNESS)
          : tenantPackage.omittedAgentIds;

        /*
         * The agent-id conflicts were refused before this transaction opened (see `agentConflicts`
         * and the precheck above it): the platform-frame read the refusal needs cannot sit inside
         * the transaction that pins this connection. The constraints and the upserts' `setWhere`
         * guards below stay as the backstop behind that precheck.
         */

        if (personal?.picked && !freshPersonal) {
          const { picked } = personal;
          // Earlier desktops addressed their own container by its Compose service name. A custom
          // package can share the tenant and Bot IDs, so those IDs alone do not confer ownership.
          const stored = sql`(case when jsonb_typeof(${agentTable.configuration}) = 'string'
            then (${agentTable.configuration} #>> '{}')::jsonb
            else ${agentTable.configuration}
          end)`;
          const [legacy] = await transaction
            .select({ name: agentTable.name, title: agentProfiles.title })
            .from(agentTable)
            .innerJoin(agentProfiles, eq(agentTable.id, agentProfiles.agentId))
            .where(
              and(
                eq(agentTable.id, PICKED_HARNESS),
                eq(agentTable.packageId, deploymentPackage.id),
                isNull(agentProfiles.ownerUserId),
                isNull(agentProfiles.deletedAt),
                sql`coalesce(${stored}->>'personalStarter', 'false') <> 'true'`,
                sql`(${stored}->'installerManaged' = 'true'::jsonb or ${stored}->>'endpoint' ~ '^http://agent-harness:[0-9]+([/?]|$)')`,
              ),
            );
          const selected = HARNESSES.find(
            ({ name, image }) => image !== null && name === picked.name,
          );
          if (legacy && selected) {
            const catalogueNames = HARNESSES.flatMap(catalogueNamesOf);
            // The subtitle says what runs the Bot. Earlier seeds repeated the framework's name there.
            const catalogueTitles = catalogueNames.flatMap((name) => [
              name,
              `Powered by ${name}`,
            ]);
            if (catalogueNames.includes(legacy.name)) {
              await transaction
                .update(agentTable)
                .set({ name: selected.name })
                .where(eq(agentTable.id, PICKED_HARNESS));
            }
            if (catalogueTitles.includes(legacy.title)) {
              await transaction
                .update(agentProfiles)
                .set({ title: `Powered by ${selected.name}` })
                .where(eq(agentProfiles.agentId, PICKED_HARNESS));
            }
          }
          const connection = JSON.stringify({
            ...picked.configuration,
            installerManaged: true,
          });
          /*
           * A starter marked as the person's own connection only because it was renamed.
           *
           * Up to this release, saving the starter's Setup page with nothing but a new name or title
           * stored the installer's address back with a "/" added (`http://agent-harness:4212/`) and
           * marked the connection as the person's, so a later provider change left it dialling a harness
           * that no longer ran. That address on the installer's own container, with no key, is the mark
           * of that save: the container only ever runs the harness the installer picked, so no agent of
           * the person's can live there, and a person who set a key set something of their own and keeps
           * it. Such a starter goes back to following the installer.
           */
          const renamedOnly = sql`(${stored}->'personalStarter' = 'true'::jsonb
            and ${stored}->'auth' is null
            and ${stored}->>'endpoint' ~ '^http://agent-harness:[0-9]+/$')`;
          const [managed] = await transaction
            .update(agentTable)
            .set({
              type: picked.type,
              configuration: sql`(${stored} - 'remoteAgentId' - 'personalConnection') || ${connection}::text::jsonb`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(agentTable.id, PICKED_HARNESS),
                ne(agentTable.type, "built_in"),
                sql`(coalesce(${stored}->>'personalConnection', 'false') <> 'true' or ${renamedOnly})`,
                sql`(${stored}->'personalStarter' = 'true'::jsonb
                  or ${stored}->'installerManaged' = 'true'::jsonb
                  or ${stored}->>'endpoint' ~ '^http://agent-harness:[0-9]+([/?]|$)')`,
                eq(agentTable.packageId, deploymentPackage.id),
                inArray(
                  agentTable.id,
                  transaction
                    .select({ id: agentProfiles.agentId })
                    .from(agentProfiles)
                    .where(
                      and(
                        isNull(agentProfiles.ownerUserId),
                        isNull(agentProfiles.deletedAt),
                      ),
                    ),
                ),
              ),
            )
            .returning({ id: agentTable.id });
          /*
           * And what the subtitle says runs it, for a Bot that now runs on what the installer picked.
           * The starter is seeded "Everyday life. Powered by Claude Agent SDK.", and a person may have
           * rewritten the first half; either way it went on naming the harness it was moved off. A
           * connection the person set themselves is not moved above, so its subtitle is not touched.
           */
          if (managed) {
            const [profile] = await transaction
              .select({ title: agentProfiles.title })
              .from(agentProfiles)
              .where(
                and(
                  eq(agentProfiles.agentId, PICKED_HARNESS),
                  isNull(agentProfiles.ownerUserId),
                ),
              );
            const title =
              profile && attributionFollowing(profile.title, selected);
            if (profile && title !== profile.title) {
              await transaction
                .update(agentProfiles)
                .set({ title })
                .where(eq(agentProfiles.agentId, PICKED_HARNESS));
            }
          }
        }

        /*
         * A personal starter seeded before what it does and what it is told were kept apart.
         *
         * Those seeds (0.3.2) wrote the package's `system_prompt` as the starter's role description,
         * so every conversation's header showed the person the instructions written for the model.
         * Whatever that text says now is what the Bot runs on, since an edit to it moved the Bot's
         * instructions with it, so it becomes the instructions, and what it does goes back to the
         * package's own sentence. A starter whose instructions are already apart is left alone, so
         * this changes a deployment once.
         */
        const description = tenantPackage.agents.find(
          ({ id }) => id === PERSONAL_ASSISTANT,
        )?.roleDescription;
        if (bundledPersonal && !freshPersonal && description) {
          const starters = await transaction
            .select({
              id: agentTable.id,
              type: agentTable.type,
              configuration: agentTable.configuration,
              roleDescription: agentProfiles.roleDescription,
            })
            .from(agentTable)
            .innerJoin(agentProfiles, eq(agentTable.id, agentProfiles.agentId))
            .where(
              and(
                eq(agentTable.packageId, deploymentPackage.id),
                inArray(agentTable.id, [PERSONAL_ASSISTANT, PICKED_HARNESS]),
                isNull(agentProfiles.ownerUserId),
              ),
            );
          for (const starter of starters) {
            const configuration = storedConfiguration(starter.configuration);
            if (configuration?.personalStarter !== true) continue;
            if (starter.roleDescription === description) continue;
            const together =
              starter.type === "built_in"
                ? configuration.systemPrompt === starter.roleDescription
                : typeof configuration.standingInstructions !== "string" ||
                  configuration.standingInstructions.trim() === "";
            if (!together) continue;
            const updatedAt = new Date();
            if (starter.type !== "built_in") {
              await transaction
                .update(agentTable)
                .set({
                  configuration: {
                    ...configuration,
                    standingInstructions: starter.roleDescription,
                  },
                  updatedAt,
                })
                .where(eq(agentTable.id, starter.id));
            }
            await transaction
              .update(agentProfiles)
              .set({ roleDescription: description, updatedAt })
              .where(eq(agentProfiles.agentId, starter.id));
          }
        }

        /*
         * A personal starter still running on instructions an earlier XiongBao shipped, word for word.
         *
         * The starter's instructions are seeded once and then belong to the person, so a fix to the
         * package's `system_prompt` reached only fresh installs. The earlier wording told the Bot to ask
         * whenever something was ambiguous, which stopped it short of finishing, and to ask the person
         * to sign in and wait, which contradicted XiongBao's own rule that a sign-in is handed over with
         * a tool call. A starter that still carries one of those texts exactly has never been edited, so
         * it moves to the current one. One that somebody changed, by a single word, is theirs and stays.
         */
        const shippedInstructions = tenantPackage.agents.find(
          ({ id }) => id === PERSONAL_ASSISTANT,
        )?.configuration.systemPrompt;
        if (
          bundledPersonal &&
          !freshPersonal &&
          typeof shippedInstructions === "string"
        ) {
          const starters = await transaction
            .select({
              id: agentTable.id,
              type: agentTable.type,
              configuration: agentTable.configuration,
            })
            .from(agentTable)
            .innerJoin(agentProfiles, eq(agentTable.id, agentProfiles.agentId))
            .where(
              and(
                eq(agentTable.packageId, deploymentPackage.id),
                inArray(agentTable.id, [PERSONAL_ASSISTANT, PICKED_HARNESS]),
                isNull(agentProfiles.ownerUserId),
              ),
            );
          for (const starter of starters) {
            const configuration = storedConfiguration(starter.configuration);
            if (configuration?.personalStarter !== true) continue;
            // Where `starterInstructionsKey` keeps them: the prompt a Bot that runs here runs on, or
            // the instructions a harness is sent in its standing role.
            const key =
              starter.type === "built_in"
                ? "systemPrompt"
                : "standingInstructions";
            const stored = configuration[key];
            if (
              typeof stored !== "string" ||
              !EARLIER_STARTER_INSTRUCTIONS.includes(stored.trim())
            )
              continue;
            await transaction
              .update(agentTable)
              .set({
                configuration: { ...configuration, [key]: shippedInstructions },
                updatedAt: new Date(),
              })
              .where(eq(agentTable.id, starter.id));
          }
        }

        // Disable only explicitly unconfigured agents still owned by this package. Keep canonical
        // rows and conversation memberships: runtime tombstones preserve their readable history.
        // Normal seeding below clears deletedAt if an endpoint is configured again.
        if (omittedAgentIds.length > 0) {
          const now = new Date();
          await transaction
            .update(agentProfiles)
            .set({ deletedAt: now, updatedAt: now })
            .where(
              and(
                isNull(agentProfiles.ownerUserId),
                isNull(agentProfiles.deletedAt),
                inArray(
                  agentProfiles.agentId,
                  transaction
                    .select({ id: agentTable.id })
                    .from(agentTable)
                    .where(
                      and(
                        eq(agentTable.packageId, deploymentPackage.id),
                        inArray(agentTable.id, omittedAgentIds),
                      ),
                    ),
                ),
              ),
            );
        }

        for (const agent of agents) {
          const updatedAt = new Date();
          // Two steps, not `ON CONFLICT DO UPDATE ... WHERE`: PostgreSQL 17.12 (CVE-2026-120154) checks
          // the conflicting row against the UPDATE row-security policy before that WHERE, so a user
          // agent in another tenant partition raised 42501. A plain UPDATE filters such a row out.
          const [insertedAgent] = await transaction
            .insert(agentTable)
            .values({
              id: agent.id,
              name: agent.name,
              type: agent.type,
              configuration: agent.configuration,
              packageId: deploymentPackage.id,
            })
            .onConflictDoNothing({ target: agentTable.id })
            .returning({ id: agentTable.id });
          const canonicalAgent =
            insertedAgent ??
            (
              await transaction
                .update(agentTable)
                .set({
                  name: agent.name,
                  type: agent.type,
                  configuration: agent.configuration,
                  packageId: deploymentPackage.id,
                  updatedAt,
                })
                .where(
                  and(
                    eq(agentTable.id, agent.id),
                    eq(agentTable.packageId, deploymentPackage.id),
                  ),
                )
                .returning({ id: agentTable.id })
            )[0];

          if (!canonicalAgent) {
            throw new Error(
              `Tenant package agent "${agent.id}" collides with a user-created agent`,
            );
          }

          // A personal starter is editable by the local administrator, not a published Team Bot.
          const visibility =
            bundledPersonal && agent.configuration.personalStarter === true
              ? "private"
              : "public";
          const [insertedProfile] = await transaction
            .insert(agentProfiles)
            .values({
              agentId: canonicalAgent.id,
              ownerUserId: null,
              title: agent.title,
              roleDescription: agent.roleDescription,
              avatarSeed: agent.avatarSeed ?? canonicalAgent.id,
              presetPortrait: agent.portrait ?? null,
              persona: agent.persona ?? null,
              department: agent.department ?? null,
              visibility,
              deletedAt: null,
              updatedAt,
            })
            .onConflictDoNothing({ target: agentProfiles.agentId })
            .returning({ agentId: agentProfiles.agentId });
          const profile =
            insertedProfile ??
            (
              await transaction
                .update(agentProfiles)
                .set({
                  ownerUserId: null,
                  title: agent.title,
                  roleDescription: agent.roleDescription,
                  avatarSeed: agent.avatarSeed ?? canonicalAgent.id,
                  presetPortrait: agent.portrait ?? null,
                  persona: agent.persona ?? null,
                  department: agent.department ?? null,
                  visibility,
                  deletedAt: null,
                  updatedAt,
                })
                .where(
                  and(
                    eq(agentProfiles.agentId, canonicalAgent.id),
                    isNull(agentProfiles.ownerUserId),
                  ),
                )
                .returning({ agentId: agentProfiles.agentId })
            )[0];

          if (!profile) {
            throw new Error(
              `Tenant package agent "${agent.id}" collides with a user-owned profile`,
            );
          }
        }

        const members = [...new Set(memberUserIds)];

        /*
         * A channel is a person's thread list, so it cannot be stamped once into the platform's own
         * partition and then be somebody's conversation: no membership written from a person's scope can
         * reach a row the platform owns, which is what made every package channel answer "Could not load
         * this channel." (ticket 031) even after this function learned to add members.
         *
         * So when the sync knows whose workspace this is, it retires the platform-partition copies an
         * earlier boot made -- the platform may delete what it wrote -- and the rows are created after the
         * transaction, in each person's own scope, under a tenant-namespaced id. When it does not know
         * (a deployment with several people, who arrive one at a time), the old single row per declaration
         * stays: materializing per person at sign-up is ticket 004's job, and this is not the place to
         * guess at it.
         */
        /*
         * A brand that stops declaring a coworker takes it out of the roster.
         *
         * The predicate is a set difference against this package's own rows, NOT a filter on `package_id`:
         * the deployment row is keyed by tenant and upserted in place, so the id every package row carries
         * survives a switch. Filtering on the id selects nothing on a switch, which is how one deployment
         * ended up with eleven coworkers from a brand it no longer loads -- and a ghost coworker is not a
         * cosmetic problem, it is a seat in the quota and an entry in every picker.
         *
         * Retired rather than deleted. `agent_profiles.deleted_at` is what the roster, the seat count and
         * the read path already honour, while the runtime row underneath holds the memories, routines and
         * responsibilities a person built -- `ON DELETE CASCADE` is set on all of them, so deleting the row
         * would take a person's work down with a brand's rename. Switching back clears the tombstone in the
         * loop below, which writes `deletedAt: null` for everything the package declares again.
         */
        /*
         * Everything the package declares, not only what this boot seeds: the bundled personal package
         * seeds its starter once and then leaves it to the person (`personalStarterSeed`), and
         * a starter left alone is still declared, so it must not read as retired here.
         */
        const declaredAgentIds = [
          ...new Set(
            [...tenantPackage.agents, ...agents].map((agent) => agent.id),
          ),
        ];
        /*
         * M3: never for the bundled personal package. Its starter is seeded once and then the
         * person's (`personalStarterSeed`): an existing installation keeps the Bots it has,
         * a customized general-assistant from an earlier desktop and a picked Bot left without an
         * endpoint (which keeps its last connection) among them. There is no brand to switch away from.
         */
        if (!bundledPersonal && declaredAgentIds.length > 0) {
          const retiredAt = new Date();
          await transaction
            .update(agentProfiles)
            .set({ deletedAt: retiredAt, updatedAt: retiredAt })
            .where(
              and(
                isNull(agentProfiles.ownerUserId),
                isNull(agentProfiles.deletedAt),
                inArray(
                  agentProfiles.agentId,
                  transaction
                    .select({ id: agentTable.id })
                    .from(agentTable)
                    .where(
                      and(
                        eq(agentTable.packageId, deploymentPackage.id),
                        notInArray(agentTable.id, declaredAgentIds),
                      ),
                    ),
                ),
              ),
            );
        }

        if (members.length === 0) {
          for (const channel of channels) {
            // Two steps for the same reason as the agents above: a user channel with this id lives
            // in another tenant partition, and PostgreSQL 17.12 would raise 42501 on the conflict.
            const [insertedChannel] = await transaction
              .insert(channelTable)
              .values({
                id: channel.id,
                name: channel.name,
                description: channel.description,
                allowedGroups: channel.allowedGroups,
                kind: channel.kind ?? "channel",
                packageId: deploymentPackage.id,
              })
              .onConflictDoNothing({ target: channelTable.id })
              .returning({ id: channelTable.id });
            const ownedChannel =
              insertedChannel ??
              (
                await transaction
                  .update(channelTable)
                  .set({
                    name: channel.name,
                    description: channel.description,
                    allowedGroups: channel.allowedGroups,
                    kind: channel.kind ?? "channel",
                    packageId: deploymentPackage.id,
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(channelTable.id, channel.id),
                      eq(channelTable.packageId, deploymentPackage.id),
                    ),
                  )
                  .returning({ id: channelTable.id })
              )[0];

            if (!ownedChannel) {
              throw new Error(
                `Tenant package channel "${channel.id}" collides with a channel this package does not own`,
              );
            }

            await transaction
              .delete(channelAgents)
              .where(eq(channelAgents.channelId, channel.id));
            if (channel.permittedAgents.length) {
              await transaction.insert(channelAgents).values(
                channel.permittedAgents.map((agentId) => ({
                  channelId: channel.id,
                  agentId,
                })),
              );
            }
          }

          /*
           * The same set difference for the conversations, in the platform's own partition -- the rows this
           * branch writes, and nobody else's. A channel a brand stopped declaring is a menu entry that
           * opens on a thread nobody seeds again.
           */
          const declaredChannelIds = tenantPackage.channels.map(
            (channel) => channel.id,
          );
          if (declaredChannelIds.length > 0) {
            await transaction
              .delete(channelTable)
              .where(
                and(
                  eq(channelTable.packageId, deploymentPackage.id),
                  eq(channelTable.tenantId, SYSTEM_TENANT),
                  notInArray(channelTable.id, declaredChannelIds),
                ),
              );
          } else if (!bundledPersonal) {
            /*
             * A package that stopped declaring channels entirely still retires the ones it wrote —
             * an empty declaration is "none", not "leave them": a team or channel the brand dropped
             * is the same menu entry that opens on nothing, and the sweep above cannot run its set
             * difference against an empty declaration. The bundled personal package is the exception
             * its own shape demands: its loader drops the seeded conversation channel from the
             * declaration on every re-sync (seeded once, kept after), so an empty list there means
             * keep, and sweeping it would delete an existing installation's conversation out from
             * under it.
             */
            await transaction
              .delete(channelTable)
              .where(
                and(
                  eq(channelTable.packageId, deploymentPackage.id),
                  eq(channelTable.tenantId, SYSTEM_TENANT),
                ),
              );
          }
        } else {
          /*
           * Retire the platform-partition copies an earlier boot made. They are this package's own rows
           * and the platform may delete what it wrote; leaving them in place means channels that exist
           * on every screen and open for nobody, because no membership a person can write reaches them.
           *
           * The partition is named on purpose. The package row is keyed by the tenant the brand declares,
           * so every workspace that applies this package shares its id -- deleting by `packageId` alone
           * would let one person's sync destroy the copies materialized for everybody else, which is a
           * worse bug than the one being fixed here.
           */
          await transaction
            .delete(channelTable)
            .where(
              and(
                eq(channelTable.packageId, deploymentPackage.id),
                eq(channelTable.tenantId, SYSTEM_TENANT),
              ),
            );
        }

        /*
         * Somebody has to be in a conversation before it is anybody's.
         *
         * A channel is one person's thread list, not a platform catalogue. With no membership row the
         * package's channels belong to nobody: the owner's channel list comes back empty and opening one
         * answers "Could not load this channel." That is why a roster that looks right is not evidence the
         * package worked -- the coworkers are readable because the catalogue is, and the conversations are
         * gated on membership instead.
         *
         * Only the names are checked here; the rows are written after the transaction, in each member's
         * own scope. A membership belongs to the person it names -- it carries their pin and their read
         * marker -- and row-level security says so directly: writing one into somebody else's tenant from
         * this transaction's platform scope is refused by the INSERT check, which is the main defence line
         * doing its job rather than a nuisance to route around.
         *
         * An unknown name is refused rather than quietly skipped: skipping would rebuild the exact silent
         * gap this closes, and leave a boot log that reads like success.
         */
        if (members.length > 0) {
          const known = await transaction
            .select({ id: users.id })
            .from(users)
            .where(inArray(users.id, members));
          const missing = members.filter(
            (id) => !known.some((row) => row.id === id),
          );
          if (missing.length > 0) {
            throw new Error(
              `Tenant package cannot add ${missing
                .map((id) => `"${id}"`)
                .join(
                  ", ",
                )} to its channels: no such user. Provision the person before synchronizing the package, or the channels will belong to nobody.`,
            );
          }
        }

        /*
         * The skills the package ships, and what each one declares it needs.
         *
         * A DEPLOYMENT SKILL, not a person's: `owner_user_id` is null, so everybody sees it in their `/`
         * menu, the same as one an administrator wrote. `origin` says where it came from, which is the
         * only thing distinguishing it from an administrator's own on the Skills page.
         *
         * The declared refs are NOT checked against `mcp_tools` here, unlike the API path, which refuses
         * a tool this deployment has never seen. A package is written before anybody connects anything,
         * so it necessarily names tools for connectors that may not be added yet — and that is the point
         * of shipping it. An unknown ref sits inert until its connector exists, because the run-time
         * intersection only ever offers what the Bot was granted.
         */
        /*
         * Which coworkers asked for each skill, so the loop below can pair them as it seeds.
         *
         * Written wholesale under one marker: every grant this package made last time is removed first,
         * so a package that stops giving a Bot a skill takes it back. Only its own, though. A grant an
         * administrator made through the Skills page carries their id and survives, because retracting
         * somebody's deliberate decision is not something a redeploy should do quietly.
         */
        const wantedBy = new Map<string, string[]>();
        for (const agent of agents) {
          for (const slug of agent.skills) {
            wantedBy.set(slug, [...(wantedBy.get(slug) ?? []), agent.id]);
          }
        }
        if (!bundledPersonal || agents.length > 0) {
          await transaction.delete(pluginGrants).where(
            and(
              eq(pluginGrants.kind, "skill"),
              eq(pluginGrants.grantedBy, PACKAGE_GRANT),
              inArray(
                pluginGrants.agentId,
                transaction
                  .select({ id: agentTable.id })
                  .from(agentTable)
                  .where(
                    and(
                      eq(agentTable.packageId, deploymentPackage.id),
                      // Personal only replaces grants for Bots it is actively seeding.
                      bundledPersonal
                        ? inArray(
                            agentTable.id,
                            agents.map(({ id }) => id),
                          )
                        : undefined,
                    ),
                  ),
              ),
            ),
          );
        }

        /*
         * Which of this package's skills it actually owns once seeded, slug to row id. The 分身's grants
         * are written after this transaction, in each person's scope, and must name only these: the
         * same reason the pairing below is inside the seeded branch.
         */
        const ownedSkills = new Map<string, string>();
        for (const skill of tenantPackage.skills) {
          // The files this skill ships, if any. The instructions below carry their manifest, so a Bot
          // reading the skill learns the files exist and how to read them one step at a time.
          const assets = tenantPackage.skillAssets?.[skill.slug] ?? [];
          const [seeded] = await transaction
            .insert(skillTable)
            .values({
              /*
               * Stated, not left to the column default: a catalogue skill is the platform's row, and
               * only a platform row keeps `id = slug` (migration 0113). Every tenant row is on a uuid,
               * so this id never meets one, and the conflict target below is the platform's own name.
               */
              id: skill.slug,
              tenantId: SYSTEM_TENANT,
              ownerUserId: null,
              slug: skill.slug,
              title: skill.title,
              summary: skill.summary,
              instructions: skillInstructions(skill.instructions, assets),
              origin: "catalogue",
              installedBy: null,
              // The port grade (R3): what the page's badge reads. Written with the rest of the
              // identity so a redeploy re-grades the skill the package now claims.
              runnable: skill.runnable,
              // R18: why the grade is not full — rule id plus the citation, shown when the badge
              // is tapped. Null on a full row, so null stays "not graded" or "nothing missing".
              blockedReason: skill.blockedReason ?? null,
              blockedReasonRef: skill.blockedReasonRef ?? null,
              // Which brand brought it in — what makes the sweep below this package's business.
              packageId: deploymentPackage.id,
            })
            .onConflictDoUpdate({
              target: [skillTable.tenantId, skillTable.slug],
              /*
               * Only ever a package skill. Within the platform's partition first to take a name keeps
               * it, so a skill written there under this slug keeps its content and the package loses
               * one — rather than the package silently replacing something somebody wrote. A tenant's
               * own row under the slug is in another partition and is never this conflict (audit #9).
               *
               * A collision is skipped rather than thrown, unlike the agent case above. Anybody signed
               * in may write a skill, so throwing would let one person stop the deployment booting by
               * choosing a name.
               */
              setWhere: eq(skillTable.origin, "catalogue"),
              set: {
                title: skill.title,
                summary: skill.summary,
                instructions: skillInstructions(skill.instructions, assets),
                // Re-graded with the rest of the identity: a redeploy answers for the grade the
                // package claims now, the same way it re-claims the row.
                runnable: skill.runnable,
                // Re-stated together with the grade: an upgraded package that now ships reasons
                // must not leave the old row badged-but-unexplained.
                blockedReason: skill.blockedReason ?? null,
                blockedReasonRef: skill.blockedReasonRef ?? null,
                // Re-stated with the rest of the identity, so a re-claim is not a row with no brand.
                packageId: deploymentPackage.id,
                updatedAt: new Date(),
              },
            })
            .returning({ id: skillTable.id });

          if (!seeded) {
            console.warn(
              JSON.stringify({
                type: "package-skill-skipped",
                slug: skill.slug,
                reason:
                  "a skill written in this deployment already answers to that name, and it keeps it",
              }),
            );
            continue;
          }
          ownedSkills.set(skill.slug, seeded.id);

          // The files the skill ships, replaced wholesale with what this package declares (see
          // `writeSkillAssets`): a resync clears attachments the package stopped declaring, and a
          // package switch retires the other brand's skill rows, whose files cascade away with them.
          await writeSkillAssets(transaction, seeded.id, assets);

          // Replaced wholesale, so a tool the package stopped declaring stops being declared. The same
          // rule the API path applies, and the reason the table is keyed on (skill, ref).
          await transaction
            .delete(skillTools)
            .where(eq(skillTools.skillId, seeded.id));
          if (skill.tools.length > 0) {
            await transaction.insert(skillTools).values(
              skill.tools.map((ref) => ({
                skillId: seeded.id,
                ref,
                declaredBy: null,
              })),
            );
          }

          /*
           * Paired only with the skill this package actually owns.
           *
           * Inside this branch on purpose: the seed above skips a slug a person had already taken, and
           * granting there would hand the package's Bots an instruction somebody else wrote under a name
           * the package expected to be its own. Skipped, it keeps the existing warning and grants
           * nothing, which is the safe half of the same decision.
           */
          const agentIds = wantedBy.get(skill.slug) ?? [];
          if (agentIds.length > 0) {
            await transaction
              .insert(pluginGrants)
              .values(
                agentIds.map((agentId) => ({
                  kind: "skill",
                  ref: seeded.id,
                  agentId,
                  grantedBy: PACKAGE_GRANT,
                })),
              )
              .onConflictDoUpdate({
                target: [
                  pluginGrants.kind,
                  pluginGrants.ref,
                  pluginGrants.agentId,
                ],
                // An administrator who granted this by hand keeps the credit; the package only ever
                // adds what was missing, and the delete above already took back what it owned.
                set: { updatedAt: new Date() },
              });
          }
        }

        /*
         * A brand that stops shipping a skill takes back its own — and only its own (ticket 029).
         *
         * Found by reading the rendered `/resources` page after its chrome was translated: eleven
         * summaries from the brand this deployment had stopped loading were still on the page. The first
         * sweep was written the same shape as the coworkers' one, keyed on `origin = 'catalogue'`, and a
         * test that already existed vetoed it — `a redeploy takes back only grants from the package being
         * synchronized` — because a deployment can hold two brands' rows at once and skills had no way
         * to say which was whose. Migration 0074 added that way; this is what it was added for.
         *
         * Rows with a null `package_id` are left alone by construction, which is the whole point of the
         * backfill's one-vote rule: a skill nobody can attribute is kept, ghost or not, because deleting
         * another brand's content is the worse failure.
         */
        const declaredSkillSlugs = tenantPackage.skills.map(
          (skill) => skill.slug,
        );
        const retiredSkills = await transaction
          .delete(skillTable)
          .where(
            and(
              // The platform's rows only, stated rather than left to the frame: a tenant's row under
              // the same slug is that tenant's, whatever this package declares.
              eq(skillTable.tenantId, SYSTEM_TENANT),
              eq(skillTable.origin, "catalogue"),
              isNull(skillTable.ownerUserId),
              /*
               * Mine, or nobody's.
               *
               * The second arm is what makes this work on the rows migration 0074 could not attribute:
               * the trail from a skill back to a brand runs through the coworker it was paired with, and a
               * brand whose coworkers have since been retired leaves the skill with nothing to point at.
               * `origin` is what makes that safe — the API path writes `yours` for anything an
               * administrator or a person authors here (`plugins/store.ts`, `origin ?? "yours"`), so
               * `catalogue` means "a package brought this in", full stop.
               *
               * What would break it is a deployment loading MORE THAN ONE package into one database.
               * That is not a supported shape here -- `TENANT_PACKAGE_DIR` is one directory -- but it is
               * a thing a later customisation could do, and the rival-workspace test below is the tripwire that
               * says so: it asserts another package's *attributed* skill survives, which stays true in
               * either world.
               */
              or(
                eq(skillTable.packageId, deploymentPackage.id),
                isNull(skillTable.packageId),
              ),
              declaredSkillSlugs.length > 0
                ? notInArray(skillTable.slug, declaredSkillSlugs)
                : undefined,
            ),
          )
          .returning({ slug: skillTable.slug });

        if (retiredSkills.length > 0) {
          /*
           * The pairings this package wrote, taken back with the skill. An administrator's own grant
           * survives — the same boundary as the coworkers' sweep — because retracting somebody's
           * deliberate decision is not what a redeploy should do quietly. `skill_tools` is
           * `ON DELETE CASCADE`, so the tool declarations a retired skill named go with it.
           */
          await transaction.delete(pluginGrants).where(
            and(
              eq(pluginGrants.kind, "skill"),
              eq(pluginGrants.grantedBy, PACKAGE_GRANT),
              eq(pluginGrants.tenantId, SYSTEM_TENANT),
              inArray(
                pluginGrants.ref,
                retiredSkills.map((skill) => skill.slug),
              ),
            ),
          );
        }

        /*
         * The connectors the package declares (4a-A1), written in this transaction like every other
         * catalogue row. Server rows only — never a grant — and what the package stopped declaring
         * comes back, with the plain-text refs cleared after the commit (see below).
         */
        const recycledConnectorIds = await synchronizePackageConnectors(
          transaction,
          tenantPackage.connectors ?? [],
          vault,
        );

        // The teams' bot-to-bot grants, replaced wholesale under the package's mark (4b-B1). The
        // channels themselves needed no team-specific code: teams are ordinary declared channels.
        await synchronizeTeamGrants(transaction, tenantPackage.teams ?? []);

        return {
          deploymentPackage,
          members,
          formerPackageIds,
          recycledConnectorIds,
          // What to write this boot, and everything the package declares (which a person's copies
          // are kept against): the personal starter's channel is declared but seeded only once.
          channels,
          declaredChannelIds: tenantPackage.channels.map(
            (channel) => channel.id,
          ),
          avatarSkillIds: (tenantPackage.avatarSkills ?? []).flatMap((slug) => {
            const id = ownedSkills.get(slug);
            return id ? [id] : [];
          }),
        };
      }),
  );

  /*
   * A connector the package stopped declaring leaves its plain-text refs behind (4a-A1): grants and
   * skill-tool declarations are text, so the server row's delete cascades nothing, and they are
   * stamped with whichever frame granted them. Cleared in the platform frame, after the commit —
   * the same reason the per-person writes below run there.
   */
  if (synced.recycledConnectorIds.length > 0) {
    await runAsTenant("platform", () =>
      clearDanglingConnectorRefs(database, synced.recycledConnectorIds),
    );
  }

  /*
   * The person's half of the channel, written in the person's own scope.
   *
   * After the transaction rather than inside it, because a membership row belongs to the tenant it
   * names -- the row carries that person's pin and their read marker -- and the INSERT check on
   * `channel_memberships` refuses the alternative outright: this transaction runs in the platform's
   * partition, and the platform does not get to decide who is in somebody's conversation. That refusal
   * is the main defence line working, not an obstacle, so the write moves to where the policy agrees.
   *
   * A person with no channels to join writes nothing, and an empty membership list is the ordinary
   * case for a deployment with several people: their channels come with their own provisioning.
   */
  /*
   * Each person's own 分身, where the package gives it a conversation or skills.
   *
   * Looked up in that person's scope, before anything of theirs is written, and refused rather than
   * skipped for the same reason an unknown member is: skipping would leave a default conversation
   * with nobody to answer it -- the channel read path inner-joins its Bots, so it would simply not be
   * there -- and a boot log that reads like success. Provisioning always makes the 分身, and the
   * single-user start-up provisions before it synchronizes, so this only fires on a sync that ran
   * ahead of provisioning.
   *
   * Its stamp is read too, because a grant is read back under the Bot's own (`listForAgent`): a 分身
   * someone shared with the team carries `team`, and a grant under the person's stamp would offer it
   * nothing.
   */
  const needsAvatar =
    synced.avatarSkillIds.length > 0 ||
    synced.channels.some((channel) => channel.avatar);
  const avatarTenants = new Map<string, string>();
  if (needsAvatar) {
    for (const userId of synced.members) {
      const [avatar] = await runAsTenant(userId, () =>
        database
          .select({ tenantId: agentTable.tenantId })
          .from(agentTable)
          .where(eq(agentTable.id, avatarAgentId(userId)))
          .limit(1),
      );
      if (!avatar) {
        throw new Error(
          `Tenant package gives "${userId}"'s 分身 a conversation or skills, and "${userId}" has no 分身. Provision the person before synchronizing the package, or their default conversation will have nobody to answer it.`,
        );
      }
      avatarTenants.set(userId, avatar.tenantId);
    }
  }

  for (const userId of synced.members) {
    const avatarId = avatarAgentId(userId);
    await runAsTenant(userId, async () => {
      /*
       * This person's copies of what the brand stopped declaring.
       *
       * Their own conversations carry no package id and are untouched; only rows this package stamped
       * for this person are candidates, which is what makes the sweep safe to run in the person's own
       * scope instead of as a platform-wide delete that cannot tell two workspaces apart. The
       * membership and the thread mapping go with the channel -- both are `ON DELETE CASCADE` -- so a
       * retired conversation leaves no row that would list itself and then refuse to open.
       */
      /*
       * A person's copies made under one of the package's former ids are this package's too, the same
       * as the catalogue rows moved inside the transaction above; they are the person's rows, so they
       * move here, in the person's scope, before the sweep and the upserts would refuse them.
       */
      if (synced.formerPackageIds.length > 0) {
        await database
          .update(channelTable)
          .set({ packageId: synced.deploymentPackage.id })
          .where(
            and(
              eq(channelTable.tenantId, userId),
              inArray(channelTable.packageId, synced.formerPackageIds),
            ),
          );
      }

      const kept = synced.declaredChannelIds.map((channelId) =>
        packageChannelId(userId, channelId),
      );
      if (kept.length > 0) {
        await retirePersonPackageChannels(
          database,
          userId,
          synced.deploymentPackage.id,
          kept,
        );
      } else if (!bundledPersonal) {
        /*
         * The same empty-declaration rule the catalogue sweep carries: a package that stopped
         * declaring channels retires this person's copies of the ones it wrote, rather than leaving
         * a conversation that lists itself and opens on nothing. The bundled personal package's
         * empty re-sync declaration means keep (its seeded conversation is dropped from the
         * declaration on purpose), so the sweep stays out of its way here too.
         */
        await retirePersonPackageChannels(
          database,
          userId,
          synced.deploymentPackage.id,
          [],
        );
      }

      for (const channel of synced.channels) {
        // Namespaced per person, and deterministic, so the next boot updates this row instead of
        // making a second one or colliding with the same package's channel in another workspace.
        const channelId = packageChannelId(userId, channel.id);
        const owned = await database
          .insert(channelTable)
          .values({
            id: channelId,
            tenantId: userId,
            name: channel.name,
            description: channel.description,
            allowedGroups: channel.allowedGroups,
            kind: channel.kind ?? "channel",
            packageId: synced.deploymentPackage.id,
          })
          .onConflictDoUpdate({
            target: channelTable.id,
            // A copy an earlier boot set aside (see retirePersonPackageChannels) carries no package
            // id but keeps this package's namespaced id; declaring it again takes it back.
            setWhere: or(
              eq(channelTable.packageId, synced.deploymentPackage.id),
              isNull(channelTable.packageId),
            ),
            set: {
              packageId: synced.deploymentPackage.id,
              name: channel.name,
              description: channel.description,
              allowedGroups: channel.allowedGroups,
              kind: channel.kind ?? "channel",
              updatedAt: new Date(),
            },
          })
          .returning({ id: channelTable.id });
        if (!owned[0]) {
          throw new Error(
            `Tenant package channel "${channel.id}" collides with a channel this package does not own for "${userId}"`,
          );
        }

        /*
         * Replaced wholesale, like the platform copy's, so an existing person's conversation follows
         * the package on the next boot: a channel that gained the 分身 gains it here, one that lost a
         * coworker loses it. The 分身 is this person's own, resolved here because this is the only
         * place that knows whose copy of the channel it is.
         */
        const answeredBy = channel.avatar
          ? [...channel.permittedAgents, avatarId]
          : channel.permittedAgents;
        await database
          .delete(channelAgents)
          .where(eq(channelAgents.channelId, channelId));
        if (answeredBy.length) {
          await database.insert(channelAgents).values(
            answeredBy.map((agentId) => ({
              channelId,
              agentId,
            })),
          );
        }

        await database
          .insert(channelMemberships)
          .values({ channelId, userId, tenantId: userId })
          .onConflictDoNothing();

        /*
         * The thread this conversation's history lives in.
         *
         * Not optional decoration: the channel read path inner-joins this row, so a channel without
         * one is invisible to the very person it belongs to -- 404 on open and absent from the list,
         * which is how "the package seeded the channels" could be true while nobody saw any of them.
         * The primary key is (person, channel), so `onConflictDoNothing` keeps the first thread across
         * reboots rather than minting a new one and orphaning the history.
         */
        await database
          .insert(intelligenceChannelMappings)
          .values({
            channelId,
            userId,
            tenantId: userId,
            threadId: randomUUID(),
          })
          .onConflictDoNothing();
      }

      /*
       * The skills `avatar:` gives this person's 分身, written the way the catalogue Bots' are: under the
       * package's mark, every grant it made last time taken back first, so a package that stops giving
       * one takes it back. Only its own -- a grant the person or an administrator made carries their id
       * and survives, and an existing one keeps that credit. Named by the row this package seeded, so a
       * slug somebody else's skill already holds is not handed to the 分身 under the package's name.
       */
      await database
        .delete(pluginGrants)
        .where(
          and(
            eq(pluginGrants.kind, "skill"),
            eq(pluginGrants.agentId, avatarId),
            eq(pluginGrants.grantedBy, PACKAGE_GRANT),
          ),
        );
      const avatarTenant = avatarTenants.get(userId);
      if (synced.avatarSkillIds.length > 0 && avatarTenant) {
        await database
          .insert(pluginGrants)
          .values(
            synced.avatarSkillIds.map((ref) => ({
              kind: "skill",
              ref,
              agentId: avatarId,
              grantedBy: PACKAGE_GRANT,
              tenantId: avatarTenant,
            })),
          )
          .onConflictDoUpdate({
            target: [pluginGrants.kind, pluginGrants.ref, pluginGrants.agentId],
            set: { updatedAt: new Date() },
          });
      }
    });
  }

  return synced.deploymentPackage;
}

/**
 * What this deployment calls itself when `DEPLOYMENT_ID` is unset: the package's tenant id, unless
 * the deployment was set up under one of the package's former ids, in which case that one.
 *
 * The name goes into every thread id the deployment mints (channels/thread-identity.ts) and into the
 * vendor identity of an account made Shared, so it has to outlive a change of package id. Read from the
 * former package rows the synchronise keeps, in the order the package lists them.
 *
 * `digest` is what a thread id's fingerprint is cut from. It is the SHA-256 of `name`, except where
 * the package row itself was changed in the database (v0.2.16's migration 0240 changed the bundled
 * package's id): that row keeps the digest of the name the deployment had before, and new threads go on carrying the prefix
 * the old ones have. A former row named in `formerTenantIds` still wins, as it did before.
 */
export async function deploymentNameOf(
  database: Database,
  tenantPackage: Pick<TenantPackage, "tenantId" | "formerTenantIds">,
): Promise<{ name: string; digest: Buffer }> {
  /*
   * In the catalogue's own `system` frame, as the synchronise writes these rows: asked once at boot,
   * where there is no frame, and every statement needs one (G01-E). `deployment_packages` is exempt
   * from row-level security (migration 0062), so the frame decides nothing about which rows answer.
   */
  const formerIds = tenantPackage.formerTenantIds;
  const rows = await runAsTenant(SYSTEM_TENANT, () =>
    database
      .select({
        tenantId: deploymentPackages.tenantId,
        formerNameDigest: deploymentPackages.formerNameDigest,
      })
      .from(deploymentPackages)
      .where(
        inArray(deploymentPackages.tenantId, [
          tenantPackage.tenantId,
          ...formerIds,
        ]),
      ),
  );
  const present = new Set(rows.map((row) => row.tenantId));
  const former = formerIds.find((id) => present.has(id));
  if (former !== undefined)
    return { name: former, digest: deploymentDigestOf(former) };
  const stored = rows.find(
    (row) => row.tenantId === tenantPackage.tenantId,
  )?.formerNameDigest;
  return {
    name: tenantPackage.tenantId,
    digest:
      stored && /^[0-9a-f]{64}$/.test(stored)
        ? Buffer.from(stored, "hex")
        : deploymentDigestOf(tenantPackage.tenantId),
  };
}

export function createPackageStatusReader(
  database: Database,
): PackageStatusReader {
  return {
    active: async () => {
      const [tenantPackage] = await database
        .select()
        .from(deploymentPackages)
        .orderBy(desc(deploymentPackages.loadedAt))
        .limit(1);
      return tenantPackage
        ? {
            tenantId: tenantPackage.tenantId,
            sourcePath: tenantPackage.sourcePath,
            checksum: tenantPackage.checksum,
            loadedAt: tenantPackage.loadedAt.toISOString(),
          }
        : null;
    },
  };
}

/**
 * Retire one person's copies of the conversations a package stopped declaring (all of them when
 * `kept` is empty).
 *
 * A copy nobody used goes, as before: a menu entry that opens on a thread nobody seeds again. A copy
 * that holds this person's own data -- an uploaded file, or history: every copy is seeded with a
 * thread mapping, but the `threads` row behind it only exists once somebody has talked there -- is set aside
 * instead: its package id is cleared, which makes it an ordinary conversation of theirs that no later
 * sweep touches. Deleting it would cascade into `attachments` and `intelligence_channel_mappings` and
 * lose what the person put there, which withdrawing a template from the package must never do.
 */
async function retirePersonPackageChannels(
  database: Database,
  userId: string,
  packageId: string,
  kept: string[],
): Promise<void> {
  const retired = and(
    eq(channelTable.tenantId, userId),
    eq(channelTable.packageId, packageId),
    kept.length > 0 ? notInArray(channelTable.id, kept) : undefined,
  );
  const used = or(
    sql`exists (select 1 from ${attachmentTable} where ${attachmentTable.channelId} = ${channelTable.id})`,
    sql`exists (select 1 from ${intelligenceChannelMappings} join ${threadTable} on ${threadTable.id} = ${intelligenceChannelMappings.threadId} where ${intelligenceChannelMappings.channelId} = ${channelTable.id})`,
  );
  await database
    .update(channelTable)
    .set({ packageId: null, updatedAt: new Date() })
    .where(and(retired, used));
  await database.delete(channelTable).where(retired);
}
