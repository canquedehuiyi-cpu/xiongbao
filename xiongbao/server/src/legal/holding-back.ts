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
  ["POST", "/api/threads/:id/stopped"],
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
  ["DELETE", "/api/board-cards/:id"],
  ["POST", "/api/tasks/:id/cancel"],
  ["POST", "/api/group-pipelines/runs/:id/abort"],
  ["POST", "/api/wakerflows/:id/generate/cancel"],
  ["POST", "/api/wakerflows/:id/runs/:run/abort"],
  // The computers the work is done on.
  ["DELETE", "/api/devices/:id"],
  // 「暂不」 on a card that asks for a computer. 「连接」 is said here too, and starts nothing by itself.
  ["POST", "/api/devices/cards"],
  ["POST", "/api/devices/pair/cancel"],
  ["POST", "/api/computers/:bot/computers/stop"],
  ["POST", "/api/host-access/stop"],
  ["DELETE", "/api/host-access/grants/:id"],
  // An admin stopping somebody else's.
  ["POST", "/api/platform/tenants/:id/suspend"],
  ["POST", "/api/admin/enterprise/people/:id/terminate-computers"],
];

/** One address goes both ways, so the body has to say it is the way that stops. */
const SWITCHES: readonly {
  method: string;
  path: string;
  /** The field that says which way, and what it says to stop. */
  says: readonly [field: string, off: unknown];
  /** What else the body may hold: only which one is meant. */
  beside?: readonly string[];
}[] = [
  {
    method: "POST",
    path: "/api/devices/pair/cancel-pending",
    says: ["confirmAll", true],
  },
  {
    method: "PUT",
    path: "/api/routines/:id/enabled",
    says: ["enabled", false],
  },
  {
    method: "PUT",
    path: "/api/automations/:id/enabled",
    says: ["enabled", false],
  },
  {
    method: "PUT",
    path: "/api/automations/:id/triggers/:trigger/enabled",
    says: ["enabled", false],
  },
  {
    method: "PUT",
    path: "/api/responsibilities/triggers/:id/enabled",
    says: ["enabled", false],
  },
  {
    method: "PATCH",
    path: "/api/proactive/settings/:id",
    says: ["enabled", false],
  },
  {
    method: "PUT",
    path: "/api/agents/:id/heartbeat",
    says: ["enabled", false],
  },
  {
    method: "POST",
    path: "/api/admin/people/:id/access",
    says: ["revoked", true],
  },
  {
    method: "POST",
    path: "/api/computers/fleet",
    says: ["action", "stop"],
    beside: ["computer", "botId"],
  },
];

const matcher = (path: string) =>
  new RegExp(`^${path.replace(/:[a-z]+/g, "[^/]+")}$`);
const stops = STOPS.map(([method, path]) => ({ method, path: matcher(path) }));
const switches = SWITCHES.map((route) => ({
  ...route,
  path: matcher(route.path),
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
  if (typeof body !== "object" || body === null) return false;
  const [field, off] = both.says;
  // Nothing else in it, so an edit cannot come along with the switch.
  return (
    (body as Record<string, unknown>)[field] === off &&
    Object.keys(body).every(
      (key) => key === field || both.beside?.includes(key),
    )
  );
}
