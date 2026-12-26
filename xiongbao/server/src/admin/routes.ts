/**
 * `/api/admin/enterprise`: the screen behind Admin > Enterprise controls.
 *
 * Every write is administrator-only, validated, saved with a NOTIFY (see settings-store.ts) and put
 * on the audit trail with who made it. `GET /me` is the one read any signed-in person may make: the
 * capabilities that apply to them, so the app can hide what they may not use.
 */
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { recordAuditEvent } from "../audit";
import type { AdminScope } from "../auth/admin-scope";
import { type AppVariables, requireAdmin } from "../auth/guards";
import { normalizeOrgGroups } from "../auth/org-groups";
import { scimStatus } from "../auth/scim";
import {
  hasIdentityProvider,
  revokeSessionsWithoutSso,
} from "../auth/sso-required";
import {
  DEFAULT_EGRESS_DESTINATIONS,
  parseEgressRules,
} from "../computer/policy-network";
import { mcpServers } from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { resolveLicenseState } from "../licensing/license";
import { parsePageLimit } from "../paging";
import { otelConfigured } from "../telemetry/otel";
import { capabilityFor, runAsTenant } from "../tenant/context";
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  DEFAULT_CAPABILITIES,
  isCapability,
} from "./capabilities";
import { ACTION_RECORD_RETENTION_DAYS, enterpriseControls } from "./controls";
import { parseMetricsDays, proactiveMetrics } from "./proactive-metrics";
import type { EnterpriseSettings } from "./settings-store";

/**
 * Strict readers for the two paged enterprise GETs, matching the shared `parsePageLimit`
 * rule every other paged list follows: a run of digits is clamped into range, anything
 * else is a 400 naming the parameter rather than a silently coerced page.
 *
 * `GET /models/usage?days=` used `Number(raw) || 30`, so `?days=abc`, `?days=12abc`
 * and `?days=` all quietly returned the 30-day view, and `?days=3.9` averaged a
 * fractional window. `GET /actions?limit=` did the same with the 100-row default.
 * Exported pure so the 400 paths are unit-tested without standing up the controls.
 */
export const ENTERPRISE_DAYS_ERROR =
  'Query parameter "days" must be a positive integer.';

export function parseEnterpriseDays(
  raw: string | null,
): { ok: true; days: number } | { ok: false; error: string } {
  if (raw === null || raw.trim() === "") return { ok: true, days: 30 };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed))
    return { ok: false, error: ENTERPRISE_DAYS_ERROR };
  return {
    ok: true,
    days: Math.min(Math.max(Number.parseInt(trimmed, 10), 1), 365),
  };
}

export function parseEnterpriseActionsLimit(
  raw: string | null,
): { ok: true; limit: number } | { ok: false; error: string } {
  const parsed = parsePageLimit(raw, 500);
  if (!parsed.ok) return parsed;
  return { ok: true, limit: parsed.limit ?? 100 };
}

const capabilityInput = z.strictObject({
  scopeKind: z.enum(["organization", "role", "group"]),
  scopeId: z.string().trim().max(200).default(""),
  capability: z.string(),
  allowed: z.boolean().nullable(),
});

const networkInput = z.strictObject({
  scopeKind: z.enum(["organization", "group"]),
  scopeId: z.string().trim().max(200).default(""),
  mode: z.enum(["allow_all", "defaults_plus_allowlist", "allowlist_only"]),
  rules: z.array(z.unknown()).max(5_000),
  locked: z.boolean().default(false),
  /**
   * Where the list came from when it was not typed: a sentence in plain English that the
   * deployment's model wrote as the list the admin then saved (admin/network-translate.ts). Recorded
   * with the save, as a boundary's and a team approval rule's are.
   */
  authoring: z
    .strictObject({
      source: z.literal("english"),
      text: z.string().trim().min(1).max(2_000),
    })
    .optional(),
});

const MODEL = z.string().trim().min(1).max(200);
const SERVER = z.string().trim().min(1).max(200);
const DAILY_RUNS_ERROR = "Enter a whole number of check-ins from 1 to 1440.";

