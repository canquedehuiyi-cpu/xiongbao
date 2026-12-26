import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createDatabase } from "../src/db/client";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate, consentDue } from "../src/legal/gate";
import { createClosureStore } from "../src/people/closure";
import { createPeopleStore } from "../src/people/store";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import {
  clearWaitingWork,
  readWork,
  seedWaitingWork,
  stillOpen,
} from "./support/waiting-work";

/*
 * 本人注销、管理员再恢复，和别的停用一样：以前排着的、等决定的都作废。只是还没同意协议的人不是停用，
 * 手上的活留着，同意以后接着做。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const closed = `closes-${suite}`;
const reading = `reads-${suite}`;
const people = createPeopleStore(database, []);
const store = createClosureStore(database, people, async () => true);
const queue = createWorkQueue(database);

afterAll(async () => {
  configureConsentGate(undefined);
  await clearWaitingWork(database, closed);
  await clearWaitingWork(database, reading);
  await database.$client.end({ timeout: 5 });
});

/** 能领到谁的活，领到的马上放回去。 */
const claimedFor = async (person: string) => {
  const got = await queue.claim({
    kind: "bot.message",
    owner: `w-${suite}`,
    leaseMs: 1,
    limit: 500,
    keepUntilAgreed: true,
  });
  return got.filter(({ tenantId }) => tenantId === person).length;
};

test("注销再恢复：旧活作废，没同意协议的人只是等着", async () => {
  await seedWaitingWork(database, closed);
  await seedWaitingWork(database, reading);
  const legal = createLegalConsent(database, {
    version: `v-${suite}`,
    contentDigest: "d".repeat(64),
  });
  configureConsentGate(legal);
  await legal.accept(closed, { via: "web" });
  const waitingBefore = await readWork(database, reading);

  expect(stillOpen(await readWork(database, closed)).length).toBeGreaterThan(5);
  expect(await runAsTenant(closed, () => store.close(closed))).toBeNull();
  expect(await isAccessRevoked(database, closed)).toBe(true);
  const back = await runAsTenant("platform", () => people.restore(closed));
  expect(back).toMatchObject({ lifted: true, heldBy: null });
  expect(await isAccessRevoked(database, closed)).toBe(false);

  expect(stillOpen(await readWork(database, closed))).toEqual([]);
  expect(await claimedFor(closed)).toBe(0);
  // 恢复以前开始等的，恢复以后也不算数；现在交代的算。
  const before = Date.now() - 30_000;
  expect(await accessLost(database, closed, before)).toBe(true);
  expect(await accessLost(database, closed, Date.now() + 5_000)).toBe(false);

  expect(await consentDue(reading)).toBe(true);
  expect(await readWork(database, reading)).toEqual(waitingBefore);
  expect(await claimedFor(reading)).toBe(0);
  await legal.accept(reading, { via: "web" });
  expect(await claimedFor(reading)).toBeGreaterThan(0);
  await asPlatform(async () => undefined);
});
