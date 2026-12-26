/**
 * A run that calls no model: it replays events the server already decided (a device result, a
 * server notice, an answer a Bot already gave). The thread runner's "is there a model to call"
 * preflight (F03) is for turns that will call one; it does not apply to these, so a missing model
 * credential never holds back a result or a notice that needs none. The same goes for the run that
 * follows an external employee's turn already under way on its computer.
 */
const MODEL_FREE = Symbol.for("xiongbao.thread-run.model-free");

/** Mark an agent instance as one that never calls a model. */
export function markModelFree<T extends object>(agent: T): T {
  Object.defineProperty(agent, MODEL_FREE, { value: true });
  return agent;
}

/** Whether `agent` was marked by {@link markModelFree}. */
export function isModelFree(agent: unknown): boolean {
  return (
    typeof agent === "object" &&
    agent !== null &&
    (agent as Record<symbol, unknown>)[MODEL_FREE] === true
  );
}
