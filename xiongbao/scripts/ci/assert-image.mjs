import { writeFileSync } from "node:fs";
import { OLD_PRODUCT } from "../brand/guard/words.ts";

// The old self-host banner the page must not carry.
const OLD_BANNER = `Self-host ${OLD_PRODUCT}`;

const [origin, directory] = process.argv.slice(2);
let failures = 0;
function check(ok, name) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures++;
}
const capabilities = await fetch(`${origin}/api/capabilities`);
check(capabilities.status === 200, "/api/capabilities 200");
const value = await capabilities.json();
check(value.selfHostBanner === false, "selfHostBanner=false");
// These routers are appended after createApp() returns. Probe the built image with APP_DIST_DIR
// active: individual router tests cannot detect a SPA fallback swallowing the business APIs.
for (const path of [
  "/api/tasks",
  "/api/models",
  "/api/quota",
  "/api/devices",
  "/api/waker-groups",
  "/api/group-pipelines/templates",
  "/api/personas",
  "/api/agents/general-assistant/autonomous",
]) {
  const api = await fetch(`${origin}${path}`);
  const contentType = api.headers.get("content-type") ?? "";
  const body = await api.text();
  const ok = api.status === 200 && contentType.includes("application/json");
  // On a failure, say what came back instead: the evidence directory is not always downloadable.
  check(
    ok,
    ok
      ? `${path} 200 JSON`
      : `${path} 200 JSON (got ${api.status} ${contentType}: ${body.slice(0, 200)})`,
  );
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {}
  check(Boolean(parsed), `${path} parses as JSON`);
}
for (const path of ["/api", "/api/missing-delivery-route"]) {
  check((await fetch(`${origin}${path}`)).status === 404, `${path} stays 404`);
}
const routine = await scheduleRoutine();
const response = await fetch(origin);
check(response.status === 200, "HTML 200");
const html = await response.text();
writeFileSync(`${directory}/index.html`, html);
check(
  html.includes("熊宝数字员工"),
  "HTML contains 熊宝数字员工 (C owns title)",
);
check(!html.includes(OLD_BANNER), "HTML excludes the old self-host banner");
const scripts = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["']/g)];
const entry = scripts.find(([, src]) => /\/assets\/index-[^/]+\.js$/.test(src));
check(Boolean(entry), "main JS entry exists");
if (entry) {
  const jsResponse = await fetch(new URL(entry[1], origin));
  check(jsResponse.status === 200, "main JS 200");
  const js = await jsResponse.text();
  writeFileSync(`${directory}/main.js`, js);
  check(js.includes("熊宝数字员工"), "main JS contains 熊宝数字员工");
  check(
    !js.includes(OLD_BANNER),
    "main JS excludes the old self-host banner (C owns visible strings)",
  );
}
if (routine) await firesByItself(routine);
process.exitCode = failures ? 1 : 0;

async function call(path, method = "GET", body) {
  const answer = await fetch(`${origin}${path}`, {
    method,
    headers: { origin, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await answer.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: answer.status, json, text: text.slice(0, 200) };
}

/** A routine due at the next whole minute, set the way the page sets one. */
async function scheduleRoutine() {
  const agentId = "general-assistant";
  const channel = await call("/api/channels", "POST", {
    agentIds: [agentId],
    title: "image check",
  });
  // Five seconds clear of the minute, so the minute named here is still ahead when the server reads it.
  const due = new Date(Math.ceil((Date.now() + 5_000) / 60_000) * 60_000);
  const made = await call("/api/routines", "POST", {
    agentId,
    channelId: channel.json?.channel?.id,
    instruction: "image check",
    cron: `${due.getUTCMinutes()} ${due.getUTCHours()} * * *`,
    timezone: "UTC",
  });
  const ok = made.status === 201;
  check(
    ok,
    ok
      ? "a routine is scheduled"
      : `a routine is scheduled (channel ${channel.status}: ${channel.text}; routine ${made.status}: ${made.text})`,
  );
  return ok ? made.json.routine : null;
}

/** When the server last looked for due routines. */
async function lastLook() {
  return (await call("/api/routines")).json?.sweep?.lastSweptAt;
}

/**
 * The image runs it when it is due, with nothing outside the container to start it. No model is connected
 * here, so the run is usually recorded as skipped for that reason: what counts is that it was begun, on
 * schedule and once. `account-rehearsal.ts` runs them to the end against a fake model.
 */
async function firesByItself({ id, nextRunAt }) {
  // It looks every half minute; the rest is for the run itself.
  const deadline = Date.parse(nextRunAt) + 90_000;
  let runs = [];
  while (Date.now() < deadline) {
    runs = (await call(`/api/routines/${id}/runs`)).json?.runs ?? [];
    if (runs.length && runs[0].status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  // Once is only known when it has looked again and left it alone. A look is noted as it begins, so the
  // second one after the run says that the first is over.
  let looks = 0;
  if (runs.length) {
    let last = await lastLook();
    const end = Date.now() + 120_000;
    while (looks < 2 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const now = await lastLook();
      if (now && now !== last) {
        looks += 1;
        last = now;
      }
    }
    runs = (await call(`/api/routines/${id}/runs`)).json?.runs ?? [];
  }
  const { json } = await call("/api/routines");
  const ok = looks === 2 && runs.length === 1 && runs[0].source === "schedule";
  const said = runs.map(({ source, status, error }) => ({
    source,
    status,
    error,
  }));
  check(
    ok,
    `the image ran the routine due at ${nextRunAt} by itself, once (after ${looks} more looks: ${JSON.stringify(said)})`,
  );
  check(
    json?.sweep?.working === true,
    `the page is told routines are being run (${JSON.stringify(json?.sweep)})`,
  );
  // A person's own install keeps nothing of this check's schedule.
  await call(`/api/routines/${id}`, "DELETE");
}
