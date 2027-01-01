import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { claimInLine, LEAVE_WITHIN_MS, linesOf } from "../src/approvals/lines";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import type { ApprovalService } from "../src/approvals/service";
import type { ApprovalAction } from "../src/approvals/types";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import { approvalRequests } from "../src/db/schema/approvals";
import { users } from "../src/db/schema/core";
import { workItems } from "../src/db/schema/work";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { runAsTenant, tenantFrame } from "../src/tenant/context";
import { holdWhileWorking, leaveHeld } from "../src/work/loop";
import { createWorkQueue } from "../src/work/queue";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/** What a decision and an answer wait behind before they are carried on (`approvals/lines.ts`). */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createWorkQueue(database);
const owner = `lines-${randomUUID()}`;
const keys: string[] = [];
const people = [owner];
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
async function waiting(kind: Kind, payload: object, ago: number, of = owner) {
  const key = randomUUID();
  keys.push(key);
  const at = new Date(Date.now() - ago * 1000);
  await runAsTenant(of, () =>
    database.insert(workItems).values({
      kind,
      key,
      payload: { ownerUserId: of, ...payload },
      createdAt: at,
      runAt: at,
    }),
  );
  return key;
}
async function take(kind: Kind, by = owner): Promise<string | undefined> {
  const [item] = await asPlatform(() =>
    queue.claim({ ...claimInLine(kind), owner: by, leaseMs: 900_000 }),
  );
  if (!item || keys.includes(item.key)) return item?.key;
  // Left in this database by a test that was cut off: put aside, and asked again.
  await asPlatform(() =>
    queue.release({
      kind,
      key: item.key,
      owner: by,
      delayMs: 600_000,
      uncounted: true,
    }),
  );
  return take(kind, by);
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

test("a decision put back only to be told what became of it holds nobody up at the computer", async () => {
  const click = (threadId: string, ago: number) =>
    waiting(
      "approval.resume",
      linesOf(owner, { threadId, toolRef: "computer_desktop_click" }),
      ago,
    );
  const first = await click("told-later", 40);
  const second = await click("goes-on", 30);
  expect(await take("approval.resume")).toBe(first);
  await asPlatform(() =>
    queue.release({
      kind: "approval.resume",
      key: first,
      owner,
      delayMs: 0,
      uncounted: true,
      payload: { computer: null },
    }),
  );
  // Both at once: the later one does not wait for it to have been told.
  expect(await take("approval.resume")).toBe(second);
  expect(await take("approval.resume")).toBe(first);
  await done("approval.resume", first);
  await done("approval.resume", second);
});

test("a server that stops holds its lines a little longer than its dead turn holds the conversation, and another server's stay held", async () => {
  const other = createWorkQueue(database);
  const leaseMs = 900_000;
  const holding = async (threadId: string, by: typeof queue) => {
    const kind = "approval.resume" as const;
    const key = await waiting(
      kind,
      { threadId: `${threadId}-${owner}` },
      threadId === "stopped" ? 30 : 20,
    );
    expect(await take(kind)).toBe(key);
    return {
      key,
      release: holdWhileWorking(by, { kind, key, owner, leaseMs }),
    };
  };
  const stopped = await holding("stopped", queue);
  const runsOn = await holding("runs-on", other);
  await leaveHeld(queue, LEAVE_WITHIN_MS);
  const left = async (key: string) => {
    const [row] = await asPlatform(() =>
      database
        .select({
          seconds: sql<number>`extract(epoch from ${workItems.leaseUntil} - now())::int`,
        })
        .from(workItems)
        .where(eq(workItems.key, key)),
    );
    return row?.seconds ?? 0;
  };
  expect(await left(stopped.key)).toBeWithin(121, 131);
  expect(await left(runsOn.key)).toBeGreaterThan(800);
  for (const { key, release } of [stopped, runsOn]) {
    release();
    // Still its own: work that ends in its last moments is finished as usual.
    expect(await done("approval.resume", key)).toBe(true);
  }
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

describe("while its person has new terms to agree to", () => {
  const publish = () => {
    const legal = createLegalConsent(database, {
      version: `lines-${randomUUID()}`,
      contentDigest: "digest",
    });
    configureConsentGate(legal);
    return legal;
  };
  afterEach(() => configureConsentGate(undefined));
  const attempts = async (key: string) =>
    (
      await asPlatform(() =>
        database
          .select({ attempts: workItems.attempts })
          .from(workItems)
          .where(eq(workItems.key, key)),
      )
    )[0]?.attempts;

  test("a decision and an answer wait, another person's in the same conversation go on, and both follow once they agree", async () => {
    const legal = publish();
    const other = `other-${owner}`;
    await legal.accept(other);
    const lines = { threadId: `group-${owner}` };
    const decision = await waiting("approval.resume", lines, 40);
    const answer = await waiting("person.response", lines, 30);
    const theirs = [
      ["approval.resume", await waiting("approval.resume", lines, 20, other)],
      ["person.response", await waiting("person.response", lines, 10, other)],
    ] as const;

    for (const [kind, key] of theirs) {
      expect(await take(kind)).toBe(key);
      await done(kind, key);
    }
    expect(await take("approval.resume")).toBeUndefined();
    expect(await take("person.response")).toBeUndefined();
    // An answer has one try: spent here, it would never be carried on.
    expect(await attempts(decision)).toBe(0);
    expect(await attempts(answer)).toBe(0);

    await legal.accept(owner);
    expect(await take("approval.resume")).toBe(decision);
    await done("approval.resume", decision);
    expect(await take("person.response")).toBe(answer);
    await done("person.response", answer);
  });

  test("what was under way when the terms were published still holds its line", async () => {
    const other = `beside-${owner}`;
    const lines = { threadId: `under-way-${owner}` };
    const running = await waiting("approval.resume", lines, 20);
    const behind = await waiting("approval.resume", lines, 10, other);
    expect(await take("approval.resume")).toBe(running);
    await publish().accept(other);
    expect(await take("approval.resume")).toBeUndefined();
    await done("approval.resume", running);
    expect(await take("approval.resume")).toBe(behind);
    await done("approval.resume", behind);
  });
});

/*
 * Up to 0.2.28 an item named no line. What such a server left waiting, or still saves beside this one in
 * a rolling upgrade, is named by the loops themselves, in the frame of the person whose row it is.
 */
describe("work that names no line is named and put back the first time it is claimed", () => {
  const ran: { by: string; what: string }[] = [];
  const reopened: string[] = [];
  const closed: { runRef: string; stopped?: boolean }[] = [];
  let inOneConversation = 0;
  let most = 0;
  /** Whether something else the server started has the conversation. */
  let inUse = false;
  const work = async (by: string, what: string) => {
    if (inUse)
      throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
    ran.push({ by, what });
    inOneConversation += 1;
    most = Math.max(most, inOneConversation);
    await Bun.sleep(20);
    inOneConversation -= 1;
  };
  /** One server's two loops, as index.ts builds them, but for what they carry on. */
  const server = (name: string) => {
    const shared = {
      approvalQueue: queue,
      responsibilityStore: {} as ResponsibilityStore,
      channelStore: {} as ChannelStore,
      actorFor: async (id: string) => ({ id, role: "user" as const }),
      notify: async () => undefined,
    };
    return {
      decisions: createApprovalResumeTick({
        ...shared,
        approvalOwner: `${owner}-${name}`,
        approvalService: {
          // As the real one: a person's decision is read from their own approvals, or not at all.
          resume: async (by: string, id: string) => {
            const [own] = await database
              .select({ id: approvalRequests.id })
              .from(approvalRequests)
              .where(
                and(
                  eq(approvalRequests.id, id),
                  eq(approvalRequests.ownerUserId, by),
                ),
              );
            if (!own) throw new Error("This approval could not be found.");
            expect(tenantFrame()).toBe(by);
            await work(by, id);
          },
        } as unknown as ApprovalService,
        executeApprovedAction: async () => ({}) as never,
        database,
        groupConversations: { continueWaiting: (_approvalId, run) => run() },
        approvalContinuationRunner: async () => ({ replyText: "" }),
      }),
      answers: createPersonResponseTick({
        ...shared,
        personResponseOwner: `${owner}-${name}`,
        database,
        authoriseQuestion: async () => undefined,
        approvalContinuationRunner: async ({ ownerUserId, threadId }) => {
          expect(tenantFrame()).toBe(ownerUserId);
          await work(ownerUserId, threadId);
          if (threadId.startsWith("silent-"))
            throw new Error("The turn finished without saying anything.");
          if (threadId.startsWith("again-"))
            throw new HeadlessToolSuspension("Waiting for you.", {
              kind: "approval",
              approvalId: randomUUID(),
            });
          return threadId.startsWith("stopped-")
            ? { replyText: "", stopped: true }
            : { replyText: "" };
        },
        board: {
          finished: async ({ runRef, stopped }) => {
            closed.push({ runRef, stopped });
          },
        },
        responsibilityAnswerTurn: () => {
          throw new Error("no responsibility asked these");
        },
        sourceForCoordinationRun: async () => null,
        reopen: async ({ key, tenantId }) => {
          expect(tenantFrame()).toBe(tenantId);
          reopened.push(key);
          await asPlatform(() =>
            database.delete(workItems).where(eq(workItems.key, key)),
          );
        },
      }),
    };
  };
  const one = server("one");
  const passes = (...servers: ReturnType<typeof server>[]) =>
    asPlatform(() =>
      Promise.all(
        servers.map(async ({ decisions, answers }) => {
          await decisions();
          await answers();
        }),
      ),
    );
  /** What was put back is due again at once, rather than in a second. */
  const due = () =>
    asPlatform(() =>
      database
        .update(workItems)
        .set({ runAt: sql`now()` })
        .where(and(inArray(workItems.key, keys), isNull(workItems.finishedAt))),
    );

  let logged: ReturnType<typeof spyOn>;
  beforeEach(() => {
    ran.length = 0;
    most = 0;
    logged = spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    logged.mockRestore();
    await asPlatform(() =>
      database.delete(workItems).where(inArray(workItems.key, keys)),
    );
  });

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
  const answerTo = (actorId: string, threadId: string) => ({
    ownerUserId: actorId,
    question: {
      mode: "completed_question",
      actorId,
      botId: "bot",
      threadId,
      runId: "run",
      toolCallId: "call",
      questionId: randomUUID(),
      question: "Which day?",
    },
    response: "Friday.",
  });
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

  test("a decision and an answer whose conversation is in use wait for it: no try is spent, no computer held up", async () => {
    const id = await person("busy");
    const thread = `busy-${id}`;
    const allowed = await approval(id, "host/run_command", thread);
    const decision = await item("approval.resume", id, {
      ownerUserId: id,
      approvalId: allowed,
      ...linesOf(id, { threadId: thread, toolRef: "host/run_command" }),
    });
    const answered = `busy-answer-${id}`;
    const answer = await item("person.response", id, {
      ...answerTo(id, answered),
      threadId: answered,
    });
    inUse = true;
    try {
      for (let tries = 0; tries < 7; tries += 1) {
        await passes(one);
        await due();
      }
    } finally {
      inUse = false;
    }
    expect(ran).toEqual([]);
    for (const key of [decision, answer])
      expect(await row(key)).toMatchObject({ attempts: 0, finishedAt: null });
    expect((await row(decision))?.payload.computer).toBeNull();
    await passes(one);
    expect(ran.toSorted((a, b) => a.what.localeCompare(b.what))).toEqual(
      [
        { by: id, what: allowed },
        { by: id, what: answered },
      ].toSorted((a, b) => a.what.localeCompare(b.what)),
    );
    for (const key of [decision, answer])
      expect((await row(key))?.finishedAt).not.toBeNull();
  });

  test("different people: each one's work is given their own conversation and computer, then carried on once, as them", async () => {
    const left = [];
    for (const id of [await person("one"), await person("two")]) {
      const thread = `old-${id}`;
      const decided = async (toolRef: string) => {
        const approvalId = await approval(id, toolRef, thread);
        const before = { ownerUserId: id, approvalId };
        return { before, key: await item("approval.resume", id, before) };
      };
      const click = await decided("computer_desktop_click");
      const command = await decided("host/run_command");
      const mail = await decided("mcp/gmail/send");
      const answered = answerTo(id, thread);
      const answer = {
        before: answered,
        key: await item("person.response", id, answered),
      };
      left.push({ id, thread, click, command, mail, answer });
    }

    await passes(one);
    // Named, and nothing has run yet: the claim that named an item spent none of its tries.
    expect(ran).toEqual([]);
    for (const { id, thread, click, command, mail, answer } of left) {
      for (const { key, before } of [click, command])
        expect(await row(key)).toMatchObject({
          tenantId: id,
          attempts: 0,
          claimedBy: null,
          payload: { ...before, threadId: thread, computer: id },
        });
      for (const { key, before } of [mail, answer]) {
        const named = await row(key);
        expect(named).toMatchObject({ tenantId: id, attempts: 0 });
        expect(named?.payload).toEqual({ ...before, threadId: thread });
      }
    }

    for (let pass = 0; pass < 8; pass++) {
      await due();
      await passes(one);
    }
    for (const { id, thread, click, command, mail, answer } of left) {
      expect(ran.filter(({ by }) => by === id).map(({ what }) => what)).toEqual(
        [
          click.before.approvalId,
          command.before.approvalId,
          mail.before.approvalId,
          thread,
        ],
      );
      expect((await row(answer.key))?.finishedAt).not.toBeNull();
    }
  });

  test("the card a question was asked on hears whether its person stopped the turn their answer started", async () => {
    const id = await person("stops");
    closed.length = 0;
    for (const threadId of [`stopped-${id}`, `whole-${id}`]) {
      const { question, ...rest } = answerTo(id, threadId);
      await item("person.response", id, {
        ...rest,
        question: { ...question, runId: threadId },
        threadId,
      });
    }
    for (let pass = 0; pass < 3; pass++) {
      await due();
      await passes(one);
    }
    expect(closed.map(({ stopped }) => stopped).sort()).toEqual([
      true,
      undefined,
    ]);
  });

  test("an answer whose turn failed leaves no card at 进行中 with nobody on it; one that stopped to ask again hands it on", async () => {
    const id = await person("fails");
    closed.length = 0;
    for (const threadId of [`silent-${id}`, `again-${id}`]) {
      const { question, ...rest } = answerTo(id, threadId);
      await item("person.response", id, {
        ...rest,
        question: { ...question, runId: threadId },
        threadId,
      });
    }
    for (let pass = 0; pass < 3; pass++) {
      await due();
      await passes(one);
    }
    expect(ran).toHaveLength(2);
    // The new request waits on the card of the turn that asked it: nothing would ever move this one.
    expect(closed).toHaveLength(2);
    expect(closed).toContainEqual({ runRef: `silent-${id}`, stopped: true });
    expect(closed).toContainEqual({ runRef: `again-${id}`, stopped: false });
  });

  test("an answer to a goal's question leaves the card to the goal, also when its turn fails", async () => {
    const id = await person("goal");
    closed.length = 0;
    const { question, ...rest } = answerTo(id, `goal-${id}`);
    await item("person.response", id, {
      ...rest,
      question: {
        ...question,
        initiator: { kind: "responsibility", id: randomUUID() },
      },
      threadId: question.threadId,
    });
    for (let pass = 0; pass < 3; pass++) {
      await due();
      await passes(one);
    }
    // Its turn is the goal's own, which this server has none of: it fails.
    expect(ran).toEqual([]);
    expect(logged).toHaveBeenCalled();
    expect(closed).toEqual([]);
  });

  test("an answer its person's 熊宝 account was cut on is given back to them, not carried on", async () => {
    const id = await person("cut");
    configureSignIn({ database });
    try {
      const cut = await item("person.response", id, {
        ...answerTo(id, `cut-${id}`),
        threadId: `cut-${id}`,
        accountCut: true,
      });
      const since = await item("person.response", id, {
        ...answerTo(id, `since-${id}`),
        threadId: `since-${id}`,
      });
      for (let pass = 0; pass < 3; pass++) {
        await due();
        await passes(one);
      }
      expect(reopened).toEqual([cut]);
      expect(ran).toEqual([{ by: id, what: `since-${id}` }]);
      expect((await row(since))?.finishedAt).not.toBeNull();
    } finally {
      configureSignIn({});
    }
  });

  test("wrong ownership: a row that is one person's and names another, or is nobody's, is given nothing and runs nothing", async () => {
    const mineIs = await person("mine");
    const theirsIs = await person("theirs");
    const mine = await approval(mineIs, "computer_desktop_click", "mine");
    const theirs = await approval(theirsIs, "computer_desktop_click", "theirs");
    const wrong = [
      // One person's row whose payload says it is another's.
      await item("approval.resume", mineIs, {
        ownerUserId: theirsIs,
        approvalId: theirs,
      }),
      await item("person.response", mineIs, answerTo(theirsIs, "theirs")),
      // Their own by both, about somebody else's approval, or question.
      await item("approval.resume", mineIs, {
        ownerUserId: mineIs,
        approvalId: theirs,
      }),
      await item("person.response", mineIs, {
        ...answerTo(theirsIs, "theirs"),
        ownerUserId: mineIs,
      }),
      // Nobody's rows, naming a person.
      await item("approval.resume", "platform", {
        ownerUserId: mineIs,
        approvalId: mine,
      }),
      await item("person.response", "system", answerTo(theirsIs, "theirs")),
      await item("approval.resume", "team", {
        ownerUserId: mineIs,
        approvalId: mine,
      }),
      // Names nobody, and an approval that is gone.
      await item("approval.resume", mineIs, { approvalId: mine }),
      await item("approval.resume", mineIs, {
        ownerUserId: mineIs,
        approvalId: "gone",
      }),
    ];
    const before = await Promise.all(wrong.map(row));
    // Right beside them, so that these were passed over and not the person.
    const right = await item("approval.resume", mineIs, {
      ownerUserId: mineIs,
      approvalId: mine,
    });

    // A decision a pass, and up to five tries for each of these: enough for every one to be used up.
    for (let pass = 0; pass < 5 * (wrong.length + 1); pass++) {
      await passes(one);
      await due();
    }

    const payloads = (rows: (typeof before)[number][]) =>
      rows.map((found) => found?.payload);
    expect(payloads(await Promise.all(wrong.map(row)))).toEqual(
      payloads(before),
    );
    expect(ran).toEqual([{ by: mineIs, what: mine }]);
    expect((await row(right))?.payload).toMatchObject({
      threadId: "mine",
      computer: mineIs,
    });
  });

  test("finished work and other kinds are left whole, and a line already named is kept", async () => {
    const id = await person("done");
    const approvalId = await approval(id, "computer_desktop_click", "asked");
    const legacy = { ownerUserId: id, approvalId };
    const finishedAt = new Date(Date.now() - 60_000);
    const settled = [
      await item("approval.resume", id, legacy, { finishedAt }),
      await item("person.response", id, answerTo(id, "asked"), { finishedAt }),
      await item("computer.suspend" as Kind, id, legacy),
    ];
    const before = await Promise.all(settled.map(row));
    const named = { ...legacy, threadId: "named" };
    const already = await item("approval.resume", id, named);

    await passes(one);
    await passes(one);

    expect(await Promise.all(settled.map(row))).toEqual(before);
    // Carried on at its first claim, without being put back.
    expect(ran).toEqual([{ by: id, what: approvalId }]);
    expect((await row(already))?.payload).toEqual(named);
  });

  test("again and again, and by two servers at once: each is named once and carried on once, one at a time", async () => {
    const id = await person("again");
    const asked = await Promise.all(
      Array.from({ length: 6 }, () =>
        approval(id, "host/run_command", "asked"),
      ),
    );
    const items: string[] = [];
    for (const approvalId of asked)
      items.push(
        await item("approval.resume", id, { ownerUserId: id, approvalId }),
      );
    // Held by an older server that is still at it: nothing of it is touched.
    const held = await item(
      "approval.resume",
      id,
      { ownerUserId: id, approvalId: asked[0] },
      {
        claimedBy: "older-server",
        leaseUntil: new Date(Date.now() + 600_000),
        attempts: 2,
      },
    );
    const heldBefore = await row(held);

    const two = server("two");
    for (let pass = 0; pass < 24 && ran.length < asked.length; pass++) {
      await passes(one, one, two, two);
      await due();
    }

    expect(ran.map(({ what }) => what)).toEqual(asked);
    expect(most).toBe(1);
    for (const key of items)
      expect(await row(key)).toMatchObject({
        attempts: 1,
        payload: { threadId: "asked", computer: id },
      });
    expect({ ...(await row(held)), runAt: null }).toEqual({
      ...heldBefore,
      runAt: null,
    } as never);
  });
});
