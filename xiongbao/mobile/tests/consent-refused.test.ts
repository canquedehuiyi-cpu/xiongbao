import { afterEach, beforeEach, expect, mock, test } from "bun:test";

/*
 * `api` and `signOut` as they are, with only what needs a phone replaced: the session store behind
 * `auth` and the push module behind `notifications`.
 */
const calls: string[] = [];
let unregister = async () => {};
let drop = async () => {};
let signOutError: { message?: string } | null = null;
mock.module("../src/auth", () => ({
  serverUrl: "https://xiongbao.test",
  authClient: {
    getCookie: async () => "session=1",
    signOut: async () => {
      calls.push("sign-out");
      return { error: signOutError };
    },
  },
}));
mock.module("../src/notifications", () => ({
  unregisterPush: async () => {
    calls.push("unregister");
    await unregister();
  },
  dropPushToken: async () => {
    calls.push("drop");
    await drop();
  },
}));
const { api, onConsentRefused, RequestError } = await import("../src/api");
const { signOut } = await import("../src/sign-out");

const realFetch = globalThis.fetch;
const answer = (status: number, body: unknown) => {
  globalThis.fetch = (async () =>
    Response.json(body, { status })) as unknown as typeof fetch;
};
const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (failure: unknown) => failure,
  );

beforeEach(() => {
  calls.length = 0;
  unregister = async () => {};
  drop = async () => {};
  signOutError = null;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a request refused for the missing agreement asks again, and says so in the app's words", async () => {
  let asked = 0;
  const stop = onConsentRefused(() => {
    asked += 1;
  });
  answer(403, { error: "登录网页就能看到", code: "legal_consent_required" });
  const failure = await failureOf(api("/api/tasks", { method: "POST" }));
  expect(failure).toBeInstanceOf(RequestError);
  expect((failure as Error).message).toContain("还没有同意");
  expect(asked).toBe(1);

  stop();
  await failureOf(api("/api/tasks", { method: "POST" }));
  expect(asked).toBe(1);
});
test("any other refusal keeps the server's sentence and asks nothing", async () => {
  let asked = 0;
  const stop = onConsentRefused(() => {
    asked += 1;
  });
  answer(409, { error: "刚刚更新过" });
  const failure = await failureOf(api("/api/me/legal-consent"));
  expect(failure).toMatchObject({ message: "刚刚更新过", status: 409 });
  answer(403, { error: "Only an admin can do this." });
  await failureOf(api("/api/tasks"));
  expect(asked).toBe(0);
  stop();
});

test("signing out takes the phone off the push list first", async () => {
  await signOut();
  expect(calls).toEqual(["unregister", "sign-out"]);
});
test("a push list that can't be reached does not keep somebody signed in", async () => {
  unregister = async () => {
    throw new Error("Request failed (403).");
  };
  await signOut();
  expect(calls).toEqual(["unregister", "drop", "sign-out"]);

  calls.length = 0;
  drop = async () => {
    throw new Error("No push on this phone.");
  };
  await signOut();
  expect(calls).toEqual(["unregister", "drop", "sign-out"]);
});
test("a sign-out the server refuses is said", async () => {
  signOutError = {};
  expect(await failureOf(signOut())).toMatchObject({
    message: "Could not sign out.",
  });
});
