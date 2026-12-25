import type { BeginWork } from "./busy";
import type { ActionOutcome, RunnerAction } from "./execute";
import type { createActionJournal } from "./journal";

/**
 * Ephemeral server-side delivery verification probes (`T-03`): read-only, non-durable, and given a
 * fresh key per check. Bypassing the SQLite action journal prevents routine file checks (especially
 * Base64 payloads from `files.read_bytes`) from causing unbounded disk growth on the user's machine.
 */
const EPHEMERAL_PROBE_ACTIONS = new Set(["files.stat", "files.read_bytes"]);

/** Cancellation refers to the same durable action key as dispatch, including across reconnects. */
export function createRunnerDispatcher(
  journal: ReturnType<typeof createActionJournal>,
  execute: (action: RunnerAction) => Promise<ActionOutcome>,
  /** Told when an action starts, and by what it returns when that action is over (busy.ts). */
  beginWork?: BeginWork,
) {
  const controllers = new Map<string, AbortController>();
  return async (
    scope: string,
    frame: Record<string, unknown>,
    send: (frame: Record<string, unknown>) => void,
  ) => {
    const key = typeof frame.key === "string" ? frame.key : "";
    const identity = JSON.stringify([scope, key]);
    if (frame.type === "cancel") {
      controllers.get(identity)?.abort();
      return;
    }
    if (frame.type !== "action" || typeof frame.id !== "string") return;
    const actionName = String(frame.action ?? "");
    const isProbe = EPHEMERAL_PROBE_ACTIONS.has(actionName);
    const controllerKey =
      isProbe && !key ? JSON.stringify([scope, "id", frame.id]) : identity;
    const existing = controllers.get(controllerKey);
    const controller = existing ?? new AbortController();
    if (!existing) controllers.set(controllerKey, controller);
    const endWork = beginWork?.();
    try {
      let outcome: ActionOutcome;
      if (isProbe) {
        try {
          outcome = await execute({
            action: actionName,
            payload: frame.payload,
            signal: controller.signal,
          });
        } catch (error) {
          outcome = {
            ok: false,
            error:
              error instanceof Error && error.message
                ? error.message
                : "The file probe failed on this machine.",
          };
        }
      } else {
        outcome = await journal.execute(
          scope,
          key,
          { action: actionName, payload: frame.payload },
          (action) => execute({ ...action, signal: controller.signal }),
        );
      }
      send({ type: "result", id: frame.id, ...outcome });
    } finally {
      endWork?.();
      if (!existing && controllers.get(controllerKey) === controller)
        controllers.delete(controllerKey);
    }
  };
}
