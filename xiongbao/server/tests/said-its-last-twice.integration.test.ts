import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { revokedAccess, users } from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform } from "../src/tenant/context";
import {
  saidInTime,
  saidItsLast,
  watchForStop,
} from "../src/threads/stopped-runs";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 外部员工做完的那一轮说两次「说完了」：`agents/acp/relay.ts` 写下做完以前一次，`agents/acp/agent.ts` 收尾时一次。停用
 * 落在两次中间，活是停用以前做完的，不能作废。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const id = randomUUID();
const email = `${id}@twice.test`;
afterAll(async () => {
  await asPlatform(async () => {
    await database.delete(revokedAccess).where(eq(revokedAccess.email, email));
    await database.delete(users).where(eq(users.id, id));
  });
  await database.$client.end({ timeout: 5 });
});

test("说完了两次，停用落在中间：算头一次说完的时刻，照实记做完；又开始以后再说完的，算后来的", async () => {
  await asPlatform(() => database.insert(users).values({ id, email }));
  const runId = randomUUID();
  const since = Date.now() - 1;
  const started = { type: EventType.RUN_STARTED, threadId: "t", runId };
  const events = [started] as BaseEvent[];
  const watched = watchForStop({ abortRun() {} } as never, runId, events, {
    ref: runId,
    since,
    lost: (until) => accessLost(database, id, since, until),
  });
  try {
    saidItsLast(runId);
    expect(await saidInTime(runId)).toBe(true);
    await Bun.sleep(5);
    await asPlatform(() =>
      createPeopleStore(database, []).revoke(id, "the administrator"),
    );
    await Bun.sleep(5);
    saidItsLast(runId);
    expect(await saidInTime(runId)).toBe(true);

    events.push(started as BaseEvent);
    saidItsLast(runId);
    expect(await saidInTime(runId)).toBe(false);
  } finally {
    watched.release();
  }
});
