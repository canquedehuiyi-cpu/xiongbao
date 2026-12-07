import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { tasks, users } from "../src/db/schema";
import type { CardTurns } from "../src/tasks/card-turns";
import { createDelivery, type Delivery } from "../src/tasks/delivery";
import { returnTaskWithReason } from "../src/tasks/return-task";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A 退回 reminds the coworker of the card's required items (v0.2.21 验收第 16 条，用例 14).
 *
 * The coworker heard the required items when it took the card on, rounds earlier; on a 退回 it heard
 * only the reason, wrote its self-check about what it changed, and the evidence gate sent the redone
 * work back once for the items it no longer named. The reason now ends with them, the same items the
 * gate holds the hand-in to.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const tenantId = `rri-${randomUUID().slice(0, 8)}`;

afterAll(async () => {
  await runAsTenant(tenantId, () =>
    database.delete(tasks).where(eq(tasks.tenantId, tenantId)),
  );
  await runAsTenant("platform", () =>
    database.delete(users).where(inArray(users.id, [tenantId])),
  );
  await database.$client.close();
});

function harness(criteria: string | null) {
  const said: string[] = [];
  const delivery = {
    claimReturn: async () => ({
      ok: true as const,
      threadRef: "thread-x",
      agentId: "agent-x",
      claimedAt: new Date(),
      criteria,
    }),
    releaseReturn: async () => {},
    returnTask: async () => ({
      threadRef: "thread-x",
      agentId: "agent-x",
      returns: 1,
    }),
  } as unknown as Delivery;
  const turns: Pick<CardTurns, "sendAsUser" | "stopRound"> = {
    sendAsUser: async (_tenant, _to, text) => {
      said.push(text);
      return { runId: "run-1", groupMessageId: null };
    },
    stopRound: async () => {},
  };
  return { said, deps: { delivery, turns } };
}

const actor = { kind: "person", id: "person-1" } as never;

test("a card with required items: the reason ends with them, in the gate's own words", async () => {
  const { said, deps } = harness(
    "两页 HTML，证据页列出校验行。必需：证据页、QA 校验行、首版保留",
  );
  const result = await returnTaskWithReason(deps, tenantId, "task-1", {
    actor,
    reason: "证据页少了第二轮的校验行",
  });
  expect(result.ok).toBe(true);
  expect(said).toEqual([
    "退回：证据页少了第二轮的校验行\n\n重交时，交付物标题或自查里仍要逐条写到这些必需项：证据页、QA 校验行、首版保留。",
  ]);
});

test("a card without required items: the reason is said as before", async () => {
  for (const criteria of [null, "两页 HTML，能翻页"]) {
    const { said, deps } = harness(criteria);
    await returnTaskWithReason(deps, tenantId, "task-2", {
      actor,
      reason: "翻页按钮没反应",
    });
    expect(said).toEqual(["退回：翻页按钮没反应"]);
  }
});

test("claiming a card for a 退回 brings back its criteria", async () => {
  await runAsTenant(tenantId, () =>
    database
      .insert(users)
      .values({ id: tenantId, email: `${tenantId}@example.test` }),
  );
  const [card] = (await runAsTenant(tenantId, () =>
    database.execute(
      sql`insert into tasks (title, executor_agent_id, source, status, tracked, thread_ref, criteria) values ('两页 HTML', 'agent-x', 'chat', 'awaiting_review', true, 'thread-x', '必需：证据页、QA 校验行') returning id`,
    ),
  )) as unknown as { id: string }[];
  const claim = await createDelivery(database).claimReturn(
    tenantId,
    card?.id as string,
  );
  expect(claim).toMatchObject({
    ok: true,
    threadRef: "thread-x",
    agentId: "agent-x",
    criteria: "必需：证据页、QA 校验行",
  });
});
