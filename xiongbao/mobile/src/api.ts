import { authClient, serverUrl } from "./auth";
import { CONSENT_REFUSED_MESSAGE, isConsentRefusal } from "./consent";

/** The server said no: the sentence to show, and the status for a screen that answers one differently. */
export class RequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let consentRefused: (() => void) | undefined;
/** Runs `listener` when a request is refused because the published terms changed. Returns how to stop. */
export function onConsentRefused(listener: () => void) {
  consentRefused = listener;
  return () => {
    if (consentRefused === listener) consentRefused = undefined;
  };
}

export async function api<T>(
  path: string,
  input?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  if (!path.startsWith("/api/")) throw new Error("Use a 熊宝 API path.");
  const cookie = await authClient.getCookie();
  const response = await fetch(`${serverUrl}${path}`, {
    method: input?.method,
    credentials: "omit",
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(input?.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    ...(input?.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    signal: input?.signal,
  });
  if (response.status === 204) return undefined as T;
  // Read as text first: a proxy's HTML error page is not JSON, and `json()` would throw a
  // SyntaxError that hides the HTTP status.
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    if (!response.ok) throw new Error(`Request failed (${response.status}).`);
    throw new Error(`Unreadable response (${response.status}).`);
  }
  if (!response.ok) {
    if (isConsentRefusal(body)) {
      consentRefused?.();
      throw new RequestError(CONSENT_REFUSED_MESSAGE, response.status);
    }
    throw new RequestError(
      body &&
        typeof body === "object" &&
        "error" in body &&
        typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`,
      response.status,
    );
  }
  return body as T;
}
/** `GET /api/legal`: who publishes the terms and the privacy policy, and the version in force. */
export type LegalSummary =
  | { published: false }
  | {
      published: true;
      version: string;
      /** Sent back as it came when the person agrees: it changes with the texts, even under one version. */
      revision: string;
      effectiveDate: string;
      operator: { name: string };
    };
export type Conversation = {
  id: string;
  name: string;
  agentIds: string[];
  active: boolean;
};
export type TranscriptMessage = {
  id: string;
  role: string;
  content?: string | unknown[];
  toolCalls?: unknown[];
};
export type ApprovalInbox = {
  requests: {
    id: string;
    botId?: string;
    toolRef?: string;
    status: string;
    effect?: string;
    scope?: string;
    preview?: unknown;
    action?: {
      botId: string;
      toolRef: string;
      effect: string;
      scope: string;
      args: unknown;
      target?: unknown;
      /**
       * Why it asked. A check-in task's approval (`source` "task") offers no standing rule;
       * 删除类（`destructive_tool`）和对外发送（`outbound_send`）底线问的也只能「允许一次」。
       */
      policy?: {
        behaviour?: string;
        source: string;
        reason: string;
        closed?: boolean;
      };
    };
  }[];
  questions?: {
    id: string;
    question: string;
    why?: string;
    botId: string;
    channelId?: string;
  }[];
};
/** A Bot as `GET /api/agents` returns it. */
export type Bot = {
  id: string;
  name: string;
  title?: string;
  roleDescription?: string;
  mine: boolean;
  canManage: boolean;
};
export type BotLifecycle = { paused: boolean; pausedAt: string | null };
/**
 * Something a Bot's check-in found that needs the person, as `GET /api/proactive/suggestions` lists
 * it (open ones only). `detail` says why it was raised; `sourceApp` is the app it was read in.
 */
export type CheckInItem = {
  id: string;
  agentId: string;
  title: string;
  detail: string;
  sourceApp: string | null;
  sourceLink: string | null;
  createdAt: string;
};
/** What `POST /api/proactive/suggestions/:id/start` made of an item: a task in its own conversation. */
export type StartedItem = { task: { id: string; channelId: string } };
export type TaskStatus =
  | "needs_input"
  | "working"
  | "resolved"
  | "failed"
  | "ready_for_review";
/** A task started from an item, as `GET /api/tasks` lists it. */
export type BotTask = {
  id: string;
  agentId: string;
  channelId: string;
  title: string;
  status: TaskStatus;
  /** Why its turn couldn't finish, while failed. */
  failure: string | null;
  /** The last thing said in its conversation. */
  next: string | null;
  updatedAt: string;
};
export type RoutineStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting";
export type Routine = {
  id: string;
  agentId: string;
  /** Display text from the server; never parsed here. */
  schedule: string;
  timezone: string;
  instruction: string;
  channel: { id: string; name: string | null; gone: boolean };
  enabled: boolean;
  nextRunAt: string;
  lastRun: { status: RoutineStatus | null; at: string | null } | null;
};
export type RoutineRun = {
  id: string;
  status: RoutineStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};
export type Memory = {
  id: string;
  content: string;
  provenance: string;
  enabled: boolean;
  reviewState: "unreviewed" | "confirmed" | "edited";
  formedBy: "person" | "import" | "bot";
  updatedAt: string;
};
export type RuleBehaviour = "allow" | "pre_approved" | "ask" | "hand_off";
export const BEHAVIOUR_LABELS: Record<RuleBehaviour, string> = {
  allow: "Take action without asking",
  pre_approved: "Take action if pre-approved",
  ask: "Ask before taking action",
  hand_off: "Hand off to you",
};
export type ApprovalRule = {
  id: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
export type ApprovalSettings = {
  enabled: boolean;
  rules: ApprovalRule[];
  teamRules: ApprovalRule[];
  preferences?: { enabled: boolean; autoReview: boolean };
  team?: { enforceAutoReview: boolean; customRulesEnabled: boolean };
};
export type GrantedPlugins = {
  tools: { ref: string; description: string }[];
  skills: { slug: string; title: string; summary: string }[];
};
export type SkillSummary = { slug: string; title: string; summary: string };
/** Who drives a Bot's computer, as `GET /api/computers/:botId/control` answers. */
export type ControlState = {
  holder: "bot" | "human";
  requested: boolean;
  reason?: string;
  transitioning: boolean;
  request?: { id: string; status: string; reason: string };
  secretWanted?: string;
};
export type Screenshot = {
  base64: string;
  width: number;
  height: number;
  url?: string;
};
