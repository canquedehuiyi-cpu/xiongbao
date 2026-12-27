import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import {
  database,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

/**
 * 恢复那笔事务拿着这个人的目标、卡和排队的活，人也要等它做完才进得来。以前做过多少活、别人跑过多少次，都不该让它
 * 慢下来：原来要拿每个做过的动作去翻所有人的运行记录，几千件就是好几秒，十万次例行任务要一分钟以上。
 */
beforeAll(setUp);
afterAll(tearDown);

/** 早做完的卡，各有一次批准过、做过的动作，都是一个月以前的。 */
const finished = ({ id, bot }: World, count: number) =>
  asPlatform(async () => {
    await database.execute(sql`
      insert into tasks (tenant_id, title, status, source, executor_agent_id, run_ref, tracked, created_at, updated_at)
      select ${id}, '早做完的', 'done', 'chat', ${bot}, ${id} || '-run-' || g, false, now() - interval '30 days', now() - interval '30 days'
      from generate_series(1, ${count}) g`);
    await database.execute(sql`
      insert into approval_requests (id, tenant_id, owner_user_id, run_id, tool_call_id, action_digest, action, status, decision, result, created_at, decided_at, consumed_at, completed_at)
      select ${id} || '-ap-' || g, ${id}, ${id}, ${id} || '-run-' || g, 'call', 'd',
        jsonb_build_object('toolRef', 'gmail/send', 'botId', ${bot}::text, 'threadId', 't', 'continuation', jsonb_build_object('runId', ${id} || '-run-' || g, 'threadId', 't')),
        'completed', 'allow_once', '{"content":"ok"}'::jsonb, now() - interval '30 days', now() - interval '30 days', now() - interval '30 days', now() - interval '30 days'
      from generate_series(1, ${count}) g`);
  });
/** 早跑完的例行任务；`why`：那时作废了，没有跑。 */
const ran = ({ id, bot }: World, count: number, why?: string) =>
  asPlatform(async () => {
    await database.execute(sql`
      insert into routines (id, tenant_id, owner_user_id, agent_id, channel_id, instruction, cron, next_run_at)
      values (${`${id}-r`}, ${id}, ${id}, ${bot}, 'c', '每天', '0 9 * * *', now() + interval '1 hour')`);
    await database.execute(sql`
      insert into routine_runs (id, tenant_id, routine_id, status, error, started_at, finished_at)
      select ${id} || '-rr-' || g, ${id}, ${`${id}-r`}, ${why ? "skipped" : "succeeded"}, ${why ?? null}, now() - interval '30 days', now() - interval '30 days'
      from generate_series(1, ${count}) g`);
  });

/**
 * 造出来的在用它的那项测试里删，算在它自己的时间里：留给 `tearDown`，几秒删不完，收尾就超时，后面的测试也跟着等。
 * 每删一张卡，数据库都要把指着卡的几张表从头翻一遍，所以卡只造两千张，几万条的用没有别的表指着的运行记录。
 */
const cleared = (...worlds: World[]) =>
  asPlatform(async () => {
    for (const { id } of worlds)
      for (const table of [
        "tasks",
        "approval_requests",
        "routine_runs",
        "routines",
        "work_items",
      ])
        await database.execute(
          sql`delete from ${sql.identifier(table)} where tenant_id = ${id}`,
        );
  });

test("以前做完的活很多，别人的例行任务跑过很多次：恢复还是很快", async () => {
  const w = await world("mail");
  await finished(w, 2_000);
  await ran(w, 2_000);
  const other = await world("mail");
  await ran(other, 50_000);
  await asPlatform(() =>
    database.execute(sql`
      insert into tasks (tenant_id, title, status, source, executor_agent_id, run_ref, tracked)
      values (${w.id}, '没做完的', 'running', 'chat', ${w.bot}, ${`${w.id}-open`}, false)`),
  );
  await w.ban();
  const at = performance.now();
  await w.back();
  expect(performance.now() - at).toBeLessThan(2_000);
  expect((await w.cards()).map(({ status }) => status)).toContain("failed");
  await cleared(w, other);
}, 60_000);

/** 每张开着的卡只问一遍「这段对话里做过什么」：和做过的动作、别人的提问乘在一起，就是几十秒。 */
test("同一段对话里做过的动作很多，别人的提问也很多，开着十张卡：恢复还是很快", async () => {
  const w = await world("mail");
  await finished(w, 2_000);
  const other = await world("mail");
  await asPlatform(async () => {
    await database.execute(sql`
      insert into tasks (tenant_id, title, status, source, executor_agent_id, run_ref, channel_ref, tracked)
      select ${w.id}, '没做完的', 'running', 'chat', ${w.bot}, ${w.id} || '-open-' || g, 't', g % 2 = 0
      from generate_series(1, 10) g`);
    await database.execute(sql`
      insert into work_items (tenant_id, kind, key, payload, finished_at)
      select ${other.id}, 'person.question', ${other.id} || '-q-' || g, jsonb_build_object('threadId', 't'), now()
      from generate_series(1, 5000) g`);
  });
  await w.ban();
  const at = performance.now();
  await w.back();
  expect(performance.now() - at).toBeLessThan(2_000);
  expect((await w.cards()).map(({ status }) => status)).toContain("failed");
  await cleared(w, other);
}, 60_000);

/** 停用期间到点的一次记一行作废，以前作废的也一直留着：件数没有上限，恢复不能因为它们报错。 */
test("作废的记录攒了很多：照样恢复得回来，做过的动作照样说得出来", async () => {
  const w = await world("mail");
  await finished(w, 1);
  // 一条语句最多带 65535 个参数。
  await ran(w, 70_000, VOIDED_REASON);
  await w.ban();
  await w.back();
  expect(await isAccessRevoked(database, w.id)).toBe(false);
  await cleared(w);
}, 60_000);
