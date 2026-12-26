/**
 * What somebody who has not agreed to the terms in force may still do to the work they already have:
 * end it. Everything else that changes something waits for them (`auth/guards.ts`), and work that waited
 * is done once they agree (`gate.ts`), so without these the only way to be rid of it was to agree first.
 *
 * On the list goes what only ends or switches off. Left out on purpose:
 * - giving a task to somebody else (`/api/tasks/:id/reassign`): the new Bot starts on it. Cancelling the
 *   task is on the list instead;
 * - answering an approval, a question or a sign-in, also with "no": the Bot carries on from the answer,
 *   and nothing happens while it is not given. Putting a question aside is on the list, since nobody
 *   carries on from that;
 * - editing, resuming, running, giving the wheel back to a Bot, and resetting or updating a computer.
 */
const STOPS: readonly (readonly [method: string, path: string])[] = [
  // One conversation, and one Bot.
  ["DELETE", "/api/channels/:id"],
  ["DELETE", "/api/agents/:id"],
  ["POST", "/api/bots/:id/pause"],
  ["POST", "/api/bots/:id/activity/handoffs/stop"],
  ["POST", "/api/bots/:id/follow-ups/cancel"],
  ["POST", "/api/agents/external/:id/turns/:turn/cancel"],
  // What runs by itself.
  ["DELETE", "/api/routines/:id"],
  ["DELETE", "/api/automations/:id"],
  ["DELETE", "/api/automations/:id/triggers/:trigger"],
  ["POST", "/api/responsibilities/:id/pause"],
  ["POST", "/api/responsibilities/:id/complete"],
  ["DELETE", "/api/responsibilities/triggers/:id"],
  ["DELETE", "/api/responsibilities/sources/github/:id"],
  ["DELETE", "/api/proactive/settings/:id"],
  // Put aside, with nothing done about it.
  ["POST", "/api/proactive/suggestions/:id/dismiss"],
  ["POST", "/api/approvals/questions/:id/dismiss"],
  // Tasks and flows.
  ["POST", "/api/tasks/:id/cancel"],
  ["POST", "/api/group-pipelines/runs/:id/abort"],
  ["POST", "/api/wakerflows/:id/generate/cancel"],
  ["POST", "/api/wakerflows/:id/runs/:run/abort"],
  // The computers the work is done on.
  ["DELETE", "/api/devices/:id"],
  ["POST", "/api/computers/:bot/computers/stop"],
  ["POST", "/api/host-access/stop"],
  ["DELETE", "/api/host-access/grants/:id"],
  // An admin stopping somebody else's.
  ["POST", "/api/platform/tenants/:id/suspend"],
  ["POST", "/api/admin/enterprise/people/:id/terminate-computers"],
];

/** One address switches both ways, so the body has to say it is the way that stops. */
const SWITCHES: readonly (readonly [
  method: string,
  path: string,
  field: string,
  off: boolean,
])[] = [
  ["PUT", "/api/routines/:id/enabled", "enabled", false],
  ["PUT", "/api/automations/:id/enabled", "enabled", false],
  ["PUT", "/api/automations/:id/triggers/:trigger/enabled", "enabled", false],
  ["PUT", "/api/responsibilities/triggers/:id/enabled", "enabled", false],
  ["PATCH", "/api/proactive/settings/:id", "enabled", false],
  ["PUT", "/api/agents/:id/heartbeat", "enabled", false],
  ["POST", "/api/admin/people/:id/access", "revoked", true],
];

const matcher = (path: string) =>
  new RegExp(`^${path.replace(/:[a-z]+/g, "[^/]+")}$`);
const stops = STOPS.map(([method, path]) => ({ method, path: matcher(path) }));
const switches = SWITCHES.map(([method, path, field, off]) => ({
  method,
  path: matcher(path),
  field,
  off,
}));

/** Whether this request does nothing but end work, or switch it off. */
export async function onlyStopsWork(
  request: Request,
  path: string,
): Promise<boolean> {
  const here = (route: { method: string; path: RegExp }) =>
    route.method === request.method && route.path.test(path);
  if (stops.some(here)) return true;
  const both = switches.find(here);
  if (!both) return false;
  let body: unknown;
  try {
    // A copy: the route still reads the body itself.
    body = await request.clone().json();
  } catch {
    return false;
  }
  // Nothing beside the switch, so an edit cannot come along with it.
  return (
    typeof body === "object" &&
    body !== null &&
    Object.keys(body).length === 1 &&
    (body as Record<string, unknown>)[both.field] === both.off
  );
}
