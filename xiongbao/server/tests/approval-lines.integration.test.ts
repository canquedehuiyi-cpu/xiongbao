import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
const people = [owner];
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
    await database.delete(users).where(inArray(users.id, people));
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

describe("work an older version left waiting is given its lines at start-up", () => {
  /** A person whose approval and unfinished work were written before items named their lines. */
  async function person(name: string) {
    const id = `lines-${name}-${randomUUID()}`;
    people.push(id);
    await asPlatform(() =>
      database.insert(users).values({ id, email: `${id}@example.test` }),
    );
    return id;
  }
  async function approval(of: string, toolRef: string, threadId: string) {
    const id = randomUUID();
    await runAsTenant(of, () =>
      database.insert(approvalRequests).values({
        id,
        ownerUserId: of,
        runId: "run",
        toolCallId: id,
        actionDigest: id,
        action: { threadId, toolRef } as ApprovalAction,
        status: "approved",
      }),
    );
    return id;
  }
  /** An item as it lies in the table: `stamped` is whose row it is, whatever its payload says. */
  async function item(
    kind: Kind,
    stamped: string,
    payload: Record<string, unknown>,
    over: Partial<typeof workItems.$inferInsert> = {},
  ) {
    const key = randomUUID();
    keys.push(key);
    await asPlatform(() =>
      database
        .insert(workItems)
        .values({ kind, key, payload, tenantId: stamped, ...over }),
    );
    return key;
  }
  /** The whole row, so that a change to anything in it is seen. */
  const row = async (key: string) =>
    (
      await asPlatform(() =>
        database.select().from(workItems).where(eq(workItems.key, key)),
      )
    )[0];
  const payload = async (key: string) => (await row(key))?.payload;

  test("each person's work is given that person's own conversation and computer", async () => {
    const both = [await person("one"), await person("two")];
    const left = await Promise.all(
      both.map(async (id) => {
        const thread = `old-${id}`;
        const decided = async (toolRef: string) => {
          const approvalId = await approval(id, toolRef, thread);
          const before = { ownerUserId: id, approvalId };
          return { before, key: await item("approval.resume", id, before) };
        };
        const answered = {
          ownerUserId: id,
          question: { threadId: thread, id: "q" },
          response: "Yes.",
        };
        return {
          id,
          thread,
          click: await decided("computer_desktop_click"),
          command: await decided("host/run_command"),
          mail: await decided("mcp/gmail/send"),
          answer: {
            before: answered,
            key: await item("person.response", id, answered),
          },
        };
      }),
    );

    await nameLines(database);

    for (const { id, thread, click, command, mail, answer } of left) {
      for (const { key, before } of [click, command])
        expect(await payload(key)).toEqual({
          ...before,
          threadId: thread,
          computer: id,
        });
      for (const { key, before } of [mail, answer])
        expect(await payload(key)).toEqual({ ...before, threadId: thread });
    }
  });

  test("a row that is one person's and names another, or is nobody's, is given nothing", async () => {
    const one = await person("mine");
    const two = await person("theirs");
    const mine = await approval(one, "computer_desktop_click", "mine");
    const theirs = await approval(two, "computer_desktop_click", "theirs");
    const question = { threadId: "theirs", id: "q" };
    const wrong = [
      // One person's row whose payload says it is another's.
      await item("approval.resume", one, {
        ownerUserId: two,
        approvalId: theirs,
      }),
      await item("person.response", one, { ownerUserId: two, question }),
      // Their own by both, about somebody else's approval.
      await item("approval.resume", one, {
        ownerUserId: one,
        approvalId: theirs,
      }),
      // Nobody's rows, naming a person.
      await item("approval.resume", "platform", {
        ownerUserId: one,
        approvalId: mine,
      }),
      await item("person.response", "system", { ownerUserId: two, question }),
      await item("approval.resume", "team", {
        ownerUserId: one,
        approvalId: mine,
      }),
      // Names nobody, and an approval that is gone.
      await item("approval.resume", one, { approvalId: mine }),
      await item("approval.resume", one, {
        ownerUserId: one,
        approvalId: "gone",
      }),
    ];
    const before = await Promise.all(wrong.map(row));
    // Right beside them, so that these were passed over and not the person.
    const right = await item("approval.resume", one, {
      ownerUserId: one,
      approvalId: mine,
    });

    await nameLines(database);

    expect(await Promise.all(wrong.map(row))).toEqual(before);
    expect(await payload(right)).toMatchObject({
      threadId: "mine",
      computer: one,
    });
  });

  test("finished work, work that already names its lines and other kinds are left as they are", async () => {
    const id = await person("done");
    const approvalId = await approval(id, "computer_desktop_click", "asked");
    const question = { threadId: "asked", id: "q" };
    const legacy = { ownerUserId: id, approvalId };
    const finishedAt = new Date(Date.now() - 60_000);
    const settled = [
      await item("approval.resume", id, legacy, { finishedAt }),
      await item(
        "person.response",
        id,
        { ownerUserId: id, question },
        { finishedAt },
      ),
      await item("approval.resume", id, { ...legacy, threadId: "named" }),
      await item("person.response", id, {
        ownerUserId: id,
        question,
        threadId: "named",
      }),
      await item("computer.suspend" as Kind, id, legacy),
    ];
    const before = await Promise.all(settled.map(row));

    await nameLines(database);

    expect(await Promise.all(settled.map(row))).toEqual(before);
  });

  test("a second start, and two servers starting at once, change nothing more", async () => {
    const id = await person("again");
    const approvalId = await approval(id, "host/run_command", "asked");
    // Held by a server that is still at it: its lease and tries are not touched.
    const held = {
      claimedBy: "older-server",
      leaseUntil: new Date(Date.now() + 60_000),
      attempts: 2,
    };
    const key = await item(
      "approval.resume",
      id,
      { ownerUserId: id, approvalId },
      held,
    );

    await Promise.all([nameLines(database), nameLines(database)]);
    const once = await row(key);
    expect(once).toMatchObject({
      ...held,
      payload: {
        ownerUserId: id,
        approvalId,
        threadId: "asked",
        computer: id,
      },
    });

    // Not read again either: what it was named the first time stands.
    await runAsTenant(id, () =>
      database
        .update(approvalRequests)
        .set({
          action: { threadId: "moved", toolRef: "x" } as ApprovalAction,
        })
        .where(eq(approvalRequests.id, approvalId)),
    );
    await nameLines(database);
    expect(await row(key)).toEqual(once);
  });
});
