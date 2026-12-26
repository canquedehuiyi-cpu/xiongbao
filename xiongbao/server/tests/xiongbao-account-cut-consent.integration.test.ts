/**
 * 只断开熊宝账号时，本人对共享员工点过、还没用掉的「允许一次」一起收回，断开以后重新问他；一直允许的留着，别人的不动。
 * 真的：数据库、熊宝账号服务、断开时的收回、共享员工的同意。假的：熊宝账号那一头。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { createAgentProfileStore } from "../src/agents/profile-store";
import { takeBackUndone } from "../src/approvals/reopen";
import { setRole } from "../src/auth/roles";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  createTeamBots,
  TEAM_BOT_CONSENT_MARKER,
} from "../src/team-bots/team-bots";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const disabled = new Map<string, boolean>();
const account = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: disabled.get(id) ?? false,
});
const service = createAccountService({
  database,
  client: {
    exchange: account,
    user: account,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: async () => {
    throw new Error("这里的人都是先建好的");
  },
  pauseWork: (userId: string) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
  takeBackUndone: (transaction: never, userId: string) =>
    takeBackUndone(transaction, userId),
} as Parameters<typeof createAccountService>[0]);
const teamBots = createTeamBots({
  database,
  connectedServers: async () => new Set(["gmail"]),
});
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
let release: (() => Promise<void>) | undefined;
const made: string[] = [];
const bots: string[] = [];

beforeAll(async () => {
  configureSignIn({ database });
  release = await bindTestRoleWriter(database);
});
afterAll(async () => {
  await release?.();
  configureSignIn({});
  await asPlatform(async () => {
    await database
      .delete(agentProfiles)
      .where(inArray(agentProfiles.agentId, bots));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 绑着熊宝账号的老用户，和别人公开的一位员工。他用熊宝账号登录着，在卡片上点了「允许一次」。 */
async function world() {
  const owner = `once-owner-${randomUUID()}`;
  const id = `once-${randomUUID()}`;
  const accountId = randomUUID();
  made.push(owner, id);
  await asPlatform(() =>
    database
      .insert(users)
      .values(
        [owner, id].map((each) => ({
          id: each,
          email: `${each}@example.test`,
        })),
      ),
  );
  // 管理员把自己的员工发布给大家。
  await asPlatform(() => setRole(database, owner, "admin"));
  const boss = { id: owner, role: "admin" as const };
  const bot = await runAsTenant(owner, async () => {
    const profile = await profiles.create(boss, {
      name: "共享员工",
      title: "共享员工",
      roleDescription: "帮大家查邮件",
      visibility: "private",
    });
    await teamBots.publish(boss, profile.id, {
      audience: "team",
      emails: [],
      groups: [],
    });
    return profile.id;
  });
  bots.push(bot);
  await runAsTenant(id, () =>
    database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝用户",
    }),
  );
  const signedIn = <T>(via: "own" | "xiongbao", work: () => Promise<T>) =>
    withSignInFrame(
      async () => ({ userId: id, via }),
      () => runAsTenant(id, work),
    );
  /** 共享员工要用他自己的 Gmail：直接放行，还是出卡片问。 */
  const call = () =>
    signedIn("own", () => teamBots.credentialActorFor(id, bot)("gmail/send"))
      .then(() => "直接放行")
      .catch((error: Error) =>
        error.message.startsWith(TEAM_BOT_CONSENT_MARKER)
          ? "先问本人"
          : Promise.reject(error),
      );
  expect(await call()).toBe("先问本人");
  return {
    call,
    allow: (how: "allow_once" | "allow_always") =>
      signedIn("xiongbao", () =>
        teamBots.consent({ id, role: "user" }, bot, "gmail", how),
      ),
    cut: async () => {
      disabled.set(accountId, true);
      await service.check(accountId);
      const [link] = await runAsTenant(id, () =>
        database.select().from(xiongbaoAccountLinks),
      );
      expect(link?.disabled).toBe(true);
    },
  };
}

test("断开前点的「允许一次」还没用掉：断开以后重新问，别人点的不动", async () => {
  const [w, other] = [await world(), await world()];
  await w.allow("allow_once");
  await other.allow("allow_once");
  await w.cut();
  expect(await w.call()).toBe("先问本人");
  expect(await other.call()).toBe("直接放行");
}, 30_000);

test("一直允许的，断开以后照旧放行", async () => {
  const w = await world();
  await w.allow("allow_always");
  await w.cut();
  expect(await w.call()).toBe("直接放行");
}, 30_000);
