/**
 * Whether a coworker can be given work right now, and if not, why (settings consolidation §5.5,
 * server exception 1): `GET /api/agents/:agentId/readiness`.
 *
 * Read-only and decided by the run's own judgment, not a copy of it: the model and the allowlist come
 * from `judgeRunModel` (admin/gate.ts), the switch from the same `capabilityFor("useBots")` the gate
 * asks, the binding from `bindingRefsFor` (models/runtime-resolver.ts), and an external employee's
 * computer from the same presence read the workbench shows. Nothing is written: no usage row, no
 * audit row, and no call to a model provider. A library model's health is the last connection test a
 * person ran (`model_registry.last_test_*`), never a fresh probe, which would be billed and may be
 * rate-limited.
 *
 * The order is the run's: first whether there is anything to run on, then whether it answers, then
 * whether it may be used, last where it runs (§5.5).
 *
 * `device_offline` is in the vocabulary but never answered. A built-in coworker in device mode
 * (`TENANT_RUNTIME=device`) talks to its model from this server; only its computer actions go to the
 * person's paired machine, and an action for a machine that is away is queued and run when it
 * reconnects (devices/selection.ts). Nothing in the run path refuses a run because a machine is
 * offline, so saying so here would disagree with the run.
 *
 * `no_credential` (F03) is a built-in coworker the run would refuse before it calls anything: no binding
 * with its own key, and the deployment has neither a plan nor a key for its default model. The run, the
 * turn's pre-flight and this route ask the same `models/run-credential.ts`, so a fresh deployment with no
 * key no longer says "可以派活" and then fails the first message.
 *
 * `plan_locked` is in the vocabulary but never answered either, for the same reason. A plan without
 * `customModels` stops a person adding a model of their own (`POST /api/models`), but the run does not
 * read the plan for a library binding (`bindingsFor` in models/runtime-resolver.ts asks only whether
 * the entry is enabled, keyed and the tenant's): after a downgrade the bound library model still runs,
 * so calling it blocked here would disagree with the run.
 */
import { eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { enterpriseControls } from "../admin/controls";
import { judgeRunModel, type RunModelJudgment } from "../admin/gate";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { modelRegistry } from "../db/schema";
import {
  type DeploymentCredential,
  hasUsableBinding,
  resolveModelCredential,
} from "../models/run-credential";
import { bindingRefsFor, boundModelName } from "../models/runtime-resolver";
import type { AgentPresenceReader } from "./presence";
import type { AgentProfileStore } from "./profile-store";
import type { AgentActor } from "./profile-types";

export type ReadinessModelSource =
  | "deployment_default"
  /** 员工设置里选的部署目录里的模型（不是部署默认的那个设置）。 */
  | "deployment_model"
  | "model_library"
  | "platform_pool"
  | "conversation"
  | "remote";

export type ReadinessReason =
  | "no_model"
  /** 内置员工这一轮没有可用的模型凭据：没绑定带密钥的模型，部署也没有密钥或套餐（F03）。 */
  | "no_credential"
  | "key_rejected"
  | "provider_unavailable"
  | "not_allowed"
  | "plan_locked"
  | "device_offline"
  | "capability_off"
  | "remote_offline";

export type AgentReadiness = {
  agentId: string;
  kind: "built_in" | "remote";
  /** 远程为 null */
  model: string | null;
  source: ReadinessModelSource;
  deploymentDefault: string | null;
  /** 只对模型库条目 */
  lastTest: {
    at: string;
    ok: boolean;
    status: number | null;
    reason: string | null;
  } | null;
  verdict: "ready" | "untested" | "blocked" | "remote";
  /** verdict 为 blocked 时必有 */
  reason: ReadinessReason | null;
};

export type ReadinessDeps = {
  /** `get(actor, id)` is the rule the roster and `canRunAgent` apply: unreadable is 404. */
  agentProfileStore: Pick<AgentProfileStore, "get">;
  database: Database;
  /**
   * The workbench's presence read (agents/presence.ts), whose "offline" for an external employee is
   * the same reachability the turn queue uses. Absent, an external employee is never offline here.
   */
  presence?: AgentPresenceReader;
  /** The running enterprise controls; a test may pass its own. Defaults to {@link enterpriseControls}. */
  controls?: () => ReturnType<typeof enterpriseControls>;
  /**
   * Where the deployment default model's credential comes from, as the run reads it (F03): the plan
   * and the key `resolveRuntimeModelApiKey` resolves. With it, a built-in coworker the run would refuse
   * for want of a credential is `no_credential` (`models/run-credential.ts`, the same judgment the
   * run and the turn's pre-flight make). Absent (a unit assembly), the credential is not asked.
   */
  modelCredential?: DeploymentCredential;
};

const blocked = (reason: ReadinessReason) =>
  ({ verdict: "blocked", reason }) as const;

/** `null` when this person may not see the coworker, exactly as the store answers. */
export async function judgeReadiness(
  deps: ReadinessDeps,
  actor: AgentActor,
  agentId: string,
): Promise<AgentReadiness | null> {
  const profile = await deps.agentProfileStore.get(actor, agentId);
  if (!profile) return null;
  const controls = (deps.controls ?? enterpriseControls)();
  const deploymentDefault = controls?.deps.builtInModel ?? null;

  /*
   * With the controls installed, the gate's own judgment says whether this runs here and on what.
   * Without them (a unit assembly, a script) the gate lets every run through, so the switch and the
   * allowlist are not asked, and the deployment's model is not known here.
   */
  const judgment: RunModelJudgment | null = controls
    ? await judgeRunModel(controls, actor.id, agentId, null)
    : null;
  const builtIn = judgment ? judgment.builtIn : profile.type === "built_in";
  const useBots = controls
    ? await controls.capabilityFor(actor.id, "useBots")
    : true;

  if (!builtIn) {
    // 1. the switch; 2. a remote coworker chooses its own model, so only whether it can be reached.
    // Its computer is asked about only when the switch lets it run at all.
    const offline =
      useBots &&
      profile.type === "device_acp" &&
      deps.presence !== undefined &&
      (await deps.presence.read(actor, [agentId])).some(
        (presence) =>
          presence.agentId === agentId && presence.status === "offline",
      );
    return {
      agentId,
      kind: "remote",
      model: null,
      source: "remote",
      deploymentDefault,
      lastTest: null,
      ...(!useBots
        ? blocked("capability_off")
        : offline
          ? blocked("remote_offline")
          : { verdict: "remote", reason: null }),
    };
  }

  // 3. What the run will be bound to, by the runtime's own decision.
  const binding =
    (await bindingRefsFor(deps.database, [agentId])).get(agentId) ?? null;
  const source: ReadinessModelSource =
    binding?.kind === "library"
      ? "model_library"
      : binding?.kind === "pool"
        ? "platform_pool"
        : profile.deploymentModel &&
            judgment?.model?.endsWith(`/${profile.deploymentModel}`)
          ? // Its own setting names one of the deployment's models, and the run will speak it.
            "deployment_model"
          : profile.modelRef ||
              profile.platformModelRef ||
              profile.deploymentModel
            ? // Bound, but the binding no longer holds: the run falls back to the deployment's model.
              "deployment_default"
            : // Unbound: the conversation's pick, else the deployment's, which is what is judged here.
              "conversation";
  const model = judgment
    ? (judgment.model ?? null)
    : binding
      ? await boundModelName(deps.database, agentId)
      : null;

  const library =
    binding?.kind === "library"
      ? (
          await deps.database
            .select({
              lastTestAt: modelRegistry.lastTestAt,
              lastTestOk: modelRegistry.lastTestOk,
              lastTestStatus: modelRegistry.lastTestStatus,
              lastTestReason: modelRegistry.lastTestReason,
            })
            .from(modelRegistry)
            .where(eq(modelRegistry.id, binding.modelRef))
            .limit(1)
        )[0]
      : undefined;
  const lastTest =
    library?.lastTestAt && library.lastTestOk !== null
      ? {
          at: library.lastTestAt.toISOString(),
          ok: library.lastTestOk,
          status: library.lastTestStatus,
          reason: library.lastTestReason,
        }
      : null;

  /*
   * Whether the run would have anything to call the model with: the binding (which carries its own
   * key), the deployment's plan, or the deployment's key. Read only once nothing earlier blocks it.
   */
  // The binding could not be read and the run falls back to the deployment's model (F03 复核).
  let fellBack = false;
  const credentialMissing = async () => {
    const credential = deps.modelCredential;
    if (credential === undefined) return false;
    const bound =
      binding !== null &&
      (await hasUsableBinding(deps.database, agentId, credential).catch(
        async (error) => {
          /*
           * The binding could not be read just now. The run falls back to the deployment's model on the
           * same failure, so with a plan or a key the answer is still known; without one it is not, and
           * the route says it couldn't check (F03 复核).
           */
          if ((await resolveModelCredential(credential, false)) !== null) {
            fellBack = true;
            return false;
          }
          throw error;
        },
      ));
    return (await resolveModelCredential(credential, bound)) === null;
  };

  const verdict = async (): Promise<
    Pick<AgentReadiness, "verdict" | "reason">
  > => {
    if (!useBots) return blocked("capability_off");
    // Known only with the controls, which hold the deployment's model.
    if (judgment && !model) return blocked("no_model");
    if (judgment && !judgment.allowed) return blocked("not_allowed");
    if (await credentialMissing()) return blocked("no_credential");
    if (fellBack || source !== "model_library")
      return { verdict: "ready", reason: null };
    if (!lastTest) return { verdict: "untested", reason: null };
    if (lastTest.ok) return { verdict: "ready", reason: null };
    if (lastTest.status === 401 || lastTest.status === 403)
      return blocked("key_rejected");
    // 503, 429 and no answer at all, as the brief names them. Any other failure (400, 404, 500...) is
    // put here too, by this file's own judgment beyond the brief: the provider did not serve the model,
    // and testing again is the next step. The screen shows `lastTest.reason` beside it.
    return blocked("provider_unavailable");
  };

  const decided = await verdict();
  // Fallen back, the run uses the deployment's model this moment: say that, not the library's.
  return {
    agentId,
    kind: "built_in",
    model: fellBack ? deploymentDefault : model,
    source: fellBack ? "deployment_default" : source,
    deploymentDefault,
    lastTest: fellBack ? null : lastTest,
    ...decided,
  };
}

export function createReadinessRoutes(
  deps: ReadinessDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.get("/:agentId/readiness", requireUser, async (context) => {
    const agentId = context.req.param("agentId");
    if (!agentId.trim())
      return context.json({ error: "A Bot id is required." }, 400);
    let readiness: AgentReadiness | null;
    try {
      readiness = await judgeReadiness(deps, context.var.actor, agentId);
    } catch (error) {
      // As the gate: a switch that cannot be read is not a yes. Never log the value itself.
      console.error(
        JSON.stringify({
          type: "agent-readiness-failed",
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      return context.json(
        { error: "Couldn't check whether this Bot can work right now." },
        503,
      );
    }
    if (!readiness)
      return context.json({ error: "Couldn't find that Bot." }, 404);
    return context.json(readiness);
  });
  return routes;
}
