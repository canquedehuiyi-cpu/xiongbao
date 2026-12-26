import { afterAll, afterEach, expect, test } from "bun:test";
import { OLD_PRODUCT_LOWER } from "../../scripts/brand/guard/words";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * The native app's scheme gets the session cookie appended to the OAuth redirect (the Expo plugin's
 * documented behaviour), and any Android app can register that scheme. So a deployment that does not
 * run the native app must not accept the scheme as a callback at all.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const config = {
  auth: {
    baseUrl: "http://127.0.0.1:3000",
    secret: "x".repeat(40),
    trustedOrigins: [],
    initialAdminEmails: [],
    allowedEmailDomains: [],
    signUp: "open",
    google: { clientId: "id", clientSecret: "secret" },
  },
  keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
} as unknown as DeploymentConfig;
/** What the Expo plugin's after hook consults before appending the session cookie to a redirect. */
async function sendsSessionTo(
  auth: ReturnType<typeof createAuth>,
  scheme = "xiongbao://",
) {
  const context = (await auth.$context) as {
    isTrustedOrigin: (url: string) => boolean;
  };
  const expoLoaded = (auth.options.plugins ?? []).some(
    (plugin) => plugin.id === "expo",
  );
  return expoLoaded && context.isTrustedOrigin(scheme);
}
afterEach(() => {
  delete process.env.EXPO_PROJECT_ID;
});
afterAll(async () => {
  await database.$client.end({ timeout: 5 });
});

test("without the native app, no sign-in redirect carries a session to the app's scheme", async () => {
  expect(await sendsSessionTo(createAuth(config, database))).toBe(false);
});
test("a deployment that runs the native app still lets it sign in", async () => {
  process.env.EXPO_PROJECT_ID = "0b6c3a0e-2a5e-4a4c-9d5a-2f3b8f0c1d2e";
  expect(await sendsSessionTo(createAuth(config, database))).toBe(true);
});
const LEGACY_SCHEME = `${OLD_PRODUCT_LOWER}mobile://`;
// The legacy scheme stays accepted so a build still registered under it can complete sign-in.
test("the legacy mobile scheme is still accepted alongside xiongbao://", async () => {
  process.env.EXPO_PROJECT_ID = "0b6c3a0e-2a5e-4a4c-9d5a-2f3b8f0c1d2e";
  const auth = createAuth(config, database);
  expect(await sendsSessionTo(auth, "xiongbao://")).toBe(true);
  expect(await sendsSessionTo(auth, LEGACY_SCHEME)).toBe(true);
});
test("without the native app the legacy scheme is refused too", async () => {
  expect(
    await sendsSessionTo(createAuth(config, database), LEGACY_SCHEME),
  ).toBe(false);
});
test("look-alike schemes are refused even with the native app on", async () => {
  process.env.EXPO_PROJECT_ID = "0b6c3a0e-2a5e-4a4c-9d5a-2f3b8f0c1d2e";
  const auth = createAuth(config, database);
  expect(await sendsSessionTo(auth, "xiongbao.evil://callback")).toBe(false);
  expect(
    await sendsSessionTo(
      auth,
      `${OLD_PRODUCT_LOWER}mobile.attacker://callback`,
    ),
  ).toBe(false);
});
