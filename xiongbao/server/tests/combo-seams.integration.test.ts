/**
 * 组合验证：#163 的「只断开熊宝」和 #169 的「整账号停用、旧活作废」接在一起的地方。只给组合验证分支用，不合并。
 *
 * - 绑着熊宝账号的老用户，熊宝那边反复停用、恢复，人从来不停，凭邮箱安排的活也不作废。
 * - 停用以前的转交，已经被领在手里、或者正要开工：恢复以后也不开工，凭证重签了也叫不动工具。
 * - 整账号停用而停下的看板活，写的是作废的原因，不是「熊宝账号断开」。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { mintRunAssertion } from "../src/agents/callback-token";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import {
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createRunSigner } from "../src/agents/run-signing";
import { takeBackUndone } from "../src/approvals/reopen";
import { createDatabase } from "../src/db/client";
import {
  agents,
  boardCards,
  revokedAccess,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { CARD_CUT_REASON } from "../src/tasks/account-cut";
import { createBoardCards } from "../src/tasks/claim";
import { createDelivery } from "../src/tasks/delivery";
import {
  accessHeldSince,
  accessLost,
  accessReturnedAt,
  isAccessRevoked,
} from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import type { AccountClient } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  noteRunEndsWithAccount,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/** 一张凭证是什么时候签的：有效期往回推十分钟（`callback-token.ts` 的 `RUN_TTL_MS`）。 */
const mintedAt = (signed: string) =>
  JSON.parse(
    Buffer.from(signed.split(".")[0] ?? "", "base64url").toString("utf8"),
  ).exp -
  10 * 60_000;

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createWorkQueue(database);
const delivery = createDelivery(database);
const cards = createBoardCards(database, { maxParallel: () => 9 });
const board = {
  needsAction: async () => {},
  resumed: async () => {},
  finished: async () => {},
} as never;
/** 熊宝那边，这个账号现在停没停。 */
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
  pauseWork: (userId) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
  takeBackUndone: (transaction, userId) =>
    takeBackUndone(transaction, userId, board),
});
const made: string[] = [];

beforeAll(() => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
});
afterAll(async () => {
  resetBotLifecycleForTests();
  configureSignIn({});
  for (const id of made)
    await runAsTenant(id, async () => {
      await database.delete(boardCards).where(eq(boardCards.ownerUserId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
      await database.delete(workItems).where(eq(workItems.tenantId, id));
      await database.delete(agents).where(eq(agents.id, `${id}-bot`));
    });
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
  await database.$client.end({ timeout: 5 });
});

/** `bound`：先有邮箱账户、后来绑上熊宝的老用户；不然就是只有熊宝账号的人。 */
async function person(bound: boolean) {
  const id = `seam-${randomUUID()}`;
  const accountId = randomUUID();
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email: bound ? `${id}@example.test` : accountEmail(accountId),
    }),
  );
  await runAsTenant(id, async () => {
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
    await database.insert(agents).values({
      id: `${id}-bot`,
      name: "员工",
      type: "built_in",
      configuration: {},
    });
  });
  const bear = async (stop: boolean) => {
    disabled.set(accountId, stop);
    await service.check(accountId);
  };
  return {
    id,
    bot: `${id}-bot`,
    bear,
    out: () => isAccessRevoked(database, id),
    own: <T>(work: () => Promise<T>) =>
      withSignInFrame(
        async () => ({ userId: id, via: "own" as const }),
        () => runAsTenant(id, work),
      ),
    boss: {
      stops: () => suspendTenant(database, id, { id: "boss" }),
      back: () => restoreTenant(database, id),
    },
  };
}
type Person = Awaited<ReturnType<typeof person>>;

test("老用户的熊宝账号反复停用、恢复：人一次也没停，凭邮箱安排的活都还在，没有一件作废", async () => {
  const who = await person(true);
  const key = randomUUID();
  const [card] = await who.own(async () => {
    await queue.offer({
      kind: "bot.wakeup",
      key,
      payload: { ownerUserId: who.id, agentId: who.bot, signedInWith: "own" },
      runAt: new Date(Date.now() + 3_600_000),
    });
    return [
      await cards.create({
        title: "邮箱放的",
        role: "前端",
        createdBy: who.id,
      }),
    ];
  });
  const kept = async () => ({
    停着: await who.out(),
    恢复过: await accessReturnedAt(database, who.id),
    排着: await runAsTenant(who.id, () =>
      database
        .select({ error: workItems.lastError })
        .from(workItems)
        .where(and(eq(workItems.key, key), isNull(workItems.finishedAt))),
    ),
    卡: await runAsTenant(who.id, () =>
      database
        .select({ status: boardCards.status })
        .from(boardCards)
        .where(eq(boardCards.id, card?.id ?? "")),
    ),
  });
  const same = {
    停着: false,
    恢复过: undefined,
    排着: [{ error: null }],
    卡: [{ status: "open" as const }],
  };
  expect(await kept()).toEqual(same);
  for (const stop of [true, true, false, false, true, false]) {
    await who.bear(stop);
    expect(await kept()).toEqual(same);
  }
});

test("管理员停着老用户的时候，熊宝那边恢复：人还停着；管理员恢复以后，熊宝那边再停用、恢复，人不停", async () => {
  const who = await person(true);
  await who.bear(true);
  await who.boss.stops();
  await who.bear(false);
  expect(await who.out()).toBe(true);
  await who.boss.back();
  expect(await who.out()).toBe(false);
  for (const stop of [true, false]) {
    await who.bear(stop);
    expect(await who.out()).toBe(false);
  }
});

