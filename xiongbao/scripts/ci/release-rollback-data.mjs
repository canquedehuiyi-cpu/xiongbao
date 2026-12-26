// The person release-rollback-rehearsal.sh follows through an upgrade and back: signs up, signs in, makes a
// group, and finds it again. HTTP only, against the rehearsal's own container on 127.0.0.1:3772; no model.
//
//   bun scripts/ci/release-rollback-data.mjs sign-up <email>
//   bun scripts/ci/release-rollback-data.mjs add <email> <group name>
//   bun scripts/ci/release-rollback-data.mjs list <email>      # this person's group names, sorted, joined by a comma
//
// The password comes from REHEARSAL_PASSWORD.
import { agreedTerms } from "./sign-up-terms.mjs";

const origin = "http://127.0.0.1:3772";
const [verb, email, name] = process.argv.slice(2);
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
  return { response, value: JSON.parse(text) };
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
  if (verb === "add") {
    // Somebody whose account is older than the published texts agrees first, as the page has them do: until
    // then the server takes no change from them.
    const { legalVersion } = await agreedTerms(origin);
    if (legalVersion)
      await call("/api/me/legal-consent", {
        cookie,
        body: { version: legalVersion },
      });
    await call("/api/waker-groups", { cookie, body: { name } });
  } else if (verb === "list") {
    const { value } = await call("/api/waker-groups", { cookie });
    console.log(
      value.groups
        .map((group) => group.name)
        .sort()
        .join(","),
    );
  } else throw new Error(`unknown verb ${verb}`);
}