const settingInputs: {
  [K in keyof EnterpriseSettings]: z.ZodType<EnterpriseSettings[K]>;
} = {
  ssoRequired: z.boolean(),
  actionRecording: z.boolean(),
  inactiveComputerDays: z.number().int().min(0).max(3650),
  modelAllowlist: z.strictObject({
    enabled: z.boolean(),
    models: z.array(MODEL).max(500),
  }),
  mcpAllowlist: z.strictObject({
    enabled: z.boolean(),
    servers: z.array(SERVER).max(500),
  }),
  modelSelection: z.boolean(),
  /*
   * At least one. Stopping check-ins altogether is the Check-ins switch, which tells the people it
   * covers that an admin turned them off; a cap of none would tell them their Bot used its day. At
   * most one a minute, the sweep's own pace.
   */
  proactiveDailyRuns: z
    .number({ error: DAILY_RUNS_ERROR })
    .int({ error: DAILY_RUNS_ERROR })
    .min(1, { error: DAILY_RUNS_ERROR })
    .max(1440, { error: DAILY_RUNS_ERROR }),
};

export function createEnterpriseAdminRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  /**
   * The admin capability (G01-E P7), mounted on the whole router: it grants nothing to anybody who
   * is not an administrator, so `/me` is unchanged. The cross-person reads below go through
   * `asAdminPlatform`. Absent (the router built on its own) they stay in the caller's frame.
   */
  adminScope?: Pick<AdminScope, "adminCapability" | "asAdminPlatform">,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);
  if (adminScope) routes.use("*", adminScope.adminCapability);

  const unavailable = (context: Context) =>
    context.json(
      { error: "Admin settings aren't available on this server." },
      503,
    );

  routes.get("/me", async (context) => {
    const controls = enterpriseControls();
    if (!controls) {
      return context.json({
        capabilities: DEFAULT_CAPABILITIES,
        enforced: false,
      });
    }
    return context.json({
      capabilities: await controls.capabilitiesFor(context.var.actor.id),
      enforced: true,
    });
  });

  /*
   * Everything below is for administrators. `GET /me` is registered above and answers without calling
   * `next`, so it never reaches this check, and nothing else is let past it: a path that merely ends in
   * `/me` (`PUT /settings/me`, `DELETE /network/me`) is a route parameter that happens to read `me`, and
   * letting it through would open every such write to members.
   */
  routes.use("*", async (context, next) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    return next();
  });

  routes.get("/", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    // Sequential: see the note in controls.ts about concurrent statements on one connection.
    const rows = await controls.store.capabilityRows();
    const settings = await controls.store.settings();
    const groups = await controls.store.groups();
    const network = await controls.store.networkPolicies();
    // In the administrator's own frame on purpose: the allowlist offers the servers this
    // deployment shares and the administrator's own, which RLS already answers here. A `platform`
    // read would add every person's private custom servers to a list meant for everybody.
    const serverRows = await controls.deps.database
      .select({
        id: mcpServers.id,
        catalogueKey: mcpServers.catalogueKey,
        tenantId: mcpServers.tenantId,
        title: mcpServers.title,
        url: mcpServers.url,
      })
      .from(mcpServers);
    /*
     * One entry per APP, keyed the way a tool call names it (`catalogue_key ?? id`), because that is
     * what the boundary is asked about: since G01-E a curated row is `team:<key>`, and saving its id
     * approved nothing a call could name. `rowIds` are the rows behind the app, so the screen can show
     * an allowlist saved before this (holding `team:<key>`) as approving `<key>`. The team's row gives
     * the title and URL where an app has several (an older admin-tenant row, a `system` one).
     */
    const servers = new Map<
      string,
      { id: string; title: string; url: string; rowIds: string[] }
    >();
    for (const row of [...serverRows].sort(
      (a, b) =>
        Number(b.tenantId === TEAM_TENANT) - Number(a.tenantId === TEAM_TENANT),
    )) {
      const app = row.catalogueKey ?? row.id;
      const entry = servers.get(app);
      if (entry) entry.rowIds.push(row.id);
      else
        servers.set(app, {
          id: app,
          title: row.title,
          url: row.url,
          rowIds: [row.id],
        });
    }
    return context.json({
      capabilities: CAPABILITIES.map((capability) => ({
        capability,
        ...CAPABILITY_LABELS[capability],
        default: DEFAULT_CAPABILITIES[capability],
        organization:
          rows.find(
            (row) =>
              row.scopeKind === "organization" && row.capability === capability,
          )?.allowed ?? null,
        roles: Object.fromEntries(
          rows
            .filter(
              (row) =>
                row.scopeKind === "role" && row.capability === capability,
            )
            .map((row) => [row.scopeId, row.allowed]),
        ),
        groups: Object.fromEntries(
          rows
            .filter(
              (row) =>
                row.scopeKind === "group" && row.capability === capability,
            )
            .map((row) => [row.scopeId, row.allowed]),
        ),
      })),
      settings,
      groups,
      network,
      defaultDestinations: DEFAULT_EGRESS_DESTINATIONS,
      mcpServers: [...servers.values()],
      builtInModel: controls.deps.builtInModel ?? null,
      scim: scimStatus(controls.deps.env ?? process.env),
      otel: { configured: otelConfigured(controls.deps.env ?? process.env) },
      actionRecordRetentionDays: ACTION_RECORD_RETENTION_DAYS,
    });
  });

  routes.put("/capabilities", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = capabilityInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success || !isCapability(parsed.data.capability)) {
      return context.json(
        { error: "Name a capability, a scope and true, false or null." },
        400,
      );
    }
    const input = parsed.data;
    if (input.scopeKind === "organization") input.scopeId = "";
    if (
      input.scopeKind === "role" &&
      !["admin", "user"].includes(input.scopeId)
    ) {
      return context.json({ error: 'A role is "admin" or "user".' }, 400);
    }
    if (input.scopeKind === "group" && !input.scopeId) {
      return context.json({ error: "Name the group." }, 400);
    }
    await controls.store.setCapability(input, context.var.actor.email);
    await controls.refresh();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "capability.changed",
      targetType: "capability",
      targetId: input.capability,
      actorUserId: context.var.actor.id,
      // The permission by its title, so the trail reads which switch without a lookup.
      payload: {
        ...input,
        title: isCapability(input.capability)
          ? CAPABILITY_LABELS[input.capability].title
          : input.capability,
        by: context.var.actor.email,
      },
    });
    return context.json({ saved: input });
  });

  routes.put("/settings/:key", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const key = context.req.param("key") as keyof EnterpriseSettings;
    const schema = settingInputs[key];
    if (!schema) return context.json({ error: "Unknown setting." }, 400);
    const raw = (await context.req.json().catch(() => null)) as {
      value?: unknown;
    } | null;
    const parsed = schema.safeParse(raw?.value);
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid value." },
        400,
      );
    }
    // Each of the two closes the other's way in, so with both on nobody could sign in.
    if (
      key === "ssoRequired" &&
      parsed.data === true &&
      controls.deps.accountOnly
    )
      return context.json(
        {
          error:
            "这里只留了熊宝账号登录，公司的单点登录是关着的，不能再要求必须用它。要改用单点登录，请先把 XIONGBAO_ACCOUNT_ONLY 设回 false 并重启。",
        },
        409,
      );
    // Requiring SSO with nothing to sign in through leaves only the break-glass addresses able to.
    if (
      key === "ssoRequired" &&
      parsed.data === true &&
      !(await hasIdentityProvider(controls.deps.database))
    )
      return context.json(
        {
          error:
            "Register an identity provider before requiring SSO, or nobody but the break-glass administrators can sign in.",
        },
        409,
      );
    const before = (await controls.store.settings())[key];
    await controls.store.setSetting(
      key,
      parsed.data as never,
      context.var.actor.email,
    );
    await controls.refresh();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "enterprise.setting_changed",
      targetType: "enterprise_setting",
      targetId: key,
      actorUserId: context.var.actor.id,
      payload: {
        setting: key,
        before,
        after: parsed.data,
        by: context.var.actor.email,
      },
    });
    // Sign-in is checked only when a session is made, so turning SSO-required on must end the
    // sessions made before it, or everyone already signed in another way stays in. Every time it is
    // saved on, not only on the change: a failed attempt is then put right by saving again.
    if (key === "ssoRequired" && parsed.data === true) {
      const ended = await revokeSessionsWithoutSso(
        controls.deps.database,
        controls.deps.initialAdminEmails ?? [],
        context.var.actor.id,
      );
      await recordAuditEvent(controls.deps.auditStore, {
        eventType: "auth.sessions_revoked",
        targetType: "enterprise_setting",
        targetId: key,
        actorUserId: context.var.actor.id,
        payload: { reason: "sso_required", ended },
      });
    }
    return context.json({ key, value: parsed.data });
  });

  routes.put("/network", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = networkInput.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        {
          error:
            parsed.error.issues[0]?.path[0] === "authoring"
              ? 'authoring must be { source: "english", text } with text of at most 2000 characters.'
              : (parsed.error.issues[0]?.message ?? "Invalid policy."),
        },
        400,
      );
    }
    const rules = parseEgressRules(parsed.data.rules);
    if (!rules.ok) return context.json({ error: rules.error }, 400);
    const { authoring, ...policy } = parsed.data;
    const input = {
      ...policy,
      scopeId: policy.scopeKind === "organization" ? "" : policy.scopeId,
      rules: rules.rules,
    };
    if (input.scopeKind === "group" && !input.scopeId) {
      return context.json({ error: "Name the group." }, 400);
    }
    await controls.store.setNetworkPolicy(input, context.var.actor.email);
    await controls.refresh();
    void controls.pushNetworkPolicies();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "network_policy.changed",
      targetType: "network_policy",
      targetId:
        input.scopeKind === "group" ? `group:${input.scopeId}` : "organization",
      actorUserId: context.var.actor.id,
      payload: {
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        mode: input.mode,
        locked: input.locked,
        ruleCount: input.rules.length,
        rules: input.rules,
        by: context.var.actor.email,
        ...(authoring ? { authoring } : {}),
      },
    });
    return context.json({ saved: input });
  });

  routes.delete("/network/:scopeKind", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const scopeKind = context.req.param("scopeKind");
    if (scopeKind !== "organization" && scopeKind !== "group") {
      return context.json({ error: "organization or group." }, 400);
    }
    const scopeId =
      scopeKind === "group" ? (context.req.query("group") ?? "") : "";
    const removed = await controls.store.removeNetworkPolicy(
      scopeKind,
      scopeId,
    );
    await controls.refresh();
    void controls.pushNetworkPolicies();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "network_policy.removed",
      targetType: "network_policy",
      targetId: scopeKind === "group" ? `group:${scopeId}` : "organization",
      actorUserId: context.var.actor.id,
      payload: { scopeKind, scopeId, removed, by: context.var.actor.email },
    });
    return context.json({ removed });
  });

  const runAsAdminPlatform = async <T>(
    context: Context<{ Variables: AppVariables }>,
    work: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; response: Response }> => {
    if (adminScope && capabilityFor(context.var.actor.id) !== "admin") {
      return {
        ok: false,
        response: context.json(
          { error: "Administrator access required." },
          403,
        ),
      };
    }
    const value = adminScope
      ? await adminScope.asAdminPlatform(context.var.actor, work)
      : await runAsTenant("platform", work);
    return { ok: true, value };
  };

  routes.get("/models/usage", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsedDays = parseEnterpriseDays(context.req.query("days") ?? null);
    if (!parsedDays.ok) {
      return context.json({ error: parsedDays.error }, 400);
    }
    const days = parsedDays.days;
    /*
     * Usage rows are filed under the tenant of the person whose run it was (#88), so the
     * deployment-wide view an administrator asks for here is read in the explicit platform frame,
     * as admin routes do (decision 2). `requireAdmin` above is what keeps it administrators-only.
     */
    const usage = await runAsAdminPlatform(
      context,
      async () =>
        [
          await controls.store.modelUsageSummary(days),
          await controls.store.recentModelUsage(50),
        ] as const,
    );
    if (!usage.ok) return usage.response;
    const [summary, recent] = usage.value;
    const emails = await controls.store.usersById([
      ...new Set(recent.flatMap((row) => (row.userId ? [row.userId] : []))),
    ]);
    return context.json({
      days,
      summary,
      recent: recent.map((row) => ({
        ...row,
        email: row.userId ? (emails.get(row.userId) ?? null) : null,
      })),
    });
  });

  routes.get("/actions", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsedLimit = parseEnterpriseActionsLimit(
      context.req.query("limit") ?? null,
    );
    if (!parsedLimit.ok) {
      return context.json({ error: parsedLimit.error }, 400);
    }
    const limit = parsedLimit.limit;
    // Every person's recorded actions, as `platform`: each row is stamped with the person whose Bot
    // acted, so the administrator's own frame showed only their own (G01-E P7).
    // A role removed since sign-in holds no capability: a 403, not a refused platform read.
    const actions = await runAsAdminPlatform(context, () =>
      controls.store.actions(limit),
    );
    if (!actions.ok) return actions.response;
    return context.json({ actions: actions.value });
  });

  routes.post("/people/:userId/terminate-computers", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const result = await controls.terminateMemberComputers(
      context.req.param("userId"),
      {
        id: context.var.actor.id,
        email: context.var.actor.email,
      },
    );
    return context.json(result);
  });

  routes.post("/computers/terminate-inactive", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const result = await controls.terminateInactiveComputers();
    return context.json(
      result ?? {
        stopped: [],
        skipped: "another server is sweeping, or the sweep is off",
      },
    );
  });

  const groupsBody = z.strictObject({
    groups: z.array(z.string().trim().min(1).max(128)).max(200),
  });

  routes.get("/license", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const seats = await runAsAdminPlatform(context, () =>
      controls.store.activeUserCount(),
    );
    if (!seats.ok) return seats.response;
    const state = resolveLicenseState(
      controls.deps.env ?? process.env,
      seats.value,
    );
    return context.json({ license: state });
  });

  routes.put("/members/:userId/groups", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = groupsBody.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid groups payload." },
        400,
      );
    }
    const userId = context.req.param("userId");
    const normalized = normalizeOrgGroups(parsed.data.groups);
    const updated = await runAsAdminPlatform(context, () =>
      controls.store.setMemberGroups(userId, normalized),
    );
    if (!updated.ok) return updated.response;
    if (!updated.value) {
      return context.json({ error: "Member not found." }, 404);
    }
    await controls.refresh();
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "member.groups_updated",
      targetType: "person",
      targetId: updated.value.id,
      actorUserId: context.var.actor.id,
      payload: {
        email: updated.value.email,
        groups: updated.value.groups,
        by: context.var.actor.email,
      },
    });
    return context.json({ member: updated.value });
  });

  routes.put("/channels/:channelId/allowed-groups", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsed = groupsBody.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid groups payload." },
        400,
      );
    }
    const channelId = context.req.param("channelId");
    const normalized = normalizeOrgGroups(parsed.data.groups);
    const updated = await runAsAdminPlatform(context, () =>
      controls.store.setChannelAllowedGroups(channelId, normalized),
    );
    if (!updated.ok) return updated.response;
    if (!updated.value) {
      return context.json({ error: "Channel not found." }, 404);
    }
    await recordAuditEvent(controls.deps.auditStore, {
      eventType: "channel.allowed_groups_changed",
      targetType: "channel",
      targetId: updated.value.id,
      actorUserId: context.var.actor.id,
      payload: {
        name: updated.value.name,
        allowedGroups: updated.value.allowedGroups,
        by: context.var.actor.email,
      },
    });
    return context.json({ channel: updated.value });
  });

  routes.get("/cost/by-group", async (context) => {
    const controls = enterpriseControls();
    if (!controls) return unavailable(context);
    const parsedDays = parseEnterpriseDays(context.req.query("days") ?? null);
    if (!parsedDays.ok) {
      return context.json({ error: parsedDays.error }, 400);
    }
    const summary = await runAsAdminPlatform(context, () =>
      controls.store.groupCostSummary(parsedDays.days),
    );
    if (!summary.ok) return summary.response;
    return context.json(summary.value);
  });

  return routes;
}

/**
 * `/api/admin/proactive`: the numbers behind Admin, Check-ins (`proactive-metrics.ts`). Admins only.
 * The switch and the daily cap it shows are enterprise controls, changed through the routes above
 * (`PUT /api/admin/enterprise/capabilities` with `proactive`, and
 * `PUT /api/admin/enterprise/settings/proactiveDailyRuns`), so they are audited like every other.
 */
export function createProactiveAdminRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  routes.get("/", async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const controls = enterpriseControls();
    if (!controls)
      return context.json(
        { error: "Admin settings aren't available on this server." },
        503,
      );
    const parsed = parseMetricsDays(context.req.query("days") ?? null);
    if (!parsed.ok) return context.json({ error: parsed.error }, 400);
    // Sequential: see the note in controls.ts about concurrent statements on one connection.
    const capabilityRows = await controls.store.capabilityRows();
    const admins = await controls.store.adminIds();
    const settings = await controls.store.settings();
    return context.json(
      await proactiveMetrics(controls.deps.database, {
        days: parsed.days,
        dailyRuns: settings.proactiveDailyRuns,
        capabilityRows,
        admins,
      }),
    );
  });

  return routes;
}