/** 排一件转交，`between` 在它被领走以后、送出去以前发生。答有没有开工。 */
async function handsOver(
  who: Person,
  between: { claimed?: () => Promise<void>; starting?: () => Promise<void> },
) {
  const key = `${randomUUID()}:0`;
  await runAsTenant(who.id, () =>
    queue.offer({
      kind: HANDOFF_KIND,
      key,
      payload: {
        fromBotId: `${who.id}-other`,
        toBotId: who.bot,
        actorId: who.id,
        threadId: randomUUID(),
        runId: randomUUID(),
        depth: 1,
        task: "查一下",
      },
    }),
  );
  let started = false;
  const runner = createHandoffRunner({
    queue: {
      ...queue,
      claim: async (input) => {
        const items = await queue.claim({ ...input, limit: 50 });
        const mine = items.filter((item) => item.key === key);
        if (mine.length > 0) await between.claimed?.();
        return mine;
      },
    },
    owner: "replica-a",
    sign: () => "signed",
    auditStore: { insert: async () => {} },
    delivery: {
      // 真的送法也是这样开头：先问一遍能不能跑（`threads/headless.ts`）。
      deliver: async () => {
        await between.starting?.();
        await guardBotTurn({ ownerUserId: who.id, agentId: who.bot });
        started = true;
        return { answer: null };
      },
    },
  });
  await asPlatform(() => runner.sweep());
  return started;
}

test("停用以前的转交，领在手里、或者正要开工的时候停用又恢复：都不开工；没停用的照常", async () => {
  const gone = async (who: Person) => {
    await who.boss.stops();
    await who.boss.back();
    expect(await who.out()).toBe(false);
  };
  const calm = await person(false);
  expect(await handsOver(calm, {})).toBe(true);
  const first = await person(false);
  expect(await handsOver(first, { claimed: () => gone(first) })).toBe(false);
  const second = await person(true);
  expect(await handsOver(second, { starting: () => gone(second) })).toBe(false);
  // 恢复以后新交代的照做。
  expect(await handsOver(second, {})).toBe(true);
});

test("停用以前的转交，恢复以后重签的凭证不算新的：还认得出是停用以前的", async () => {
  const who = await person(true);
  const old = mintRunAssertion(
    {
      botId: who.bot,
      actorId: who.id,
      runId: randomUUID(),
      handoff: { key: "k", owner: "replica-a" },
    },
    KEY,
  );
  await Bun.sleep(5);
  await who.boss.stops();
  await who.boss.back();
  await Bun.sleep(5);
  const sign = createRunSigner(KEY)(who.id);
  const again = sign(who.bot, randomUUID(), undefined, old);
  // 回来叫工具时问的就是这一句（`callback-token.ts`）。
  expect(await accessHeldSince(database, who.id, mintedAt(again))).toBe(
    false,
  );
  const fresh = sign(who.bot, randomUUID());
  expect(await accessHeldSince(database, who.id, mintedAt(fresh))).toBe(
    true,
  );
});

/** 本人在跟的一张看板活，正跑着一轮。 */
async function followed(who: Person) {
  const [id, run] = [randomUUID(), randomUUID()];
  await runAsTenant(who.id, () =>
    database.insert(tasks).values({
      id,
      tenantId: who.id,
      title: "在跟的",
      status: "running",
      tracked: true,
      source: "chat",
      executorAgentId: who.bot,
      runRef: run,
      activeRunRef: run,
    }),
  );
  noteRunEndsWithAccount(run, who.id);
  return {
    ends: () =>
      delivery.runEnded(who.id, id, {
        runId: run,
        failed: true,
        error: "stopped",
      }),
    why: async () =>
      (
        await runAsTenant(who.id, () =>
          database
            .select({ why: tasks.lastError })
            .from(tasks)
            .where(eq(tasks.id, id)),
        )
      )[0]?.why,
  };
}

test("只有熊宝账号的人停用又恢复：在跟的活写的是作废，恢复以后那一轮才收尾也不改成「熊宝账号断开」", async () => {
  const who = await person(false);
  const task = await followed(who);
  await who.bear(true);
  expect(await who.out()).toBe(true);
  await who.bear(false);
  expect(await who.out()).toBe(false);
  expect(await task.why()).toBe(VOIDED_REASON);
  await task.ends();
  expect(await task.why()).not.toBe(CARD_CUT_REASON);
});

test("老用户被管理员停用又恢复，正好有员工刚领了卡、还没跟起来：看板活写的不是「熊宝账号断开」", async () => {
  const who = await person(true);
  await who.own(() =>
    cards.create({ title: "刚领的", role: "前端", createdBy: who.id }),
  );
  const [card] = await runAsTenant(who.id, () =>
    database
      .update(boardCards)
      .set({ status: "claimed", claimedBy: who.bot, claimedAt: new Date() })
      .where(eq(boardCards.ownerUserId, who.id))
      .returning(),
  );
  if (!card) throw new Error("卡没有建成");
  const since = await runAsTenant(who.id, () => cards.cutSinceClaim(card));
  const id = randomUUID();
  await runAsTenant(who.id, () =>
    database.insert(tasks).values({
      id,
      tenantId: who.id,
      title: "刚领的",
      status: "running",
      source: "routine",
      executorAgentId: who.bot,
      runRef: `board-card:${card.id}`,
    }),
  );
  await who.boss.stops();
  await who.boss.back();
  const followedNow = await delivery.track(who.id, id, "system", since.holds);
  const [row] = await runAsTenant(who.id, () =>
    database
      .select({ why: tasks.lastError, status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, id)),
  );
  expect({ followedNow: followedNow.ok, why: row?.why }).not.toMatchObject({
    why: CARD_CUT_REASON,
  });
  // 不管跟没跟起来，开工前再问一次都要停。
  expect(await runAsTenant(who.id, () => since.cut())).toBe(true);
});
