/**
 * Every request that only ends work or switches it off, written out by hand on purpose: what the guard
 * lets through before the terms are agreed to (`src/legal/holding-back.ts`) is checked against this, and
 * the real server is asked each one, so an address that moves is noticed.
 */
const ID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

type Ask = readonly [method: string, path: string, body?: unknown];

export const ENDS_WORK: readonly Ask[] = [
  // Too long to be a conversation's: the real server then says so, where an ordinary one answers 204.
  ["POST", `/api/threads/${"t".repeat(400)}/stopped`],
  ["DELETE", `/api/channels/${ID}`],
  ["POST", `/api/bots/${ID}/pause`],
  ["POST", `/api/bots/${ID}/activity/handoffs/stop`, { id: OTHER }],
  ["POST", `/api/bots/${ID}/follow-ups/cancel`, { id: OTHER }],
  ["POST", `/api/agents/external/${ID}/turns/${OTHER}/cancel`],
  ["DELETE", `/api/routines/${ID}`],
  ["PUT", `/api/routines/${ID}/enabled`, { enabled: false }],
  ["DELETE", `/api/automations/${ID}`],
  ["PUT", `/api/automations/${ID}/enabled`, { enabled: false }],
  ["DELETE", `/api/automations/${ID}/triggers/${OTHER}`],
  [
    "PUT",
    `/api/automations/${ID}/triggers/${OTHER}/enabled`,
    { enabled: false },
  ],
  ["POST", `/api/responsibilities/${ID}/pause`],
  ["POST", `/api/responsibilities/${ID}/complete`],
  ["DELETE", `/api/responsibilities/triggers/${ID}`],
  ["PUT", `/api/responsibilities/triggers/${ID}/enabled`, { enabled: false }],
  ["DELETE", `/api/responsibilities/sources/github/${ID}`],
  ["DELETE", `/api/proactive/settings/${ID}`],
  ["PATCH", `/api/proactive/settings/${ID}`, { enabled: false }],
  ["POST", `/api/proactive/suggestions/${ID}/dismiss`],
  ["POST", `/api/approvals/questions/${ID}/dismiss`],
  ["PUT", `/api/agents/${ID}/heartbeat`, { enabled: false }],
  ["DELETE", `/api/board-cards/${ID}`],
  ["POST", `/api/tasks/${ID}/cancel`],
  ["POST", `/api/group-pipelines/runs/${ID}/abort`],
  ["POST", `/api/wakerflows/${ID}/generate/cancel`, { requestId: OTHER }],
  ["POST", `/api/wakerflows/${ID}/runs/${OTHER}/abort`],
  ["DELETE", `/api/devices/${ID}`],
  ["POST", "/api/devices/cards", { said: "later" }],
  ["POST", "/api/devices/pair/cancel", { code: "bad" }],
  ["POST", "/api/devices/pair/cancel-pending", { confirmAll: true }],
  ["POST", `/api/computers/${ID}/computers/stop`],
  ["POST", "/api/host-access/stop"],
  ["DELETE", `/api/host-access/grants/${ID}`],
];

/** The same, for an admin: somebody else's work. */
export const ADMIN_ENDS_WORK: readonly Ask[] = [
  ["DELETE", `/api/agents/${ID}`],
  ["POST", `/api/admin/people/${ID}/access`, { revoked: true }],
  ["POST", `/api/platform/tenants/${ID}/suspend`],
  ["POST", `/api/admin/enterprise/people/${ID}/terminate-computers`],
  [
    "POST",
    "/api/computers/fleet",
    { action: "stop", computer: `person:${ID}`, botId: OTHER },
  ],
];

/** What looks like one of them and starts work, answers a Bot, or loosens something. */
export const STILL_WAITS: readonly Ask[] = [
  // Every switch above, the other way or with something beside it.
  ...[...ENDS_WORK, ...ADMIN_ENDS_WORK].flatMap(([method, path, body]) => {
    const field = body && Object.keys(body)[0];
    if (field !== "enabled" && field !== "revoked") return [];
    return [
      [method, path, { [field]: field === "enabled" }],
      [method, path, { ...(body as object), checklist: "more" }],
      [method, path, { [field]: "false" }],
      [method, path, [false]],
      [method, path],
    ] as const satisfies readonly Ask[];
  }),
  ["POST", `/api/tasks/${ID}/reassign`, { agentId: OTHER }],
  ["POST", `/api/tasks/${ID}/nudge`],
  ["POST", `/api/tasks/${ID}/return`, { reason: "again" }],
  ["POST", `/api/routines/${ID}/run`],
  ["POST", `/api/automations/${ID}/run`],
  ["PATCH", `/api/automations/${ID}`, { enabled: false }],
  ["POST", `/api/responsibilities/${ID}/resume`],
  ["POST", `/api/responsibilities/${ID}/run`],
  ["POST", `/api/proactive/settings/${ID}/run`],
  ["POST", `/api/bots/${ID}/resume`],
  ["POST", `/api/bots/${ID}/reset`],
  ["POST", `/api/approvals/${ID}/decision`, { decision: "deny" }],
  ["POST", `/api/approvals/questions/${ID}/respond`, { answer: "no" }],
  ["POST", `/api/proactive/suggestions/${ID}/start`],
  ["POST", `/api/sign-in-requests/${ID}/cancel`],
  ["DELETE", `/api/approvals/rules/${ID}`],
  ["POST", "/api/computers/fleet", { computer: `person:${ID}` }],
  [
    "POST",
    "/api/computers/fleet",
    { action: "reset", computer: `person:${ID}` },
  ],
  [
    "POST",
    "/api/computers/fleet",
    { action: "stop", computer: `person:${ID}`, image: "new" },
  ],
  ["POST", "/api/board-cards", { title: "more" }],
  ["POST", `/api/computers/${ID}/control/release`],
  ["POST", `/api/computers/${ID}/computers/reset`],
  ["POST", `/api/group-pipelines/runs/${ID}/resume`],
  ["POST", `/api/wakerflows/${ID}/runs/${OTHER}/retry`],
  ["POST", `/api/platform/tenants/${ID}/restore`],
  // Only explicit cancellation of own unused pairing codes is open before consent.
  ["POST", "/api/devices/pair"],
  ["POST", "/api/devices/pair/status", { code: "ABCD1234" }],
  ["POST", "/api/devices/pair/cancel-pending"],
  ["POST", "/api/devices/pair/cancel-pending", {}],
  ["POST", "/api/devices/pair/cancel-pending", { confirmAll: false }],
  ["POST", "/api/devices/pair/cancel-pending", { confirmAll: "true" }],
  [
    "POST",
    "/api/devices/pair/cancel-pending",
    { confirmAll: true, code: "ABCD1234" },
  ],
  ["POST", "/api/devices/pair/cancel-pending", [true]],
  // Another method, or one step further, is another request.
  ["POST", `/api/devices/${ID}`],
  ["PUT", `/api/devices/${ID}/apps/notes/trust`, { trusted: false }],
  ["DELETE", `/api/channels/${ID}/bots`, { agentIds: [OTHER] }],
  ["DELETE", `/api/routines/${ID}/enabled`],
];
