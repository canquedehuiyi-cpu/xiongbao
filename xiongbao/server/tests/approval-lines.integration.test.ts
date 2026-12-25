import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { claimInLine, linesOf, nameLines } from "../src/approvals/lines";
import type { ApprovalAction } from "../src/approvals/types";
import { createDatabase } from "../src/db/client";
import { approvalRequests } from "../src/db/schema/approvals";
import { users } from "../src/db/schema/core";
import { workItems } from "../src/db/schema/work";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/** What a decision and an answer wait behind before they are carried on (`approvals/lines.ts`). */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createWorkQueue(database);
const owner = `lines-${randomUUID()}`;
const keys: string[] = [];
const asOwner = <T>(work: () => T) => runAsTenant(owner, work);
const asPlatform = <T>(work: () => T) => runAsTenant("platform", work);

beforeAll(async () => {
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` }),
  );
});
afterAll(async () => {
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.key, keys));
    await database.delete(users).where(eq(users.id, owner));
  });
  await database.$client.close();
});

type Kind = Parameters<typeof claimInLine>[0];
/** Work of ours, waiting; `ago` seconds old, so what came first is not left to the clock. */
async function waiting(kind: Kind, payload: object, ago: number) {
  const key = randomUUID();
  keys.push(key);
  const at = new Date(Date.now() - ago * 1000);
  await asOwner(() =>
    database.insert(workItems).values({
      kind,
      key,
      payload: { ownerUserId: owner, ...payload },
      createdAt: at,
      runAt: at,
    }),
  );
  return key;
}
async function take(kind: Kind) {
  const [item] = await asPlatform(() =>
    queue.claim({ ...claimInLine(kind), owner, leaseMs: 60_000 }),
  );
  return item?.key;
}
const done = (kind: Kind, key: string) =>
  asPlatform(() => queue.finish({ kind, key, owner }));
const payloadOf = async (key: string) =>
  (
    await asOwner(() =>
      database.select().from(workItems).where(eq(workItems.key, key)),
    )
  )[0]?.payload;

test("one person's two decisions about their computer are carried on one after the other, whatever the conversation", async () => {
  const asked = (threadId: string, toolRef: string) =>
    linesOf(owner, { threadId, toolRef });
  const click = await waiting(
    "approval.resume",
    asked("first", "computer_desktop_click"),
    40,
  );
  const command = await waiting(
    "approval.resume",
    asked("second", "host/run_command"),
    30,
  );
  const mail = await waiting(
    "approval.resume",
    asked("third", "mcp/gmail/send"),
    20,
  );
  expect(await take("approval.resume")).toBe(click);
  // Mail needs no computer: it does not wait for the one that does.
  expect(await take("approval.resume")).toBe(mail);
  expect(await take("approval.resume")).toBeUndefined();
  await done("approval.resume", click);
  expect(await take("approval.resume")).toBe(command);
  await done("approval.resume", mail);
  await done("approval.resume", command);
});

test("a decision and an answer in one conversation are carried on one after the other", async () => {
  const lines = { threadId: `both-${owner}` };
  const decision = await waiting("approval.resume", lines, 20);
  const answer = await waiting("person.response", lines, 10);
  expect(await take("person.response")).toBeUndefined();
  expect(await take("approval.resume")).toBe(decision);
  expect(await take("person.response")).toBeUndefined();
  await done("approval.resume", decision);
  expect(await take("person.response")).toBe(answer);
  await done("person.response", answer);
});

test("work an older version left waiting is given its lines, and nothing else is changed", async () => {
  const legacy = async (toolRef: string, ago: number) => {
    const approvalId = randomUUID();
    await asOwner(() =>
      database.insert(approvalRequests).values({
        id: approvalId,
        ownerUserId: owner,
        runId: "run",
        toolCallId: approvalId,
        actionDigest: approvalId,
        action: { threadId: `old-${owner}`, toolRef } as ApprovalAction,
        status: "approved",
      }),
    );
    return waiting("approval.resume", { approvalId }, ago);
  };
  const click = await legacy("computer_desktop_click", 50);
  const mail = await legacy("mcp/gmail/send", 40);
  const question = { threadId: `old-${owner}`, id: "q" };
  const answer = await waiting(
    "person.response",
    { question, response: "Yes." },
    30,
  );
  const gone = await waiting("approval.resume", { approvalId: "gone" }, 20);
  const before = await payloadOf(click);

  await nameLines(database);
  await nameLines(database);

  expect(await payloadOf(click)).toEqual({
    ...(before as object),
    threadId: `old-${owner}`,
    computer: owner,
  });
  expect(await payloadOf(mail)).toMatchObject({ threadId: `old-${owner}` });
  expect(await payloadOf(mail)).not.toHaveProperty("computer");
  expect(await payloadOf(answer)).toEqual({
    ownerUserId: owner,
    question,
    response: "Yes.",
    threadId: `old-${owner}`,
  });
  // Nothing to read a line from: it is claimed as before, and ends for its own reason.
  expect(await payloadOf(gone)).not.toHaveProperty("threadId");
});
