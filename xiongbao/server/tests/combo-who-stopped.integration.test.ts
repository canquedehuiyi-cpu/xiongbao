/**
 * 组合验证：本人注销和别处的停用撞在一起时，别处放开以后人不能跟着回来。只给组合验证分支用，不合并。
 *
 * #169 记的是「谁停的谁放开」，#170 让本人能注销，#163 让熊宝账号停用、恢复会传过来：单看每一个都对，合在一起时
 * 注销不能被别人的停用盖住。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { createAuth } from "../src/auth";
import { reconcileDirectoryState } from "../src/auth/scim";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { revokedAccess, users } from "../src/db/schema";
import { createClosureStore } from "../src/people/closure";
import { createPeopleStore } from "../src/people/store";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people = createPeopleStore(database, [], async () => ({ retired: 0 }));
const closure = createClosureStore(database, people, async () => true);
/** 熊宝那边，这个账号现在停没停。 */
const disabled = new Map<string, boolean>();
const user = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: disabled.get(id) ?? true,
});
const service = createAccountService({
  database,
  client: {
    exchange: user,
    user,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: createAccountSessions(
    createAuth(
      {
        auth: {
          baseUrl: "https://work.example",
          secret: "x".repeat(40),
          trustedOrigins: ["https://work.example"],
          initialAdminEmails: [],
          allowedEmailDomains: [],
          emailAndPassword: true,
          signUp: "open",
        },
        xiongbaoAccount: { only: false },
        keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      } as unknown as DeploymentConfig,
      database,
      (email) => people.isRevoked(email),
    ),
  ).createUser,
});
const made: string[] = [];
let release: (() => Promise<void>) | undefined;
beforeAll(async () => {
  release = await bindTestRoleWriter(database);
  configureSignIn({ database });
});
afterAll(async () => {
  configureSignIn({});
  await asPlatform(async () => {
    const rows = await database
      .select({ email: users.email })
      .from(users)
      .where(inArray(users.id, made));
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        rows.map(({ email }) => email.toLowerCase()),
      ),
    );
    await database.delete(users).where(inArray(users.id, made));
  });
  await release?.();
  await database.$client.end({ timeout: 5 });
});

/** 只有熊宝账号的人。 */
async function person() {
  const accountId = randomUUID();
  disabled.set(accountId, false);
  const id = await service.enter(accountId);
  made.push(id);
  const directory = (active: boolean) =>
    asPlatform(() =>
      reconcileDirectoryState(
        { database, initialAdminEmails: [] },
        { userId: id, active },
      ),
    );
  const bear = async (stop: boolean) => {
    disabled.set(accountId, stop);
    await service.check(accountId);
  };
  return {
    id,
    out: () => isAccessRevoked(database, id),
    /** 注销的请求已经过了登录检查，停用这时才写上。 */
    closes: () => runAsTenant(id, () => closure.close(id)),
    stops: {
      熊宝账号: { stop: () => bear(true), back: () => bear(false) },
      公司目录: {
        stop: () => directory(false),
        back: () => directory(true),
      },
    },
  };
}

for (const side of ["熊宝账号", "公司目录"] as const) {
  test(`${side}先停用，本人的注销紧跟着写上：${side}恢复以后，人不回来`, async () => {
    const { stops, closes, out } = await person();
    await stops[side].stop();
    expect(await closes()).toBeNull();
    await stops[side].back();
    expect(await out()).toBe(true);
  });

  test(`本人先注销，${side}再停用又恢复：人不回来`, async () => {
    const { stops, closes, out } = await person();
    expect(await closes()).toBeNull();
    await stops[side].stop();
    await stops[side].back();
    expect(await out()).toBe(true);
  });
}
