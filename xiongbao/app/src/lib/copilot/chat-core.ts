// Subpath import rather than the full `/v2` barrel: `tasks.$taskId.tsx` keeps `artifact.ts` →
// `activity.ts` → this file reachable from the router entry, and the full barrel pulls the entire agent UI,
// A2UI web components and Streamdown into the initial bundle before sign-in.
import { useCopilotKit as useChatRuntime } from "@copilotkit/react-core/v2/context";

/** The core the page's chat runs on: its agents, starting and stopping a turn, what a turn does. */
export function useChatCore() {
  const { copilotkit: copilotCore } = useChatRuntime();
  return copilotCore;
}
