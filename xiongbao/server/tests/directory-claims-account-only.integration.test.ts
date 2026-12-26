import { afterEach, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  enterpriseSettings,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import type { AccountClient } from "../src/xiongbao-account/client";
import {
  ACCOUNT_ONLY_SETTING,
  settleAccountOnly,
} from "../src/xiongbao-account/only";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import {
  claimsOf,
  database,
  deployment,
  github,
  person,
  useDirectoryDeployments,
} from "./support/directory-deployment";
import { colleague, office } from "./support/directory-office";
import { ways } from "./support/directory-ways";
import { test } from "./support/platform-frame";

/* 只留熊宝账号登录时，管理员答「不是同一个人」：对方绑的熊宝账号解掉，重启也不会因此打开原来的登录。 */
useDirectoryDeployments();
afterEach(async () => {
  configureSignIn({});
  await asPlatform(() =>
    database
      .delete(enterpriseSettings)
      .where(eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING)),
  );
});

const client = {
  user: async (id: string) => ({ id, userName: "老王", disabled: false }),
} as unknown as AccountClient;
const bind = (userId: string) =>
  runAsTenant(userId, () =>
    database
      .insert(xiongbaoAccountLinks)
      .values({ userId, accountId: randomUUID(), userName: "老王" }),
  );

test("答「不是同一个人」解掉的熊宝账号，重启以后原来的登录还是关着", async () => {
  await asPlatform(() => database.delete(users));
  const deps = { database, client, initialAdminEmails: [] as string[] };
  const admin = await colleague("admin");
  await bind(admin);
  const { app, arrive } = await ways.okta();
  const who = person("namesake");
  const { userId } = await app.social("github", github, claimsOf(who));
  if (!userId) throw new Error("no account");
  expect((await arrive(who)).userId).toBe(userId);
  await deployment({}).directoryTries({
    email: who.email,
    externalId: who.id,
  });
  await bind(userId);
  expect((await settleAccountOnly(deps, true)).only).toBe(true);
  // 切换以后凭那个熊宝账号进来过。
  await Bun.sleep(5);
  await database
    .update(users)
    .set({ lastSignedInAt: new Date() })
    .where(eq(users.id, userId));

  const desk = office();
  const claim = await desk.find(admin, who);
  if (!claim) throw new Error("not listed");
  expect(claim.account.xiongbao?.name).toBe("老王");
  expect((await desk.decide(admin, claim, "different")).status).toBe(200);
  expect(
    await database
      .select()
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, userId)),
  ).toEqual([]);
  const again = await settleAccountOnly(deps, true);
  expect(again.only).toBe(true);
});
