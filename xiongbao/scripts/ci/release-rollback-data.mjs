// The person release-rollback-rehearsal.sh follows through an upgrade and back: signs up, signs in, makes a
// group, and finds it again. HTTP only, against the rehearsal's own container on 127.0.0.1:3772; no model.
//
//   bun scripts/ci/release-rollback-data.mjs sign-up <email>
//   bun scripts/ci/release-rollback-data.mjs add <email> <group name>
//   bun scripts/ci/release-rollback-data.mjs list <email>      # this person's group names, sorted, joined by a comma
//   bun scripts/ci/release-rollback-data.mjs pair-check <email> <code>...
//       # the state of each code, then "revoked" for one made, looked at and cancelled here; a line for each
//
// Every run signs in, and the server takes three sign-ins from one address in ten seconds.
//
// The password comes from REHEARSAL_PASSWORD.
import { agreedTerms } from "./sign-up-terms.mjs";

const origin = "http://127.0.0.1:3772";
const [verb, email, name, ...more] = process.argv.slice(2);
const password = process.env.REHEARSAL_PASSWORD;
if (!password || !email) throw new Error("an e-mail and REHEARSAL_PASSWORD");

async function call(path, { cookie, body } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return { response, value: text ? JSON.parse(text) : null };
}

const enter = async (path, body) => {
  const { response } = await call(path, { body });
  return response.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");
};

if (verb === "sign-up") {
  await enter("/api/auth/sign-up/email", {
    name: "Rehearsal",
    email,
    password,
    ...(await agreedTerms(origin)),
  });
} else {
  const cookie = await enter("/api/auth/sign-in/email", { email, password });
  const agreeIfNeeded = async () => {
    // Somebody whose account is older than the published texts agrees first, as the page has them do: until
    // then the server takes no change from them.
    const { legalVersion } = await agreedTerms(origin);
    if (legalVersion)
      await call("/api/me/legal-consent", {
        cookie,
        body: { version: legalVersion },
      });
  };
  const requireNoStore = (response, path) => {
    const cacheControl = response.headers.get("cache-control") ?? "";
    if (!cacheControl.toLowerCase().includes("no-store"))
      throw new Error(
        `${path}: expected Cache-Control no-store, got ${cacheControl}`,
      );
  };
  if (verb === "add") {
    await agreeIfNeeded();
    await call("/api/waker-groups", { cookie, body: { name } });
  } else if (verb === "list") {
    const { value } = await call("/api/waker-groups", { cookie });
    console.log(
      value.groups
        .map((group) => group.name)
        .sort()
        .join(","),
    );
  } else if (verb === "pair-check") {
    // First, because looking at a code waits for the agreement too.
    await agreeIfNeeded();
    for (const code of name ? [name, ...more] : []) {
      const { response, value } = await call("/api/devices/pair/status", {
        cookie,
        body: { code },
      });
      requireNoStore(response, "/api/devices/pair/status");
      console.log(value.state);
    }
    const minted = await call("/api/devices/pair", { cookie, body: {} });
    requireNoStore(minted.response, "/api/devices/pair");
    if (
      minted.response.status !== 201 ||
      typeof minted.value?.code !== "string"
    )
      throw new Error(
        `/api/devices/pair: unexpected status ${minted.response.status}`,
      );
    const code = minted.value.code;
    const before = await call("/api/devices/pair/status", {
      cookie,
      body: { code },
    });
    requireNoStore(before.response, "/api/devices/pair/status");
    if (before.value?.state !== "waiting")
      throw new Error(
        `expected waiting before cancel, got ${before.value?.state}`,
      );
    const firstCancel = await call("/api/devices/pair/cancel", {
      cookie,
      body: { code },
    });
    requireNoStore(firstCancel.response, "/api/devices/pair/cancel");
    if (firstCancel.response.status !== 204)
      throw new Error(
        `expected 204 from cancel, got ${firstCancel.response.status}`,
      );
    const replayCancel = await call("/api/devices/pair/cancel", {
      cookie,
      body: { code },
    });
    requireNoStore(replayCancel.response, "/api/devices/pair/cancel");
    if (replayCancel.response.status !== 204)
      throw new Error(
        `expected 204 from replay cancel, got ${replayCancel.response.status}`,
      );
    const after = await call("/api/devices/pair/status", {
      cookie,
      body: { code },
    });
    requireNoStore(after.response, "/api/devices/pair/status");
    if (after.value?.state !== "unavailable")
      throw new Error(
        `expected unavailable after cancel, got ${after.value?.state}`,
      );
    console.log("revoked");
  } else throw new Error(`unknown verb ${verb}`);
}
